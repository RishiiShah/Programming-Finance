import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import { placeOrder, cancelOrder, fillOrder, getOrder } from '../src/services/orders.js';
import { getSummary } from '../src/services/portfolio.js';
import { runCycle } from '../src/services/engine.js';
import { q } from '../src/db.js';

describe('Order reservations and fills', () => {
  let p;
  beforeEach(() => {
    freshDb();
    p = makePortfolio(100);
    withQuote('AAA', 8);
  });

  it('rejects a second $80 buy when $100 cash is already reserved for the first (Report #1 invariant)', () => {
    const first = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 10, type: 'LIMIT', limitPrice: 8 });
    const second = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 10, type: 'LIMIT', limitPrice: 8 });
    expect(first.status).toBe('PENDING');
    expect(first.reserved_cash_cents).toBe(8000);
    expect(second.status).toBe('REJECTED');
    expect(second.reject_reason).toMatch(/INSUFFICIENT_CASH/);
    const s = getSummary(p.portfolio_id);
    expect(s.reservedCash).toBe(80);
    expect(s.availableCash).toBe(20);
  });

  it('reserves a buffer above the quote for MARKET buys', () => {
    const o = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 10, type: 'MARKET' });
    expect(o.reserved_cash_cents).toBe(Math.ceil(10 * 8 * 100 * 1.02));
  });

  it('fills a buy atomically: cash down, holding up, reserve released', () => {
    const o = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 10, type: 'LIMIT', limitPrice: 9 });
    const f = fillOrder(o.order_id, 8);
    expect(f.status).toBe('FILLED');
    const s = getSummary(p.portfolio_id);
    expect(s.cash).toBe(20);
    expect(s.reservedCash).toBe(0);
    expect(s.holdings[0].shares).toBe(10);
    expect(s.holdings[0].avgCost).toBe(8);
  });

  it('never fills the same order twice', () => {
    const o = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 5, type: 'LIMIT', limitPrice: 8 });
    fillOrder(o.order_id, 8);
    expect(() => fillOrder(o.order_id, 8)).toThrowError(/already FILLED/);
    expect(getSummary(p.portfolio_id).cash).toBe(60);
  });

  it('rejects at fill time if the price rose beyond available cash, leaving balances untouched', () => {
    const o = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 12, type: 'MARKET' }, { allowBasket: false });
    const r = fillOrder(o.order_id, 9);
    expect(r.status).toBe('REJECTED');
    const s = getSummary(p.portfolio_id);
    expect(s.cash).toBe(100);
    expect(s.reservedCash).toBe(0);
    expect(s.holdings.length).toBe(0);
  });

  it('only sells unreserved shares and books realized P&L', () => {
    fillOrder(placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 10, type: 'LIMIT', limitPrice: 8 }).order_id, 8);
    const s1 = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'SELL', quantity: 6, type: 'LIMIT', limitPrice: 10 });
    const s2 = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'SELL', quantity: 6, type: 'LIMIT', limitPrice: 10 });
    expect(s1.status).toBe('PENDING');
    expect(s2.status).toBe('REJECTED');
    fillOrder(s1.order_id, 10);
    const s = getSummary(p.portfolio_id);
    expect(s.realizedPnl).toBe(12);
    expect(s.cash).toBe(80);
    expect(s.holdings[0].shares).toBe(4);
  });

  it('cancel releases reservations', () => {
    const o = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 10, type: 'LIMIT', limitPrice: 8 });
    cancelOrder(o.order_id);
    expect(getOrder(o.order_id).status).toBe('CANCELLED');
    expect(getSummary(p.portfolio_id).availableCash).toBe(100);
  });

  it('rejects MARKET buys against a stale quote', () => {
    withQuote('OLD', 5, new Date(Date.now() - 30 * 86400000));
    const o = placeOrder({ portfolioId: p.portfolio_id, ticker: 'OLD', side: 'BUY', quantity: 1, type: 'MARKET' });
    expect(o.status).toBe('REJECTED');
    expect(o.reject_reason).toMatch(/STALE/);
  });

  it('engine fills a LIMIT buy only when the quote is at or below the limit', () => {
    const o = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: 5, type: 'LIMIT', limitPrice: 7 });
    runCycle();
    expect(getOrder(o.order_id).status).toBe('PENDING');
    q.run('UPDATE stock SET last_price = 6.5 WHERE ticker = ?', 'AAA');
    runCycle();
    const filled = getOrder(o.order_id);
    expect(filled.status).toBe('FILLED');
    expect(filled.fill_price).toBe(6.5);
  });
});
