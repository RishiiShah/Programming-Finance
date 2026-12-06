import { freshDb, withQuote } from './helpers/fixtures.js';
import { STRATEGIES, backtestBars, recommendFromBars } from '../src/services/strategy.js';
import { INDICATORS, rsi, sma, signalAt } from '../src/services/indicators.js';
import { buildAnalytics } from '../src/services/analytics.js';
import { saveHistory, syntheticHistory } from '../src/services/stock.js';
import { getStockBrief } from '../src/services/brief.js';

// Daily bars from a list of closes (open = previous close), dated on weekdays.
function barsFrom(closes) {
  const out = [];
  let d = new Date('2015-01-05T00:00:00Z');
  closes.forEach((c, i) => {
    while ([0, 6].includes(d.getUTCDay())) d = new Date(d.getTime() + 86_400_000);
    const o = i ? closes[i - 1] : c;
    out.push({ date: d.toISOString().slice(0, 10), open: o, high: Math.max(o, c) * 1.001, low: Math.min(o, c) * 0.999, close: c, volume: 1000 });
    d = new Date(d.getTime() + 86_400_000);
  });
  return out;
}

describe('21/51-day analysis methods', () => {
  describe('SMA 21/51 crossover', () => {
    const s = STRATEGIES.SMA_21_51;

    it('is long while SMA 21 is above SMA 51 and flat below', () => {
      expect(s.signal({ f: [11], s: [10] }, 0)).toBe('BUY');
      expect(s.signal({ f: [9], s: [10] }, 0)).toBe('SELL');
      expect(s.signal({ f: [10], s: [10] }, 0)).toBe('HOLD');
      expect(s.signal({ f: [null], s: [10] }, 0)).toBe('HOLD');
    });

    it('uses hand-checkable 21- and 51-bar averages', () => {
      const closes = Array.from({ length: 60 }, (_, i) => i + 1); // 1..60
      const x = s.prepare(closes);
      expect(x.f[20]).toBe(11); // mean of 1..21
      expect(x.s[49]).toBeNull(); // 51-bar average not defined before bar 51
      expect(x.s[50]).toBe(26); // mean of 1..51
      expect(x.f[59]).toBe(50); // mean of 40..60
      expect(x.s[59]).toBe(35); // mean of 10..60
    });

    it('buys an uptrend that turns and sells after the trend breaks', () => {
      const up = Array.from({ length: 300 }, (_, i) => 100 + i * 0.5);
      const down = Array.from({ length: 200 }, (_, i) => up.at(-1) - i * 0.8);
      const r = backtestBars(barsFrom([...up, ...down]), 'SMA_21_51', 1, 'DAILY', 0);
      expect(r.summary.windowCount).toBe(1);
      expect(r.windows[0].trades).toBeGreaterThanOrEqual(1);
    });
  });

  describe('RSI 21 and RSI 51', () => {
    it('RSI 21 buys below 35 and sells above 65 (narrower bands than RSI 14)', () => {
      const s = STRATEGIES.RSI21_REVERSION;
      expect(s.signal({ r: [34.9] }, 0)).toBe('BUY');
      expect(s.signal({ r: [65.1] }, 0)).toBe('SELL');
      expect(s.signal({ r: [50] }, 0)).toBe('HOLD');
    });

    it('RSI 51 is a momentum regime: above 55 long, below 45 out, hold in between', () => {
      const s = STRATEGIES.RSI51_MOMENTUM;
      expect(s.signal({ r: [56] }, 0)).toBe('BUY');
      expect(s.signal({ r: [44] }, 0)).toBe('SELL');
      expect(s.signal({ r: [50] }, 0)).toBe('HOLD');
      expect(s.signal({ r: [null] }, 0)).toBe('HOLD');
    });

    it('uses 21- and 51-period RSI with the right warm-up', () => {
      const closes = Array.from({ length: 80 }, (_, i) => 100 + Math.sin(i / 3) * 5);
      const r21 = STRATEGIES.RSI21_REVERSION.prepare(closes).r;
      const r51 = STRATEGIES.RSI51_MOMENTUM.prepare(closes).r;
      expect(r21).toEqual(rsi(closes, 21));
      expect(r51).toEqual(rsi(closes, 51));
      expect(r21[20]).toBeNull();
      expect(r21[21]).not.toBeNull();
      expect(r51[50]).toBeNull();
      expect(r51[51]).not.toBeNull();
    });

    it('a slower RSI moves less than RSI 14 on the same prices', () => {
      const closes = Array.from({ length: 300 }, (_, i) => 100 + Math.sin(i / 4) * 8 + i * 0.02);
      const spread = (xs) => {
        const v = xs.slice(60).filter((x) => x != null);
        return Math.max(...v) - Math.min(...v);
      };
      expect(spread(rsi(closes, 51))).toBeLessThan(spread(rsi(closes, 21)));
      expect(spread(rsi(closes, 21))).toBeLessThan(spread(rsi(closes, 14)));
    });
  });

  it('ranks the new rules with the existing ones (31 combinations)', () => {
    const bars = syntheticHistory('MTH', { years: 8 }).bars;
    const rec = recommendFromBars(bars, 1, 'MEDIUM', 0);
    const keys = new Set(rec.ranking.map((r) => r.strategy));
    for (const k of ['SMA_21_51', 'RSI21_REVERSION', 'RSI51_MOMENTUM']) expect(keys).toContain(k);
    expect(rec.ranking.filter((r) => r.strategy === 'SMA_21_51').map((r) => r.frequency).sort()).toEqual(['DAILY', 'MONTHLY', 'WEEKLY']);
    expect(Object.keys(rec.currentSignals)).toContain('RSI51_MOMENTUM');
  });

  it('exposes the simple indicator signals', () => {
    const closes = Array.from({ length: 120 }, (_, i) => 50 + i);
    const v = INDICATORS.SMA_21_51.compute(closes);
    expect(INDICATORS.SMA_21_51.signal(v, 119)).toBe('BUY');
    expect(v.fast[119]).toBeCloseTo(sma(closes, 21)[119], 10);
    expect(INDICATORS.RSI51.signal(INDICATORS.RSI51.compute(closes), 119)).toBe('BUY'); // steady rise → RSI 100
    expect(signalAt('RSI21', barsFrom(closes), '2015-01-10')).toBe('NO_DATA');
  });

  describe('Research analytics', () => {
    beforeEach(() => {
      freshDb();
      withQuote('AAPL', 100);
      saveHistory('SPY', syntheticHistory('SPY', { years: 2 }), 'synthetic');
    });

    it('reports SMA 21/51, RSI 21/51 and 21/51-day relative strength', async () => {
      const a = await buildAnalytics('AAPL', { bench: 'SPY' });
      for (const k of ['sma21', 'sma51', 'rsi21', 'rsi51']) expect(Number.isFinite(a.indicators[k])).withContext(k).toBeTrue();
      expect(a.indicators.rsi21).toBeGreaterThanOrEqual(0);
      expect(a.indicators.rsi51).toBeLessThanOrEqual(100);
      expect(a.relative.available).toBeTrue();
      expect(Number.isFinite(a.relative.rs21)).toBeTrue();
      expect(Number.isFinite(a.relative.rs51)).toBeTrue();
      expect(a.signals.simple.SMA_21_51).toMatch(/BUY|SELL/);
      expect(Math.abs(a.signals.composite.score)).toBeLessThanOrEqual(100);
    });

    it('computes relative strength as the stock return minus the benchmark return', async () => {
      const a = await buildAnalytics('AAPL', { bench: 'AAPL' });
      // Against itself the difference is exactly zero.
      expect(a.relative.rs21).toBeCloseTo(0, 12);
      expect(a.relative.rs51).toBeCloseTo(0, 12);
    });

    it('puts the new values in the brief facts packet', async () => {
      const b = await getStockBrief('AAPL', { mode: 'template' });
      const ids = b.facts.map((f) => f.id);
      for (const id of ['trend.sma21', 'trend.sma51', 'momentum.rsi21', 'momentum.rsi51', 'relative.rs21', 'relative.rs51']) {
        expect(ids).withContext(id).toContain(id);
      }
    });
  });
});
