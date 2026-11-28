import { freshDb } from './helpers/fixtures.js';
import { q } from '../src/db.js';
import { searchConfig, searchTickers } from '../src/services/search.js';

function yahoo(quotes) {
  return { ok: true, json: async () => ({ quotes }) };
}

describe('Ticker search (Trade typeahead)', () => {
  beforeEach(() => { freshDb(); searchConfig.remote = false; });
  afterEach(() => { searchConfig.remote = false; });

  it('suggests every local ticker containing the typed letters, prefixes first', async () => {
    const { results } = await searchTickers('aa');
    expect(results[0].ticker).toBe('AAPL');
    expect(results[0].inUniverse).toBeTrue();
    const { results: m } = await searchTickers('M');
    // Symbols starting with M come first; then names with a word starting with M.
    expect(m.slice(0, 3).map((r) => r.ticker)).toEqual(['MCD', 'MRK', 'MSFT']);
    expect(m.map((r) => r.ticker)).toContain('LMT'); // Lockheed Martin
  });

  it('matches company names as well as symbols', async () => {
    const { results } = await searchTickers('apple');
    expect(results.map((r) => r.ticker)).toEqual(['AAPL']);
    const { results: coke } = await searchTickers('coca');
    expect(coke[0].ticker).toBe('KO');
  });

  it('puts an exact symbol before longer symbols that start with it', async () => {
    const { results } = await searchTickers('T');
    expect(results[0].ticker).toBe('T');
  });

  it('includes tickers with cached prices, but not bare rows left by failed lookups', async () => {
    q.run(`INSERT INTO stock (ticker, company_name, sector) VALUES ('AAL', 'American Airlines', 'Unknown')`);
    q.run(`INSERT INTO stock (ticker, company_name, sector) VALUES ('AAXX', 'AAXX', 'Unknown')`);
    q.run(`INSERT INTO price_bar (ticker, date, open, high, low, close, volume, source) VALUES ('AAL', '2026-11-20', 10, 11, 9, 10.5, 1000, 'yahoo')`);
    const { results } = await searchTickers('AA');
    expect(results.map((r) => r.ticker)).toEqual(['AAPL', 'AAL']); // universe first within a tier
    expect(results[1].sector).toBeNull();
  });

  it('merges Yahoo results, keeps only US stocks and ETFs, and drops crypto and foreign listings', async () => {
    searchConfig.remote = true;
    spyOn(globalThis, 'fetch').and.resolveTo(yahoo([
      { symbol: 'AA', quoteType: 'EQUITY', exchange: 'NYQ', exchDisp: 'NYSE', longname: 'Alcoa Corporation' },
      { symbol: 'AAPL', quoteType: 'EQUITY', exchange: 'NMS', exchDisp: 'NASDAQ', longname: 'Apple Inc.' },
      { symbol: 'AAVE-USD', quoteType: 'CRYPTOCURRENCY', exchange: 'CCC', shortname: 'Aave USD' },
      { symbol: 'AAF.L', quoteType: 'EQUITY', exchange: 'LSE', shortname: 'Airtel Africa' },
      { symbol: 'AAOX', quoteType: 'ETF', exchange: 'BTS', exchDisp: 'BATS', shortname: 'Tradr 2X AAOI' },
    ]));
    const r = await searchTickers('AA');
    expect(r.remote).toBe('ok');
    expect(r.results.map((x) => x.ticker)).toEqual(['AA', 'AAPL', 'AAOX']);
    const apple = r.results.find((x) => x.ticker === 'AAPL');
    expect(apple.name).toBe('Apple Inc.');
    expect(apple.inUniverse).toBeTrue();
    expect(apple.exchange).toBe('NASDAQ');
  });

  it('caches Yahoo answers per query', async () => {
    searchConfig.remote = true;
    const spy = spyOn(globalThis, 'fetch').and.resolveTo(yahoo([]));
    await searchTickers('zzq', { now: 1_000 });
    await searchTickers('ZZQ', { now: 2_000 });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('falls back to local matches when Yahoo is unavailable', async () => {
    searchConfig.remote = true;
    spyOn(globalThis, 'fetch').and.rejectWith(new Error('offline'));
    const r = await searchTickers('MSF', { now: 5_000_000 });
    expect(r.remote).toBe('unavailable');
    expect(r.results.map((x) => x.ticker)).toEqual(['MSFT']);
  });

  it('returns nothing for empty or invalid input without calling the network', async () => {
    searchConfig.remote = true;
    const spy = spyOn(globalThis, 'fetch');
    expect((await searchTickers('')).results).toEqual([]);
    expect((await searchTickers('<script>')).results).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('caps the number of results', async () => {
    const { results } = await searchTickers('A', { limit: 3 });
    expect(results.length).toBe(3);
  });
});
