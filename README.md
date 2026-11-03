# Paper Trader — Programming Finance Project

Server-side paper-trading simulator implementing the conceptual design in
*Project Report #1* (Shah, Patel, Bhopi). No real money or securities are traded.

## Run it

```bash
npm install
npm run demo:reset       # wipe the local DB, cache 20y of prices for 43 stocks + 2 demo investors
npm run demo             # http://localhost:3000 with a 15s basket window
npm start                # normal run (45s basket window)
npm run refresh          # re-download quotes if the cached ones have gone STALE
npm test                 # 30 Jasmine specs
```

`DEMO.md` is the presentation runbook: one step per use case, expected numbers, timings,
and what to do if the network or a quote fails.

Environment options: `PORT` (3000), `PRICE_SOURCE` (`yahoo` | `synthetic`),
`QUOTE_MAX_AGE_DAYS` (5), `BASKET_WINDOW_SEC` (45), `MARKET_BUY_BUFFER` (0.02),
`DB_FILE` (`data/papertrade.db`).

Stack: Node ≥ 22.5, Express 5, `node:sqlite`, plain ES-module front end, Chart.js 4.4.1
vendored in `public/vendor/` so the UI works offline. No build step.

## How the code maps to the eight concepts

| Concept | File | Report operations implemented |
|---|---|---|
| Investor | `src/services/investor.js` | register, updateRiskTolerance |
| Portfolio | `src/services/portfolio.js` | create, suggestStocks(n=20), getValue/getPerformance (`getSummary`) |
| Stock | `src/services/stock.js` | loadHistory (Yahoo, cached), getQuote (OK/STALE/NO_DATA), resample |
| Technical Indicator | `src/services/indicators.js` | SMA, EMA, RSI, MACD, Bollinger; causal compute, signalAt |
| Trading Strategy | `src/services/strategy.js` | backtest over every horizon-length window, recommend, current signals |
| Order | `src/services/orders.js` | place (reserve), cancel, fill (atomic, once-only), reject |
| Hedge | `src/services/hedge.js` | findCandidates, optimize (long-only min-variance), execute (all-or-none), unwind |
| Basket Trade | `src/services/basket.js` | addOrder, submit at cutoff, shared-price allocate, fail → PENDING |

`src/services/engine.js` runs the automatic actions every 5 s (basket cutoffs,
marketable LIMIT orders). `src/server.js` exposes the REST API; `public/` is the web UI.
Every outcome is also printed to the server console (and shown on the Console page).

## Decisions taken for this first build (Report #1, Section 8)

- **Storage:** SQLite via Node's built-in `node:sqlite`, so the app runs with no DB server.
  Tables and columns follow the MySQL list in Section 5; money is integer cents.
  Porting to MySQL means swapping `src/db.js`.
- **Price provider:** Yahoo Finance chart API (daily bars, no key). If it is unreachable,
  universe stocks fall back to clearly-labelled *synthetic* data.
- **Quote freshness:** a quote older than 5 calendar days is `STALE`; no order fills against it.
- **Splits/dividends:** Yahoo OHLC is split-adjusted, not dividend-adjusted; returns exclude dividends.
- **Market buy buffer:** 2 % above the quote is reserved.
- **Basket rule:** executes only with members from ≥ 2 different investors; otherwise each order fills individually.
- **Backtests:** signals at a bar's close execute at the next bar's open; no transaction costs.
