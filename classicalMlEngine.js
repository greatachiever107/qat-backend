// Classical ML models to run alongside the statistical engine and the
// online LSTM: multinomial logistic regression, a random forest, a
// gradient-boosted ensemble, and a discrete HMM. Same ground rule as
// the rest of this project: these are real, fitted models on real
// tick data, not canned numbers — and the same caveat applies. Deriv's
// synthetic index digits are designed to be independent and uniform,
// so the mathematically correct output for any well-fit model here is
// still ~10% per digit. More models does not mean more signal on data
// that has none; it means more honest ways of confirming that, or of
// catching it if it's ever untrue.

import * as tf from '@tensorflow/tfjs';
import { RandomForestClassifier } from 'ml-random-forest';
import { DecisionTreeRegression } from 'ml-cart';
import { buildFeatureVector, FEATURE_LENGTH } from './featureEngine.js';

const NUM_DIGITS = 10;
// Batch models (RF/GBM/HMM) do real, non-trivial CPU work when they
// retrain (tree building, EM iterations). These sizes are deliberately
// modest — tuned so a retrain finishes in roughly a second, in a few
// chunks spread across event-loop yields, rather than blocking the
// WebSocket/tick loop for many seconds at a time.
const MAX_TRAIN_SAMPLES = 150; // batch models retrain on the last N (feature, label) pairs
const RETRAIN_INTERVAL = 25; // ticks between RF/GBM/HMM batch retrains (they're not online learners)
const GBM_ROUNDS = 8; // boosting rounds per class
const GBM_LR = 0.25;
const GBM_TREE_DEPTH = 2;
const RF_ESTIMATORS = 15;
const HMM_STATES = 4;
const HMM_EM_ITERS = 8;
const HMM_WINDOW = 120;

const runners = new Map(); // symbol -> runner state

function buildLogRegModel() {
  const model = tf.sequential();
  model.add(tf.layers.dense({ units: NUM_DIGITS, activation: 'softmax', inputShape: [FEATURE_LENGTH] }));
  model.compile({ optimizer: tf.train.adam(0.02), loss: 'sparseCategoricalCrossentropy' });
  return model;
}

function softmax(arr) {
  const max = Math.max(...arr);
  const exps = arr.map((v) => Math.exp(v - max));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((v) => v / sum);
}

// --- Gradient boosting: one-vs-rest, additive shallow regression trees
// trained on the residual (label indicator - current predicted prob),
// combined with a softmax. Standard functional-gradient-boosting setup,
// just written directly against ml-cart instead of a boosting library.
function trainGbm(X, y) {
  const n = X.length;
  const trees = []; // trees[classIdx] = [tree1, tree2, ...]
  const rawScores = Array.from({ length: n }, () => new Array(NUM_DIGITS).fill(0));

  for (let c = 0; c < NUM_DIGITS; c++) {
    const classTrees = [];
    const indicator = y.map((label) => (label === c ? 1 : 0));
    for (let round = 0; round < GBM_ROUNDS; round++) {
      const probs = rawScores.map((row) => softmax(row)[c]);
      const residual = indicator.map((t, i) => t - probs[i]);
      const tree = new DecisionTreeRegression({ maxDepth: GBM_TREE_DEPTH, minNumSamples: 3 });
      tree.train(X, residual);
      classTrees.push(tree);
      const update = tree.predict(X);
      for (let i = 0; i < n; i++) rawScores[i][c] += GBM_LR * update[i];
    }
    trees.push(classTrees);
  }
  return trees;
}

function predictGbm(trees, featureVec) {
  const raw = new Array(NUM_DIGITS).fill(0);
  for (let c = 0; c < NUM_DIGITS; c++) {
    for (const tree of trees[c]) {
      raw[c] += GBM_LR * tree.predict([featureVec])[0];
    }
  }
  return softmax(raw);
}

// --- Discrete HMM over the raw digit sequence, fit via Baum-Welch on a
// sliding window. Predicts the next digit by advancing the current
// state posterior one transition step, then marginalizing through the
// emission matrix.
function randRow(k) {
  const row = Array.from({ length: k }, () => Math.random() + 0.1);
  const sum = row.reduce((a, b) => a + b, 0);
  return row.map((v) => v / sum);
}

function trainHmm(digits) {
  const T = digits.length;
  const K = HMM_STATES;
  let trans = Array.from({ length: K }, () => randRow(K)); // K x K
  let emit = Array.from({ length: K }, () => randRow(NUM_DIGITS)); // K x 10
  let initial = randRow(K);

  for (let iter = 0; iter < HMM_EM_ITERS; iter++) {
    // Forward
    const alpha = Array.from({ length: T }, () => new Array(K).fill(0));
    const cScale = new Array(T).fill(1);
    for (let k = 0; k < K; k++) alpha[0][k] = initial[k] * emit[k][digits[0]];
    cScale[0] = alpha[0].reduce((a, b) => a + b, 0) || 1;
    alpha[0] = alpha[0].map((v) => v / cScale[0]);
    for (let t = 1; t < T; t++) {
      for (let k = 0; k < K; k++) {
        let s = 0;
        for (let j = 0; j < K; j++) s += alpha[t - 1][j] * trans[j][k];
        alpha[t][k] = s * emit[k][digits[t]];
      }
      cScale[t] = alpha[t].reduce((a, b) => a + b, 0) || 1;
      alpha[t] = alpha[t].map((v) => v / cScale[t]);
    }

    // Backward
    const beta = Array.from({ length: T }, () => new Array(K).fill(1));
    for (let t = T - 2; t >= 0; t--) {
      for (let k = 0; k < K; k++) {
        let s = 0;
        for (let j = 0; j < K; j++) s += trans[k][j] * emit[j][digits[t + 1]] * beta[t + 1][j];
        beta[t][k] = s / cScale[t + 1];
      }
    }

    // Posteriors
    const gamma = alpha.map((row, t) => {
      const prod = row.map((v, k) => v * beta[t][k]);
      const sum = prod.reduce((a, b) => a + b, 0) || 1;
      return prod.map((v) => v / sum);
    });

    // Re-estimate
    initial = gamma[0];
    const newTrans = Array.from({ length: K }, () => new Array(K).fill(1e-6));
    for (let t = 0; t < T - 1; t++) {
      for (let i = 0; i < K; i++) {
        for (let j = 0; j < K; j++) {
          newTrans[i][j] += alpha[t][i] * trans[i][j] * emit[j][digits[t + 1]] * beta[t + 1][j] / cScale[t + 1];
        }
      }
    }
    trans = newTrans.map((row) => {
      const sum = row.reduce((a, b) => a + b, 0) || 1;
      return row.map((v) => v / sum);
    });

    const newEmit = Array.from({ length: K }, () => new Array(NUM_DIGITS).fill(1e-6));
    for (let t = 0; t < T; t++) {
      for (let k = 0; k < K; k++) newEmit[k][digits[t]] += gamma[t][k];
    }
    emit = newEmit.map((row) => {
      const sum = row.reduce((a, b) => a + b, 0) || 1;
      return row.map((v) => v / sum);
    });

    if (T < 2) break;
  }

  // Final state posterior at time T-1, via one more forward pass
  const alphaLast = new Array(K).fill(0);
  for (let k = 0; k < K; k++) alphaLast[k] = initial[k] * emit[k][digits[0]];
  let prevAlpha = alphaLast;
  {
    const s0 = prevAlpha.reduce((a, b) => a + b, 0) || 1;
    prevAlpha = prevAlpha.map((v) => v / s0);
  }
  for (let t = 1; t < T; t++) {
    const next = new Array(K).fill(0);
    for (let k = 0; k < K; k++) {
      let s = 0;
      for (let j = 0; j < K; j++) s += prevAlpha[j] * trans[j][k];
      next[k] = s * emit[k][digits[t]];
    }
    const sum = next.reduce((a, b) => a + b, 0) || 1;
    prevAlpha = next.map((v) => v / sum);
  }

  // One-step-ahead state distribution, then marginalize through emission
  const nextState = new Array(K).fill(0);
  for (let k = 0; k < K; k++) {
    let s = 0;
    for (let j = 0; j < K; j++) s += prevAlpha[j] * trans[j][k];
    nextState[k] = s;
  }
  const nextDigitDist = new Array(NUM_DIGITS).fill(0);
  for (let d = 0; d < NUM_DIGITS; d++) {
    let s = 0;
    for (let k = 0; k < K; k++) s += nextState[k] * emit[k][d];
    nextDigitDist[d] = s;
  }
  return { trans, emit, nextDigitDist };
}

function newRunner() {
  return {
    digitHistory: [],
    featureHistory: [], // { features, label }
    logregModel: buildLogRegModel(),
    rf: null,
    gbmTrees: null,
    hmm: null,
    ticksSinceRetrain: 0,
    pendingFeatures: null, // feature vector computed before the digit that will label it arrives
    predictions: {
      logreg: { last: null, correct: 0, total: 0 },
      rf: { last: null, correct: 0, total: 0 },
      gbm: { last: null, correct: 0, total: 0 },
      hmm: { last: null, correct: 0, total: 0 },
    },
    lastScores: { logreg: null, rf: null, gbm: null, hmm: null },
  };
}

function getRunner(symbol) {
  let r = runners.get(symbol);
  if (!r) { r = newRunner(); runners.set(symbol, r); }
  return r;
}

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// Batch retrains are real CPU work (tree building, EM iterations) — spread
// across setImmediate yields so a retrain never blocks incoming ticks or
// the WebSocket loop for long stretches.
async function retrainBatchModels(r) {
  const samples = r.featureHistory.slice(-MAX_TRAIN_SAMPLES);
  if (samples.length < 30) return; // need a reasonable minimum before batch models are meaningful
  const X = samples.map((s) => s.features);
  const y = samples.map((s) => s.label);

  await yieldToEventLoop();
  const rf = new RandomForestClassifier({ nEstimators: RF_ESTIMATORS, maxFeatures: 0.7 });
  rf.train(X, y);
  r.rf = rf;

  await yieldToEventLoop();
  r.gbmTrees = trainGbm(X, y);

  await yieldToEventLoop();
  const digitsForHmm = r.digitHistory.slice(-HMM_WINDOW);
  if (digitsForHmm.length >= 30) r.hmm = trainHmm(digitsForHmm);
}

function scoreAndRecord(bucket, predictedDigit, actualDigit) {
  if (bucket.last !== null) {
    bucket.total += 1;
    if (bucket.last === actualDigit) bucket.correct += 1;
  }
  bucket.last = predictedDigit;
}

function accuracyOf(bucket) {
  return bucket.total > 0 ? { pct: Math.round((bucket.correct / bucket.total) * 100), n: bucket.total } : null;
}

// Call once per incoming tick for a symbol currently being tracked.
export async function onTick(symbol, digit) {
  const r = getRunner(symbol);

  // Score last cycle's predictions against what actually arrived
  scoreAndRecord(r.predictions.logreg, r.predictions.logreg.last, digit);
  scoreAndRecord(r.predictions.rf, r.predictions.rf.last, digit);
  scoreAndRecord(r.predictions.gbm, r.predictions.gbm.last, digit);
  scoreAndRecord(r.predictions.hmm, r.predictions.hmm.last, digit);

  // Label the feature vector computed on the previous tick with this digit
  if (r.pendingFeatures) {
    r.featureHistory.push({ features: r.pendingFeatures, label: digit });
    if (r.featureHistory.length > MAX_TRAIN_SAMPLES) r.featureHistory.shift();

    // Online step for logistic regression using the just-labeled example
    const xs = tf.tensor2d([r.pendingFeatures], [1, FEATURE_LENGTH]);
    const ys = tf.tensor1d([digit]);
    await r.logregModel.fit(xs, ys, { epochs: 1, verbose: 0 });
    xs.dispose();
    ys.dispose();
  }

  r.digitHistory.push(digit);
  if (r.digitHistory.length > 500) r.digitHistory.shift();

  r.ticksSinceRetrain += 1;
  if (r.ticksSinceRetrain >= RETRAIN_INTERVAL && r.featureHistory.length >= 30) {
    r.ticksSinceRetrain = 0;
    await retrainBatchModels(r);
  }

  // Compute the feature vector for predicting the digit AFTER this one
  const currentFeatures = buildFeatureVector(r.digitHistory);
  r.pendingFeatures = currentFeatures;

  // Predictions
  let logregScores = new Array(NUM_DIGITS).fill(10);
  const predTensor = tf.tidy(() => r.logregModel.predict(tf.tensor2d([currentFeatures], [1, FEATURE_LENGTH])));
  const predArr = await predTensor.data();
  predTensor.dispose();
  logregScores = Array.from(predArr).map((p) => p * 100);
  const logregTop = logregScores.indexOf(Math.max(...logregScores));
  r.predictions.logreg.last = logregTop;

  let rfScores = new Array(NUM_DIGITS).fill(10);
  let rfTop = null;
  if (r.rf) {
    const probs = [];
    for (let c = 0; c < NUM_DIGITS; c++) probs.push(r.rf.predictProbability([currentFeatures], c)[0] ?? 0);
    const sum = probs.reduce((a, b) => a + b, 0) || 1;
    rfScores = probs.map((p) => (p / sum) * 100);
    rfTop = rfScores.indexOf(Math.max(...rfScores));
    r.predictions.rf.last = rfTop;
  }

  let gbmScores = new Array(NUM_DIGITS).fill(10);
  let gbmTop = null;
  if (r.gbmTrees) {
    const probs = predictGbm(r.gbmTrees, currentFeatures);
    gbmScores = probs.map((p) => p * 100);
    gbmTop = gbmScores.indexOf(Math.max(...gbmScores));
    r.predictions.gbm.last = gbmTop;
  }

  let hmmScores = new Array(NUM_DIGITS).fill(10);
  let hmmTop = null;
  if (r.hmm) {
    hmmScores = r.hmm.nextDigitDist.map((p) => p * 100);
    hmmTop = hmmScores.indexOf(Math.max(...hmmScores));
    r.predictions.hmm.last = hmmTop;
  }

  r.lastScores = { logreg: logregScores, rf: rfScores, gbm: gbmScores, hmm: hmmScores };

  return {
    symbol,
    logreg: { scores: logregScores, topDigit: logregTop, accuracy: accuracyOf(r.predictions.logreg) },
    rf: { scores: rfScores, topDigit: rfTop, accuracy: accuracyOf(r.predictions.rf), trained: !!r.rf },
    gbm: { scores: gbmScores, topDigit: gbmTop, accuracy: accuracyOf(r.predictions.gbm), trained: !!r.gbmTrees },
    hmm: { scores: hmmScores, topDigit: hmmTop, accuracy: accuracyOf(r.predictions.hmm), trained: !!r.hmm },
    sampleSize: r.featureHistory.length,
  };
}

export function isRunning(symbol) {
  return runners.has(symbol);
}

export function stop(symbol) {
  const r = runners.get(symbol);
  if (r) {
    r.logregModel.dispose();
    runners.delete(symbol);
  }
}
