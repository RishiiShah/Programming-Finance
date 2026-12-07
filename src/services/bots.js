// Algorithmic Auto-Traders: six distinct desk personas that evaluate real strategy
// signals on cached bars + live/simulated quotes and submit genuine paper orders
// through placeOrder() (entering baskets, limit/stop books, and order-flow impact).
// Disabled in NODE_ENV=test unless explicitly enabled; never touches user portfolios.
import { q } from '../db.js';
import { log } from '../util.js';
import { register } from './investor.js';
import { createPortfolio, getSummary } from './portfolio.js';
import { getBars, getQuote } from './stock.js';
import { STRATEGIES } from './strategy.js';
import { placeOrder, cancelOrder } from './orders.js';
import { liveConfig } from './live.js';

export const botsConfig = {
  enabled: process.env.NODE_ENV === 'test'
    ? false
    : process.env.BOTS_ENABLED
      ? !/^(0|off|false|no)$/i.test(process.env.BOTS_ENABLED)
      : !liveConfig.enabled,
  everyCycles: Math.max(1, Number(process.env.BOTS_EVERY_CYCLES || 2)),
  maxActionsPerStep: Math.max(1, Number(process.env.BOTS_MAX_ACTIONS || 3)),
  maxOpenLimitAgeMs: 45_000,
};

export const BOT_PROFILES = [
  {
    key: 'BOT_MOMENTUM',
    investorName: '[BOT] Quant Momentum',
    portfolioName: 'Momentum Algo Book',
    riskTolerance: 'HIGH',
    horizonYears: 1,
    initialCash: 150_000,
    strategy: 'ROC_MOMENTUM',
    fallbackStrategy: 'EMA_TREND',
    orderType: 'MARKET',
    maxPositions: 6,
    allocPct: 0.14,
    stopLossPct: 0.07,
    tickers: ['NVDA', 'AAPL', 'MSFT', 'AMZN', 'GOOGL', 'ORCL', 'ADBE', 'CAT'],
  },
  {
    key: 'BOT_REVERSION',
    investorName: '[BOT] Mean Reversion',
    portfolioName: 'Reversion Limit Book',
    riskTolerance: 'MEDIUM',
    horizonYears: 1,
    initialCash: 120_000,
    strategy: 'RSI_REVERSION',
    fallbackStrategy: 'STOCHASTIC_REVERSION',
    orderType: 'LIMIT',
    limitOffsetPct: 0.006,
    maxPositions: 6,
    allocPct: 0.14,
    stopLossPct: 0.06,
    tickers: ['AAPL', 'MSFT', 'JPM', 'UNH', 'HD', 'DIS', 'NKE', 'PFE'],
  },
  {
    key: 'BOT_TREND',
    investorName: '[BOT] Trend CTA',
    portfolioName: 'CTA Trend Book',
    riskTolerance: 'MEDIUM',
    horizonYears: 2,
    initialCash: 200_000,
    strategy: 'ADX_TREND',
    fallbackStrategy: 'SMA_21_51',
    orderType: 'MARKET',
    maxPositions: 7,
    allocPct: 0.12,
    stopLossPct: 0.08,
    tickers: ['NVDA', 'JPM', 'XOM', 'CAT', 'UNH', 'COST', 'LIN', 'MSFT'],
  },
  {
    key: 'BOT_FLOW',
    investorName: '[BOT] VWAP Flow',
    portfolioName: 'VWAP Flow Book',
    riskTolerance: 'MEDIUM',
    horizonYears: 2,
    initialCash: 180_000,
    strategy: 'VWAP_MOMENTUM',
    fallbackStrategy: 'MACD_CROSS',
    orderType: 'LIMIT',
    limitOffsetPct: 0.004,
    maxPositions: 6,
    allocPct: 0.13,
    stopLossPct: 0.06,
    tickers: ['AAPL', 'MSFT', 'JPM', 'HD', 'WMT', 'CVX', 'GS', 'MCD'],
  },
  {
    key: 'BOT_DEFENSIVE',
    investorName: '[BOT] Defensive Yield',
    portfolioName: 'Low-Vol Yield Book',
    riskTolerance: 'LOW',
    horizonYears: 5,
    initialCash: 150_000,
    strategy: 'SMA_21_51',
    fallbackStrategy: 'RSI51_MOMENTUM',
    orderType: 'MARKET',
    maxPositions: 6,
    allocPct: 0.12,
    stopLossPct: 0.05,
    tickers: ['JNJ', 'PG', 'KO', 'PEP', 'DUK', 'NEE', 'SO', 'VZ', 'O'],
  },
  {
    key: 'BOT_BREAKOUT',
    investorName: '[BOT] Vol Breakout',
    portfolioName: 'ATR Breakout Book',
    riskTolerance: 'HIGH',
    horizonYears: 1,
    initialCash: 125_000,
    strategy: 'ATR_CHANNEL_BREAKOUT',
    fallbackStrategy: 'DONCHIAN_BREAKOUT',
    orderType: 'MARKET',
    maxPositions: 5,
    allocPct: 0.15,
    stopLossPct: 0.07,
    tickers: ['NVDA', 'AMZN', 'GS', 'COP', 'LMT', 'ORCL', 'ADBE', 'SHW'],
  },
];

let cycleCounter = 0;
let cursor = 0;
const lastActions = new Map();

export function ensureBots() {
  const created = [];
  for (const prof of BOT_PROFILES) {
    let inv = q.get('SELECT * FROM investor WHERE name = ?', prof.investorName);
    if (!inv) {
      inv = register(prof.investorName, prof.riskTolerance);
    }
    let pf = q.get('SELECT * FROM portfolio WHERE investor_id = ? ORDER BY portfolio_id LIMIT 1', inv.investor_id);
    if (!pf) {
      pf = createPortfolio({
        investorId: inv.investor_id,
        name: prof.portfolioName,
        cash: prof.initialCash,
        horizonYears: prof.horizonYears,
      });
      created.push(prof.key);
    }
  }
  if (created.length) log(`Auto-traders initialized: ${created.length} bot desk(s) ready`);
  return created.length;
}

function liveBarsFor(ticker, quotePrice, now) {
  const bars = getBars(ticker);
  if (bars.length < 60) return null;
  if (!(quotePrice > 0)) return bars;
  const last = bars.at(-1);
  const today = now.toISOString().slice(0, 10);
  if (last.date === today) {
    return [...bars.slice(0, -1), {
      ...last,
      close: quotePrice,
      high: Math.max(last.high, quotePrice),
      low: Math.min(last.low, quotePrice),
    }];
  }
  return [...bars, {
    date: today,
    open: last.close,
    high: Math.max(last.close, quotePrice),
    low: Math.min(last.close, quotePrice),
    close: quotePrice,
    volume: last.volume || 1_000_000,
  }];
}

function signalFor(strategyKey, bars) {
  const strat = STRATEGIES[strategyKey];
  if (!strat || !bars?.length) return 'HOLD';
  const close = bars.map((b) => b.close);
  const ind = strat.prepare(close, bars);
  return strat.signal(ind, close.length - 1);
}

function cancelStaleOrders(portfolioId, now) {
  const working = q.all(
    `SELECT order_id, created_at FROM orders WHERE portfolio_id = ? AND status = 'PENDING' AND type = 'LIMIT'`,
    portfolioId,
  );
  for (const o of working) {
    const age = now.getTime() - Date.parse(o.created_at);
    if (Number.isFinite(age) && age > botsConfig.maxOpenLimitAgeMs) {
      try {
        cancelOrder(o.order_id);
      } catch {
        // ignore race if filled concurrently
      }
    }
  }
}

function runBot(prof, now) {
  const inv = q.get('SELECT investor_id FROM investor WHERE name = ?', prof.investorName);
  if (!inv) return null;
  const pf = q.get('SELECT portfolio_id FROM portfolio WHERE investor_id = ? ORDER BY portfolio_id LIMIT 1', inv.investor_id);
  if (!pf) return null;

  cancelStaleOrders(pf.portfolio_id, now);
  const summary = getSummary(pf.portfolio_id);
  const openOrders = q.all(
    `SELECT ticker, side FROM orders WHERE portfolio_id = ? AND status IN ('PENDING','BASKETED')`,
    pf.portfolio_id,
  );
  const busyTickers = new Set(openOrders.map((o) => o.ticker));
  const heldMap = new Map(summary.holdings.map((h) => [h.ticker, h]));

  // 1. Check existing holdings for SELL exits first (strategy flip or profit taking).
  for (const h of summary.holdings) {
    const free = h.shares - (h.reservedShares || 0);
    if (free <= 0 || busyTickers.has(h.ticker)) continue;
    const qt = getQuote(h.ticker, now);
    if (qt.status !== 'OK' || !(qt.price > 0)) continue;
    const bars = liveBarsFor(h.ticker, qt.price, now);
    if (!bars) continue;

    let sig = signalFor(prof.strategy, bars);
    if (sig === 'HOLD' && prof.fallbackStrategy) sig = signalFor(prof.fallbackStrategy, bars);
    const pnlPct = h.avgCost > 0 ? qt.price / h.avgCost - 1 : 0;
    if (sig === 'SELL' || pnlPct >= 0.12) {
      const qty = sig === 'SELL' ? free : Math.max(1, Math.floor(free / 2));
      const limitPrice = prof.orderType === 'LIMIT'
        ? Number((qt.price * (1 + (prof.limitOffsetPct || 0.005))).toFixed(2))
        : undefined;
      const o = placeOrder({
        portfolioId: pf.portfolio_id,
        ticker: h.ticker,
        side: 'SELL',
        quantity: qty,
        type: prof.orderType,
        limitPrice,
      }, { allowBasket: !liveConfig.enabled, now });
      const msg = `SELL ${qty} ${h.ticker} (${prof.orderType}${sig === 'SELL' ? ` · ${prof.strategy}` : ' · take profit'})`;
      lastActions.set(prof.key, { at: now.toISOString(), text: msg, status: o.status });
      return { bot: prof.key, ticker: h.ticker, side: 'SELL', quantity: qty, orderId: o.order_id, status: o.status, reason: sig === 'SELL' ? prof.strategy : 'TAKE_PROFIT' };
    }
  }

  // 2. Scan watched tickers for BUY entries if under position cap and cash permits.
  if (summary.holdings.length >= prof.maxPositions || summary.availableCash < 500) return null;

  const candidates = [];
  for (const ticker of prof.tickers) {
    if (busyTickers.has(ticker)) continue;
    const qt = getQuote(ticker, now);
    if (qt.status !== 'OK' || !(qt.price > 0)) continue;
    const bars = liveBarsFor(ticker, qt.price, now);
    if (!bars) continue;
    const primary = signalFor(prof.strategy, bars);
    const secondary = primary === 'HOLD' && prof.fallbackStrategy ? signalFor(prof.fallbackStrategy, bars) : 'HOLD';
    if (primary === 'BUY' || secondary === 'BUY') {
      candidates.push({ ticker, qt, strength: primary === 'BUY' ? 2 : 1, usedStrategy: primary === 'BUY' ? prof.strategy : prof.fallbackStrategy });
    }
  }

  // If a bot is completely flat on initial demo start and signals are neutral, allow one
  // starter position based on intraday/recent momentum so demo books stay active.
  if (!candidates.length && summary.holdings.length === 0) {
    for (const ticker of prof.tickers) {
      if (busyTickers.has(ticker)) continue;
      const qt = getQuote(ticker, now);
      if (qt.status === 'OK' && qt.price > 0) {
        candidates.push({ ticker, qt, strength: 0, usedStrategy: prof.strategy });
      }
    }
  }
  if (!candidates.length) return null;

  // Prefer unheld tickers with strongest signal, rotating deterministically by cursor.
  candidates.sort((a, b) => {
    const aHeld = heldMap.has(a.ticker) ? 1 : 0;
    const bHeld = heldMap.has(b.ticker) ? 1 : 0;
    return aHeld - bHeld || b.strength - a.strength;
  });
  const pick = candidates[0];
  const budget = Math.min(summary.availableCash * 0.9, summary.totalEquity * prof.allocPct);
  const limitPrice = prof.orderType === 'LIMIT'
    ? Number((pick.qt.price * (1 - (prof.limitOffsetPct || 0.005))).toFixed(2))
    : undefined;
  const refPx = limitPrice || pick.qt.price;
  const qty = Math.floor(budget / (refPx * 1.02));
  if (qty < 1) return null;

  const stopLossPrice = prof.stopLossPct && refPx > 1
    ? Number((refPx * (1 - prof.stopLossPct)).toFixed(2))
    : undefined;

  const o = placeOrder({
    portfolioId: pf.portfolio_id,
    ticker: pick.ticker,
    side: 'BUY',
    quantity: qty,
    type: prof.orderType,
    limitPrice,
    stopLossPrice,
  }, { allowBasket: !liveConfig.enabled, now });

  const msg = `BUY ${qty} ${pick.ticker} (${prof.orderType} · ${pick.usedStrategy})`;
  lastActions.set(prof.key, { at: now.toISOString(), text: msg, status: o.status });
  return { bot: prof.key, ticker: pick.ticker, side: 'BUY', quantity: qty, orderId: o.order_id, status: o.status, reason: pick.usedStrategy };
}

export function stepBots(now = new Date(), { force = false } = {}) {
  if (!force && !botsConfig.enabled) return { skipped: true, actions: [] };
  cycleCounter++;
  if (!force && cycleCounter % botsConfig.everyCycles !== 0) {
    return { skipped: true, actions: [] };
  }

  ensureBots();
  const actions = [];
  const count = BOT_PROFILES.length;
  for (let n = 0; n < count && actions.length < botsConfig.maxActionsPerStep; n++) {
    const idx = (cursor + n) % count;
    const prof = BOT_PROFILES[idx];
    try {
      const act = runBot(prof, now);
      if (act) actions.push(act);
    } catch (err) {
      log(`Auto-trader ${prof.key} error: ${err.message}`, 'WARN');
    }
  }
  cursor = (cursor + 1) % count;
  if (actions.length) {
    log(`Auto-traders: ${actions.length} order(s) submitted (${actions.map((a) => `${a.side} ${a.quantity} ${a.ticker}`).join(', ')})`);
  }
  return { skipped: false, actions };
}

export function listBots() {
  const bots = [];
  for (const prof of BOT_PROFILES) {
    const inv = q.get('SELECT investor_id FROM investor WHERE name = ?', prof.investorName);
    const pf = inv
      ? q.get('SELECT portfolio_id FROM portfolio WHERE investor_id = ? ORDER BY portfolio_id LIMIT 1', inv.investor_id)
      : null;
    const summary = pf ? getSummary(pf.portfolio_id) : null;
    const openOrders = pf
      ? q.get(`SELECT COUNT(*) AS n FROM orders WHERE portfolio_id = ? AND status IN ('PENDING','BASKETED')`, pf.portfolio_id).n
      : 0;
    const strat = STRATEGIES[prof.strategy];
    bots.push({
      key: prof.key,
      name: prof.investorName.replace(/^\[BOT\]\s*/, ''),
      portfolioName: prof.portfolioName,
      portfolioId: pf?.portfolio_id ?? null,
      riskTolerance: prof.riskTolerance,
      horizonYears: prof.horizonYears,
      strategy: prof.strategy,
      strategyName: strat?.name || prof.strategy,
      orderType: prof.orderType,
      equity: summary?.totalEquity ?? prof.initialCash,
      totalReturn: summary?.totalReturn ?? 0,
      cash: summary?.availableCash ?? prof.initialCash,
      positions: summary?.holdings?.length ?? 0,
      openOrders,
      lastAction: lastActions.get(prof.key) ?? null,
    });
  }
  bots.sort((a, b) => b.totalReturn - a.totalReturn);
  return {
    enabled: Boolean(botsConfig.enabled),
    everyCycles: botsConfig.everyCycles,
    bots,
  };
}
