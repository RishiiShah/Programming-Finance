// Capture provider observations only; never substitute simulated or historical prices.
import { initDb, q } from '../src/db.js';
import { liveConfig, refreshLiveQuote } from '../src/services/live.js';
import { UNIVERSE } from '../src/universe.js';

initDb();
liveConfig.enabled = true;
let failed = 0;
for (const { ticker } of UNIVERSE) {
  const quote = await refreshLiveQuote(ticker, { force: true });
  if (quote?.status === 'OK') console.log(`${ticker}: ${quote.price} ${quote.currency} | ${quote.marketState} | ${quote.asOf}`);
  else { failed++; console.error(`${ticker}: ${quote?.status ?? 'NO_DATA'}`); }
}
console.log(`${q.get('SELECT COUNT(*) n FROM live_quote').n} captured observations; ${failed} unavailable ticker(s).`);
if (failed) process.exitCode = 1;
