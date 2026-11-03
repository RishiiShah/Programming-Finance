import { sma, ema, rsi, bollinger, macd, signalAt } from '../src/services/indicators.js';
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
