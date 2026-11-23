import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import { portfolioRisk, stressLoss, portfolioHeat, sectorStress, portfolioSectorStress } from '../src/services/risk.js';
import { placeOrder } from '../src/services/orders.js';
import { runCycle } from '../src/services/engine.js';
import { stockConfig } from '../src/services/stock.js';
import { q } from '../src/db.js';

// Buys through the normal order path so the portfolio summary is the real one.
function buy(p, ticker, qty, price) {
  withQuote(ticker, price);
  placeOrder({ portfolioId: p.portfolio_id, ticker, side: 'BUY', quantity: qty, type: 'LIMIT', limitPrice: price });
  runCycle();
}

describe('Portfolio risk (Report #2, Part B)', () => {
  beforeEach(() => {
    freshDb();
    withQuote('SPY', 400);
  });

  it('returns zero risk for a cash-only portfolio', async () => {
    const p = makePortfolio(1000);
    const r = await portfolioRisk(p.portfolio_id);
    expect(r.cashOnly).toBe(true);
    expect(r.available).toBe(true);
    expect(r.beta).toBe(0);
    expect(r.volatility).toBe(0);
    expect(r.var95).toBe(0);
    expect(r.cvar95).toBe(0);
    expect(r.heat.value).toBe(0);
    expect(r.stressTest.estimatedLoss).toBe(0);
  });

  it('measures beta, volatility, drawdown, VaR, heat and stress for an invested portfolio', async () => {
    const p = makePortfolio(1000);
    buy(p, 'AAA', 10, 100);
    const r = await portfolioRisk(p.portfolio_id);
    expect(r.available).toBe(true);
    expect(r.observations).toBeGreaterThanOrEqual(60);
    expect(Number.isFinite(r.beta)).toBe(true);
    expect(r.volatility).toBeGreaterThan(0);
    expect(r.maxDrawdown).toBeLessThanOrEqual(0);
    expect(r.var95).toBeGreaterThanOrEqual(0);
    expect(r.cvar95).toBeGreaterThanOrEqual(r.var95 - 1e-12);
    expect(r.heat.value).toBeGreaterThan(0);
    expect(r.concentration.hhi).toBeCloseTo(1, 10);
    expect(r.concentration.effectiveN).toBeCloseTo(1, 10);
    expect(Number.isFinite(r.stressTest.estimatedLoss)).toBe(true);
    expect(r.sectorWeights.length).toBe(1);
    expect(r.correlation.tickers).toEqual(['AAA']);
  });

  it('gives a fully invested SPY portfolio a beta of one', async () => {
    const p = makePortfolio(400);
    buy(p, 'SPY', 1, 400);
    const r = await portfolioRisk(p.portfolio_id);
    expect(r.cash).toBe(0);
    expect(r.beta).toBeCloseTo(1, 8);
    expect(r.correlation.matrix).toEqual([[1]]);
  });

  it('leaves beta and the stress loss blank when the benchmark is unavailable', async () => {
    const p = makePortfolio(1000);
    buy(p, 'AAA', 10, 100);
    const realFetch = globalThis.fetch;
    stockConfig.source = 'yahoo';
    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    try {
      const r = await portfolioRisk(p.portfolio_id, { bench: 'ZZZ' });
      expect(r.beta).toBeNull();
      expect(r.stressTest.estimatedLoss).toBeNull();
      expect(r.stressTest.estimatedLossPctEquity).toBeNull();
    } finally {
      globalThis.fetch = realFetch;
      stockConfig.source = 'synthetic';
    }
  });

  it('computes the stress loss from beta, market value and the shock', () => {
    expect(stressLoss(1.2, 10_000, -0.1)).toBeCloseTo(-1200, 10);
    expect(stressLoss(null, 10_000)).toBeNull();
    expect(stressLoss(1, Number.NaN)).toBeNull();
  });

  it('computes portfolio heat from two-ATR stop risk', () => {
    expect(portfolioHeat([{ shares: 10, atr: 2 }, { shares: 5, atr: 1 }], 1000)).toBeCloseTo(0.05, 10);
    expect(portfolioHeat([{ shares: 10, atr: 2 }], 0)).toBeNull();
  });
});

describe('User-defined sector price scenarios', () => {
  const summary = {
    portfolioId: 1, cash: 400, totalEquity: 1000,
    holdings: [
      { ticker: 'AAPL', sector: 'Information Technology', marketValue: 400, quoteStatus: 'OK' },
      { ticker: 'JNJ', sector: 'Health Care', marketValue: 200, quoteStatus: 'OK' },
    ],
  };

  it('combines sector shocks while preserving cash', () => {
    const s = sectorStress(summary, { 'Information Technology': -0.2, 'Health Care': 0.1 });
    expect(s.estimatedPnl).toBeCloseTo(-60, 12);
    expect(s.projectedEquity).toBeCloseTo(940, 12);
    expect(s.changePctEquity).toBeCloseTo(-0.06, 12);
    expect(s.cash).toBe(400);
    expect(s.positions.map(p => p.estimatedPnl)).toEqual([-80, 20]);
    expect(s.available).toBeTrue();
  });

  it('leaves unspecified sectors unchanged and supports a total sector loss', () => {
    const s = sectorStress(summary, { 'Information Technology': -1 });
    expect(s.estimatedPnl).toBe(-400);
    expect(s.projectedEquity).toBe(600);
    expect(s.positions[0].projectedValue).toBe(0);
    expect(s.positions[1].shock).toBe(0);
    expect(sectorStress(summary).estimatedPnl).toBe(0);
  });

  it('returns zero for a cash-only portfolio', () => {
    const s = sectorStress({ ...summary, totalEquity: 400, holdings: [] }, { Energy: -0.5 });
    expect(s.estimatedPnl).toBe(0);
    expect(s.projectedEquity).toBe(400);
    expect(s.available).toBeTrue();
  });

  it('rejects typos, malformed objects and out-of-range shocks', () => {
    for (const shocks of [null, [], 'Energy', { Technology: -0.2 }, { Energy: -1.01 }, { Energy: 1.01 }, { Energy: NaN }, { Energy: '-0.2' }, { Energy: null }]) {
      expect(() => sectorStress(summary, shocks)).toThrowError();
    }
  });

  it('keeps missing values unavailable and labels stale estimates', () => {
    const missing = sectorStress({ ...summary, holdings: [{ ...summary.holdings[0], marketValue: null, quoteStatus: 'NO_DATA' }] });
    expect(missing.available).toBeFalse();
    expect(missing.projectedEquity).toBeNull();
    expect(missing.estimatedPnl).toBeNull();
    expect(missing.missingTickers).toEqual(['AAPL']);
    const stale = sectorStress({ ...summary, holdings: [{ ...summary.holdings[0], quoteStatus: 'STALE' }] }, { 'Information Technology': -0.1 });
    expect(stale.available).toBeFalse();
    expect(stale.staleTickers).toEqual(['AAPL']);
    expect(stale.estimatedPnl).toBe(-40);
  });

  it('does not modify portfolio balances, holdings, quotes or orders', async () => {
    freshDb();
    const p = makePortfolio(1000);
    buy(p, 'AAPL', 2, 100);
    const snapshot = () => JSON.stringify(['portfolio','holding','stock','orders'].map(table => q.all(`SELECT * FROM ${table}`)));
    const before = snapshot();
    const s = await portfolioSectorStress(p.portfolio_id, { 'Information Technology': -0.2 });
    expect(s.estimatedPnl).toBeCloseTo(-40, 10);
    expect(s.projectedEquity).toBeCloseTo(960, 10);
    expect(snapshot()).toBe(before);
  });
});
