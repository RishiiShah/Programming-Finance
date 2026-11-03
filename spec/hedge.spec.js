import { freshDb, makePortfolio } from './helpers/fixtures.js';
import { minVarianceWeights, projectToSimplex, executeHedge, unwindHedge } from '../src/services/hedge.js';
import { saveHistory, syntheticHistory } from '../src/services/stock.js';
import { getSummary } from '../src/services/portfolio.js';
import { q } from '../src/db.js';

describe('Hedge (coupled long-only investment)', () => {
  it('projects onto the simplex (non-negative, sums to 1)', () => {
    const w = projectToSimplex([0.8, 0.6, -0.5]);
    expect(w.every((x) => x >= 0)).toBeTrue();
    expect(w.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
  });

  it('weights the lower-variance asset more for uncorrelated assets', () => {
    const w = minVarianceWeights([[0.04, 0], [0, 0.01]]);
    expect(w[0]).toBeCloseTo(0.2, 3);
    expect(w[1]).toBeCloseTo(0.8, 3);
  });

  it('never goes short even when shorting would reduce variance', () => {
    const w = minVarianceWeights([[0.01, 0.018], [0.018, 0.04]]);
    expect(Math.min(...w)).toBeGreaterThanOrEqual(0);
  });

  describe('execution', () => {
    let p;
    beforeEach(() => {
      freshDb();
      p = makePortfolio(10000);
      for (const t of ['AAA', 'BBB', 'CCC']) saveHistory(t, syntheticHistory(t, { years: 2 }), 'synthetic');
    });

    it('buys all legs in one transaction and can unwind them together', async () => {
      const h = await executeHedge({ portfolioId: p.portfolio_id, tickers: ['AAA', 'BBB', 'CCC'], amount: 5000 });
      expect(h.status).toBe('OPEN');
      expect(getSummary(p.portfolio_id).holdings.length).toBeGreaterThanOrEqual(2);
      unwindHedge(h.hedgeId);
      expect(getSummary(p.portfolio_id).holdings.length).toBe(0);
    });

    it('rolls back every leg if one leg cannot be afforded', async () => {
      await expectAsync(executeHedge({ portfolioId: p.portfolio_id, tickers: ['AAA', 'BBB'], amount: 50000 })).toBeRejectedWithError(/rolled back/);
      const s = getSummary(p.portfolio_id);
      expect(s.cash).toBe(10000);
      expect(s.holdings.length).toBe(0);
      expect(q.get('SELECT COUNT(*) AS n FROM hedge').n).toBe(0);
      expect(q.get('SELECT COUNT(*) AS n FROM orders').n).toBe(0);
    });
  });
});
