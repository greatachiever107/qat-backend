// Standalone, experimental. Deliberately NOT built on evenOddEngine.js or
// analysisEngine.js, and shares no state with them — this is a genuinely
// different hypothesis, not a restyled version of the frequency-counting
// approach the other bots use.
//
// The hypothesis: a synthetic index's "last digit" is the last digit of
// the actual price value at that tick — it isn't a separate random draw
// bolted onto the price, it IS part of the price. So while raw digit
// FREQUENCY carries no forward-looking information (that's just counting
// past independent draws), it's at least a coherent question — not yet
// answered, untested by this codebase before now — whether the local
// DIRECTION of price movement has any relationship to whether the
// resulting digit lands even or odd. This engine tests that question by
// betting on it, rather than assuming the answer either way.
//
// Be clear-eyed about this: it's entirely possible price direction and
// last-digit parity are just as unrelated as digit history is to future
// digits — synthetic index engines can easily be built so the fractional/
// last-digit component is independent of the integer trend component. This
// bot is how you'd actually find out, empirically, rather than guessing.
// Treat early results the same way you'd treat the other bots' — small
// sample sizes are noise, not proof either way.

const FAST_PERIOD = 3;
const SLOW_PERIOD = 15;

function sma(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

// prices: array of recent quotes (numbers), most recent last.
// Returns a side ('even' bet on upward momentum, 'odd' on downward) and a
// confidence built the same display-friendly way as the other engines —
// a description of how separated the two averages currently are, not a
// probability of the bet winning.
export function runPriceTrendCycle(symbol, prices) {
  const fast = sma(prices, FAST_PERIOD);
  const slow = sma(prices, SLOW_PERIOD);

  if (fast === null || slow === null) {
    return { symbol, timestamp: Date.now(), ready: false, side: null, confidence: 0, sampleSize: prices.length };
  }

  const spread = (fast - slow) / (slow || 1);
  // The even/odd mapping here is arbitrary by necessity — there's no
  // established theory to derive it from, since this is the untested
  // hypothesis itself. "Uptrend -> even" is simply the chosen direction
  // to test; if it were "wrong" you'd expect the opposite (odd on
  // uptrend) to perform just as well, and swapping the mapping is a
  // one-line change if the data ever suggests it's worth trying.
  const side = spread >= 0 ? 'even' : 'odd';
  const confidence = Math.min(100, 50 + Math.abs(spread) * 5000);

  return { symbol, timestamp: Date.now(), ready: true, side, confidence, fast, slow, sampleSize: prices.length };
}

// Same accuracy-tracking shape as the other engines, kept fully separate
// so this bot's real performance is never blended into another engine's
// numbers.
const accuracyLog = new Map();

export function recordTrendOutcome(symbol, predictedSide, actualSide) {
  let log = accuracyLog.get(symbol);
  if (!log) { log = { correct: 0, total: 0 }; accuracyLog.set(symbol, log); }
  log.total += 1;
  if (predictedSide === actualSide) log.correct += 1;
}

export function getTrendAccuracy(symbol) {
  const log = accuracyLog.get(symbol);
  if (!log || log.total === 0) return null;
  return { pct: Math.round((log.correct / log.total) * 100), n: log.total };
}
