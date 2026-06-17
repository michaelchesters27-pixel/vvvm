const chartState = {
  chart: null,
  candleSeries: null,
  candles: [],
  currentPrice: null,
  scan: null,
  zones: [],
  lockedZones: [],
  config: null,
  priceLines: [],
  redrawTimer: null,
  positionTool: null,
  positionDrag: null,
  // Sticky overlay anchors keep selected zones inside the visible price scale.
  // They are updated in place; they are not destroyed/recreated on every scan.
  zoneAnchorSeries: [],
  zoneAnchorMap: new Map(),
  pendingBandFrame: null,
  didInitialFit: false,
  // Keeps manually selected overlay zones stable between live price refreshes.
  // Closest/locked zones only move when the scanner state changes, not because
  // the live candle moved by a fraction of a pip.
  selectedZoneCache: new Map(),
  lastCandleSignature: null,
  lastScannerStateSignature: null,
};

const PRICE_DECIMALS = 5;
const FIVE_MINUTES_SECONDS = 5 * 60;
const EURUSD_PIP = 0.0001;
const LONDON_TZ = 'Europe/London';
const $ = (id) => document.getElementById(id);

function chartTimeToDate(time) {
  if (typeof time === 'number') return new Date(time * 1000);
  if (time && typeof time === 'object' && 'year' in time) {
    return new Date(Date.UTC(time.year, (time.month || 1) - 1, time.day || 1));
  }
  return new Date(Number(time) * 1000);
}
function londonTimeLabel(time, withDate = false) {
  const d = chartTimeToDate(time);
  if (!Number.isFinite(d.getTime())) return '';
  const opts = withDate
    ? { timeZone: LONDON_TZ, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }
    : { timeZone: LONDON_TZ, hour: '2-digit', minute: '2-digit', hour12: false };
  return new Intl.DateTimeFormat('en-GB', opts).format(d);
}
function londonBusinessDayLabel(time) {
  const d = chartTimeToDate(time);
  if (!Number.isFinite(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', { timeZone: LONDON_TZ, day: '2-digit', month: 'short', year: '2-digit' }).format(d);
}

function updateChartClock() {
  const el = $('chartClock');
  if (!el) return;
  el.textContent = new Intl.DateTimeFormat('en-GB', {
    timeZone: LONDON_TZ, weekday: 'short', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short',
  }).format(new Date());
}
updateChartClock();
setInterval(updateChartClock, 1000);

function fmt(n, decimals = PRICE_DECIMALS) {
  const x = Number(n);
  return Number.isFinite(x) ? x.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) : '—';
}
function esc(v) { return String(v ?? '').replace(/[&<>'"]/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' }[ch])); }

function score(v) {
  const x = Number(v);
  return Number.isFinite(x) ? `${Math.round(x)}/100` : '—';
}
function badgeClass(v) {
  const s = String(v || '').toLowerCase();
  if (s.includes('wait') || s.includes('watch') || s.includes('hunt') || s.includes('neutral') || s.includes('mixed') || s.includes('not ready') || s.includes('context weak') || s.includes('target too close')) return 'warn';
  if (s.includes('bear') || s.includes('sell') || s.includes('supply') || s === 'false') return 'bad';
  if (s.includes('bull') || s.includes('buy') || s.includes('demand') || s === 'true') return 'good';
  return 'neutral';
}
function marketDirection(scan = {}) {
  const mtf = scan.timeframe_agreement || {};
  const execution = scan.raw?.execution_setup || {};
  const ctx = execution?.context || {};
  const rawBias = String(ctx.mtfBias || mtf.bias || scan.mtf_bias || scan.market_state || '').toLowerCase();
  if (rawBias.includes('bear')) return 'bearish';
  if (rawBias.includes('bull')) return 'bullish';
  const bull = Number(ctx.bullPct ?? mtf.bullPct ?? scan.bull_score ?? 0);
  const bear = Number(ctx.bearPct ?? mtf.bearPct ?? scan.bear_score ?? 0);
  if (bear >= 60 && bear > bull + 10) return 'bearish';
  if (bull >= 60 && bull > bear + 10) return 'bullish';
  const broad = String(scan.raw?.broad_machine_verdict || scan.verdict || '').toLowerCase();
  if (broad.includes('sell') || broad.includes('bear')) return 'bearish';
  if (broad.includes('buy') || broad.includes('bull')) return 'bullish';
  return 'neutral';
}
function confidenceClass(n, direction) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 'neutral';
  const dir = String(direction || '').toLowerCase();
  if (x >= 85) {
    if (dir === 'bearish') return 'bad flash';
    if (dir === 'bullish') return 'good flash';
    return 'warn';
  }
  if (x >= 70) {
    if (dir === 'bearish') return 'bad';
    if (dir === 'bullish') return 'good';
    return 'warn';
  }
  if (x >= 60) return 'warn';
  return 'neutral';
}
function biasToneFromDirection(direction, confidenceTone = '') {
  const dir = String(direction || '').toLowerCase();
  const shouldFlash = String(confidenceTone || '').includes('flash');
  if (dir === 'bearish') return `bad${shouldFlash ? ' flash' : ''}`;
  if (dir === 'bullish') return `good${shouldFlash ? ' flash' : ''}`;
  return 'warn';
}
function setTone(el, tone, extra = '') {
  if (!el) return;
  el.className = `${extra} ${tone || 'neutral'}`.trim();
}
function updateMirrorCards() {
  const scan = chartState.scan || {};
  const direction = marketDirection(scan);
  const confidenceValue = scan.institutional_confidence ?? scan.confidence;
  const confidenceTone = confidenceClass(confidenceValue, direction);
  const biasTone = biasToneFromDirection(direction, confidenceTone);
  const biasLabel = direction === 'bearish' ? 'BEARISH' : direction === 'bullish' ? 'BULLISH' : 'NEUTRAL';

  const biasValue = $('chartBiasValue');
  const biasIcon = $('chartBiasIcon');
  const confidenceValueEl = $('chartConfidenceValue');
  const confidenceIcon = $('chartConfidenceIcon');

  if (biasValue) biasValue.textContent = scan?.id ? biasLabel : '—';
  setTone(biasValue, scan?.id ? biasTone : 'neutral', 'smallBias');
  setTone(biasIcon, scan?.id ? biasTone : 'neutral', 'metricIcon');

  if (confidenceValueEl) confidenceValueEl.textContent = scan?.id ? score(confidenceValue) : '—';
  setTone(confidenceValueEl, scan?.id ? confidenceTone : 'neutral');
  setTone(confidenceIcon, scan?.id ? confidenceTone : 'neutral', 'metricIcon');
}
function setError(message) {
  const box = $('chartError');
  if (!box) return;
  if (!message) { box.classList.add('hidden'); box.textContent = ''; return; }
  box.textContent = message;
  box.classList.remove('hidden');
}
function setStatus(text, tone = '') {
  const el = $('chartStatus');
  if (!el) return;
  el.textContent = text;
  el.className = `chartLivePill ${tone}`.trim();
}
async function getJson(url, options = {}) {
  const res = await fetch(url, { cache: 'no-store', ...options });
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (!res.ok) throw new Error(data?.error || data?.message || text || `Request failed: ${res.status}`);
  return data;
}
async function supabaseRest(path) {
  const { supabaseUrl, supabaseAnonKey } = chartState.config || {};
  if (!supabaseUrl || !supabaseAnonKey) throw new Error('Chart setup is incomplete: missing Supabase config.');
  const url = `${supabaseUrl.replace(/\/$/, '')}/rest/v1/${path}`;
  const res = await fetch(url, {
    cache: 'no-store',
    headers: { apikey: supabaseAnonKey, Authorization: `Bearer ${supabaseAnonKey}`, 'Content-Type': 'application/json' },
  });
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = text; } }
  if (!res.ok) throw new Error(data?.message || data?.error || text || `Supabase request failed ${res.status}`);
  return data;
}

function initChart() {
  if (!window.LightweightCharts) throw new Error('Chart library failed to load. Check internet/CDN access.');
  const container = $('chartContainer');
  chartState.chart = LightweightCharts.createChart(container, {
    layout: {
      background: { type: LightweightCharts.ColorType.Solid, color: '#07111e' },
      textColor: '#dbeafe',
      fontFamily: 'Inter, ui-sans-serif, system-ui, Arial',
      attributionLogo: false,
    },
    grid: {
      vertLines: { color: 'rgba(148, 163, 184, 0.10)' },
      horzLines: { color: 'rgba(148, 163, 184, 0.10)' },
    },
    rightPriceScale: {
      borderColor: 'rgba(148, 163, 184, 0.22)',
      scaleMargins: { top: 0.08, bottom: 0.08 },
    },
    timeScale: {
      borderColor: 'rgba(148, 163, 184, 0.22)',
      timeVisible: true,
      secondsVisible: false,
      rightOffset: 9,
      barSpacing: 8,
      tickMarkFormatter: (time, tickMarkType) => {
        const type = String(tickMarkType || '').toLowerCase();
        if (type.includes('year') || type.includes('month') || type.includes('day')) return londonBusinessDayLabel(time);
        return londonTimeLabel(time);
      },
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal,
      vertLine: { color: 'rgba(125, 211, 252, 0.35)', labelBackgroundColor: '#0b1725' },
      horzLine: { color: 'rgba(125, 211, 252, 0.35)', labelBackgroundColor: '#0b1725' },
    },
    localization: {
      priceFormatter: (price) => fmt(price),
      timeFormatter: (time) => londonTimeLabel(time, true),
    },
  });

  chartState.candleSeries = chartState.chart.addCandlestickSeries({
    upColor: '#22c55e',
    downColor: '#ef4444',
    borderUpColor: '#22c55e',
    borderDownColor: '#ef4444',
    wickUpColor: '#86efac',
    wickDownColor: '#fca5a5',
    priceFormat: { type: 'price', precision: 5, minMove: 0.00001 },
  });

  chartState.chart.timeScale().subscribeVisibleLogicalRangeChange(scheduleOverlayDraw);
  window.addEventListener('resize', () => {
    const wrap = $('chartWrap');
    if (!wrap) return;
    chartState.chart.resize(wrap.clientWidth, wrap.clientHeight);
    scheduleOverlayDraw();
  });
  const wrap = $('chartWrap');
  chartState.chart.resize(wrap.clientWidth, wrap.clientHeight);
}

function activeLayers() {
  const layers = {};
  document.querySelectorAll('[data-layer]').forEach((input) => { layers[input.dataset.layer] = input.checked; });
  return layers;
}

function currentScannerKey() {
  return String(chartState.scan?.id || chartState.scan?.created_at || 'no-scan-yet');
}
function zoneFingerprint(z) {
  if (!z || !isUsableZone(z)) return null;
  const lo = numeric(z.low);
  const hi = numeric(z.high);
  const id = z.id || z.zone_id || z.fingerprint || z.created_at || z.updated_at || '';
  return `${id}:${Number(lo).toFixed(5)}:${Number(hi).toFixed(5)}`;
}
function forgetUntickedZoneCaches(layers) {
  const allowed = new Set();
  if (layers.bestActiveDemand) allowed.add('bestActiveDemand');
  if (layers.bestActiveSupply) allowed.add('bestActiveSupply');
  if (layers.lockedDemand) allowed.add('lockedDemand');
  if (layers.lockedSupply) allowed.add('lockedSupply');
  for (const key of chartState.selectedZoneCache.keys()) {
    if (!allowed.has(key)) chartState.selectedZoneCache.delete(key);
  }
}
function stableOverlayZone(layerKey, resolver) {
  const scanKey = currentScannerKey();
  const existing = chartState.selectedZoneCache.get(layerKey);

  // This is the anti-jump rule: while the latest scanner row is the same,
  // keep showing the same selected zone. Do not recalculate the closest zone
  // just because live price ticked up/down inside the current candle.
  if (existing && existing.scanKey === scanKey && isUsableZone(existing.zone)) {
    return existing.zone;
  }

  const next = resolver();
  const fp = zoneFingerprint(next);
  if (next && fp) {
    const clean = { ...next };
    chartState.selectedZoneCache.set(layerKey, { scanKey, fingerprint: fp, zone: clean });
    return clean;
  }

  // If the new scan temporarily has no clean zone, keep the previous visual
  // rather than flashing the box off the screen. When a new valid zone appears,
  // it will replace this on the next scanner state change.
  if (existing && isUsableZone(existing.zone)) return existing.zone;
  return null;
}
function candlesVisibleInCurrentRange() {
  if (!chartState.chart || !chartState.candles.length) return true;
  const range = chartState.chart.timeScale().getVisibleLogicalRange?.();
  if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to)) return true;
  const first = 0;
  const last = chartState.candles.length - 1;
  const overlapFrom = Math.max(first, Math.floor(range.from));
  const overlapTo = Math.min(last, Math.ceil(range.to));
  const visibleBars = Math.max(0, overlapTo - overlapFrom + 1);
  const rangeBars = Math.max(1, Math.ceil(range.to - range.from));
  const enoughBarsVisible = visibleBars >= Math.min(6, Math.max(2, Math.floor(rangeBars * 0.12)));

  // Also require the latest/near-latest candles not to be miles off to the left/right.
  const latestReasonablyNear = range.to >= last - 3 && range.from <= last + 8;
  return enoughBarsVisible && latestReasonablyNear;
}
function latestCandleVerticallyVisible() {
  const wrap = $('chartWrap');
  const last = chartState.candles.at(-1);
  if (!wrap || !last || !chartState.candleSeries) return true;
  const y = chartState.candleSeries.priceToCoordinate(Number(last.close));
  if (!Number.isFinite(y)) return false;
  return y >= 8 && y <= wrap.clientHeight - 8;
}
function refocusLatestCandlesIfEmpty() {
  if (!chartState.chart || !chartState.candles.length) return;
  if (candlesVisibleInCurrentRange() && latestCandleVerticallyVisible()) return;
  const lastIndex = chartState.candles.length - 1;
  chartState.chart.timeScale().setVisibleLogicalRange({
    from: Math.max(0, lastIndex - 115),
    to: lastIndex + 8,
  });
}
function numeric(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}
function distanceToZone(zone, price) {
  const low = numeric(zone?.low), high = numeric(zone?.high), px = numeric(price);
  if (low === null || high === null || px === null) return Infinity;
  if (px >= low && px <= high) return 0;
  if (px < low) return low - px;
  return px - high;
}
function zoneMid(z) {
  const low = numeric(z?.low), high = numeric(z?.high);
  return low === null || high === null ? null : (low + high) / 2;
}
function activeScannerZones(type) {
  return (chartState.zones || [])
    .filter(z => z.type === type && isUsableZone(z))
    .filter(z => {
      const status = String(z.status || 'active').toLowerCase();
      return status === 'active' || (!status.includes('broken') && !status.includes('invalid'));
    });
}
function cleanZoneGap() {
  // Small separation buffer so closest demand/supply cannot sit on top of one another.
  // It scales with current M5 volatility but never becomes huge on EUR/USD.
  const atrValue = candleAtr(chartState.candles || [], 14);
  return Math.max(EURUSD_PIP * 0.25, Math.min(EURUSD_PIP * 2.0, atrValue * 0.18));
}

function bestActiveZone(type) {
  const matches = (chartState.zones || [])
    .filter(z => z.type === type && isUsableZone(z))
    .slice()
    .sort((a, b) => {
      const scoreDiff = Number(b.score || 0) - Number(a.score || 0);
      if (scoreDiff) return scoreDiff;
      return Math.abs(Number(a.distance_from_price || 999)) - Math.abs(Number(b.distance_from_price || 999));
    });
  if (!matches.length) return null;
  const active = matches.filter(z => {
    const status = String(z.status || 'active').toLowerCase();
    return status === 'active' || (!status.includes('broken') && !status.includes('invalid'));
  });
  // Mirror the Structure & Liquidity card: active zone first; if none are active,
  // keep the highest-ranked scanner zone available rather than inventing a nearest one.
  return active[0] || matches[0] || null;
}
function cleanClosestZone(type) {
  const px = numeric(chartState.currentPrice ?? chartState.scan?.raw?.live_reference_price ?? chartState.scan?.price ?? chartState.candles.at(-1)?.close);
  if (px === null) return null;
  const gap = cleanZoneGap();
  const matches = activeScannerZones(type);
  if (!matches.length) return null;

  // Chart rule: closest DEMAND must be a clean support zone below current price.
  // Closest SUPPLY must be a clean resistance zone above current price.
  // This prevents the same messy balance area being plotted as both demand and supply.
  const directional = matches.filter(z => {
    const low = numeric(z.low), high = numeric(z.high);
    if (low === null || high === null) return false;
    return type === 'demand' ? high <= px - gap : low >= px + gap;
  });

  return directional.slice().sort((a, b) => {
    const da = type === 'demand' ? px - numeric(a.high) : numeric(a.low) - px;
    const db = type === 'demand' ? px - numeric(b.high) : numeric(b.low) - px;
    return da - db || Number(b.score || 0) - Number(a.score || 0);
  })[0] || null;
}
function closestZone(type) {
  return cleanClosestZone(type);
}
function isUsableZone(z) {
  return z && numeric(z.low) !== null && numeric(z.high) !== null && numeric(z.low) !== numeric(z.high);
}
function isLockedZoneActive(z) {
  if (!isUsableZone(z)) return false;
  const status = String(z.status || 'active').toLowerCase();
  const lockStatus = String(z.lock_status || 'locked').toLowerCase();
  return !status.includes('broken') && !status.includes('invalid') && !lockStatus.includes('broken') && !lockStatus.includes('invalid');
}
function lockedZone(type) {
  // Locked zones should not vanish on the chart just because the latest dynamic scanner zones re-rank.
  // Source of truth is the persisted trading-zone table first. If an older deployment marked it broken,
  // still show it as a fallback until the scanner replaces it with a fresh locked zone.
  const persisted = (chartState.lockedZones || []).filter(z => z.type === type && isUsableZone(z));
  const activePersisted = persisted.find(isLockedZoneActive);
  if (activePersisted) return activePersisted;

  const rawPack = chartState.scan?.raw?.locked_trading_zones || {};
  const rawZone = rawPack?.[type];
  if (isLockedZoneActive(rawZone)) return rawZone;

  return persisted[0] || (isUsableZone(rawZone) ? rawZone : null);
}
function fibLevels() {
  return chartState.scan?.raw?.fib_read?.reads?.M5?.levels || {};
}
function addPriceLine(title, price, color, style = 'Dashed') {
  const p = numeric(price);
  if (p === null || !chartState.candleSeries) return;
  const lineStyle = style === 'Solid' ? LightweightCharts.LineStyle.Solid : LightweightCharts.LineStyle.Dashed;
  const line = chartState.candleSeries.createPriceLine({
    price: p,
    color,
    lineWidth: 1,
    lineStyle,
    axisLabelVisible: true,
    title,
  });
  chartState.priceLines.push(line);
}
function clearPriceLines() {
  if (!chartState.candleSeries) return;
  chartState.priceLines.forEach(line => {
    try { chartState.candleSeries.removePriceLine(line); } catch (_) {}
  });
  chartState.priceLines = [];
}
function addZoneBand(label, low, high, className) {
  const overlay = $('zoneOverlay');
  if (!overlay || !chartState.candleSeries) return;
  const lo = numeric(low), hi = numeric(high);
  if (lo === null || hi === null || lo === hi) return;
  const yHigh = chartState.candleSeries.priceToCoordinate(Math.max(lo, hi));
  const yLow = chartState.candleSeries.priceToCoordinate(Math.min(lo, hi));
  if (!Number.isFinite(yHigh) || !Number.isFinite(yLow)) return;
  const top = Math.min(yHigh, yLow);
  const height = Math.max(3, Math.abs(yLow - yHigh));
  const el = document.createElement('div');
  el.className = `zoneBand ${className}`;
  el.style.top = `${top}px`;
  el.style.height = `${height}px`;
  el.innerHTML = `<span class="zoneLabel">${esc(label)} ${fmt(Math.min(lo, hi))}–${fmt(Math.max(lo, hi))}</span>`;
  overlay.appendChild(el);
}
function clearZoneBands() {
  const overlay = $('zoneOverlay');
  if (overlay) overlay.innerHTML = '';
}

function syncZoneBands(zoneBands = []) {
  const overlay = $('zoneOverlay');
  if (!overlay || !chartState.candleSeries) return;
  const existing = new Map();
  overlay.querySelectorAll('[data-zone-key]').forEach((el) => existing.set(el.dataset.zoneKey, el));
  const wanted = new Set();

  zoneBands.forEach((z) => {
    const lo = numeric(z.low), hi = numeric(z.high);
    if (lo === null || hi === null || lo === hi) return;
    const key = String(z.key || z.className || z.label || `${lo}-${hi}`);
    wanted.add(key);
    const yHigh = chartState.candleSeries.priceToCoordinate(Math.max(lo, hi));
    const yLow = chartState.candleSeries.priceToCoordinate(Math.min(lo, hi));

    // Do not delete a selected zone just because the chart is mid-rescale for one frame.
    // If it already exists, leave it visually in place until the next frame can project it.
    if (!Number.isFinite(yHigh) || !Number.isFinite(yLow)) return;

    let el = existing.get(key);
    if (!el) {
      el = document.createElement('div');
      el.dataset.zoneKey = key;
      overlay.appendChild(el);
    }
    const top = Math.min(yHigh, yLow);
    const height = Math.max(3, Math.abs(yLow - yHigh));
    el.className = `zoneBand ${z.className}`;
    el.style.top = `${top}px`;
    el.style.height = `${height}px`;
    el.innerHTML = `<span class="zoneLabel">${esc(z.label)} ${fmt(Math.min(lo, hi))}–${fmt(Math.max(lo, hi))}</span>`;
  });

  for (const [key, el] of existing.entries()) {
    if (!wanted.has(key)) el.remove();
  }
}

function createInvisibleAnchorSeries() {
  if (!chartState.chart) return null;
  return chartState.chart.addLineSeries({
    color: 'rgba(0,0,0,0)',
    lineWidth: 1,
    priceLineVisible: false,
    lastValueVisible: false,
    crosshairMarkerVisible: false,
    priceFormat: { type: 'price', precision: 5, minMove: 0.00001 },
  });
}

function clearZoneScaleAnchors() {
  if (!chartState.chart) return;
  for (const anchor of chartState.zoneAnchorMap.values()) {
    try { if (anchor.lowSeries) chartState.chart.removeSeries(anchor.lowSeries); } catch (_) {}
    try { if (anchor.highSeries) chartState.chart.removeSeries(anchor.highSeries); } catch (_) {}
  }
  chartState.zoneAnchorMap.clear();
  (chartState.zoneAnchorSeries || []).forEach((series) => {
    try { chartState.chart.removeSeries(series); } catch (_) {}
  });
  chartState.zoneAnchorSeries = [];
}

function buildAnchorData(price) {
  const p = numeric(price);
  if (p === null || !Array.isArray(chartState.candles) || !chartState.candles.length) return [];
  // Put an invisible value on every candle timestamp. Lightweight Charts only
  // auto-scales from data inside the visible time range, so endpoint-only lines
  // can fail when the user zooms/scrolls. Constant data across all candles keeps
  // selected zones visible without snapping the time view.
  return chartState.candles
    .map(c => ({ time: c.time, value: p }))
    .filter(row => row.time != null && Number.isFinite(Number(row.value)));
}

function syncZoneScaleAnchors(zoneBands = []) {
  if (!chartState.chart) return;
  const wanted = new Map();
  zoneBands.forEach((z) => {
    const lo = numeric(z.low), hi = numeric(z.high);
    if (lo === null || hi === null || lo === hi) return;
    const key = z.key || `${z.className || 'zone'}:${z.label || ''}`;
    wanted.set(key, { low: Math.min(lo, hi), high: Math.max(lo, hi), label: z.label || key });
  });

  // Remove anchors only when the user unticks the layer or the scanner truly has
  // no zone for that selected layer. Do not remove/recreate anchors on each scan.
  for (const [key, anchor] of chartState.zoneAnchorMap.entries()) {
    if (wanted.has(key)) continue;
    try { if (anchor.lowSeries) chartState.chart.removeSeries(anchor.lowSeries); } catch (_) {}
    try { if (anchor.highSeries) chartState.chart.removeSeries(anchor.highSeries); } catch (_) {}
    chartState.zoneAnchorMap.delete(key);
  }

  // Update existing anchors in place. If the zone values have not changed, they
  // remain visually stable. If the scanner changes the zone slightly, the same
  // overlay moves to the new price instead of disappearing from the screen.
  for (const [key, z] of wanted.entries()) {
    let anchor = chartState.zoneAnchorMap.get(key);
    if (!anchor) {
      anchor = { lowSeries: createInvisibleAnchorSeries(), highSeries: createInvisibleAnchorSeries(), low: null, high: null, label: z.label };
      chartState.zoneAnchorMap.set(key, anchor);
    }
    const lowChanged = anchor.low !== z.low;
    const highChanged = anchor.high !== z.high;
    const timeCountChanged = anchor.timeCount !== chartState.candles.length;
    const lastTimeChanged = anchor.lastTime !== chartState.candles.at(-1)?.time;
    if (anchor.lowSeries && (lowChanged || timeCountChanged || lastTimeChanged)) {
      anchor.lowSeries.setData(buildAnchorData(z.low));
      anchor.low = z.low;
    }
    if (anchor.highSeries && (highChanged || timeCountChanged || lastTimeChanged)) {
      anchor.highSeries.setData(buildAnchorData(z.high));
      anchor.high = z.high;
    }
    anchor.timeCount = chartState.candles.length;
    anchor.lastTime = chartState.candles.at(-1)?.time;
    anchor.label = z.label;
  }
}

function candleAtr(candles, period = 14) {
  const rows = (candles || []).slice(-Math.max(period + 5, 30));
  if (rows.length < 3) return EURUSD_PIP * 3;
  const trs = [];
  for (let i = 1; i < rows.length; i++) {
    const c = rows[i];
    const prev = rows[i - 1];
    const tr = Math.max(
      Math.abs(Number(c.high) - Number(c.low)),
      Math.abs(Number(c.high) - Number(prev.close)),
      Math.abs(Number(c.low) - Number(prev.close))
    );
    if (Number.isFinite(tr)) trs.push(tr);
  }
  const sample = trs.slice(-period);
  if (!sample.length) return EURUSD_PIP * 3;
  return sample.reduce((a, b) => a + b, 0) / sample.length;
}

function candlePivots(candles, side = 'high', wing = 3) {
  const rows = (candles || []).slice(0, -2); // ignore the building candle and the candle before it
  const out = [];
  for (let i = wing; i < rows.length - wing; i++) {
    const c = rows[i];
    const price = Number(side === 'high' ? c.high : c.low);
    if (!Number.isFinite(price)) continue;
    let ok = true;
    for (let j = i - wing; j <= i + wing; j++) {
      if (j === i) continue;
      const compare = Number(side === 'high' ? rows[j].high : rows[j].low);
      if (!Number.isFinite(compare)) continue;
      if (side === 'high' && price <= compare) ok = false;
      if (side === 'low' && price >= compare) ok = false;
      if (!ok) break;
    }
    if (ok) out.push({ price, time: c.time, index: i });
  }
  return out;
}

function clusterLiquidityPoints(points, tolerance, side = 'high') {
  const sorted = (points || [])
    .filter(p => Number.isFinite(Number(p.price)))
    .slice()
    .sort((a, b) => Number(a.price) - Number(b.price));
  const groups = [];
  for (const p of sorted) {
    let group = groups.find(g => Math.abs(Number(g.price) - Number(p.price)) <= tolerance);
    if (!group) {
      group = { price: Number(p.price), touches: 0, lastTime: 0, points: [] };
      groups.push(group);
    }
    group.points.push(p);
    group.touches += 1;
    group.lastTime = Math.max(Number(group.lastTime || 0), Number(p.time || 0));
    const prices = group.points.map(x => Number(x.price)).filter(Number.isFinite);
    // For buy-side liquidity, keep the upper edge of the pool. For sell-side, keep the lower edge.
    group.price = side === 'high' ? Math.max(...prices) : Math.min(...prices);
  }
  return groups;
}

function addLiquidityCandidate(list, { price, side, source, touches = 1, force = false, lastTime = 0, minDistance = 0, maxDistance = Infinity, priority = 0 }) {
  const px = numeric(chartState.currentPrice ?? chartState.candles.at(-1)?.close);
  const level = numeric(price);
  if (px === null || level === null || level <= 0) return;
  if (side === 'buy' && level <= px) return;
  if (side === 'sell' && level >= px) return;
  const distance = Math.abs(level - px);
  if (!force && distance < minDistance) return;
  if (Number.isFinite(maxDistance) && distance > maxDistance) return;
  list.push({
    price: level,
    side,
    source,
    touches,
    lastTime,
    distance,
    priority,
    score: priority + (Math.min(4, Number(touches || 1)) * 12) + (Number(lastTime || 0) / 10000000000) - (distance / Math.max(EURUSD_PIP, minDistance || EURUSD_PIP)),
  });
}

function deDupeLiquidity(candidates, tolerance) {
  const accepted = [];
  for (const c of candidates.sort((a, b) => b.score - a.score)) {
    if (accepted.some(x => Math.abs(Number(x.price) - Number(c.price)) <= tolerance)) continue;
    accepted.push(c);
  }
  return accepted;
}

function meaningfulLiquidityLevels() {
  const candles = chartState.candles || [];
  const px = numeric(chartState.currentPrice ?? candles.at(-1)?.close);
  if (px === null || candles.length < 30) return { buy: null, sell: null, minDistance: null };

  const atrValue = Math.max(EURUSD_PIP * 2.5, candleAtr(candles, 14));
  // Filters out tiny micro-liquidity sitting right on the current candle.
  const minDistance = Math.max(EURUSD_PIP * 3.5, atrValue * 1.15);
  const tolerance = Math.max(EURUSD_PIP * 0.8, atrValue * 0.28);
  const maxDistance = Math.max(EURUSD_PIP * 55, atrValue * 14);
  const recentCandles = candles.slice(-210);
  const highs = candlePivots(recentCandles, 'high', 3);
  const lows = candlePivots(recentCandles, 'low', 3);
  const highPools = clusterLiquidityPoints(highs, tolerance, 'high');
  const lowPools = clusterLiquidityPoints(lows, tolerance, 'low');

  const buyCandidates = [];
  const sellCandidates = [];
  highPools.forEach(g => addLiquidityCandidate(buyCandidates, {
    price: g.price,
    side: 'buy',
    source: g.touches >= 2 ? `Equal highs liquidity (${g.touches} touches)` : 'Swing-high liquidity',
    touches: g.touches,
    lastTime: g.lastTime,
    minDistance,
    maxDistance,
    priority: g.touches >= 2 ? 32 : 12,
  }));
  lowPools.forEach(g => addLiquidityCandidate(sellCandidates, {
    price: g.price,
    side: 'sell',
    source: g.touches >= 2 ? `Equal lows liquidity (${g.touches} touches)` : 'Swing-low liquidity',
    touches: g.touches,
    lastTime: g.lastTime,
    minDistance,
    maxDistance,
    priority: g.touches >= 2 ? 32 : 12,
  }));

  // The scanner's own higher-timeframe/target levels can be used, but not when they are tiny micro-levels beside the current price.
  const scan = chartState.scan || {};
  addLiquidityCandidate(buyCandidates, { price: scan.buy_side_liquidity, side: 'buy', source: 'Scanner buy-side liquidity', minDistance, maxDistance, priority: 20 });
  addLiquidityCandidate(sellCandidates, { price: scan.sell_side_liquidity, side: 'sell', source: 'Scanner sell-side liquidity', minDistance, maxDistance, priority: 20 });

  // Previous-day high/low are meaningful reference liquidity. Keep them available even when close, because price may be sweeping them.
  addLiquidityCandidate(buyCandidates, { price: scan.pdh, side: 'buy', source: 'PDH liquidity', touches: 2, force: true, minDistance, maxDistance, priority: 44 });
  addLiquidityCandidate(sellCandidates, { price: scan.pdl, side: 'sell', source: 'PDL liquidity', touches: 2, force: true, minDistance, maxDistance, priority: 44 });

  const buy = deDupeLiquidity(buyCandidates, tolerance).sort((a, b) => {
    const aForced = a.source.includes('PDH') ? 0 : 1;
    const bForced = b.source.includes('PDH') ? 0 : 1;
    return aForced - bForced || a.distance - b.distance || b.score - a.score;
  })[0] || null;
  const sell = deDupeLiquidity(sellCandidates, tolerance).sort((a, b) => {
    const aForced = a.source.includes('PDL') ? 0 : 1;
    const bForced = b.source.includes('PDL') ? 0 : 1;
    return aForced - bForced || a.distance - b.distance || b.score - a.score;
  })[0] || null;

  return { buy, sell, minDistance, tolerance };
}

function setOverlayStatus(messages = []) {
  const el = $('overlayStatus');
  if (!el) return;
  const clean = messages.filter(Boolean);
  if (!clean.length) {
    el.innerHTML = '<b>Clean chart:</b> No scanner overlays selected. Tick a layer above when you want it plotted.';
    return;
  }
  el.innerHTML = clean.map(m => `<div>${esc(m)}</div>`).join('');
}
function drawOverlays() {
  clearPriceLines();
  if (chartState.pendingBandFrame) {
    cancelAnimationFrame(chartState.pendingBandFrame);
    chartState.pendingBandFrame = null;
  }

  const layers = activeLayers();
  forgetUntickedZoneCaches(layers);
  const scan = chartState.scan || {};
  const execution = scan.raw?.execution_setup || {};
  const target = scan.smart_money_targets?.primary || null;
  const overlayMessages = [];
  const zoneBands = [];

  function queueZone(label, z, className) {
    if (!z || !isUsableZone(z)) return false;
    zoneBands.push({ key: className, label, low: z.low, high: z.high, className });
    return true;
  }

  if (layers.bestActiveDemand) {
    const z = stableOverlayZone('bestActiveDemand', () => bestActiveZone('demand'));
    if (queueZone('Best active demand', z, 'demand')) overlayMessages.push('Best active demand: plotted.');
    else overlayMessages.push('Best active demand: no demand zone available from scanner.');
  }
  if (layers.bestActiveSupply) {
    const z = stableOverlayZone('bestActiveSupply', () => bestActiveZone('supply'));
    if (queueZone('Best active supply', z, 'supply')) overlayMessages.push('Best active supply: plotted.');
    else overlayMessages.push('Best active supply: no supply zone available from scanner.');
  }
  if (layers.lockedDemand) {
    const z = stableOverlayZone('lockedDemand', () => lockedZone('demand'));
    if (queueZone('Locked demand', z, 'lockedDemand')) overlayMessages.push('Locked demand: plotted.');
    else overlayMessages.push('Locked demand: no locked demand zone saved yet.');
  }
  if (layers.lockedSupply) {
    const z = stableOverlayZone('lockedSupply', () => lockedZone('supply'));
    if (queueZone('Locked supply', z, 'lockedSupply')) overlayMessages.push('Locked supply: plotted.');
    else overlayMessages.push('Locked supply: no locked supply zone saved yet.');
  }

  const fib = fibLevels();
  if (layers.fibGolden && (fib['65_low'] != null || fib['618_high'] != null)) {
    queueZone('Fib golden 61–65', { low: fib['65_low'], high: fib['618_high'] }, 'fibGolden');
    addPriceLine('Fib 61.8', fib['618'], '#fbbf24');
    addPriceLine('Fib 65', fib['65'], '#fbbf24');
    overlayMessages.push('Fib golden zone: plotted.');
  }
  if (layers.fibRed && (fib['88_low'] != null || fib['88_high'] != null)) {
    queueZone('Fib red 88.6', { low: fib['88_low'], high: fib['88_high'] }, 'fibRed');
    addPriceLine('Fib 88.6', fib['88'], '#fb7185');
    overlayMessages.push('Fib red zone: plotted.');
  }
  if (layers.bosChoch) {
    addPriceLine('M5 BOS', scan.m5_bos_level, '#38bdf8');
    addPriceLine('M5 CHoCH', scan.m5_choch_level, '#fbbf24');
  }
  if (layers.liquidity) {
    const liquidity = meaningfulLiquidityLevels();
    if (liquidity.buy) addPriceLine(`Meaningful buy-side: ${liquidity.buy.source}`, liquidity.buy.price, '#f59e0b');
    if (liquidity.sell) addPriceLine(`Meaningful sell-side: ${liquidity.sell.source}`, liquidity.sell.price, '#f59e0b');
    if (!liquidity.buy && scan.pdh) addPriceLine('PDH liquidity', scan.pdh, '#64748b');
    if (!liquidity.sell && scan.pdl) addPriceLine('PDL liquidity', scan.pdl, '#64748b');
  }
  if (layers.invalidation) {
    addPriceLine('Invalidation', scan.invalidation_level, '#ef4444', 'Solid');
  }
  if (layers.tradeLevels) {
    addPriceLine('Entry/watch level', execution.required_break || execution.entry || execution.entry_price, '#e0f2fe', 'Solid');
    addPriceLine('SL / invalidation', execution.stop_loss || execution.sl || scan.invalidation_level, '#ef4444', 'Solid');
    addPriceLine('TP / target', execution.take_profit || execution.tp || target?.price || scan.target_level, '#22c55e', 'Solid');
  }

  setOverlayStatus(overlayMessages);

  // Keep selected zone anchors alive and update them in place. Zones now only
  // move when the scanner's actual zone prices change, not when price refreshes.
  syncZoneScaleAnchors(zoneBands);

  // Draw/update the translucent bands after the chart has had a frame to apply
  // the invisible scale anchors. We update the same DOM bands in place instead
  // of clearing/recreating them, which removes the small jump/flicker.
  chartState.pendingBandFrame = requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      refocusLatestCandlesIfEmpty();
      syncZoneBands(zoneBands);
      chartState.pendingBandFrame = null;
      drawPositionTool();
    });
  });
}
function scheduleOverlayDraw() {
  clearTimeout(chartState.redrawTimer);
  chartState.redrawTimer = setTimeout(() => {
    drawOverlays();
  }, 120);
}


function priceToY(price) {
  const p = numeric(price);
  if (p === null || !chartState.candleSeries) return null;
  const y = chartState.candleSeries.priceToCoordinate(p);
  return Number.isFinite(y) ? y : null;
}
function yToPrice(y) {
  if (!chartState.candleSeries || typeof chartState.candleSeries.coordinateToPrice !== 'function') return null;
  const price = chartState.candleSeries.coordinateToPrice(y);
  return numeric(price);
}
function toolRiskReward(tool = chartState.positionTool) {
  if (!tool) return { risk: null, reward: null, rr: null, valid: false };
  const entry = numeric(tool.entry), stop = numeric(tool.stop), target = numeric(tool.target);
  if (entry === null || stop === null || target === null) return { risk: null, reward: null, rr: null, valid: false };
  const risk = Math.abs(entry - stop);
  const reward = Math.abs(target - entry);
  const correctLong = tool.type === 'long' && stop < entry && target > entry;
  const correctShort = tool.type === 'short' && stop > entry && target < entry;
  const valid = risk > 0 && reward > 0 && (correctLong || correctShort);
  return { risk, reward, rr: valid ? reward / risk : null, valid };
}
function updatePositionReadout() {
  const el = $('positionToolReadout');
  if (!el) return;
  const tool = chartState.positionTool;
  if (!tool) {
    el.textContent = 'No position tool active.';
    return;
  }
  const rr = toolRiskReward(tool);
  const typeClass = tool.type === 'long' ? 'longText' : 'shortText';
  const typeLabel = tool.type === 'long' ? 'LONG POSITION' : 'SHORT POSITION';
  const riskPips = rr.risk ? rr.risk / EURUSD_PIP : null;
  const rewardPips = rr.reward ? rr.reward / EURUSD_PIP : null;
  el.innerHTML = `<b class="${typeClass}">${typeLabel}</b>`
    + `Entry: ${fmt(tool.entry)}<br>`
    + `Stop: ${fmt(tool.stop)} · Target: ${fmt(tool.target)}<br>`
    + `<span class="rrText">RR: ${rr.valid ? rr.rr.toFixed(2) : '—'}</span>`
    + `${riskPips && rewardPips ? ` · Risk ${riskPips.toFixed(1)} pips / Reward ${rewardPips.toFixed(1)} pips` : ''}`;
}
function clampPositionTool(tool) {
  const minStep = EURUSD_PIP * 0.5;
  if (!tool) return;
  if (tool.type === 'long') {
    if (tool.stop >= tool.entry) tool.stop = tool.entry - minStep;
    if (tool.target <= tool.entry) tool.target = tool.entry + minStep;
  } else {
    if (tool.stop <= tool.entry) tool.stop = tool.entry + minStep;
    if (tool.target >= tool.entry) tool.target = tool.entry - minStep;
  }
}
function createPositionTool(type) {
  const px = numeric(chartState.currentPrice ?? chartState.candles.at(-1)?.close);
  if (px === null) return;
  const risk = Math.max(EURUSD_PIP * 8, candleAtr(chartState.candles, 14) * 1.25);
  const reward = risk * 2;
  chartState.positionTool = type === 'short'
    ? { type: 'short', entry: px, stop: px + risk, target: px - reward }
    : { type: 'long', entry: px, stop: px - risk, target: px + reward };
  clampPositionTool(chartState.positionTool);
  drawPositionTool();
  updatePositionReadout();
}
function clearPositionTool() {
  chartState.positionTool = null;
  const overlay = $('positionOverlay');
  if (overlay) overlay.innerHTML = '';
  updatePositionReadout();
}
function lineLabel(handle, price, tool, rr) {
  if (handle === 'entry') return `Entry ${fmt(price)}`;
  if (handle === 'stop') return `Stop ${fmt(price)}`;
  return `Target ${fmt(price)} · RR ${rr.valid ? rr.rr.toFixed(2) : '—'}`;
}
function makePositionLine(handle, price, tool, rr) {
  const y = priceToY(price);
  if (y === null) return null;
  const line = document.createElement('div');
  line.className = `positionDragLine ${handle}`;
  line.dataset.handle = handle;
  line.style.top = `${y}px`;
  line.innerHTML = `<span class="positionDragHandle"></span><span class="positionLineLabel">${esc(lineLabel(handle, price, tool, rr))}</span>`;
  line.addEventListener('pointerdown', startPositionDrag);
  return line;
}
function drawPositionTool() {
  const overlay = $('positionOverlay');
  if (!overlay) return;
  overlay.innerHTML = '';
  const tool = chartState.positionTool;
  if (!tool || !chartState.candleSeries) {
    updatePositionReadout();
    return;
  }
  clampPositionTool(tool);
  const yEntry = priceToY(tool.entry);
  const yStop = priceToY(tool.stop);
  const yTarget = priceToY(tool.target);
  if (yEntry === null || yStop === null || yTarget === null) {
    updatePositionReadout();
    return;
  }
  const rr = toolRiskReward(tool);

  const profitBand = document.createElement('div');
  profitBand.className = 'positionBoxBand profit';
  profitBand.style.top = `${Math.min(yEntry, yTarget)}px`;
  profitBand.style.height = `${Math.max(3, Math.abs(yEntry - yTarget))}px`;
  overlay.appendChild(profitBand);

  const lossBand = document.createElement('div');
  lossBand.className = 'positionBoxBand loss';
  lossBand.style.top = `${Math.min(yEntry, yStop)}px`;
  lossBand.style.height = `${Math.max(3, Math.abs(yEntry - yStop))}px`;
  overlay.appendChild(lossBand);

  ['target', 'entry', 'stop'].forEach((handle) => {
    const line = makePositionLine(handle, tool[handle], tool, rr);
    if (line) overlay.appendChild(line);
  });

  const badge = document.createElement('div');
  badge.className = 'positionRRBadge';
  const midY = Math.min(Math.max(18, yEntry), overlay.clientHeight - 18);
  badge.style.top = `${midY}px`;
  badge.innerHTML = `<b>${tool.type === 'long' ? 'LONG' : 'SHORT'} RR ${rr.valid ? rr.rr.toFixed(2) : '—'}</b>Drag Entry / Stop / Target`;
  overlay.appendChild(badge);
  updatePositionReadout();
}
function startPositionDrag(event) {
  const handle = event.currentTarget?.dataset?.handle;
  if (!handle || !chartState.positionTool) return;
  event.preventDefault();
  event.currentTarget.setPointerCapture?.(event.pointerId);
  const tool = chartState.positionTool;
  chartState.positionDrag = {
    handle,
    startEntry: tool.entry,
    startStop: tool.stop,
    startTarget: tool.target,
    risk: Math.abs(tool.entry - tool.stop) || EURUSD_PIP * 8,
    reward: Math.abs(tool.target - tool.entry) || EURUSD_PIP * 16,
  };
  document.addEventListener('pointermove', movePositionDrag);
  document.addEventListener('pointerup', endPositionDrag, { once: true });
}
function movePositionDrag(event) {
  const drag = chartState.positionDrag;
  const tool = chartState.positionTool;
  const wrap = $('chartWrap');
  if (!drag || !tool || !wrap) return;
  const rect = wrap.getBoundingClientRect();
  const y = Math.max(0, Math.min(rect.height, event.clientY - rect.top));
  const price = yToPrice(y);
  if (price === null) return;
  const minStep = EURUSD_PIP * 0.5;

  if (drag.handle === 'entry') {
    tool.entry = price;
    if (tool.type === 'long') {
      tool.stop = price - drag.risk;
      tool.target = price + drag.reward;
    } else {
      tool.stop = price + drag.risk;
      tool.target = price - drag.reward;
    }
  } else if (drag.handle === 'stop') {
    tool.stop = tool.type === 'long' ? Math.min(price, tool.entry - minStep) : Math.max(price, tool.entry + minStep);
  } else if (drag.handle === 'target') {
    tool.target = tool.type === 'long' ? Math.max(price, tool.entry + minStep) : Math.min(price, tool.entry - minStep);
  }
  clampPositionTool(tool);
  drawPositionTool();
}
function endPositionDrag() {
  chartState.positionDrag = null;
  document.removeEventListener('pointermove', movePositionDrag);
  drawPositionTool();
}

async function loadConfig() {
  chartState.config = await getJson('/.netlify/functions/config');
}
async function loadScannerLevels() {
  const state = await getJson('/.netlify/functions/eurusd-chart-data?mode=state&outputsize=220');
  const latest = state.scan || null;
  const nextSignature = `${latest?.id || 'none'}:${state.mirrorUpdatedAt || ''}:${state.price || ''}`;
  chartState.scan = latest;
  chartState.zones = Array.isArray(state.zones) ? state.zones : [];
  chartState.lockedZones = Array.isArray(state.lockedZones) ? state.lockedZones : [];

  if (Array.isArray(state.candles) && state.candles.length) {
    applyCandleSet(state.candles, { preserveView: true });
  }
  if (state.price != null) {
    chartState.currentPrice = Number(state.price);
    $('lastPrice').textContent = fmt(state.price);
  }
  if (latest) {
    $('lastScan').textContent = latest.created_at ? new Date(latest.created_at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '—';
  }
  if (state.fallback) setStatus('● Mirror warming up', 'warn');
  else if (state.stale) setStatus('● Mirror delayed', 'warn');
  else setStatus('● Read-only mirror chart', '');

  chartState.lastScannerStateSignature = nextSignature;
  updateMirrorCards();
  scheduleOverlayDraw();
}
function candleSignature(candles = []) {
  if (!Array.isArray(candles) || !candles.length) return 'empty';
  const first = candles[0];
  const last = candles[candles.length - 1];
  return `${candles.length}:${first?.time}:${last?.time}:${last?.open}:${last?.high}:${last?.low}:${last?.close}`;
}
function applyCandleSet(candles, { preserveView = true } = {}) {
  const next = Array.isArray(candles) ? candles : [];
  if (!next.length) throw new Error('No EUR/USD M5 candles available for chart.');
  const sig = candleSignature(next);
  const preservedRange = preserveView && chartState.didInitialFit && chartState.chart
    ? chartState.chart.timeScale().getVisibleLogicalRange()
    : null;

  chartState.candles = next;
  if (chartState.lastCandleSignature !== sig) {
    chartState.candleSeries.setData(chartState.candles);
    chartState.lastCandleSignature = sig;
  }

  if (!chartState.didInitialFit) {
    chartState.chart.timeScale().fitContent();
    chartState.didInitialFit = true;
  } else if (preservedRange) {
    chartState.chart.timeScale().setVisibleLogicalRange(preservedRange);
    refocusLatestCandlesIfEmpty();
  }

  const last = chartState.candles[chartState.candles.length - 1];
  chartState.currentPrice = last.close;
  $('lastPrice').textContent = fmt(last.close);
  $('loadingOverlay').style.display = 'none';
  scheduleOverlayDraw();
}
async function loadCandles() {
  const data = await getJson('/.netlify/functions/eurusd-chart-data?mode=candles&outputsize=220');
  applyCandleSet(data.candles, { preserveView: true });
}
function updateCurrentCandle(price) {
  const px = numeric(price);
  if (px === null || !chartState.candles.length) return;
  if (numeric(chartState.currentPrice) !== null && Math.abs(px - Number(chartState.currentPrice)) < 0.0000001) {
    return;
  }
  const bucket = Math.floor(Date.now() / (FIVE_MINUTES_SECONDS * 1000)) * FIVE_MINUTES_SECONDS;
  let last = chartState.candles[chartState.candles.length - 1];

  if (last.time < bucket) {
    last = { time: bucket, open: last.close, high: Math.max(last.close, px), low: Math.min(last.close, px), close: px };
    chartState.candles.push(last);
  } else {
    last = {
      ...last,
      high: Math.max(Number(last.high), px),
      low: Math.min(Number(last.low), px),
      close: px,
    };
    chartState.candles[chartState.candles.length - 1] = last;
  }

  chartState.currentPrice = px;
  chartState.candleSeries.update(last);
  const priceEl = $('lastPrice');
  priceEl.textContent = fmt(px);
  priceEl.classList.remove('pricePulse');
  void priceEl.offsetWidth;
  priceEl.classList.add('pricePulse');
  $('currentCandleStatus').textContent = 'moving live';
  scheduleOverlayDraw();
}

function normaliseLiveCandle(candle, fallbackPrice = null) {
  if (!candle || typeof candle !== 'object') return null;
  const out = {
    time: numeric(candle.time) || (candle.datetime ? Math.floor(new Date(candle.datetime).getTime() / 1000) : null),
    open: numeric(candle.open),
    high: numeric(candle.high),
    low: numeric(candle.low),
    close: numeric(candle.close ?? fallbackPrice),
  };
  return out.time && [out.open, out.high, out.low, out.close].every(Number.isFinite) ? out : null;
}
function applyLiveMirrorCandle(candle, fallbackPrice = null) {
  const live = normaliseLiveCandle(candle, fallbackPrice);
  if (!live || !chartState.candles.length) {
    updateCurrentCandle(fallbackPrice);
    return;
  }
  const last = chartState.candles[chartState.candles.length - 1];
  if (!last || live.time > last.time) {
    chartState.candles.push(live);
  } else if (live.time === last.time) {
    chartState.candles[chartState.candles.length - 1] = { ...last, ...live };
  } else {
    const idx = chartState.candles.findIndex(c => Number(c.time) === Number(live.time));
    if (idx >= 0) chartState.candles[idx] = { ...chartState.candles[idx], ...live };
    else updateCurrentCandle(live.close);
  }
  chartState.candles = chartState.candles.slice(-240);
  chartState.currentPrice = live.close;
  chartState.candleSeries.update(live);
  const priceEl = $('lastPrice');
  if (priceEl) {
    priceEl.textContent = fmt(live.close);
    priceEl.classList.remove('pricePulse');
    void priceEl.offsetWidth;
    priceEl.classList.add('pricePulse');
  }
  const statusEl = $('currentCandleStatus');
  if (statusEl) statusEl.textContent = 'moving live';
  scheduleOverlayDraw();
}

async function refreshLivePrice() {
  try {
    const data = await getJson('/.netlify/functions/eurusd-chart-data?mode=price');
    if (data.latest_candle) applyLiveMirrorCandle(data.latest_candle, data.price);
    else updateCurrentCandle(data.price);
    if (String(data.source || '').includes('websocket_hub')) setStatus('● Current candle live via WebSocket hub', '');
    else if (data.source === 'server_twelvedata_live_price') setStatus('● Current candle live via backend', '');
    else if (data.live) setStatus('● Current candle live via mirror', '');
    else setStatus('● Price delayed', 'warn');
  } catch (err) {
    setStatus('● Price delayed', 'warn');
  }
}

function bindControls() {
  // Some browsers restore checkbox state on reload. The requested default is always a clean chart.
  document.querySelectorAll('[data-layer]').forEach((input) => { input.checked = false; });
  document.querySelectorAll('[data-layer]').forEach((input) => input.addEventListener('change', drawOverlays));
  $('longToolBtn')?.addEventListener('click', () => createPositionTool('long'));
  $('shortToolBtn')?.addEventListener('click', () => createPositionTool('short'));
  $('clearToolBtn')?.addEventListener('click', clearPositionTool);
  $('resetViewBtn')?.addEventListener('click', () => {
    if (!chartState.chart) return;
    chartState.chart.timeScale().fitContent();
    chartState.didInitialFit = true;
    refocusLatestCandlesIfEmpty();
    scheduleOverlayDraw();
  });
  updateMirrorCards();
}

async function boot() {
  try {
    setStatus('● Loading chart', 'warn');
    initChart();
    bindControls();
    await loadCandles();
    await loadScannerLevels();
    await refreshLivePrice();
    setStatus('● Read-only mirror chart', '');

    // Lower Twelve Data pressure: candles only need a full reload once per M5 candle.
    // Live price still nudges the current candle, but not aggressively enough to burst minutely limits.
    setInterval(loadCandles, 300000);
    setInterval(loadScannerLevels, 60000);
    setInterval(refreshLivePrice, 1000);
  } catch (err) {
    setError(err.message || 'Chart failed to load.');
    setStatus('● Chart error', 'bad');
    const overlay = $('loadingOverlay');
    if (overlay) overlay.textContent = 'Chart could not load. Check data/API settings.';
  }
}

boot();
