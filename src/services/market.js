// Simulated live market (Report #2). Historical daily bars stay untouched; this service
// maintains an intraday quote per ticker and moves it in two ways:
//
//  1. Market noise: a mean-reverting random walk around a fair price. The fair price is
//     anchored to the last real close, so the simulation never drifts away from reality.
//  2. Order flow: every fill applies a square-root market-impact model. Buys push the
//     price up, sells push it down, and half of the impact is permanent (it moves the
//     fair price) while half decays back over time.
//
// The result is that portfolio equity genuinely fluctuates with both market noise and the
// user's own trades. Everything is labelled source='simulated'; daily bars keep their
// original yahoo/synthetic source. Set MARKET_SIM=off to return to static quotes.
//
// Two price models (MARKET_SIM_MODE):
//  - 'practice' (default in the app): a learning market where outcomes are genuinely
//    uncertain. Prices follow a random walk with each stock's own historical volatility,
//    a shared market factor (so a whole portfolio can fall together), random market moods
//    (calm / bull / bear / volatile) that tilt the drift, and occasional simulated news
//    jumps and market-wide shocks. Nothing pulls prices back to the real close, so a
//    position can end up well in profit or at a real loss. Simulated time runs fast:
//    one trading day every MARKET_SIM_TICKS_PER_DAY ticks (default 12 → about a minute).
//  - 'anchored': the original model, small mean-reverting noise around the last real close.
import { q, tx } from '../db.js';
import { log, normalizeTicker } from '../util.js';
import { liveConfig } from './live.js';

const DAY_MS = 86_400_000;

export const marketConfig = {
  // On by default in the app, forced off in the test suite so specs stay deterministic.
  enabled: process.env.NODE_ENV === 'test' || liveConfig.enabled
    ? false
    : process.env.MARKET_SIM
      ? !/^(0|off|false|no)$/i.test(process.env.MARKET_SIM)
      : true,
  tickMs: Number(process.env.MARKET_SIM_TICK_MS || 5_000),
  // Standard deviation of the log-price noise per tick. The default is exaggerated for a
  // visible demo; lower it for calmer, more realistic movement.
  tickVol: Number(process.env.MARKET_SIM_TICK_VOL || 0.001),
  meanReversion: Number(process.env.MARKET_SIM_MEAN_REVERSION || 0.03),
  // Square-root impact: impact = coef * sqrt(shares / simulated liquidity), capped.
  impactCoef: Number(process.env.MARKET_IMPACT_COEF || 0.05),
  liquidityFraction: Number(process.env.MARKET_LIQUIDITY_FRACTION || 0.001),
  minImpactBps: Number(process.env.MARKET_MIN_IMPACT_BPS || 2),
  maxImpact: Number(process.env.MARKET_MAX_IMPACT || 0.05),
  snapshotMs: Number(process.env.MARKET_SNAPSHOT_MS || 5_000),
  // Practice model. The test suite defaults to 'anchored' so existing specs stay exact.
  mode: process.env.MARKET_SIM_MODE || (process.env.NODE_ENV === 'test' ? 'anchored' : 'practice'),
  ticksPerDay: Number(process.env.MARKET_SIM_TICKS_PER_DAY || 12),
  marketCorrelation: 0.5, // share of each stock's variance that comes from the market factor
  avgMoodDays: 8, // simulated trading days a market mood lasts on average
  newsPerStockPerYear: 6, // company-specific news jumps
  shocksPerYear: 3, // market-wide surprises
  random: Math.random, // swappable so specs can be deterministic
};

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);

function gaussian() {
  let u = 0;
  let v = 0;
  while (u === 0) u = marketConfig.random();
  while (v === 0) v = marketConfig.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// Market moods tilt the annual drift and scale volatility. `weight` is how likely each
// mood is to be chosen next; the moods are deliberately balanced so the practice market
// has no built-in upward bias a learner could rely on.
export const MOODS = {
  CALM: { label: 'Calm', drift: 0.06, volMult: 0.7, weight: 3, note: 'Small daily moves.' },
  BULL: { label: 'Bull run', drift: 0.45, volMult: 1.0, weight: 2, note: 'Prices tend to rise, but not every day.' },
  BEAR: { label: 'Bear market', drift: -0.5, volMult: 1.3, weight: 2, note: 'Prices tend to fall; rallies fade.' },
  VOLATILE: { label: 'Volatile', drift: -0.05, volMult: 2.2, weight: 2, note: 'Large swings both ways.' },
};

const GOOD_NEWS = ['beats earnings expectations', 'raises full-year guidance', 'wins a major contract', 'gets an analyst upgrade', 'announces a buyback'];
const BAD_NEWS = ['misses earnings expectations', 'cuts guidance', 'faces a regulator probe', 'gets an analyst downgrade', 'announces a product recall', 'loses its CEO unexpectedly'];
const GOOD_SHOCKS = ['Rates cut surprise lifts the whole market', 'Strong jobs report sparks a broad rally'];
const BAD_SHOCKS = ['Inflation surprise triggers a market sell-off', 'Banking scare hits the whole market', 'Recession fears drag every sector down'];
const pick = (arr) => arr[Math.floor(marketConfig.random() * arr.length) % arr.length];

// Annualized volatility from the last year of real daily closes, clamped to a sensible
// band; cached per ticker because history changes at most a few times a day.
const volCache = new Map();
export function stockVolatility(ticker) {
  if (volCache.has(ticker)) return volCache.get(ticker);
  const closes = q.all('SELECT close FROM price_bar WHERE ticker = ? ORDER BY date DESC LIMIT 253', ticker).map((r) => r.close);
  let vol = 0.3;
  if (closes.length > 20) {
    const rets = [];
    for (let i = 1; i < closes.length; i++) if (closes[i] > 0 && closes[i - 1] > 0) rets.push(Math.log(closes[i - 1] / closes[i]));
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, rets.length - 1));
    if (Number.isFinite(sd) && sd > 0) vol = sd * Math.sqrt(252);
  }
  vol = clamp(vol, 0.12, 0.9);
  volCache.set(ticker, vol);
  return vol;
}

function marketState(now = new Date()) {
  let s = q.get('SELECT * FROM sim_market WHERE id = 1');
  if (!s) {
    q.run('INSERT INTO sim_market (id, mood, mood_day, day, day_tick, updated_at) VALUES (1, ?, 1, 1, 0, ?)', 'CALM', now.toISOString());
    s = q.get('SELECT * FROM sim_market WHERE id = 1');
  }
  return s;
}

function recordEvent(now, day, ticker, kind, move, headline) {
  q.run('INSERT INTO sim_event (at, sim_day, ticker, kind, move, headline) VALUES (?,?,?,?,?,?)', now.toISOString(), day, ticker, kind, move, headline);
  q.run('DELETE FROM sim_event WHERE id <= (SELECT MAX(id) - 200 FROM sim_event)');
  log(`SIM news (day ${day}): ${ticker ? ticker + ' ' : ''}${headline} → ${move >= 0 ? '+' : ''}${(move * 100).toFixed(1)}%`);
}

function chooseNextMood(current) {
  const options = Object.entries(MOODS).filter(([k]) => k !== current);
  let r = marketConfig.random() * options.reduce((a, [, m]) => a + m.weight, 0);
  for (const [k, m] of options) {
    r -= m.weight;
    if (r <= 0) return k;
  }
  return options.at(-1)[0];
}

// Advances the practice market by one tick. Shared randomness (the market factor, mood
// changes and market-wide shocks) is drawn once per tick; each stock then adds its own
// noise and, rarely, a company news jump. Jumps move the fair price (permanent); the
// existing temporary order-flow impact still decays toward it.
function practiceTick(rows, now) {
  const s = marketState(now);
  const perYear = 252 * marketConfig.ticksPerDay;
  let mood = s.mood;
  let moodDay = s.mood_day;
  let day = s.day;
  let dayTick = s.day_tick + 1;

  // New simulated trading day: today's change starts from the previous close.
  const newDay = dayTick >= marketConfig.ticksPerDay;
  if (newDay) {
    day += 1;
    dayTick = 0;
    q.run('UPDATE sim_quote SET prev_close = price, day_open = price, day_high = price, day_low = price, volume = 0');
  }
  if (marketConfig.random() < 1 / (marketConfig.avgMoodDays * marketConfig.ticksPerDay)) {
    const next = chooseNextMood(mood);
    recordEvent(now, day, null, 'MOOD', 0, `Market mood turns ${MOODS[next].label.toLowerCase()}: ${MOODS[next].note}`);
    mood = next;
    moodDay = day;
  }
  let shock = 0;
  if (marketConfig.random() < marketConfig.shocksPerYear / perYear) {
    const down = marketConfig.random() < 0.65;
    shock = (down ? -1 : 1) * (0.03 + marketConfig.random() * 0.04);
    recordEvent(now, day, null, 'SHOCK', shock, down ? pick(BAD_SHOCKS) : pick(GOOD_SHOCKS));
    if (down) { mood = 'VOLATILE'; moodDay = day; }
  }
  const m = MOODS[mood] ?? MOODS.CALM;
  const dt = 1 / perYear;
  const marketZ = gaussian();
  const rho = marketConfig.marketCorrelation;

  for (const { row, steps } of rows) {
    const vol = stockVolatility(row.ticker) * m.volMult;
    const sigma = vol * Math.sqrt(dt * steps);
    const z = Math.sqrt(rho) * marketZ + Math.sqrt(1 - rho) * gaussian();
    let move = (m.drift - 0.5 * vol * vol) * dt * steps + sigma * z + Math.log1p(shock);
    if (marketConfig.random() < (marketConfig.newsPerStockPerYear / perYear) * steps) {
      // Bad news is a little more likely in a bear market and good news in a bull run.
      const pGood = mood === 'BULL' ? 0.6 : mood === 'BEAR' ? 0.35 : 0.5;
      const good = marketConfig.random() < pGood;
      const jump = (good ? 1 : -1) * (0.02 + Math.abs(gaussian()) * 0.03);
      move += Math.log1p(jump);
      recordEvent(now, day, row.ticker, 'NEWS', jump, `${row.ticker} ${good ? pick(GOOD_NEWS) : pick(BAD_NEWS)}`);
    }
    const logFair = Math.log(row.fair_price) + move;
    const logP = Math.log(row.price) + move - marketConfig.meanReversion * (Math.log(row.price) - Math.log(row.fair_price));
    const fair = Math.max(0.01, Math.exp(logFair));
    const price = Math.max(0.01, Math.exp(logP));
    q.run(
      'UPDATE sim_quote SET price = ?, fair_price = ?, day_high = MAX(day_high, ?), day_low = MIN(day_low, ?), updated_at = ? WHERE ticker = ?',
      price, fair, price, price, now.toISOString(), row.ticker,
    );
  }
  q.run('UPDATE sim_market SET mood = ?, mood_day = ?, day = ?, day_tick = ?, updated_at = ? WHERE id = 1', mood, moodDay, day, dayTick, now.toISOString());
}

// Practice-market status for the dashboard: mood, simulated day and recent news.
export function getPracticeState(limit = 6) {
  if (!marketConfig.enabled || marketConfig.mode !== 'practice') return null;
  const s = marketState();
  const m = MOODS[s.mood] ?? MOODS.CALM;
  return {
    mood: s.mood,
    moodLabel: m.label,
    moodNote: m.note,
    moodSinceDay: s.mood_day,
    simDay: s.day,
    ticksPerDay: marketConfig.ticksPerDay,
    secondsPerDay: (marketConfig.ticksPerDay * marketConfig.tickMs) / 1000,
    events: q.all('SELECT at, sim_day AS simDay, ticker, kind, move, headline FROM sim_event ORDER BY id DESC LIMIT ?', Math.max(1, Number(limit) || 6)),
  };
}

const view = (r) => ({
  ticker: r.ticker,
  price: r.price,
  prevClose: r.prev_close,
  changePct: r.prev_close > 0 ? r.price / r.prev_close - 1 : null,
  dayOpen: r.day_open,
  dayHigh: r.day_high,
  dayLow: r.day_low,
  volume: r.volume,
  fairPrice: r.fair_price,
  updatedAt: r.updated_at,
});

// Creates the first simulated quote for a ticker from its latest real close. Lazy so a
// fresh database does not need a migration or an explicit seed step.
export function ensureSimQuote(rawTicker, now = new Date()) {
  if (!marketConfig.enabled) return null;
  const ticker = normalizeTicker(rawTicker);
  const existing = q.get('SELECT * FROM sim_quote WHERE ticker = ?', ticker);
  if (existing) return existing;

  const s = q.get('SELECT last_price FROM stock WHERE ticker = ?', ticker);
  if (!s || !(s.last_price > 0)) return null;
  const bars = q.all('SELECT close FROM price_bar WHERE ticker = ? ORDER BY date DESC LIMIT 2', ticker);
  const prevClose = bars[1]?.close > 0 ? bars[1].close : s.last_price;
  const price = s.last_price;
  q.run(
    `INSERT OR IGNORE INTO sim_quote
       (ticker, price, prev_close, fair_price, day_open, day_high, day_low, volume, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ticker, price, prevClose, price, price, price, price, now.toISOString(),
  );
  return q.get('SELECT * FROM sim_quote WHERE ticker = ?', ticker);
}

export function getSimQuote(rawTicker, now = new Date()) {
  const row = ensureSimQuote(rawTicker, now);
  return row ? view(row) : null;
}

// Restores a ticker's simulated quote to a real close. Called when fresh daily history is
// saved, so a refresh starts a new simulated session from the latest market price.
// In the practice market an existing price is kept (a background history refresh must not
// snap a running session back to the real close); `force` resets it anyway.
export function resetSimQuote(rawTicker, price, prevClose = null, now = new Date(), { force = false } = {}) {
  if (!marketConfig.enabled || !(price > 0)) return null;
  const ticker = normalizeTicker(rawTicker);
  volCache.delete(ticker);
  if (marketConfig.mode === 'practice' && !force && q.get('SELECT 1 FROM sim_quote WHERE ticker = ?', ticker)) {
    return getSimQuote(ticker, now);
  }
  const pc = prevClose > 0 ? prevClose : price;
  q.run(
    `INSERT INTO sim_quote
       (ticker, price, prev_close, fair_price, day_open, day_high, day_low, volume, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(ticker) DO UPDATE SET
       price = excluded.price, prev_close = excluded.prev_close, fair_price = excluded.fair_price,
       day_open = excluded.day_open, day_high = excluded.day_high, day_low = excluded.day_low,
       volume = 0, updated_at = excluded.updated_at`,
    ticker, price, pc, price, price, price, price, now.toISOString(),
  );
  return getSimQuote(ticker, now);
}

// One market tick: every quoted ticker gets a small mean-reverting random shock. The
// engine calls this before processing orders, so fills see the latest simulated price.
export function marketTick(now = new Date()) {
  if (!marketConfig.enabled) return { updated: 0 };
  const rows = q.all('SELECT ticker FROM stock WHERE last_price IS NOT NULL');
  const nowMs = now.getTime();
  let updated = 0;
  tx(() => {
    const due = [];
    for (const { ticker } of rows) {
      const row = ensureSimQuote(ticker, now);
      if (!row) continue;
      const last = Date.parse(row.updated_at);
      const dt = Number.isFinite(last) ? Math.max(0, nowMs - last) : marketConfig.tickMs;
      if (dt < marketConfig.tickMs * 0.5) continue;
      due.push({ row, steps: Math.max(1, Math.min(12, dt / marketConfig.tickMs)) });
    }
    if (marketConfig.mode === 'practice') {
      if (due.length) practiceTick(due, now);
      updated = due.length;
      return;
    }
    for (const { row, steps } of due) {
      const ticker = row.ticker;
      const sigma = marketConfig.tickVol * Math.sqrt(steps);
      const logP = Math.log(row.price);
      const logFair = Math.log(row.fair_price);
      const nextLog = logP - marketConfig.meanReversion * (logP - logFair) + sigma * gaussian();
      const price = clamp(Math.exp(nextLog), row.fair_price * 0.5, row.fair_price * 2);
      q.run(
        'UPDATE sim_quote SET price = ?, day_high = ?, day_low = ?, updated_at = ? WHERE ticker = ?',
        price, Math.max(row.day_high, price), Math.min(row.day_low, price), now.toISOString(), ticker,
      );
      updated++;
    }
  });
  return { updated };
}

// Pure estimate of a trade's price impact. Exposed so a fill can pay the post-impact
// price and so baskets can charge every member the same shared price.
export function estimateImpact(rawTicker, side, quantity) {
  if (!marketConfig.enabled || !(quantity > 0)) return null;
  const ticker = normalizeTicker(rawTicker);
  const row = ensureSimQuote(ticker);
  if (!row) return null;
  const advRow = q.get(
    'SELECT AVG(volume) AS adv FROM (SELECT volume FROM price_bar WHERE ticker = ? ORDER BY date DESC LIMIT 20)',
    ticker,
  );
  const adv = advRow?.adv > 0 ? advRow.adv : 1_000_000;
  const liquidity = Math.max(adv * marketConfig.liquidityFraction, 1);
  const participation = quantity / liquidity;
  const raw = marketConfig.impactCoef * Math.sqrt(participation);
  const impact = Math.min(Math.max(raw, marketConfig.minImpactBps / 10_000), marketConfig.maxImpact);
  const sign = side === 'SELL' ? -1 : 1;
  return { ticker, side, quantity, adv, liquidity, participation, impact, signedImpact: sign * impact };
}

// Applies the estimated impact to the simulated quote. Half is permanent (fair price
// moves) and half is temporary (the price decays back toward fair over later ticks).
export function applyImpact(rawTicker, side, quantity, now = new Date(), estimate = null) {
  if (!marketConfig.enabled) return null;
  const ticker = normalizeTicker(rawTicker);
  const row = ensureSimQuote(ticker, now);
  const est = estimate || estimateImpact(ticker, side, quantity);
  if (!row || !est) return null;

  const fair = clamp(
    row.fair_price * (1 + est.signedImpact * 0.5),
    row.prev_close * 0.5,
    row.prev_close * 2,
  );
  const price = clamp(row.price * (1 + est.signedImpact), fair * 0.5, fair * 2);
  q.run(
    `UPDATE sim_quote SET price = ?, fair_price = ?, day_high = ?, day_low = ?,
       volume = volume + ?, updated_at = ? WHERE ticker = ?`,
    price, fair, Math.max(row.day_high, price), Math.min(row.day_low, price),
    Math.trunc(est.quantity), now.toISOString(), ticker,
  );
  log(
    `SIM order flow: ${side} ${est.quantity} ${ticker} moved the price ${est.signedImpact >= 0 ? '+' : ''}` +
      `${(est.signedImpact * 100).toFixed(3)}% to ${price.toFixed(2)}`,
  );
  return { ...est, price, fairPrice: fair };
}

// Dashboard feed: most active simulated quotes plus the tick metadata.
export function getMarketLive(limit = 8) {
  if (!marketConfig.enabled) {
    return { enabled: false, tickMs: marketConfig.tickMs, quotes: [], updatedAt: null };
  }
  for (const { ticker } of q.all('SELECT ticker FROM stock WHERE last_price IS NOT NULL')) {
    ensureSimQuote(ticker);
  }
  const rows = q.all(
    `SELECT s.*, st.company_name, st.sector FROM sim_quote s
     JOIN stock st ON st.ticker = s.ticker ORDER BY s.ticker`,
  );
  const quotes = rows.map((r) => ({ ...view(r), companyName: r.company_name, sector: r.sector }));
  const byMove = [...quotes].sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0));
  const updatedAt = quotes.reduce((m, r) => (r.updatedAt > m ? r.updatedAt : m), '');
  return {
    enabled: true,
    mode: marketConfig.mode,
    tickMs: marketConfig.tickMs,
    updatedAt: updatedAt || null,
    quotes: byMove.slice(0, Math.max(1, Number(limit) || 8)),
    practice: getPracticeState(),
  };
}

export function getMarketStatus() {
  return {
    enabled: marketConfig.enabled,
    mode: marketConfig.mode,
    tickMs: marketConfig.tickMs,
    snapshotMs: marketConfig.snapshotMs,
    source: 'simulated',
    note: !marketConfig.enabled
      ? 'Simulation is off; quotes come from the cached daily close.'
      : marketConfig.mode === 'practice'
        ? 'Practice market: random prices with real volatility, market moods and simulated news. Gains and losses are possible. Historical bars are unchanged.'
        : 'Prices move with market noise and simulated order flow. Historical bars are unchanged.',
    practice: getPracticeState(),
  };
}

// Kept for callers that want the raw age of a simulated quote without a quote lookup.
export function simQuoteAgeDays(rawTicker, now = new Date()) {
  const row = q.get('SELECT updated_at FROM sim_quote WHERE ticker = ?', normalizeTicker(rawTicker));
  return row ? (now.getTime() - Date.parse(row.updated_at)) / DAY_MS : null;
}
