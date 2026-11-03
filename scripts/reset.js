// Deletes the local SQLite database and re-seeds it: 20 years of prices for the universe
// plus two demo investors (Alice, LOW / Bob, HIGH). Run before a demo for a clean state.
import fs from 'node:fs';

const file = process.env.DB_FILE || 'data/papertrade.db';
for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
console.log(`Removed ${file}{,-wal,-shm}; seeding a fresh database…`);

// seed.js checks argv for --demo when it is imported below.
process.argv.push('--demo');
await import('./seed.js');
