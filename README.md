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
npm test                 # 61 Jasmine specs
```

`DEMO.md` is the presentation runbook: one step per use case, expected numbers, timings,
and what to do if the network or a quote fails. `DEMO_GUIDE.md` is the detailed presenter's
guide: what every screen and control does, what happens behind it, and what to say.

Environment options: `PORT` (3000), `PRICE_SOURCE` (`yahoo` | `synthetic`),
`QUOTE_MAX_AGE_DAYS` (5), `BASKET_WINDOW_SEC` (45), `MARKET_BUY_BUFFER` (0.02),
`DB_FILE` (`data/papertrade.db`), and for the optional news panel `TAVILY_API_KEY`,
`NEWS_TTL_HOURS` (6), `NEWS_MAX_ITEMS` (5).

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
- **Price provider:** Yahoo Finance chart API (daily bars, no key), tried on `query1` then the
  `query2` mirror. If both are unreachable, universe stocks fall back to clearly-labelled
  *synthetic* data. Every quote reports its `source`, so synthetic prices are never mistaken
  for market data.
- **Quote freshness:** a quote older than 5 calendar days is `STALE`; no order fills against it.
- **Splits/dividends:** Yahoo OHLC is split-adjusted, not dividend-adjusted; returns exclude dividends.
- **Market buy buffer:** 2 % above the quote is reserved.
- **Basket rule:** executes only with members from ≥ 2 different investors; otherwise each order fills individually.
- **Backtests:** signals at a bar's close execute at the next bar's open; no transaction costs.
- **Equity history:** each valuation (creation, every fill, and once a minute from the engine) is
  stored in `portfolio_snapshot` and drawn as the dashboard's equity line. Snapshots are
  display-only — balances always come from `portfolio`/`holding`, never from this table.
  Read it with `GET /api/portfolios/:id/history?limit=300` (oldest first).
- **News context (optional, Report #1 §5):** with `TAVILY_API_KEY` set, the strategy page shows
  recent headlines from Tavily, cached in `news_item` for 6 h. Without a key the panel is not
  rendered at all. Headlines are context only: they never touch quotes, fills, backtests or
  scores, and the app is fully functional with the feature off.

## API at a glance

| Method | Path | Use case |
|---|---|---|
| `GET/POST` | `/api/investors` · `PATCH /api/investors/:id` | UC-1 register, list, update risk tolerance |
| `POST` | `/api/portfolios` | UC-2 create a portfolio |
| `GET` | `/api/portfolios/:id` (`?announce=1` to log) | UC-8 valuation: cash, market value, equity, return |
| `GET` | `/api/portfolios/:id/history` | equity snapshots for the dashboard chart |
| `GET` | `/api/portfolios/:id/suggestions?n=20` | UC-3 ranked, sector-capped picks |
| `GET` | `/api/strategy/:ticker?horizon=2&risk=LOW` | UC-4 rules, schedule, backtest |
| `POST` | `/api/orders`, `POST /api/orders/:id/cancel` | UC-5 place / cancel |
| `POST` | `/api/hedges/optimize`, `/api/hedges`, `/api/hedges/:id/unwind` | UC-6 coupled investment |
| `GET` | `/api/stocks/:ticker/quote`, `/chart`, `/news` | quote freshness, indicator panel, optional headlines |
| `GET` | `/api/baskets` | UC-7 pooled orders and their fills |
| `POST` | `/api/engine/cycle?force=1` | close open basket windows now (the demo button; the background engine never forces) |
