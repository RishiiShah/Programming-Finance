// Simulated live market (Report #2). Historical daily bars stay untouched; this service
// maintains an intraday quote per ticker and moves it in two ways:
//
//  1. Market noise: a mean-reverting random walk around a fair price. The fair price is
//     anchored to the last real close, so the simulation never drifts away from reality.
//  2. Order flow: every fill applies a square-root market-impact model. Buys push the
//     price up, sells push it down, and half of the impact is permanent (it moves the
//     fair price) while half decays back over time.
//
// The result is that portfolio equity genuinely fluctuates with both market noise and the
// user's own trades. Everything is labelled source='simulated'; daily bars keep their
// original yahoo/synthetic source. Set MARKET_SIM=off to return to static quotes.
import { q, tx } from '../db.js';
import { log, normalizeTicker } from '../util.js';
import { liveConfig } from './live.js';

const DAY_MS = 86_400_000;

export const marketConfig = {
  // On by default in the app, forced off in the test suite so specs stay deterministic.
  enabled: process.env.NODE_ENV === 'test' || liveConfig.enabled
    ? false
    : process.env.MARKET_SIM
      ? !/^(0|off|false|no)$/i.test(process.env.MARKET_SIM)
      : true,
  tickMs: Number(process.env.MARKET_SIM_TICK_MS || 5_000),
  // Standard deviation of the log-price noise per tick. The default is exaggerated for a
  // visible demo; lower it for calmer, more realistic movement.
  tickVol: Number(process.env.MARKET_SIM_TICK_VOL || 0.001),
  meanReversion: Number(process.env.MARKET_SIM_MEAN_REVERSION || 0.03),
  // Square-root impact: impact = coef * sqrt(shares / simulated liquidity), capped.
  impactCoef: Number(process.env.MARKET_IMPACT_COEF || 0.05),
  liquidityFraction: Number(process.env.MARKET_LIQUIDITY_FRACTION || 0.001),
  minImpactBps: Number(process.env.MARKET_MIN_IMPACT_BPS || 2),
  maxImpact: Number(process.env.MARKET_MAX_IMPACT || 0.05),
  snapshotMs: Number(process.env.MARKET_SNAPSHOT_MS || 5_000),
};

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);

function gaussian() {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const view = (r) => ({
  ticker: r.ticker,
  price: r.price,
  prevClose: r.prev_close,
  changePct: r.prev_close > 0 ? r.price / r.prev_close - 1 : null,
  dayOpen: r.day_open,
  dayHigh: r.day_high,
  dayLow: r.day_low,
  volume: r.volume,
  fairPrice: r.fair_price,
  updatedAt: r.updated_at,
});

// Creates the first simulated quote for a ticker from its latest real close. Lazy so a
// fresh database does not need a migration or an explicit seed step.
export function ensureSimQuote(rawTicker, now = new Date()) {
  if (!marketConfig.enabled) return null;
  const ticker = normalizeTicker(rawTicker);
  const existing = q.get('SELECT * FROM sim_quote WHERE ticker = ?', ticker);
  if (existing) return existing;

  const s = q.get('SELECT last_price FROM stock WHERE ticker = ?', ticker);
  if (!s || !(s.last_price > 0)) return null;
  const bars = q.all('SELECT close FROM price_bar WHERE ticker = ? ORDER BY date DESC LIMIT 2', ticker);
  const prevClose = bars[1]?.close > 0 ? bars[1].close : s.last_price;
  const price = s.last_price;
  q.run(
    `INSERT OR IGNORE INTO sim_quote
       (ticker, price, prev_close, fair_price, day_open, day_high, day_low, volume, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ticker, price, prevClose, price, price, price, price, now.toISOString(),
  );
  return q.get('SELECT * FROM sim_quote WHERE ticker = ?', ticker);
}

export function getSimQuote(rawTicker, now = new Date()) {
  const row = ensureSimQuote(rawTicker, now);
  return row ? view(row) : null;
}

// Restores a ticker's simulated quote to a real close. Called when fresh daily history is
// saved, so a refresh starts a new simulated session from the latest market price.
export function resetSimQuote(rawTicker, price, prevClose = null, now = new Date()) {
  if (!marketConfig.enabled || !(price > 0)) return null;
  const ticker = normalizeTicker(rawTicker);
  const pc = prevClose > 0 ? prevClose : price;
  q.run(
    `INSERT INTO sim_quote
       (ticker, price, prev_close, fair_price, day_open, day_high, day_low, volume, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(ticker) DO UPDATE SET
       price = excluded.price, prev_close = excluded.prev_close, fair_price = excluded.fair_price,
       day_open = excluded.day_open, day_high = excluded.day_high, day_low = excluded.day_low,
       volume = 0, updated_at = excluded.updated_at`,
    ticker, price, pc, price, price, price, price, now.toISOString(),
  );
  return getSimQuote(ticker, now);
}

// One market tick: every quoted ticker gets a small mean-reverting random shock. The
// engine calls this before processing orders, so fills see the latest simulated price.
export function marketTick(now = new Date()) {
  if (!marketConfig.enabled) return { updated: 0 };
  const rows = q.all('SELECT ticker FROM stock WHERE last_price IS NOT NULL');
  const nowMs = now.getTime();
  let updated = 0;
  tx(() => {
    for (const { ticker } of rows) {
      const row = ensureSimQuote(ticker, now);
      if (!row) continue;
      const last = Date.parse(row.updated_at);
      const dt = Number.isFinite(last) ? Math.max(0, nowMs - last) : marketConfig.tickMs;
      if (dt < marketConfig.tickMs * 0.5) continue;
      const steps = Math.max(1, Math.min(12, dt / marketConfig.tickMs));
      const sigma = marketConfig.tickVol * Math.sqrt(steps);
      const logP = Math.log(row.price);
      const logFair = Math.log(row.fair_price);
      const nextLog = logP - marketConfig.meanReversion * (logP - logFair) + sigma * gaussian();
      const price = clamp(Math.exp(nextLog), row.fair_price * 0.5, row.fair_price * 2);
      q.run(
        'UPDATE sim_quote SET price = ?, day_high = ?, day_low = ?, updated_at = ? WHERE ticker = ?',
        price, Math.max(row.day_high, price), Math.min(row.day_low, price), now.toISOString(), ticker,
      );
      updated++;
    }
  });
  return { updated };
}

// Pure estimate of a trade's price impact. Exposed so a fill can pay the post-impact
// price and so baskets can charge every member the same shared price.
export function estimateImpact(rawTicker, side, quantity) {
  if (!marketConfig.enabled || !(quantity > 0)) return null;
  const ticker = normalizeTicker(rawTicker);
  const row = ensureSimQuote(ticker);
  if (!row) return null;
  const advRow = q.get(
    'SELECT AVG(volume) AS adv FROM (SELECT volume FROM price_bar WHERE ticker = ? ORDER BY date DESC LIMIT 20)',
    ticker,
  );
  const adv = advRow?.adv > 0 ? advRow.adv : 1_000_000;
  const liquidity = Math.max(adv * marketConfig.liquidityFraction, 1);
  const participation = quantity / liquidity;
  const raw = marketConfig.impactCoef * Math.sqrt(participation);
  const impact = Math.min(Math.max(raw, marketConfig.minImpactBps / 10_000), marketConfig.maxImpact);
  const sign = side === 'SELL' ? -1 : 1;
  return { ticker, side, quantity, adv, liquidity, participation, impact, signedImpact: sign * impact };
}

// Applies the estimated impact to the simulated quote. Half is permanent (fair price
// moves) and half is temporary (the price decays back toward fair over later ticks).
export function applyImpact(rawTicker, side, quantity, now = new Date(), estimate = null) {
  if (!marketConfig.enabled) return null;
  const ticker = normalizeTicker(rawTicker);
  const row = ensureSimQuote(ticker, now);
  const est = estimate || estimateImpact(ticker, side, quantity);
  if (!row || !est) return null;

  const fair = clamp(
    row.fair_price * (1 + est.signedImpact * 0.5),
    row.prev_close * 0.5,
    row.prev_close * 2,
  );
  const price = clamp(row.price * (1 + est.signedImpact), fair * 0.5, fair * 2);
  q.run(
    `UPDATE sim_quote SET price = ?, fair_price = ?, day_high = ?, day_low = ?,
       volume = volume + ?, updated_at = ? WHERE ticker = ?`,
    price, fair, Math.max(row.day_high, price), Math.min(row.day_low, price),
    Math.trunc(est.quantity), now.toISOString(), ticker,
  );
  log(
    `SIM order flow: ${side} ${est.quantity} ${ticker} moved the price ${est.signedImpact >= 0 ? '+' : ''}` +
      `${(est.signedImpact * 100).toFixed(3)}% to ${price.toFixed(2)}`,
  );
  return { ...est, price, fairPrice: fair };
}

// Dashboard feed: most active simulated quotes plus the tick metadata.
export function getMarketLive(limit = 8) {
  if (!marketConfig.enabled) {
    return { enabled: false, tickMs: marketConfig.tickMs, quotes: [], updatedAt: null };
  }
  for (const { ticker } of q.all('SELECT ticker FROM stock WHERE last_price IS NOT NULL')) {
    ensureSimQuote(ticker);
  }
  const rows = q.all(
    `SELECT s.*, st.company_name, st.sector FROM sim_quote s
     JOIN stock st ON st.ticker = s.ticker ORDER BY s.ticker`,
  );
  const quotes = rows.map((r) => ({ ...view(r), companyName: r.company_name, sector: r.sector }));
  const byMove = [...quotes].sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0));
  const updatedAt = quotes.reduce((m, r) => (r.updatedAt > m ? r.updatedAt : m), '');
  return {
    enabled: true,
    tickMs: marketConfig.tickMs,
    updatedAt: updatedAt || null,
    quotes: byMove.slice(0, Math.max(1, Number(limit) || 8)),
  };
}

export function getMarketStatus() {
  return {
    enabled: marketConfig.enabled,
    tickMs: marketConfig.tickMs,
    snapshotMs: marketConfig.snapshotMs,
    source: 'simulated',
    note: marketConfig.enabled
      ? 'Prices move with market noise and simulated order flow. Historical bars are unchanged.'
      : 'Simulation is off; quotes come from the cached daily close.',
  };
}

// Kept for callers that want the raw age of a simulated quote without a quote lookup.
export function simQuoteAgeDays(rawTicker, now = new Date()) {
  const row = q.get('SELECT updated_at FROM sim_quote WHERE ticker = ?', normalizeTicker(rawTicker));
  return row ? (now.getTime() - Date.parse(row.updated_at)) / DAY_MS : null;
}
