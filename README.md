# QAT Backend

A single shared connection to Deriv's public market-data API, broadcasting
live tick data and analysis-cycle results to every connected browser over
one WebSocket. This exists specifically so that no matter how many people
have the site open, Deriv only ever sees **one** upstream client — instead
of every visitor's browser opening its own connection and subscribing to
~80 symbols independently (which is what was tripping rate limits before).

## What it does

- Connects once to `wss://api-core.deriv.com/options/v1/ws/public`
- Discovers every live Volatility Index symbol via `active_symbols`
- Subscribes to ticks for all of them (staggered ~750ms apart)
- Maintains a rolling digit buffer per symbol
- Runs the same frequency/gap/Markov analysis engine as before, once per
  ~17s cycle per symbol (synchronized for every connected browser, not
  computed independently per visitor)
- Tracks real top-digit accuracy per symbol
- Broadcasts all of this over its own WebSocket (`/ws`) as JSON messages

## Message types sent to clients

```
{ type: 'snapshot', markets: [ { symbol, digits, lastPrice, tickCount, phase, cycle, accuracy }, ... ] }
{ type: 'status', status: 'live' | 'connecting' | 'disconnected (...)' }
{ type: 'tick', symbol, digit, quote, tickCount }
{ type: 'cycle', symbol, result: { scores, topDigit, entropy, chiSquarePValue, ... } }
{ type: 'phase', symbol, phase: { phase: 'upcoming'|'entry'|'execute', remaining } }
{ type: 'accuracy', symbol, accuracy: { pct, n } }
```

A new client gets a full `snapshot` immediately on connect, then incremental
updates as they happen.

## Run locally

```bash
npm install
npm start
```

Server listens on `PORT` (default 3001). Health check: `GET /`.

## Deploy on Render

1. Push this folder to a GitHub repo (can be the same repo as the frontend,
   in a `backend/` subfolder, or its own repo — either works)
2. On https://render.com → **New** → **Web Service**
3. Connect the repo. If it's a subfolder, set **Root Directory** to
   wherever this folder lives (e.g. `backend`)
4. Build command: `npm install`
5. Start command: `npm start`
6. No environment variables are required — everything here is anonymous,
   read-only public market data
7. Deploy. Render gives you a URL like `https://your-service.onrender.com`

Your WebSocket URL for the frontend to connect to is:
```
wss://your-service.onrender.com/ws
```

**Note on Render's free tier:** free web services spin down after periods
of inactivity and take a few seconds to wake back up on the next request.
For a service meant to stay connected to Deriv continuously, consider a
paid instance type if you need it always-on — otherwise the Deriv
connection will drop during idle periods and reconnect (harmlessly) once
a browser wakes it back up.

## Auth & billing

Login, password reset, and paid subscriptions are handled here too —
Supabase for accounts/sessions, Paystack (card + M-Pesa) and USDT (BNB
Smart Chain) for payments. All are optional: without their env vars set,
the server runs with no access gate at all (free/open access). Full setup
steps: `../AUTH_BILLING_SETUP.md`.
