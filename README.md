# Report #3 submission - Paper Trader

**Team:** Rishabh Shah, Om Patel, Chandan Bhopi
**Due:** November 22, 2026

Paper Trader analyzes historical stock prices, suggests investments using technical
indicators, records virtual purchases, and monitors portfolio gains and losses.
No money or broker orders leave this application.

## Install and run the submission

Use Node.js 24 LTS (includes `node:sqlite`) and npm. From the extracted ZIP:

```bash
npm ci
npm run data:import
npm test
npm start
```

Open **http://localhost:3000**. Setup: register an investor, select risk tolerance,
and create a portfolio with starting cash and a 1-, 2-, or 5-year horizon.
Suggestions ranks historical strategies; Strategy shows rules and backtests.
Trade: enter a ticker, share quantity and MARKET order, then Place order.
The application records the provider price, shares, cash and purchase time.
Dashboard shows equity, return, realized/unrealized P&L, and labelled winners/losers.
Its performance notice updates automatically; changed summaries also appear as
in-app notifications at most once per minute while Dashboard is open.

Internet access is required for external quotes. No market-data API key is needed.
`npm start` uses Yahoo snapshots and disables simulated price impact. MARKET orders
fill immediately at a valid latest provider price; LIMIT orders wait for their
condition. The background engine refreshes held and pending-order tickers. Browser
polls every five seconds; shared server cache limits provider requests to once per
minute per ticker, with two concurrent monitoring requests and a mirror on failure.
No synthetic fallback is used for external quotes.

## Required files and data provenance

| Requirement | Included files or behavior |
|---|---|
| Program code | `src/`, `public/`, `scripts/`, dependency manifests |
| Jasmine tests | `spec/`; 156 offline specs including historical replay, Report #2 completion and Report #3 cases |
| Report #2 history | `data/historical.csv`: 216,118 original cached Yahoo daily OHLCV rows, 43 tickers, 2006-11-09 through 2026-11-03 |
| External quote data | `data/realtime.csv`: 43 provider snapshots captured for this submission; USD prices with provider and retrieval timestamps |
| Instructions | This README; earlier implementation documentation follows below |

Historical CSV columns: `ticker,date,open,high,low,close,volume,source`.
Its rows are exported from the existing Report #2 database without changing prices.
`data:import` rebuilds the historical cache without network access or deleting
portfolios. Daily dates are not trade timestamps. The included history covers the
43-stock universe; SPY, used by optional benchmark analytics, is fetched separately
when needed and is not part of this preserved Report #2 CSV.

Real-time CSV columns: `ticker,captured_at,as_of,price,prev_close,day_high,day_low,volume,currency,session_start,session_end,source,source_url`.
`captured_at` is retrieval time (UTC); `as_of` is provider trade time (UTC).
Session bounds are Unix seconds. Price fields are USD per share; volume is shares.
Source is `yahoo-live`; each row retains its request URL. The app records these same
snapshot fields in `live_quote`. CSV is evidence of the capture, not a replay feed
or a claim that these quotes remain fresh after extraction.

The capture occurred on Sunday, November 22, 2026, when US regular trading was
closed. Provider timestamps therefore identify Friday, November 20 prices.
`CLOSED` appears in the UI; paper trades outside regular hours use the latest
regular-session price. Free Yahoo data may be delayed, rate-limited or unavailable.
A response is not proof of an exchange streaming feed. See Yahoo's
[real-time quote explanation](https://help.yahoo.com/kb/SLN2321.html) and
[exchange/data-delay list](https://help.yahoo.com/kb/finance/article-exchanges-data-delays-sln2310.html).
The public chart endpoint used here is undocumented and may change.

Retrievals older than two minutes cannot fill orders. During weekday regular hours,
provider trade times older than twenty minutes are stale; outside those hours the
last session is accepted for up to five calendar days. Holiday closures during
weekday regular hours are conservatively blocked once the trade timestamp ages out.
An outage preserves the last observation with its original time; there is no
fabricated replacement. Stale positions are labelled and excluded from winner/loser
rankings; totals using stale/missing quotes are explicitly estimated.

## Reproduce or refresh the datasets

```bash
npm run data:capture  # retrieve external snapshots for all 43 stocks
npm run data:export   # export historical.csv and realtime.csv from local database
npm run submit       # rebuild output/Report_3_Shah_Patel_Bhopi.zip; needs Python 3
```

Keep submitted CSV files if preserving the original capture is important; export
overwrites them. `DB_FILE` selects another SQLite file. `LIVE_DB` optionally selects
a separate capture database for `data:export`.

The ZIP uses `docs/submission-readme.md` as its standalone `README.md`. It contains
application code, Jasmine tests, both CSVs, dependency manifests and the vendored
chart library's required license. Internal runbooks, development notes, older
reports, assignment PDFs, packaging tools, `.git`, installed dependencies and local
databases are excluded. The archive's package scripts omit repository-only `submit`.

For offline simulated trading with moving prices:

```bash
PRICE_SOURCE=synthetic npm run seed
npm run demo
```

`demo` sets `LIVE_QUOTES=off` and retains the earlier order-flow simulation and
cross-investor baskets. All synthetic and simulated data are labelled. Neither is
part of the submitted external-quote CSV. Tests mock network requests and use fresh
in-memory databases; they do not modify your portfolio database.

### Stop orders and stop-losses

Trade offers a third order type, **STOP**. A sell stop waits until the price falls to
or below the stop price, then sells at the market; a buy stop waits until the price
rises to or above it, then buys at the market. A stop must start on the correct side
of the current price. Because it becomes a market order, a fast drop or gap can fill
it below the stop; the console notes how far. A sell stop reserves its shares and a
buy stop reserves cash at the stop price plus the 2% market buffer.

A MARKET or LIMIT buy can carry an optional **stop-loss** (`stopLossPrice`, below the
buy price). Nothing is placed until the buy fills; the same transaction then creates
a SELL STOP for those shares, linked by `parent_order_id`. If the price already fell
through the stop before the buy filled, the stop triggers on the next engine cycle.
Cancel the stop first to sell those shares another way.
API: `POST /api/orders` with `{"type":"STOP","side":"SELL","stopPrice":90,...}` or
`{"type":"MARKET","side":"BUY","stopLossPrice":92,...}`. Older databases are migrated
automatically on start (orders are kept).

### Practice market (learn to trade with real uncertainty)

```bash
npm run practice   # http://localhost:3000, random practice prices, 10 s basket window
```

With live quotes off, the simulated market defaults to **practice** mode
(`MARKET_SIM_MODE=practice`; `anchored` restores the earlier small wiggle around the
last close). Prices follow a random walk using each stock's own one-year historical
volatility. A shared market factor makes stocks move together, so a whole portfolio
can fall at once. Random market moods (calm, bull run, bear market, volatile) change
the drift and size of moves, and occasional simulated company news (±2–8%) and
market-wide shocks (±3–7%) jump prices. Nothing pulls prices back to the real close,
so trades can end in profit or at a real loss. In a 500-run check over ten simulated
days, about half of five-stock portfolios lost money (typical range −8% to +8%).

Simulated time is fast: one trading day every `MARKET_SIM_TICKS_PER_DAY` ticks
(default 12, about a minute). The Dashboard shows the mood, simulated day and a
news feed, and the equity line turns red below the starting cash. Historical bars,
backtests and the strategy advisor are unchanged. `GET /api/market/live` includes a
`practice` object (mood, day, recent events).

## Methods and validation

SMA 50/200, SMA 21/51, EMA20, RSI14, RSI21, RSI51, MACD12/26/9 and Bollinger20/2
provide technical signals. Strategy ranking evaluates SMA 50/200, SMA 21/51 crossover,
RSI14 reversion, RSI21 reversion (35/65 bands), RSI51 momentum (above 55 / below 45),
MACD, Bollinger, EMA trend, Donchian breakout, RSI trend-pullback and buy-and-hold
rules over historical windows (31 strategy/cadence combinations); risk tolerance
controls drawdown penalties. Research adds 21- and 51-trading-day relative strength
versus SPY next to the 3/6/12-month values; SMA 21/51, RSI 21/51 and 21-day
relative strength also feed the composite score. Signals at a close
execute at the next open in backtests. Execution costs default to zero; optional
per-side basis points represent combined fees and slippage. Dividends and taxes
are excluded. The optional Kelly criterion is not implemented.
Portfolio equity is cash plus shares times latest quoted prices. Total P&L is
equity minus initial cash; each holding's unrealized P&L is shares times
(latest price minus average purchase price). Winners and losers are ranked by
unrealized dollar P&L, not daily price change.

The Report #3 Jasmine cases cover capture timestamps, immutable history, cache and
concurrent requests, rate-limit mirror retry, outage behavior, invalid metadata,
stale/open/closed-session quotes, virtual fills, gain/loss summaries and CSV escaping.
Earlier tests retain indicator, backtest, reservation, basket, hedge and AI checks.
There is no authentication or real brokerage integration; run as a local course demo.

## Report #2 completions

**Strategy:** choose **Include costs**, set **Basis points per side**, then Analyze.
The app recomputes all rankings after costs and compares the selected rule's return
with that same rule at zero cost. The chart shows both runs; the comparison also
identifies the best zero-cost rule. Costs apply at each actual next-open buy and
sell. An open final holding is marked to the last close without inventing an exit.
For example, a flat-price round trip at 100 bps per side ends with
`0.99 / 1.01 = 0.980198` of initial capital, a 1.9802% loss.

`BACKTEST_COST_BPS=10 npm start` sets a server default of 10 bps (0.10%) per side.
Accepted range is 0-1000 bps. Strategy's controls override that default per request;
Suggestions and stock-brief backtest facts use the server default. Each response
labels its cost assumption; recommendation cache keys include that assumption.
API: `GET /api/strategy/AAPL?horizon=1&risk=MEDIUM&costBps=10`.

**Research:** select a portfolio and use **Sector price scenario**. Enter percentage
changes for held sectors, then Calculate scenario. Each holding's gain/loss is its
current market value times its sector shock. Cash remains fixed; unspecified
sectors are unchanged. The panel shows position contributions, equity change and
projected equity alongside the existing benchmark-beta stress test.
API: `POST /api/portfolios/1/stress` with JSON
`{"sectorShocks":{"Information Technology":-0.2,"Health Care":0.1}}`.
API shocks are decimal changes (-1 to +1); UI inputs are percentages (-100 to +100).
Missing quotes suppress portfolio scenario totals; stale estimates are labelled.
These are direct hypothetical price changes, without correlated or secondary effects.

SQLite remains the selected database. MySQL migration was conditional and is not
required by the available Report #3 instructions; no database migration is needed
to run this submission. See `docs/report-2-completions.md` for completion evidence.

## Historical trading simulations

Open **Historical simulation** in the sidebar. Select a ticker and algorithm, set
starting cash, allocation and planned-risk limits, ATR stop distance, optional
profit target, trailing-stop behavior, costs and dates, then **Run simulation**.
Blank dates replay the latest 252 cached daily bars; an end date with blank start
replays up to 252 bars ending at that date. At least 200 preceding warm-up bars
are required. The page shows strategy and full-allocation buy-and-hold equity,
return, drawdown, Sharpe, volatility, win rate, fees, open position and every fill.

Signals execute at the next open. Sizing uses the previous completed bar's ATR,
whole shares, cent-based cash and a fee-inclusive planned stop risk. Protective
exits run on every bar, even with weekly/monthly signal checks. An opening gap
uses the actual open; if stop and target both fall inside a daily bar, the stop
is assumed first. Trailing stops update after the close for the next bar.
Gaps can exceed planned risk. All selected signals, including the always-long
signal, use replay risk controls; the separate full-capital buy-and-hold benchmark
has no protective exits. No replay alters your virtual portfolio or order ledger.

API: `GET /api/simulations/strategies`, then `POST /api/simulations/AAPL` with, for example:

```json
{"strategy":"DONCHIAN_BREAKOUT","initialCash":100000,"allocationPct":0.25,"riskPct":0.01,"stopAtr":2,"takeProfitR":3,"trailingStop":true,"costBps":10,"frequency":"DAILY"}
```

Detailed rules, model limits and verification: `docs/historical-simulation.md`.

---

# Earlier project documentation

Server-side paper-trading simulator implementing the conceptual design in
*Project Report #1* (Shah, Patel, Bhopi), plus the research analytics and grounded
AI analyst brief proposed in *Project Report #2*. No real money or securities are traded.

## Run it

```bash
npm install
npm run demo:reset       # wipe the local DB, cache 20y of prices for 43 stocks + 2 demo investors
npm run demo             # http://localhost:3000 with a 15s basket window
npm start                # normal run (45s basket window)
npm run refresh          # re-download quotes if the cached ones have gone STALE
npm test                 # 156 Jasmine specs (no network; external calls are mocked)
```

`DEMO.md` is the presentation runbook: one step per use case, expected numbers, timings,
and what to do if the network or a quote fails. `DEMO_GUIDE.md` is the detailed presenter's
guide: what every screen and control does, what happens behind it, and what to say.

Environment options: `PORT` (3000), `PRICE_SOURCE` (`yahoo` | `synthetic`),
`QUOTE_MAX_AGE_DAYS` (5), `BASKET_WINDOW_SEC` (45), `MARKET_BUY_BUFFER` (0.02),
`DB_FILE` (`data/papertrade.db`), the simulated market controls `MARKET_SIM`
(`on` | `off`), `MARKET_SIM_TICK_MS` (5000), `MARKET_SIM_TICK_VOL` (0.001),
`MARKET_IMPACT_COEF` (0.05), `MARKET_LIQUIDITY_FRACTION` (0.001),
`MARKET_MIN_IMPACT_BPS` (2), `MARKET_MAX_IMPACT` (0.05), `MARKET_SNAPSHOT_MS` (5000),
and for the optional news panel `TAVILY_API_KEY`, `NEWS_TTL_HOURS` (6),
`NEWS_MAX_ITEMS` (5).

Report #2 adds: `AI_MODE` (`template` default | `llm` | `off`), `AI_BASE_URL`
(`https://api.openai.com/v1`), `AI_API_KEY` (empty; server-side only), `AI_MODEL`
(`gpt-4o-mini`), `AI_TIMEOUT_MS` (20000), `AI_BRIEF_TTL_MIN` (15), `BENCHMARK` (`SPY`),
`RISK_FREE_RATE` (0), `RISK_PER_TRADE_PCT` (0.01), and `RISK_WINDOW_DAYS` (252).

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

Report #2 adds supporting modules: `stats.js` (shared statistics), `analytics.js` (per-ticker
analytics and market overview), `risk.js` (portfolio risk), `brief.js` (facts, templates, cache),
`verify.js` (LLM output validation), and `llm.js` (optional OpenAI-compatible client).

## Simulated live market (Report #2)

The professor asked for prices that actually move when people buy and sell. `src/services/market.js`
keeps one intraday quote per ticker in the `sim_quote` table and updates it on every engine tick:

- **Market noise:** a mean-reverting random walk around a fair price anchored to the last real
  close, so the simulation fluctuates without drifting away from the cached daily data.
- **Order flow:** a square-root market-impact model. A BUY moves the price up, a SELL moves it
  down; half of the impact is permanent (it moves the fair price) and half decays on later ticks.
- **Fills:** MARKET orders execute at the post-impact price they create. LIMIT orders keep their
  limit semantics and the market moves after the fill. Pooled baskets get one shared price.
- **Equity:** every valuation is marked to the simulated quote, so total equity changes even when
  no trade is placed. The dashboard polls every 5 seconds and updates the KPI cards, holdings,
  allocation and equity chart in place.
- **Data provenance:** simulated quotes report `source: "simulated"` with
  `underlyingSource: "yahoo" | "synthetic"` and `anchorAsOf`, so simulated prices are never
  confused with market data. Historical `price_bar` rows are never modified by the simulation.
- **Off switch:** `MARKET_SIM=off` restores the original static-quote behaviour. The test suite
  forces the simulation off so specs stay deterministic.

The dashboard also shows a **Live simulated market** panel with the biggest movers. `GET
/api/market/live` returns the current simulated quotes, and `GET /api/market/status` reports the
tick settings.

## Research analytics and the grounded AI brief (Report #2)

The **Research** page (`#research`) adds the layer traders actually consult before an order:

- **Trader analytics** — composite trend/momentum/mean-reversion/volume score with component
  contributions, ADX/DI, ATR and ATR %, Stochastic, OBV, ROC, VWAP, Donchian bounds, Bollinger
  width percentile, multi-timeframe alignment, support/resistance, 52-week range, and an
  ATR-based stop with risk-per-share position sizing.
- **Benchmark-relative metrics** — beta, annualized alpha, correlation and 63/126/252-day
  relative strength versus `SPY`. Missing or short overlap returns `null`; nothing is estimated.
- **Stock and portfolio risk** — volatility, Sharpe, Sortino, Calmar, maximum drawdown,
  VaR/CVaR, HHI and effective positions, sector weights, pairwise correlation matrix, portfolio
  heat, and a `−10% SPY × beta` stress test.
- **Market overview** — breadth above SMA 50/200, advancers/decliners, average RSI, risk-on /
  neutral / risk-off regime, and sector 3-month relative strength, cached for five minutes.
- **Grounded AI analyst brief** — the server builds a typed facts packet first, then either a
  deterministic offline template or an optional OpenAI-compatible LLM narrates it. LLM output
  is rejected unless every cited fact ID exists, the prose contains no digits, `%` or `$`, no
  banned advice phrase is used, and the schema/length limits pass. Failed generation falls back
  to the template with a visible reason. Every brief is cached in `ai_brief` with its facts
  hash and prompt version.

The central rule is enforced structurally: **the application computes every number and the brief
only narrates facts it was given**. The brief is display-only — there is no path from it to an
order, fill, quote, holding or strategy score. News headlines remain context only. Default
`AI_MODE=template` needs no key and works offline; `AI_MODE=off` hides the brief entirely.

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
- **Backtests:** signals at a bar's close execute at the next bar's open; per-side costs are configurable and default to zero.
- **Equity history:** each valuation (creation, every fill, and every engine tick while the
  simulated market is on; once a minute when it is off) is stored in `portfolio_snapshot` and
  drawn as the dashboard's equity line. Snapshots are display-only — balances always come from
  `portfolio`/`holding`, never from this table.
  Read it with `GET /api/portfolios/:id/history?limit=300` (oldest first).
- **News context (optional, Report #1 §5):** with `TAVILY_API_KEY` set, the strategy page shows
  recent headlines from Tavily, cached in `news_item` for 6 h. Without a key the panel is not
  rendered at all. Headlines are context only: they never touch quotes, fills, backtests or
  scores, and the app is fully functional with the feature off.
- **Analytics and risk (Report #2):** all metrics are computed on demand from cached bars; the
  benchmark is a cached `SPY` series seeded alongside the universe. Short overlap or a missing
  benchmark yields `null` and a visible caveat, never a fabricated zero.
- **Grounded AI brief (Report #2):** the default is the deterministic offline template. LLM mode
  is opt-in, server-side, timeout-bounded, cached for 15 minutes and throttled per subject.
  Verification drops uncited entries, rejects digits/`%`/`$`, banned advice phrases and schema
  violations, and falls back to the template if too much is dropped.

## API at a glance

| Method | Path | Use case |
|---|---|---|
| `GET/POST` | `/api/investors` · `PATCH /api/investors/:id` | UC-1 register, list, update risk tolerance |
| `POST` | `/api/portfolios` | UC-2 create a portfolio |
| `GET` | `/api/portfolios/:id` (`?announce=1` to log) | UC-8 valuation: cash, market value, equity, return |
| `GET` | `/api/portfolios/:id/history` | equity snapshots for the dashboard chart |
| `GET` | `/api/portfolios/:id/suggestions?n=20` | UC-3 ranked, sector-capped picks |
| `GET` | `/api/strategy/:ticker?horizon=2&risk=LOW` | UC-4 rules, schedule, backtest |
| `GET` | `/api/strategy/:ticker?costBps=10` | cost-adjusted rankings and matching zero-cost comparison |
| `POST` | `/api/portfolios/:id/stress` | user-defined sector price shocks, position P&L and projected equity |
| `GET` | `/api/simulations/strategies` | available replay algorithms, rules and signal cadences |
| `POST` | `/api/simulations/:ticker` | historical replay, protective exits, equity curve and trade ledger |
| `POST` | `/api/orders`, `POST /api/orders/:id/cancel` | UC-5 place / cancel |
| `POST` | `/api/hedges/optimize`, `/api/hedges`, `/api/hedges/:id/unwind` | UC-6 coupled investment |
| `GET` | `/api/stocks/:ticker/quote`, `/chart`, `/news` | quote freshness, indicator panel, optional headlines |
| `GET` | `/api/stocks/search?q=AA&limit=10` | Trade typeahead: universe and cached tickers plus Yahoo US stock/ETF search (`TICKER_SEARCH=off` for local only) |
| `GET` | `/api/stocks/:ticker/analytics?horizon=&risk=&bench=` | Report #2 trader analytics, levels, sizing |
| `GET` | `/api/stocks/:ticker/brief?horizon=&risk=&mode=&force=1` | grounded brief plus its facts packet |
| `GET` | `/api/portfolios/:id/risk?window=252&bench=SPY` | beta, volatility, VaR, heat, stress, correlations |
| `GET` | `/api/portfolios/:id/brief?mode=&force=1` | portfolio brief plus its facts packet |
| `GET` | `/api/market/overview` | breadth, regime, sector relative strength |
| `GET` | `/api/ai/status` | brief mode, whether an LLM key is configured, cache TTL |
| `GET` | `/api/market/live`, `/api/market/status` | simulated quotes, biggest movers, tick settings |
| `GET` | `/api/baskets` | UC-7 pooled orders and their fills |
| `POST` | `/api/engine/cycle?force=1` | close open basket windows now (the demo button; the background engine never forces) |
