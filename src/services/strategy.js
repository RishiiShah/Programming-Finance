// Trading Strategy concept: indicator-based entry/exit rules, multi-window backtests
// over the full history, and a risk-adjusted recommendation of rules + check frequency.
import { sma, ema, rsi, macd, bollinger, donchian, adx, stochastic, vwap, obv, roc, atr } from './indicators.js';
import { createHash } from 'node:crypto';
import { getBars, loadHistory, getStock } from './stock.js';
import { median, normalizeTicker, AppError } from '../util.js';

const TRADING_DAYS = 252;
const WARMUP = 200; // bars reserved before each window so SMA(200) is defined
export const FREQUENCIES = { DAILY: 1, WEEKLY: 5, MONTHLY: 21 };
const RISK_PENALTY = { LOW: 2.0, MEDIUM: 1.0, HIGH: 0.5 };
export const strategyConfig = { costBps: Number(process.env.BACKTEST_COST_BPS || 0) };

export function validateCostBps(value = strategyConfig.costBps) {
  const cost = Number(value);
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '' || !Number.isFinite(cost) || cost < 0 || cost > 1000) {
    throw new AppError('costBps must be between 0 and 1000 basis points per executed side');
  }
  return cost;
}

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
  EMA_TREND: {
    name: 'EMA 20/50 trend',
    rules: 'Enter when EMA(20) is above EMA(50); exit when it is below. Equal averages hold.',
    prepare: c => ({ fast: ema(c, 20), slow: ema(c, 50) }),
    signal: (x, i) => x.slow[i] == null ? 'HOLD' : x.fast[i] > x.slow[i] ? 'BUY' : x.fast[i] < x.slow[i] ? 'SELL' : 'HOLD',
  },
  DONCHIAN_BREAKOUT: {
    name: 'Donchian 20/10 breakout',
    rules: 'Enter above the prior 20-bar high; exit below the prior 10-bar low. The current bar is excluded from both channels.',
    prepare: (c, bars) => ({ close: c, entry: donchian(bars, 20).high, exit: donchian(bars, 10).low }),
    signal: (x, i) => i < 20 ? 'HOLD' : x.close[i] > x.entry[i - 1] ? 'BUY' : x.close[i] < x.exit[i - 1] ? 'SELL' : 'HOLD',
  },
  RSI_TREND: {
    name: 'RSI trend pullback',
    rules: 'Enter when close is above SMA(200) and RSI(14) is below 40; exit below SMA(200) or when RSI is above 60.',
    prepare: c => ({ close: c, trend: sma(c, 200), rsi: rsi(c, 14) }),
    signal: (x, i) => x.trend[i] == null || x.rsi[i] == null ? 'HOLD' :
      x.close[i] < x.trend[i] || x.rsi[i] > 60 ? 'SELL' : x.close[i] > x.trend[i] && x.rsi[i] < 40 ? 'BUY' : 'HOLD',
  },
  SMA_21_51: {
    name: 'SMA 21/51 crossover',
    rules: 'Enter long when SMA(21) is above SMA(51); exit when it is below. Equal averages hold. A faster trend signal than SMA 50/200.',
    prepare: (c) => ({ f: sma(c, 21), s: sma(c, 51) }),
    signal: (x, i) => (x.f[i] == null || x.s[i] == null ? 'HOLD' : x.f[i] > x.s[i] ? 'BUY' : x.f[i] < x.s[i] ? 'SELL' : 'HOLD'),
  },
  // A longer RSI swings less, so the classic 30/70 bands are rarely reached; 35/65 keeps
  // RSI(21) usable for mean reversion.
  RSI21_REVERSION: {
    name: 'RSI 21 mean reversion',
    rules: 'Enter long when RSI(21) < 35 (oversold); exit when RSI(21) > 65 (overbought).',
    prepare: (c) => ({ r: rsi(c, 21) }),
    signal: (x, i) => (x.r[i] == null ? 'HOLD' : x.r[i] < 35 ? 'BUY' : x.r[i] > 65 ? 'SELL' : 'HOLD'),
  },
  // RSI(51) moves slowly around 50, so it is used as a momentum regime filter instead:
  // above 55 means buyers dominate, below 45 sellers; the gap between avoids whipsaws.
  RSI51_MOMENTUM: {
    name: 'RSI 51 momentum',
    rules: 'Enter long when RSI(51) rises above 55; exit when it falls below 45; hold in between.',
    prepare: (c) => ({ r: rsi(c, 51) }),
    signal: (x, i) => (x.r[i] == null ? 'HOLD' : x.r[i] > 55 ? 'BUY' : x.r[i] < 45 ? 'SELL' : 'HOLD'),
  },
  ADX_TREND: {
    name: 'ADX directional trend',
    rules: 'Enter long when ADX(14) >= 25, +DI > -DI, and close > EMA(50); exit when -DI > +DI or close < EMA(50).',
    prepare: (c, bars) => {
      const b = bars || c.map((v) => ({ open: v, high: v, low: v, close: v, volume: 1 }));
      return { ...adx(b, 14), trend: ema(c, 50), close: c };
    },
    signal: (x, i) => {
      if (x.adx[i] == null || x.trend[i] == null) return 'HOLD';
      if (x.minusDI[i] > x.plusDI[i] || x.close[i] < x.trend[i]) return 'SELL';
      if (x.adx[i] >= 25 && x.plusDI[i] > x.minusDI[i] && x.close[i] > x.trend[i]) return 'BUY';
      return 'HOLD';
    },
  },
  STOCHASTIC_REVERSION: {
    name: 'Stochastic %K/%D',
    rules: 'Enter long when Stochastic %K(14) < 20 and %K > %D; exit when %K > 80 and %K < %D.',
    prepare: (c, bars) => {
      const b = bars || c.map((v) => ({ open: v, high: v, low: v, close: v, volume: 1 }));
      return stochastic(b, 14, 3);
    },
    signal: (x, i) => {
      if (x.k[i] == null || x.d[i] == null) return 'HOLD';
      if (x.k[i] < 20 && x.k[i] > x.d[i]) return 'BUY';
      if (x.k[i] > 80 && x.k[i] < x.d[i]) return 'SELL';
      return 'HOLD';
    },
  },
  VWAP_MOMENTUM: {
    name: 'VWAP & OBV flow',
    rules: 'Enter long when close > VWAP(20) and OBV > SMA(OBV, 10); exit when both turn negative.',
    prepare: (c, bars) => {
      const b = bars || c.map((v) => ({ open: v, high: v, low: v, close: v, volume: 1 }));
      const ob = obv(b);
      return { close: c, vw: vwap(b, 20), obv: ob, obvSma: sma(ob, 10) };
    },
    signal: (x, i) => {
      if (x.vw[i] == null || x.obvSma[i] == null) return 'HOLD';
      if (x.close[i] > x.vw[i] && x.obv[i] > x.obvSma[i]) return 'BUY';
      if (x.close[i] < x.vw[i] && x.obv[i] < x.obvSma[i]) return 'SELL';
      return 'HOLD';
    },
  },
  ROC_MOMENTUM: {
    name: 'ROC 20 momentum',
    rules: 'Enter long when 20-day ROC > +4% and close > SMA(50); exit when ROC < -3% or close < SMA(50).',
    prepare: (c) => ({ r: roc(c, 20), trend: sma(c, 50), close: c }),
    signal: (x, i) => {
      if (x.r[i] == null || x.trend[i] == null) return 'HOLD';
      if (x.r[i] < -3 || x.close[i] < x.trend[i]) return 'SELL';
      if (x.r[i] > 4 && x.close[i] > x.trend[i]) return 'BUY';
      return 'HOLD';
    },
  },
  ATR_CHANNEL_BREAKOUT: {
    name: 'ATR volatility channel',
    rules: 'Enter long when close > EMA(20) + 1.5 * ATR(14); exit when close < EMA(20) - 0.5 * ATR(14).',
    prepare: (c, bars) => {
      const b = bars || c.map((v) => ({ open: v, high: v, low: v, close: v, volume: 1 }));
      return { close: c, mid: ema(c, 20), atr: atr(b, 14) };
    },
    signal: (x, i) => {
      if (x.mid[i] == null || x.atr[i] == null) return 'HOLD';
      if (x.close[i] > x.mid[i] + 1.5 * x.atr[i]) return 'BUY';
      if (x.close[i] < x.mid[i] - 0.5 * x.atr[i]) return 'SELL';
      return 'HOLD';
    },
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
export function backtestBars(bars, strategyKey, horizonYears, frequency = 'DAILY', costBps = strategyConfig.costBps) {
  if (![1, 2, 5].includes(Number(horizonYears))) throw new AppError('horizonYears must be 1, 2 or 5');
  costBps = validateCostBps(costBps);
  const costRate = costBps / 10_000;
  const strat = STRATEGIES[strategyKey];
  if (!Object.hasOwn(STRATEGIES, strategyKey)) throw new AppError(`Unknown strategy ${strategyKey}`);
  const step = FREQUENCIES[frequency];
  if (!Object.hasOwn(FREQUENCIES, frequency)) throw new AppError(`Unknown frequency ${frequency}`);
  const close = bars.map((b) => b.close);
  const open = bars.map((b) => b.open);
  const ind = strat.prepare(close, bars);
  const len = horizonYears * TRADING_DAYS;
  const windows = [];

  for (let end = bars.length - 1; end - len + 1 >= WARMUP; end -= len) {
    const start = end - len + 1;
    let cash = 1;
    let shares = 0;
    let trades = 0;
    let costPaid = 0;
    let pending = null;
    const equity = [];
    for (let i = start; i <= end; i++) {
      if (pending === 'BUY' && shares === 0) {
        shares = cash / (open[i] * (1 + costRate));
        costPaid += shares * open[i] * costRate;
        cash = 0;
        trades++;
      } else if (pending === 'SELL' && shares > 0) {
        costPaid += shares * open[i] * costRate;
        cash = shares * open[i] * (1 - costRate);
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
    windows.push({ from: bars[start].date, to: bars[end].date, costPaid, ...windowMetrics(equity, trades) });
  }
  windows.reverse(); // chronological order for display

  const pick = (k) => windows.map((w) => w[k]);
  return {
    strategy: strategyKey,
    name: strat.name,
    rules: strat.rules,
    horizonYears,
    frequency,
    costBps,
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
          avgCostPaid: pick('costPaid').reduce((a, b) => a + b, 0) / windows.length,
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

export function recommendFromBars(bars, horizonYears, riskTolerance = 'MEDIUM', costBps = strategyConfig.costBps) {
  if (!Object.hasOwn(RISK_PENALTY, riskTolerance)) throw new AppError('riskTolerance must be LOW, MEDIUM or HIGH');
  costBps = validateCostBps(costBps);
  const results = [];
  for (const key of Object.keys(STRATEGIES)) {
    const freqs = key === 'BUY_HOLD' ? ['DAILY'] : Object.keys(FREQUENCIES);
    for (const f of freqs) {
      const r = backtestBars(bars, key, horizonYears, f, costBps);
      if (r.summary) results.push({ ...r, score: scoreResult(r.summary, riskTolerance) });
    }
  }
  results.sort((a, b) => b.score - a.score);
  const best = results[0] ?? null;
  const zeroCost = costBps > 0 && best ? recommendFromBars(bars, horizonYears, riskTolerance, 0) : null;
  const close = bars.map((b) => b.close);
  const currentSignals = Object.fromEntries(
    Object.entries(STRATEGIES).map(([k, s]) => [k, s.signal(s.prepare(close, bars), close.length - 1)]),
  );
  return {
    horizonYears,
    riskTolerance,
    costBps,
    costComparison: zeroCost ? {
      zeroCostBest: zeroCost.best,
      sameRuleZeroCost: backtestBars(bars, best.strategy, horizonYears, best.frequency, 0),
    } : null,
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

export async function recommend(rawTicker, horizonYears, riskTolerance = 'MEDIUM', costBps = strategyConfig.costBps) {
  const ticker = normalizeTicker(rawTicker);
  costBps = validateCostBps(costBps);
  if (![1, 2, 5].includes(Number(horizonYears))) throw new AppError('horizonYears must be 1, 2 or 5');
  if (!Object.hasOwn(RISK_PENALTY, riskTolerance)) throw new AppError('riskTolerance must be LOW, MEDIUM or HIGH');
  await loadHistory(ticker);
  const bars = getBars(ticker);
  const historyHash = createHash('sha256').update(JSON.stringify(bars)).digest('hex');
  const key = `${ticker}|${horizonYears}|${riskTolerance}|${costBps}|${historyHash}`;
  if (cache.has(key)) return cache.get(key);
  if (bars.length < WARMUP + horizonYears * TRADING_DAYS) {
    throw new AppError(`NO_DATA: ${ticker} has only ${bars.length} bars, not enough for a ${horizonYears}-year window`, 422, 'NO_DATA');
  }
  const stock = getStock(ticker);
  const result = { ticker, companyName: stock.company_name, sector: stock.sector, source: stock.source, ...recommendFromBars(bars, Number(horizonYears), riskTolerance, costBps) };
  if (cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(key, result);
  return result;
}
