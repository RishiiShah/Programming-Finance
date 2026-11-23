import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export function csvLine(values) {
  return values.map(v => {
    const s = String(v ?? '');
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  }).join(',') + '\n';
}

function writeCsv(file, db, sql, columns) {
  const fd = fs.openSync(file, 'w');
  let count = 0;
  try {
    fs.writeSync(fd, csvLine(columns));
    for (const row of db.prepare(sql).iterate()) {
      fs.writeSync(fd, csvLine(columns.map(c => row[c])));
      count++;
    }
  } finally { fs.closeSync(fd); }
  if (!count) throw new Error(`${file} has no data; capture/import prices first`);
  console.log(`${file}: ${count} rows`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  fs.mkdirSync('data', { recursive: true });
  const history = new DatabaseSync(process.env.DB_FILE || 'data/papertrade.db', { readOnly: true });
  const live = process.env.LIVE_DB ? new DatabaseSync(process.env.LIVE_DB, { readOnly: true }) : history;
  writeCsv('data/historical.csv', history,
    'SELECT ticker,date,open,high,low,close,volume,source FROM price_bar ORDER BY ticker,date',
    ['ticker','date','open','high','low','close','volume','source']);
  writeCsv('data/realtime.csv', live,
    "SELECT ticker,captured_at,as_of,price,prev_close,day_high,day_low,volume,currency,session_start,session_end,'yahoo-live' AS source,source_url FROM live_quote ORDER BY captured_at,ticker",
    ['ticker','captured_at','as_of','price','prev_close','day_high','day_low','volume','currency','session_start','session_end','source','source_url']);
  if (live !== history) live.close();
  history.close();
}
