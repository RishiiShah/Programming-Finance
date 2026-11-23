// Portfolio risk (Report #2, Part B): beta/alpha versus a benchmark, annualized
// volatility, Sharpe, Sortino, Calmar, drawdown, VaR/CVaR, concentration, sector
// weights, a pairwise correlation matrix, portfolio heat and a stress test.
import { AppError, normalizeTicker } from '../util.js';
import { getBars, loadHistory } from './stock.js';
import { refreshPortfolioQuotes } from './live.js';
import { getSummary } from './portfolio.js';
import { atr } from './indicators.js';
import * as stats from './stats.js';
import { analyticsConfig } from './analytics.js';
import { UNIVERSE } from '../universe.js';

export const riskConfig = {
  window: Number(process.env.RISK_WINDOW_DAYS || 252),
  benchmark: (process.env.BENCHMARK || 'SPY').toUpperCase(),
  heatWarning: 0.06,
  stressShock: -0.1,
  minimumObservations: 60,
};

function logReturns(series) {
  const out = [];
  for (let i = 1; i < series.length; i++) out.push(Math.log(series[i] / series[i - 1]));
  return out;
}

function benchmarkMaps(ticker) {
  const bars = getBars(ticker);
  return { bars, map: new Map(bars.map((b) => [b.date, b.close])) };
}

export async function portfolioRisk(rawPortfolioId, opts = {}) {
  const portfolioId = Number(rawPortfolioId);
  if (!Number.isFinite(portfolioId)) throw new AppError('Invalid portfolio id');
  const windowDays = Math.max(60, Number(opts.window || riskConfig.window));
  const benchTicker = normalizeTicker(opts.bench || riskConfig.benchmark);
  await refreshPortfolioQuotes(portfolioId);
  const summary = getSummary(portfolioId);
  const priced = summary.holdings.filter((h) => h.lastPrice != null && h.marketValue != null);

  const base = {
    portfolioId,
    name: summary.name,
    windowDays,
    benchmark: benchTicker,
    cash: summary.cash,
    marketValue: summary.marketValue,
    totalEquity: summary.totalEquity,
    positions: priced.length,
    missingTickers: summary.holdings.filter((h) => h.lastPrice == null).map((h) => h.ticker),
    available: false,
    cashOnly: priced.length === 0,
    note: null,
    from: null,
    to: null,
    observations: 0,
    beta: null,
    alpha: null,
    volatility: null,
    sharpe: null,
    sortino: null,
    calmar: null,
    maxDrawdown: null,
    var95: null,
    cvar95: null,
    benchmarkReturn: null,
    portfolioReturn: null,
    excessReturn: null,
    concentration: { hhi: null, effectiveN: null },
    sectorWeights: [],
    correlation: { tickers: [], matrix: [] },
    heat: { value: null, warning: false, positions: [] },
    stressTest: { spyShock: riskConfig.stressShock, beta: null, marketValue: summary.marketValue, estimatedLoss: null, estimatedLossPctEquity: null },
  };

  if (summary.totalEquity <= 0) {
    return { ...base, note: 'The portfolio has no equity to analyse.' };
  }
  if (!priced.length) {
    return {
      ...base,
      available: true,
      note: 'Cash-only portfolio: beta, volatility, VaR and heat are zero by construction.',
      beta: 0,
      alpha: 0,
      volatility: 0,
      sharpe: 0,
      sortino: 0,
      calmar: 0,
      maxDrawdown: 0,
      var95: 0,
      cvar95: 0,
      benchmarkReturn: null,
      portfolioReturn: 0,
      excessReturn: null,
      concentration: { hhi: null, effectiveN: null },
      heat: { value: 0, warning: false, positions: [] },
      stressTest: { ...base.stressTest, beta: 0, estimatedLoss: 0, estimatedLossPctEquity: 0 },
    };
  }

  for (const h of priced) await loadHistory(h.ticker);
  const maps = new Map(priced.map((h) => [h.ticker, new Map(getBars(h.ticker).map((b) => [b.date, b.close]))]));
  let bench;
  try {
    await loadHistory(benchTicker);
    bench = benchmarkMaps(benchTicker);
  } catch {
    bench = { bars: [], map: new Map() };
  }

  const dates = [...maps.get(priced[0].ticker).keys()]
    .filter((d) => priced.every((h) => maps.get(h.ticker).has(d)))
    .sort()
    .slice(-(windowDays + 1));

  if (dates.length < 2) {
    return { ...base, note: 'No common price dates for the current holdings.' };
  }

  const equity = dates.map((d) => summary.cash + priced.reduce((s, h) => s + h.shares * maps.get(h.ticker).get(d), 0));
  const rets = logReturns(equity);
  const benchRets = bench.map.size
    ? dates.slice(1).map((d, i) => {
        const prev = bench.map.get(dates[i]);
        const cur = bench.map.get(d);
        return prev && cur ? Math.log(cur / prev) : null;
      })
    : [];
  const benchAligned = benchRets.every((r) => r != null) ? benchRets : null;

  const bta = benchAligned ? stats.beta(rets, benchAligned) : null;
  const rfDaily = analyticsConfig.riskFreeRate / stats.TRADING_DAYS;
  const alpha = bta != null && benchAligned
    ? (stats.mean(rets) - rfDaily - bta * (stats.mean(benchAligned) - rfDaily)) * stats.TRADING_DAYS
    : null;
  const dd = stats.maxDrawdownFromEquity(equity);
  const days = Math.max(1, (Date.parse(dates.at(-1)) - Date.parse(dates[0])) / 86_400_000);
  const growth = equity.at(-1) / equity[0] - 1;
  const cagr = Math.pow(1 + growth, 365.25 / days) - 1;
  const { var95, cvar95 } = stats.varCvar(rets);
  const benchReturn = bench.map.size ? bench.map.get(dates.at(-1)) / bench.map.get(dates[0]) - 1 : null;
  const portReturn = growth;
  const weights = priced.map((h) => h.marketValue / summary.totalEquity);
  const conc = stats.concentration(priced.map((h) => h.marketValue));

  const sectorTotals = new Map();
  for (const h of priced) {
    sectorTotals.set(h.sector ?? 'Unknown', (sectorTotals.get(h.sector ?? 'Unknown') ?? 0) + h.marketValue);
  }
  const sectorWeights = [...sectorTotals.entries()]
    .map(([sector, value]) => ({ sector, marketValue: value, weight: value / summary.totalEquity }))
    .sort((a, b) => b.weight - a.weight);

  const tickers = priced.map((h) => h.ticker);
  const matrix = tickers.map((a) => tickers.map((b) => (a === b ? 1 : 0)));
  for (let i = 0; i < tickers.length; i++) {
    for (let j = i + 1; j < tickers.length; j++) {
      const ma = maps.get(tickers[i]);
      const mb = maps.get(tickers[j]);
      const common = dates.filter((d) => ma.has(d) && mb.has(d)).slice(-(windowDays + 1));
      if (common.length < 3) continue;
      const ra = logReturns(common.map((d) => ma.get(d)));
      const rb = logReturns(common.map((d) => mb.get(d)));
      const c = stats.correlation(ra, rb);
      matrix[i][j] = c;
      matrix[j][i] = c;
    }
  }

  const heatPositions = [];
  for (const h of priced) {
    const bars = getBars(h.ticker);
    const a = atr(bars, 14).at(-1);
    heatPositions.push({ ticker: h.ticker, shares: h.shares, atr: a, riskValue: a != null ? h.shares * 2 * a : null });
  }
  const heatValue = heatPositions.reduce((s, p) => s + (p.riskValue ?? 0), 0) / summary.totalEquity;

  return {
    ...base,
    available: rets.length >= riskConfig.minimumObservations,
    note: rets.length >= riskConfig.minimumObservations ? null : `Only ${rets.length} overlapping returns; metrics need at least ${riskConfig.minimumObservations}.`,
    from: dates[0],
    to: dates.at(-1),
    observations: rets.length,
    beta: bta,
    alpha,
    volatility: stats.annualizedVolatility(rets),
    sharpe: stats.sharpeRatio(rets, analyticsConfig.riskFreeRate),
    sortino: stats.sortinoRatio(rets, analyticsConfig.riskFreeRate),
    calmar: stats.calmarRatio(rets, dd),
    maxDrawdown: dd,
    var95,
    cvar95,
    benchmarkReturn: benchReturn,
    portfolioReturn: portReturn,
    excessReturn: benchReturn == null ? null : portReturn - benchReturn,
    concentration: conc,
    sectorWeights,
    correlation: { tickers, matrix },
    heat: { value: heatValue, warning: heatValue > riskConfig.heatWarning, positions: heatPositions },
    stressTest: {
      spyShock: riskConfig.stressShock,
      beta: bta,
      marketValue: summary.marketValue,
      estimatedLoss: bta == null ? null : riskConfig.stressShock * bta * summary.marketValue,
      estimatedLossPctEquity: bta == null ? null : (riskConfig.stressShock * bta * summary.marketValue) / summary.totalEquity,
    },
    weights: Object.fromEntries(tickers.map((t, i) => [t, weights[i]])),
  };
}

// Pure helpers kept separate so the stress and heat formulas can be tested directly.
export function stressLoss(beta, marketValue, shock = riskConfig.stressShock) {
  if (beta == null || !Number.isFinite(marketValue)) return null;
  return shock * beta * marketValue;
}

export function portfolioHeat(positions, equity) {
  if (!equity || equity <= 0) return null;
  return positions.reduce((s, p) => s + (p.atr != null ? p.shares * 2 * p.atr : 0), 0) / equity;
}

// Direct sector price shocks are separate from the historical benchmark-beta scenario.
export function sectorStress(summary, sectorShocks = {}) {
  const sectors = new Set([...UNIVERSE.map(s => s.sector), ...summary.holdings.map(h => h.sector ?? 'Unknown')]);
  if (!sectorShocks || typeof sectorShocks !== 'object' || Array.isArray(sectorShocks)) {
    throw new AppError('sectorShocks must be an object mapping sector names to decimal price changes');
  }
  for (const [sector, shock] of Object.entries(sectorShocks)) {
    if (!sectors.has(sector)) throw new AppError(`Unknown sector: ${sector}`);
    if (typeof shock !== 'number' || !Number.isFinite(shock) || shock < -1 || shock > 1) {
      throw new AppError('Each sector shock must be a number between -1 and 1 (-100% to +100%)');
    }
  }
  const positions = summary.holdings.map(h => {
    const sector = h.sector ?? 'Unknown';
    const shock = Object.hasOwn(sectorShocks, sector) ? sectorShocks[sector] : 0;
    const pnl = h.marketValue == null ? null : h.marketValue * shock;
    return { ticker: h.ticker, sector, shock, quoteStatus: h.quoteStatus,
      marketValue: h.marketValue, estimatedPnl: pnl,
      projectedValue: pnl == null ? null : h.marketValue + pnl };
  });
  const missingTickers = positions.filter(p => p.marketValue == null).map(p => p.ticker);
  const staleTickers = positions.filter(p => p.marketValue != null && p.quoteStatus !== 'OK').map(p => p.ticker);
  const pnl = missingTickers.length ? null : positions.reduce((sum, p) => sum + p.estimatedPnl, 0);
  return {
    portfolioId: summary.portfolioId, sectorShocks: { ...sectorShocks },
    available: !missingTickers.length && !staleTickers.length,
    cash: summary.cash, equity: summary.totalEquity,
    estimatedPnl: pnl, projectedEquity: pnl == null ? null : summary.totalEquity + pnl,
    changePctEquity: pnl == null || summary.totalEquity <= 0 ? null : pnl / summary.totalEquity,
    missingTickers, staleTickers, positions,
    note: 'Direct price-shock estimate. Cash is unchanged; unspecified sectors have zero shock. This scenario does not change holdings, quotes or orders.',
  };
}

export async function portfolioSectorStress(portfolioId, sectorShocks) {
  await refreshPortfolioQuotes(portfolioId);
  return sectorStress(getSummary(portfolioId), sectorShocks);
}
