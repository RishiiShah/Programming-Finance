// Refreshes cached daily history and the latest quote for every universe ticker.
// Quotes older than QUOTE_MAX_AGE_DAYS (default 5) are STALE and no order fills against
// them, so run this before a demo if the local database is more than a few days old.
import { initDb } from '../src/db.js';
import { getQuote, loadHistory } from '../src/services/stock.js';
import { UNIVERSE, BENCHMARKS } from '../src/universe.js';

initDb();

const tickers = [...UNIVERSE, ...BENCHMARKS];
const bad = [];
let ok = 0;
for (const u of tickers) {
  try {
    await loadHistory(u.ticker, { force: true });
    const quote = getQuote(u.ticker);
    if (quote.status === 'OK') ok++;
    else bad.push(`${u.ticker} ${quote.status}`);
  } catch (err) {
    bad.push(`${u.ticker} ${err.message}`);
  }
  process.stdout.write(`\r${ok + bad.length}/${tickers.length} tickers checked…`);
}

console.log(`\nQuotes OK: ${ok}/${tickers.length}`);
if (bad.length) {
  console.log(`Not OK: ${bad.join(', ')}`);
  console.log('If the provider was unreachable the cached bars are kept, but old quotes stay STALE.');
}
