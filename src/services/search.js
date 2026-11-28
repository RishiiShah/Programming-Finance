// Ticker typeahead for the Trade form. Local matches (the 43-stock universe, the SPY
// benchmark and any ticker already cached) answer instantly and offline; Yahoo's public
// symbol search adds the rest of the US-listed stocks and ETFs when the network is up.
import { q } from '../db.js';
import { log } from '../util.js';
import { UNIVERSE, BENCHMARKS } from '../universe.js';
import { stockConfig } from './stock.js';

export const searchConfig = {
  remote: process.env.NODE_ENV !== 'test' && stockConfig.source === 'yahoo' && process.env.TICKER_SEARCH !== 'off',
  timeoutMs: 3000,
  cacheMs: 10 * 60_000,
  maxLimit: 20,
};

// Exchanges Yahoo reports for US listings; anything else (LSE, TSX, crypto…) is dropped
// because quotes and orders here are USD-only.
const US_EXCHANGES = new Set(['NYQ', 'NMS', 'NGM', 'NCM', 'NAS', 'ASE', 'PCX', 'BTS', 'NYS', 'PNK', 'OQB', 'OQX']);
const QUERY_RE = /^[A-Za-z0-9.\- &']{1,40}$/;
const remoteCache = new Map();

// Match tier, lower is better: exact ticker, ticker prefix, name word prefix, ticker
// contains, name contains.
function rank(item, needle) {
  const t = item.ticker;
  const name = (item.name || '').toUpperCase();
  if (t === needle) return 0;
  if (t.startsWith(needle)) return 1;
  if (name.split(/[\s.,&'-]+/).some((w) => w.startsWith(needle))) return 3;
  if (t.includes(needle)) return 4;
  if (name.includes(needle)) return 5;
  return null;
}

function localCandidates() {
  const byTicker = new Map();
  for (const u of UNIVERSE) byTicker.set(u.ticker, { ticker: u.ticker, name: u.name, sector: u.sector, exchange: null, type: 'EQUITY', inUniverse: true });
  for (const b of BENCHMARKS) byTicker.set(b.ticker, { ticker: b.ticker, name: b.name, sector: b.sector, exchange: null, type: 'ETF', inUniverse: false });
  // Only tickers with cached prices: a failed lookup can leave a bare `stock` row behind.
  for (const s of q.all('SELECT ticker, company_name, sector FROM stock s WHERE EXISTS (SELECT 1 FROM price_bar b WHERE b.ticker = s.ticker)')) {
    if (!byTicker.has(s.ticker)) byTicker.set(s.ticker, { ticker: s.ticker, name: s.company_name, sector: s.sector === 'Unknown' ? null : s.sector, exchange: null, type: 'EQUITY', inUniverse: false });
  }
  return [...byTicker.values()];
}

async function remoteSearch(needle, now) {
  const hit = remoteCache.get(needle);
  if (hit && now - hit.at < searchConfig.cacheMs) return hit.items;
  const url = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(needle)}&quotesCount=15&newsCount=0&listsCount=0`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(searchConfig.timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const items = (Array.isArray(json?.quotes) ? json.quotes : [])
    .filter((x) => ['EQUITY', 'ETF'].includes(x?.quoteType) && US_EXCHANGES.has(x?.exchange) &&
      typeof x.symbol === 'string' && /^[A-Z][A-Z0-9\-]{0,9}$/.test(x.symbol))
    .map((x) => ({ ticker: x.symbol, name: x.longname || x.shortname || x.symbol, sector: x.sector || null,
      exchange: x.exchDisp || x.exchange, type: x.quoteType, inUniverse: false }));
  if (remoteCache.size >= 200) remoteCache.delete(remoteCache.keys().next().value);
  remoteCache.set(needle, { at: now, items });
  return items;
}

export async function searchTickers(rawQuery, { limit = 10, now = Date.now() } = {}) {
  const query = String(rawQuery ?? '').trim();
  const max = Math.min(searchConfig.maxLimit, Math.max(1, Number(limit) || 10));
  if (!query || !QUERY_RE.test(query)) return { query, results: [], remote: 'skipped' };
  const needle = query.toUpperCase();

  const merged = new Map();
  for (const item of localCandidates()) {
    const r = rank(item, needle);
    if (r != null) merged.set(item.ticker, { ...item, r });
  }

  let remote = 'off';
  if (searchConfig.remote) {
    try {
      for (const item of await remoteSearch(needle, now)) {
        const r = rank(item, needle) ?? 6; // Yahoo also matches on things we cannot see
        const prev = merged.get(item.ticker);
        // Keep local names/sectors for known tickers but take Yahoo's exchange label.
        merged.set(item.ticker, prev ? { ...prev, exchange: prev.exchange ?? item.exchange } : { ...item, r });
      }
      remote = 'ok';
    } catch (err) {
      remote = 'unavailable';
      log(`Ticker search "${needle}" used local matches only: ${err.message}`, 'WARN');
    }
  }

  const results = [...merged.values()]
    // Within a match tier: the app's own universe first, then shorter symbols, then A–Z.
    .sort((a, b) => a.r - b.r || b.inUniverse - a.inUniverse || a.ticker.length - b.ticker.length ||
      a.ticker.localeCompare(b.ticker))
    .slice(0, max)
    .map(({ r, ...item }) => item);
  return { query, results, remote };
}
