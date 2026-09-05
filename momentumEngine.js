// Rise/Fall momentum signal.
//
// Unlike the digit and parity engines, price movement on Deriv's
// synthetic volatility indices is NOT independent tick-to-tick the way
// the last digit is — each index follows a real (simulated) price path
// with its own volatility setting, so a short vs. long moving-average
// crossover is a legitimate, standard technical read of that path, not a
// dressed-up random number. That said: this is a short-horizon momentum
// read, not a forecast — it tells you which direction the price has been
// leaning over the last few ticks, nothing more, and it will whipsaw in
// choppy conditions like any SMA crossover does.

const DEFAULT_FAST_PERIOD = 5;
const DEFAULT_SLOW_PERIOD = 20;

function sma(values, period) {
  if (values.length < period) return null;
  const slice = values.slice(-period);
  return slice.reduce((a, b) => a + b, 0) / period;
}

// prices: array of recent quotes (numbers), most recent last.
// fastPeriod/slowPeriod: optional, user-tunable sensitivity — a shorter
// fast period (or a fast/slow pair closer together) reacts to smaller,
// more recent price moves, giving more entries but more noise/whipsaw; a
// longer pair is steadier but slower to react and needs more buffered
// ticks before it's "ready". Defaults match the original fixed 5/20
// behavior. Bounded by how much price history derivClient.js actually
// keeps (PRICE_BUFFER_MAX = 100) — a slowPeriod above that can never
// reach `ready: true`.
export function runMomentumCycle(symbol, prices, fastPeriod = DEFAULT_FAST_PERIOD, slowPeriod = DEFAULT_SLOW_PERIOD) {
  const fast = sma(prices, fastPeriod);
  const slow = sma(prices, slowPeriod);

  if (fast === null || slow === null) {
    return { symbol, timestamp: Date.now(), ready: false, side: null, confidence: 0, sampleSize: prices.length };
  }

  // Spread as a fraction of the slow average — a small, market-agnostic
  // way to express "how separated are the two averages" without needing
  // to know each index's absolute price scale. Squashed into a 50-100%
  // confidence-style range purely for display consistency with the other
  // engines' score outputs — it is not a probability.
  const spread = (fast - slow) / (slow || 1);
  const side = spread >= 0 ? 'rise' : 'fall';
  const confidence = Math.min(100, 50 + Math.abs(spread) * 5000);

  return { symbol, timestamp: Date.now(), ready: true, side, confidence, fast, slow, sampleSize: prices.length };
}

// Running accuracy tracker, same shape as the other engines — logs each
// cycle's predicted direction against the direction price actually moved
// by the next check-in, so drift (or lack of any real edge) is visible.
const accuracyLog = new Map(); // symbol -> { correct, total }

export function recordMomentumOutcome(symbol, predictedSide, actualSide) {
  let log = accuracyLog.get(symbol);
  if (!log) { log = { correct: 0, total: 0 }; accuracyLog.set(symbol, log); }
  log.total += 1;
  if (predictedSide === actualSide) log.correct += 1;
}

export function getMomentumAccuracy(symbol) {
  const log = accuracyLog.get(symbol);
  if (!log || log.total === 0) return null;
  return { pct: Math.round((log.correct / log.total) * 100), n: log.total };
}
