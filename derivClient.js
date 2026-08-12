import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { runAnalysisCycle, recordOutcome, getAccuracy } from './analysisEngine.js';
import { onTick as mlOnTick, stop as mlStop } from './mlEngine.js';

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
let reconnectAttempts = 0;
let reconnectTimer = null;
let keepaliveTimer = null;
let phaseTimer = null;
let reqIdCounter = 1;
const pendingRequests = new Map();

export const markets = new Map(); // symbol -> { name }
const state = new Map(); // symbol -> { digits: [], lastPrice: null, tickCount: 0 }
const phases = new Map(); // symbol -> { phase, remaining }
const cycleResults = new Map(); // symbol -> latest frozen analysis result

let mlSymbol = null; // symbol the ML model is currently running/training on, or null
let lastMlResult = null;
let currentStatus = 'connecting';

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
  };
}

export function getAllSnapshots() {
  return [...markets.keys()].map((symbol) => getSnapshot(symbol));
}

function subscribeSymbol(symbol, index) {
  setTimeout(() => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ ticks: symbol, subscribe: 1 }));
  }, index * STAGGER_MS);
}

async function discoverAndSubscribeMarkets() {
  const data = await send({ active_symbols: 'brief' });
  const volatilityMarkets = (data.active_symbols || []).filter(
    (s) => s.market === 'synthetic_index' && /volatility/i.test(s.underlying_symbol_name)
  );

  markets.clear();
  volatilityMarkets.forEach((s) => {
    markets.set(s.underlying_symbol, { name: s.underlying_symbol_name });
    if (!state.has(s.underlying_symbol)) {
      state.set(s.underlying_symbol, { digits: [], lastPrice: null, tickCount: 0 });
    }
    if (!phases.has(s.underlying_symbol)) {
      phases.set(s.underlying_symbol, initialPhase());
    }
  });

  bus.emit('markets', getAllSnapshots());

  [...markets.keys()].forEach((symbol, i) => subscribeSymbol(symbol, i));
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
        const s = state.get(symbol);
        const actualDigit = s && s.digits.length ? s.digits[s.digits.length - 1] : undefined;
        if (prevResult && actualDigit !== undefined) {
          recordOutcome(symbol, prevResult.topDigit, actualDigit);
          bus.emit('accuracy', { symbol, accuracy: getAccuracy(symbol) });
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
      s.lastPrice = quote;
      s.tickCount += 1;
      bus.emit('tick', { symbol, digit, quote, tickCount: s.tickCount });

      if (symbol === mlSymbol) {
        mlOnTick(symbol, digit)
          .then((result) => {
            lastMlResult = result;
            bus.emit('ml', result);
          })
          .catch((err) => console.error('[ml] training step failed', err));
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
  if (mlSymbol && mlSymbol !== symbol) mlStop(mlSymbol);
  mlSymbol = symbol;
  lastMlResult = null;
  return true;
}

export function stopMlTracking() {
  if (mlSymbol) mlStop(mlSymbol);
  mlSymbol = null;
  lastMlResult = null;
}

export function getMlState() {
  return { symbol: mlSymbol, lastResult: lastMlResult };
}
