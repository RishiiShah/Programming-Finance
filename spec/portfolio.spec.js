import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import {
  createPortfolio,
  getSummary,
  getHistory,
  snapshotPortfolio,
  snapshotAll,
  SNAPSHOT_MIN_INTERVAL_MS,
} from '../src/services/portfolio.js';
import { placeOrder } from '../src/services/orders.js';
import { runCycle } from '../src/services/engine.js';
import { setQuote } from '../src/services/stock.js';
import { register } from '../src/services/investor.js';
import { q } from '../src/db.js';

// Buys `qty` shares at `price` through the normal order path so the holding,
// cash and reservation invariants are the real ones.
function buy(p, ticker, qty, price) {
  withQuote(ticker, price);
  placeOrder({ portfolioId: p.portfolio_id, ticker, side: 'BUY', quantity: qty, type: 'LIMIT', limitPrice: price });
  runCycle();
}

describe('Portfolio valuation', () => {
  let p;
  beforeEach(() => {
    freshDb();
    p = makePortfolio(1000);
  });

  it('values equity as cash + shares × latest quote', () => {
    buy(p, 'AAA', 10, 10);
    let s = getSummary(p.portfolio_id);
    expect(s.cash).toBe(900);
    expect(s.marketValue).toBe(100);
    expect(s.totalEquity).toBe(1000);
    expect(s.holdings[0].avgCost).toBe(10);
    expect(s.holdings[0].quoteStatus).toBe('OK');

    setQuote('AAA', 12);
    s = getSummary(p.portfolio_id);
    expect(s.marketValue).toBe(120);
    expect(s.totalEquity).toBe(1020);
    expect(s.totalReturn).toBeCloseTo(0.02, 10);
    expect(s.unrealizedPnl).toBe(20);
  });

  it('reports reserved cash separately from available cash', () => {
    withQuote('AAA', 10);
    placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 20, type: 'LIMIT', limitPrice: 10 });
    const s = getSummary(p.portfolio_id);
    expect(s.cash).toBe(1000);
    expect(s.reservedCash).toBe(200);
    expect(s.availableCash).toBe(800);
    expect(s.totalEquity).toBe(1000); // reserved cash is still cash until it is spent
  });

  it('counts unpriced holdings but leaves them out of market value', () => {
    buy(p, 'AAA', 10, 10);
    // A position with no quote at all (e.g. a ticker that failed to refresh).
    q.run(`INSERT INTO holding (portfolio_id, ticker, shares, reserved_shares, avg_cost) VALUES (?, 'ZZZ', 5, 0, 4)`, p.portfolio_id);
    const s = getSummary(p.portfolio_id);
    expect(s.unpricedHoldings).toBe(1);
    expect(s.marketValue).toBe(100);
    const zzz = s.holdings.find((h) => h.ticker === 'ZZZ');
    expect(zzz.quoteStatus).toBe('NO_DATA');
    expect(zzz.marketValue).toBeNull();
    expect(zzz.unrealizedPnl).toBeNull();
  });

  it('tags each holding with the source of its price data', () => {
    buy(p, 'AAA', 10, 10);
    const s = getSummary(p.portfolio_id);
    expect(s.holdings[0].source).toBe('synthetic');
    expect(s.dataSources).toEqual(['synthetic']);
  });

  it('rejects a horizon other than 1, 2 or 5 years', () => {
    const inv = register('Cara', 'LOW');
    expect(() => createPortfolio({ investorId: inv.investor_id, cash: 100, horizonYears: 3 })).toThrowError(/1, 2 or 5/);
  });
});

describe('Equity history (portfolio_snapshot)', () => {
  let p;
  beforeEach(() => {
    freshDb();
    p = makePortfolio(1000);
  });

  it('records a snapshot when the portfolio is created', () => {
    const hist = getHistory(p.portfolio_id);
    expect(hist.length).toBe(1);
    expect(hist[0].cash).toBe(1000);
    expect(hist[0].marketValue).toBe(0);
    expect(hist[0].equity).toBe(1000);
  });

  it('records cash, market value and equity in ascending time order', () => {
    buy(p, 'AAA', 10, 10);
    setQuote('AAA', 12);
    // Future timestamps so the creation snapshot stays the oldest point.
    const t1 = new Date(Date.now() + 1_000);
    const t2 = new Date(Date.now() + 2_000);
    snapshotPortfolio(p.portfolio_id, t1);
    snapshotPortfolio(p.portfolio_id, t2);
    const hist = getHistory(p.portfolio_id);
    const times = hist.map((h) => h.at);
    expect(times).toEqual([...times].sort());
    const last = hist.at(-1);
    expect(last.at).toBe(t2.toISOString());
    expect(last.cash).toBe(900);
    expect(last.marketValue).toBe(120);
    expect(last.equity).toBe(1020);
  });

  it('records a point immediately after a fill, so the chart matches the balances', () => {
    buy(p, 'AAA', 10, 10);
    const last = getHistory(p.portfolio_id).at(-1);
    expect(last.cash).toBe(900);
    expect(last.marketValue).toBe(100);
    expect(last.equity).toBe(1000);
  });

  it('honours the limit and keeps the newest points', () => {
    for (let i = 1; i <= 5; i++) snapshotPortfolio(p.portfolio_id, new Date(Date.UTC(2027, 0, i)));
    const hist = getHistory(p.portfolio_id, 3);
    expect(hist.length).toBe(3);
    expect(hist.at(-1).at).toBe('2027-01-05T00:00:00.000Z');
  });

  it('throttles engine snapshots to one per interval', () => {
    const t0 = new Date(Date.now() + SNAPSHOT_MIN_INTERVAL_MS);
    snapshotPortfolio(p.portfolio_id, t0);
    const before = getHistory(p.portfolio_id).length;

    snapshotAll(new Date(t0.getTime() + SNAPSHOT_MIN_INTERVAL_MS - 1));
    expect(getHistory(p.portfolio_id).length).toBe(before); // too soon, skipped

    snapshotAll(new Date(t0.getTime() + SNAPSHOT_MIN_INTERVAL_MS + 1));
    expect(getHistory(p.portfolio_id).length).toBe(before + 1);
  });

  it('404s for a portfolio that does not exist', () => {
    expect(() => getHistory(999)).toThrowError(/not found/);
  });
});
