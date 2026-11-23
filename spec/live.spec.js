import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import { q } from '../src/db.js';
import { liveConfig, refreshLiveQuote, getLiveQuote } from '../src/services/live.js';
import { getQuote } from '../src/services/stock.js';
import { placeOrder } from '../src/services/orders.js';
import { runCycle } from '../src/services/engine.js';
import { getSummary } from '../src/services/portfolio.js';
import { csvLine } from '../scripts/export-data.js';

const now = new Date('2026-11-20T18:00:00Z');
function payload(price = 100, asOf = now) {
  return { chart: { result: [{ meta: {
    symbol: 'AAPL', currency: 'USD', regularMarketPrice: price,
    regularMarketTime: asOf.getTime() / 1000, chartPreviousClose: 98,
    currentTradingPeriod: { regular: { start: Date.parse('2026-11-20T14:30:00Z') / 1000, end: Date.parse('2026-11-20T21:00:00Z') / 1000 } },
  } }] } };
}

describe('Report 3 external quotes and performance', () => {
  beforeEach(() => { freshDb(); liveConfig.enabled = true; });
  afterEach(() => { liveConfig.enabled = false; });

  it('stores provider time and retrieval time separately without changing history', async () => {
    withQuote('AAPL', 50);
    const before = q.get('SELECT SUM(close) total, COUNT(*) n FROM price_bar');
    spyOn(globalThis, 'fetch').and.resolveTo({ ok: true, json: async () => payload() });
    const quote = await refreshLiveQuote('aapl', { force: true, now });
    expect(quote.source).toBe('yahoo-live');
    expect(quote.price).toBe(100);
    expect(quote.asOf).toBe(now.toISOString());
    expect(quote.fetchedAt).toBe(now.toISOString());
    expect(quote.marketState).toBe('OPEN');
    expect(q.get('SELECT SUM(close) total, COUNT(*) n FROM price_bar')).toEqual(before);
  });

  it('uses the cache and coalesces simultaneous requests', async () => {
    const fetch = spyOn(globalThis, 'fetch').and.resolveTo({ ok: true, json: async () => payload() });
    await Promise.all([refreshLiveQuote('AAPL', { force: true, now }), refreshLiveQuote('AAPL', { force: true, now })]);
    await refreshLiveQuote('AAPL', { now });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('tries the mirror when the primary is rate limited', async () => {
    const fetch = spyOn(globalThis, 'fetch').and.returnValues(
      Promise.resolve({ ok: false, status: 429 }),
      Promise.resolve({ ok: true, json: async () => payload() }),
    );
    expect((await refreshLiveQuote('AAPL', { force: true, now })).status).toBe('OK');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('fails closed on outage; synthetic daily bars never become external quotes', async () => {
    withQuote('AAPL', 50);
    spyOn(globalThis, 'fetch').and.rejectWith(new Error('offline'));
    expect((await refreshLiveQuote('AAPL', { force: true, now })).status).toBe('NO_DATA');
    expect(getQuote('AAPL', now).price).toBeNull();
    expect(q.get('SELECT COUNT(*) n FROM live_quote').n).toBe(0);
  });

  it('rejects invalid, foreign-currency, mismatched, and future metadata', async () => {
    const fetch = spyOn(globalThis, 'fetch');
    for (const change of [{ regularMarketPrice: -2 }, { symbol: 'MSFT' }, { currency: 'EUR' }, { regularMarketTime: now.getTime()/1000+3600 }]) {
      const p = payload(); Object.assign(p.chart.result[0].meta, change);
      fetch.and.resolveTo({ ok: true, json: async () => p });
      expect((await refreshLiveQuote('AAPL', { force: true, now })).status).toBe('NO_DATA');
    }
  });

  it('rejects old provider data during trading hours and expired retrievals', async () => {
    spyOn(globalThis, 'fetch').and.resolveTo({ ok: true, json: async () => payload(100, new Date(now.getTime()-21*60_000)) });
    expect((await refreshLiveQuote('AAPL', { force: true, now })).status).toBe('STALE');
    expect(getLiveQuote('AAPL', new Date(now.getTime()+121_000)).status).toBe('STALE');
  });

  it('labels Friday prices as CLOSED when retrieved on Sunday', async () => {
    const sunday = new Date('2026-11-22T18:00:00Z');
    const friday = new Date('2026-11-20T21:00:00Z');
    spyOn(globalThis, 'fetch').and.resolveTo({ ok: true, json: async () => payload(100, friday) });
    const quote = await refreshLiveQuote('AAPL', { force: true, now: sunday });
    expect(quote.status).toBe('OK');
    expect(quote.marketState).toBe('CLOSED');
    expect(quote.asOf).toBe(friday.toISOString());
  });

  it('does not accept Friday prices during the next weekday session', async () => {
    const monday = new Date('2026-11-23T18:00:00Z');
    spyOn(globalThis, 'fetch').and.resolveTo({ ok: true, json: async () => payload() });
    expect((await refreshLiveQuote('AAPL', { force: true, now: monday })).status).toBe('STALE');
  });

  it('virtually fills at provider price, then values gains and highlights the winner', async () => {
    const p = makePortfolio(1000);
    const fetch = spyOn(globalThis, 'fetch').and.resolveTo({ ok: true, json: async () => payload() });
    await refreshLiveQuote('AAPL', { force: true, now });
    const order = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAPL', side: 'BUY', quantity: 2, type: 'MARKET' }, { now, allowBasket: false });
    runCycle(now);
    expect(q.get('SELECT fill_price FROM orders WHERE order_id=?', order.order_id).fill_price).toBe(100);
    fetch.and.resolveTo({ ok: true, json: async () => payload(110) });
    await refreshLiveQuote('AAPL', { force: true, now });
    const s = getSummary(p.portfolio_id, now);
    expect(s.cash).toBe(800);
    expect(s.totalEquity).toBe(1020);
    expect(s.totalPnl).toBe(20);
    expect(s.performance.winners).toEqual(['AAPL']);
    expect(s.performance.summary).toContain('Top winner AAPL');
    fetch.and.resolveTo({ ok: true, json: async () => payload(90) });
    await refreshLiveQuote('AAPL', { force: true, now });
    expect(getSummary(p.portfolio_id, now).performance.losers).toEqual(['AAPL']);
  });

  it('blocks stale fills and excludes stale positions from winner rankings', async () => {
    const p = makePortfolio(1000);
    spyOn(globalThis, 'fetch').and.resolveTo({ ok: true, json: async () => payload() });
    await refreshLiveQuote('AAPL', { force: true, now });
    const later = new Date(now.getTime()+121_000);
    const order = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAPL', side: 'BUY', quantity: 2, type: 'MARKET' }, { now: later, allowBasket: false });
    expect(order.status).toBe('REJECTED');
    q.run("INSERT INTO holding (portfolio_id,ticker,shares,avg_cost) VALUES (?,'AAPL',2,50)",p.portfolio_id);
    const s = getSummary(p.portfolio_id, later);
    expect(s.staleHoldings).toBe(1);
    expect(s.performance.winners).toEqual([]);
    expect(s.performance.summary).toContain('Estimated');
  });

  it('escapes CSV commas, quotes, newlines and nulls', () => {
    expect(csvLine(['AAPL', 'a,b', 'a"b', 'a\nb', null, 5])).toBe('AAPL,"a,b","a""b","a\nb",,5\n');
  });
});
