// Talks to Deriv's current (2026-generation) OAuth2 + REST API — NOT the
// old ws.derivws.com "authorize with a token" flow. See
// https://developers.deriv.com/docs/intro/oauth/ and
// https://developers.deriv.com/docs/workflows/ for the source docs this
// was written against.
//
// Deriv's docs show the PKCE token exchange without a client_secret
// (standard for a public/browser client). If your registered app shows a
// client secret, set DERIV_APP_SECRET and it'll be included automatically
// — otherwise this works without one.
const APP_ID = process.env.DERIV_APP_ID || '';
const APP_SECRET = process.env.DERIV_APP_SECRET || null;

const AUTH_TOKEN_URL = 'https://auth.deriv.com/oauth2/token';
const API_BASE = 'https://api.derivws.com';

export const derivOAuthConfigured = Boolean(APP_ID);

function authHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Deriv-App-ID': APP_ID,
    'Content-Type': 'application/json',
  };
}

async function tokenRequest(params) {
  const body = new URLSearchParams({ client_id: APP_ID, ...params });
  if (APP_SECRET) body.set('client_secret', APP_SECRET);

  const res = await fetch(AUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.error || 'Deriv token request failed.');

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || null, // Deriv's docs don't show this in the example response — may not be issued
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  };
}

// code_verifier is the PKCE value the frontend generated and sent along
// with the authorization request — required to complete the exchange.
export function exchangeCodeForToken({ code, codeVerifier, redirectUri }) {
  return tokenRequest({ grant_type: 'authorization_code', code, code_verifier: codeVerifier, redirect_uri: redirectUri });
}

export function refreshAccessToken(refreshToken) {
  return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
}

// Returns the user's Options accounts: [{ account_id, balance, currency, account_type, status }]
export async function fetchAccounts(accessToken) {
  const res = await fetch(`${API_BASE}/trading/v1/options/accounts`, {
    method: 'GET',
    headers: authHeaders(accessToken),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.errors?.[0]?.message || 'Could not fetch Deriv accounts.');
  return Array.isArray(data.data) ? data.data : [data.data];
}

// Returns an authenticated WebSocket URL (OTP already embedded) for the
// given account — this IS the auth for the trading WebSocket; no separate
// `authorize` message is sent once connected with this URL.
export async function fetchTradingWsUrl(accessToken, accountId) {
  const res = await fetch(`${API_BASE}/trading/v1/options/accounts/${accountId}/otp`, {
    method: 'POST',
    headers: authHeaders(accessToken),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.errors?.[0]?.message || 'Could not get an authenticated trading session.');
  return data.data.url;
}
