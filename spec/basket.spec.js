import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import { placeOrder, cancelOrder, getOrder, rejectOrder } from '../src/services/orders.js';
import { submitBasket, listBaskets } from '../src/services/basket.js';
import { getSummary } from '../src/services/portfolio.js';
import { runCycle } from '../src/services/engine.js';

describe('Basket trades', () => {
  let a;
  let b;
  beforeEach(() => {
    freshDb();
    a = makePortfolio(1000, 'Alice');
    b = makePortfolio(1000, 'Bob');
    withQuote('KO', 50);
  });

  it('groups MARKET orders from two investors and fills them at one shared price', () => {
    const o1 = placeOrder({ portfolioId: a.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 3 });
    const o2 = placeOrder({ portfolioId: b.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 5 });
    expect(o1.status).toBe('BASKETED');
    expect(o2.basket_id).toBe(o1.basket_id);
    const basket = submitBasket(o1.basket_id);
    expect(basket.status).toBe('FILLED');
    expect(basket.total_quantity).toBe(8);
    expect(getOrder(o1.order_id).fill_price).toBe(50);
    expect(getOrder(o2.order_id).fill_price).toBe(50);
    expect(getSummary(a.portfolio_id).cash).toBe(850);
    expect(getSummary(b.portfolio_id).cash).toBe(750);
  });

  it('does not basket LIMIT orders', () => {
    const o = placeOrder({ portfolioId: a.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 1, type: 'LIMIT', limitPrice: 50 });
    expect(o.status).toBe('PENDING');
    expect(o.basket_id).toBeNull();
  });

  it('processes a single-investor basket individually at cutoff', () => {
    const o = placeOrder({ portfolioId: a.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 2 });
    const basket = submitBasket(o.basket_id);
    expect(basket.status).toBe('FAILED');
    expect(basket.reason).toMatch(/individually/);
    expect(getOrder(o.order_id).status).toBe('FILLED');
  });

  it('allows cancellation while OPEN and releases the reservation', () => {
    const o1 = placeOrder({ portfolioId: a.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 3 });
    placeOrder({ portfolioId: b.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 5 });
    cancelOrder(o1.order_id);
    expect(getSummary(a.portfolio_id).reservedCash).toBe(0);
    expect(listBaskets()[0].totalQuantity).toBe(5);
  });

  it('keeps the pooled quantity in step when a member is rejected before cutoff', () => {
    const o1 = placeOrder({ portfolioId: a.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 3 });
    const o2 = placeOrder({ portfolioId: b.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 5 });
    expect(listBaskets()[0].totalQuantity).toBe(8);
    rejectOrder(o2.order_id, 'TEST: member dropped');
    expect(listBaskets()[0].totalQuantity).toBe(3);
    expect(getOrder(o1.order_id).status).toBe('BASKETED');
    expect(getSummary(b.portfolio_id).reservedCash).toBe(0);
  });

  it('closes an open window early only when forced (demo button)', () => {
    const o1 = placeOrder({ portfolioId: a.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 3 });
    const o2 = placeOrder({ portfolioId: b.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 5 });

    const early = runCycle(new Date());
    expect(early.basketsSubmitted).toBe(0);
    expect(getOrder(o1.order_id).status).toBe('BASKETED');

    const forced = runCycle(new Date(), { force: true });
    expect(forced.basketsSubmitted).toBe(1);
    expect(forced.ordersFilled).toBe(2);
    expect(getOrder(o1.order_id).status).toBe('FILLED');
    expect(getOrder(o2.order_id).status).toBe('FILLED');
    expect(getOrder(o1.order_id).fill_price).toBe(50);
  });

  it('rejects members that can no longer afford the fill and executes the rest', () => {
    const c = makePortfolio(1000, 'Cara');
    const o1 = placeOrder({ portfolioId: a.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 19 }); // reserves 969 of 1000
    const o2 = placeOrder({ portfolioId: b.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 2 });
    const o3 = placeOrder({ portfolioId: c.portfolio_id, ticker: 'KO', side: 'BUY', quantity: 2 });
    withQuote('KO', 55); // 19 × 55 = 1045 > 1000
    const basket = submitBasket(o1.basket_id);
    expect(getOrder(o1.order_id).status).toBe('REJECTED');
    expect(basket.status).toBe('FILLED');
    expect(getOrder(o2.order_id).fill_price).toBe(55);
    expect(getOrder(o3.order_id).fill_price).toBe(55);
    expect(getSummary(a.portfolio_id).cash).toBe(1000);
  });
});
