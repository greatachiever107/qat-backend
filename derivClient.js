import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { runAnalysisCycle, recordOutcome, getAccuracy, recordDiffersOutcome, getDiffersAccuracy } from './analysisEngine.js';
import { runParityCycle, recordParityOutcome, getParityAccuracy, parityOf } from './evenOddEngine.js';
import { persistParityOutcome } from './parityPersistence.js';
import { onTick as mlOnTick, stop as mlStop } from './mlEngine.js';
import { onTick as classicalOnTick, stop as classicalStop } from './classicalMlEngine.js';
import { combineEnsemble, recordEnsembleOutcome, reset as ensembleReset } from './ensembleEngine.js';

// Same endpoint we confirmed working via charts.deriv.com's own network
// traffic — no app_id needed for anonymous public market data.
const WS_URL = 'wss://api-core.deriv.com/options/v1/ws/public';

const MAX_BUFFER = 500;
const STAGGER_MS = 750; // space out subscribe requests, per Deriv support's guidance
const PING_INTERVAL_MS = 30000;

const UPCOMING_SECONDS = 10;
const ENTRY_SECONDS = 5;
const EXECUTE_SECONDS = 2;

export const bus = new EventEmitter();

let ws = null;
let currentStatus = 'connecting'; // last known status, so newly-connected browser clients can be told immediately instead of waiting for the next change
let reconnectAttempts = 0;
let reconnectTimer = null;
let keepaliveTimer = null;
let phaseTimer = null;
let reqIdCounter = 1;
const pendingRequests = new Map();

const PRICE_BUFFER_MAX = 100; // enough for the slow SMA in momentumEngine.js with headroom

export const markets = new Map(); // symbol -> { name }
const state = new Map(); // symbol -> { digits: [], prices: [], lastPrice: null, tickCount: 0 }
const phases = new Map(); // symbol -> { phase, remaining }
const cycleResults = new Map(); // symbol -> latest frozen analysis result
const parityResults = new Map(); // symbol -> latest frozen parity analysis result
const parityOutcomeLog = new Map(); // symbol -> recent [{ predicted, actual, correct, timestamp }], most recent last
const PARITY_OUTCOME_LOG_MAX = 30;

let mlSymbol = null; // symbol the ML model is currently running/training on, or null
let lastMlResult = null;
let lastClassicalResult = null;
let lastEnsembleResult = null;

function emitStatus(status) {
  currentStatus = status;
  bus.emit('status', status);
}

export function getStatus() {
  return currentStatus;
}

function send(request) {
  return new Promise((resolve, reject) => {
    const req_id = reqIdCounter++;
    pendingRequests.set(req_id, { resolve, reject });
    ws.send(JSON.stringify({ ...request, req_id }));
  });
}

function extractLastDigit(quote) {
  const str = quote.toString();
  const lastChar = str[str.length - 1];
  if (/[0-9]/.test(lastChar)) return parseInt(lastChar, 10);
  return parseInt(str.replace('.', '').slice(-1), 10);
}

function initialPhase() {
  return { phase: 'upcoming', remaining: UPCOMING_SECONDS };
}

function advancePhase({ phase, remaining }) {
  const n = remaining - 1;
  if (n > 0) return { phase, remaining: n };
  if (phase === 'upcoming') return { phase: 'entry', remaining: ENTRY_SECONDS };
  if (phase === 'entry') return { phase: 'execute', remaining: EXECUTE_SECONDS };
  return { phase: 'upcoming', remaining: UPCOMING_SECONDS };
}

function runCycle(symbol) {
  const s = state.get(symbol);
  if (!s || s.digits.length === 0) return;
  const result = runAnalysisCycle(symbol, s.digits.slice(-100));
  cycleResults.set(symbol, result);
  bus.emit('cycle', { symbol, result });

  // Same buffer, same cadence — a parity-only read of the same real data,
  // not a second data source.
  const parityResult = runParityCycle(symbol, s.digits.slice(-100));
  parityResults.set(symbol, parityResult);
  bus.emit('parity', { symbol, result: parityResult });
}

export function getSnapshot(symbol) {
  const s = state.get(symbol) || { digits: [], lastPrice: null, tickCount: 0 };
  const marketInfo = markets.get(symbol) || {};
  return {
    symbol,
    name: marketInfo.name || symbol,
    digits: s.digits.slice(), // full retained buffer — client appends incrementally from here
    lastPrice: s.lastPrice,
    tickCount: s.tickCount,
    phase: phases.get(symbol) || initialPhase(),
    cycle: cycleResults.get(symbol) || null,
    accuracy: getAccuracy(symbol),
    differsAccuracy: getDiffersAccuracy(symbol),
    parity: parityResults.get(symbol) || null,
    parityAccuracy: getParityAccuracy(symbol),
    parityOutcomes: parityOutcomeLog.get(symbol) || [],
  };
}

export function getAllSnapshots() {
  return [...markets.keys()].map((symbol) => getSnapshot(symbol));
}

// Recent quotes for a symbol, most recent last. Used by momentumEngine.js
// for Rise/Fall bots — kept out of getSnapshot()'s broadcast payload since
// nothing on the frontend chart needs the raw price series today.
export function getPriceHistory(symbol) {
  const s = state.get(symbol);
  return s ? s.prices.slice() : [];
}

// Current top digit-match pick, parity pick, and over/under lean for a
// symbol in one call — the read the bot engine needs each decision cycle.
export function getLatestSignals(symbol) {
  const cycle = cycleResults.get(symbol) || null;
  const parity = parityResults.get(symbol) || null;
  let overUnder = null;
  if (cycle) {
    const threshold = 5;
    let overP = 0, underP = 0;
    cycle.scores.forEach((score, d) => {
      if (d > threshold) overP += score;
      else if (d < threshold) underP += score;
    });
    overUnder = { side: overP >= underP ? 'over' : 'under', confidence: Math.max(overP, underP), threshold };
  }
  return { cycle, parity, overUnder };
}

function subscribeSymbol(symbol, index) {
  setTimeout(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ ticks: symbol, subscribe: 1 }));
  }, index * STAGGER_MS);
}

const MARKETS_CACHE_TTL_MS = 10 * 60 * 1000; // reuse the discovered list across reconnects instead of re-calling active_symbols every time
const RATE_LIMIT_RETRY_MS = 60 * 1000; // active_symbols has a tight rate limit on the public/anonymous endpoint
let marketsCache = { list: null, fetchedAt: 0 }; // list: [{ symbol, name }]
let discoveryRetryTimer = null;

// Deriv's standard volatility index lineup — stable, long-standing product
// names. Used only as a last resort when active_symbols is rate-limited
// AND this process has no successful discovery yet (e.g. right after a
// restart), so the app still comes up instead of showing nothing. Gets
// replaced by the real discovered list the moment active_symbols succeeds.
const FALLBACK_MARKETS = [
  { symbol: 'R_10', name: 'Volatility 10 Index' },
  { symbol: 'R_25', name: 'Volatility 25 Index' },
  { symbol: 'R_50', name: 'Volatility 50 Index' },
  { symbol: 'R_75', name: 'Volatility 75 Index' },
  { symbol: 'R_100', name: 'Volatility 100 Index' },
  { symbol: '1HZ10V', name: 'Volatility 10 (1s) Index' },
  { symbol: '1HZ25V', name: 'Volatility 25 (1s) Index' },
  { symbol: '1HZ50V', name: 'Volatility 50 (1s) Index' },
  { symbol: '1HZ75V', name: 'Volatility 75 (1s) Index' },
  { symbol: '1HZ100V', name: 'Volatility 100 (1s) Index' },
];

function applyMarketList(list) {
  markets.clear();
  list.forEach(({ symbol, name }) => {
    markets.set(symbol, { name });
    if (!state.has(symbol)) state.set(symbol, { digits: [], prices: [], lastPrice: null, tickCount: 0 });
    if (!phases.has(symbol)) phases.set(symbol, initialPhase());
  });

  bus.emit('markets', getAllSnapshots());
  [...markets.keys()].forEach((symbol, i) => subscribeSymbol(symbol, i));
}

async function discoverAndSubscribeMarkets() {
  if (discoveryRetryTimer) { clearTimeout(discoveryRetryTimer); discoveryRetryTimer = null; }

  // Reuse a recent market list instead of hitting active_symbols again —
  // the endpoint's rate limit on this call is tight enough that repeated
  // reconnects (dev restarts, brief disconnects) can trip it easily, and
  // the list of available markets essentially never changes minute to
  // minute anyway.
  if (marketsCache.list && Date.now() - marketsCache.fetchedAt < MARKETS_CACHE_TTL_MS) {
    applyMarketList(marketsCache.list);
    return;
  }

  try {
    const data = await send({ active_symbols: 'brief' });
    const volatilityMarkets = (data.active_symbols || []).filter(
      (s) => s.market === 'synthetic_index' && /volatility/i.test(s.underlying_symbol_name)
    );
    const list = volatilityMarkets.map((s) => ({ symbol: s.underlying_symbol, name: s.underlying_symbol_name }));
    marketsCache = { list, fetchedAt: Date.now() };
    applyMarketList(list);
  } catch (err) {
    const rateLimited = /rate limit/i.test(err.message);
    if (rateLimited && marketsCache.list) {
      // We've successfully fetched before this process — fall back to the
      // stale list rather than showing nothing while we wait out the limit.
      console.warn('[deriv] active_symbols rate-limited, reusing last known market list');
      applyMarketList(marketsCache.list);
    } else if (rateLimited) {
      // No successful fetch yet this process (e.g. right after a restart
      // that's still inside the rate-limit window) — use the known static
      // list so the app is usable, then let the retry below pick up the
      // real discovered list once the limit clears.
      console.warn('[deriv] active_symbols rate-limited with no cached list — using static fallback markets');
      applyMarketList(FALLBACK_MARKETS);
    } else {
      console.error('[deriv] failed to discover markets', err);
    }

    if (rateLimited) {
      console.warn(`[deriv] will retry active_symbols in ${RATE_LIMIT_RETRY_MS / 1000}s`);
      discoveryRetryTimer = setTimeout(() => {
        if (ws && ws.readyState === WebSocket.OPEN) discoverAndSubscribeMarkets();
      }, RATE_LIMIT_RETRY_MS);
    } else {
      throw err; // non-rate-limit errors bubble up to the existing catch/log in connect()
    }
  }
}

function startPhaseLoop() {
  if (phaseTimer) clearInterval(phaseTimer);
  phaseTimer = setInterval(() => {
    for (const symbol of markets.keys()) {
      const prev = phases.get(symbol) || initialPhase();
      const next = advancePhase(prev);
      phases.set(symbol, next);
      bus.emit('phase', { symbol, phase: next });

      if (prev.phase === 'execute' && next.phase === 'upcoming') {
        const prevResult = cycleResults.get(symbol);
        const prevParityResult = parityResults.get(symbol);
        const s = state.get(symbol);
        const actualDigit = s && s.digits.length ? s.digits[s.digits.length - 1] : undefined;
        if (prevResult && actualDigit !== undefined) {
          recordOutcome(symbol, prevResult.topDigit, actualDigit);
          recordDiffersOutcome(symbol, prevResult.bottomDigit, actualDigit);
          bus.emit('accuracy', { symbol, accuracy: getAccuracy(symbol), differsAccuracy: getDiffersAccuracy(symbol) });
        }
        if (prevParityResult && actualDigit !== undefined) {
          const predictedParity = prevParityResult.topParity;
          const actualParity = parityOf(actualDigit);
          recordParityOutcome(symbol, predictedParity, actualParity);
          persistParityOutcome(symbol, predictedParity, actualParity);
          const accuracy = getParityAccuracy(symbol);
          bus.emit('parityAccuracy', { symbol, accuracy });

          // Broadcast the exact pair that was just scored, not just the
          // updated cumulative percentage — so any UI showing a call-by-call
          // log is guaranteed to match the number it's shown next to,
          // instead of the two being computed by different code paths.
          const outcome = { predicted: predictedParity, actual: actualParity, correct: predictedParity === actualParity, timestamp: Date.now() };
          let log = parityOutcomeLog.get(symbol);
          if (!log) { log = []; parityOutcomeLog.set(symbol, log); }
          log.push(outcome);
          if (log.length > PARITY_OUTCOME_LOG_MAX) log.shift();
          bus.emit('parityOutcome', { symbol, outcome });
        }
        runCycle(symbol);
      }
    }
  }, 1000);
}

function connect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  emitStatus('connecting');

  ws = new WebSocket(WS_URL);

  ws.on('open', async () => {
    reconnectAttempts = 0;
    emitStatus('live');
    console.log('[deriv] connected');

    ws.send(JSON.stringify({ forget_all: 'ticks' }));

    try {
      await discoverAndSubscribeMarkets();
    } catch (err) {
      console.error('[deriv] failed to discover markets', err);
    }

    if (keepaliveTimer) clearInterval(keepaliveTimer);
    keepaliveTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ping: 1 }));
    }, PING_INTERVAL_MS);

    startPhaseLoop();
  });

  ws.on('message', (raw) => {
    const data = JSON.parse(raw.toString());

    if (data.req_id && pendingRequests.has(data.req_id)) {
      const { resolve, reject } = pendingRequests.get(data.req_id);
      pendingRequests.delete(data.req_id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data);
      return;
    }

    if (data.error) {
      console.error('[deriv] API error:', data.error);
      return;
    }

    if (data.msg_type === 'tick' && data.tick) {
      const { symbol, quote } = data.tick;
      const s = state.get(symbol);
      if (!s) return;
      const digit = extractLastDigit(quote);
      s.digits.push(digit);
      if (s.digits.length > MAX_BUFFER) s.digits.shift();
      s.prices.push(Number(quote));
      if (s.prices.length > PRICE_BUFFER_MAX) s.prices.shift();
      s.lastPrice = quote;
      s.tickCount += 1;
      bus.emit('tick', { symbol, digit, quote, tickCount: s.tickCount });

      if (symbol === mlSymbol) {
        recordEnsembleOutcome(symbol, digit);

        // Run independently and catch separately — one model erroring on a
        // given tick must never block the others from broadcasting. Under
        // Promise.all, a single rejection (e.g. a flaky RF/GBM retrain)
        // silently dropped every model's update for that tick, including
        // otherwise-healthy ones like LSTM.
        const lstmPromise = mlOnTick(symbol, digit).catch((err) => {
          console.error('[ml] LSTM training step failed', err);
          return null;
        });
        const classicalPromise = classicalOnTick(symbol, digit).catch((err) => {
          console.error('[ml] classical training step failed', err);
          return null;
        });

        Promise.all([lstmPromise, classicalPromise]).then(([lstmResult, classicalResult]) => {
          if (lstmResult) {
            lastMlResult = lstmResult;
            bus.emit('ml', lstmResult);
          }
          if (classicalResult) {
            lastClassicalResult = classicalResult;
            bus.emit('classicalMl', classicalResult);
          }

          const statResult = cycleResults.get(symbol);
          const models = [
            statResult && { name: 'statistical', scores: statResult.scores, accuracy: getAccuracy(symbol) },
            lstmResult && { name: 'lstm', scores: lstmResult.scores, accuracy: lstmResult.accuracy },
            classicalResult && { name: 'logreg', scores: classicalResult.logreg.scores, accuracy: classicalResult.logreg.accuracy },
            classicalResult && { name: 'randomForest', scores: classicalResult.rf.scores, accuracy: classicalResult.rf.accuracy },
            classicalResult && { name: 'gradientBoosting', scores: classicalResult.gbm.scores, accuracy: classicalResult.gbm.accuracy },
            classicalResult && { name: 'hmm', scores: classicalResult.hmm.scores, accuracy: classicalResult.hmm.accuracy },
          ].filter(Boolean);

          lastEnsembleResult = combineEnsemble(symbol, models);
          bus.emit('ensemble', lastEnsembleResult);
        });
      }
    }
  });

  ws.on('error', (err) => {
    console.error('[deriv] WebSocket error:', err.message);
  });

  ws.on('close', (code, reason) => {
    console.warn(`[deriv] closed. code=${code} reason="${reason}"`);
    if (keepaliveTimer) { clearInterval(keepaliveTimer); keepaliveTimer = null; }
    if (phaseTimer) { clearInterval(phaseTimer); phaseTimer = null; }
    emitStatus(`disconnected (code ${code}) — retrying…`);
    reconnectAttempts += 1;
    const delay = Math.min(1000 * 2 ** reconnectAttempts, 15000);
    reconnectTimer = setTimeout(connect, delay);
  });
}

export function start() {
  connect();
}

export function startMlTracking(symbol) {
  if (!markets.has(symbol)) return false;
  if (mlSymbol && mlSymbol !== symbol) {
    mlStop(mlSymbol);
    classicalStop(mlSymbol);
    ensembleReset(mlSymbol);
  }
  mlSymbol = symbol;
  lastMlResult = null;
  lastClassicalResult = null;
  lastEnsembleResult = null;
  return true;
}

export function stopMlTracking() {
  if (mlSymbol) {
    mlStop(mlSymbol);
    classicalStop(mlSymbol);
    ensembleReset(mlSymbol);
  }
  mlSymbol = null;
  lastMlResult = null;
  lastClassicalResult = null;
  lastEnsembleResult = null;
}

export function getMlState() {
  return {
    symbol: mlSymbol,
    lastResult: lastMlResult,
    lastClassicalResult,
    lastEnsembleResult,
  };
}


