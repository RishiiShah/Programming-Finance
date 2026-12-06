# Programming Finance - Report #3

**Team:** Rishabh Shah, Om Patel, Chandan Bhopi

Paper Trader retrieves stock prices, suggests investments from historical technical
analysis, records virtual purchases and monitors portfolio gains and losses.
No real money or broker orders are involved.

## Install and run

Requirements: Node.js 24 LTS, npm, and internet access for current external quotes.
No database server or market-data API key is required.
Extract the ZIP, open a terminal inside `Report_3`, then run:

```bash
npm ci
npm run data:import
npm test
npm start
```

Open **http://localhost:3000**.
The importer creates local SQLite storage from the included historical CSV without
deleting portfolios. The 156 Jasmine specs use in-memory databases and mocked
external requests, without changing your portfolio database.

## Demonstration

1. **Setup:** register an investor, choose risk tolerance and create a portfolio
   with starting cash and a 1-, 2-, or 5-year horizon.
2. **Suggestions:** generate sector-diversified ideas ranked by historical technical
   strategies. **Strategy advisor** shows rules, signals, backtests and cost controls.
3. **Trade:** enter a ticker, share quantity and MARKET order, then Place order.
   A valid external quote records the virtual fill price, purchase time and shares,
   and debits imaginary cash. LIMIT orders wait for their price condition.
4. **Dashboard:** monitor equity, total return, realized/unrealized P&L, equity
   history and labelled winners/losers. The performance summary updates automatically;
   changed summaries also appear as in-app notifications at most once per minute
   while Dashboard is open.
5. **Historical simulation:** choose a trading algorithm, cash, allocation/risk limits,
   ATR stop, target, trailing behavior, costs and dates, then Run simulation.
   Results include equity versus buy-and-hold and a trade ledger. Each replay is
   isolated from existing portfolios. Blank dates use the latest 252 cached bars.

The background engine monitors held stocks and pending orders. Browser displays
poll every five seconds. Shared external quote refreshes are limited to once per
minute per ticker, with a second Yahoo host tried on failure.

## Required datasets

| File | Contents |
|---|---|
| `data/historical.csv` | Original Report #2 cache: 216,118 Yahoo daily OHLCV rows, 43 stocks, 2006-11-09 through 2026-11-03 |
| `data/realtime.csv` | 43 Yahoo snapshots captured for Report #3, with provider time, retrieval time and source URL |

Historical columns: `ticker,date,open,high,low,close,volume,source`.
Prices are USD per share; volume is shares.

Real-time columns:
`ticker,captured_at,as_of,price,prev_close,day_high,day_low,volume,currency,session_start,session_end,source,source_url`.
`captured_at` is retrieval time in UTC; `as_of` is provider trade time in UTC.
Session bounds are Unix seconds; source is `yahoo-live`, currency USD.
The snapshots were retrieved Sunday, November 22, 2026, Eastern time. Markets were
closed, so provider prices are from Friday, November 20. The CSV records that
capture and is not used to pretend old prices remain current. SPY, used by optional
benchmark analytics, is fetched separately when needed.

```bash
npm run data:capture  # capture new external observations in local SQLite
npm run data:export   # overwrite both CSVs with exports from local SQLite
```

## Freshness and offline mode

`npm start` uses Yahoo snapshots. Free data may be delayed, rate-limited or unavailable;
the public chart endpoint may change. Source, provider time and market state are
shown. Outside regular hours, virtual trades use the latest regular-session price,
labelled CLOSED. Retrievals older than two minutes cannot fill orders. During
weekday regular hours, provider trades older than twenty minutes are stale;
outside those hours the last session is accepted for up to five calendar days.
Holiday closures during weekday hours are conservatively blocked once prices age out.
Failed external retrieval never substitutes synthetic prices for external fills.
Stale/missing positions are labelled, affected totals estimated and invalid quotes
excluded from winner/loser rankings.

After importing history, `npm run demo` starts offline simulated-market trading
with labelled order-flow prices and pooled MARKET orders.
For a fresh synthetic-history database, run `PRICE_SOURCE=synthetic npm run seed`.
Synthetic and simulated prices remain separate from submitted external observations.

## Methods and limits

Algorithms: SMA50/200, SMA21/51 crossover, RSI14 reversion, RSI21 reversion,
RSI51 momentum, MACD12/26/9, Bollinger20/2, EMA20/50, prior-window Donchian20/10
breakout, RSI trend pullback and buy-and-hold.
The advisor ranks 31 strategy/cadence combinations. Risk tolerance controls
historical drawdown penalties. Close signals execute at the following open.

Replay uses whole shares, integer-cent cash, prior-bar ATR sizing and fee-inclusive
planned stop risk. Gaps can exceed planned risk and fill at the available open.
If a daily bar touches both stop and target, the stop is assumed first.
Trailing stops activate on the next bar. Open final holdings are marked at the last
close without a forced sale. The separate full-capital buy-and-hold benchmark has
no protective exits. Fixed per-side costs approximate fees/slippage; dividends,
taxes, exchange order books and partial fills are omitted.

Equity is cash plus shares times latest price. Total P&L is equity minus initial
cash. Holding P&L is shares times (price minus average purchase price); winners and
losers use unrealized dollar P&L. Research additionally provides indicators, risk,
sector scenarios and an offline analyst brief. Optional external news/LLM modes
require keys; core functionality does not. Kelly criterion is optional and omitted.

Configuration: `PORT` changes the HTTP port; `DB_FILE` selects SQLite storage;
`BACKTEST_COST_BPS` sets default per-side backtest costs (0-1000, default 0);
`LIVE_QUOTES=off` selects simulated-market mode.

`src/` contains server, storage and financial services; `public/` contains browser
code and bundled Chart.js; `scripts/` contains data utilities; `spec/` contains
Jasmine tests, configuration and fixtures. `npm ci` installs pinned dependencies
from `package-lock.json`.
