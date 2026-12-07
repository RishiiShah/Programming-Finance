// News gathering & analysis context (Report #1 §5 + News Analysis & Gathering).
// Gathers headlines from Tavily (when TAVILY_API_KEY is set) and/or key-free public
// financial feeds (Yahoo Finance search/RSS, Google News RSS), scores sentiment & topics
// deterministically, and caches analyzed items in SQLite `news_item`.
// Display-only context: nothing here ever modifies quotes, fills, backtests, or orders.
import { q } from '../db.js';
import { AppError, log, normalizeTicker } from '../util.js';
import { getStock } from './stock.js';
import { analyzeArticle, analyzeNewsSet, analyzePortfolioNews, hostOf } from './newsAnalysis.js';

export const newsConfig = {
  apiKey: process.env.TAVILY_API_KEY || '',
  freeSources: process.env.NODE_ENV !== 'test' && process.env.NEWS_FREE_SOURCES !== 'off',
  ttlMs: Number(process.env.NEWS_TTL_HOURS || 6) * 3_600_000,
  maxItems: Number(process.env.NEWS_MAX_ITEMS || 8),
  timeoutMs: Number(process.env.NEWS_TIMEOUT_MS || 12_000),
};

const TAVILY_URL = 'https://api.tavily.com/search';
const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];

function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function hydrateRow(r, companyName = null) {
  const base = {
    ticker: r.ticker,
    title: r.title,
    url: r.url,
    publishedAt: r.published_at,
    snippet: r.snippet || '',
    score: r.score,
    publisher: r.publisher || hostOf(r.url) || 'Unknown',
    provider: r.provider || 'tavily',
    relatedTickers: safeJsonParse(r.related_tickers_json, []),
    fetchedAt: r.fetched_at,
  };
  if (r.sentiment_score != null && r.sentiment_label) {
    return {
      ...base,
      sentiment: {
        score: r.sentiment_score,
        label: r.sentiment_label,
        confidence: r.sentiment_confidence ?? 0.3,
        signals: safeJsonParse(r.signals_json, []),
      },
      topics: safeJsonParse(r.topics_json, ['GENERAL']),
      relevance: r.relevance ?? 0.5,
    };
  }
  return analyzeArticle(base, { ticker: r.ticker, companyName });
}

function readCache(ticker, companyName = null) {
  return q.all('SELECT * FROM news_item WHERE ticker = ? ORDER BY position', ticker)
    .map((r) => hydrateRow(r, companyName));
}

function saveCache(ticker, items, now) {
  q.run('DELETE FROM news_item WHERE ticker = ?', ticker);
  const fetchedAt = now.toISOString();
  items.forEach((it, i) => {
    q.run(
      `INSERT INTO news_item (
        ticker, position, fetched_at, title, url, published_at, snippet, score,
        publisher, provider, related_tickers_json, sentiment_score, sentiment_label,
        sentiment_confidence, topics_json, signals_json, relevance
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ticker,
      i,
      fetchedAt,
      it.title,
      it.url,
      it.publishedAt ?? null,
      it.snippet ?? '',
      it.score ?? null,
      it.publisher ?? null,
      it.provider ?? null,
      JSON.stringify(it.relatedTickers || []),
      it.sentiment?.score ?? null,
      it.sentiment?.label ?? null,
      it.sentiment?.confidence ?? null,
      JSON.stringify(it.topics || []),
      JSON.stringify(it.sentiment?.signals || []),
      it.relevance ?? null,
    );
  });
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? decodeXmlEntities(m[1]) : '';
}

export function parseRssItems(xml, provider = 'rss') {
  const items = [];
  const matches = String(xml || '').matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);
  for (const m of matches) {
    const block = m[1];
    const title = extractTag(block, 'title');
    const url = extractTag(block, 'link');
    const pubRaw = extractTag(block, 'pubDate');
    const snippet = extractTag(block, 'description').slice(0, 400);
    const source = extractTag(block, 'source');
    const pubMs = pubRaw ? Date.parse(pubRaw) : NaN;
    const publishedAt = Number.isFinite(pubMs) ? new Date(pubMs).toISOString() : null;
    if (!title || !url) continue;
    items.push({
      title,
      url,
      publishedAt,
      snippet,
      score: null,
      publisher: source || hostOf(url) || provider,
      provider,
      relatedTickers: [],
    });
  }
  return items;
}

function dedupeNews(items) {
  const seenUrls = new Set();
  const seenTitles = new Set();
  const out = [];
  for (const it of items) {
    if (!it?.title || !it?.url) continue;
    const normUrl = it.url.split('#')[0].trim();
    const normTitle = it.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (seenUrls.has(normUrl) || (normTitle && seenTitles.has(normTitle))) continue;
    seenUrls.add(normUrl);
    if (normTitle) seenTitles.add(normTitle);
    out.push(it);
  }
  return out;
}

async function fetchTavily(query) {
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
    publisher: hostOf(r.url) || 'Tavily',
    provider: 'tavily',
    relatedTickers: [],
  })).filter((r) => r.title && r.url);
}

async function fetchYahooNews(query) {
  const errors = [];
  for (const host of YAHOO_HOSTS) {
    try {
      const url = `https://${host}/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=0&newsCount=${newsConfig.maxItems}&listsCount=0`;
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(newsConfig.timeoutMs),
      });
      if (!res.ok) throw new Error(`Yahoo HTTP ${res.status}`);
      const json = await res.json();
      const rows = Array.isArray(json?.news) ? json.news : [];
      return rows.slice(0, newsConfig.maxItems).map((r) => ({
        title: String(r.title || '').trim(),
        url: String(r.link || '').trim(),
        publishedAt: Number.isFinite(r.providerPublishTime)
          ? new Date(r.providerPublishTime * 1000).toISOString()
          : null,
        snippet: String(r.summary || '').trim().slice(0, 400),
        score: null,
        publisher: String(r.publisher || '').trim() || hostOf(r.link) || 'Yahoo Finance',
        provider: 'yahoo',
        relatedTickers: Array.isArray(r.relatedTickers) ? r.relatedTickers.map((t) => String(t).toUpperCase()) : [],
      })).filter((r) => r.title && r.url);
    } catch (err) {
      errors.push(`${host}: ${err.message}`);
    }
  }
  throw new Error(errors.join(' | '));
}

async function fetchYahooRss(ticker) {
  const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(ticker)}&region=US&lang=en-US`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(newsConfig.timeoutMs),
  });
  if (!res.ok) throw new Error(`Yahoo RSS HTTP ${res.status}`);
  const xml = await res.text();
  return parseRssItems(xml, 'yahoo-rss').slice(0, newsConfig.maxItems);
}

async function fetchGoogleNewsRss(query) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(newsConfig.timeoutMs),
  });
  if (!res.ok) throw new Error(`Google News RSS HTTP ${res.status}`);
  const xml = await res.text();
  return parseRssItems(xml, 'google-rss').slice(0, newsConfig.maxItems);
}

async function gatherFromProviders({ ticker, companyName, searchQuery, isMarket = false }) {
  const errors = [];
  const providersUsed = [];
  let raw = [];

  if (newsConfig.apiKey) {
    try {
      const qStr = searchQuery || (isMarket ? 'US stock market S&P 500 Nasdaq' : `${companyName || ticker} ${ticker} stock news`);
      const items = await fetchTavily(qStr);
      if (items.length) {
        raw.push(...items);
        providersUsed.push('tavily');
      }
    } catch (err) {
      errors.push(err.message);
      if (!newsConfig.freeSources) throw err;
    }
  }

  if (newsConfig.freeSources && raw.length === 0) {
    const yahooQuery = searchQuery || (isMarket ? 'SPY S&P 500 stock market' : ticker);
    try {
      const items = await fetchYahooNews(yahooQuery);
      if (items.length) {
        raw.push(...items);
        providersUsed.push('yahoo');
      }
    } catch (err) {
      errors.push(err.message);
    }

    if (raw.length === 0 && !isMarket) {
      try {
        const items = await fetchYahooRss(ticker);
        if (items.length) {
          raw.push(...items);
          providersUsed.push('yahoo-rss');
        }
      } catch (err) {
        errors.push(err.message);
      }
    }

    if (raw.length === 0) {
      try {
        const gQuery = searchQuery || (isMarket ? 'US stock market economy' : `${companyName || ticker} ${ticker} stock`);
        const items = await fetchGoogleNewsRss(gQuery);
        if (items.length) {
          raw.push(...items);
          providersUsed.push('google-rss');
        }
      } catch (err) {
        errors.push(err.message);
      }
    }
  }

  const deduped = dedupeNews(raw).slice(0, newsConfig.maxItems);
  if (deduped.length === 0 && errors.length > 0 && providersUsed.length === 0) {
    throw new Error(errors.join('; '));
  }
  return { items: deduped, providersUsed };
}

export function activeProviders() {
  const list = [];
  if (newsConfig.apiKey) list.push('tavily');
  if (newsConfig.freeSources) list.push('yahoo', 'yahoo-rss', 'google-rss');
  return list;
}

export function newsStatus() {
  const stats = q.get('SELECT COUNT(DISTINCT ticker) AS tickers, COUNT(*) AS items FROM news_item');
  return {
    enabled: Boolean(newsConfig.apiKey || newsConfig.freeSources),
    tavilyConfigured: Boolean(newsConfig.apiKey),
    freeSources: Boolean(newsConfig.freeSources),
    providers: activeProviders(),
    ttlHours: newsConfig.ttlMs / 3_600_000,
    cachedTickers: stats?.tickers ?? 0,
    cachedItems: stats?.items ?? 0,
  };
}

export async function getNews(rawTicker, { force = false, now = new Date(), query = null } = {}) {
  const ticker = normalizeTicker(rawTicker);
  const stock = getStock(ticker);
  const companyName = stock?.company_name || null;
  const cached = readCache(ticker, companyName);
  const fresh = cached.length > 0 && now.getTime() - Date.parse(cached[0].fetchedAt) < newsConfig.ttlMs;

  if (!force && fresh && !query) {
    return {
      ticker,
      companyName,
      available: true,
      cached: true,
      items: cached,
      fetchedAt: cached[0].fetchedAt,
      providers: [...new Set(cached.map((i) => i.provider).filter(Boolean))],
      analysis: analyzeNewsSet(cached, { subject: ticker, subjectType: 'STOCK', companyName, now }),
    };
  }

  if (!newsConfig.apiKey && !newsConfig.freeSources) {
    return {
      ticker,
      companyName,
      available: false,
      reason: 'NO_API_KEY',
      items: cached,
      fetchedAt: cached[0]?.fetchedAt ?? null,
      providers: [],
      analysis: analyzeNewsSet(cached, { subject: ticker, subjectType: 'STOCK', companyName, now }),
    };
  }

  try {
    const { items: rawItems, providersUsed } = await gatherFromProviders({
      ticker,
      companyName,
      searchQuery: query ? String(query).trim() : null,
      isMarket: false,
    });
    const fetchedAt = now.toISOString();
    const analyzedItems = rawItems.map((it) => analyzeArticle({ ...it, ticker, fetchedAt }, { ticker, companyName }));
    saveCache(ticker, analyzedItems, now);
    if (analyzedItems.length) {
      log(`News context: ${analyzedItems.length} headline(s) for ${ticker} (${providersUsed.join('+') || 'feed'})`);
    }
    return {
      ticker,
      companyName,
      available: true,
      cached: false,
      items: analyzedItems,
      fetchedAt,
      providers: providersUsed,
      analysis: analyzeNewsSet(analyzedItems, { subject: ticker, subjectType: 'STOCK', companyName, now }),
    };
  } catch (err) {
    log(`News fetch failed for ${ticker}: ${err.message}`, 'WARN');
    return {
      ticker,
      companyName,
      available: cached.length > 0,
      reason: err.message,
      items: cached,
      fetchedAt: cached[0]?.fetchedAt ?? null,
      providers: [...new Set(cached.map((i) => i.provider).filter(Boolean))],
      analysis: analyzeNewsSet(cached, { subject: ticker, subjectType: 'STOCK', companyName, now }),
    };
  }
}

export async function getMarketNews({ force = false, now = new Date(), query = null } = {}) {
  const cacheKey = 'MARKET';
  const customQuery = query ? String(query).trim() : null;
  const cached = readCache(cacheKey, 'US Stock Market');
  const fresh = cached.length > 0 && now.getTime() - Date.parse(cached[0].fetchedAt) < newsConfig.ttlMs;

  if (!force && fresh && !customQuery) {
    return {
      scope: 'MARKET',
      available: true,
      cached: true,
      items: cached,
      fetchedAt: cached[0].fetchedAt,
      providers: [...new Set(cached.map((i) => i.provider).filter(Boolean))],
      analysis: analyzeNewsSet(cached, { subject: 'US Market', subjectType: 'MARKET', now }),
    };
  }

  if (!newsConfig.apiKey && !newsConfig.freeSources) {
    return {
      scope: 'MARKET',
      available: false,
      reason: 'NO_API_KEY',
      items: cached,
      fetchedAt: cached[0]?.fetchedAt ?? null,
      providers: [],
      analysis: analyzeNewsSet(cached, { subject: 'US Market', subjectType: 'MARKET', now }),
    };
  }

  try {
    const { items: rawItems, providersUsed } = await gatherFromProviders({
      ticker: cacheKey,
      companyName: 'US Stock Market',
      searchQuery: customQuery,
      isMarket: true,
    });
    const fetchedAt = now.toISOString();
    const analyzedItems = rawItems.map((it) => analyzeArticle({ ...it, ticker: cacheKey, fetchedAt }, {}));
    saveCache(cacheKey, analyzedItems, now);
    if (analyzedItems.length) {
      log(`Market news: ${analyzedItems.length} headline(s) gathered (${providersUsed.join('+') || 'feed'})`);
    }
    return {
      scope: 'MARKET',
      available: true,
      cached: false,
      items: analyzedItems,
      fetchedAt,
      providers: providersUsed,
      analysis: analyzeNewsSet(analyzedItems, { subject: 'US Market', subjectType: 'MARKET', now }),
    };
  } catch (err) {
    log(`Market news fetch failed: ${err.message}`, 'WARN');
    return {
      scope: 'MARKET',
      available: cached.length > 0,
      reason: err.message,
      items: cached,
      fetchedAt: cached[0]?.fetchedAt ?? null,
      providers: [...new Set(cached.map((i) => i.provider).filter(Boolean))],
      analysis: analyzeNewsSet(cached, { subject: 'US Market', subjectType: 'MARKET', now }),
    };
  }
}

export async function gatherNews(rawTickers, { force = false, now = new Date(), concurrency = 3 } = {}) {
  const unique = [];
  const seen = new Set();
  for (const t of rawTickers || []) {
    const norm = normalizeTicker(t);
    if (!seen.has(norm)) {
      seen.add(norm);
      unique.push(norm);
    }
  }
  const results = [];
  for (let i = 0; i < unique.length; i += concurrency) {
    const batch = unique.slice(i, i + concurrency);
    const settled = await Promise.all(batch.map((t) => getNews(t, { force, now })));
    results.push(...settled);
  }
  const allItems = results.flatMap((r) => (r.items || []).map((it) => ({ ...it, ticker: r.ticker })));
  return {
    requested: unique.length,
    succeeded: results.filter((r) => r.available).length,
    failed: results.filter((r) => !r.available).length,
    totalItems: allItems.length,
    results,
    analysis: analyzeNewsSet(allItems, { subject: `${unique.length} ticker(s)`, subjectType: 'BATCH', now }),
  };
}

export async function getPortfolioNews(rawPortfolioId, { force = false, now = new Date() } = {}) {
  const portfolioId = Number(rawPortfolioId);
  if (!Number.isFinite(portfolioId)) throw new AppError('Invalid portfolio id');
  const pf = q.get('SELECT portfolio_id, name FROM portfolio WHERE portfolio_id = ?', portfolioId);
  if (!pf) throw new AppError(`Portfolio #${portfolioId} not found`, 404, 'NOT_FOUND');

  const holdings = q.all(
    'SELECT ticker FROM holding WHERE portfolio_id = ? AND shares > 0 ORDER BY ticker LIMIT 15',
    portfolioId,
  ).map((h) => h.ticker);

  if (!holdings.length) {
    return {
      portfolioId,
      portfolioName: pf.name,
      cashOnly: true,
      tickersCovered: 0,
      byTicker: [],
      items: [],
      analysis: analyzeNewsSet([], { subject: pf.name, subjectType: 'PORTFOLIO', now }),
    };
  }

  const gathered = await gatherNews(holdings, { force, now });
  const analyzed = analyzePortfolioNews(gathered.results, { portfolioId, portfolioName: pf.name, now });
  return { cashOnly: false, ...analyzed };
}

export function getNewsFeed({ limit = 30, sentiment = null, topic = null, ticker = null } = {}) {
  const max = Math.min(200, Math.max(1, Number(limit) || 30));
  const targetTicker = ticker ? normalizeTicker(ticker) : null;
  const rows = targetTicker
    ? q.all('SELECT * FROM news_item WHERE ticker = ? ORDER BY COALESCE(published_at, fetched_at) DESC, position LIMIT 200', targetTicker)
    : q.all('SELECT * FROM news_item ORDER BY COALESCE(published_at, fetched_at) DESC, position LIMIT 300');

  let items = rows.map((r) => {
    const stock = r.ticker !== 'MARKET' ? getStock(r.ticker) : null;
    return hydrateRow(r, stock?.company_name || null);
  });

  if (sentiment) {
    const want = String(sentiment).toUpperCase();
    items = items.filter((it) => it.sentiment?.label === want);
  }
  if (topic) {
    const wantTopic = String(topic).toUpperCase();
    items = items.filter((it) => (it.topics || []).includes(wantTopic));
  }

  const sliced = items.slice(0, max);
  return {
    totalMatched: items.length,
    items: sliced,
    analysis: analyzeNewsSet(items, { subject: targetTicker || 'Cached feed', subjectType: targetTicker ? 'STOCK' : 'FEED' }),
  };
}

// Drops headlines older than `days`, so a long-running server does not keep stale context.
export function pruneNews(days = 30, now = new Date()) {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const { changes } = q.run('DELETE FROM news_item WHERE fetched_at < ?', cutoff);
  return changes;
}
