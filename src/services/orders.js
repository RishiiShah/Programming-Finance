// Order concept: place (validate + reserve), cancel (release), fill (atomic recheck and
// settle), reject (record + release). Invariant: availableCash = cash - reservedCash >= 0,
// and reservedShares <= shares, so two pending orders can never spend the same funds.
import { q, tx } from '../db.js';
import { AppError, fromCents, log, normalizeTicker, fmtUsd, nowIso } from '../util.js';
import { getQuote } from './stock.js';
import { getPortfolioRow, snapshotPortfolio } from './portfolio.js';
import { addOrderToBasket, removeFromBasket } from './basket.js';
import { applyImpact, estimateImpact } from './market.js';

export const orderConfig = {
  marketBuyBuffer: Number(process.env.MARKET_BUY_BUFFER || 0.02), // safety allowance over the quote
};

export class OrderRejected extends AppError {
  constructor(reason) {
    super(reason, 422, 'REJECTED');
  }
}

export const getOrder = (orderId) => {
  const o = q.get('SELECT * FROM orders WHERE order_id = ?', orderId);
  if (!o) throw new AppError(`Order ${orderId} not found`, 404, 'NOT_FOUND');
  return o;
};

function insertOrder(o, status, extra = {}) {
  const { lastInsertRowid } = q.run(
    `INSERT INTO orders (portfolio_id, ticker, side, quantity, type, limit_price, stop_price, stop_loss_price,
       parent_order_id, status, reserved_cash_cents, reserved_shares, hedge_id, reject_reason)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    o.portfolioId, o.ticker, o.side, o.quantity, o.type, o.limitPrice, o.stopPrice, o.stopLossPrice,
    o.parentOrderId, status, extra.reservedCash ?? 0, extra.reservedShares ?? 0, o.hedgeId, extra.reason ?? null,
  );
  return Number(lastInsertRowid);
}

const optionalPrice = (v) => (v == null || v === '' ? null : Number(v));

function validate(input) {
  const o = {
    portfolioId: Number(input.portfolioId),
    ticker: normalizeTicker(input.ticker),
    side: String(input.side || '').toUpperCase(),
    quantity: Number(input.quantity),
    type: String(input.type || 'MARKET').toUpperCase(),
    limitPrice: optionalPrice(input.limitPrice),
    stopPrice: optionalPrice(input.stopPrice),
    stopLossPrice: optionalPrice(input.stopLossPrice),
    parentOrderId: input.parentOrderId ?? null,
    hedgeId: input.hedgeId ?? null,
  };
  if (!['BUY', 'SELL'].includes(o.side)) throw new AppError('side must be BUY or SELL');
  if (!Number.isInteger(o.quantity) || o.quantity <= 0) throw new AppError('quantity must be a positive whole number of shares');
  if (!['MARKET', 'LIMIT', 'STOP'].includes(o.type)) throw new AppError('type must be MARKET, LIMIT or STOP');
  if (o.type === 'LIMIT' && !(o.limitPrice > 0)) throw new AppError('LIMIT orders need a positive limitPrice');
  if (o.type === 'STOP' && !(o.stopPrice > 0)) throw new AppError('STOP orders need a positive stopPrice');
  if (o.type !== 'LIMIT') o.limitPrice = null;
  if (o.type !== 'STOP') o.stopPrice = null;
  if (o.stopLossPrice != null) {
    if (!(o.stopLossPrice > 0)) throw new AppError('stopLossPrice must be a positive price');
    if (o.side !== 'BUY' || o.type === 'STOP' || o.hedgeId != null) throw new AppError('A stop-loss can only be attached to a MARKET or LIMIT buy');
    if (o.type === 'LIMIT' && o.stopLossPrice >= o.limitPrice) {
      throw new AppError(`Stop-loss ${fmtUsd(o.stopLossPrice)} must be below the limit price ${fmtUsd(o.limitPrice)}`);
    }
  }
  return o;
}

// A STOP order triggers once the market crosses its stop price: a SELL stop when the
// price falls to or below it (a stop-loss), a BUY stop when it rises to or above it.
export function stopTriggered(o, price) {
  return o.type === 'STOP' && (o.side === 'SELL' ? price <= o.stop_price : price >= o.stop_price);
}

// UC-5. Returns the stored order. Business rejections are recorded as REJECTED orders
// (with no reservation) unless throwOnReject is set, which hedges use to roll back all legs.
// `fromParent` marks a stop-loss created by its filled buy: it skips the "stop must be on
// the right side of the current price" check, because the price may already have moved
// through the stop during the buy, in which case the next engine cycle triggers it.
export function placeOrder(input, { now = new Date(), throwOnReject = false, allowBasket = true, fromParent = false } = {}) {
  const o = validate(input);
  return tx(() => {
    const p = getPortfolioRow(o.portfolioId);
    const reject = (reason) => {
      if (throwOnReject) throw new OrderRejected(reason);
      const id = insertOrder(o, 'REJECTED', { reason });
      log(`UC-5 Order #${id} REJECTED: ${o.side} ${o.quantity} ${o.ticker} — ${reason}`, 'WARN');
      return getOrder(id);
    };

    // STOP orders and MARKET buys with a stop-loss need a current price to check against.
    let quote = null;
    if (o.type === 'STOP' || (o.side === 'BUY' && o.type === 'MARKET')) {
      quote = getQuote(o.ticker, now);
      if (quote.status !== 'OK') return reject(`${quote.status}: no valid quote for ${o.ticker}`);
    }
    if (o.type === 'STOP' && !fromParent) {
      if (o.side === 'SELL' && o.stopPrice >= quote.price) {
        return reject(`STOP_PRICE: a sell stop must be below the current price ${fmtUsd(quote.price)} (it sells if the price falls to ${fmtUsd(o.stopPrice)})`);
      }
      if (o.side === 'BUY' && o.stopPrice <= quote.price) {
        return reject(`STOP_PRICE: a buy stop must be above the current price ${fmtUsd(quote.price)} (it buys if the price rises to ${fmtUsd(o.stopPrice)})`);
      }
    }
    if (o.stopLossPrice != null && o.type === 'MARKET' && o.stopLossPrice >= quote.price) {
      return reject(`STOP_PRICE: the stop-loss must be below the current price ${fmtUsd(quote.price)}`);
    }

    let reservedCash = 0;
    let reservedShares = 0;
    if (o.side === 'BUY') {
      if (o.type === 'MARKET') {
        reservedCash = Math.ceil(o.quantity * quote.price * 100 * (1 + orderConfig.marketBuyBuffer));
      } else if (o.type === 'STOP') {
        // A triggered buy stop fills at the market, so hold the buffer above the stop too.
        reservedCash = Math.ceil(o.quantity * o.stopPrice * 100 * (1 + orderConfig.marketBuyBuffer));
      } else {
        reservedCash = Math.ceil(o.quantity * o.limitPrice * 100);
      }
      const available = p.cash_cents - p.reserved_cash_cents;
      if (reservedCash > available) {
        return reject(`INSUFFICIENT_CASH: needs ${fmtUsd(fromCents(reservedCash))}, available ${fmtUsd(fromCents(available))}`);
      }
      q.run('UPDATE portfolio SET reserved_cash_cents = reserved_cash_cents + ? WHERE portfolio_id = ?', reservedCash, p.portfolio_id);
    } else {
      const h = q.get('SELECT * FROM holding WHERE portfolio_id = ? AND ticker = ?', p.portfolio_id, o.ticker);
      const available = h ? h.shares - h.reserved_shares : 0;
      if (o.quantity > available) return reject(`INSUFFICIENT_SHARES: selling ${o.quantity}, unreserved ${available}`);
      reservedShares = o.quantity;
      q.run('UPDATE holding SET reserved_shares = reserved_shares + ? WHERE portfolio_id = ? AND ticker = ?', reservedShares, p.portfolio_id, o.ticker);
    }

    const id = insertOrder(o, 'PENDING', { reservedCash, reservedShares });
    const reserveText = o.side === 'BUY' ? `${fmtUsd(fromCents(reservedCash))} reserved` : `${reservedShares} shares reserved`;
    const priceText = o.limitPrice ? ' @ ' + fmtUsd(o.limitPrice) : o.stopPrice ? ' stop ' + fmtUsd(o.stopPrice) : '';
    const slText = o.stopLossPrice ? `, stop-loss ${fmtUsd(o.stopLossPrice)} after fill` : '';
    const parentText = o.parentOrderId ? ` — stop-loss for order #${o.parentOrderId}` : '';
    log(`UC-5 Order #${id} PENDING: ${o.side} ${o.quantity} ${o.ticker} ${o.type}${priceText} (${reserveText}${slText})${parentText}`);

    // Only plain MARKET orders are eligible for cross-investor baskets.
    if (allowBasket && o.type === 'MARKET' && o.hedgeId == null) addOrderToBasket(getOrder(id), now);
    return getOrder(id);
  });
}

function releaseReserves(o) {
  if (o.reserved_cash_cents > 0) {
    q.run('UPDATE portfolio SET reserved_cash_cents = reserved_cash_cents - ? WHERE portfolio_id = ?', o.reserved_cash_cents, o.portfolio_id);
  }
  if (o.reserved_shares > 0) {
    q.run('UPDATE holding SET reserved_shares = reserved_shares - ? WHERE portfolio_id = ? AND ticker = ?', o.reserved_shares, o.portfolio_id, o.ticker);
  }
}

export function cancelOrder(orderId) {
  return tx(() => {
    const o = getOrder(orderId);
    if (o.status === 'BASKETED') {
      const b = q.get('SELECT status FROM basket WHERE basket_id = ?', o.basket_id);
      if (b?.status !== 'OPEN') throw new AppError(`Order ${orderId} is in a submitted basket and can no longer be cancelled`);
      removeFromBasket(o);
    } else if (o.status !== 'PENDING') {
      throw new AppError(`Order ${orderId} is ${o.status} and cannot be cancelled`);
    }
    releaseReserves(o);
    q.run(`UPDATE orders SET status = 'CANCELLED', reserved_cash_cents = 0, reserved_shares = 0, updated_at = ? WHERE order_id = ?`, nowIso(), orderId);
    log(`UC-5 Order #${orderId} CANCELLED; reserves released`);
    return getOrder(orderId);
  });
}

export function rejectOrder(orderId, reason) {
  return tx(() => {
    const o = getOrder(orderId);
    if (!['PENDING', 'BASKETED'].includes(o.status)) return o;
    releaseReserves(o);
    q.run(
      `UPDATE orders SET status = 'REJECTED', reject_reason = ?, reserved_cash_cents = 0, reserved_shares = 0, basket_id = NULL, updated_at = ? WHERE order_id = ?`,
      reason, nowIso(), orderId,
    );
    const member = q.get('SELECT basket_id FROM basket_member WHERE order_id = ?', orderId);
    if (member) {
      q.run('UPDATE basket SET total_quantity = MAX(0, total_quantity - ?) WHERE basket_id = ?', o.quantity, member.basket_id);
    }
    q.run('DELETE FROM basket_member WHERE order_id = ?', orderId);
    log(`Order #${orderId} REJECTED: ${reason}`, 'WARN');
    return getOrder(orderId);
  });
}

// Checks whether an open order could settle at `price` right now, without changing anything.
export function canFill(o, price) {
  if (o.side === 'BUY') {
    const p = getPortfolioRow(o.portfolio_id);
    const cost = Math.round(o.quantity * price * 100);
    return p.cash_cents - (p.reserved_cash_cents - o.reserved_cash_cents) >= cost
      ? { ok: true }
      : { ok: false, reason: `INSUFFICIENT_CASH at fill price ${fmtUsd(price)}` };
  }
  const h = q.get('SELECT shares FROM holding WHERE portfolio_id = ? AND ticker = ?', o.portfolio_id, o.ticker);
  return h && h.shares >= o.quantity ? { ok: true } : { ok: false, reason: 'INSUFFICIENT_SHARES at fill time' };
}

// Settles one order. Must run inside tx(); throws OrderRejected if constraints fail so
// the caller's transaction rolls back. The status guard makes duplicate fills impossible.
//
// With the simulated market on, the fill pays the post-impact price (a buy moves the
// market up before settling, a sell moves it down), then the impact is applied to the
// quote. Baskets pass `impact: false` and share one precomputed fill price.
export function settleFill(orderId, price, now = new Date(), { impact = true } = {}) {
  const o = getOrder(orderId);
  if (!['PENDING', 'BASKETED'].includes(o.status)) throw new AppError(`Order ${orderId} already ${o.status}; not filled twice`, 409, 'ALREADY_FINAL');
  if (!(price > 0)) throw new OrderRejected('Invalid fill price');

  const est = impact ? estimateImpact(o.ticker, o.side, o.quantity) : null;
  // MARKET orders (and triggered STOPs, which become market orders) pay the price they
  // move the market to. LIMIT orders keep their limit semantics and execute at the
  // resting price; the impact still moves the quote after.
  const fillPrice = est && o.type !== 'LIMIT' ? price * (1 + est.signedImpact) : price;
  if (!(fillPrice > 0)) throw new OrderRejected('Invalid fill price');
  const check = canFill(o, fillPrice);
  if (!check.ok) throw new OrderRejected(check.reason);

  releaseReserves(o);
  const amount = Math.round(o.quantity * fillPrice * 100);
  const h = q.get('SELECT * FROM holding WHERE portfolio_id = ? AND ticker = ?', o.portfolio_id, o.ticker);

  if (o.side === 'BUY') {
    q.run('UPDATE portfolio SET cash_cents = cash_cents - ? WHERE portfolio_id = ?', amount, o.portfolio_id);
    if (h) {
      const shares = h.shares + o.quantity;
      const avg = (h.shares * h.avg_cost + o.quantity * fillPrice) / shares;
      q.run('UPDATE holding SET shares = ?, avg_cost = ? WHERE portfolio_id = ? AND ticker = ?', shares, avg, o.portfolio_id, o.ticker);
    } else {
      q.run('INSERT INTO holding (portfolio_id, ticker, shares, avg_cost) VALUES (?, ?, ?, ?)', o.portfolio_id, o.ticker, o.quantity, fillPrice);
    }
  } else {
    const pnl = Math.round((fillPrice - h.avg_cost) * o.quantity * 100);
    q.run('UPDATE portfolio SET cash_cents = cash_cents + ?, realized_pnl_cents = realized_pnl_cents + ? WHERE portfolio_id = ?', amount, pnl, o.portfolio_id);
    q.run('UPDATE holding SET shares = shares - ? WHERE portfolio_id = ? AND ticker = ?', o.quantity, o.portfolio_id, o.ticker);
  }

  const res = q.run(
    `UPDATE orders SET status = 'FILLED', fill_price = ?, filled_at = ?, reserved_cash_cents = 0, reserved_shares = 0, updated_at = ?
     WHERE order_id = ? AND status IN ('PENDING','BASKETED')`,
    fillPrice, nowIso(now), nowIso(now), orderId,
  );
  if (res.changes !== 1) throw new AppError(`Order ${orderId} changed concurrently`, 409, 'CONFLICT');
  const stopNote = o.type === 'STOP'
    ? ` (stop ${fmtUsd(o.stop_price)} triggered${o.side === 'SELL' && fillPrice < o.stop_price ? `; filled ${fmtUsd(o.stop_price - fillPrice)} below the stop` : ''})`
    : '';
  log(`Order #${orderId} FILLED: ${o.side} ${o.quantity} ${o.ticker} @ ${fmtUsd(fillPrice)} = ${fmtUsd(fromCents(amount))}${stopNote}`);
  if (est) applyImpact(o.ticker, o.side, o.quantity, now, est);
  // An attached stop-loss becomes a real SELL STOP for the shares just bought.
  if (o.side === 'BUY' && o.stop_loss_price != null) {
    placeOrder(
      { portfolioId: o.portfolio_id, ticker: o.ticker, side: 'SELL', quantity: o.quantity, type: 'STOP', stopPrice: o.stop_loss_price, parentOrderId: o.order_id },
      { now, allowBasket: false, fromParent: true },
    );
  }
  // Record the post-trade equity point in the same transaction as the fill, so the
  // dashboard line never disagrees with the balances it is drawn next to.
  snapshotPortfolio(o.portfolio_id, now);
  return getOrder(orderId);
}

// Public single-order fill: settle atomically, or record a rejection if constraints fail.
export function fillOrder(orderId, price, now = new Date()) {
  try {
    return tx(() => settleFill(orderId, price, now));
  } catch (err) {
    if (err instanceof OrderRejected) return rejectOrder(orderId, err.message);
    throw err;
  }
}

export function listOrders(portfolioId) {
  return q.all(
    `SELECT o.*, b.window_end AS basket_window_end, b.status AS basket_status
     FROM orders o LEFT JOIN basket b ON b.basket_id = o.basket_id
     WHERE o.portfolio_id = ? ORDER BY o.order_id DESC`,
    portfolioId,
  ).map(presentOrder);
}

export function presentOrder(o) {
  return {
    orderId: o.order_id,
    portfolioId: o.portfolio_id,
    ticker: o.ticker,
    side: o.side,
    quantity: o.quantity,
    type: o.type,
    limitPrice: o.limit_price,
    stopPrice: o.stop_price ?? null,
    stopLossPrice: o.stop_loss_price ?? null,
    parentOrderId: o.parent_order_id ?? null,
    status: o.status,
    reservedCash: fromCents(o.reserved_cash_cents),
    reservedShares: o.reserved_shares,
    fillPrice: o.fill_price,
    filledAt: o.filled_at,
    basketId: o.basket_id,
    basketWindowEnd: o.basket_window_end ?? null,
    hedgeId: o.hedge_id,
    rejectReason: o.reject_reason,
    createdAt: o.created_at,
  };
}
