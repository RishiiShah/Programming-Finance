import { backtestBars, recommendFromBars, recommend, STRATEGIES, strategyConfig, validateCostBps } from '../src/services/strategy.js';
import { syntheticHistory } from '../src/services/stock.js';
import { freshDb, withQuote } from './helpers/fixtures.js';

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
    // All active rule sets × 3 check schedules + buy & hold (daily only).
    const activeCount = Object.keys(STRATEGIES).filter((k) => k !== 'BUY_HOLD').length;
    expect(low.ranking.length).toBe(activeCount * 3 + 1);
  });
});

describe('Backtest execution costs', () => {
  const flat = Array.from({ length: 452 }, (_, i) => ({
    date: new Date(Date.UTC(2024, 0, i + 1)).toISOString().slice(0, 10),
    open: 100, high: 100, low: 100, close: 100, volume: 1000,
  }));
  let originalDefault;
  beforeEach(() => {
    originalDefault = strategyConfig.costBps;
    strategyConfig.costBps = 0;
  });
  afterEach(() => { strategyConfig.costBps = originalDefault; delete STRATEGIES.COST_TEST; });

  it('keeps every zero-cost result identical to the default', () => {
    const bars = syntheticHistory('COST_ZERO', { years: 3 }).bars;
    expect(recommendFromBars(bars, 1)).toEqual(recommendFromBars(bars, 1, 'MEDIUM', 0));
  });

  it('charges one entry fee and no imaginary liquidation fee on an open holding', () => {
    const r = backtestBars(flat, 'BUY_HOLD', 1, 'DAILY', 100);
    const w = r.windows[0];
    expect(w.trades).toBe(1);
    expect(w.totalReturn).toBeCloseTo(1 / 1.01 - 1, 12);
    expect(w.costPaid).toBeCloseTo(0.01 / 1.01, 12);
    expect(r.summary.avgCostPaid).toBeCloseTo(w.costPaid, 12);
  });

  it('charges both sides of a round trip at the next open', () => {
    STRATEGIES.COST_TEST = {
      name: 'Known round trip', rules: 'Test fixture', prepare: () => ({}),
      signal: (_, i) => i === 200 ? 'BUY' : i === 201 ? 'SELL' : 'HOLD',
    };
    const w = backtestBars(flat, 'COST_TEST', 1, 'DAILY', 100).windows[0];
    expect(w.trades).toBe(2);
    expect(w.totalReturn).toBeCloseTo(0.99 / 1.01 - 1, 12);
    expect(w.costPaid).toBeCloseTo(0.02 / 1.01, 12);
  });

  it('validates costs including malformed query values', () => {
    for (const value of [-1, 1001, NaN, Infinity, null, true, [], {}, '', ' ', 'abc']) {
      expect(() => validateCostBps(value)).toThrowError(/costBps/);
    }
    expect(validateCostBps('12.5')).toBe(12.5);
    expect(validateCostBps(1000)).toBe(1000);
  });

  it('compares the selected rule with the same rule at zero cost', () => {
    const bars = syntheticHistory('COST_COMPARE', { years: 3 }).bars;
    const r = recommendFromBars(bars, 1, 'LOW', 25);
    const gross = r.costComparison.sameRuleZeroCost;
    expect(gross.strategy).toBe(r.best.strategy);
    expect(gross.frequency).toBe(r.best.frequency);
    expect(gross.costBps).toBe(0);
    expect(r.best.costBps).toBe(25);
    expect(r.best.summary.medianReturn).toBeLessThanOrEqual(gross.summary.medianReturn);
    expect(r.ranking.every(x => x.costBps === 25)).toBeTrue();
    expect(r.costComparison.zeroCostBest.strategy).toBe(recommendFromBars(bars, 1, 'LOW', 0).best.strategy);
  });

  it('applies the configured default and separates cached cost assumptions', async () => {
    freshDb();
    withQuote('COSTCACHE', 100);
    strategyConfig.costBps = 20;
    const net = await recommend('COSTCACHE', 1);
    const gross = await recommend('COSTCACHE', 1, 'MEDIUM', 0);
    expect(net.costBps).toBe(20);
    expect(gross.costBps).toBe(0);
    expect(net).not.toBe(gross);
    expect(await recommend('COSTCACHE', 1)).toBe(net);
  });
});
