'use strict';

const http = require('http');
const WebSocket = require('ws');

const TD_API_KEY = process.env.TWELVE_DATA_API_KEY || process.env.TWELVE_DATA_KEY;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY;
const SYMBOL = process.env.SYMBOL || process.env.EURUSD_SYMBOL || 'EUR/USD';
const TIMEFRAME_SECONDS = Number(process.env.TIMEFRAME_SECONDS || 300);
const HISTORY_CANDLES = Number(process.env.HISTORY_CANDLES || 220);
const SUPABASE_WRITE_MS = Number(process.env.SUPABASE_WRITE_MS || 2000);
const SUPABASE_SYNC_MS = Number(process.env.SUPABASE_SYNC_MS || 60000);
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS || 10000);
const RECONNECT_MIN_MS = Number(process.env.RECONNECT_MIN_MS || 2000);
const RECONNECT_MAX_MS = Number(process.env.RECONNECT_MAX_MS || 30000);
const PORT = Number(process.env.PORT || 3000);

if (!TD_API_KEY) throw new Error('Missing TWELVE_DATA_API_KEY');
if (!SUPABASE_URL || !SERVICE_KEY) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');

const state = {
  ws: null,
  connected: false,
  subscribed: false,
  reconnectAttempt: 0,
  lastTickAt: null,
  lastWriteAt: null,
  lastSyncAt: null,
  lastError: null,
  price: null,
  candles: [],
  latestCandle: null,
  pendingWrite: false,
  writeInFlight: false,
  status: 'starting',
};

function nowIso() { return new Date().toISOString(); }
function n(v) { const x = Number(v); return Number.isFinite(x) ? x : null; }
function round(v, d = 5) { const x = Number(v); return Number.isFinite(x) ? Number(x.toFixed(d)) : null; }
function bucketStartSec(timestampMs = Date.now()) {
  const sec = Math.floor(timestampMs / 1000);
  return Math.floor(sec / TIMEFRAME_SECONDS) * TIMEFRAME_SECONDS;
}
function parseTime(value) {
  if (!value) return null;
  if (typeof value === 'number') return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  const iso = String(value).includes('T') ? String(value) : `${String(value).replace(' ', 'T')}Z`;
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? Math.floor(d.getTime() / 1000) : null;
}
function normaliseCandle(c) {
  if (!c) return null;
  const out = {
    time: n(c.time) || parseTime(c.datetime || c.candle_open_time),
    open: n(c.open),
    high: n(c.high),
    low: n(c.low),
    close: n(c.close),
  };
  return out.time && [out.open, out.high, out.low, out.close].every(Number.isFinite) ? out : null;
}
function normaliseCandles(raw) {
  return (Array.isArray(raw) ? raw : []).map(normaliseCandle).filter(Boolean).sort((a, b) => a.time - b.time);
}

async function supabaseRequest(path, { method = 'GET', body, headers = {} } = {}) {
  const base = `${SUPABASE_URL.replace(/\/$/, '')}/rest/v1`;
  const res = await fetch(`${base}/${path}`, {
    method,
    headers: {
      apikey: SERVICE_KEY,
      Authorization: `Bearer ${SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!res.ok) throw new Error(data?.message || data?.error || text || `Supabase request failed ${res.status}`);
  return data;
}

async function loadExistingMirror() {
  const rows = await supabaseRequest(`eurusd_smart_money_chart_state?select=*&symbol=eq.${encodeURIComponent(SYMBOL)}&limit=1`).catch((err) => {
    state.lastError = `Mirror load failed: ${err.message}`;
    return [];
  });
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return null;
  const candles = normaliseCandles(row.candles);
  if (candles.length) {
    state.candles = candles.slice(-HISTORY_CANDLES);
    state.latestCandle = state.candles[state.candles.length - 1];
    state.price = n(row.price) || n(state.latestCandle?.close) || state.price;
    state.lastSyncAt = nowIso();
  }
  return row;
}

async function bootstrapHistoryFromTwelveData() {
  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(SYMBOL)}&interval=5min&outputsize=${Math.max(80, HISTORY_CANDLES)}&timezone=UTC&apikey=${TD_API_KEY}&format=JSON`;
  const res = await fetch(url);
  const json = await res.json();
  if (!res.ok || !Array.isArray(json.values)) throw new Error(json.message || json.status || 'Twelve Data history bootstrap failed');
  state.candles = json.values.slice().reverse().map((v) => normaliseCandle({
    time: parseTime(v.datetime),
    open: v.open,
    high: v.high,
    low: v.low,
    close: v.close,
  })).filter(Boolean).slice(-HISTORY_CANDLES);
  state.latestCandle = state.candles[state.candles.length - 1] || null;
  state.price = n(state.latestCandle?.close) || state.price;
}

function applyTick(price, timestampMs = Date.now()) {
  const px = n(price);
  if (px == null) return false;
  const bucket = bucketStartSec(timestampMs);
  let last = state.candles[state.candles.length - 1];

  if (!last) {
    last = { time: bucket, open: px, high: px, low: px, close: px };
    state.candles.push(last);
  } else if (last.time < bucket) {
    last = { time: bucket, open: last.close, high: Math.max(last.close, px), low: Math.min(last.close, px), close: px };
    state.candles.push(last);
  } else if (last.time === bucket) {
    last = { ...last, high: Math.max(Number(last.high), px), low: Math.min(Number(last.low), px), close: px };
    state.candles[state.candles.length - 1] = last;
  } else {
    // Out-of-order tick. Keep the visible candle stable but update price.
    last = { ...last, close: px, high: Math.max(Number(last.high), px), low: Math.min(Number(last.low), px) };
    state.candles[state.candles.length - 1] = last;
  }

  state.candles = state.candles.slice(-HISTORY_CANDLES);
  state.latestCandle = state.candles[state.candles.length - 1] || last;
  state.price = px;
  state.lastTickAt = nowIso();
  state.pendingWrite = true;
  return true;
}

function extractTicks(payload) {
  const ticks = [];
  const seen = new Set();
  function maybe(obj) {
    if (!obj || typeof obj !== 'object') return;
    const symbol = obj.symbol || obj.instrument || obj.s || obj.fs || obj.pair;
    const price = n(obj.price ?? obj.p ?? obj.close ?? obj.value ?? obj.mid ?? obj.bid ?? obj.ask);
    if (price == null) return;
    if (symbol && String(symbol).toUpperCase() !== SYMBOL.toUpperCase()) return;
    const tsRaw = obj.timestamp ?? obj.ts ?? obj.time ?? obj.t ?? obj.datetime;
    let timestampMs = Date.now();
    if (typeof tsRaw === 'number') timestampMs = tsRaw > 1e12 ? tsRaw : tsRaw * 1000;
    else if (tsRaw) {
      const parsed = new Date(tsRaw).getTime();
      if (Number.isFinite(parsed)) timestampMs = parsed;
    }
    const key = `${symbol || SYMBOL}:${price}:${timestampMs}`;
    if (!seen.has(key)) { seen.add(key); ticks.push({ price, timestampMs }); }
  }
  function walk(x, depth = 0) {
    if (depth > 4 || x == null) return;
    if (Array.isArray(x)) return x.forEach((v) => walk(v, depth + 1));
    if (typeof x === 'object') {
      maybe(x);
      Object.values(x).forEach((v) => {
        if (v && (Array.isArray(v) || typeof v === 'object')) walk(v, depth + 1);
      });
    }
  }
  walk(payload);
  return ticks;
}

async function writeMirror(reason = 'live_tick') {
  if (state.writeInFlight || !state.pendingWrite || !state.candles.length) return;
  state.writeInFlight = true;
  state.pendingWrite = false;
  try {
    const existing = await loadExistingMirror().catch(() => null);
    // loadExistingMirror can refresh candle history. Re-apply latest price after sync if needed.
    if (state.price != null) applyTick(state.price, Date.now());
    const existingMetadata = existing && typeof existing.metadata === 'object' && existing.metadata !== null ? existing.metadata : {};
    const payload = {
      symbol: SYMBOL,
      updated_at: nowIso(),
      timeframe: 'M5',
      price: round(state.price),
      candles: state.candles.slice(-HISTORY_CANDLES),
      latest_candle: state.latestCandle,
      source: 'twelvedata_websocket_hub',
      metadata: {
        ...existingMetadata,
        websocket_hub: {
          active: true,
          provider: 'twelvedata',
          symbol: SYMBOL,
          reason,
          last_tick_at: state.lastTickAt,
          last_write_at: nowIso(),
          write_interval_ms: SUPABASE_WRITE_MS,
          rule: 'One private WebSocket hub writes the live current M5 candle. Customer charts read this mirror and never connect to Twelve Data.',
        },
      },
    };
    await supabaseRequest('eurusd_smart_money_chart_state?on_conflict=symbol', {
      method: 'POST',
      body: payload,
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    });
    state.lastWriteAt = nowIso();
    state.status = 'writing_live_mirror';
  } catch (err) {
    state.pendingWrite = true;
    state.lastError = `Mirror write failed: ${err.message}`;
  } finally {
    state.writeInFlight = false;
  }
}

function subscribe(ws) {
  const msg = { action: 'subscribe', params: { symbols: SYMBOL } };
  ws.send(JSON.stringify(msg));
  state.subscribed = true;
  state.status = `subscribed ${SYMBOL}`;
}

function connect() {
  const url = `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(TD_API_KEY)}`;
  const ws = new WebSocket(url, { handshakeTimeout: 15000 });
  state.ws = ws;
  state.connected = false;
  state.subscribed = false;
  state.status = 'connecting';

  ws.on('open', () => {
    state.connected = true;
    state.reconnectAttempt = 0;
    state.lastError = null;
    subscribe(ws);
  });

  ws.on('message', (buf) => {
    let payload = null;
    try { payload = JSON.parse(buf.toString()); } catch { payload = { raw: buf.toString() }; }
    if (payload?.event === 'subscribe-status' || payload?.status === 'ok') return;
    if (payload?.event === 'heartbeat' || payload?.action === 'heartbeat') return;
    if (payload?.code || payload?.message?.toLowerCase?.().includes('error')) {
      state.lastError = JSON.stringify(payload).slice(0, 500);
    }
    const ticks = extractTicks(payload);
    for (const tick of ticks) applyTick(tick.price, tick.timestampMs);
  });

  ws.on('close', (code, reason) => {
    state.connected = false;
    state.subscribed = false;
    state.status = 'closed';
    state.lastError = `WebSocket closed ${code} ${reason ? reason.toString() : ''}`.trim();
    scheduleReconnect();
  });

  ws.on('error', (err) => {
    state.lastError = `WebSocket error: ${err.message}`;
  });
}

function scheduleReconnect() {
  state.reconnectAttempt += 1;
  const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * Math.max(1, state.reconnectAttempt));
  setTimeout(() => {
    if (!state.connected) connect();
  }, delay);
}

async function start() {
  await loadExistingMirror();
  if (!state.candles.length) {
    await bootstrapHistoryFromTwelveData().catch((err) => { state.lastError = `History bootstrap failed: ${err.message}`; });
  }
  connect();

  setInterval(() => {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      try { state.ws.send(JSON.stringify({ action: 'heartbeat' })); } catch {}
      try { state.ws.ping(); } catch {}
    }
  }, HEARTBEAT_MS);

  setInterval(() => writeMirror('scheduled_buffered_live_write'), SUPABASE_WRITE_MS);
  setInterval(() => loadExistingMirror().catch(() => null), SUPABASE_SYNC_MS);
}

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      ok: true,
      service: 'eurusd-twelvedata-websocket-hub',
      symbol: SYMBOL,
      connected: state.connected,
      subscribed: state.subscribed,
      status: state.status,
      price: state.price,
      latest_candle: state.latestCandle,
      candles: state.candles.length,
      last_tick_at: state.lastTickAt,
      last_write_at: state.lastWriteAt,
      last_sync_at: state.lastSyncAt,
      last_error: state.lastError,
      time: nowIso(),
    }));
    return;
  }
  res.statusCode = 404;
  res.end('not found');
});

server.listen(PORT, () => {
  console.log(`EUR/USD WebSocket hub listening on :${PORT}`);
  start().catch((err) => {
    state.lastError = err.message;
    console.error(err);
  });
});
