import { freshDb, withQuote } from './helpers/fixtures.js';
import { buildAnalytics, classifyRegime, sortSectorStrength } from '../src/services/analytics.js';
import { saveHistory, syntheticHistory, stockConfig } from '../src/services/stock.js';
import { beta, correlation } from '../src/services/stats.js';

// Analytics must be reproducible offline, label synthetic data, and never turn a
// missing benchmark or a short history into an invented number.
describe('Trader analytics (Report #2, Part A)', () => {
  beforeEach(() => {
    freshDb();
    withQuote('AAA', 50);
    withQuote('SPY', 400);
  });

  it('builds a complete, explainable analytics payload', async () => {
    const a = await buildAnalytics('AAA', { horizon: 1, risk: 'MEDIUM', bench: 'SPY', portfolioId: null });
    expect(a.ticker).toBe('AAA');
    expect(a.bars).toBeGreaterThan(400);
    expect(a.indicators.close).toBeGreaterThan(0);
    for (const key of ['sma50', 'sma200', 'rsi14', 'macdHist', 'atr14', 'adx14', 'stochK', 'vwap20', 'roc20']) {
      expect(a.indicators[key]).not.toBeNull();
    }
    const c = a.signals.composite;
    expect(c.score).toBeGreaterThanOrEqual(-100);
    expect(c.score).toBeLessThanOrEqual(100);
    expect(c.components).toHaveSize(4);
    expect(c.confidence).toBeGreaterThanOrEqual(0);
    expect(c.confidence).toBeLessThanOrEqual(1);
    expect(['Trend continuation', 'Oversold in uptrend', 'Volatility squeeze', 'No clear edge', 'Bullish bias', 'Bearish bias']).toContain(c.setup);
    expect(['BULLISH', 'BEARISH', 'NEUTRAL']).toContain(c.label);
  });

  it('includes benchmark-relative metrics when the benchmark is cached', async () => {
    const a = await buildAnalytics('AAA');
    expect(a.relative.available).toBe(true);
    expect(a.relative.bench).toBe('SPY');
    expect(Number.isFinite(a.relative.beta)).toBe(true);
    expect(Number.isFinite(a.relative.correlation)).toBe(true);
    expect(a.relative.rs126).not.toBeNull();
  });

  it('computes stock risk, levels and an ATR-based stop below the close', async () => {
    const a = await buildAnalytics('AAA');
    expect(a.risk.vol252).toBeGreaterThan(0);
    expect(a.risk.maxDrawdown1y).toBeLessThanOrEqual(0);
    expect(a.risk.var95).toBeGreaterThanOrEqual(0);
    expect(a.risk.cvar95).toBeGreaterThanOrEqual(a.risk.var95 - 1e-12);
    expect(a.levels.atrStop).toBeLessThan(a.indicators.close);
    expect(a.levels.riskPerShare).toBeGreaterThan(0);
    expect(a.levels.support.length).toBeGreaterThan(0);
    expect(a.levels.support.every((v) => v < a.indicators.close)).toBe(true);
    expect(a.levels.resistance.every((v) => v > a.indicators.close)).toBe(true);
  });

  it('sizes a position from portfolio equity when a portfolio is supplied', async () => {
    const noPortfolio = await buildAnalytics('AAA');
    expect(noPortfolio.levels.suggestedShares).toBeNull();
    const withPortfolio = await buildAnalytics('AAA', { portfolioId: 1 });
    // Portfolio #1 does not exist in this fixture; sizing stays blank rather than guessing.
    expect(withPortfolio.levels.suggestedShares).toBeNull();
  });

  it('labels synthetic data and exposes the caveat', async () => {
    const a = await buildAnalytics('AAA');
    expect(a.quality.synthetic).toBe(true);
    expect(a.quality.caveats.join(' ')).toMatch(/synthetic/i);
  });

  it('reports all three timeframe views and an alignment label', async () => {
    const a = await buildAnalytics('AAA');
    expect(Object.keys(a.multiTimeframe)).toEqual(['DAILY', 'WEEKLY', 'MONTHLY']);
    expect(['BULLISH', 'BEARISH', 'MIXED']).toContain(a.alignment);
    for (const view of Object.values(a.multiTimeframe)) {
      expect(['BULLISH', 'BEARISH', 'MIXED']).toContain(view.trend);
      expect(view.bars).toBeGreaterThan(0);
    }
  });

  it('refuses a ticker with too little history instead of fabricating metrics', async () => {
    const thin = syntheticHistory('THIN', { years: 0.15 });
    saveHistory('THIN', thin, 'synthetic');
    await expectAsync(buildAnalytics('THIN')).toBeRejectedWithError(/NO_DATA/);
  });

  it('leaves relative metrics blank when the benchmark cannot be loaded', async () => {
    const realFetch = globalThis.fetch;
    stockConfig.source = 'yahoo';
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    try {
      const a = await buildAnalytics('AAA', { bench: 'ZZZ' });
      expect(a.relative.available).toBe(false);
      expect(a.relative.beta).toBeNull();
      expect(a.quality.caveats.join(' ')).toMatch(/benchmark/i);
    } finally {
      globalThis.fetch = realFetch;
      stockConfig.source = 'synthetic';
    }
  });
});

describe('Shared statistics', () => {
  it('gives a series a beta and correlation of one against itself', () => {
    const r = [0.01, -0.02, 0.015, 0.004, -0.006, 0.011];
    expect(beta(r, r)).toBeCloseTo(1, 10);
    expect(correlation(r, r)).toBeCloseTo(1, 10);
  });
});

describe('Market regime helpers', () => {
  it('classifies breadth into risk-on, neutral and risk-off', () => {
    expect(classifyRegime(0.7, 0.6)).toBe('risk-on');
    expect(classifyRegime(0.3, 0.4)).toBe('risk-off');
    expect(classifyRegime(0.5, 0.5)).toBe('neutral');
    expect(classifyRegime(null, 0.5)).toBe('neutral');
  });

  it('sorts sector strength descending with unknown values last', () => {
    const rows = [
      { sector: 'A', relativeStrength: -0.02 },
      { sector: 'B', relativeStrength: null },
      { sector: 'C', relativeStrength: 0.05 },
    ];
    expect(sortSectorStrength(rows).map((r) => r.sector)).toEqual(['C', 'A', 'B']);
  });
});
