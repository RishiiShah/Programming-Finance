// Automatic simulator actions: submit baskets at cutoff, fill marketable LIMIT orders,
// and fill MARKET orders that were returned to PENDING (e.g. single-member baskets).
import { q } from '../db.js';
import { log } from '../util.js';
import { getQuote } from './stock.js';
import { dueBaskets, submitBasket } from './basket.js';
import { fillOrder, stopTriggered } from './orders.js';
import { snapshotAll, SNAPSHOT_MIN_INTERVAL_MS } from './portfolio.js';
import { pruneNews } from './news.js';
import { marketConfig, marketTick } from './market.js';
import { refreshPortfolioQuotes } from './live.js';
import { botsConfig, stepBots } from './bots.js';

const PRUNE_EVERY_MS = 3_600_000;
let lastPrune = 0;

export function runCycle(now = new Date(), { force = false } = {}) {
  const result = { basketsSubmitted: 0, ordersFilled: 0, ordersWaiting: 0 };

  // Move the simulated market first so this cycle's fills and valuations use fresh prices.
  if (marketConfig.enabled) marketTick(now);
  if (botsConfig.enabled) stepBots(now);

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
      (o.type === 'STOP' && stopTriggered(o, quote.price)) ||
      (o.type === 'LIMIT' && o.side === 'BUY' && quote.price <= o.limit_price) ||
      (o.type === 'LIMIT' && o.side === 'SELL' && quote.price >= o.limit_price);
    if (!marketable) {
      result.ordersWaiting++;
      continue;
    }
    if (o.type === 'STOP') {
      log(`Stop order #${o.order_id} triggered: ${o.ticker} at ${quote.price.toFixed(2)} crossed the stop ${o.stop_price.toFixed(2)}; ${o.side} ${o.quantity} at market`);
    }
    const filled = fillOrder(o.order_id, quote.price, now);
    if (filled.status === 'FILLED') result.ordersFilled++;
  }

  if (result.basketsSubmitted || result.ordersFilled) {
    log(`Engine cycle: ${result.basketsSubmitted} basket(s) submitted, ${result.ordersFilled} order(s) filled, ${result.ordersWaiting} waiting`);
  }
  // Keep the equity history moving even when nothing trades. With the simulated market
  // this is every tick, so the dashboard line shows real fluctuation; otherwise it stays
  // throttled to once a minute.
  snapshotAll(now, marketConfig.enabled ? marketConfig.snapshotMs : SNAPSHOT_MIN_INTERVAL_MS);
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
  let busy = false;
  timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await refreshPortfolioQuotes();
      runCycle();
    } catch (err) {
      log(`Engine cycle error: ${err.message}`, 'ERROR');
    } finally { busy = false; }
  }, intervalMs);
  timer.unref?.();
}

export function stopEngine() {
  if (timer) clearInterval(timer);
  timer = null;
}
