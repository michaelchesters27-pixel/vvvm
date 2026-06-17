# EUR/USD Smart Money Machine V1.0 — EUR/USD Build

This is the EUR/USD version of the BTC Smart Money Machine V2.8 engine. It keeps the same trader workflow but is tuned for EUR/USD.

## Included

- M1 / M5 / M15 / M30 / H1 / H4 multi-timeframe agreement
- M5 trader verdict
- Closed-candle decision logic
- Locked M5 Trading Zones To Plot
- Live Smart Money Zone Book
- Liquidity sweep detection
- BOS / CHoCH structure read
- Institutional confidence score
- Tradable Smart Money Target logic
- M5 decision price and live reference price separation
- Historical zone performance tracking
- Server-side Netlify scanning so it works with the laptop closed

## EUR/USD-specific tuning

The BTC version used BTC-sized dollar floors. This EUR/USD build uses smaller EUR/USD-specific defaults:

- `EURUSD_SYMBOL` default: `EUR/USD`
- `EURUSD_MIN_TARGET_ROOM` default: `0.0012` (about 12 pips)
- `EURUSD_ZONE_BUFFER` default: `0.00035` (about 3.5 pips)
- `EURUSD_ZONE_ATR_FLOOR` default: `0.00045` (about 4.5 pips)
- `EURUSD_ZONE_BUCKET` default: `0.0010` (about 10 pips)

You can adjust these in Netlify environment variables later.

## Deploy

Netlify build settings:

Build command:
`npm run build`

Publish directory:
`.`

Functions directory:
`netlify/functions`

Environment variables needed:

- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`
- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `TWELVE_DATA_API_KEY`

Optional:

- `EURUSD_SYMBOL` — default is `EUR/USD`
- `EURUSD_MIN_TARGET_ROOM` — default is `0.0012`
- `EURUSD_ZONE_BUFFER` — default is `0.00035`

## Supabase

Run:

`supabase/schema.sql`

This creates separate EUR/USD tables:

- `eurusd_smart_money_scans`
- `eurusd_smart_money_zones`
- `eurusd_smart_money_zone_performance`
- `eurusd_smart_money_trading_zones`

So it will not mix with the BTC machine tables.


## V1.0 Dollar Pressure Visual Add-On

- Adds a simple **Dollar Pressure** card beside the main dashboard cards.
- Uses the existing Twelve Data key. No extra required environment variable.
- Dollar Pressure is **visual only**. It does not create trades, cancel trades, block trades, change zones, change targets, change confidence, or alter the EUR/USD Smart Money Machine verdict.
- Display wording stays dumb-proof:
  - `Dollar Pressure: WITH EUR/USD BUY` — Dollar weakness supports the EUR/USD buy read.
  - `Dollar Pressure: AGAINST EUR/USD BUY` — Dollar strength is fighting the EUR/USD buy read.
  - `Dollar Pressure: WITH EUR/USD SELL` — Dollar strength supports the EUR/USD sell read.
  - `Dollar Pressure: AGAINST EUR/USD SELL` — Dollar weakness is fighting the EUR/USD sell read.
  - `Dollar Pressure: NEUTRAL` — Dollar pressure is not giving a clear visual clue.

## V1.1 Plot Chart test

Added a safe EUR/USD M5 Plot Chart test layer:

- New `Plot Chart` button on the main scanner header.
- New `chart.html` page for the EUR/USD M5 live candlestick chart.
- Candles are always visible once the chart opens.
- Bullish candles are green and bearish candles are red.
- Premium dark navy/charcoal chart styling.
- Tick boxes only control optional overlays:
  - Best active demand / supply
  - Locked demand / supply
  - Fib golden / red zones
  - BOS / CHoCH
  - Liquidity
  - Invalidation
  - Entry / SL / TP if available
- Added `netlify/functions/eurusd-chart-data.js` to fetch M5 candles and live price without exposing the Twelve Data API key in the browser.

Scanner logic, Supabase schema, Stripe/login systems, and the existing scanner render logic were not changed.


## Plot Chart v1.2 update
- Liquidity overlay now filters out tiny micro-levels beside the current candle.
- Meaningful liquidity favours obvious swing highs/lows, equal highs/lows, and PDH/PDL references.
- Scanner strategy and core logic unchanged; this is a chart display improvement only.


## v1.4 chart view lock update
- The M5 chart now only auto-fits on first load.
- Refreshes/live candle updates preserve the user's zoom and pan position.
- Added a manual Reset view button for when the user wants to return to the full chart view.


## v2.0 chart stability and API pressure fix
- M5 chart overlays now keep selected zones stable between live price refreshes.
- Best active demand/supply mirrors the scanner Structure & Liquidity card and only moves when the scanner state changes.
- Chart refocuses latest candles if the visible range ends up empty.
- Chart data endpoint includes a small Netlify warm-instance cache.
- Scheduled scanner cadence changed from every 1 minute to every 2 minutes to reduce Twelve Data minutely spikes.

## v2.1 read-only mirror chart fix

This version makes the chart behave as a customer mirror instead of a customer data source.

- The scheduled EUR/USD scanner now stores an M5 `chart_mirror` inside the latest scan raw JSON.
- It also upserts the optional `eurusd_smart_money_chart_state` table when the included schema has been applied.
- `/.netlify/functions/eurusd-chart-data` now reads the saved mirror state first.
- Customer chart tabs do not call Twelve Data directly when the mirror is available.
- Twelve Data fallback is only used if no scanner mirror exists yet.
- Overlay bands are updated in place instead of destroyed/recreated, reducing zone jumpiness.
- Latest candles are refocused if the view ends up showing zones but no candles.

For the strongest mirror setup, run the included `supabase/schema.sql` once so the optional chart-state table exists. The chart still has a backwards-compatible fallback using the latest scan raw JSON.


## v2.2 current M5 candle live fix

The chart mirror remains the primary source of truth for candles/zones, but the current building M5 candle now updates from a backend live price check when the mirror price is older than a few seconds. The browser does not receive the Twelve Data API key.

Relevant controls:

- `EURUSD_CHART_PRICE_CACHE_MS` — backend live price cache, default `6000` ms.
- `EURUSD_MIRROR_LIVE_PRICE_MAX_AGE_MS` — how fresh the mirror price must be before the chart uses it for live movement, default `9000` ms.

No new Netlify variable is required for this version. Your existing `TWELVE_DATA_API_KEY` is used server-side only.

True Twelve Data WebSocket note: Netlify scheduled/serverless functions are not suitable for a permanent always-on WebSocket process. For a full production WebSocket feed, run one small always-on worker on Railway/Render/Fly/VPS and let all customer charts read the saved live state from Supabase.

## v2.5 WebSocket Hub add-on

This ZIP now includes a separate always-on hub in:

`websocket-hub/`

The hub connects once to Twelve Data WebSocket, subscribes to `EUR/USD`, builds the current M5 candle live, and writes the live price/candle into the existing Supabase `eurusd_smart_money_chart_state` row.

Customer chart pages still do **not** connect to Twelve Data. They read the mirrored live state from Supabase/Netlify.

### What changes in the Netlify chart

- Live price refresh now checks the mirror every ~2 seconds instead of waiting around 10 seconds.
- If the chart mirror source is `twelvedata_websocket_hub`, the status pill says `Current candle live via WebSocket hub`.
- The chart uses the hub's `latest_candle` when available, so the current M5 candle updates from the hub state rather than rebuilding only from a delayed price poll.
- Netlify is still the website/scanner host. The WebSocket hub is separate and should be deployed to an always-on host.

### Hub deploy summary

Deploy the `websocket-hub` folder to Railway, Render, Fly.io, or a VPS with these environment variables:

```text
TWELVE_DATA_API_KEY
SUPABASE_URL
SUPABASE_SERVICE_ROLE_KEY
SYMBOL=EUR/USD
```

No new Supabase project is needed. Use the existing EUR/USD Supabase project.

No new Netlify variable is required for the chart to read the hub mirror. The hub itself needs the variables above in its own host.
