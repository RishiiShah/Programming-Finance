// Trading Strategy concept: indicator-based entry/exit rules, multi-window backtests
// over the full history, and a risk-adjusted recommendation of rules + check frequency.
import { sma, rsi, macd, bollinger } from './indicators.js';
import { getBars, loadHistory, getStock } from './stock.js';
import { median, normalizeTicker, AppError } from '../util.js';

const TRADING_DAYS = 252;
const WARMUP = 200; // bars reserved before each window so SMA(200) is defined
export const FREQUENCIES = { DAILY: 1, WEEKLY: 5, MONTHLY: 21 };
const RISK_PENALTY = { LOW: 2.0, MEDIUM: 1.0, HIGH: 0.5 };

export const STRATEGIES = {
  SMA_CROSS: {
    name: 'SMA 50/200 trend',
    rules: 'Enter long when SMA(50) > SMA(200); exit when SMA(50) < SMA(200).',
    prepare: (c) => ({ f: sma(c, 50), s: sma(c, 200) }),
    signal: (x, i) => (x.f[i] == null || x.s[i] == null ? 'HOLD' : x.f[i] > x.s[i] ? 'BUY' : 'SELL'),
  },
  RSI_REVERSION: {
    name: 'RSI mean reversion',
    rules: 'Enter long when RSI(14) < 30 (oversold); exit when RSI(14) > 70 (overbought).',
    prepare: (c) => ({ r: rsi(c, 14) }),
    signal: (x, i) => (x.r[i] == null ? 'HOLD' : x.r[i] < 30 ? 'BUY' : x.r[i] > 70 ? 'SELL' : 'HOLD'),
  },
  MACD_CROSS: {
    name: 'MACD signal-line',
    rules: 'Enter long when MACD(12,26) is above its 9-period signal line; exit when below.',
    prepare: (c) => macd(c),
    signal: (x, i) => (x.signal[i] == null ? 'HOLD' : x.macd[i] > x.signal[i] ? 'BUY' : 'SELL'),
  },
  BOLLINGER_REVERSION: {
    name: 'Bollinger reversion',
    rules: 'Enter long when close < lower band (20, 2σ); exit when close > middle band.',
    prepare: (c) => ({ ...bollinger(c, 20, 2), c }),
    signal: (x, i) => (x.lower[i] == null ? 'HOLD' : x.c[i] < x.lower[i] ? 'BUY' : x.c[i] > x.mid[i] ? 'SELL' : 'HOLD'),
  },
  BUY_HOLD: {
    name: 'Buy & hold (baseline)',
    rules: 'Buy at the start of the window and hold to the end.',
    prepare: () => ({}),
    signal: () => 'BUY',
  },
};

function windowMetrics(equity, trades) {
  let peak = equity[0];
  let maxDd = 0;
  const rets = [];
  for (let i = 0; i < equity.length; i++) {
    peak = Math.max(peak, equity[i]);
    maxDd = Math.min(maxDd, equity[i] / peak - 1);
    if (i > 0) rets.push(equity[i] / equity[i - 1] - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length || 1));
  return {
    totalReturn: equity.at(-1) / equity[0] - 1,
    maxDrawdown: maxDd,
    sharpe: sd > 0 ? (mean / sd) * Math.sqrt(TRADING_DAYS) : 0,
    trades,
  };
}

// Splits the history into non-overlapping, horizon-length windows (most recent first),
// each preceded by at least WARMUP bars. Signals are checked on the chosen cadence at a
// bar's close and executed at the next bar's open, so no decision uses future prices.
export function backtestBars(bars, strategyKey, horizonYears, frequency = 'DAILY') {
  const strat = STRATEGIES[strategyKey];
  if (!strat) throw new AppError(`Unknown strategy ${strategyKey}`);
  const step = FREQUENCIES[frequency];
  if (!step) throw new AppError(`Unknown frequency ${frequency}`);
  const close = bars.map((b) => b.close);
  const open = bars.map((b) => b.open);
  const ind = strat.prepare(close);
  const len = horizonYears * TRADING_DAYS;
  const windows = [];

  for (let end = bars.length - 1; end - len + 1 >= WARMUP; end -= len) {
    const start = end - len + 1;
    let cash = 1;
    let shares = 0;
    let trades = 0;
    let pending = null;
    const equity = [];
    for (let i = start; i <= end; i++) {
      if (pending === 'BUY' && shares === 0) {
        shares = cash / open[i];
        cash = 0;
        trades++;
      } else if (pending === 'SELL' && shares > 0) {
        cash = shares * open[i];
        shares = 0;
        trades++;
      }
      pending = null;
      equity.push(cash + shares * close[i]);
      if ((i - start) % step === 0 && i < end) {
        const s = strat.signal(ind, i);
        if (s === 'BUY' && shares === 0) pending = 'BUY';
        else if (s === 'SELL' && shares > 0) pending = 'SELL';
      }
    }
    windows.push({ from: bars[start].date, to: bars[end].date, ...windowMetrics(equity, trades) });
  }
  windows.reverse(); // chronological order for display

  const pick = (k) => windows.map((w) => w[k]);
  return {
    strategy: strategyKey,
    name: strat.name,
    rules: strat.rules,
    horizonYears,
    frequency,
    windows,
    summary: windows.length
      ? {
          windowCount: windows.length,
          medianReturn: median(pick('totalReturn')),
          worstReturn: Math.min(...pick('totalReturn')),
          bestReturn: Math.max(...pick('totalReturn')),
          medianSharpe: median(pick('sharpe')),
          medianDrawdown: median(pick('maxDrawdown')),
          worstDrawdown: Math.min(...pick('maxDrawdown')),
          avgTrades: pick('trades').reduce((a, b) => a + b, 0) / windows.length,
        }
      : null,
  };
}

// Higher is better: consistent risk-adjusted return, penalised by worst-window drawdown
// in proportion to how risk-averse the investor is.
export function scoreResult(summary, riskTolerance = 'MEDIUM') {
  if (!summary) return -Infinity;
  return summary.medianSharpe + RISK_PENALTY[riskTolerance] * summary.worstDrawdown;
}

export function recommendFromBars(bars, horizonYears, riskTolerance = 'MEDIUM') {
  const results = [];
  for (const key of Object.keys(STRATEGIES)) {
    const freqs = key === 'BUY_HOLD' ? ['DAILY'] : Object.keys(FREQUENCIES);
    for (const f of freqs) {
      const r = backtestBars(bars, key, horizonYears, f);
      if (r.summary) results.push({ ...r, score: scoreResult(r.summary, riskTolerance) });
    }
  }
  results.sort((a, b) => b.score - a.score);
  const best = results[0] ?? null;
  const close = bars.map((b) => b.close);
  const currentSignals = Object.fromEntries(
    Object.entries(STRATEGIES).map(([k, s]) => [k, s.signal(s.prepare(close), close.length - 1)]),
  );
  return {
    horizonYears,
    riskTolerance,
    historyFrom: bars[0]?.date,
    historyTo: bars.at(-1)?.date,
    bars: bars.length,
    best,
    currentSignal: best ? currentSignals[best.strategy] : 'NO_DATA',
    currentSignals,
    ranking: results.map(({ windows, ...rest }) => rest),
  };
}

const cache = new Map();

export async function recommend(rawTicker, horizonYears, riskTolerance = 'MEDIUM') {
  const ticker = normalizeTicker(rawTicker);
  if (![1, 2, 5].includes(Number(horizonYears))) throw new AppError('horizonYears must be 1, 2 or 5');
  await loadHistory(ticker);
  const bars = getBars(ticker);
  const key = `${ticker}|${horizonYears}|${riskTolerance}|${bars.at(-1)?.date}|${bars.length}`;
  if (cache.has(key)) return cache.get(key);
  if (bars.length < WARMUP + horizonYears * TRADING_DAYS) {
    throw new AppError(`NO_DATA: ${ticker} has only ${bars.length} bars, not enough for a ${horizonYears}-year window`, 422, 'NO_DATA');
  }
  const stock = getStock(ticker);
  const result = { ticker, companyName: stock.company_name, sector: stock.sector, source: stock.source, ...recommendFromBars(bars, Number(horizonYears), riskTolerance) };
  cache.set(key, result);
  return result;
}
