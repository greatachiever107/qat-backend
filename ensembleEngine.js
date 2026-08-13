// Combines every model this project runs — the statistical score
// (frequency + gap + Markov), the online LSTM, and the classical ML
// models (logistic regression, random forest, gradient boosting, HMM)
// — into one blended distribution over the next digit. Weights are
// adaptive: each model's own tracked accuracy sets its vote, so a
// model that isn't beating chance stops pulling the blend anywhere.
// On genuinely random data every model's accuracy should converge to
// ~10%, so the ensemble should too — that convergence is the honesty
// check, same as everywhere else in this project.

const NUM_DIGITS = 10;
const BASELINE_WEIGHT = 10; // pct — what an untested model is assumed worth (same as chance)

const accuracyLog = new Map(); // symbol -> { correct, total }
const lastTopDigit = new Map(); // symbol -> last ensemble top digit

function weightFor(accuracy) {
  // Accuracy is a {pct, n} object or null. Give more-tested, better
  // models more say — but never let one model's early luck dominate a
  // small sample.
  if (!accuracy || accuracy.n < 10) return BASELINE_WEIGHT;
  return Math.max(accuracy.pct, 1);
}

// models: array of { name, scores: number[10], accuracy: {pct,n}|null }
// Any entry may be omitted (model not trained/running yet).
export function combineEnsemble(symbol, models) {
  const active = models.filter((m) => m.scores);
  const combined = new Array(NUM_DIGITS).fill(0);
  let totalWeight = 0;

  active.forEach(({ scores, accuracy }) => {
    const w = weightFor(accuracy);
    totalWeight += w;
    for (let d = 0; d < NUM_DIGITS; d++) combined[d] += scores[d] * w;
  });

  const finalScores = totalWeight > 0
    ? combined.map((v) => v / totalWeight)
    : new Array(NUM_DIGITS).fill(10);

  let topDigit = 0;
  for (let d = 1; d < NUM_DIGITS; d++) if (finalScores[d] > finalScores[topDigit]) topDigit = d;

  lastTopDigit.set(symbol, topDigit);

  return {
    symbol,
    scores: finalScores,
    topDigit,
    contributors: active.map(({ name, accuracy }) => ({ name, weight: weightFor(accuracy), accuracy })),
    accuracy: getAccuracy(symbol),
  };
}

export function recordEnsembleOutcome(symbol, actualDigit) {
  const predicted = lastTopDigit.get(symbol);
  if (predicted === undefined) return;
  let log = accuracyLog.get(symbol);
  if (!log) { log = { correct: 0, total: 0 }; accuracyLog.set(symbol, log); }
  log.total += 1;
  if (predicted === actualDigit) log.correct += 1;
}

export function getAccuracy(symbol) {
  const log = accuracyLog.get(symbol);
  if (!log || log.total === 0) return null;
  return { pct: Math.round((log.correct / log.total) * 100), n: log.total };
}

export function reset(symbol) {
  accuracyLog.delete(symbol);
  lastTopDigit.delete(symbol);
}
