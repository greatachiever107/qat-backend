// Even/Odd (Parity) Analysis Engine
//
// Same approach as analysisEngine.js, collapsed from 10 digit classes down
// to 2 parity classes (even/odd). Computes frequency deviation, gap-since-
// last-seen, and a Markov transition signal from real tick history, then
// combines them with the same logged weights used for digit matching. This
// does NOT and cannot predict the next digit's parity: Deriv's synthetic
// index digits are independent and uniform, so parity is uniform too
// (~50/50). What this module does is compute real statistics and surface
// an honesty check (entropy + chi-square) alongside the score, and track
// its own long-run accuracy so any drift from ~50% is visible, not hidden.

const CLASSES = 2; // 0 = even, 1 = odd

export function parityOf(digit) {
  return digit % 2;
}

export function parityFrequencyVector(digits) {
  const counts = [0, 0];
  digits.forEach((d) => counts[parityOf(d)]++);
  const total = digits.length || 1;
  return counts.map((c) => (c / total) * 100);
}

// Same "overdue" framing as the digit engine's gapVector — a ratio > 1
// means this parity has gone longer than its own historical average gap.
// Described neutrally, not as evidence it's more likely next.
export function parityGapVector(digits) {
  const lastSeen = [-1, -1];
  const gapHistory = [[], []];
  digits.forEach((d, i) => {
    const p = parityOf(d);
    if (lastSeen[p] !== -1) gapHistory[p].push(i - lastSeen[p]);
    lastSeen[p] = i;
  });
  const n = digits.length;
  const currentGap = lastSeen.map((last) => (last === -1 ? n : n - 1 - last));
  const avgGap = gapHistory.map((g) => (g.length ? g.reduce((a, b) => a + b, 0) / g.length : 2));
  const raw = currentGap.map((g, i) => (avgGap[i] > 0 ? g / avgGap[i] : 1));
  const sum = raw.reduce((a, b) => a + b, 0) || 1;
  return raw.map((v) => (v / sum) * 100);
}

// 2x2 transition matrix P(next parity = j | current parity = i), returning
// the row for whichever parity currently sits at the end of the buffer.
export function parityMarkovVector(digits) {
  const counts = [[0, 0], [0, 0]];
  for (let i = 0; i < digits.length - 1; i++) {
    counts[parityOf(digits[i])][parityOf(digits[i + 1])]++;
  }
  const lastParity = parityOf(digits[digits.length - 1]);
  const row = counts[lastParity] || [0, 0];
  const total = row[0] + row[1];
  if (total === 0) return [50, 50]; // no transition data yet — uniform fallback
  return row.map((c) => (c / total) * 100);
}

export function parityShannonEntropy(freqVectorPct) {
  const probs = freqVectorPct.map((p) => p / 100);
  return -probs.reduce((sum, p) => (p > 0 ? sum + p * Math.log2(p) : sum), 0);
}

export const MAX_PARITY_ENTROPY = Math.log2(CLASSES); // 1 bit, perfectly uniform 50/50

function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  let p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  if (z > 0) p = 1 - p;
  return p;
}

// Chi-square goodness-of-fit against the uniform distribution, 1 d.o.f.
// (2 categories). For 1 d.o.f. the chi-square statistic is the square of a
// standard normal Z, so the p-value is exact via the normal CDF rather
// than the Wilson-Hilferty approximation used for the 10-class digit test
// (that approximation degrades at very low d.o.f.).
export function parityChiSquareTest(counts) {
  const n = counts[0] + counts[1];
  const expected = n / CLASSES;
  if (expected === 0) return { stat: 0, pValue: 1 };
  const stat = counts.reduce((sum, c) => sum + (c - expected) ** 2 / expected, 0);
  const z = Math.sqrt(stat);
  const pValue = Math.max(0, Math.min(1, 2 * (1 - normalCdf(z))));
  return { stat, pValue };
}

const WEIGHTS = { freq: 0.4, gap: 0.25, markov: 0.35 }; // same weighting convention as the digit engine

export function combineParitySignals(freqVec, gapVec, markovVec, weights = WEIGHTS) {
  const combined = freqVec.map(
    (_, i) => freqVec[i] * weights.freq + gapVec[i] * weights.gap + markovVec[i] * weights.markov
  );
  const sum = combined.reduce((a, b) => a + b, 0) || 1;
  return combined.map((v) => (v / sum) * 100);
}

// One full parity analysis cycle over the current digit buffer. Runs on
// the same buffer/cadence as the digit cycle — just a different read of
// the same real data, not a second data source.
export function runParityCycle(symbol, digits) {
  const counts = [0, 0];
  digits.forEach((d) => counts[parityOf(d)]++);

  const freqVec = parityFrequencyVector(digits);
  const gapVec = parityGapVector(digits);
  const markovVec = parityMarkovVector(digits);
  const scores = combineParitySignals(freqVec, gapVec, markovVec, WEIGHTS);

  const topParity = scores[1] > scores[0] ? 1 : 0; // 0 = even, 1 = odd

  const entropy = parityShannonEntropy(freqVec);
  const { stat, pValue } = parityChiSquareTest(counts);

  return {
    timestamp: Date.now(),
    symbol,
    scores, // [evenScore, oddScore]
    topParity, // "top-ranked parity this cycle" — not a prediction, not a guarantee
    entropy,
    maxEntropy: MAX_PARITY_ENTROPY,
    chiSquareStat: stat,
    chiSquarePValue: pValue,
    componentBreakdown: { freqVec, gapVec, markovVec },
    weights: WEIGHTS,
    sampleSize: digits.length,
  };
}

// Running accuracy tracker, per symbol — logs every cycle's top-ranked
// parity against the parity that actually arrived next. On genuinely
// random data this should hover near 50% long-run; if it doesn't, that's
// worth noticing, and it's surfaced rather than hidden.
const parityAccuracyLog = new Map(); // symbol -> { correct, total }

export function recordParityOutcome(symbol, topParity, actualParity) {
  let log = parityAccuracyLog.get(symbol);
  if (!log) {
    log = { correct: 0, total: 0 };
    parityAccuracyLog.set(symbol, log);
  }
  log.total += 1;
  if (topParity === actualParity) log.correct += 1;
}

export function getParityAccuracy(symbol) {
  const log = parityAccuracyLog.get(symbol);
  if (!log || log.total === 0) return null;
  return { pct: Math.round((log.correct / log.total) * 100), n: log.total, correct: log.correct };
}

// Sanity check, not auto-run: confirms the engine reports what it should
// on uniform-random synthetic data — entropy near 1 bit, chi-square
// p-value not tiny, neither parity's score wildly above ~50%. Call from
// the console (import and run manually) to verify the math is honest.
export function selfTestUniformRandom(n = 5000) {
  const digits = Array.from({ length: n }, () => Math.floor(Math.random() * 10));
  const result = runParityCycle('SELF_TEST', digits);
  const maxScore = Math.max(...result.scores);
  const pass =
    result.entropy > MAX_PARITY_ENTROPY * 0.97 &&
    result.chiSquarePValue > 0.01 &&
    maxScore < 65; // wider than the digit engine's 10-class threshold: a single
    // 2-class cycle snapshot has more natural sampling variance than a
    // 10-way split does. The metric that actually matters is sustained
    // accuracy over many cycles (see getParityAccuracy), which converges
    // to ~50% on random data even when one snapshot's score wobbles.
  return {
    pass,
    entropy: result.entropy,
    maxEntropy: MAX_PARITY_ENTROPY,
    chiSquarePValue: result.chiSquarePValue,
    maxScore,
    scores: result.scores,
  };
}
