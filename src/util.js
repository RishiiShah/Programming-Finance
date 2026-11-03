import { q } from './db.js';

export class AppError extends Error {
  constructor(message, status = 400, code = 'BAD_REQUEST') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const toCents = (dollars) => Math.round(dollars * 100);
export const fromCents = (cents) => cents / 100;
export const fmtUsd = (dollars) =>
  dollars.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

export const nowIso = (now = new Date()) => now.toISOString();

export function normalizeTicker(t) {
  const ticker = String(t || '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9.\-]{0,9}$/.test(ticker)) throw new AppError(`Invalid ticker "${t}"`);
  return ticker;
}

// Every visible outcome goes to the server console (per Report #1) and is mirrored
// into event_log so the web UI can show the same console feed.
export function log(message, level = 'INFO') {
  const line = `[${new Date().toISOString()}] ${level.padEnd(5)} ${message}`;
  if (process.env.NODE_ENV !== 'test') console.log(line);
  try {
    q.run('INSERT INTO event_log (level, message) VALUES (?, ?)', level, message);
  } catch {
    // logging must never break a transaction path
  }
}

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
