import { backtestBars, recommendFromBars } from '../src/services/strategy.js';
import { syntheticHistory } from '../src/services/stock.js';

describe('Trading strategy backtests', () => {
  const bars = syntheticHistory('TEST', { years: 20 }).bars;

  it('evaluates multiple non-overlapping horizon windows across the 20-year history', () => {
    const r1 = backtestBars(bars, 'SMA_CROSS', 1, 'DAILY');
    const r5 = backtestBars(bars, 'SMA_CROSS', 5, 'DAILY');
    expect(r1.windows.length).toBeGreaterThanOrEqual(18);
    expect(r5.windows.length).toBe(3);
    for (let i = 1; i < r1.windows.length; i++) expect(r1.windows[i].from > r1.windows[i - 1].to).toBeTrue();
  });

  it('buy & hold return matches the price change from first open to last close', () => {
    const r = backtestBars(bars, 'BUY_HOLD', 1, 'DAILY');
    const w = r.windows.at(-1);
    const startIdx = bars.findIndex((b) => b.date === w.from);
    const endIdx = bars.findIndex((b) => b.date === w.to);
    expect(w.totalReturn).toBeCloseTo(bars[endIdx].close / bars[startIdx + 1].open - 1, 10);
    expect(w.trades).toBe(1);
  });

  it('checks signals less often on a monthly schedule', () => {
    const daily = backtestBars(bars, 'MACD_CROSS', 2, 'DAILY').summary.avgTrades;
    const monthly = backtestBars(bars, 'MACD_CROSS', 2, 'MONTHLY').summary.avgTrades;
    expect(monthly).toBeLessThan(daily);
  });

  it('penalises drawdown more for LOW risk tolerance', () => {
    const low = recommendFromBars(bars, 2, 'LOW');
    const high = recommendFromBars(bars, 2, 'HIGH');
    expect(low.best.score).toBeLessThanOrEqual(high.best.score);
    expect(low.ranking.length).toBe(13);
  });
});
