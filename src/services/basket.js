// Basket Trade concept: pool MARKET orders from different investors for the same ticker
// and side into one simulated aggregate order, filled at a single shared quote.
import { q, tx } from '../db.js';
import { fmtUsd, log, nowIso } from '../util.js';
import { getQuote } from './stock.js';
import { canFill, fillOrder, rejectOrder, settleFill, OrderRejected } from './orders.js';

export const basketConfig = {
  windowMs: Number(process.env.BASKET_WINDOW_SEC || 45) * 1000,
};

// addOrder(order): the first eligible order opens a basket; later compatible orders join it.
export function addOrderToBasket(order, now = new Date()) {
  return tx(() => {
    let b = q.get(
      `SELECT * FROM basket WHERE ticker = ? AND side = ? AND status = 'OPEN' AND window_end > ? ORDER BY basket_id LIMIT 1`,
      order.ticker, order.side, nowIso(now),
    );
    if (!b) {
      const windowEnd = new Date(now.getTime() + basketConfig.windowMs).toISOString();
      const { lastInsertRowid } = q.run(`INSERT INTO basket (ticker, side, window_end, status) VALUES (?, ?, ?, 'OPEN')`, order.ticker, order.side, windowEnd);
      b = q.get('SELECT * FROM basket WHERE basket_id = ?', Number(lastInsertRowid));
      log(`UC-7 Basket #${b.basket_id} opened for ${order.side} ${order.ticker}, cutoff ${windowEnd}`);
    }
    q.run('INSERT INTO basket_member (basket_id, order_id, quantity) VALUES (?, ?, ?)', b.basket_id, order.order_id, order.quantity);
    q.run('UPDATE basket SET total_quantity = total_quantity + ? WHERE basket_id = ?', order.quantity, b.basket_id);
    q.run(`UPDATE orders SET status = 'BASKETED', basket_id = ?, updated_at = ? WHERE order_id = ?`, b.basket_id, nowIso(now), order.order_id);
    log(`UC-7 Order #${order.order_id} joined basket #${b.basket_id}`);
    return b.basket_id;
  });
}

// Called by cancelOrder while the basket is still OPEN.
export function removeFromBasket(order) {
  q.run('DELETE FROM basket_member WHERE order_id = ?', order.order_id);
  q.run('UPDATE basket SET total_quantity = total_quantity - ? WHERE basket_id = ?', order.quantity, order.basket_id);
  const left = q.get('SELECT COUNT(*) AS n FROM basket_member WHERE basket_id = ?', order.basket_id).n;
  if (left === 0) {
    q.run(`UPDATE basket SET status = 'FAILED', reason = 'All member orders cancelled' WHERE basket_id = ?`, order.basket_id);
  }
}

const members = (basketId) =>
  q.all(
    `SELECT o.*, p.investor_id FROM basket_member m
     JOIN orders o ON o.order_id = m.order_id JOIN portfolio p ON p.portfolio_id = o.portfolio_id
     WHERE m.basket_id = ? AND o.status = 'BASKETED' ORDER BY o.order_id`,
    basketId,
  );

function returnToPending(basketId, reason) {
  tx(() => {
    q.run(`UPDATE basket SET status = 'FAILED', reason = ? WHERE basket_id = ?`, reason, basketId);
    // reservations are kept; orders go back to PENDING and are revalidated individually
    q.run(`UPDATE orders SET status = 'PENDING', updated_at = ? WHERE basket_id = ? AND status = 'BASKETED'`, nowIso(), basketId);
  });
  log(`UC-7 Basket #${basketId} FAILED: ${reason}; member orders returned to PENDING`, 'WARN');
}

// submit(): at cutoff, recheck every member; execute as one unit only when members from
// at least two different investors remain, otherwise process the orders individually.
export function submitBasket(basketId, now = new Date()) {
  const b = q.get('SELECT * FROM basket WHERE basket_id = ?', basketId);
  if (!b || b.status !== 'OPEN') return b;
  q.run(`UPDATE basket SET status = 'SUBMITTED' WHERE basket_id = ?`, basketId);

  const quote = getQuote(b.ticker, now);
  if (quote.status !== 'OK') {
    returnToPending(basketId, `${quote.status}: no valid quote for ${b.ticker}`);
    return q.get('SELECT * FROM basket WHERE basket_id = ?', basketId);
  }

  const eligible = [];
  for (const m of members(basketId)) {
    const check = canFill(m, quote.price);
    if (check.ok) eligible.push(m);
    else rejectOrder(m.order_id, check.reason);
  }

  const investors = new Set(eligible.map((m) => m.investor_id));
  if (investors.size < 2) {
    const reason = eligible.length ? 'Fewer than two investors at cutoff; orders processed individually' : 'No eligible members at cutoff';
    q.run(`UPDATE basket SET status = 'FAILED', reason = ? WHERE basket_id = ?`, reason, basketId);
    log(`UC-7 Basket #${basketId}: ${reason}`);
    for (const m of eligible) {
      q.run(`UPDATE orders SET status = 'PENDING' WHERE order_id = ?`, m.order_id);
      fillOrder(m.order_id, quote.price, now);
    }
    return q.get('SELECT * FROM basket WHERE basket_id = ?', basketId);
  }

  try {
    tx(() => {
      let total = 0;
      for (const m of eligible) {
        settleFill(m.order_id, quote.price, now);
        total += m.quantity;
      }
      q.run(`UPDATE basket SET status = 'FILLED', fill_price = ?, total_quantity = ? WHERE basket_id = ?`, quote.price, total, basketId);
      log(`UC-7 Basket #${basketId} FILLED: ${b.side} ${total} ${b.ticker} @ ${fmtUsd(quote.price)} across ${eligible.length} orders from ${investors.size} investors`);
    });
  } catch (err) {
    if (!(err instanceof OrderRejected)) log(`Basket #${basketId} error: ${err.message}`, 'ERROR');
    returnToPending(basketId, `Execution failed, rolled back: ${err.message}`);
  }
  return q.get('SELECT * FROM basket WHERE basket_id = ?', basketId);
}

// `force` closes the window early — used by the demo's "Run trading cycle now" button, so a
// presenter does not have to wait out the cutoff. The background engine never forces.
export function dueBaskets(now = new Date(), force = false) {
  const sql = force
    ? `SELECT basket_id FROM basket WHERE status = 'OPEN'`
    : `SELECT basket_id FROM basket WHERE status = 'OPEN' AND window_end <= ?`;
  const rows = force ? q.all(sql) : q.all(sql, nowIso(now));
  return rows.map((r) => r.basket_id);
}

export function listBaskets(limit = 50) {
  const baskets = q.all('SELECT * FROM basket ORDER BY basket_id DESC LIMIT ?', limit);
  return baskets.map((b) => ({
    basketId: b.basket_id,
    ticker: b.ticker,
    side: b.side,
    status: b.status,
    windowEnd: b.window_end,
    totalQuantity: b.total_quantity,
    fillPrice: b.fill_price,
    reason: b.reason,
    createdAt: b.created_at,
    members: q.all(
      `SELECT o.order_id, o.quantity, o.status, o.fill_price, o.portfolio_id, i.name AS investor_name, i.investor_id
       FROM basket_member m JOIN orders o ON o.order_id = m.order_id
       JOIN portfolio p ON p.portfolio_id = o.portfolio_id JOIN investor i ON i.investor_id = p.investor_id
       WHERE m.basket_id = ? ORDER BY o.order_id`,
      b.basket_id,
    ).map((m) => ({
      orderId: m.order_id,
      quantity: m.quantity,
      status: m.status,
      fillPrice: m.fill_price,
      portfolioId: m.portfolio_id,
      investorId: m.investor_id,
      investorName: m.investor_name,
    })),
  }));
}
