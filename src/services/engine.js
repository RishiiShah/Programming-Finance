// Automatic simulator actions: submit baskets at cutoff, fill marketable LIMIT orders,
// and fill MARKET orders that were returned to PENDING (e.g. single-member baskets).
import { q } from '../db.js';
import { log } from '../util.js';
import { getQuote } from './stock.js';
import { dueBaskets, submitBasket } from './basket.js';
import { fillOrder } from './orders.js';
import { snapshotAll } from './portfolio.js';
import { pruneNews } from './news.js';

const PRUNE_EVERY_MS = 3_600_000;
let lastPrune = 0;

export function runCycle(now = new Date(), { force = false } = {}) {
  const result = { basketsSubmitted: 0, ordersFilled: 0, ordersWaiting: 0 };

  for (const id of dueBaskets(now, force)) {
    submitBasket(id, now);
    result.basketsSubmitted++;
    // Basket members are settled inside submitBasket, so count them here as filled too.
    result.ordersFilled += q.get(`SELECT COUNT(*) AS n FROM orders WHERE basket_id = ? AND status = 'FILLED'`, id).n;
  }

  const pending = q.all(`SELECT * FROM orders WHERE status = 'PENDING' AND hedge_id IS NULL ORDER BY order_id`);
  for (const o of pending) {
    const quote = getQuote(o.ticker, now);
    if (quote.status !== 'OK') {
      result.ordersWaiting++; // never fill against a stale or missing quote
      continue;
    }
    const marketable =
      o.type === 'MARKET' ||
      (o.side === 'BUY' && quote.price <= o.limit_price) ||
      (o.side === 'SELL' && quote.price >= o.limit_price);
    if (!marketable) {
      result.ordersWaiting++;
      continue;
    }
    const filled = fillOrder(o.order_id, quote.price, now);
    if (filled.status === 'FILLED') result.ordersFilled++;
  }

  if (result.basketsSubmitted || result.ordersFilled) {
    log(`Engine cycle: ${result.basketsSubmitted} basket(s) submitted, ${result.ordersFilled} order(s) filled, ${result.ordersWaiting} waiting`);
  }
  // Keep the equity history moving even when nothing trades (throttled to once a minute).
  snapshotAll(now);
  // Housekeeping: drop news context older than a month, at most once an hour.
  if (now.getTime() - lastPrune > PRUNE_EVERY_MS) {
    lastPrune = now.getTime();
    pruneNews(30, now);
  }
  return result;
}

let timer = null;
export function startEngine(intervalMs = 5000) {
  stopEngine();
  timer = setInterval(() => {
    try {
      runCycle();
    } catch (err) {
      log(`Engine cycle error: ${err.message}`, 'ERROR');
    }
  }, intervalMs);
  timer.unref?.();
}

export function stopEngine() {
  if (timer) clearInterval(timer);
  timer = null;
}
