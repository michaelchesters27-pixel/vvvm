# EUR/USD Twelve Data WebSocket Hub

This is the always-on live-price hub for the EUR/USD Smart Money Machine chart.

## Purpose

It uses **one private Twelve Data WebSocket connection** and writes the live EUR/USD price + building M5 candle into the existing EUR/USD Supabase table:

`eurusd_smart_money_chart_state`

Customer charts then read the mirror from Supabase. Customers do **not** connect to Twelve Data and never see the API key.

## Deploy target

Use an always-on host such as Railway, Render, Fly.io, or a VPS. Do **not** run this as a Netlify scheduled function because it needs to keep a WebSocket open.

## Required environment variables

```text
TWELVE_DATA_API_KEY
SUPABASE_URL
SUPABASE_SERVICE_ROLE_KEY
```

Optional:

```text
SYMBOL=EUR/USD
PORT=3000
TIMEFRAME_SECONDS=300
HISTORY_CANDLES=220
SUPABASE_WRITE_MS=2000
SUPABASE_SYNC_MS=60000
```

## Railway quick setup

1. Create a new Railway project.
2. Deploy from this `websocket-hub` folder.
3. Add the environment variables above.
4. Start command: `npm start`.
5. Check `/health`. It should show `connected: true` after the Twelve Data socket connects.

## Data flow

```text
Twelve Data WebSocket
  → this WebSocket Hub
  → existing EUR/USD Supabase chart_state row
  → Netlify chart page / customer read-only mirror
```

## Notes

- The hub writes every couple of seconds by default, not every tick. This keeps Supabase writes controlled.
- It also does a periodic Supabase re-sync so scheduled scanner candle history and scanner state are preserved.
- The scheduled scanner still controls bias, zones, fib, BOS/CHoCH, liquidity and confidence.
- This hub only improves the live price and the current M5 candle movement.
