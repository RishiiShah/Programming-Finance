import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import {
  applyImpact,
  estimateImpact,
  getMarketLive,
  getSimQuote as getSimQuoteView,
  marketConfig,
  marketTick,
  resetSimQuote,
} from '../src/services/market.js';
import { getQuote, saveHistory, syntheticHistory } from '../src/services/stock.js';
import { getSummary } from '../src/services/portfolio.js';
import { fillOrder, placeOrder } from '../src/services/orders.js';
import { runCycle } from '../src/services/engine.js';
import { q } from '../src/db.js';

describe('Simulated order-flow market', () => {
  const original = marketConfig.enabled;

  beforeEach(() => {
    freshDb();
    marketConfig.enabled = true;
  });

  afterEach(() => {
    marketConfig.enabled = original;
  });

  it('serves a simulated quote anchored to the last real close', () => {
    withQuote('AAA', 100);
    const quote = getQuote('AAA');
    expect(quote.source).toBe('simulated');
    expect(quote.status).toBe('OK');
    expect(quote.price).toBe(100);
    expect(quote.changePct).toBeCloseTo(0, 10);
    expect(quote.underlyingSource).toBe('synthetic');
  });

  it('moves the price up on a buy and down on a sell', () => {
    withQuote('AAA', 100);
    const before = getQuote('AAA').price;

    applyImpact('AAA', 'BUY', 1000);
    const afterBuy = getQuote('AAA').price;
    expect(afterBuy).toBeGreaterThan(before);

    applyImpact('AAA', 'SELL', 1000);
    const afterSell = getQuote('AAA').price;
    expect(afterSell).toBeLessThan(afterBuy);
  });

  it('caps a very large order impact', () => {
    withQuote('AAA', 100);
    const est = estimateImpact('AAA', 'BUY', 1e12);
    expect(est.impact).toBe(marketConfig.maxImpact);
  });

  it('fills a market order at the post-impact price and leaves the quote at that level', () => {
    const p = makePortfolio(1000);
    withQuote('AAA', 10);
    const order = placeOrder(
      { portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 10, type: 'MARKET' },
      { allowBasket: false },
    );

    const filled = fillOrder(order.order_id, 10);
    expect(filled.status).toBe('FILLED');
    expect(filled.fill_price).toBeGreaterThan(10);
    expect(getQuote('AAA').price).toBeCloseTo(filled.fill_price, 8);
    expect(getSummary(p.portfolio_id).holdings[0].avgCost).toBeCloseTo(filled.fill_price, 8);
  });

  it('keeps limit-order semantics while still moving the market afterwards', () => {
    const p = makePortfolio(1000);
    withQuote('AAA', 10);
    const order = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 10, type: 'LIMIT', limitPrice: 10.01 });

    const filled = fillOrder(order.order_id, 10);
    expect(filled.fill_price).toBe(10);
    expect(getQuote('AAA').price).toBeGreaterThan(10);
  });

  it('revalues equity as the simulated price moves, even without another trade', () => {
    const p = makePortfolio(1000);
    withQuote('AAA', 10);
    const order = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 10, type: 'LIMIT', limitPrice: 10 });
    fillOrder(order.order_id, 10);

    const before = getSummary(p.portfolio_id).marketValue;
    applyImpact('AAA', 'BUY', 5000);
    const after = getSummary(p.portfolio_id).marketValue;
    expect(after).toBeGreaterThan(before);
    expect(getSummary(p.portfolio_id).totalEquity).toBeCloseTo(
      getSummary(p.portfolio_id).cash + after,
      8,
    );
  });

  it('moves every quoted ticker on a market tick', () => {
    withQuote('AAA', 100);
    withQuote('BBB', 40);
    const before = { AAA: getQuote('AAA').price, BBB: getQuote('BBB').price };
    marketTick(new Date(Date.now() + marketConfig.tickMs));

    expect(getQuote('AAA').price).not.toBe(before.AAA);
    expect(getQuote('BBB').price).not.toBe(before.BBB);
    expect(getQuote('AAA').price).toBeGreaterThan(0);
    expect(getQuote('BBB').price).toBeGreaterThan(0);
  });

  it('resets to the real close when fresh daily history is saved', () => {
    withQuote('AAA', 100);
    applyImpact('AAA', 'BUY', 5000);
    expect(getQuote('AAA').price).not.toBe(100);

    const data = syntheticHistory('AAA', { years: 2 });
    saveHistory('AAA', data, 'synthetic');
    expect(getQuote('AAA').price).toBeCloseTo(data.lastPrice, 8);
  });

  it('falls back to the cached quote when the simulation is off', () => {
    marketConfig.enabled = false;
    withQuote('AAA', 42);
    const quote = getQuote('AAA');
    expect(quote.price).toBe(42);
    expect(quote.source).toBe('synthetic');
    expect(marketTick()).toEqual({ updated: 0 });
  });

  it('publishes live movers sorted by absolute change', () => {
    withQuote('AAA', 100);
    withQuote('BBB', 40);
    applyImpact('BBB', 'BUY', 5000);
    const live = getMarketLive(5);
    expect(live.enabled).toBe(true);
    expect(live.tickMs).toBe(marketConfig.tickMs);
    expect(live.quotes.length).toBe(2);
    expect(Math.abs(live.quotes[0].changePct)).toBeGreaterThanOrEqual(Math.abs(live.quotes[1].changePct));
    expect(live.quotes.map((r) => r.ticker).sort()).toEqual(['AAA', 'BBB']);
  });

  it('charges every basket member the same shared post-impact price', () => {
    const a = makePortfolio(1000, 'Alice');
    const b = makePortfolio(1000, 'Bob');
    withQuote('KO', 50);

    const o1 = placeOrder({ portfolioId: a.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 5, type: 'MARKET' });
    const o2 = placeOrder({ portfolioId: b.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 5, type: 'MARKET' });
    const cycle = runCycle(new Date(), { force: true });

    expect(cycle.basketsSubmitted).toBe(1);
    const f1 = q.get('SELECT fill_price FROM orders WHERE order_id = ?', o1.order_id);
    const f2 = q.get('SELECT fill_price FROM orders WHERE order_id = ?', o2.order_id);
    expect(f1.fill_price).toBe(f2.fill_price);
    expect(getQuote('KO').price).toBeGreaterThanOrEqual(f1.fill_price);
    expect(getSummary(a.portfolio_id).holdings[0].avgCost).toBe(f1.fill_price);
  });

  it('is lazy-safe: reset and read do not throw before a sim row exists', () => {
    expect(resetSimQuote('NEW', 0)).toBeNull();
    expect(getSimQuoteView('NEW')).toBeNull();
  });
});
