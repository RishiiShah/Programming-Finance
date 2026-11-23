// Portfolio concept: cash, reserved cash, holdings, horizon, valuation and suggestions.
import { q } from '../db.js';
import { AppError, fromCents, log, toCents, fmtUsd } from '../util.js';
import { getInvestor } from './investor.js';
import { getQuote, loadHistory } from './stock.js';
import { recommend, validateCostBps } from './strategy.js';
import { UNIVERSE } from '../universe.js';

export function createPortfolio({ investorId, cash, horizonYears, name }) {
  getInvestor(investorId);
  const h = Number(horizonYears);
  if (![1, 2, 5].includes(h)) throw new AppError('horizonYears must be 1, 2 or 5');
  const cents = toCents(Number(cash));
  if (!(cents > 0)) throw new AppError('Starting cash must be positive');
  const label = String(name || '').trim() || `${h}-year portfolio`;
  const { lastInsertRowid } = q.run(
    `INSERT INTO portfolio (investor_id, name, horizon_years, initial_cash_cents, cash_cents) VALUES (?, ?, ?, ?, ?)`,
    investorId, label, h, cents, cents,
  );
  const p = getPortfolioRow(Number(lastInsertRowid));
  log(`UC-2 Portfolio #${p.portfolio_id} "${label}" created for investor #${investorId}: horizon ${h}y, cash ${fmtUsd(fromCents(cents))}`);
  snapshotPortfolio(p.portfolio_id);
  return p;
}

export function getPortfolioRow(portfolioId) {
  const p = q.get('SELECT * FROM portfolio WHERE portfolio_id = ?', portfolioId);
  if (!p) throw new AppError(`Portfolio ${portfolioId} not found`, 404, 'NOT_FOUND');
  return p;
}

export const listPortfolios = (investorId) =>
  q.all('SELECT * FROM portfolio WHERE investor_id = ? ORDER BY portfolio_id', investorId);

export const getHoldings = (portfolioId) =>
  q.all('SELECT * FROM holding WHERE portfolio_id = ? AND shares > 0 ORDER BY ticker', portfolioId);

// getValue() + getPerformance(): cash + sum(shares × latest valid price), return vs initial cash.
export function getSummary(portfolioId, now = new Date()) {
  const p = getPortfolioRow(portfolioId);
  let marketValue = 0;
  let unrealized = 0;
  let unpriced = 0;
  const holdings = getHoldings(portfolioId).map((h) => {
    const quote = getQuote(h.ticker, now);
    const price = quote.price;
    const value = price != null ? h.shares * price : null;
    if (value != null) {
      marketValue += value;
      unrealized += (price - h.avg_cost) * h.shares;
    } else {
      unpriced++;
    }
    const stock = q.get('SELECT company_name, sector, source FROM stock WHERE ticker = ?', h.ticker);
    return {
      ticker: h.ticker,
      companyName: stock?.company_name,
      sector: stock?.sector,
      shares: h.shares,
      reservedShares: h.reserved_shares,
      avgCost: h.avg_cost,
      lastPrice: price,
      quoteStatus: quote.status,
      quoteAsOf: quote.asOf,
      marketState: quote.marketState ?? null,
      source: quote.source ?? stock?.source,
      underlyingSource: quote.underlyingSource ?? stock?.source,
      prevClose: quote.prevClose ?? null,
      changePct: quote.changePct ?? null,
      dayHigh: quote.dayHigh ?? null,
      dayLow: quote.dayLow ?? null,
      marketValue: value,
      unrealizedPnl: price != null ? (price - h.avg_cost) * h.shares : null,
    };
  });
  const cash = fromCents(p.cash_cents);
  const reservedCash = fromCents(p.reserved_cash_cents);
  const initial = fromCents(p.initial_cash_cents);
  const totalEquity = cash + marketValue;
  const priced = holdings.filter(h => h.quoteStatus === 'OK' && h.unrealizedPnl != null);
  const winners = priced.filter(h => h.unrealizedPnl > 0).sort((a, b) => b.unrealizedPnl - a.unrealizedPnl);
  const losers = priced.filter(h => h.unrealizedPnl < 0).sort((a, b) => a.unrealizedPnl - b.unrealizedPnl);
  const staleHoldings = holdings.filter(h => h.quoteStatus !== 'OK').length;
  const totalPnl = totalEquity - initial;
  const performanceSummary = `${staleHoldings ? 'Estimated ' : ''}portfolio ${totalPnl < 0 ? 'loss' : 'gain'} ${fmtUsd(Math.abs(totalPnl))} ` +
    `(${(100 * (totalEquity / initial - 1)).toFixed(2)}%). ` +
    `${winners.length} winner(s), ${losers.length} loser(s). ` +
    (winners[0] ? `Top winner ${winners[0].ticker}: ${fmtUsd(winners[0].unrealizedPnl)}. ` : '') +
    (losers[0] ? `Top loser ${losers[0].ticker}: ${fmtUsd(losers[0].unrealizedPnl)}. ` : '') +
    (staleHoldings ? `${staleHoldings} position(s) have stale or missing quotes; rankings exclude them.` : '');
  return {
    portfolioId: p.portfolio_id,
    investorId: p.investor_id,
    name: p.name,
    horizonYears: p.horizon_years,
    createdAt: p.created_at,
    initialCash: initial,
    cash,
    reservedCash,
    availableCash: cash - reservedCash,
    marketValue,
    totalEquity,
    totalReturn: totalEquity / initial - 1,
    realizedPnl: fromCents(p.realized_pnl_cents),
    unrealizedPnl: unrealized,
    totalPnl,
    staleHoldings,
    performance: { summary: performanceSummary.trim(), winners: winners.map(h => h.ticker), losers: losers.map(h => h.ticker) },
    unpricedHoldings: unpriced,
    dataSources: [...new Set(holdings.map((h) => h.source).filter(Boolean))],
    holdings,
  };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]);
      } catch (err) {
        out[i] = { error: err.message };
      }
    }
  });
  await Promise.all(workers);
  return out;
}

// suggestStocks(n=20): rank the universe by the best strategy's risk-adjusted backtest
// for this portfolio's horizon, then diversify with a per-sector cap.
export async function suggestStocks(portfolioId, n = 20) {
  const costBps = validateCostBps();
  const p = getPortfolioRow(portfolioId);
  const inv = getInvestor(p.investor_id);
  await mapLimit(UNIVERSE, 6, (u) => loadHistory(u.ticker));
  const recs = await mapLimit(UNIVERSE, 4, (u) => recommend(u.ticker, p.horizon_years, inv.risk_tolerance));

  const scored = recs
    .map((r, i) => ({ u: UNIVERSE[i], r }))
    .filter(({ r }) => r && !r.error && r.best)
    .sort((a, b) => b.r.best.score - a.r.best.score);

  const sectors = new Set(UNIVERSE.map((u) => u.sector)).size;
  const cap = Math.max(2, Math.ceil(n / sectors));
  const perSector = {};
  const picks = [];
  for (const { u, r } of scored) {
    if (picks.length >= n) break;
    if ((perSector[u.sector] ?? 0) >= cap) continue;
    perSector[u.sector] = (perSector[u.sector] ?? 0) + 1;
    picks.push({
      rank: picks.length + 1,
      ticker: u.ticker,
      companyName: r.companyName,
      sector: u.sector,
      source: r.source,
      strategy: r.best.strategy,
      strategyName: r.best.name,
      frequency: r.best.frequency,
      score: r.best.score,
      medianReturn: r.best.summary.medianReturn,
      worstReturn: r.best.summary.worstReturn,
      medianSharpe: r.best.summary.medianSharpe,
      worstDrawdown: r.best.summary.worstDrawdown,
      windowCount: r.best.summary.windowCount,
      currentSignal: r.currentSignal,
      lastPrice: getQuote(u.ticker).price,
    });
  }
  log(`UC-3 Suggested ${picks.length} stocks across ${Object.keys(perSector).length} sectors for portfolio #${portfolioId} (${p.horizon_years}y, ${inv.risk_tolerance})`);
  return { portfolioId, horizonYears: p.horizon_years, riskTolerance: inv.risk_tolerance, costBps, sectorCap: cap, suggestions: picks };
}

// ---------------------------------------------------------------------------
// Equity history. A snapshot is a valuation at one instant: cash + shares × quote.
// Recorded on creation, after every trade, and (throttled) by the engine, so the
// dashboard can draw the equity line. Snapshots are display-only: balances always
// come from portfolio/holding, never from this table.
// ---------------------------------------------------------------------------

export const SNAPSHOT_MIN_INTERVAL_MS = 60_000;

export function snapshotPortfolio(portfolioId, now = new Date(), { minIntervalMs = 0 } = {}) {
  const p = getPortfolioRow(portfolioId);
  if (minIntervalMs > 0) {
    const last = q.get('SELECT at FROM portfolio_snapshot WHERE portfolio_id = ? ORDER BY at DESC LIMIT 1', portfolioId);
    if (last && now.getTime() - Date.parse(last.at) < minIntervalMs) return null;
  }
  let marketValue = 0;
  for (const h of getHoldings(portfolioId)) {
    const quote = getQuote(h.ticker, now);
    if (quote.price != null) marketValue += h.shares * quote.price;
  }
  const cash = fromCents(p.cash_cents);
  const equity = cash + marketValue;
  const at = now.toISOString();
  q.run(
    `INSERT OR REPLACE INTO portfolio_snapshot (portfolio_id, at, cash_cents, market_value_cents, equity_cents)
     VALUES (?, ?, ?, ?, ?)`,
    portfolioId, at, p.cash_cents, Math.round(marketValue * 100), Math.round(equity * 100),
  );
  return { at, cash, marketValue, equity };
}

// Called once per engine cycle; the interval keeps the table small on a long-running server.
export function snapshotAll(now = new Date(), minIntervalMs = SNAPSHOT_MIN_INTERVAL_MS) {
  for (const { portfolio_id } of q.all('SELECT portfolio_id FROM portfolio ORDER BY portfolio_id')) {
    snapshotPortfolio(portfolio_id, now, { minIntervalMs });
  }
}

export function getHistory(portfolioId, limit = 300) {
  getPortfolioRow(portfolioId);
  return q.all(
    `SELECT at, cash_cents, market_value_cents, equity_cents
     FROM portfolio_snapshot WHERE portfolio_id = ? ORDER BY at DESC LIMIT ?`,
    portfolioId, Math.max(2, Number(limit) || 300),
  )
    .reverse()
    .map((r) => ({
      at: r.at,
      cash: fromCents(r.cash_cents),
      marketValue: fromCents(r.market_value_cents),
      equity: fromCents(r.equity_cents),
    }));
}
