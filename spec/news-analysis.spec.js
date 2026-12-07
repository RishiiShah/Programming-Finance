import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import { q, getDb, initDb } from '../src/db.js';
import {
  analyzeArticle,
  analyzeNewsSet,
  classifyTopics,
  computeRelevance,
  recencyWeight,
} from '../src/services/newsAnalysis.js';
import {
  getNews,
  getMarketNews,
  gatherNews,
  getPortfolioNews,
  getNewsFeed,
  newsConfig,
  newsStatus,
  parseRssItems,
} from '../src/services/news.js';
import { getStockBrief, briefConfig, resetBriefState } from '../src/services/brief.js';
import { llmConfig } from '../src/services/llm.js';
import { saveHistory, syntheticHistory } from '../src/services/stock.js';
import { placeOrder, fillOrder } from '../src/services/orders.js';
import { createApp } from '../src/server.js';

describe('News analysis engine', () => {
  it('scores bullish and bearish financial phrases and handles negation', () => {
    const bull = analyzeArticle({
      title: 'AAPL beats earnings expectations and raises full-year guidance',
      snippet: 'Strong demand drove record revenue and an analyst upgrade.',
      url: 'https://example.com/1',
    }, { ticker: 'AAPL', companyName: 'Apple Inc.' });
    expect(bull.sentiment.label).toBe('BULLISH');
    expect(bull.sentiment.score).toBeGreaterThan(0.4);
    expect(bull.sentiment.signals.some((s) => s.polarity === 'positive')).toBeTrue();
    expect(bull.topics).toContain('EARNINGS');
    expect(bull.topics).toContain('GUIDANCE');

    const bear = analyzeArticle({
      title: 'XYZ faces antitrust probe and cuts guidance after earnings miss',
      snippet: 'Regulators opened an investigation alongside a product recall.',
      url: 'https://example.com/2',
    }, { ticker: 'XYZ' });
    expect(bear.sentiment.label).toBe('BEARISH');
    expect(bear.sentiment.score).toBeLessThan(-0.4);
    expect(bear.topics).toContain('REGULATORY');

    const negated = analyzeArticle({
      title: 'Firm fails to raise guidance and not beat estimates',
      snippet: '',
      url: 'https://example.com/3',
    });
    expect(negated.sentiment.score).toBeLessThan(0);
    expect(negated.sentiment.label).toBe('BEARISH');
  });

  it('classifies distinct financial topics and falls back to GENERAL', () => {
    expect(classifyTopics('Company announces $5B share buyback and dividend hike')).toContain('CAPITAL_RETURN');
    expect(classifyTopics('CEO resigns as board names successor')).toContain('LEADERSHIP');
    expect(classifyTopics('Fed holds interest rate steady amid inflation report')).toContain('MACRO');
    expect(classifyTopics('Acme agrees to merger buyout deal')).toContain('M&A');
    expect(classifyTopics('Morning coffee thoughts from downtown')).toEqual(['GENERAL']);
  });

  it('weights relevance and recency cleanly', () => {
    const now = new Date('2026-11-15T12:00:00Z');
    const recent = recencyWeight('2026-11-15T06:00:00Z', now);
    const old = recencyWeight('2026-10-01T12:00:00Z', now);
    expect(recent).toBeGreaterThan(old);

    const directRel = computeRelevance(
      { title: 'Apple (AAPL) launches new chip', snippet: '', relatedTickers: ['AAPL'] },
      { ticker: 'AAPL', companyName: 'Apple Inc.' },
    );
    const indirectRel = computeRelevance(
      { title: 'Broad tech market overview', snippet: 'Includes many names.', relatedTickers: [] },
      { ticker: 'AAPL', companyName: 'Apple Inc.' },
    );
    expect(directRel).toBeGreaterThan(indirectRel);
  });

  it('computes aggregate MIXED sentiment, themes, catalysts and caveats', () => {
    const now = new Date('2026-11-15T12:00:00Z');
    const a = analyzeNewsSet([
      {
        title: 'AAA beats estimates with record profit',
        url: 'https://reuters.com/1',
        publisher: 'Reuters',
        provider: 'yahoo',
        publishedAt: '2026-11-15T10:00:00Z',
        snippet: 'Strong quarter.',
      },
      {
        title: 'AAA faces SEC probe and cuts guidance',
        url: 'https://bloomberg.com/2',
        publisher: 'Bloomberg',
        provider: 'yahoo',
        publishedAt: '2026-11-15T10:00:00Z',
        snippet: 'Regulator inquiry.',
      },
    ], { subject: 'AAA', companyName: 'AAA Corp', now });

    expect(a.totalItems).toBe(2);
    expect(a.sentiment.bullish).toBe(1);
    expect(a.sentiment.bearish).toBe(1);
    expect(a.sentiment.label).toBe('MIXED');
    expect(a.themes.length).toBeGreaterThan(0);
    expect(a.sources.length).toBe(2);
    expect(a.catalysts.topBullish.length).toBe(1);
    expect(a.catalysts.topBearish.length).toBe(1);
    expect(a.caveats.some((c) => /Small sample/.test(c))).toBeTrue();
  });
});

describe('News gathering, fallbacks, portfolio/market feeds and brief integration', () => {
  const realFetch = globalThis.fetch;
  let origFree;
  let origMax;

  beforeEach(() => {
    freshDb();
    saveHistory('AAA', syntheticHistory('AAA', { years: 2 }), 'synthetic');
    saveHistory('BBB', syntheticHistory('BBB', { years: 2 }), 'synthetic');
    newsConfig.apiKey = '';
    origFree = newsConfig.freeSources;
    origMax = newsConfig.maxItems;
    newsConfig.freeSources = true;
    newsConfig.maxItems = 8;
    llmConfig.apiKey = '';
    briefConfig.mode = 'template';
    resetBriefState();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    newsConfig.apiKey = '';
    newsConfig.freeSources = origFree;
    newsConfig.maxItems = origMax;
  });

  it('gathers news without an API key via Yahoo Finance and falls back to query2 mirror', async () => {
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(String(url));
      if (String(url).includes('query1.finance.yahoo.com')) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          news: [
            {
              title: 'AAA beats earnings expectations on strong growth',
              link: 'https://finance.yahoo.com/news/aaa-1.html',
              publisher: 'Yahoo Finance',
              providerPublishTime: Math.floor(Date.parse('2026-11-10T14:00:00Z') / 1000),
              relatedTickers: ['AAA'],
            },
            {
              title: 'AAA beats earnings expectations on strong growth',
              link: 'https://finance.yahoo.com/news/aaa-dup.html',
              publisher: 'Yahoo Finance',
              providerPublishTime: Math.floor(Date.parse('2026-11-10T14:00:00Z') / 1000),
            },
          ],
        }),
      };
    };

    const res = await getNews('AAA', { now: new Date('2026-11-10T15:00:00Z') });
    expect(urls.some((u) => u.includes('query1.finance.yahoo.com'))).toBeTrue();
    expect(urls.some((u) => u.includes('query2.finance.yahoo.com'))).toBeTrue();
    expect(res.available).toBeTrue();
    expect(res.providers).toEqual(['yahoo']);
    expect(res.items.length).toBe(1); // duplicate headline deduplicated
    expect(res.items[0].sentiment.label).toBe('BULLISH');
    expect(res.items[0].topics).toContain('EARNINGS');
    expect(res.analysis.sentiment.label).toBe('BULLISH');

    // Verify persistence of analysis columns in SQLite
    const row = q.get('SELECT * FROM news_item WHERE ticker = ? AND position = 0', 'AAA');
    expect(row.publisher).toBe('Yahoo Finance');
    expect(row.provider).toBe('yahoo');
    expect(row.sentiment_label).toBe('BULLISH');
    expect(JSON.parse(row.topics_json)).toContain('EARNINGS');
  });

  it('parses RSS feeds and falls back from Yahoo JSON to Yahoo RSS and Google News RSS', async () => {
    const sampleRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel>
        <item>
          <title><![CDATA[AAA wins major contract &amp; raises guidance]]></title>
          <link>https://news.example.com/rss-1</link>
          <pubDate>Tue, 10 Nov 2026 12:00:00 GMT</pubDate>
          <description><![CDATA[<p>Analysts note strong momentum.</p>]]></description>
          <source>MarketWatch</source>
        </item>
      </channel></rss>`;

    const parsed = parseRssItems(sampleRss, 'yahoo-rss');
    expect(parsed.length).toBe(1);
    expect(parsed[0].title).toBe('AAA wins major contract & raises guidance');
    expect(parsed[0].snippet).toBe('Analysts note strong momentum.');
    expect(parsed[0].publisher).toBe('MarketWatch');

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('finance.yahoo.com/v1/finance/search')) return { ok: false, status: 503 };
      if (u.includes('feeds.finance.yahoo.com')) return { ok: false, status: 404 };
      if (u.includes('news.google.com/rss')) return { ok: true, status: 200, text: async () => sampleRss };
      throw new Error('Unexpected URL ' + u);
    };

    const res = await getNews('AAA', { now: new Date('2026-11-10T15:00:00Z') });
    expect(res.available).toBeTrue();
    expect(res.providers).toEqual(['google-rss']);
    expect(res.items[0].sentiment.label).toBe('BULLISH');
    expect(res.items[0].topics).toContain('GUIDANCE');
  });

  it('gathers batch, portfolio, market news and supports filtered news feed', async () => {
    const pf = makePortfolio(10_000, 'Trader', 'MEDIUM', 1);
    withQuote('AAA', 50);
    withQuote('BBB', 100);
    const o1 = placeOrder({ portfolioId: pf.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 5, type: 'MARKET' });
    fillOrder(o1.order_id, 50);
    const o2 = placeOrder({ portfolioId: pf.portfolio_id, ticker: 'BBB', side: 'BUY', quantity: 5, type: 'MARKET' });
    fillOrder(o2.order_id, 100);

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('q=AAA')) {
        return {
          ok: true,
          json: async () => ({
            news: [{
              title: 'AAA surges after upgrade and strong profit',
              link: 'https://example.com/aaa',
              publisher: 'CNBC',
              providerPublishTime: Math.floor(Date.parse('2026-11-10T10:00:00Z') / 1000),
            }],
          }),
        };
      }
      if (u.includes('q=BBB')) {
        return {
          ok: true,
          json: async () => ({
            news: [{
              title: 'BBB plunges on product recall and weak outlook',
              link: 'https://example.com/bbb',
              publisher: 'Reuters',
              providerPublishTime: Math.floor(Date.parse('2026-11-10T11:00:00Z') / 1000),
            }],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          news: [{
            title: 'S&P 500 rallies on rate cut hopes',
            link: 'https://example.com/mkt',
            publisher: 'WSJ',
            providerPublishTime: Math.floor(Date.parse('2026-11-10T12:00:00Z') / 1000),
          }],
        }),
      };
    };

    const batch = await gatherNews(['AAA', 'BBB', 'aaa'], { now: new Date('2026-11-10T12:00:00Z') });
    expect(batch.requested).toBe(2);
    expect(batch.succeeded).toBe(2);
    expect(batch.totalItems).toBe(2);

    const pfNews = await getPortfolioNews(pf.portfolio_id, { now: new Date('2026-11-10T12:00:00Z') });
    expect(pfNews.cashOnly).toBeFalse();
    expect(pfNews.tickersCovered).toBe(2);
    expect(pfNews.byTicker.length).toBe(2);
    expect(pfNews.analysis.sentiment.bullish).toBe(1);
    expect(pfNews.analysis.sentiment.bearish).toBe(1);
    expect(pfNews.analysis.sentiment.label).toBe('MIXED');

    const mkt = await getMarketNews({ now: new Date('2026-11-10T12:00:00Z') });
    expect(mkt.available).toBeTrue();
    expect(mkt.items[0].topics).toContain('MACRO');

    const bullFeed = getNewsFeed({ sentiment: 'BULLISH' });
    expect(bullFeed.items.every((it) => it.sentiment.label === 'BULLISH')).toBeTrue();
    expect(bullFeed.items.length).toBe(2); // AAA + MARKET

    const emptyPf = makePortfolio(1000, 'CashOnly', 'LOW', 1);
    const emptyPfNews = await getPortfolioNews(emptyPf.portfolio_id);
    expect(emptyPfNews.cashOnly).toBeTrue();
    expect(emptyPfNews.items).toEqual([]);

    await expectAsync(getPortfolioNews(999999)).toBeRejected();
  });

  it('feeds news analysis facts into the grounded analyst brief without adding digits to template text', async () => {
    withQuote('AAA', 50);
    withQuote('SPY', 400);
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        news: [{
          title: 'AAA beats earnings expectations with strong margin growth',
          link: 'https://example.com/aaa-brief',
          publisher: 'Reuters',
          providerPublishTime: Math.floor(Date.now() / 1000),
        }],
      }),
    });

    const b = await getStockBrief('AAA', { force: true });
    expect(b.newsUsed).toBeTrue();
    expect(b.facts.some((f) => f.id === 'news.sentimentLabel')).toBeTrue();
    expect(b.facts.some((f) => f.id === 'news.sentimentScore')).toBeTrue();
    expect(b.facts.some((f) => f.id === 'news.topTheme')).toBeTrue();
    for (const txt of [b.brief.headline, b.brief.summary, ...b.brief.insights.map((x) => x.text), ...b.brief.risks.map((x) => x.text)]) {
      expect(txt).not.toMatch(/[0-9%$]/);
    }
  });

  it('migrates legacy news_item tables lacking analysis columns and hides API key in newsStatus', () => {
    const db = getDb();
    db.exec('DROP TABLE news_item;');
    db.exec(`CREATE TABLE news_item (
      ticker TEXT NOT NULL,
      position INTEGER NOT NULL,
      fetched_at TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      published_at TEXT,
      snippet TEXT,
      score REAL,
      PRIMARY KEY (ticker, position)
    );`);
    db.prepare(`INSERT INTO news_item VALUES ('AAA', 0, '2026-11-10T10:00:00Z', 'AAA raises guidance', 'https://example.com/old', '2026-11-10T09:00:00Z', 'Strong outlook.', 0.8)`).run();

    newsConfig.apiKey = 'super-secret-tavily-key';
    const st = newsStatus();
    expect(st.enabled).toBeTrue();
    expect(st.tavilyConfigured).toBeTrue();
    expect(JSON.stringify(st)).not.toContain('super-secret-tavily-key');

    // Legacy row without sentiment columns gets analyzed cleanly on read via getNewsFeed
    const feed = getNewsFeed({ ticker: 'AAA' });
    expect(feed.items.length).toBe(1);
    expect(feed.items[0].sentiment.label).toBe('BULLISH');
    expect(feed.items[0].topics).toContain('GUIDANCE');

    // Also verify initDb() migrates an existing file DB with legacy news_item schema
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-news-mig-'));
    const tmpDb = path.join(tmpDir, 'legacy.db');
    try {
      const legacy = new DatabaseSync(tmpDb);
      legacy.exec(`CREATE TABLE news_item (
        ticker TEXT NOT NULL, position INTEGER NOT NULL, fetched_at TEXT NOT NULL,
        title TEXT NOT NULL, url TEXT NOT NULL, published_at TEXT, snippet TEXT, score REAL,
        PRIMARY KEY (ticker, position)
      );`);
      legacy.prepare(`INSERT INTO news_item VALUES ('MSFT', 0, '2026-11-10T10:00:00Z', 'MSFT wins cloud contract', 'https://example.com/msft', '2026-11-10T09:00:00Z', 'Strong growth.', 0.9)`).run();
      legacy.close();

      initDb(tmpDb);
      const cols = new Set(q.all('PRAGMA table_info(news_item)').map((c) => c.name));
      expect(cols.has('sentiment_label')).toBeTrue();
      expect(cols.has('topics_json')).toBeTrue();
      const migrated = getNewsFeed({ ticker: 'MSFT' });
      expect(migrated.items.length).toBe(1);
      expect(migrated.items[0].sentiment.label).toBe('BULLISH');
    } finally {
      freshDb();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('serves all news HTTP endpoints via Express without modifying orders or holdings', async () => {
    const pf = makePortfolio(5000, 'HttpUser', 'MEDIUM', 1);
    withQuote('AAA', 50);
    const o = placeOrder({ portfolioId: pf.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 2, type: 'MARKET' });
    fillOrder(o.order_id, 50);

    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        news: [{
          title: 'AAA beats estimates',
          link: 'https://example.com/http-aaa',
          publisher: 'Reuters',
          providerPublishTime: Math.floor(Date.now() / 1000),
        }],
      }),
    });

    const app = createApp();
    const invoke = (method, url, body = null) => new Promise((resolve, reject) => {
      const req = {
        method,
        url,
        originalUrl: url,
        headers: { 'content-type': 'application/json' },
        body,
        query: {},
        params: {},
        on: () => {},
        once: () => {},
        emit: () => {},
      };
      let statusCode = 200;
      let payload = null;
      const res = {
        statusCode: 200,
        locals: {},
        setHeader() { return this; },
        getHeader() { return undefined; },
        status(code) { statusCode = code; this.statusCode = code; return this; },
        json(data) { payload = data; resolve({ status: statusCode, body: data }); return this; },
        send(data) { payload = data; resolve({ status: statusCode, body: data }); return this; },
        end() { resolve({ status: statusCode, body: payload }); return this; },
      };
      app.handle(req, res, (err) => (err ? reject(err) : resolve({ status: 404, body: null })));
    });

    const st = await invoke('GET', '/api/news/status');
    expect(st.status).toBe(200);
    expect(st.body.enabled).toBeTrue();

    const stockRes = await invoke('GET', '/api/stocks/AAA/news');
    expect(stockRes.status).toBe(200);
    expect(stockRes.body.items.length).toBe(1);
    expect(stockRes.body.analysis.sentiment.label).toBe('BULLISH');

    const pfRes = await invoke('GET', `/api/portfolios/${pf.portfolio_id}/news`);
    expect(pfRes.status).toBe(200);
    expect(pfRes.body.tickersCovered).toBe(1);

    const mktRes = await invoke('GET', '/api/news/market');
    expect(mktRes.status).toBe(200);
    expect(mktRes.body.scope).toBe('MARKET');

    const badGather = await invoke('POST', '/api/news/gather', { tickers: [] });
    expect(badGather.status).toBe(400);

    const okGather = await invoke('POST', '/api/news/gather', { tickers: ['AAA', 'BBB'] });
    expect(okGather.status).toBe(200);
    expect(okGather.body.requested).toBe(2);

    const feedRes = await invoke('GET', '/api/news/feed?sentiment=BULLISH');
    expect(feedRes.status).toBe(200);
    expect(feedRes.body.items.length).toBeGreaterThan(0);

    expect(q.get('SELECT COUNT(*) AS n FROM orders').n).toBe(1);
    expect(q.get('SELECT shares FROM holding WHERE portfolio_id = ? AND ticker = ?', pf.portfolio_id, 'AAA').shares).toBe(2);
  });
});
