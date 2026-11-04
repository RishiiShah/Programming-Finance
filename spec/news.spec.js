import { freshDb } from './helpers/fixtures.js';
import { getNews, newsConfig, pruneNews } from '../src/services/news.js';
import { saveHistory, syntheticHistory } from '../src/services/stock.js';
import { q } from '../src/db.js';

// The service must be provably safe when the search API is off, slow, or wrong, because
// news is optional and must never take the rest of the app down with it.
describe('News context (optional, display-only)', () => {
  const realFetch = globalThis.fetch;
  let calls;

  const tavilyResponse = (results) => ({
    ok: true,
    status: 200,
    json: async () => ({ results }),
  });

  beforeEach(() => {
    freshDb();
    saveHistory('AAA', syntheticHistory('AAA', { years: 2 }), 'synthetic');
    newsConfig.apiKey = '';
    calls = 0;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    newsConfig.apiKey = '';
  });

  const stubFetch = (impl) => {
    globalThis.fetch = async (...args) => {
      calls++;
      return impl(...args);
    };
  };

  it('reports NO_API_KEY and makes no network call when unconfigured', async () => {
    stubFetch(() => { throw new Error('should not be called'); });
    const n = await getNews('AAA');
    expect(n.available).toBeFalse();
    expect(n.reason).toBe('NO_API_KEY');
    expect(n.items).toEqual([]);
    expect(calls).toBe(0);
  });

  it('parses Tavily results, keeps the order and caches them', async () => {
    newsConfig.apiKey = 'test-key';
    stubFetch(() => tavilyResponse([
      { title: 'AAA beats estimates', url: 'https://example.com/a', content: 'Revenue rose.', published_date: '2026-10-30T12:00:00Z', score: 0.9 },
      { title: 'Analyst raises target', url: 'https://example.com/b', content: 'Target to $200.', published_date: '2026-10-29T12:00:00Z', score: 0.7 },
    ]));

    const n = await getNews('AAA');
    expect(n.available).toBeTrue();
    expect(n.cached).toBeFalse();
    expect(n.items.length).toBe(2);
    expect(n.items[0].title).toBe('AAA beats estimates');
    expect(n.items[0].publishedAt).toBe('2026-10-30T12:00:00Z');
    expect(n.items[1].url).toBe('https://example.com/b');
    expect(q.get('SELECT COUNT(*) AS n FROM news_item WHERE ticker = ?', 'AAA').n).toBe(2);

    // Second call inside the TTL is served from SQLite, not the network.
    const again = await getNews('AAA');
    expect(again.cached).toBeTrue();
    expect(calls).toBe(1);
  });

  it('refetches once the cache is older than the TTL', async () => {
    newsConfig.apiKey = 'test-key';
    newsConfig.ttlMs = 60_000;
    stubFetch(() => tavilyResponse([{ title: 'Fresh', url: 'https://example.com/x', content: 'x' }]));
    const first = await getNews('AAA');
    expect(first.cached).toBeFalse();
    const later = await getNews('AAA', { now: new Date(Date.now() + 61_000) });
    expect(later.cached).toBeFalse();
    expect(calls).toBe(2);
  });

  it('drops malformed results instead of rendering empty rows', async () => {
    newsConfig.apiKey = 'test-key';
    stubFetch(() => tavilyResponse([
      { title: 'Good', url: 'https://example.com/g', content: 'ok' },
      { title: '', url: 'https://example.com/bad' },
      { title: 'No url', url: '' },
    ]));
    const n = await getNews('AAA');
    expect(n.items.map((i) => i.title)).toEqual(['Good']);
  });

  it('falls back to the cache and says why when the API fails', async () => {
    newsConfig.apiKey = 'test-key';
    stubFetch(() => tavilyResponse([{ title: 'Cached', url: 'https://example.com/c', content: 'c' }]));
    await getNews('AAA');

    stubFetch(() => ({ ok: false, status: 429, json: async () => ({}) }));
    const n = await getNews('AAA', { force: true });
    expect(n.available).toBeTrue();
    expect(n.reason).toMatch(/429/);
    expect(n.items[0].title).toBe('Cached');
  });

  it('reports unavailable when the API fails and nothing is cached', async () => {
    newsConfig.apiKey = 'test-key';
    stubFetch(() => { throw new Error('getaddrinfo ENOTFOUND'); });
    const n = await getNews('AAA');
    expect(n.available).toBeFalse();
    expect(n.reason).toMatch(/ENOTFOUND/);
    expect(n.items).toEqual([]);
  });

  it('prunes old rows so the table does not grow forever', async () => {
    newsConfig.apiKey = 'test-key';
    stubFetch(() => tavilyResponse([{ title: 'Old', url: 'https://example.com/o', content: 'o' }]));
    // Far-future dates so the engine's hourly housekeeping (cutoff = real now - 30d) cannot
    // race this assertion when specs run in a random order.
    await getNews('AAA', { now: new Date('2099-01-01T00:00:00Z') });
    expect(pruneNews(30, new Date('2099-03-01T00:00:00Z'))).toBe(1);
    expect(q.get('SELECT COUNT(*) AS n FROM news_item').n).toBe(0);
  });

  it('never writes to orders, holdings or prices', async () => {
    newsConfig.apiKey = 'test-key';
    stubFetch(() => tavilyResponse([{ title: 'T', url: 'https://example.com/t', content: 'c' }]));
    await getNews('AAA');
    expect(q.get('SELECT COUNT(*) AS n FROM orders').n).toBe(0);
    expect(q.get('SELECT COUNT(*) AS n FROM holding').n).toBe(0);
  });
});
