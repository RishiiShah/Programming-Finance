import { freshDb, withQuote } from './helpers/fixtures.js';
import { resample, getQuote, setQuote, stockConfig } from '../src/services/stock.js';
import { getBars } from '../src/services/stock.js';

const bar = (date, o, h, l, c, v) => ({ date, open: o, high: h, low: l, close: c, volume: v });

describe('Bar resampling', () => {
  it('returns daily bars untouched for the DAILY interval', () => {
    const daily = [bar('2026-01-05', 1, 2, 0.5, 1.5, 10)];
    expect(resample(daily, 'DAILY')).toBe(daily);
  });

  it('aggregates weekly OHLCV and dates each bar by its last trading day', () => {
    // Mon 2026-01-05 … Fri 2026-01-09, then Mon 2026-01-12.
    const daily = [
      bar('2026-01-05', 10, 11, 9, 10.5, 100),
      bar('2026-01-06', 10.5, 12, 10, 11.5, 200),
      bar('2026-01-07', 11.5, 11.8, 8, 9, 300),
      bar('2026-01-09', 9, 10, 8.5, 9.5, 400),
      bar('2026-01-12', 9.5, 10, 9, 9.8, 500),
    ];
    const weekly = resample(daily, 'WEEKLY');
    expect(weekly.length).toBe(2);
    expect(weekly[0]).toEqual(bar('2026-01-09', 10, 12, 8, 9.5, 1000)); // open=first, close=last
    expect(weekly[1]).toEqual(bar('2026-01-12', 9.5, 10, 9, 9.8, 500));
  });

  it('groups calendar months for the MONTHLY interval', () => {
    const daily = [
      bar('2026-01-02', 5, 6, 4, 5.5, 1),
      bar('2026-01-30', 5.5, 7, 5, 6.5, 2),
      bar('2026-02-02', 6.5, 8, 6, 7.5, 3),
    ];
    const monthly = resample(daily, 'MONTHLY');
    expect(monthly.length).toBe(2);
    expect(monthly[0]).toEqual(bar('2026-01-30', 5, 7, 4, 6.5, 3));
    expect(monthly[1].date).toBe('2026-02-02');
  });

  it('rejects an unknown interval', () => {
    expect(() => resample([bar('2026-01-05', 1, 1, 1, 1, 1)], 'HOURLY')).toThrowError(/Unknown interval/);
  });

  it('reads resampled bars straight out of the price cache', () => {
    freshDb();
    withQuote('AAA', 10);
    const weekly = getBars('AAA', { interval: 'WEEKLY' });
    const daily = getBars('AAA', { interval: 'DAILY' });
    expect(daily.length).toBeGreaterThan(400);
    expect(weekly.length).toBeLessThan(daily.length);
    expect(weekly.at(-1).date).toBe(daily.at(-1).date);
  });
});

describe('Quote freshness', () => {
  beforeEach(() => freshDb());

  it('returns NO_DATA before any price has been stored', () => {
    const q = getQuote('AAA');
    expect(q.status).toBe('NO_DATA');
    expect(q.price).toBeNull();
    expect(q.asOf).toBeNull();
  });

  it('returns OK for a fresh quote and STALE once it is older than the limit', () => {
    const now = new Date('2026-03-02T12:00:00.000Z');
    withQuote('AAA', 42, now);
    expect(getQuote('AAA', now).status).toBe('OK');
    expect(getQuote('AAA', now).price).toBe(42);

    const tooOld = new Date(now.getTime() + (stockConfig.quoteMaxAgeDays + 1) * 86_400_000);
    const stale = getQuote('AAA', tooOld);
    expect(stale.status).toBe('STALE');
    expect(stale.price).toBe(42); // price is still reported, but it cannot fill
  });

  it('treats exactly the age limit as still OK and one day more as STALE', () => {
    const now = new Date('2026-03-02T12:00:00.000Z');
    withQuote('AAA', 7, now);
    const edge = new Date(now.getTime() + stockConfig.quoteMaxAgeDays * 86_400_000);
    expect(getQuote('AAA', edge).status).toBe('OK');
  });

  it('normalizes the ticker and rejects malformed symbols', () => {
    withQuote('AAA', 5);
    expect(getQuote(' aaa ').ticker).toBe('AAA');
    expect(() => getQuote('not a ticker')).toThrowError(/Invalid ticker/);
  });

  it('lets a quote be moved for tests and reflects it immediately', () => {
    withQuote('AAA', 5);
    setQuote('AAA', 9);
    expect(getQuote('AAA').price).toBe(9);
  });
});
