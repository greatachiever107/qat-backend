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

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcast(message) {
  const payload = JSON.stringify(message);
  wss.clients.forEach((client) => {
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
  if (supabaseConfigured) {
    try {
      const { searchParams } = new URL(req.url, 'http://internal');
      const token = searchParams.get('token');
      const auth = token ? await verifyToken(token) : null;

      if (!auth || !hasActiveSubscription(auth.profile)) {
        client.close(4001, 'Unauthorized — sign in with an active subscription.');
        return;
      }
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
  });
});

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
  start(); // begin the single shared Deriv connection
});
