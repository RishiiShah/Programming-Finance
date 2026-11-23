// Report #3: external quotes stay separate from daily history and simulated prices.
import { q } from '../db.js';
import { normalizeTicker, log } from '../util.js';

export const liveConfig = {
  enabled: process.env.NODE_ENV !== 'test' && process.env.PRICE_SOURCE !== 'synthetic' && process.env.LIVE_QUOTES !== 'off',
  pollMs: 60_000,
  maxFetchAgeMs: 120_000,
  maxOpenAgeMs: 20 * 60_000,
};
const pending = new Map();
const attempts = new Map();

export function getLiveQuote(rawTicker, now = new Date()) {
  const ticker = normalizeTicker(rawTicker);
  const r = q.get('SELECT * FROM live_quote WHERE ticker = ? ORDER BY captured_at DESC LIMIT 1', ticker);
  if (!r) return { ticker, status: 'NO_DATA', price: null, asOf: null, source: 'yahoo-live' };
  const t = now.getTime();
  const open = t >= r.session_start * 1000 && t < r.session_end * 1000;
  const age = t - Date.parse(r.as_of);
  // A previous session must never remain tradable during a later weekday session.
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(p => [p.type, p.value]));
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  const weekdaySession = !['Sat', 'Sun'].includes(parts.weekday) && minutes >= 570 && minutes < 960;
  const active = open || weekdaySession;
  const stale = t - Date.parse(r.captured_at) > liveConfig.maxFetchAgeMs || age < -60_000 ||
    age > (active ? liveConfig.maxOpenAgeMs : 5 * 86_400_000);
  return {
    ticker, price: r.price, asOf: r.as_of, fetchedAt: r.captured_at,
    source: 'yahoo-live', status: stale ? 'STALE' : 'OK',
    marketState: open ? 'OPEN' : 'CLOSED', currency: r.currency,
    prevClose: r.prev_close, changePct: r.prev_close > 0 ? r.price / r.prev_close - 1 : null,
    dayHigh: r.day_high, dayLow: r.day_low, volume: r.volume,
    note: 'Free provider snapshot; may be delayed. Closed-market trades use the last regular-session price.',
  };
}

export async function refreshLiveQuote(rawTicker, { force = false, now = new Date() } = {}) {
  const ticker = normalizeTicker(rawTicker);
  if (!liveConfig.enabled) return null;
  if (pending.has(ticker)) return pending.get(ticker);
  const cached = getLiveQuote(ticker, now);
  if (!force && now.getTime() - (attempts.get(ticker) ?? 0) < liveConfig.pollMs) return cached;
  if (!force && cached.fetchedAt && now.getTime() - Date.parse(cached.fetchedAt) < liveConfig.pollMs) return cached;
  attempts.set(ticker, now.getTime());
  const task = (async () => {
    for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
      try {
        const url = `https://${host}/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1m&range=1d`;
        const response = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const json = await response.json();
        const m = json?.chart?.result?.[0]?.meta;
        const session = m?.currentTradingPeriod?.regular;
        if (m?.symbol !== ticker || m?.currency !== 'USD' || !Number.isFinite(m?.regularMarketPrice) ||
          m.regularMarketPrice <= 0 || !Number.isFinite(m?.regularMarketTime) || m.regularMarketTime <= 0 ||
          !Number.isFinite(session?.start) || !Number.isFinite(session?.end) || session.end <= session.start ||
          m.regularMarketTime * 1000 > now.getTime() + 60_000) throw new Error('Invalid quote metadata');
        q.run(`INSERT OR REPLACE INTO live_quote
          (ticker,captured_at,as_of,price,prev_close,day_high,day_low,volume,currency,session_start,session_end,source_url)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          ticker, now.toISOString(), new Date(m.regularMarketTime * 1000).toISOString(), m.regularMarketPrice,
          m.chartPreviousClose ?? m.previousClose ?? null, m.regularMarketDayHigh ?? null,
          m.regularMarketDayLow ?? null, m.regularMarketVolume ?? null, m.currency, session.start, session.end, url);
        return getLiveQuote(ticker, now);
      } catch (err) {
        log(`Live quote ${ticker} (${host}): ${err.message}`, 'WARN');
      }
    }
    return getLiveQuote(ticker, now);
  })();
  pending.set(ticker, task);
  try { return await task; } finally { pending.delete(ticker); }
}

export async function refreshPortfolioQuotes(portfolioId = null) {
  if (!liveConfig.enabled) return;
  const rows = portfolioId == null
    ? q.all(`SELECT DISTINCT ticker FROM holding WHERE shares > 0
        UNION SELECT ticker FROM orders WHERE status IN ('PENDING','BASKETED')`)
    : q.all('SELECT DISTINCT ticker FROM holding WHERE portfolio_id = ? AND shares > 0', portfolioId);
  // Two requests at a time; cache and retry interval also apply across browser clients.
  for (let i = 0; i < rows.length; i += 2) {
    await Promise.all(rows.slice(i, i + 2).map(r => refreshLiveQuote(r.ticker)));
  }
}

export function getLiveMarket(limit = 8) {
  const tickers = q.all('SELECT DISTINCT ticker FROM live_quote ORDER BY ticker');
  const quotes = tickers.map(r => getLiveQuote(r.ticker));
  quotes.sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0));
  return { enabled: true, source: 'yahoo-live', tickMs: liveConfig.pollMs,
    updatedAt: quotes.map(r => r.fetchedAt).sort().at(-1) ?? null,
    quotes: quotes.slice(0, Math.min(50, Math.max(1, Number(limit) || 8))) };
}
