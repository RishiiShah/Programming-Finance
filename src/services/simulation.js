// Historical replay with its own cash ledger; never writes portfolio or order tables.
import { AppError, normalizeTicker } from '../util.js';
import { getBars, getStock, loadHistory } from './stock.js';
import { STRATEGIES, FREQUENCIES, validateCostBps } from './strategy.js';
import { atr } from './indicators.js';
import { sharpeRatio, annualizedVolatility } from './stats.js';

const WARMUP = 200;
const money = cents => cents / 100;

function fitShares(upper, fits) {
  if (!Number.isSafeInteger(upper)) throw new AppError('Price is too small for safe whole-share sizing');
  let low = 0;
  let best = 0;
  while (low <= upper) {
    const mid = low + Math.floor((upper - low) / 2);
    if (fits(mid)) { best = mid; low = mid + 1; }
    else upper = mid - 1;
  }
  return best;
}

function numberOption(value, fallback, min, max, label) {
  if (value === undefined) return fallback;
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') throw new AppError(`Invalid ${label}`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new AppError(`${label} must be between ${min} and ${max}`);
  return n;
}

function dateOption(value, label) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new AppError(`Invalid ${label} date`);
  return value;
}

export function simulateBars(bars, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new AppError('Simulation options must be an object');
  const strategy = options.strategy ?? 'EMA_TREND';
  const frequency = options.frequency ?? 'DAILY';
  if (!Object.hasOwn(STRATEGIES, strategy)) throw new AppError('Unknown simulation strategy');
  if (!Object.hasOwn(FREQUENCIES, frequency)) throw new AppError('Unknown simulation frequency');
  const initialCash = numberOption(options.initialCash, 100000, 1, 1e9, 'initialCash');
  const allocationPct = numberOption(options.allocationPct, 0.25, 0.001, 1, 'allocationPct');
  const riskPct = numberOption(options.riskPct, 0.01, 0.0001, 0.1, 'riskPct');
  const stopAtr = numberOption(options.stopAtr, 2, 0.1, 10, 'stopAtr');
  const takeProfitR = numberOption(options.takeProfitR, 3, 0, 20, 'takeProfitR');
  if (options.trailingStop !== undefined && typeof options.trailingStop !== 'boolean') throw new AppError('trailingStop must be boolean');
  const trailingStop = options.trailingStop ?? true;
  const costBps = validateCostBps(options.costBps);
  const costRate = costBps / 10000;
  const from = dateOption(options.from, 'from');
  const to = dateOption(options.to, 'to');
  if (from && to && from > to) throw new AppError('from must not be after to');
  if (!Array.isArray(bars) || bars.length < WARMUP + 2) throw new AppError('NO_DATA: at least 202 daily bars are needed', 422, 'NO_DATA');
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (!b || ![b.open, b.high, b.low, b.close].every(n => Number.isFinite(n) && n > 0) ||
      b.high < Math.max(b.open, b.low, b.close) || b.low > Math.min(b.open, b.close) ||
      dateOption(b.date, 'bar') !== b.date || (i > 0 && bars[i - 1].date >= b.date)) throw new AppError('Invalid or unordered OHLC bars');
  }
  let end = bars.length - 1;
  while (end >= 0 && to && bars[end].date > to) end--;
  const start = from ? Math.max(WARMUP, bars.findIndex(b => b.date >= from)) : Math.max(WARMUP, end - 251);
  if ((from && from > bars.at(-1).date) || end - start < 1) throw new AppError('NO_DATA: selected range needs two bars after warm-up', 422, 'NO_DATA');
  const close = bars.map(b => b.close);
  const indicators = STRATEGIES[strategy].prepare(close, bars);
  const volatility = atr(bars, 14);
  const initialCents = Math.round(initialCash * 100);
  const notional = (shares, price) => Math.round(shares * price * 100);
  const fee = cents => Math.ceil(cents * costRate);
  let cash = initialCents;
  let position = null;
  let pending = null;
  let totalFees = 0;
  let skippedEntries = 0;
  let exposedBars = 0;
  const trades = [];
  const closedTrades = [];
  const equity = [];
  let benchmarkCash = initialCents;
  let benchmarkShares = 0;

  function sell(i, price, reason) {
    const amount = notional(position.shares, price);
    const exitFee = fee(amount);
    const pnl = amount - exitFee - position.entryCost;
    cash += amount - exitFee;
    totalFees += exitFee;
    trades.push({ date: bars[i].date, signalDate: reason === 'SIGNAL' ? pending?.date ?? null : null, side: 'SELL', quantity: position.shares,
      price, fee: money(exitFee), cashAfter: money(cash), reason, realizedPnl: money(pnl) });
    closedTrades.push({ entryDate: position.entryDate, exitDate: bars[i].date, pnl: money(pnl), reason });
    position = null;
  }

  for (let i = start; i <= end; i++) {
    const b = bars[i];
    if (i === start + 1) {
      benchmarkShares = fitShares(Math.floor(initialCents / (b.open * 100 * (1 + costRate))),
        shares => notional(shares, b.open) + fee(notional(shares, b.open)) <= initialCents);
      const amount = notional(benchmarkShares, b.open);
      benchmarkCash -= amount + fee(amount);
    }
    // Opening gaps execute before intraday extremes. An existing stop has priority over a signal exit.
    if (position && b.open <= position.stop) sell(i, b.open, 'STOP_GAP');
    else if (position?.target != null && b.open >= position.target) sell(i, b.open, 'TARGET_GAP');
    else if (position && pending?.side === 'SELL') sell(i, b.open, 'SIGNAL');
    else if (!position && pending?.side === 'BUY') {
      const distance = volatility[i - 1] * stopAtr;
      const stop = b.open - distance;
      if (!(distance > 0) || !(stop > 0)) skippedEntries++;
      else {
        const budget = Math.floor(cash * allocationPct);
        const riskBudget = Math.floor(cash * riskPct);
        const upper = Math.floor(Math.min(budget / (b.open * 100 * (1 + costRate)), riskBudget / (100 * (distance + (b.open + stop) * costRate))));
        const shares = fitShares(upper, shares => {
          const amount = notional(shares, b.open);
          const cost = amount + fee(amount);
          const stopAmount = notional(shares, stop);
          return cost <= budget && cost <= cash && cost - stopAmount + fee(stopAmount) <= riskBudget;
        });
        if (!shares) skippedEntries++;
        else {
          const amount = notional(shares, b.open);
          const entryFee = fee(amount);
          cash -= amount + entryFee;
          totalFees += entryFee;
          position = { shares, price: b.open, entryDate: b.date, entryCost: amount + entryFee,
            stop, target: takeProfitR > 0 ? b.open + takeProfitR * distance : null };
          trades.push({ date: b.date, signalDate: pending.date, side: 'BUY', quantity: shares,
            price: b.open, fee: money(entryFee), cashAfter: money(cash), reason: 'SIGNAL', realizedPnl: null });
        }
      }
    }
    pending = null;
    // Daily OHLC cannot reveal the path; choose the stop if both stop and target were touched.
    if (position && b.low <= position.stop) sell(i, position.stop, 'STOP');
    else if (position?.target != null && b.high >= position.target) sell(i, position.target, 'TARGET');
    if (position) {
      exposedBars++;
      if (trailingStop) position.stop = Math.max(position.stop, b.close - volatility[i] * stopAtr);
    }
    equity.push({ date: b.date, cash: money(cash), shares: position?.shares ?? 0,
      equity: money(cash + notional(position?.shares ?? 0, b.close)),
      benchmarkEquity: money(benchmarkCash + notional(benchmarkShares, b.close)),
      stop: position?.stop ?? null, target: position?.target ?? null });
    if ((i - start) % FREQUENCIES[frequency] === 0 && i < end) {
      const signal = STRATEGIES[strategy].signal(indicators, i);
      if ((!position && signal === 'BUY') || (position && signal === 'SELL')) pending = { side: signal, date: b.date };
    }
  }
  const values = equity.map(p => p.equity);
  const returns = values.slice(1).map((v, i) => values[i] > 0 ? v / values[i] - 1 : 0);
  let peak = money(initialCents);
  let maxDrawdown = 0;
  for (const value of values) { peak = Math.max(peak, value); maxDrawdown = Math.min(maxDrawdown, value / peak - 1); }
  const gains = closedTrades.filter(t => t.pnl > 0).reduce((sum, t) => sum + t.pnl, 0);
  const losses = -closedTrades.filter(t => t.pnl < 0).reduce((sum, t) => sum + t.pnl, 0);
  return {
    strategy, strategyName: strategy === 'BUY_HOLD' ? 'Always-long signal with protective exits' : STRATEGIES[strategy].name, rules: STRATEGIES[strategy].rules,
    from: bars[start].date, to: bars[end].date, bars: equity.length,
    settings: { initialCash: money(initialCents), allocationPct, riskPct, stopAtr, takeProfitR, trailingStop, costBps, frequency },
    summary: { finalEquity: values.at(-1), totalReturn: values.at(-1) / money(initialCents) - 1,
      benchmarkReturn: equity.at(-1).benchmarkEquity / money(initialCents) - 1,
      maxDrawdown, sharpe: sharpeRatio(returns), volatility: annualizedVolatility(returns),
      totalFees: money(totalFees), executions: trades.length, closedTrades: closedTrades.length,
      winRate: closedTrades.length ? closedTrades.filter(t => t.pnl > 0).length / closedTrades.length : null,
      profitFactor: losses > 0 ? gains / losses : null, skippedEntries, exposure: exposedBars / equity.length },
    openPosition: position ? { ...position, entryCost: money(position.entryCost) } : null, equity, trades, closedTrades,
    assumptions: [
      'Close signals execute at the next open; ATR sizing uses only the prior completed bar.',
      'Whole shares, integer-cent cash and fees, long-only positions; no leverage or portfolio mutations.',
      'Risk budget includes entry and planned stop-exit fees. Gaps can exceed the planned risk.',
      'Stops and targets are checked every bar regardless of signal frequency. Same-bar ambiguity uses the stop first.',
      'Trailing stops update after the close and become active on the next bar.',
      'Open positions are marked at the last close without a forced sale. Benchmark uses full-capital buy-and-hold with the same entry cost.',
      'Risk controls also apply to the always-long BUY_HOLD signal; the separate buy-and-hold benchmark has no protective exits.',
      'No dividends, taxes, bid/ask book or volume-based fill limits. The fixed per-side cost models fees and slippage.',
    ],
  };
}

export async function runSimulation(rawTicker, options) {
  const ticker = normalizeTicker(rawTicker);
  await loadHistory(ticker);
  const stock = getStock(ticker);
  return { ticker, companyName: stock.company_name, source: stock.source, ...simulateBars(getBars(ticker), options) };
}
