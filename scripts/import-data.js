// Import the submitted Report #2 CSV without network access or overwriting portfolios.
import fs from 'node:fs';
import { initDb, getDb, q, tx } from '../src/db.js';
import { UNIVERSE, BENCHMARKS } from '../src/universe.js';
import { normalizeTicker } from '../src/util.js';

const file = process.argv[2] || 'data/historical.csv';
const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
if (lines.shift() !== 'ticker,date,open,high,low,close,volume,source') throw new Error('Unexpected historical CSV header');
initDb();
const insert = getDb().prepare('INSERT OR IGNORE INTO price_bar (ticker,date,open,high,low,close,volume,source) VALUES (?,?,?,?,?,?,?,?)');
const stock = getDb().prepare('INSERT OR IGNORE INTO stock (ticker,company_name,sector) VALUES (?,?,?)');
const tickers = new Set();
tx(() => {
  for (const line of lines) {
    const [raw,date,o,h,l,c,v,source,...extra] = line.split(',');
    const ticker = normalizeTicker(raw);
    const nums = [o,h,l,c,v].map(Number);
    if (extra.length || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !['yahoo','synthetic'].includes(source) ||
      [o,h,l,c,v].some(x => !x) || !nums.every(Number.isFinite) || nums.slice(0,4).some(n => n <= 0) ||
      !Number.isInteger(nums[4]) || nums[4] < 0 || nums[1] < Math.max(nums[0],nums[2],nums[3]) || nums[2] > Math.min(nums[0],nums[3])) {
      throw new Error(`Invalid historical row: ${line.slice(0,100)}`);
    }
    if (!tickers.has(ticker)) {
      const meta = [...UNIVERSE,...BENCHMARKS].find(s => s.ticker === ticker);
      stock.run(ticker, meta?.name || ticker, meta?.sector || 'Unknown');
      tickers.add(ticker);
    }
    insert.run(ticker,date,...nums,source);
  }
  for (const ticker of tickers) {
    const last = q.get('SELECT close,date,source FROM price_bar WHERE ticker = ? ORDER BY date DESC LIMIT 1', ticker);
    // Daily CSV records dates, not trade timestamps; keep that distinction explicit.
    q.run('UPDATE stock SET last_price=?,last_quote_at=?,last_updated=?,source=? WHERE ticker=?',
      last.close, `${last.date}T00:00:00.000Z`, new Date().toISOString(), last.source, ticker);
  }
});
console.log(`Imported ${lines.length} historical rows across ${tickers.size} tickers; existing rows and portfolios preserved.`);
