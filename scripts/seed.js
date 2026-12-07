// Pre-loads 20 years of daily prices for the suggestion universe and (with --demo)
// registers two demo investors so basket aggregation can be tried immediately.
import { initDb, q } from '../src/db.js';
import { loadHistory } from '../src/services/stock.js';
import { register } from '../src/services/investor.js';
import { createPortfolio } from '../src/services/portfolio.js';
import { UNIVERSE, BENCHMARKS } from '../src/universe.js';
import { ensureBots } from '../src/services/bots.js';

initDb();
const tickers = [...UNIVERSE, ...BENCHMARKS];
for (const u of tickers) {
  try {
    await loadHistory(u.ticker);
  } catch (err) {
    console.error(`${u.ticker}: ${err.message}`);
  }
}
if (process.argv.includes('--demo')) {
  if (q.get('SELECT COUNT(*) AS n FROM investor').n === 0) {
    const a = register('Demo Alice', 'LOW');
    const b = register('Demo Bob', 'HIGH');
    createPortfolio({ investorId: a.investor_id, cash: 100000, horizonYears: 2, name: 'Alice 2y' });
    createPortfolio({ investorId: b.investor_id, cash: 50000, horizonYears: 5, name: 'Bob 5y' });
  }
  ensureBots();
}
console.log('Seed complete.');
