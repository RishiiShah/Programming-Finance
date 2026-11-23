// Shared statistics for analytics, portfolio risk and the hedge optimizer.
// Returns are daily log returns unless a function says otherwise. Every function
// tolerates short samples by returning null instead of inventing a number.
import { AppError } from '../util.js';
import { getBars } from './stock.js';

export const TRADING_DAYS = 252;

export function mean(xs) {
  if (!xs?.length) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

// Sample variance (n - 1), matching the covariance helpers used by the hedge.
export function variance(xs) {
  if (!xs || xs.length < 2) return null;
  const m = mean(xs);
  return xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1);
}

export const stdev = (xs) => {
  const v = variance(xs);
  return v == null ? null : Math.sqrt(v);
};

export function covarianceMatrix(returns) {
  if (!returns.length || !returns[0].length) return [];
  const k = returns.length;
  const n = returns[0].length;
  const means = returns.map((r) => mean(r));
  const cov = Array.from({ length: k }, () => new Array(k).fill(0));
  for (let a = 0; a < k; a++) {
    for (let b = a; b < k; b++) {
      let s = 0;
      for (let t = 0; t < n; t++) s += (returns[a][t] - means[a]) * (returns[b][t] - means[b]);
      cov[a][b] = cov[b][a] = n > 1 ? s / (n - 1) : 0;
    }
  }
  return cov;
}

// Align closes on common trading dates and return daily log returns over the most
// recent window. Throws NO_DATA when the overlap is too short, so callers can show
// "benchmark unavailable" instead of a fabricated number.
export function alignedReturns(tickers, windowDays = TRADING_DAYS) {
  const window = Math.max(2, Number(windowDays) || TRADING_DAYS);
  const from = new Date(Date.now() - Math.ceil(window * 1.6 + 30) * 86_400_000).toISOString().slice(0, 10);
  const series = tickers.map((t) => new Map(getBars(t, { from }).map((b) => [b.date, b.close])));
  const dates = [...series[0].keys()].filter((d) => series.every((s) => s.has(d))).sort().slice(-(window + 1));
  if (dates.length < Math.min(60, window + 1)) {
    throw new AppError('NO_DATA: not enough overlapping history for these tickers', 422, 'NO_DATA');
  }
  return {
    from: dates[0],
    to: dates.at(-1),
    dates,
    returns: series.map((s) => dates.slice(1).map((d, i) => Math.log(s.get(d) / s.get(dates[i])))),
  };
}

export function beta(assetReturns, benchReturns) {
  const n = Math.min(assetReturns?.length ?? 0, benchReturns?.length ?? 0);
  if (n < 2) return null;
  const a = assetReturns.slice(-n);
  const b = benchReturns.slice(-n);
  const ma = mean(a);
  const mb = mean(b);
  let cov = 0;
  let varB = 0;
  for (let i = 0; i < n; i++) {
    cov += (a[i] - ma) * (b[i] - mb);
    varB += (b[i] - mb) ** 2;
  }
  return varB > 0 ? cov / varB : null;
}

export function correlation(a, b) {
  const n = Math.min(a?.length ?? 0, b?.length ?? 0);
  if (n < 2) return null;
  const x = a.slice(-n);
  const y = b.slice(-n);
  const mx = mean(x);
  const my = mean(y);
  let cov = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i++) {
    cov += (x[i] - mx) * (y[i] - my);
    vx += (x[i] - mx) ** 2;
    vy += (y[i] - my) ** 2;
  }
  return vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null;
}

// Linear-interpolated percentile. `p` is 0..100.
export function percentile(xs, p) {
  if (!xs?.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = Math.min(Math.max(p, 0), 100) / 100 * (s.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

// Compounded equity curve from daily returns; returns the drawdown as a negative fraction.
export function maxDrawdown(returns) {
  if (!returns?.length) return null;
  let equity = 1;
  let peak = 1;
  let dd = 0;
  for (const r of returns) {
    equity *= 1 + r;
    peak = Math.max(peak, equity);
    dd = Math.min(dd, equity / peak - 1);
  }
  return dd;
}

export function maxDrawdownFromEquity(equity) {
  if (!equity?.length) return null;
  let peak = equity[0];
  let dd = 0;
  for (const e of equity) {
    peak = Math.max(peak, e);
    dd = Math.min(dd, e / peak - 1);
  }
  return dd;
}

export function annualizedVolatility(returns, periods = TRADING_DAYS) {
  const sd = stdev(returns);
  return sd == null ? null : sd * Math.sqrt(periods);
}

export function sharpeRatio(returns, riskFreeRate = 0, periods = TRADING_DAYS) {
  if (!returns?.length) return null;
  const rfDaily = riskFreeRate / periods;
  const excess = returns.map((r) => r - rfDaily);
  const sd = stdev(excess);
  const m = mean(excess);
  return sd && sd > 0 ? (m / sd) * Math.sqrt(periods) : null;
}

export function downsideDeviation(returns, riskFreeRate = 0, periods = TRADING_DAYS) {
  if (!returns?.length) return null;
  const rfDaily = riskFreeRate / periods;
  const downside = returns.map((r) => Math.min(r - rfDaily, 0));
  const sd = Math.sqrt(downside.reduce((a, r) => a + r * r, 0) / downside.length);
  return sd;
}

export function sortinoRatio(returns, riskFreeRate = 0, periods = TRADING_DAYS) {
  if (!returns?.length) return null;
  const rfDaily = riskFreeRate / periods;
  const m = mean(returns) - rfDaily;
  const dd = downsideDeviation(returns, riskFreeRate, periods);
  return dd && dd > 0 ? (m / dd) * Math.sqrt(periods) : null;
}

export function cagr(returns, periods = TRADING_DAYS) {
  if (!returns?.length) return null;
  const total = returns.reduce((a, r) => a + Math.log(1 + r), 0);
  return Math.exp((total / returns.length) * periods) - 1;
}

export function calmarRatio(returns, drawdown, periods = TRADING_DAYS) {
  if (drawdown == null || drawdown >= 0) return null;
  const growth = cagr(returns, periods);
  return growth == null ? null : growth / Math.abs(drawdown);
}

// Positive loss fractions: VaR95 is the 5th-percentile loss, CVaR95 the mean loss beyond it.
export function varCvar(returns, level = 0.95) {
  if (!returns?.length) return { var95: null, cvar95: null };
  const losses = returns.map((r) => -r).sort((a, b) => a - b);
  const idx = Math.min(losses.length - 1, Math.floor((1 - level) * losses.length));
  const var95 = Math.max(0, percentile(losses, (1 - level) * 100));
  const tail = losses.slice(0, idx + 1).filter((l) => l >= var95);
  const cvar95 = tail.length ? Math.max(0, mean(tail)) : var95;
  return { var95, cvar95 };
}

// Herfindahl-Hirschman concentration over non-negative weights.
export function concentration(weights) {
  const ws = weights.filter((w) => Number.isFinite(w) && w > 0);
  if (!ws.length) return { hhi: null, effectiveN: null };
  const total = ws.reduce((a, b) => a + b, 0);
  const hhi = ws.reduce((a, w) => a + (w / total) ** 2, 0);
  return { hhi, effectiveN: hhi > 0 ? 1 / hhi : null };
}
