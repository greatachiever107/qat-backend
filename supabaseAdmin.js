// Server-side Supabase client, using the SERVICE ROLE key. This key
// bypasses Row Level Security entirely — it must never be sent to the
// browser or committed to source control. It only ever lives in this
// process's environment variables.
import { createClient } from '@supabase/supabase-js';

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

export const supabaseConfigured = Boolean(url && serviceKey);

if (!supabaseConfigured) {
  console.warn('[auth] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set — all authenticated/paid access will be rejected until these are configured. See AUTH_BILLING_SETUP.md.');
}

export const supabaseAdmin = supabaseConfigured
  ? createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
  : null;

// Verifies a Supabase access token (from the Authorization header or the
// WS connection's ?token= query param) and returns the user + their
// profile row, or null if the token is missing/invalid.
export async function verifyToken(token) {
  if (!supabaseAdmin || !token) return null;
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data?.user) return null;

  const { data: profile } = await supabaseAdmin
    .from('profiles')
    .select('*')
    .eq('id', data.user.id)
    .single();

  return { user: data.user, profile: profile || null };
}

export function hasActiveSubscription(profile) {
  if (profile?.is_admin === true) return true;
  if (profile?.subscription_status !== 'active') return false;
  // Crypto payments have no webhook to flip status back automatically
  // when access runs out, so expiry is checked here on every gate check
  // instead — this also acts as a safety net for Paystack/Stripe in the
  // rare case a renewal or cancellation webhook is ever missed.
  if (profile.current_period_end && new Date(profile.current_period_end) < new Date()) return false;
  return true;
}

