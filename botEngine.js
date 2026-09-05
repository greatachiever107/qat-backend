// Ten bots, each wired to the analysis your engines already compute.
// Nothing here adds a new source of predictive power beyond what
// analysisEngine.js / evenOddEngine.js / momentumEngine.js already do —
// see their file headers. On Deriv's digit-based contracts in particular,
// those engines are explicit that there is no real edge on genuinely
// random data; "confidence" below is a display score, not a probability
// of winning. Quantum Bot picks whichever candidate currently has the
// *highest displayed confidence score*, which is a real, defined
// selection rule — it is not a guarantee that opportunity is actually
// more likely to win.
//
// Trend Caller is the exception to "wired to the analysis your engines
// already compute" — it's deliberately standalone, using
// priceTrendEngine.js instead. See that file's header for why.
import { EventEmitter } from 'events';
import { markets, getLatestSignals, getPriceHistory } from './derivClient.js';
import { runMomentumCycle } from './momentumEngine.js';
import { runPriceTrendCycle } from './priceTrendEngine.js';
import { DerivTradingSession } from './derivTradingSession.js';

const DECISION_INTERVAL_MS = 5000; // one decision pass per bot per cycle — avoids re-entering on every single tick
const DEFAULT_DURATION_TICKS = 5;
const DEFAULT_SYMBOL = 'R_100'; // used by single-market bots unless the user picks another
const DEFAULT_FAST_PERIOD = 5;
const DEFAULT_SLOW_PERIOD = 20;
const MIN_PERIOD = 2;
const MAX_PERIOD = 100; // bounded by derivClient.js's PRICE_BUFFER_MAX — a slower period than this can never have enough buffered ticks

export const bus = new EventEmitter();

export const BOT_DEFINITIONS = [
  { id: 'even-hunter', name: 'Even Hunter', family: 'even-odd', side: 'even', scope: 'single', description: 'Trades DIGITEVEN on one market whenever the parity engine leans even.' },
  { id: 'odd-hunter', name: 'Odd Hunter', family: 'even-odd', side: 'odd', scope: 'single', description: 'Trades DIGITODD on one market whenever the parity engine leans odd.' },
  { id: 'match-sniper', name: 'Match Sniper', family: 'matches-differs', side: 'matches', scope: 'single', description: 'Trades DIGITMATCH on the current top-ranked digit.' },
  { id: 'differ-guard', name: 'Differ Guard', family: 'matches-differs', side: 'differs', scope: 'single', description: 'Trades DIGITDIFF on the current bottom-ranked digit.' },
  { id: 'over-rider', name: 'Over Rider', family: 'over-under', side: 'over', scope: 'single', description: 'Trades DIGITOVER 5 whenever the digit distribution leans high.' },
  { id: 'under-rider', name: 'Under Rider', family: 'over-under', side: 'under', scope: 'single', description: 'Trades DIGITUNDER 5 whenever the digit distribution leans low.' },
  { id: 'rise-runner', name: 'Rise Runner', family: 'rise-fall', side: 'rise', scope: 'single', description: 'Trades CALL on short-term upward momentum (SMA crossover, tunable periods).' },
  { id: 'fall-runner', name: 'Fall Runner', family: 'rise-fall', side: 'fall', scope: 'single', description: 'Trades PUT on short-term downward momentum (SMA crossover, tunable periods).' },
  { id: 'parity-scanner', name: 'Parity Scanner', family: 'even-odd', side: null, scope: 'multi-market', description: 'Scans every market each cycle and trades Even/Odd wherever the parity confidence is currently highest.' },
  { id: 'quantum-bot', name: 'Quantum Bot', family: 'all', side: null, scope: 'multi-market-multi-family', description: 'Scans every market AND every contract family (Even/Odd, Matches/Differs, Over/Under, Rise/Fall) each cycle and trades whichever single opportunity currently has the highest displayed confidence.' },
  { id: 'trend-caller', name: 'Trend Caller', family: 'experimental', side: null, scope: 'single', description: 'Experimental: bets Even/Odd based on live price momentum direction instead of digit frequency history — a standalone, untested hypothesis, not connected to the other bots\' analysis.' },
];

const BOT_MAP = new Map(BOT_DEFINITIONS.map((b) => [b.id, b]));

function clampPeriod(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < MIN_PERIOD || n > MAX_PERIOD) return fallback;
  return Math.round(n);
}

// One BotRuntime per (userId) — owns that user's trading session and the
// state of whichever bots they have running. Kept per-user rather than
// per-bot-per-user so all of a user's bots share one authorized Deriv
// connection instead of opening up to 10.
class UserBotRuntime {
  constructor(userId) {
    this.userId = userId;
    this.session = null;
    this.runningBots = new Map(); // botId -> { config, stake, symbol, dailyLossLimit, stats, lastDecisionAt }
    this.dayKey = new Date().toDateString();
    this.dailyLoss = 0;
    this.lastConnectParams = null; // { accessToken, accountId, isVirtual, currency } — kept so tick() can self-heal a dropped connection
    this.lastReconnectAttempt = 0;
  }

  resetDailyIfNeeded() {
    const today = new Date().toDateString();
    if (today !== this.dayKey) {
      this.dayKey = today;
      this.dailyLoss = 0;
      this.runningBots.forEach((b) => { b.pausedForLoss = false; });
    }
  }

  async ensureSession({ accessToken, accountId, isVirtual, currency }) {
    this.lastConnectParams = { accessToken, accountId, isVirtual, currency }; // remembered so a dropped connection can be re-established automatically, without needing the user to click Stop/Start
    if (this.session && this.session.authorized) return this.session;
    this.session = new DerivTradingSession({ userId: this.userId, accessToken, accountId, isVirtual, currency });
    await this.session.connect();
    this.session.on('contractUpdate', (contract) => this._handleContractUpdate(contract));
    this.session.on('close', () => { this.session = null; });
    return this.session;
  }

  _handleContractUpdate(contract) {
    if (!contract.is_sold) return; // only settle once the contract has actually finished
    for (const [botId, b] of this.runningBots) {
      if (b.pendingContractIds && b.pendingContractIds.has(contract.contract_id)) {
        b.pendingContractIds.delete(contract.contract_id);
        const profit = Number(contract.profit);
        b.stats.trades += 1;
        if (profit >= 0) b.stats.wins += 1;
        else b.stats.losses += 1;
        b.stats.pnl += profit;
        this.dailyLoss += Math.min(0, profit) * -1; // accumulate losses only, as a positive number
        bus.emit('trade', {
          userId: this.userId,
          botId,
          contractId: contract.contract_id,
          profit,
          stats: { ...b.stats },
        });

        if (b.dailyLossLimit && this.dailyLoss >= b.dailyLossLimit) {
          b.pausedForLoss = true;
          bus.emit('botPaused', { userId: this.userId, botId, reason: 'daily-loss-limit' });
        }
      }
    }
  }

  startBot(botId, { stake, symbol, dailyLossLimit, fastPeriod, slowPeriod }) {
    const config = BOT_MAP.get(botId);
    if (!config) throw new Error(`Unknown bot: ${botId}`);
    if (!stake || stake <= 0) throw new Error('Stake must be a positive number.');
    this.runningBots.set(botId, {
      config,
      stake,
      symbol: symbol || DEFAULT_SYMBOL,
      dailyLossLimit: dailyLossLimit || 0,
      // Only meaningful for the rise-fall family, but harmless to store on
      // every bot — decideSingleMarket only reads these for that family.
      fastPeriod: clampPeriod(fastPeriod, DEFAULT_FAST_PERIOD),
      slowPeriod: clampPeriod(slowPeriod, DEFAULT_SLOW_PERIOD),
      pausedForLoss: false,
      stats: { trades: 0, wins: 0, losses: 0, pnl: 0 },
      lastDecisionAt: 0,
      pendingContractIds: new Set(),
    });
  }

  stopBot(botId) {
    this.runningBots.delete(botId);
  }

  isRunningAny() {
    return this.runningBots.size > 0;
  }

  getStatus() {
    return [...this.runningBots.entries()].map(([botId, b]) => ({
      botId,
      name: b.config.name,
      symbol: b.symbol,
      stake: b.stake,
      dailyLossLimit: b.dailyLossLimit,
      fastPeriod: b.fastPeriod,
      slowPeriod: b.slowPeriod,
      pausedForLoss: b.pausedForLoss,
      stats: b.stats,
    }));
  }

  async tick() {
    this.resetDailyIfNeeded();
    if (this.runningBots.size === 0) return;

    if (!this.session || !this.session.authorized) {
      // Connection dropped (network blip, Render restart, token issue, etc.)
      // while bots are still supposed to be running. Previously this just
      // returned silently forever, which is what caused the "frozen" bot —
      // no new trades (safe), but no visible sign anything was wrong either.
      // Retry at most once every 15s so a genuinely down connection doesn't
      // spam reconnect attempts or logs.
      const now = Date.now();
      if (now - this.lastReconnectAttempt < 15000) return;
      this.lastReconnectAttempt = now;

      if (!this.lastConnectParams) return; // never had a session to begin with — nothing to reconnect to

      try {
        console.warn(`[bots] reconnecting dropped session — user=${this.userId}`);
        await this.ensureSession(this.lastConnectParams);
        bus.emit('botReconnected', { userId: this.userId });
      } catch (err) {
        bus.emit('botError', { userId: this.userId, botId: null, message: `Connection to Deriv dropped and could not be restored automatically: ${err.message}` });
        return;
      }
    }

    const now = Date.now();
    for (const [botId, b] of this.runningBots) {
      if (b.pausedForLoss) continue;
      if (b.pendingContractIds.size > 0) continue; // never stack a new trade on top of one that hasn't settled yet
      if (now - b.lastDecisionAt < DECISION_INTERVAL_MS) continue;
      b.lastDecisionAt = now;

      try {
        const decision = decideForBot(b.config, b.symbol, b);
        if (!decision) continue;
        const result = await this.session.buyContract({
          side: decision.side,
          symbol: decision.symbol,
          stake: b.stake,
          barrier: decision.barrier,
          duration: DEFAULT_DURATION_TICKS,
          durationUnit: 't',
        });
        b.pendingContractIds.add(result.contract_id);
        bus.emit('tradePlaced', {
          userId: this.userId,
          botId,
          side: decision.side,
          symbol: decision.symbol,
          confidence: decision.confidence,
          stake: b.stake,
          contractId: result.contract_id,
        });
      } catch (err) {
        bus.emit('botError', { userId: this.userId, botId, message: err.message });
      }
    }
  }

  disconnect() {
    if (this.session) this.session.disconnect();
    this.session = null;
    this.runningBots.clear();
  }
}

// Returns { side, symbol, barrier?, confidence } or null if there's not
// yet enough data for this market to decide. botState carries per-bot
// runtime settings (currently only fastPeriod/slowPeriod, used by the
// rise-fall family) — optional, so existing call sites without it still
// work with default periods.
function decideForBot(config, symbol, botState) {
  if (config.scope === 'single') return decideSingleMarket(config, symbol, botState);
  if (config.scope === 'multi-market') return decideBestAcrossMarkets(config);
  if (config.scope === 'multi-market-multi-family') return decideApex();
  return null;
}

function decideSingleMarket(config, symbol, botState) {
  const signals = getLatestSignals(symbol);
  if (config.family === 'even-odd') {
    if (!signals.parity) return null;
    const wantParity = config.side === 'even' ? 0 : 1;
    if (signals.parity.topParity !== wantParity) return null; // only trade when the engine actually favors this bot's side
    return { side: config.side, symbol, confidence: signals.parity.scores[wantParity] };
  }
  if (config.family === 'matches-differs') {
    if (!signals.cycle) return null;
    const digit = config.side === 'matches' ? signals.cycle.topDigit : signals.cycle.bottomDigit;
    const confidence = signals.cycle.scores[digit];
    return { side: config.side, symbol, barrier: digit, confidence };
  }
  if (config.family === 'over-under') {
    if (!signals.overUnder) return null;
    if (signals.overUnder.side !== config.side) return null;
    return { side: config.side, symbol, barrier: signals.overUnder.threshold, confidence: signals.overUnder.confidence };
  }
  if (config.family === 'rise-fall') {
    const fastPeriod = botState?.fastPeriod ?? DEFAULT_FAST_PERIOD;
    const slowPeriod = botState?.slowPeriod ?? DEFAULT_SLOW_PERIOD;
    const momentum = runMomentumCycle(symbol, getPriceHistory(symbol), fastPeriod, slowPeriod);
    if (!momentum.ready || momentum.side !== config.side) return null;
    return { side: config.side, symbol, confidence: momentum.confidence };
  }
  if (config.family === 'experimental') {
    // Trend Caller — standalone hypothesis, see priceTrendEngine.js.
    const trend = runPriceTrendCycle(symbol, getPriceHistory(symbol));
    if (!trend.ready) return null;
    return { side: trend.side, symbol, confidence: trend.confidence };
  }
  return null;
}

// Parity Scanner: same Even/Odd logic as above, but checks every market
// each cycle and trades whichever one currently shows the highest parity
// confidence, instead of being tied to one fixed symbol.
function decideBestAcrossMarkets(config) {
  let best = null;
  for (const symbol of markets.keys()) {
    const signals = getLatestSignals(symbol);
    if (!signals.parity) continue;
    const side = signals.parity.topParity === 0 ? 'even' : 'odd';
    const confidence = signals.parity.scores[signals.parity.topParity];
    if (!best || confidence > best.confidence) best = { side, symbol, confidence };
  }
  return best;
}

// Quantum Bot: the flagship bot. Builds one candidate list spanning
// every market and every contract family this cycle, then trades whichever
// single candidate has the highest displayed confidence score right now.
// This is a straightforward argmax over real, already-computed numbers —
// it does not know in advance which family will "win"; that's determined
// fresh every cycle from current market conditions.
function decideApex() {
  const candidates = [];
  for (const symbol of markets.keys()) {
    const signals = getLatestSignals(symbol);
    if (signals.parity) {
      const side = signals.parity.topParity === 0 ? 'even' : 'odd';
      candidates.push({ side, symbol, confidence: signals.parity.scores[signals.parity.topParity] });
    }
    if (signals.cycle) {
      candidates.push({ side: 'matches', symbol, barrier: signals.cycle.topDigit, confidence: signals.cycle.scores[signals.cycle.topDigit] });
      candidates.push({ side: 'differs', symbol, barrier: signals.cycle.bottomDigit, confidence: signals.cycle.scores[signals.cycle.bottomDigit] });
    }
    if (signals.overUnder) {
      candidates.push({ side: signals.overUnder.side, symbol, barrier: signals.overUnder.threshold, confidence: signals.overUnder.confidence });
    }
    const momentum = runMomentumCycle(symbol, getPriceHistory(symbol));
    if (momentum.ready) {
      candidates.push({ side: momentum.side, symbol, confidence: momentum.confidence });
    }
  }
  if (candidates.length === 0) return null;
  return candidates.reduce((best, c) => (c.confidence > best.confidence ? c : best));
}

const runtimes = new Map(); // userId -> UserBotRuntime

export function getRuntime(userId) {
  let rt = runtimes.get(userId);
  if (!rt) { rt = new UserBotRuntime(userId); runtimes.set(userId, rt); }
  return rt;
}

export function removeRuntime(userId) {
  const rt = runtimes.get(userId);
  if (rt) { rt.disconnect(); runtimes.delete(userId); }
}

let loopTimer = null;
export function startBotLoop() {
  if (loopTimer) return;
  loopTimer = setInterval(() => {
    for (const rt of runtimes.values()) {
      if (rt.isRunningAny()) rt.tick().catch((err) => console.error('[bots] tick error', err));
    }
  }, 1000);
}

export function stopBotLoop() {
  if (loopTimer) { clearInterval(loopTimer); loopTimer = null; }
}
