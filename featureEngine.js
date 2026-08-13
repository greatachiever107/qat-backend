// Shared feature engineering for the classical ML models (logistic
// regression, random forest, gradient boosting). Turns a raw digit
// history into one fixed-length numeric vector: frequency, gap,
// Markov-row, entropy, streak, and odd/even features — the same
// signals analysisEngine.js already computes for the statistical
// model, packaged for a learner that wants a flat vector instead of
// a raw sequence.

const DIGITS = 10;

// digits: full buffer, most recent last. window: how many trailing
// digits to compute freq/gap/markov over (matches analysisEngine's
// use of the last 100).
export function buildFeatureVector(digits, window = 100) {
  const slice = digits.slice(-window);
  const n = slice.length || 1;

  // Frequency
  const counts = new Array(DIGITS).fill(0);
  slice.forEach((d) => counts[d]++);
  const freq = counts.map((c) => c / n);

  // Gap: ticks since each digit last appeared, normalized by window length
  const lastSeen = new Array(DIGITS).fill(-1);
  slice.forEach((d, i) => { lastSeen[d] = i; });
  const gap = lastSeen.map((last) => (last === -1 ? 1 : (slice.length - 1 - last) / n));

  // Markov row for the current last digit
  const trans = Array.from({ length: DIGITS }, () => new Array(DIGITS).fill(0));
  for (let i = 0; i < slice.length - 1; i++) trans[slice[i]][slice[i + 1]]++;
  const lastDigit = slice.length ? slice[slice.length - 1] : 0;
  const row = trans[lastDigit];
  const rowTotal = row.reduce((a, b) => a + b, 0) || 1;
  const markovRow = row.map((c) => c / rowTotal);

  // Entropy of the frequency distribution (0..log2(10))
  const entropy = -freq.reduce((sum, p) => (p > 0 ? sum + p * Math.log2(p) : sum), 0);

  // Current streak length (repeats of the same digit), normalized
  let streak = 1;
  for (let i = slice.length - 1; i > 0 && slice[i] === slice[i - 1]; i--) streak++;
  const streakNorm = Math.min(streak / 10, 1);

  // Odd/even ratio in window
  const oddCount = slice.filter((d) => d % 2 === 1).length;
  const oddRatio = oddCount / n;

  return [...freq, ...gap, ...markovRow, entropy / Math.log2(DIGITS), streakNorm, oddRatio];
}

export const FEATURE_LENGTH = DIGITS + DIGITS + DIGITS + 3; // 33
