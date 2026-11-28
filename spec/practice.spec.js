import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import { q } from '../src/db.js';
import { getMarketLive, getPracticeState, marketConfig, marketTick, MOODS, resetSimQuote } from '../src/services/market.js';
import { getQuote, saveHistory, syntheticHistory } from '../src/services/stock.js';
import { getSummary } from '../src/services/portfolio.js';
import { fillOrder, placeOrder } from '../src/services/orders.js';

// Small seeded generator so each spec sees the same "random" market every run.
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Practice market (random prices for learning)', () => {
  const saved = { ...marketConfig };
  let clock;
  const tick = (n = 1) => {
    for (let i = 0; i < n; i++) {
      clock += marketConfig.tickMs;
      marketTick(new Date(clock));
    }
  };

  beforeEach(() => {
    freshDb();
    Object.assign(marketConfig, { enabled: true, mode: 'practice', random: seeded(42) });
    clock = Date.now();
  });
  afterEach(() => Object.assign(marketConfig, saved));

  it('lets a position end in a real loss as well as a gain', () => {
    const outcomes = [];
    for (let seed = 1; seed <= 30; seed++) {
      freshDb();
      marketConfig.random = seeded(seed);
      withQuote('AAA', 100);
      tick(marketConfig.ticksPerDay * 5);
      outcomes.push(getQuote('AAA').price / 100 - 1);
    }
    expect(outcomes.some((r) => r < -0.02)).toBeTrue();
    expect(outcomes.some((r) => r > 0.02)).toBeTrue();
  });

  it('does not pull prices back to the real close', () => {
    withQuote('AAA', 100);
    tick(marketConfig.ticksPerDay * 20);
    const row = q.get('SELECT price, fair_price FROM sim_quote WHERE ticker = ?', 'AAA');
    // After 20 simulated days the fair price has wandered; the anchored model would keep it at 100.
    expect(Math.abs(row.fair_price - 100)).toBeGreaterThan(0.5);
    expect(row.price).toBeGreaterThan(0);
  });

  it('marks a portfolio to the random price, so unrealized P&L can turn negative', () => {
    let sawLoss = false;
    for (let seed = 1; seed <= 20 && !sawLoss; seed++) {
      freshDb();
      marketConfig.random = seeded(seed);
      const p = makePortfolio(10_000);
      withQuote('AAA', 100);
      const o = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 50, type: 'MARKET' }, { allowBasket: false });
      fillOrder(o.order_id, getQuote('AAA').price);
      tick(marketConfig.ticksPerDay * 3);
      const s = getSummary(p.portfolio_id);
      expect(s.totalEquity).toBeCloseTo(s.cash + s.holdings[0].shares * getQuote('AAA').price, 6);
      if (s.unrealizedPnl < 0) {
        sawLoss = true;
        expect(s.totalReturn).toBeLessThan(0);
        expect(s.performance.losers).toEqual(['AAA']);
      }
    }
    expect(sawLoss).toBeTrue();
  });

  it('starts a new simulated day after ticksPerDay ticks, with change measured from the previous close', () => {
    withQuote('AAA', 100);
    expect(getPracticeState().simDay).toBe(1);
    tick(marketConfig.ticksPerDay - 1);
    const beforeClose = getQuote('AAA').price;
    tick(1);
    expect(getPracticeState().simDay).toBe(2);
    expect(q.get('SELECT prev_close FROM sim_quote WHERE ticker = ?', 'AAA').prev_close).toBeCloseTo(beforeClose, 10);
  });

  it('moves stocks together through the shared market factor', () => {
    withQuote('AAA', 100);
    withQuote('BBB', 100);
    const a = [];
    const b = [];
    let pa = 100;
    let pb = 100;
    for (let i = 0; i < 400; i++) {
      tick();
      const na = getQuote('AAA').price;
      const nb = getQuote('BBB').price;
      a.push(Math.log(na / pa));
      b.push(Math.log(nb / pb));
      pa = na;
      pb = nb;
    }
    const mean = (x) => x.reduce((s, v) => s + v, 0) / x.length;
    const ma = mean(a);
    const mb = mean(b);
    const cov = a.reduce((s, v, i) => s + (v - ma) * (b[i] - mb), 0);
    const corr = cov / Math.sqrt(a.reduce((s, v) => s + (v - ma) ** 2, 0) * b.reduce((s, v) => s + (v - mb) ** 2, 0));
    expect(corr).toBeGreaterThan(0.25);
  });

  it('records simulated news, shocks and mood changes with a headline and move', () => {
    marketConfig.newsPerStockPerYear = 2000; // force frequent news for this spec
    marketConfig.avgMoodDays = 0.5;
    withQuote('AAA', 100);
    tick(marketConfig.ticksPerDay * 3);
    const st = getPracticeState(50);
    expect(Object.keys(MOODS)).toContain(st.mood);
    const news = st.events.filter((e) => e.kind === 'NEWS');
    expect(news.length).toBeGreaterThan(0);
    expect(news[0].ticker).toBe('AAA');
    expect(news[0].headline).toMatch(/^AAA /);
    expect(Math.abs(news[0].move)).toBeGreaterThanOrEqual(0.02);
    expect(st.events.some((e) => e.kind === 'MOOD')).toBeTrue();
  });

  it('keeps a running practice price when history is refreshed, unless forced', () => {
    withQuote('AAA', 100);
    tick(marketConfig.ticksPerDay * 2);
    const running = getQuote('AAA').price;
    saveHistory('AAA', syntheticHistory('AAA', { years: 2 }), 'synthetic');
    expect(getQuote('AAA').price).toBe(running);
    resetSimQuote('AAA', 77, 77, new Date(), { force: true });
    expect(getQuote('AAA').price).toBe(77);
  });

  it('reports the practice state in the live market feed', () => {
    withQuote('AAA', 100);
    tick(2);
    const live = getMarketLive(5);
    expect(live.mode).toBe('practice');
    expect(live.practice.simDay).toBe(1);
    expect(live.practice.secondsPerDay).toBe((marketConfig.ticksPerDay * marketConfig.tickMs) / 1000);
  });

  it('leaves historical daily bars untouched', () => {
    withQuote('AAA', 100);
    const before = q.get('SELECT COUNT(*) n, SUM(close) s FROM price_bar WHERE ticker = ?', 'AAA');
    tick(marketConfig.ticksPerDay * 4);
    expect(q.get('SELECT COUNT(*) n, SUM(close) s FROM price_bar WHERE ticker = ?', 'AAA')).toEqual(before);
  });

  it('is not used in anchored mode', () => {
    marketConfig.mode = 'anchored';
    withQuote('AAA', 100);
    tick(5);
    expect(getPracticeState()).toBeNull();
    expect(q.get('SELECT COUNT(*) n FROM sim_market').n).toBe(0);
  });
});
