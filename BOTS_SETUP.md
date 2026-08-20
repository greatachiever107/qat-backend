# Bots feature — setup

**Updated for Deriv's current API generation** (OAuth2 + PKCE, REST + OTP-based
WebSocket trading). Deriv's older "legacy" flow — a plain numeric `app_id` and
an `authorize`-with-token WebSocket message — is being phased out; apps
registered at developers.deriv.com now use this new flow instead.

## 1. Database
Run `supabase/schema_bots.sql` in your Supabase SQL Editor (after the existing
`schema.sql`). If you previously ran an older version of this file, it has an
instruction at the top for how to safely replace the table (only needed if you
have no real linked accounts yet, which — since this is the fixed version —
you don't).

## 2. Register a Deriv app
Go to https://developers.deriv.com/dashboard/create/?mode=new&type=oauth and
register an **OAuth** application (not PAT — PAT is for non-browser tools).

- **Scope:** check **Trade** only. Leave Account management, Application
  insights, and Payments unchecked — the bots feature never touches those.
- **Redirect URL:** must **exactly** match the URL the frontend redirects
  back to (this app sends users back to the same page they clicked
  "Connect" from) — including the trailing slash. Mismatches are the most
  common OAuth failure.

You'll get an alphanumeric **App ID** (this is your `client_id` — normal for
the new system, not an error).

## 3. Environment variables

**Backend** (`qat-backend-fresh`):
```
DERIV_APP_ID=<your app id from step 2>
DERIV_TOKEN_ENCRYPTION_KEY=<32-byte hex key>
```
Optional — only if your app's dashboard shows a client secret:
```
DERIV_APP_SECRET=<client secret, if one was issued>
```
Generate the encryption key once with:
```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
**Keep this key safe and never commit it.** If it's lost, every linked Deriv
account becomes unrecoverable and users have to reconnect.

**Frontend** (`deriv-digit-signals-fresh`):
```
VITE_DERIV_APP_ID=<same app id from step 2>
```

## 4. How it works now
1. User clicks **Connect Deriv Account** — the frontend generates a PKCE
   `code_verifier`/`code_challenge` pair and sends them to Deriv's
   authorization page.
2. Deriv redirects back with a `code`. The frontend POSTs that code (plus
   the original `code_verifier`) to `/api/deriv/oauth/exchange`.
3. The backend exchanges the code for an access token **server-side**
   (`derivOAuth.js`), fetches the user's Options accounts, and stores the
   token (encrypted) against whichever account it picked (demo preferred by
   default).
4. When a bot starts, the backend gets a valid access token (refreshing it
   first if needed — `derivAccounts.js`), fetches a one-time authenticated
   WebSocket URL via REST, and connects (`derivTradingSession.js`). Buying a
   contract is now a two-step `proposal` → `buy` flow, per Deriv's current
   docs.

## Worth knowing
- **Token lifetime:** Deriv's OAuth access tokens are short-lived (around an
  hour) in their published example. This app stores and uses a
  `refresh_token` automatically if Deriv issues one; if not, a user's linked
  account will need reconnecting periodically, and any bot mid-run will
  surface a "please reconnect" state (HTTP 409 with `reconnectRequired:
  true`) rather than silently failing. Watch how this behaves in real usage
  and let me know if reconnects are more frequent than expected — that's a
  sign the refresh token genuinely isn't being issued and the flow may need
  adjusting.
- The digit-based engines (Even/Odd, Matches/Differs, Over/Under) are
  explicit in their own code comments that Deriv's synthetic digits are
  designed to be statistically independent — a "confidence" score there is a
  description of recent history, not a proven edge. Rise/Fall's momentum
  read is a legitimate technical signal but still just short-horizon
  momentum, not a forecast.
- Test each bot on a **demo account** first (the app links a demo account by
  default), and consider using the optional daily loss limit per bot before
  pointing subscribers at this with real stakes.
