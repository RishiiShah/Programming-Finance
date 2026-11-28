import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import { q, initDb } from '../src/db.js';
import { cancelOrder, fillOrder, getOrder, placeOrder, listOrders } from '../src/services/orders.js';
import { setQuote } from '../src/services/stock.js';
import { runCycle } from '../src/services/engine.js';
import { getSummary } from '../src/services/portfolio.js';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Buys `qty` shares at $100 (filled immediately) and returns the portfolio.
function holding(qty = 10, cash = 10_000) {
  const p = makePortfolio(cash);
  withQuote('AAA', 100);
  const buy = placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', side: 'BUY', quantity: qty, type: 'MARKET' }, { allowBasket: false });
  fillOrder(buy.order_id, 100);
  return p;
}
const order = (p, extra) => placeOrder({ portfolioId: p.portfolio_id, ticker: 'AAA', ...extra }, { allowBasket: false });

describe('Stop-loss and stop orders', () => {
  beforeEach(() => freshDb());

  it('a sell stop waits while the price stays above it and reserves the shares', () => {
    const p = holding(10);
    const stop = order(p, { side: 'SELL', quantity: 10, type: 'STOP', stopPrice: 90 });
    expect(stop.status).toBe('PENDING');
    expect(stop.reserved_shares).toBe(10);
    setQuote('AAA', 95);
    expect(runCycle().ordersFilled).toBe(0);
    expect(getOrder(stop.order_id).status).toBe('PENDING');
    // The reserved shares cannot be sold twice.
    const second = order(p, { side: 'SELL', quantity: 1, type: 'MARKET' });
    expect(second.status).toBe('REJECTED');
    expect(second.reject_reason).toMatch(/INSUFFICIENT_SHARES/);
  });

  it('sells at the market once the price falls to the stop, locking in a limited loss', () => {
    const p = holding(10);
    const stop = order(p, { side: 'SELL', quantity: 10, type: 'STOP', stopPrice: 90 });
    setQuote('AAA', 90);
    expect(runCycle().ordersFilled).toBe(1);
    const filled = getOrder(stop.order_id);
    expect(filled.status).toBe('FILLED');
    expect(filled.fill_price).toBe(90);
    const s = getSummary(p.portfolio_id);
    expect(s.holdings.length).toBe(0);
    expect(s.realizedPnl).toBeCloseTo(-100, 6); // 10 × ($90 − $100)
    expect(s.cash).toBeCloseTo(10_000 - 1000 + 900, 6);
  });

  it('fills below the stop when the price gaps through it (stops are not guaranteed prices)', () => {
    const p = holding(10);
    const stop = order(p, { side: 'SELL', quantity: 10, type: 'STOP', stopPrice: 90 });
    setQuote('AAA', 80); // overnight gap from 100 straight to 80
    runCycle();
    expect(getOrder(stop.order_id).fill_price).toBe(80);
    expect(getSummary(p.portfolio_id).realizedPnl).toBeCloseTo(-200, 6);
    const msg = q.get(`SELECT message FROM event_log WHERE message LIKE ? ORDER BY id DESC`, `Order #${stop.order_id} FILLED%`).message;
    expect(msg).toContain('below the stop');
  });

  it('rejects a sell stop at or above the current price, and a buy stop at or below it', () => {
    const p = holding(10);
    const sell = order(p, { side: 'SELL', quantity: 5, type: 'STOP', stopPrice: 100 });
    expect(sell.status).toBe('REJECTED');
    expect(sell.reject_reason).toMatch(/must be below the current price/);
    const buy = order(p, { side: 'BUY', quantity: 5, type: 'STOP', stopPrice: 99 });
    expect(buy.status).toBe('REJECTED');
    expect(buy.reject_reason).toMatch(/must be above the current price/);
  });

  it('a buy stop reserves cash with the market buffer and buys when the price rises to it', () => {
    const p = makePortfolio(10_000);
    withQuote('AAA', 100);
    const buy = order(p, { side: 'BUY', quantity: 10, type: 'STOP', stopPrice: 110 });
    expect(buy.status).toBe('PENDING');
    expect(buy.reserved_cash_cents).toBe(Math.ceil(10 * 110 * 100 * 1.02));
    setQuote('AAA', 105);
    runCycle();
    expect(getOrder(buy.order_id).status).toBe('PENDING');
    setQuote('AAA', 111);
    runCycle();
    expect(getOrder(buy.order_id).fill_price).toBe(111);
    expect(getSummary(p.portfolio_id).reservedCash).toBe(0);
  });

  it('cancelling a stop releases the shares', () => {
    const p = holding(10);
    const stop = order(p, { side: 'SELL', quantity: 10, type: 'STOP', stopPrice: 90 });
    cancelOrder(stop.order_id);
    expect(q.get('SELECT reserved_shares FROM holding WHERE portfolio_id = ?', p.portfolio_id).reserved_shares).toBe(0);
    expect(order(p, { side: 'SELL', quantity: 10, type: 'MARKET' }).status).toBe('PENDING');
  });

  describe('stop-loss attached to a buy', () => {
    it('places a SELL STOP for the bought shares when the buy fills', () => {
      const p = makePortfolio(10_000);
      withQuote('AAA', 100);
      const buy = order(p, { side: 'BUY', quantity: 10, type: 'MARKET', stopLossPrice: 92 });
      expect(buy.stop_loss_price).toBe(92);
      expect(q.get(`SELECT COUNT(*) n FROM orders WHERE type = 'STOP'`).n).toBe(0); // nothing until the fill
      fillOrder(buy.order_id, 100);
      const child = q.get(`SELECT * FROM orders WHERE parent_order_id = ?`, buy.order_id);
      expect(child.type).toBe('STOP');
      expect(child.side).toBe('SELL');
      expect(child.quantity).toBe(10);
      expect(child.stop_price).toBe(92);
      expect(child.status).toBe('PENDING');
      expect(child.reserved_shares).toBe(10);
      const shown = listOrders(p.portfolio_id).find((o) => o.orderId === child.order_id);
      expect(shown.parentOrderId).toBe(buy.order_id);
      expect(shown.stopPrice).toBe(92);
    });

    it('protects the position: a drop to the stop sells it automatically', () => {
      const p = makePortfolio(10_000);
      withQuote('AAA', 100);
      const buy = order(p, { side: 'BUY', quantity: 10, type: 'MARKET', stopLossPrice: 92 });
      fillOrder(buy.order_id, 100);
      setQuote('AAA', 91.5);
      runCycle();
      const s = getSummary(p.portfolio_id);
      expect(s.holdings.length).toBe(0);
      expect(s.realizedPnl).toBeCloseTo(-85, 6); // 10 × ($91.50 − $100)
    });

    it('works on a limit buy and is placed only after the limit fills', () => {
      const p = makePortfolio(10_000);
      withQuote('AAA', 100);
      const buy = order(p, { side: 'BUY', quantity: 10, type: 'LIMIT', limitPrice: 95, stopLossPrice: 88 });
      runCycle();
      expect(q.get(`SELECT COUNT(*) n FROM orders WHERE parent_order_id = ?`, buy.order_id).n).toBe(0);
      setQuote('AAA', 94);
      runCycle();
      expect(getOrder(buy.order_id).status).toBe('FILLED');
      expect(q.get(`SELECT stop_price FROM orders WHERE parent_order_id = ?`, buy.order_id).stop_price).toBe(88);
    });

    it('triggers on the next cycle if the price already fell through the stop before the buy filled', () => {
      const p = makePortfolio(10_000);
      withQuote('AAA', 100);
      const buy = order(p, { side: 'BUY', quantity: 10, type: 'MARKET', stopLossPrice: 95 });
      fillOrder(buy.order_id, 94); // price moved through the stop while the order waited
      const child = q.get(`SELECT * FROM orders WHERE parent_order_id = ?`, buy.order_id);
      expect(child.status).toBe('PENDING');
      setQuote('AAA', 94);
      runCycle();
      expect(getOrder(child.order_id).status).toBe('FILLED');
    });

    it('rejects a stop-loss at or above the buy price, on sells, or on stop orders', () => {
      const p = makePortfolio(10_000);
      withQuote('AAA', 100);
      expect(order(p, { side: 'BUY', quantity: 1, type: 'MARKET', stopLossPrice: 100 }).reject_reason).toMatch(/below the current price/);
      expect(() => order(p, { side: 'BUY', quantity: 1, type: 'LIMIT', limitPrice: 90, stopLossPrice: 90 })).toThrowError(/below the limit price/);
      expect(() => order(p, { side: 'SELL', quantity: 1, type: 'MARKET', stopLossPrice: 80 })).toThrowError(/MARKET or LIMIT buy/);
      expect(() => order(p, { side: 'BUY', quantity: 1, type: 'STOP', stopPrice: 120, stopLossPrice: 80 })).toThrowError(/MARKET or LIMIT buy/);
    });
  });

  it('validates stop input', () => {
    const p = makePortfolio(10_000);
    withQuote('AAA', 100);
    expect(() => order(p, { side: 'SELL', quantity: 1, type: 'STOP' })).toThrowError(/positive stopPrice/);
    expect(() => order(p, { side: 'SELL', quantity: 1, type: 'TRAIL' })).toThrowError(/MARKET, LIMIT or STOP/);
  });

  it('migrates a database created before stop orders without losing orders', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-stop-'));
    const file = path.join(dir, 'old.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE investor (investor_id INTEGER PRIMARY KEY, name TEXT NOT NULL, risk_tolerance TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT 'x');
      CREATE TABLE portfolio (portfolio_id INTEGER PRIMARY KEY, investor_id INTEGER NOT NULL, name TEXT NOT NULL, horizon_years INTEGER NOT NULL,
        initial_cash_cents INTEGER NOT NULL, cash_cents INTEGER NOT NULL, reserved_cash_cents INTEGER NOT NULL DEFAULT 0,
        realized_pnl_cents INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT 'x');
      CREATE TABLE orders (order_id INTEGER PRIMARY KEY, portfolio_id INTEGER NOT NULL REFERENCES portfolio(portfolio_id), ticker TEXT NOT NULL,
        side TEXT NOT NULL, quantity INTEGER NOT NULL, type TEXT NOT NULL CHECK (type IN ('MARKET','LIMIT')), limit_price REAL,
        status TEXT NOT NULL, reserved_cash_cents INTEGER NOT NULL DEFAULT 0, reserved_shares INTEGER NOT NULL DEFAULT 0,
        fill_price REAL, filled_at TEXT, basket_id INTEGER, hedge_id INTEGER, reject_reason TEXT,
        created_at TEXT NOT NULL DEFAULT 'x', updated_at TEXT);
      INSERT INTO investor VALUES (1, 'Old', 'LOW', 'x');
      INSERT INTO portfolio VALUES (1, 1, 'P', 1, 100000, 100000, 0, 0, 'x');
      INSERT INTO orders (order_id, portfolio_id, ticker, side, quantity, type, limit_price, status, fill_price)
        VALUES (7, 1, 'KO', 'BUY', 3, 'LIMIT', 50, 'FILLED', 49.5);`);
    old.close();
    try {
      initDb(file);
      const kept = q.get('SELECT * FROM orders WHERE order_id = 7');
      expect(kept.ticker).toBe('KO');
      expect(kept.fill_price).toBe(49.5);
      expect(kept.stop_price).toBeNull();
      q.run(`INSERT INTO orders (portfolio_id, ticker, side, quantity, type, stop_price, status) VALUES (1, 'KO', 'SELL', 3, 'STOP', 45, 'PENDING')`);
      expect(q.get(`SELECT COUNT(*) n FROM orders`).n).toBe(2);
      initDb(file); // second open is a no-op
      expect(q.get(`SELECT COUNT(*) n FROM orders`).n).toBe(2);
    } finally {
      freshDb();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
