import express from 'express';
import cors from 'cors';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import {
  bus,
  start,
  getAllSnapshots,
  markets,
  startMlTracking,
  stopMlTracking,
  getMlState,
  getStatus,
} from './derivClient.js';
import { verifyToken, hasActiveSubscription, supabaseConfigured } from './supabaseAdmin.js';
import { createCheckoutSession, createPortalSession, handleStripeWebhook, stripeConfigured } from './billing.js';
import { createPaystackCheckout, cancelPaystackSubscription, handlePaystackWebhook, paystackConfigured } from './paystackBilling.js';
import { cryptoPaymentInfo, verifyUsdtPayment, creditCryptoPayment, cryptoConfigured } from './cryptoBilling.js';
import { saveDerivAccount, getDerivAccount, removeDerivAccount, getValidAccessToken, derivAccountsConfigured, DerivReconnectRequiredError } from './derivAccounts.js';
import { exchangeCodeForToken, fetchAccounts, derivOAuthConfigured } from './derivOAuth.js';
import { BOT_DEFINITIONS, bus as botBus, getRuntime, removeRuntime, startBotLoop } from './botEngine.js';

const PORT = process.env.PORT || 3001;
const FRONTEND_URL = process.env.FRONTEND_URL || null; // set this in production to restrict CORS to your deployed frontend

const app = express();
app.use(cors({ origin: FRONTEND_URL || true })); // `true` reflects the request origin — fine for a public API with no cookies/credentials involved

// Simple health check — also what Render's health-check (and the
// keep-alive workflow) pings
app.get('/', (req, res) => {
  res.json({ status: 'ok', markets: markets.size });
});

// --- Billing routes -----------------------------------------------------
// The Stripe webhook needs the RAW request body for signature
// verification, so it's registered with express.raw() BEFORE the
// express.json() middleware below — once express.json() has parsed a
// body, the original bytes are gone and signature verification will
// always fail.
app.post('/api/billing/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const eventType = await handleStripeWebhook(req.body, req.headers['stripe-signature']);
    res.json({ received: true, type: eventType });
  } catch (err) {
    console.error('[billing] stripe webhook error', err.message);
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/billing/paystack/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const eventType = await handlePaystackWebhook(req.body, req.headers['x-paystack-signature']);
    res.json({ received: true, type: eventType });
  } catch (err) {
    console.error('[billing] paystack webhook error', err.message);
    res.status(400).json({ error: err.message });
  }
});

app.use(express.json());

// Shared helper: pulls "Authorization: Bearer <token>" off the request,
// verifies it against Supabase, and attaches { user, profile } to req —
// or responds 401/402 and returns null so the route handler can bail out.
async function requireAuth(req, res, { requireSubscription = false } = {}) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const result = token ? await verifyToken(token) : null;

  if (!result) {
    res.status(401).json({ error: 'Not signed in.' });
    return null;
  }
  if (requireSubscription && !hasActiveSubscription(result.profile)) {
    res.status(402).json({ error: 'An active subscription is required.' });
    return null;
  }
  return result;
}

app.post('/api/billing/checkout', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const url = await createCheckoutSession(auth.user, auth.profile);
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/billing/portal', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const url = await createPortalSession(auth.profile);
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/billing/paystack/checkout', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    const url = await createPaystackCheckout(auth.user);
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/billing/paystack/cancel', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  try {
    await cancelPaystackSubscription(auth.profile);
    res.json({ canceled: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Public — the wallet address and price aren't sensitive, and showing
// them doesn't require being signed in.
app.get('/api/billing/crypto/info', (req, res) => {
  res.json(cryptoPaymentInfo());
});

app.post('/api/billing/crypto/submit', async (req, res) => {
  const auth = await requireAuth(req, res);
  if (!auth) return;
  const { txHash } = req.body || {};
  if (typeof txHash !== 'string' || !txHash.trim()) {
    res.status(400).json({ error: 'Transaction hash is required.' });
    return;
  }
  try {
    const { amount } = await verifyUsdtPayment(txHash.trim());
    const { periodEnd } = await creditCryptoPayment(auth.user, txHash.trim(), amount);
    res.json({ verified: true, amount, periodEnd });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Deriv account linking (OAuth2 + PKCE) --------------------------------
// The frontend generates a PKCE code_verifier/state, redirects the user to
// Deriv's OAuth page, and Deriv redirects back with a `code`. The frontend
// then POSTs that code + the original code_verifier here — the token
// exchange itself MUST happen server-side, since a client_secret (if your
// app has one) should never reach the browser. See derivOAuth.js.
app.post('/api/deriv/oauth/exchange', async (req, res) => {
  const auth = await requireAuth(req, res, { requireSubscription: true });
  if (!auth) return;
  const { code, codeVerifier, redirectUri } = req.body || {};
  if (!code || !codeVerifier || !redirectUri) {
    res.status(400).json({ error: 'code, codeVerifier, and redirectUri are required.' });
    return;
  }
  try {
    const token = await exchangeCodeForToken({ code, codeVerifier, redirectUri });
    const accounts = await fetchAccounts(token.accessToken);
    if (!accounts.length) {
      res.status(400).json({ error: 'No Deriv accounts were returned for this login.' });
      return;
    }
    // Prefer the demo account by default — a safer default for a freshly
    // connected bot setup. The user can disconnect and reconnect if they
    // specifically want their real account linked instead.
    const chosen = accounts.find((a) => a.account_type === 'demo') || accounts[0];
    await saveDerivAccount(auth.user.id, {
      accountId: chosen.account_id,
      currency: chosen.currency,
      isVirtual: chosen.account_type === 'demo',
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt: token.expiresAt,
    });
    res.json({ linked: true, account: await getDerivAccount(auth.user.id) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/deriv/account', async (req, res) => {
  const auth = await requireAuth(req, res, { requireSubscription: true });
  if (!auth) return;
  try {
    res.json({ account: await getDerivAccount(auth.user.id) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/deriv/account', async (req, res) => {
  const auth = await requireAuth(req, res, { requireSubscription: true });
  if (!auth) return;
  try {
    removeRuntime(auth.user.id); // stop any running bots and close the trading session first
    await removeDerivAccount(auth.user.id);
    res.json({ removed: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Bots -----------------------------------------------------------------
app.get('/api/bots', (req, res) => {
  res.json({ bots: BOT_DEFINITIONS });
});

app.get('/api/bots/status', async (req, res) => {
  const auth = await requireAuth(req, res, { requireSubscription: true });
  if (!auth) return;
  const rt = getRuntime(auth.user.id);
  res.json({ running: rt.getStatus() });
});

app.post('/api/bots/:id/start', async (req, res) => {
  const auth = await requireAuth(req, res, { requireSubscription: true });
  if (!auth) return;
  const { stake, symbol, dailyLossLimit, fastPeriod, slowPeriod } = req.body || {};
  try {
    const account = await getDerivAccount(auth.user.id);
    if (!account) {
      res.status(400).json({ error: 'Connect your Deriv account before starting a bot.' });
      return;
    }
    const accessToken = await getValidAccessToken(auth.user.id); // auto-refreshes if needed
    const rt = getRuntime(auth.user.id);
    await rt.ensureSession({ accessToken, accountId: account.accountId, isVirtual: account.isVirtual, currency: account.currency });
    rt.startBot(req.params.id, { stake: Number(stake), symbol, dailyLossLimit: dailyLossLimit ? Number(dailyLossLimit) : 0, fastPeriod, slowPeriod });
    startBotLoop();
    res.json({ started: true, running: rt.getStatus() });
  } catch (err) {
    if (err instanceof DerivReconnectRequiredError) {
      res.status(409).json({ error: err.message, reconnectRequired: true });
      return;
    }
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/bots/:id/stop', async (req, res) => {
  const auth = await requireAuth(req, res, { requireSubscription: true });
  if (!auth) return;
  const rt = getRuntime(auth.user.id);
  rt.stopBot(req.params.id);
  res.json({ stopped: true, running: rt.getStatus() });
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcast(message) {
  const payload = JSON.stringify(message);
  wss.clients.forEach((client) => {
    if (client.readyState === client.OPEN) client.send(payload);
  });
}

// userId -> Set of that user's open sockets (usually one, but a user may
// have more than one tab open). Bot events are private to the user whose
// bots generated them, unlike market snapshots which broadcast to everyone.
const userClients = new Map();

function sendToUser(userId, message) {
  const set = userClients.get(userId);
  if (!set) return;
  const payload = JSON.stringify(message);
  set.forEach((client) => {
    if (client.readyState === client.OPEN) client.send(payload);
  });
}

wss.on('connection', async (client, req) => {
  // --- Auth + subscription gate ----------------------------------------
  // Checked before anything is ever sent on this socket. If Supabase
  // isn't configured yet, access is left open (setup-in-progress state,
  // not a real access decision) — once SUPABASE_URL/SERVICE_ROLE_KEY are
  // set, this becomes a real gate automatically with no code change.
  //
  // Wrapped in try/catch deliberately: any failure here (a malformed
  // URL, Supabase being briefly unreachable, etc.) must reject THIS one
  // connection, never crash the process — a crash here would drop every
  // other already-connected client and kill the shared Deriv connection
  // for everyone over one bad request.
  let userId = null;
  if (supabaseConfigured) {
    try {
      const { searchParams } = new URL(req.url, 'http://internal');
      const token = searchParams.get('token');
      const auth = token ? await verifyToken(token) : null;

      if (!auth || !hasActiveSubscription(auth.profile)) {
        client.close(4001, 'Unauthorized — sign in with an active subscription.');
        return;
      }
      userId = auth.user.id;
      client.userId = userId;
      let set = userClients.get(userId);
      if (!set) { set = new Set(); userClients.set(userId, set); }
      set.add(client);
    } catch (err) {
      console.error('[server] WS auth check failed', err.message);
      client.close(4001, 'Unauthorized — could not verify session.');
      return;
    }
  }

  console.log('[server] client connected, total:', wss.clients.size);

  // Send full current state immediately so a new client doesn't have to
  // wait for the next tick/cycle to see something — including the current
  // Deriv connection status, which otherwise only gets (re)broadcast the
  // moment it changes and would leave a newly-opened tab stuck showing
  // "connecting" forever if the backend was already connected beforehand.
  client.send(JSON.stringify({ type: 'status', status: getStatus() }));
  client.send(JSON.stringify({ type: 'snapshot', markets: getAllSnapshots() }));
  client.send(JSON.stringify({ type: 'mlState', ...getMlState() }));

  client.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (e) {
      return;
    }

    if (msg.type === 'ml:start' && typeof msg.symbol === 'string') {
      const ok = startMlTracking(msg.symbol);
      if (ok) broadcast({ type: 'mlState', ...getMlState() });
    } else if (msg.type === 'ml:stop') {
      stopMlTracking();
      broadcast({ type: 'mlState', ...getMlState() });
    }
  });

  client.on('close', () => {
    console.log('[server] client disconnected, total:', wss.clients.size);
    if (client.userId) {
      const set = userClients.get(client.userId);
      if (set) {
        set.delete(client);
        if (set.size === 0) userClients.delete(client.userId);
      }
    }
  });
});

botBus.on('tradePlaced', (payload) => sendToUser(payload.userId, { type: 'bot:tradePlaced', ...payload }));
botBus.on('trade', (payload) => sendToUser(payload.userId, { type: 'bot:trade', ...payload }));
botBus.on('botError', (payload) => sendToUser(payload.userId, { type: 'bot:error', ...payload }));
botBus.on('botPaused', (payload) => sendToUser(payload.userId, { type: 'bot:paused', ...payload }));
botBus.on('botReconnected', (payload) => sendToUser(payload.userId, { type: 'bot:reconnected', ...payload }));

bus.on('status', (status) => broadcast({ type: 'status', status }));
bus.on('markets', (snapshots) => broadcast({ type: 'snapshot', markets: snapshots }));
bus.on('tick', (payload) => broadcast({ type: 'tick', ...payload }));
bus.on('cycle', (payload) => broadcast({ type: 'cycle', ...payload }));
bus.on('phase', (payload) => broadcast({ type: 'phase', ...payload }));
bus.on('accuracy', (payload) => broadcast({ type: 'accuracy', ...payload }));
bus.on('parity', (payload) => broadcast({ type: 'parity', ...payload }));
bus.on('parityAccuracy', (payload) => broadcast({ type: 'parityAccuracy', ...payload }));
bus.on('parityOutcome', (payload) => broadcast({ type: 'parityOutcome', ...payload }));
bus.on('ml', (result) => broadcast({ type: 'ml', result }));
bus.on('classicalMl', (result) => broadcast({ type: 'classicalMl', result }));
bus.on('ensemble', (result) => broadcast({ type: 'ensemble', result }));

server.listen(PORT, () => {
  console.log(`[server] listening on port ${PORT}`);
  if (!supabaseConfigured) console.warn('[server] Supabase is not configured — running with NO access gate. See AUTH_BILLING_SETUP.md.');
  if (!stripeConfigured) console.warn('[server] Stripe is not configured — /api/billing/checkout (Stripe) will error until it is.');
  if (!paystackConfigured) console.warn('[server] Paystack is not configured — /api/billing/paystack/* will error until it is. See AUTH_BILLING_SETUP.md.');
  if (!cryptoConfigured) console.warn('[server] Crypto payment is not configured — /api/billing/crypto/* will error until it is. See AUTH_BILLING_SETUP.md.');
  if (!derivAccountsConfigured || !derivOAuthConfigured) console.warn('[server] Deriv account linking is not configured — set DERIV_APP_ID and DERIV_TOKEN_ENCRYPTION_KEY. See BOTS_SETUP.md.');
  start(); // begin the single shared Deriv connection
});
