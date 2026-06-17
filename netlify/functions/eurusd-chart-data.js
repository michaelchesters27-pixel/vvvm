const TD_TIME_SERIES = 'https://api.twelvedata.com/time_series';
const TD_PRICE = 'https://api.twelvedata.com/price';
const SYMBOL = process.env.EURUSD_SYMBOL || 'EUR/USD';
const API_KEY = process.env.TWELVE_DATA_API_KEY || process.env.TWELVE_DATA_KEY || process.env.VITE_TWELVE_DATA_API_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY;

// Customer chart rule:
// Prefer the scanner's Supabase chart mirror. If the always-on WebSocket Hub is running,
// it writes the current live M5 candle into this same mirror row every few seconds.
// Customer browsers still do not touch Twelve Data directly and never see the API key.
const CACHE = globalThis.__EURUSD_CHART_DATA_CACHE__ || (globalThis.__EURUSD_CHART_DATA_CACHE__ = { price: null, candles: new Map(), mirror: null, state: null });
const PRICE_CACHE_MS = Number(process.env.EURUSD_CHART_PRICE_CACHE_MS || 6000);
const MIRROR_LIVE_PRICE_MAX_AGE_MS = Number(process.env.EURUSD_MIRROR_LIVE_PRICE_MAX_AGE_MS || 9000);
const CANDLE_CACHE_MS = Number(process.env.EURUSD_CHART_CANDLE_CACHE_MS || 240000);
const MIRROR_CACHE_MS = Number(process.env.EURUSD_CHART_MIRROR_CACHE_MS || 1500);
const MIRROR_MAX_AGE_MS = Number(process.env.EURUSD_CHART_MIRROR_MAX_AGE_MS || 20 * 60 * 1000);
const ALLOW_TD_FALLBACK = String(process.env.EURUSD_CHART_ALLOW_TD_FALLBACK || 'true').toLowerCase() !== 'false';
const HUB_HEALTH_URL = process.env.EURUSD_WEBSOCKET_HUB_HEALTH_URL || 'https://bbb-production-9f1a.up.railway.app/health';
const HUB_MAX_AGE_MS = Number(process.env.EURUSD_HUB_MAX_AGE_MS || 7000);


function cachedHit(entry, ttlMs) {
  return entry && Number.isFinite(entry.savedAt) && (Date.now() - entry.savedAt) <= ttlMs;
}
function cloneBody(body) { return JSON.parse(JSON.stringify(body)); }
function n(v) { const x = Number(v); return Number.isFinite(x) ? x : null; }
function parseTime(value) {
  if (!value) return null;
  const iso = String(value).includes('T') ? String(value) : `${String(value).replace(' ', 'T')}Z`;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? Math.floor(d.getTime() / 1000) : null;
}
function response(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
    body: JSON.stringify(body),
  };
}
function supabaseReady() { return Boolean(SUPABASE_URL && SERVICE_KEY); }

function mirrorPriceFreshEnough(mirror) {
  if (!mirror || mirror.price == null) return false;
  const updatedAtMs = mirror.updated_at ? new Date(mirror.updated_at).getTime() : 0;
  return Number.isFinite(updatedAtMs) && (Date.now() - updatedAtMs) <= MIRROR_LIVE_PRICE_MAX_AGE_MS;
}
async function supabaseGet(path) {
  if (!supabaseReady()) return [];
  const base = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1`;
  const res = await fetch(`${base}/${path}`, {
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json',
    },
  });
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (!res.ok) throw new Error(data?.message || data?.error || text || `Supabase request failed ${res.status}`);
  return data;
}
function normaliseCandles(raw) {
  const rows = Array.isArray(raw) ? raw : [];
  return rows
    .map((c) => ({
      time: n(c.time) || parseTime(c.datetime || c.candle_open_time),
      open: n(c.open),
      high: n(c.high),
      low: n(c.low),
      close: n(c.close),
    }))
    .filter((c) => c.time && [c.open, c.high, c.low, c.close].every(Number.isFinite));
}
async function readMirrorState() {
  if (cachedHit(CACHE.mirror, MIRROR_CACHE_MS)) return cloneBody(CACHE.mirror.body);
  if (!supabaseReady()) return null;

  // Preferred mirror table, if the latest schema has been applied.
  const rows = await supabaseGet(`eurusd_smart_money_chart_state?select=*&symbol=eq.${encodeURIComponent(SYMBOL)}&limit=1`).catch(() => []);
  const row = Array.isArray(rows) ? rows[0] : null;
  if (row) {
    const candles = normaliseCandles(row.candles);
    const updatedAtMs = row.updated_at ? new Date(row.updated_at).getTime() : 0;
    const stale = !Number.isFinite(updatedAtMs) || (Date.now() - updatedAtMs) > MIRROR_MAX_AGE_MS;
    const body = {
      mirror: true,
      stale,
      symbol: row.symbol || SYMBOL,
      timeframe: row.timeframe || 'M5',
      price: n(row.price) || n(row.latest_candle?.close) || candles.at(-1)?.close || null,
      candles,
      latest_candle: row.latest_candle || candles.at(-1) || null,
      scan_id: row.scan_id || null,
      updated_at: row.updated_at || null,
      source: row.source || 'scanner_mirror_table',
      serverTime: new Date().toISOString(),
    };
    CACHE.mirror = { savedAt: Date.now(), body };
    return cloneBody(body);
  }

  // Backwards-compatible mirror: the scheduled scanner also stores chart_mirror
  // inside the latest scan raw JSON, so this works even before the optional
  // chart_state table exists.
  const scanRows = await supabaseGet('eurusd_smart_money_scans?select=id,created_at,price,raw&order=created_at.desc&limit=1').catch(() => []);
  const scan = Array.isArray(scanRows) ? scanRows[0] : null;
  const mirror = scan?.raw?.chart_mirror || null;
  const candles = normaliseCandles(mirror?.candles || []);
  if (!scan || !candles.length) return null;
  const updatedAt = mirror?.generated_at || scan.created_at || null;
  const updatedAtMs = updatedAt ? new Date(updatedAt).getTime() : 0;
  const stale = !Number.isFinite(updatedAtMs) || (Date.now() - updatedAtMs) > MIRROR_MAX_AGE_MS;
  const body = {
    mirror: true,
    stale,
    symbol: SYMBOL,
    timeframe: mirror?.timeframe || 'M5',
    price: n(mirror?.price) || n(scan.price) || candles.at(-1)?.close || null,
    candles,
    latest_candle: mirror?.latest_candle || candles.at(-1) || null,
    scan_id: scan.id || null,
    updated_at: updatedAt,
    source: 'latest_scan_raw_mirror',
    serverTime: new Date().toISOString(),
  };
  CACHE.mirror = { savedAt: Date.now(), body };
  return cloneBody(body);
}
async function readScannerState(scanId = null) {
  if (cachedHit(CACHE.state, MIRROR_CACHE_MS)) return cloneBody(CACHE.state.body);
  if (!supabaseReady()) return { scan: null, zones: [], lockedZones: [] };
  let scan = null;
  if (scanId) {
    const scanRows = await supabaseGet(`eurusd_smart_money_scans?select=*&id=eq.${encodeURIComponent(scanId)}&limit=1`).catch(() => []);
    scan = Array.isArray(scanRows) ? scanRows[0] : null;
  }
  if (!scan) {
    const latestRows = await supabaseGet('eurusd_smart_money_scans?select=*&order=created_at.desc&limit=1').catch(() => []);
    scan = Array.isArray(latestRows) ? latestRows[0] : null;
  }
  let zones = [];
  if (scan?.id) {
    zones = await supabaseGet(`eurusd_smart_money_zones?select=*&scan_id=eq.${encodeURIComponent(scan.id)}&order=type.asc,score.desc&limit=24`).catch(() => []);
  }
  const lockedZones = await supabaseGet('eurusd_smart_money_trading_zones?select=*&order=type.asc,updated_at.desc').catch(() => []);
  const body = { scan, zones: Array.isArray(zones) ? zones : [], lockedZones: Array.isArray(lockedZones) ? lockedZones : [] };
  CACHE.state = { savedAt: Date.now(), body };
  return cloneBody(body);
}

async function fetchWebSocketHubPrice() {
  if (!HUB_HEALTH_URL) return null;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(HUB_HEALTH_URL, { signal: controller.signal, headers: { 'Cache-Control': 'no-cache' } });
    if (!res.ok) return null;
    const hub = await res.json();
    const lastTickMs = hub.last_tick_at ? new Date(hub.last_tick_at).getTime() : 0;
    const fresh = Number.isFinite(lastTickMs) && (Date.now() - lastTickMs) <= HUB_MAX_AGE_MS;
    const latest = hub.latest_candle || null;
    const price = n(hub.price) || n(latest?.close);
    if (!hub.ok || !hub.connected || !hub.subscribed || !fresh || price == null) return null;
    return {
      symbol: SYMBOL,
      price,
      latest_candle: latest,
      serverTime: new Date().toISOString(),
      mirror: true,
      live: true,
      source: 'websocket_hub_direct',
      hub: true,
      hubUrl: HUB_HEALTH_URL,
      last_tick_at: hub.last_tick_at,
      last_write_at: hub.last_write_at,
      hub_status: hub.status || null,
      stale: false,
    };
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchTwelveDataPrice() {
  if (!API_KEY) throw new Error('Missing TWELVE_DATA_API_KEY');
  if (cachedHit(CACHE.price, PRICE_CACHE_MS)) return cloneBody(CACHE.price.body);
  const url = `${TD_PRICE}?symbol=${encodeURIComponent(SYMBOL)}&apikey=${API_KEY}&format=JSON`;
  const apiRes = await fetch(url);
  const json = await apiRes.json();
  const price = n(json.price);
  if (!apiRes.ok || !Number.isFinite(price)) throw new Error(json.message || json.status || 'No live EUR/USD price returned');
  const body = { symbol: SYMBOL, price, serverTime: new Date().toISOString(), mirror: false, fallback: true };
  CACHE.price = { savedAt: Date.now(), body };
  return body;
}
async function fetchTwelveDataCandles(outputsize) {
  if (!API_KEY) throw new Error('Missing TWELVE_DATA_API_KEY');
  const candleCacheKey = `${SYMBOL}:5min:${outputsize}`;
  const candleCache = CACHE.candles.get(candleCacheKey);
  if (cachedHit(candleCache, CANDLE_CACHE_MS)) return cloneBody(candleCache.body);
  const url = `${TD_TIME_SERIES}?symbol=${encodeURIComponent(SYMBOL)}&interval=5min&outputsize=${outputsize}&timezone=UTC&apikey=${API_KEY}&format=JSON`;
  const apiRes = await fetch(url);
  const json = await apiRes.json();
  if (!apiRes.ok || !Array.isArray(json.values)) throw new Error(json.message || json.status || 'No EUR/USD M5 candle data returned');
  const candles = json.values
    .slice()
    .reverse()
    .map((v) => ({ time: parseTime(v.datetime), open: n(v.open), high: n(v.high), low: n(v.low), close: n(v.close) }))
    .filter((c) => c.time && [c.open, c.high, c.low, c.close].every(Number.isFinite));
  const body = { symbol: SYMBOL, timeframe: 'M5', candles, serverTime: new Date().toISOString(), mirror: false, fallback: true };
  CACHE.candles.set(candleCacheKey, { savedAt: Date.now(), body });
  return body;
}

exports.handler = async function (event) {
  try {
    const mode = String(event.queryStringParameters?.mode || 'candles').toLowerCase();
    const outputsize = Math.min(500, Math.max(80, Number(event.queryStringParameters?.outputsize || 220)));
    const mirror = await readMirrorState();

    if (mode === 'state') {
      const scannerState = await readScannerState(mirror?.scan_id || null);
      let candles = mirror?.candles || [];
      let price = mirror?.price || null;
      let usedFallback = false;
      if ((!candles.length || price == null) && ALLOW_TD_FALLBACK) {
        const fallback = await fetchTwelveDataCandles(outputsize);
        candles = fallback.candles || [];
        price = candles.at(-1)?.close || price;
        usedFallback = true;
      }
      return response(200, {
        symbol: SYMBOL,
        timeframe: 'M5',
        mirror: Boolean(mirror && !usedFallback),
        stale: Boolean(mirror?.stale),
        fallback: usedFallback,
        price,
        candles,
        scan: scannerState.scan,
        zones: scannerState.zones,
        lockedZones: scannerState.lockedZones,
        mirrorUpdatedAt: mirror?.updated_at || null,
        serverTime: new Date().toISOString(),
      });
    }

    if (mode === 'price') {
      // First choice: direct read from our Railway WebSocket hub health endpoint.
      // This removes Supabase/write latency from the visible moving candle while keeping
      // Twelve Data API keys private and customers away from the provider feed.
      const hubLive = await fetchWebSocketHubPrice();
      if (hubLive) return response(200, hubLive);

      // Fallback: Supabase scanner mirror written by the hub/scanner.
      if (mirrorPriceFreshEnough(mirror)) {
        return response(200, {
          symbol: SYMBOL,
          price: mirror.price,
          latest_candle: mirror.latest_candle || null,
          serverTime: new Date().toISOString(),
          mirror: true,
          live: true,
          source: mirror.source || 'fresh_scanner_mirror',
          stale: Boolean(mirror.stale),
          mirrorUpdatedAt: mirror.updated_at,
        });
      }
      if (!ALLOW_TD_FALLBACK) {
        if (mirror?.price != null) return response(200, { symbol: SYMBOL, price: mirror.price, latest_candle: mirror.latest_candle || null, serverTime: new Date().toISOString(), mirror: true, live: false, source: mirror.source || 'stale_scanner_mirror', stale: true, mirrorUpdatedAt: mirror.updated_at });
        return response(503, { error: 'No scanner mirror price available yet' });
      }
      const live = await fetchTwelveDataPrice();
      return response(200, { ...live, live: true, source: 'server_twelvedata_live_price', mirror: false, mirrorUpdatedAt: mirror?.updated_at || null });
    }

    if (mirror?.candles?.length) {
      return response(200, { symbol: SYMBOL, timeframe: 'M5', candles: mirror.candles.slice(-outputsize), price: mirror.price, serverTime: new Date().toISOString(), mirror: true, stale: Boolean(mirror.stale), mirrorUpdatedAt: mirror.updated_at });
    }
    if (!ALLOW_TD_FALLBACK) return response(503, { error: 'No scanner mirror candles available yet' });
    return response(200, await fetchTwelveDataCandles(outputsize));
  } catch (err) {
    return response(500, { error: err.message || 'Chart data request failed' });
  }
};
