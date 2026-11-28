// Stock concept: metadata, up to 20 years of daily OHLCV, latest quote, resampling.
import { q, tx } from '../db.js';
import { AppError, log, normalizeTicker } from '../util.js';
import { findUniverse, findBenchmark, isKnownTicker } from '../universe.js';
import { getSimQuote, resetSimQuote } from './market.js';
import { liveConfig, getLiveQuote } from './live.js';

const DAY_MS = 86_400_000;
const HISTORY_YEARS = 20;

export const stockConfig = {
  // 'yahoo' fetches real data (falls back to synthetic for universe tickers if offline);
  // 'synthetic' never touches the network (used by tests and offline demos).
  source: process.env.PRICE_SOURCE || 'yahoo',
  quoteMaxAgeDays: Number(process.env.QUOTE_MAX_AGE_DAYS || 5),
  refreshAfterMs: 12 * 60 * 60 * 1000,
};

function ensureStockRow(ticker, name, sector) {
  const meta = findUniverse(ticker) || findBenchmark(ticker);
  q.run(
    `INSERT INTO stock (ticker, company_name, sector) VALUES (?, ?, ?)
     ON CONFLICT(ticker) DO NOTHING`,
    ticker,
    name || meta?.name || ticker,
    sector || meta?.sector || 'Unknown',
  );
}

async function fetchYahooHost(ticker, host) {
  const period2 = Math.floor(Date.now() / 1000);
  const period1 = period2 - HISTORY_YEARS * 365 * 86400;
  const url = `https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}?period1=${period1}&period2=${period2}&interval=1d`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
  const json = await res.json();
  const r = json?.chart?.result?.[0];
  if (!r?.timestamp) throw new Error(json?.chart?.error?.description || 'no data');
  const quote = r.indicators.quote[0];
  const bars = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const [o, h, l, c, v] = ['open', 'high', 'low', 'close', 'volume'].map((k) => quote[k][i]);
    if ([o, h, l, c].some((x) => x == null || !Number.isFinite(x))) continue;
    bars.push({ date: new Date(r.timestamp[i] * 1000).toISOString().slice(0, 10), open: o, high: h, low: l, close: c, volume: v ?? 0 });
  }
  return {
    bars,
    name: r.meta.longName || r.meta.shortName,
    lastPrice: r.meta.regularMarketPrice ?? bars.at(-1)?.close,
    lastQuoteAt: new Date((r.meta.regularMarketTime ?? period2) * 1000).toISOString(),
  };
}

// Yahoo exposes the same chart API on two hosts; when one is rate-limited or blocked the
// other usually still answers. Trying both is the cheapest way to survive a flaky demo.
const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];

async function fetchYahoo(ticker) {
  const errors = [];
  for (const host of YAHOO_HOSTS) {
    try {
      const data = await fetchYahooHost(ticker, host);
      if (host !== YAHOO_HOSTS[0]) log(`History for ${ticker} came from the ${host} mirror`);
      return data;
    } catch (err) {
      errors.push(`${host}: ${err.message}`);
    }
  }
  throw new Error(errors.join(' | '));
}

// Deterministic geometric Brownian motion per ticker, so the app works offline and
// tests are reproducible. Always labelled source='synthetic' so it is never mistaken for market data.
export function syntheticHistory(ticker, { years = HISTORY_YEARS, end = new Date(), drift = null, vol = null } = {}) {
  let seed = [...ticker].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 2166136261);
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const gauss = () => Math.sqrt(-2 * Math.log(rand() || 1e-12)) * Math.cos(2 * Math.PI * rand());
  const mu = drift ?? 0.04 + rand() * 0.08;
  const sigma = vol ?? 0.15 + rand() * 0.2;
  const dt = 1 / 252;
  const bars = [];
  let price = 20 + rand() * 80;
  const start = new Date(end.getTime() - years * 365 * DAY_MS);
  for (let t = start.getTime(); t <= end.getTime(); t += DAY_MS) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const open = price;
    price = price * Math.exp((mu - 0.5 * sigma * sigma) * dt + sigma * Math.sqrt(dt) * gauss());
    const hi = Math.max(open, price) * (1 + rand() * 0.01);
    const lo = Math.min(open, price) * (1 - rand() * 0.01);
    bars.push({ date: d.toISOString().slice(0, 10), open, high: hi, low: lo, close: price, volume: Math.floor(1e6 + rand() * 5e6) });
  }
  return { bars, lastPrice: price, lastQuoteAt: end.toISOString() };
}

export function saveHistory(ticker, data, source) {
  tx(() => {
    ensureStockRow(ticker);
    const ins = `INSERT OR REPLACE INTO price_bar (ticker, date, open, high, low, close, volume, source) VALUES (?,?,?,?,?,?,?,?)`;
    for (const b of data.bars) q.run(ins, ticker, b.date, b.open, b.high, b.low, b.close, b.volume, source);
    q.run(
      `UPDATE stock SET last_price = ?, last_quote_at = ?, last_updated = ?, source = ?,
         company_name = COALESCE(?, company_name) WHERE ticker = ?`,
      data.lastPrice, data.lastQuoteAt, new Date().toISOString(), source, data.name ?? null, ticker,
    );
    // Fresh daily data starts a new simulated session anchored to the latest close.
    resetSimQuote(ticker, data.lastPrice, data.bars.at(-2)?.close ?? data.lastPrice);
  });
}

export async function loadHistory(rawTicker, { force = false } = {}) {
  const ticker = normalizeTicker(rawTicker);
  ensureStockRow(ticker);
  const s = q.get('SELECT * FROM stock WHERE ticker = ?', ticker);
  const count = q.get('SELECT COUNT(*) AS n FROM price_bar WHERE ticker = ?', ticker).n;
  if (!force && count > 0 && s.last_updated && Date.now() - Date.parse(s.last_updated) < stockConfig.refreshAfterMs) {
    return { ticker, bars: count, source: s.source, cached: true };
  }

  let data = null;
  let source = 'synthetic';
  if (stockConfig.source === 'yahoo') {
    try {
      data = await fetchYahoo(ticker);
      source = 'yahoo';
    } catch (err) {
      log(`History fetch failed for ${ticker}: ${err.message}`, 'WARN');
    }
  }
  if (!data) {
    if (count > 0) return { ticker, bars: count, source: s.source, cached: true };
    if (stockConfig.source === 'yahoo' && !isKnownTicker(ticker)) {
      throw new AppError(`NO_DATA: could not load price history for ${ticker}`, 404, 'NO_DATA');
    }
    data = syntheticHistory(ticker);
  }
  saveHistory(ticker, data, source);
  log(`Cached ${data.bars.length} daily bars for ${ticker} (${source})`);
  return { ticker, bars: data.bars.length, source, cached: false };
}

export function getStock(ticker) {
  return q.get('SELECT * FROM stock WHERE ticker = ?', normalizeTicker(ticker));
}

export function getBars(ticker, { from = null, interval = 'DAILY' } = {}) {
  const rows = from
    ? q.all('SELECT date, open, high, low, close, volume FROM price_bar WHERE ticker = ? AND date >= ? ORDER BY date', ticker, from)
    : q.all('SELECT date, open, high, low, close, volume FROM price_bar WHERE ticker = ? ORDER BY date', ticker);
  return resample(rows, interval);
}

function weekKey(dateStr) {
  const d = new Date(dateStr + 'T00:00:00Z');
  const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY_MS);
  return monday.toISOString().slice(0, 10);
}

// Derive weekly / monthly bars from daily OHLCV; each bar is dated by its last trading day.
export function resample(daily, interval = 'DAILY') {
  if (interval === 'DAILY') return daily;
  const keyOf = interval === 'WEEKLY' ? weekKey : (d) => d.slice(0, 7);
  if (interval !== 'WEEKLY' && interval !== 'MONTHLY') throw new AppError(`Unknown interval ${interval}`);
  const out = [];
  let cur = null;
  let curKey = null;
  for (const b of daily) {
    const k = keyOf(b.date);
    if (k !== curKey) {
      if (cur) out.push(cur);
      cur = { ...b };
      curKey = k;
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
      cur.date = b.date;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// Returns { status: OK | STALE | NO_DATA, price, asOf, source }. Orders never fill unless
// status is OK. With the simulated market on, the intraday sim_quote is the live price;
// the daily bar source is kept as `underlyingSource` so simulated data is never confused
// with market data.
export function getQuote(rawTicker, now = new Date()) {
  const ticker = normalizeTicker(rawTicker);
  if (liveConfig.enabled) return getLiveQuote(ticker, now);
  const s = q.get('SELECT last_price, last_quote_at, source FROM stock WHERE ticker = ?', ticker);
  const sim = getSimQuote(ticker, now);
  if (sim) {
    return {
      ticker,
      status: 'OK',
      price: sim.price,
      asOf: sim.updatedAt,
      source: 'simulated',
      underlyingSource: s?.source ?? null,
      anchorAsOf: s?.last_quote_at ?? null,
      prevClose: sim.prevClose,
      changePct: sim.changePct,
      dayOpen: sim.dayOpen,
      dayHigh: sim.dayHigh,
      dayLow: sim.dayLow,
      volume: sim.volume,
    };
  }
  if (!s || s.last_price == null || !s.last_quote_at) return { ticker, status: 'NO_DATA', price: null, asOf: null, source: s?.source ?? null };
  const ageDays = (now.getTime() - Date.parse(s.last_quote_at)) / DAY_MS;
  return {
    ticker,
    status: ageDays > stockConfig.quoteMaxAgeDays ? 'STALE' : 'OK',
    price: s.last_price,
    asOf: s.last_quote_at,
    source: s.source,
  };
}

// Test / admin hook to set a quote directly (e.g. to simulate a price move).
export function setQuote(ticker, price, at = new Date()) {
  ensureStockRow(ticker);
  q.run('UPDATE stock SET last_price = ?, last_quote_at = ? WHERE ticker = ?', price, at.toISOString(), ticker);
  resetSimQuote(ticker, price, price, at, { force: true });
}
