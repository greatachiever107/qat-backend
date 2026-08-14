// Persists every Even/Odd parity outcome (prediction vs. what actually
// happened) to Supabase, so accuracy history survives restarts/redeploys
// and can accumulate into a sample large enough to be statistically
// meaningful — unlike the in-memory-only tracking in evenOddEngine.js,
// which resets to zero every time the process restarts.
//
// This is intentionally "fire and forget": a failed or slow write here
// must never block or slow down the live tick broadcast loop that every
// connected browser depends on. Errors are logged, not thrown.
import { supabaseAdmin, supabaseConfigured } from './supabaseAdmin.js';

export const parityPersistenceConfigured = supabaseConfigured;

if (!parityPersistenceConfigured) {
  console.warn('[parity] Supabase is not configured — parity outcomes will NOT be persisted (in-memory tracking only, resets on restart). See AUTH_BILLING_SETUP.md.');
}

export function persistParityOutcome(symbol, predicted, actual) {
  if (!parityPersistenceConfigured) return;

  supabaseAdmin
    .from('parity_outcomes')
    .insert({
      symbol,
      predicted,
      actual,
      correct: predicted === actual,
    })
    .then(({ error }) => {
      if (error) console.error('[parity] failed to persist outcome:', error.message);
    });
}
