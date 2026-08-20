// Storage for a user's linked Deriv account, and access-token refresh.
// One row per user. Both tokens are always encrypted before they touch
// the database — see cryptoUtil.js.
import { supabaseAdmin, supabaseConfigured } from './supabaseAdmin.js';
import { encryptToken, decryptToken, encryptionConfigured } from './cryptoUtil.js';
import { refreshAccessToken } from './derivOAuth.js';

export const derivAccountsConfigured = supabaseConfigured && encryptionConfigured;

// Thrown when we have no way to get a valid access token without the user
// re-doing the OAuth flow (expired, and either no refresh token was ever
// issued, or Deriv rejected the refresh attempt).
export class DerivReconnectRequiredError extends Error {
  constructor(message = 'Your Deriv connection expired — please reconnect your account.') {
    super(message);
    this.name = 'DerivReconnectRequiredError';
  }
}

export async function saveDerivAccount(userId, { accountId, currency, isVirtual, accessToken, refreshToken, expiresAt }) {
  if (!derivAccountsConfigured) throw new Error('Deriv account linking is not configured on the server.');
  const { error } = await supabaseAdmin
    .from('deriv_accounts')
    .upsert({
      user_id: userId,
      account_id: accountId,
      currency,
      is_virtual: isVirtual,
      encrypted_access_token: encryptToken(accessToken),
      encrypted_refresh_token: refreshToken ? encryptToken(refreshToken) : null,
      expires_at: new Date(expiresAt).toISOString(),
      linked_at: new Date().toISOString(),
    }, { onConflict: 'user_id' });
  if (error) throw new Error(error.message);
}

async function loadRow(userId) {
  const { data, error } = await supabaseAdmin.from('deriv_accounts').select('*').eq('user_id', userId).single();
  if (error || !data) return null;
  return data;
}

// Returns a currently-valid access token for this user's linked account,
// refreshing it first if it's expired (or close to it) and a refresh
// token is available. Throws DerivReconnectRequiredError if the user
// needs to go through OAuth again.
export async function getValidAccessToken(userId) {
  if (!derivAccountsConfigured) throw new Error('Deriv account linking is not configured on the server.');
  const row = await loadRow(userId);
  if (!row) throw new DerivReconnectRequiredError('No Deriv account is linked yet.');

  const expiresAt = new Date(row.expires_at).getTime();
  const stillValid = expiresAt - Date.now() > 60_000; // 1 min safety margin
  if (stillValid) return decryptToken(row.encrypted_access_token);

  if (!row.encrypted_refresh_token) {
    throw new DerivReconnectRequiredError('Your Deriv connection expired and cannot be renewed automatically — please reconnect.');
  }

  try {
    const refreshToken = decryptToken(row.encrypted_refresh_token);
    const refreshed = await refreshAccessToken(refreshToken);
    const { error } = await supabaseAdmin
      .from('deriv_accounts')
      .update({
        encrypted_access_token: encryptToken(refreshed.accessToken),
        encrypted_refresh_token: refreshed.refreshToken ? encryptToken(refreshed.refreshToken) : row.encrypted_refresh_token,
        expires_at: new Date(refreshed.expiresAt).toISOString(),
      })
      .eq('user_id', userId);
    if (error) throw new Error(error.message);
    return refreshed.accessToken;
  } catch (err) {
    throw new DerivReconnectRequiredError('Your Deriv connection expired and could not be renewed — please reconnect.');
  }
}

export async function getDerivAccount(userId) {
  const row = await loadRow(userId);
  if (!row) return null;
  return { accountId: row.account_id, currency: row.currency, isVirtual: row.is_virtual, linkedAt: row.linked_at };
}

export async function removeDerivAccount(userId) {
  if (!derivAccountsConfigured) throw new Error('Deriv account linking is not configured on the server.');
  const { error } = await supabaseAdmin.from('deriv_accounts').delete().eq('user_id', userId);
  if (error) throw new Error(error.message);
}
