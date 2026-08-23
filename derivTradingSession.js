// One of these exists per user who has a bot running. It's a SEPARATE
// WebSocket connection from the shared anonymous one in derivClient.js
// (which only ever reads public market data).
//
// Rewritten for Deriv's current API generation: the trading WebSocket is
// authenticated via a one-time URL (OTP embedded in the query string,
// obtained over REST with the user's OAuth Bearer token) rather than an
// `authorize` message with a static API token. See derivOAuth.js.
import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { fetchTradingWsUrl } from './derivOAuth.js';

const CONTRACT_MAP = {
  even: { contract_type: 'DIGITEVEN' },
  odd: { contract_type: 'DIGITODD' },
  matches: (barrier) => ({ contract_type: 'DIGITMATCH', barrier: String(barrier) }),
  differs: (barrier) => ({ contract_type: 'DIGITDIFF', barrier: String(barrier) }),
  over: (barrier) => ({ contract_type: 'DIGITOVER', barrier: String(barrier) }),
  under: (barrier) => ({ contract_type: 'DIGITUNDER', barrier: String(barrier) }),
  rise: { contract_type: 'CALL' },
  fall: { contract_type: 'PUT' },
};

export class DerivTradingSession extends EventEmitter {
  constructor({ userId, accessToken, accountId, isVirtual, currency }) {
    super();
    this.userId = userId;
    this.accessToken = accessToken;
    this.accountId = accountId;
    this.isVirtual = isVirtual;
    this.currency = currency || 'USD';
    this.ws = null;
    this.authorized = false;
    this.balance = null;
    this.reqIdCounter = 1;
    this.pending = new Map();
    this.closed = false;
  }

  async connect() {
    const wsUrl = await fetchTradingWsUrl(this.accessToken, this.accountId); // REST call — the returned URL is already authenticated
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(wsUrl);

      this.ws.on('open', async () => {
        try {
          this.authorized = true;
          console.log(`[derivTradingSession] connected — user=${this.userId} account=${this.accountId}`);
          const balanceResult = await this._send({ balance: 1, subscribe: 1 });
          this.balance = balanceResult.balance?.balance ?? null;
          // Heartbeat: keeps the connection from ever going quiet long enough
          // to hit an idle-connection timeout (this is what was causing the
          // periodic code-1006 disconnects — nothing to do with Deriv or
          // this app's logic, just network infrastructure cleaning up
          // silent sockets). `ping` is Deriv's own lightweight keepalive
          // request, so this doesn't cost a real API call.
          this.heartbeatTimer = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
              this._send({ ping: 1 }).catch(() => {}); // a failed ping just means the connection is already dying — the close handler deals with that
            }
          }, 30000);
          resolve({ balance: this.balance });
        } catch (err) {
          reject(err);
        }
      });

      this.ws.on('message', (raw) => {
        const data = JSON.parse(raw.toString());

        if (data.req_id && this.pending.has(data.req_id)) {
          const { resolve: res, reject: rej } = this.pending.get(data.req_id);
          this.pending.delete(data.req_id);
          if (data.error) rej(new Error(data.error.message));
          else res(data);
          return;
        }

        if (data.msg_type === 'balance' && data.balance) {
          this.balance = data.balance.balance;
          this.emit('balance', data.balance);
        }
        if (data.msg_type === 'proposal_open_contract' && data.proposal_open_contract) {
          this.emit('contractUpdate', data.proposal_open_contract);
        }
      });

      this.ws.on('error', (err) => {
        console.error(`[derivTradingSession] error — user=${this.userId} account=${this.accountId}:`, err.message);
        this.emit('error', err);
        reject(err);
      });

      this.ws.on('close', (code, reasonBuf) => {
        this.authorized = false;
        if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
        const reason = reasonBuf ? reasonBuf.toString() : '';
        console.warn(`[derivTradingSession] closed — user=${this.userId} account=${this.accountId} code=${code} reason="${reason}" wasIntentional=${this.closed}`);
        this.emit('close');
      });
    });
  }

  _send(request) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('Not connected to Deriv.'));
        return;
      }
      const req_id = this.reqIdCounter++;
      this.pending.set(req_id, { resolve, reject });
      this.ws.send(JSON.stringify({ ...request, req_id }));
    });
  }

  // side: 'even' | 'odd' | 'matches' | 'differs' | 'over' | 'under' | 'rise' | 'fall'
  // barrier: required for matches/differs/over/under (a digit 0-9)
  // Buys via the documented two-step flow: get a `proposal` (price quote),
  // then `buy` using that proposal's id — the new API's required pattern,
  // unlike the legacy single-step `buy` with inline parameters.
  async buyContract({ side, symbol, stake, barrier, duration = 5, durationUnit = 't' }) {
    if (!this.authorized) throw new Error('Deriv session is not authorized.');
    const mapping = CONTRACT_MAP[side];
    if (!mapping) throw new Error(`Unknown contract side: ${side}`);
    const contractFields = typeof mapping === 'function' ? mapping(barrier) : mapping;

    const proposalRequest = {
      proposal: 1,
      amount: stake,
      basis: 'stake',
      contract_type: contractFields.contract_type,
      currency: this.currency,
      duration,
      duration_unit: durationUnit,
      underlying_symbol: symbol, // renamed from `symbol` in the new API
      ...(contractFields.barrier !== undefined ? { barrier: contractFields.barrier } : {}),
    };

    const proposalResult = await this._send(proposalRequest);
    const proposalId = proposalResult.proposal?.id;
    if (!proposalId) throw new Error('Deriv did not return a proposal for this contract.');

    // subscribe: 1 is essential here — without it, Deriv never pushes
    // proposal_open_contract updates for this trade, so we'd never learn
    // it settled (stats would stay frozen and nothing would tell the bot
    // engine this contract is still open).
    const buyResult = await this._send({ buy: proposalId, price: stake, subscribe: 1 });
    return buyResult.buy; // { contract_id, buy_price, payout, longcode, ... }
  }

  disconnect() {
    this.closed = true;
    if (this.ws) this.ws.close();
  }
}
