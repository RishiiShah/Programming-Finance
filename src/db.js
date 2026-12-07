// Persistence layer. Uses Node's built-in SQLite so the project runs with zero setup;
// table names and columns mirror the MySQL design in Report #1 (Section 5) so the
// schema can be ported to MySQL later. Money is stored as integer cents.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS investor (
  investor_id     INTEGER PRIMARY KEY,
  name            TEXT NOT NULL,
  risk_tolerance  TEXT NOT NULL CHECK (risk_tolerance IN ('LOW','MEDIUM','HIGH')),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS portfolio (
  portfolio_id         INTEGER PRIMARY KEY,
  investor_id          INTEGER NOT NULL REFERENCES investor(investor_id),
  name                 TEXT NOT NULL,
  horizon_years        INTEGER NOT NULL CHECK (horizon_years IN (1,2,5)),
  initial_cash_cents   INTEGER NOT NULL CHECK (initial_cash_cents > 0),
  cash_cents           INTEGER NOT NULL CHECK (cash_cents >= 0),
  reserved_cash_cents  INTEGER NOT NULL DEFAULT 0 CHECK (reserved_cash_cents >= 0),
  realized_pnl_cents   INTEGER NOT NULL DEFAULT 0,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (reserved_cash_cents <= cash_cents)
);

CREATE TABLE IF NOT EXISTS holding (
  portfolio_id     INTEGER NOT NULL REFERENCES portfolio(portfolio_id),
  ticker           TEXT NOT NULL,
  shares           INTEGER NOT NULL CHECK (shares >= 0),
  avg_cost         REAL NOT NULL DEFAULT 0,
  reserved_shares  INTEGER NOT NULL DEFAULT 0 CHECK (reserved_shares >= 0),
  PRIMARY KEY (portfolio_id, ticker),
  CHECK (reserved_shares <= shares)
);

CREATE TABLE IF NOT EXISTS stock (
  ticker         TEXT PRIMARY KEY,
  company_name   TEXT NOT NULL,
  sector         TEXT NOT NULL,
  last_price     REAL,
  last_quote_at  TEXT,
  last_updated   TEXT,
  source         TEXT
);

CREATE TABLE IF NOT EXISTS price_bar (
  ticker  TEXT NOT NULL REFERENCES stock(ticker),
  date    TEXT NOT NULL,
  open    REAL NOT NULL,
  high    REAL NOT NULL,
  low     REAL NOT NULL,
  close   REAL NOT NULL,
  volume  INTEGER NOT NULL,
  source  TEXT NOT NULL,
  PRIMARY KEY (ticker, date)
);

CREATE TABLE IF NOT EXISTS hedge (
  hedge_id             INTEGER PRIMARY KEY,
  portfolio_id         INTEGER NOT NULL REFERENCES portfolio(portfolio_id),
  window_days          INTEGER NOT NULL,
  amount_cents         INTEGER NOT NULL,
  expected_volatility  REAL NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('OPEN','UNWOUND')),
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS hedge_leg (
  hedge_id  INTEGER NOT NULL REFERENCES hedge(hedge_id),
  ticker    TEXT NOT NULL,
  weight    REAL NOT NULL CHECK (weight >= 0 AND weight <= 1),
  shares    INTEGER NOT NULL CHECK (shares >= 0),
  PRIMARY KEY (hedge_id, ticker)
);

CREATE TABLE IF NOT EXISTS basket (
  basket_id       INTEGER PRIMARY KEY,
  ticker          TEXT NOT NULL,
  side            TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  window_end      TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('OPEN','SUBMITTED','FILLED','FAILED')),
  total_quantity  INTEGER NOT NULL DEFAULT 0,
  fill_price      REAL,
  reason          TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS orders (
  order_id             INTEGER PRIMARY KEY,
  portfolio_id         INTEGER NOT NULL REFERENCES portfolio(portfolio_id),
  ticker               TEXT NOT NULL,
  side                 TEXT NOT NULL CHECK (side IN ('BUY','SELL')),
  quantity             INTEGER NOT NULL CHECK (quantity > 0),
  type                 TEXT NOT NULL CHECK (type IN ('MARKET','LIMIT','STOP')),
  limit_price          REAL CHECK (limit_price IS NULL OR limit_price > 0),
  -- STOP orders wait until the quote crosses stop_price, then fill at the market price.
  stop_price           REAL CHECK (stop_price IS NULL OR stop_price > 0),
  -- Optional stop-loss attached to a BUY: a SELL STOP at this price is placed when it fills.
  stop_loss_price      REAL CHECK (stop_loss_price IS NULL OR stop_loss_price > 0),
  parent_order_id      INTEGER REFERENCES orders(order_id),
  status               TEXT NOT NULL CHECK (status IN ('PENDING','BASKETED','FILLED','REJECTED','CANCELLED')),
  reserved_cash_cents  INTEGER NOT NULL DEFAULT 0,
  reserved_shares      INTEGER NOT NULL DEFAULT 0,
  fill_price           REAL,
  filled_at            TEXT,
  basket_id            INTEGER REFERENCES basket(basket_id),
  hedge_id             INTEGER REFERENCES hedge(hedge_id),
  reject_reason        TEXT,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at           TEXT
);

CREATE TABLE IF NOT EXISTS basket_member (
  basket_id  INTEGER NOT NULL REFERENCES basket(basket_id),
  order_id   INTEGER NOT NULL UNIQUE REFERENCES orders(order_id),
  quantity   INTEGER NOT NULL,
  PRIMARY KEY (basket_id, order_id)
);

CREATE TABLE IF NOT EXISTS event_log (
  id       INTEGER PRIMARY KEY,
  at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  level    TEXT NOT NULL,
  message  TEXT NOT NULL
);

-- Equity history: one row per valuation (on creation, after each trade, and once a
-- minute from the engine). Used by the dashboard chart; never used for accounting.
CREATE TABLE IF NOT EXISTS portfolio_snapshot (
  portfolio_id        INTEGER NOT NULL REFERENCES portfolio(portfolio_id),
  at                  TEXT NOT NULL,
  cash_cents          INTEGER NOT NULL,
  market_value_cents  INTEGER NOT NULL,
  equity_cents        INTEGER NOT NULL,
  PRIMARY KEY (portfolio_id, at)
);

-- Simulated live market (Report #2): an intraday quote per ticker, anchored to the last
-- real close. The engine moves these prices with market noise and order flow. The
-- historical price_bar table is never modified by the simulation.
CREATE TABLE IF NOT EXISTS sim_quote (
  ticker      TEXT PRIMARY KEY REFERENCES stock(ticker),
  price       REAL NOT NULL,
  prev_close  REAL NOT NULL,
  fair_price  REAL NOT NULL,
  day_open    REAL NOT NULL,
  day_high    REAL NOT NULL,
  day_low     REAL NOT NULL,
  volume      INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL
);

-- Practice market state (one row): current mood, simulated trading day and tick within it.
CREATE TABLE IF NOT EXISTS sim_market (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  mood        TEXT NOT NULL,
  mood_day    INTEGER NOT NULL,
  day         INTEGER NOT NULL,
  day_tick    INTEGER NOT NULL,
  updated_at  TEXT NOT NULL
);

-- Simulated news and mood changes in the practice market (display only, last 200 kept).
CREATE TABLE IF NOT EXISTS sim_event (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL,
  sim_day   INTEGER NOT NULL,
  ticker    TEXT,
  kind      TEXT NOT NULL CHECK (kind IN ('NEWS','SHOCK','MOOD')),
  move      REAL NOT NULL,
  headline  TEXT NOT NULL
);

-- News context (Report #1, Section 5, optional): headlines fetched from a search API,
-- cached so the UI and the demo never depend on the network. Display-only: news never
-- influences quotes, fills, backtests or scores.
CREATE TABLE IF NOT EXISTS news_item (
  ticker               TEXT NOT NULL,
  position             INTEGER NOT NULL,
  fetched_at           TEXT NOT NULL,
  title                TEXT NOT NULL,
  url                  TEXT NOT NULL,
  published_at         TEXT,
  snippet              TEXT,
  score                REAL,
  publisher            TEXT,
  provider             TEXT,
  related_tickers_json TEXT,
  sentiment_score      REAL,
  sentiment_label      TEXT,
  sentiment_confidence REAL,
  topics_json          TEXT,
  signals_json         TEXT,
  relevance            REAL,
  PRIMARY KEY (ticker, position)
);

-- Grounded AI analyst brief (Report #2): an auditable cache of the facts packet and
-- the narrated output. The brief is display-only; nothing reads this table for orders,
-- quotes, fills, holdings or scores.
CREATE TABLE IF NOT EXISTS ai_brief (
  brief_id       INTEGER PRIMARY KEY,
  scope          TEXT NOT NULL CHECK (scope IN ('STOCK','PORTFOLIO')),
  subject        TEXT NOT NULL,
  horizon        INTEGER,
  risk           TEXT,
  mode           TEXT NOT NULL CHECK (mode IN ('template','llm')),
  facts_hash     TEXT NOT NULL,
  model          TEXT,
  prompt_version TEXT NOT NULL,
  verified       INTEGER NOT NULL,
  payload_json   TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_orders_portfolio ON orders(portfolio_id);
CREATE TABLE IF NOT EXISTS live_quote (
  ticker TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  as_of TEXT NOT NULL,
  price REAL NOT NULL CHECK (price > 0),
  prev_close REAL,
  day_high REAL,
  day_low REAL,
  volume INTEGER,
  currency TEXT NOT NULL,
  session_start INTEGER NOT NULL,
  session_end INTEGER NOT NULL,
  source_url TEXT NOT NULL,
  PRIMARY KEY (ticker, captured_at)
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_news_item_fetched ON news_item(fetched_at);
CREATE INDEX IF NOT EXISTS idx_ai_brief_key ON ai_brief(facts_hash, mode, prompt_version);
CREATE INDEX IF NOT EXISTS idx_ai_brief_subject ON ai_brief(scope, subject, created_at);
`;

let db = null;
let txDepth = 0;

export function initDb(file = process.env.DB_FILE || 'data/papertrade.db') {
  if (db) db.close();
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrateOrdersForStops(db);
  migrateNewsItems(db);
  return db;
}

function migrateNewsItems(d) {
  const existing = new Set(d.prepare('PRAGMA table_info(news_item)').all().map((c) => c.name));
  const additions = [
    ['publisher', 'TEXT'],
    ['provider', 'TEXT'],
    ['related_tickers_json', 'TEXT'],
    ['sentiment_score', 'REAL'],
    ['sentiment_label', 'TEXT'],
    ['sentiment_confidence', 'REAL'],
    ['topics_json', 'TEXT'],
    ['signals_json', 'TEXT'],
    ['relevance', 'REAL'],
  ];
  for (const [col, type] of additions) {
    if (!existing.has(col)) d.exec(`ALTER TABLE news_item ADD COLUMN ${col} ${type};`);
  }
}

// Databases created before stop orders have `type IN ('MARKET','LIMIT')` and no stop
// columns. SQLite cannot change a CHECK constraint in place, so the table is rebuilt once
// (SQLite's documented 12-step procedure), keeping every order and its id.
function migrateOrdersForStops(d) {
  const row = d.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'orders'`).get();
  if (!row || row.sql.includes(`'STOP'`)) return;
  const create = SCHEMA.match(/CREATE TABLE IF NOT EXISTS orders \(([\s\S]*?)\n\);/)[1];
  const oldCols = d.prepare('PRAGMA table_info(orders)').all().map((c) => c.name);
  d.exec('PRAGMA foreign_keys = OFF;');
  try {
    d.exec('BEGIN IMMEDIATE');
    d.exec(`CREATE TABLE orders_new (${create}\n);`);
    const cols = oldCols.join(', ');
    d.exec(`INSERT INTO orders_new (${cols}) SELECT ${cols} FROM orders;`);
    d.exec('DROP TABLE orders;');
    d.exec('ALTER TABLE orders_new RENAME TO orders;');
    d.exec('CREATE INDEX IF NOT EXISTS idx_orders_portfolio ON orders(portfolio_id);');
    d.exec('CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);');
    const bad = d.prepare('PRAGMA foreign_key_check').all();
    if (bad.length) throw new Error(`foreign key check failed after orders migration (${bad.length} rows)`);
    d.exec('COMMIT');
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  } finally {
    d.exec('PRAGMA foreign_keys = ON;');
  }
}

export function getDb() {
  if (!db) throw new Error('Database not initialised; call initDb() first');
  return db;
}

export const q = {
  get: (sql, ...params) => getDb().prepare(sql).get(...params),
  all: (sql, ...params) => getDb().prepare(sql).all(...params),
  run: (sql, ...params) => getDb().prepare(sql).run(...params),
};

// Runs fn atomically. Nested calls join the outer transaction, so a hedge or basket
// that fills several orders commits or rolls back as one unit.
export function tx(fn) {
  const d = getDb();
  if (txDepth > 0) return fn();
  txDepth++;
  d.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    d.exec('COMMIT');
    return result;
  } catch (err) {
    d.exec('ROLLBACK');
    throw err;
  } finally {
    txDepth--;
  }
}
