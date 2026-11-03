// Hedge (Coupled Investment) concept: long-only minimum-variance allocations across two
// or more stocks, executed all-or-none. No short selling: weights >= 0 and sum to 1.
import { q, tx } from '../db.js';
import { AppError, fromCents, log, normalizeTicker, toCents } from '../util.js';
import { getBars, getQuote, loadHistory } from './stock.js';
import { getPortfolioRow, getHoldings } from './portfolio.js';
import { placeOrder, settleFill, OrderRejected } from './orders.js';
import { UNIVERSE } from '../universe.js';

const TRADING_DAYS = 252;

// Euclidean projection onto the probability simplex {w >= 0, sum w = 1}.
export function projectToSimplex(v) {
  const u = [...v].sort((a, b) => b - a);
  let css = 0;
  let theta = 0;
  for (let j = 0; j < u.length; j++) {
    css += u[j];
    const t = (css - 1) / (j + 1);
    if (u[j] - t > 0) theta = t;
  }
  return v.map((x) => Math.max(x - theta, 0));
}

export function covariance(returns) {
  const k = returns.length;
  const n = returns[0].length;
  const means = returns.map((r) => r.reduce((a, b) => a + b, 0) / n);
  const cov = Array.from({ length: k }, () => new Array(k).fill(0));
  for (let a = 0; a < k; a++) {
    for (let b = a; b < k; b++) {
      let s = 0;
      for (let t = 0; t < n; t++) s += (returns[a][t] - means[a]) * (returns[b][t] - means[b]);
      cov[a][b] = cov[b][a] = s / (n - 1);
    }
  }
  return cov;
}

const portfolioVariance = (w, cov) => w.reduce((s, wi, i) => s + wi * cov[i].reduce((t, c, j) => t + c * w[j], 0), 0);

// Minimise w'Σw subject to long-only weights summing to 1 (projected gradient descent).
export function minVarianceWeights(cov, iterations = 5000) {
  const k = cov.length;
  let w = new Array(k).fill(1 / k);
  const lipschitz = 2 * Math.max(...cov.map((row) => row.reduce((s, c) => s + Math.abs(c), 0)));
  const step = 1 / (lipschitz || 1);
  for (let it = 0; it < iterations; it++) {
    const grad = cov.map((row) => 2 * row.reduce((s, c, j) => s + c * w[j], 0));
    w = projectToSimplex(w.map((wi, i) => wi - step * grad[i]));
  }
  w = w.map((x) => (x < 1e-4 ? 0 : x));
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => x / sum);
}

// Daily log returns over the last `windowDays` common trading dates.
function alignedReturns(tickers, windowDays) {
  const from = new Date(Date.now() - Math.ceil(windowDays * 1.6 + 30) * 86_400_000).toISOString().slice(0, 10);
  const series = tickers.map((t) => new Map(getBars(t, { from }).map((b) => [b.date, b.close])));
  const dates = [...series[0].keys()].filter((d) => series.every((s) => s.has(d))).sort().slice(-(windowDays + 1));
  if (dates.length < Math.min(60, windowDays)) throw new AppError('NO_DATA: not enough overlapping history for these tickers', 422, 'NO_DATA');
  return {
    from: dates[0],
    to: dates.at(-1),
    returns: series.map((s) => dates.slice(1).map((d, i) => Math.log(s.get(d) / s.get(dates[i])))),
  };
}

export async function optimize(rawTickers, windowDays = TRADING_DAYS) {
  const tickers = [...new Set(rawTickers.map(normalizeTicker))];
  if (tickers.length < 2) throw new AppError('A coupled investment needs at least two tickers');
  if (tickers.length > 10) throw new AppError('At most 10 legs');
  for (const t of tickers) await loadHistory(t);
  const { returns, from, to } = alignedReturns(tickers, Number(windowDays));
  const cov = covariance(returns);
  const weights = minVarianceWeights(cov);
  const eq = new Array(tickers.length).fill(1 / tickers.length);
  const annVol = (w) => Math.sqrt(portfolioVariance(w, cov) * TRADING_DAYS);
  const sd = cov.map((row, i) => Math.sqrt(row[i]));
  return {
    tickers,
    windowDays: Number(windowDays),
    from,
    to,
    legs: tickers.map((t, i) => ({ ticker: t, weight: weights[i], annualVolatility: sd[i] * Math.sqrt(TRADING_DAYS) })),
    correlation: cov.map((row, i) => row.map((c, j) => c / (sd[i] * sd[j]))),
    expectedVolatility: annVol(weights),
    equalWeightVolatility: annVol(eq),
  };
}

// findCandidates(portfolio, window): universe stocks least correlated with current holdings.
export async function findCandidates(portfolioId, windowDays = TRADING_DAYS, limit = 6) {
  getPortfolioRow(portfolioId);
  const held = getHoldings(portfolioId).map((h) => h.ticker);
  const base = held.length ? held : ['AAPL', 'JPM', 'XOM'];
  const pool = UNIVERSE.map((u) => u.ticker).filter((t) => !base.includes(t));
  for (const t of [...base, ...pool]) await loadHistory(t);
  const out = [];
  for (const t of pool) {
    try {
      const { returns } = alignedReturns([...base, t], Number(windowDays));
      const cov = covariance(returns);
      const k = base.length;
      const sdT = Math.sqrt(cov[k][k]);
      const avgCorr = base.reduce((s, _, i) => s + cov[i][k] / (Math.sqrt(cov[i][i]) * sdT), 0) / k;
      out.push({ ticker: t, sector: UNIVERSE.find((u) => u.ticker === t).sector, avgCorrelation: avgCorr, annualVolatility: sdT * Math.sqrt(TRADING_DAYS) });
    } catch {
      // skip tickers without enough overlapping data
    }
  }
  out.sort((a, b) => a.avgCorrelation - b.avgCorrelation);
  return { base, basedOnHoldings: held.length > 0, candidates: out.slice(0, limit) };
}

// execute(): buy every leg at its current quote in one transaction, or none of them.
export async function executeHedge({ portfolioId, tickers, amount, windowDays = TRADING_DAYS }, now = new Date()) {
  const plan = await optimize(tickers, windowDays);
  const amountCents = toCents(Number(amount));
  if (!(amountCents > 0)) throw new AppError('Amount must be positive');

  const legs = plan.legs.map((l) => {
    const quote = getQuote(l.ticker, now);
    if (quote.status !== 'OK') throw new AppError(`${quote.status}: no valid quote for ${l.ticker}; hedge not executed`, 422, quote.status);
    return { ...l, price: quote.price, shares: Math.floor((fromCents(amountCents) * l.weight) / quote.price) };
  });
  if (legs.filter((l) => l.shares > 0).length < 2) {
    throw new AppError('At least two legs must receive a positive number of shares; increase the amount');
  }

  try {
    const hedgeId = tx(() => {
      getPortfolioRow(portfolioId);
      const { lastInsertRowid } = q.run(
        `INSERT INTO hedge (portfolio_id, window_days, amount_cents, expected_volatility, status) VALUES (?, ?, ?, ?, 'OPEN')`,
        portfolioId, plan.windowDays, amountCents, plan.expectedVolatility,
      );
      const id = Number(lastInsertRowid);
      for (const l of legs) {
        q.run('INSERT INTO hedge_leg (hedge_id, ticker, weight, shares) VALUES (?, ?, ?, ?)', id, l.ticker, l.weight, l.shares);
        if (l.shares === 0) continue;
        const o = placeOrder({ portfolioId, ticker: l.ticker, side: 'BUY', quantity: l.shares, type: 'MARKET', hedgeId: id }, { now, throwOnReject: true, allowBasket: false });
        settleFill(o.order_id, l.price, now);
      }
      return id;
    });
    log(`UC-6 Hedge #${hedgeId} executed for portfolio #${portfolioId}: ${legs.map((l) => `${l.ticker} ${(l.weight * 100).toFixed(1)}% (${l.shares} sh)`).join(', ')}; expected vol ${(plan.expectedVolatility * 100).toFixed(2)}%`);
    return getHedge(hedgeId);
  } catch (err) {
    if (err instanceof OrderRejected) {
      log(`UC-6 Hedge for portfolio #${portfolioId} rolled back; no legs executed: ${err.message}`, 'WARN');
      throw new AppError(`Hedge rolled back, no legs executed: ${err.message}`, 422, 'REJECTED');
    }
    throw err;
  }
}

// unwind(): sell the hedge's shares together (never more than currently held and unreserved).
export function unwindHedge(hedgeId, now = new Date()) {
  const h = q.get('SELECT * FROM hedge WHERE hedge_id = ?', hedgeId);
  if (!h) throw new AppError(`Hedge ${hedgeId} not found`, 404, 'NOT_FOUND');
  if (h.status !== 'OPEN') throw new AppError(`Hedge ${hedgeId} is already ${h.status}`);
  const legs = q.all('SELECT * FROM hedge_leg WHERE hedge_id = ? AND shares > 0', hedgeId);
  try {
    tx(() => {
      for (const l of legs) {
        const quote = getQuote(l.ticker, now);
        if (quote.status !== 'OK') throw new OrderRejected(`${quote.status}: no valid quote for ${l.ticker}`);
        const holding = q.get('SELECT shares, reserved_shares FROM holding WHERE portfolio_id = ? AND ticker = ?', h.portfolio_id, l.ticker);
        const qty = Math.min(l.shares, holding ? holding.shares - holding.reserved_shares : 0);
        if (qty <= 0) continue;
        const o = placeOrder({ portfolioId: h.portfolio_id, ticker: l.ticker, side: 'SELL', quantity: qty, type: 'MARKET', hedgeId }, { now, throwOnReject: true, allowBasket: false });
        settleFill(o.order_id, quote.price, now);
      }
      q.run(`UPDATE hedge SET status = 'UNWOUND' WHERE hedge_id = ?`, hedgeId);
    });
  } catch (err) {
    if (err instanceof OrderRejected) throw new AppError(`Unwind rolled back: ${err.message}`, 422, 'REJECTED');
    throw err;
  }
  log(`UC-6 Hedge #${hedgeId} unwound`);
  return getHedge(hedgeId);
}

export function getHedge(hedgeId) {
  const h = q.get('SELECT * FROM hedge WHERE hedge_id = ?', hedgeId);
  if (!h) throw new AppError(`Hedge ${hedgeId} not found`, 404, 'NOT_FOUND');
  const legs = q.all('SELECT * FROM hedge_leg WHERE hedge_id = ? ORDER BY weight DESC', hedgeId);
  return {
    hedgeId: h.hedge_id,
    portfolioId: h.portfolio_id,
    status: h.status,
    windowDays: h.window_days,
    amount: fromCents(h.amount_cents),
    expectedVolatility: h.expected_volatility,
    createdAt: h.created_at,
    legs: legs.map((l) => ({ ticker: l.ticker, weight: l.weight, shares: l.shares, lastPrice: getQuote(l.ticker).price })),
  };
}

export const listHedges = (portfolioId) =>
  q.all('SELECT hedge_id FROM hedge WHERE portfolio_id = ? ORDER BY hedge_id DESC', portfolioId).map((r) => getHedge(r.hedge_id));
