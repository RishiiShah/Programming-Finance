import {
  sma, ema, rsi, bollinger, macd, signalAt,
  trueRange, atr, adx, stochastic, obv, roc, vwap, donchian, realizedVol,
} from '../src/services/indicators.js';
import { resample } from '../src/services/stock.js';

describe('Technical indicators', () => {
  const series = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

  it('computes SMA with null warm-up', () => {
    expect(sma(series, 3)).toEqual([null, null, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('seeds EMA with the SMA and then smooths', () => {
    const e = ema(series, 3);
    expect(e[2]).toBe(2);
    expect(e[3]).toBeCloseTo(3);
  });

  it('gives RSI 100 for a strictly rising series', () => {
    expect(rsi(series, 5)[9]).toBe(100);
  });
  it('keeps RSI neutral on a flat price series', () => {
    expect(rsi(new Array(40).fill(100)).slice(14).every(value => value === 50)).toBeTrue();
  });

  it('collapses Bollinger bands on a flat series', () => {
    const b = bollinger(new Array(25).fill(10), 20, 2);
    expect(b.upper[24]).toBe(10);
    expect(b.lower[24]).toBe(10);
  });

  it('is causal: appending future data never changes past values', () => {
    const base = Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i / 3) * 5);
    const extended = [...base, 500, 1, 300];
    const m1 = macd(base);
    const m2 = macd(extended);
    expect(m2.macd.slice(0, 60)).toEqual(m1.macd);
    expect(rsi(extended).slice(0, 60)).toEqual(rsi(base));
  });

  it('returns NO_DATA before the warm-up period', () => {
    const bars = series.map((c, i) => ({ date: `2020-01-${String(i + 1).padStart(2, '0')}`, close: c }));
    expect(signalAt('SMA', bars, '2020-01-10')).toBe('NO_DATA');
    expect(signalAt('RSI', bars, '2019-12-31')).toBe('NO_DATA');
  });

  it('resamples daily bars into weekly OHLCV', () => {
    const days = ['2024-01-01', '2024-01-02', '2024-01-05', '2024-01-08'].map((date, i) => ({
      date, open: 10 + i, high: 20 + i, low: 5 - i, close: 11 + i, volume: 100,
    }));
    const w = resample(days, 'WEEKLY');
    expect(w.length).toBe(2);
    expect(w[0]).toEqual({ date: '2024-01-05', open: 10, high: 22, low: 3, close: 13, volume: 300 });
  });
});

describe('Report #2 trader indicators', () => {
  const bars = (count, start = 100, step = 1) =>
    Array.from({ length: count }, (_, i) => {
      const close = start + i * step;
      return { date: `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, open: close - 0.5, high: close + 1, low: close - 1, close, volume: 1000 + i };
    });

  it('computes true range and Wilder ATR with warm-up nulls', () => {
    const b = bars(30);
    expect(trueRange(b)[0]).toBe(2);
    const a = atr(b, 14);
    expect(a[12]).toBeNull();
    expect(a[13]).toBeGreaterThan(0);
    expect(a[29]).toBeGreaterThan(0);
  });

  it('keeps ADX, +DI and -DI inside plausible bounds', () => {
    const b = bars(80);
    const d = adx(b, 14);
    expect(d.adx.length).toBe(80);
    expect(d.adx[26]).toBeNull(); // needs 2n bars
    expect(d.adx[27]).not.toBeNull();
    for (const v of [d.plusDI.at(-1), d.minusDI.at(-1), d.adx.at(-1)]) {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(100);
    }
  });

  it('bounds the stochastic oscillator and uses 50 on a flat range', () => {
    const flat = Array.from({ length: 20 }, (_, i) => ({ date: `d${i}`, open: 10, high: 10, low: 10, close: 10, volume: 1 }));
    const s = stochastic(flat, 5, 3);
    expect(s.k[19]).toBe(50);
    expect(s.d[19]).toBe(50);
    const rising = stochastic(bars(30), 14, 3);
    expect(rising.k.at(-1)).toBeGreaterThan(50);
    expect(rising.k.at(-1)).toBeLessThanOrEqual(100);
  });

  it('accumulates on-balance volume by close direction', () => {
    const b = [
      { date: 'a', open: 1, high: 1, low: 1, close: 10, volume: 100 },
      { date: 'b', open: 1, high: 1, low: 1, close: 11, volume: 50 },
      { date: 'c', open: 1, high: 1, low: 1, close: 10, volume: 25 },
    ];
    expect(obv(b)).toEqual([0, 50, 25]);
  });

  it('computes rate of change and rolling VWAP', () => {
    const r = roc([100, 110, 121], 1);
    expect(r[0]).toBeNull();
    expect(r[1]).toBeCloseTo(10, 10);
    expect(r[2]).toBeCloseTo(10, 10);
    const flat = bars(25, 50, 0);
    const v = vwap(flat, 20);
    expect(v[18]).toBeNull();
    expect(v[19]).toBeCloseTo(50, 10);
  });

  it('computes Donchian bounds and realized volatility', () => {
    const b = bars(30);
    const d = donchian(b, 20);
    expect(d.high[18]).toBeNull();
    expect(d.high[19]).toBe(Math.max(...b.slice(0, 20).map((x) => x.high)));
    expect(d.low[19]).toBe(Math.min(...b.slice(0, 20).map((x) => x.low)));
    const flat = new Array(25).fill(10);
    expect(realizedVol(flat, 20)[24]).toBe(0);
    expect(realizedVol(bars(30).map((x) => x.close), 20)[29]).toBeGreaterThan(0);
  });

  it('is causal: future bars never change earlier indicator values', () => {
    const base = bars(70);
    const future = [...base, ...bars(10).map((b, i) => ({ ...b, close: 900 + i }))];
    expect(atr(base, 14).slice(0, 70)).toEqual(atr(future, 14).slice(0, 70));
    expect(adx(base, 14).adx.slice(0, 70)).toEqual(adx(future, 14).adx.slice(0, 70));
    expect(donchian(base, 20).high.slice(0, 70)).toEqual(donchian(future, 20).high.slice(0, 70));
  });
});
