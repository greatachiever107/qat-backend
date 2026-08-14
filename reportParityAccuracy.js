// Pulls every persisted Even/Odd parity outcome from Supabase and reports
// real accuracy per symbol, with a significance test against the 50%
// baseline expected on Deriv's certified-RNG synthetic indices.
//
// IMPORTANT: each row here is already a genuine out-of-sample result —
// the prediction was recorded live, before the actual digit was known
// (see derivClient.js's startPhaseLoop). There's no train/test split to
// do here the way there was for QDAE's offline backtesting; the live
// persistence design itself is what makes this honest. This script's job
// is purely to aggregate what's accumulated and test it rigorously,
// including a first-half-vs-second-half stability check to catch any
// drift a single overall percentage could hide.
//
// Run with: node reportParityAccuracy.js
import { supabaseAdmin, supabaseConfigured } from './supabaseAdmin.js';

const MIN_SAMPLE_FOR_CONFIDENCE = 200; // below this, don't trust the p-value much — sampling noise dominates

function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  let p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  if (z > 0) p = 1 - p;
  return p;
}

// Chi-square goodness-of-fit, 1 d.o.f. — same math as evenOddEngine.js's
// parityChiSquareTest, applied here to correct/incorrect counts instead
// of even/odd counts. Tests: "is this accuracy significantly different
// from the 50% we'd expect by chance?"
function significanceTest(correct, total) {
  if (total === 0) return { stat: 0, pValue: 1 };
  const incorrect = total - correct;
  const expected = total / 2;
  const stat = ((correct - expected) ** 2) / expected + ((incorrect - expected) ** 2) / expected;
  const z = Math.sqrt(stat);
  const pValue = Math.max(0, Math.min(1, 2 * (1 - normalCdf(z))));
  return { stat, pValue };
}

function summarize(rows) {
  const correct = rows.filter((r) => r.correct).length;
  const total = rows.length;
  const pct = total ? (correct / total) * 100 : null;
  const { pValue } = significanceTest(correct, total);
  return { correct, total, pct, pValue };
}

async function fetchAllOutcomes() {
  // Paginated fetch — Supabase caps a single response at 1000 rows by
  // default, and this table is designed to grow well past that.
  const pageSize = 1000;
  let from = 0;
  let all = [];
  while (true) {
    const { data, error } = await supabaseAdmin
      .from('parity_outcomes')
      .select('symbol, predicted, actual, correct, created_at')
      .order('created_at', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) break;
    all = all.concat(data);
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return all;
}

function fmtPct(pct) {
  return pct === null ? 'n/a' : `${pct.toFixed(2)}%`;
}

function fmtP(p) {
  return p === null ? 'n/a' : p < 0.0001 ? '<0.0001' : p.toFixed(4);
}

function verdict(summary) {
  if (summary.total < MIN_SAMPLE_FOR_CONFIDENCE) {
    return `Not enough data yet (n=${summary.total}, want ${MIN_SAMPLE_FOR_CONFIDENCE}+) — treat as noise for now.`;
  }
  if (summary.pValue < 0.01) {
    return summary.pct > 50
      ? `Statistically significant edge above 50% (p=${fmtP(summary.pValue)}). Worth a closer, skeptical look before trusting it — genuine edges on a certified RNG feed would be unusual.`
      : `Statistically significant — but BELOW 50% (p=${fmtP(summary.pValue)}). The engine is anti-correlated with outcomes; do not use as-is.`;
  }
  return `Not statistically distinguishable from 50% chance (p=${fmtP(summary.pValue)}). This is the expected, honest result on a fair RNG feed.`;
}

async function main() {
  if (!supabaseConfigured) {
    console.error('Supabase is not configured (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing). Cannot run report.');
    process.exit(1);
  }

  console.log('Fetching persisted parity outcomes...\n');
  const rows = await fetchAllOutcomes();

  if (rows.length === 0) {
    console.log('No outcomes recorded yet. Let the app run a while longer, then re-run this report.');
    return;
  }

  const bySymbol = new Map();
  rows.forEach((r) => {
    if (!bySymbol.has(r.symbol)) bySymbol.set(r.symbol, []);
    bySymbol.get(r.symbol).push(r);
  });

  console.log('='.repeat(72));
  console.log('EVEN/ODD PARITY ENGINE — REAL-WORLD ACCURACY REPORT');
  console.log(`Generated: ${new Date().toISOString()}`);
  console.log(`Total outcomes across all symbols: ${rows.length}`);
  console.log('='.repeat(72));

  for (const [symbol, symbolRows] of [...bySymbol.entries()].sort()) {
    const overall = summarize(symbolRows);
    const mid = Math.floor(symbolRows.length / 2);
    const firstHalf = summarize(symbolRows.slice(0, mid));
    const secondHalf = summarize(symbolRows.slice(mid));

    console.log(`\n--- ${symbol} ---`);
    console.log(`  Overall:      ${overall.correct}/${overall.total} correct (${fmtPct(overall.pct)}), p=${fmtP(overall.pValue)}`);
    console.log(`  First half:   ${firstHalf.correct}/${firstHalf.total} correct (${fmtPct(firstHalf.pct)})`);
    console.log(`  Second half:  ${secondHalf.correct}/${secondHalf.total} correct (${fmtPct(secondHalf.pct)})`);
    console.log(`  Verdict: ${verdict(overall)}`);

    if (firstHalf.pct !== null && secondHalf.pct !== null && Math.abs(firstHalf.pct - secondHalf.pct) > 8) {
      console.log(`  ⚠ Notable drift between first and second half (${fmtPct(firstHalf.pct)} vs ${fmtPct(secondHalf.pct)}) — accuracy isn't stable over time.`);
    }
  }

  const combined = summarize(rows);
  console.log('\n' + '='.repeat(72));
  console.log(`COMBINED (all symbols): ${combined.correct}/${combined.total} correct (${fmtPct(combined.pct)}), p=${fmtP(combined.pValue)}`);
  console.log(`Verdict: ${verdict(combined)}`);
  console.log('='.repeat(72));
}

main().catch((err) => {
  console.error('Report failed:', err.message);
  process.exit(1);
});
