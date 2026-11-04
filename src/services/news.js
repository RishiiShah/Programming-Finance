// News context (Report #1, Section 5 — optional). Headlines come from Tavily, a search
// API built for LLM agents. This is *context only*: nothing here can move a quote, a fill
// price, a backtest or a score. Results are cached in news_item so the page still renders
// offline and the demo never depends on a live search.
//
// Enabled by setting TAVILY_API_KEY. Without it every call returns available:false and
// the UI simply omits the panel, so the rest of the app behaves exactly as before.
import { q } from '../db.js';
import { AppError, log, normalizeTicker } from '../util.js';
import { getStock } from './stock.js';

export const newsConfig = {
  apiKey: process.env.TAVILY_API_KEY || '',
  ttlMs: Number(process.env.NEWS_TTL_HOURS || 6) * 3_600_000,
  maxItems: Number(process.env.NEWS_MAX_ITEMS || 5),
  timeoutMs: Number(process.env.NEWS_TIMEOUT_MS || 12_000),
};

const TAVILY_URL = 'https://api.tavily.com/search';

function readCache(ticker) {
  return q.all('SELECT * FROM news_item WHERE ticker = ? ORDER BY position', ticker).map((r) => ({
    title: r.title,
    url: r.url,
    publishedAt: r.published_at,
    snippet: r.snippet,
    score: r.score,
    fetchedAt: r.fetched_at,
  }));
}

function saveCache(ticker, items, now) {
  q.run('DELETE FROM news_item WHERE ticker = ?', ticker);
  items.forEach((it, i) => {
    q.run(
      `INSERT INTO news_item (ticker, position, fetched_at, title, url, published_at, snippet, score)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ticker, i, now.toISOString(), it.title, it.url, it.publishedAt, it.snippet, it.score,
    );
  });
}

// One Tavily search for this ticker. Throws on network/HTTP/shape errors so the caller
// can fall back to the cache and say why.
async function fetchTavily(ticker) {
  const stock = getStock(ticker);
  const query = `${stock?.company_name || ticker} ${ticker} stock news`;
  const res = await fetch(TAVILY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${newsConfig.apiKey}` },
    body: JSON.stringify({
      query,
      topic: 'news',
      search_depth: 'basic',
      max_results: newsConfig.maxItems,
      days: 14,
      include_answer: false,
    }),
    signal: AbortSignal.timeout(newsConfig.timeoutMs),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const json = await res.json();
  const results = Array.isArray(json?.results) ? json.results : [];
  return results.slice(0, newsConfig.maxItems).map((r) => ({
    title: String(r.title || '').trim(),
    url: String(r.url || '').trim(),
    publishedAt: r.published_date ? String(r.published_date) : null,
    snippet: String(r.content || '').trim().slice(0, 400),
    score: Number.isFinite(r.score) ? r.score : null,
  })).filter((r) => r.title && r.url);
}

export async function getNews(rawTicker, { force = false, now = new Date() } = {}) {
  const ticker = normalizeTicker(rawTicker);
  const cached = readCache(ticker);
  const fresh = cached.length > 0 && now.getTime() - Date.parse(cached[0].fetchedAt) < newsConfig.ttlMs;

  if (!force && fresh) return { ticker, available: true, cached: true, items: cached, fetchedAt: cached[0].fetchedAt };

  if (!newsConfig.apiKey) {
    return { ticker, available: false, reason: 'NO_API_KEY', items: cached, fetchedAt: cached[0]?.fetchedAt ?? null };
  }

  try {
    const items = await fetchTavily(ticker);
    saveCache(ticker, items, now);
    if (items.length) log(`News context: ${items.length} headline(s) for ${ticker} (tavily)`);
    return { ticker, available: true, cached: false, items, fetchedAt: now.toISOString() };
  } catch (err) {
    log(`News fetch failed for ${ticker}: ${err.message}`, 'WARN');
    return {
      ticker,
      available: cached.length > 0,
      reason: err.message,
      items: cached,
      fetchedAt: cached[0]?.fetchedAt ?? null,
    };
  }
}

// Drops headlines older than `days`, so a long-running server does not keep stale context.
export function pruneNews(days = 30, now = new Date()) {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const { changes } = q.run('DELETE FROM news_item WHERE fetched_at < ?', cutoff);
  return changes;
}
