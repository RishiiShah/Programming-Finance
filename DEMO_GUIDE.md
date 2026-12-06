# Paper Trader — presenter's guide

This is the detailed companion to `DEMO.md`. `DEMO.md` is the short runbook (commands +
one line per use case). This document explains **what every screen and control does, what
happens behind it, and what to say while it happens**, so anyone on the team can present
without having written the code.

- Audience: whoever is driving the demo, and anyone answering questions afterwards.
- Length: about 8 minutes of demo, plus this guide for preparation.
- Everything here is simulated. No real money, securities, or broker connection is involved.

---

## 1. The 30-second explanation

> Paper Trader is a server-side simulator for an individual investor. It downloads up to
> 20 years of daily prices for 43 large-cap stocks, backtests eight rule-based strategies
> over every historical window of the chosen horizon, and recommends a strategy plus how
> often to check it. The investor can then place simulated MARKET and LIMIT orders, group
> compatible orders from different investors into one basket, and execute a long-only
> minimum-variance hedge. Report #2 adds trader analytics, portfolio risk, a market-regime
> view, and a grounded AI analyst brief that narrates computed facts without inventing
> numbers. Every action is recorded in SQLite, and every outcome is printed to the server
> console as well as shown in the browser.

The browser UI is a thin client over a REST API. Closing the browser loses nothing; the
database and the engine keep running.

---

## 2. Before you present

### 2.1 Commands, in order

```bash
cd "Final Project"
npm install            # once per machine
npm run demo:reset     # wipe the DB, re-cache 20 years of prices, create Alice + Bob
npm run refresh        # only if the DB is more than a few days old (quotes go STALE)
npm run demo           # http://localhost:3000, basket window shortened to 15 s
```

What each command does:

| Command | What it actually does | How long |
|---|---|---|
| `npm install` | Installs Express and Jasmine. The UI has no build step. | seconds |
| `npm run demo:reset` | Deletes `data/papertrade.db`, downloads/caches 20 years of daily bars for 43 tickers, registers **Demo Alice** (LOW, 2-year, $100,000) and **Demo Bob** (HIGH, 5-year, $50,000). | ~10–60 s |
| `npm run refresh` | Re-downloads the latest quote for every cached ticker so orders do not hit `STALE`. | ~5–20 s |
| `npm run demo` | Starts the server on port 3000 with `BASKET_WINDOW_SEC=15`. | instant |
| `npm start` | Normal run, 45-second basket window. | instant |
| `npm test` | Runs the Jasmine suite (156 specs). | About 1 s |

`npm run demo` keeps running in the foreground. Keep that terminal visible: it is the
"server console" the assignment asks for. The Console page in the browser mirrors the same
feed.

### 2.2 Checklist

- [ ] `npm test` → **156 specs, 0 failures**
- [ ] `curl -s localhost:3000/api/investors` shows Demo Alice and Demo Bob
- [ ] Browser at 100 % zoom, window at least 1280 px wide (1366 or 1512 is ideal)
- [ ] You can see both the browser and the terminal
- [ ] Fresh DB: Dashboard shows $100,000 and no positions

### 2.3 What is already seeded

| Investor | Risk | Portfolio | Cash | Horizon |
|---|---|---|---|---|
| Demo Alice | LOW | Alice 2y | $100,000 | 2 years |
| Demo Bob | HIGH | Bob 5y | $50,000 | 5 years |

Two investors exist specifically so UC-7 (basket aggregation) can be demonstrated without
registering anyone mid-demo.

---

## 3. The mental model: what happens to an order

```
 place order
     │
     ├─ validate ticker, quantity, cash/shares
     ├─ reserve cash (BUY) or shares (SELL)
     │
     ├─ MARKET, non-hedge ──► BASKETED ──► at cutoff: ≥2 investors? ──► FILLED at one quote
     │                                            └─ 1 investor ──────► FILLED individually
     ├─ LIMIT ─────────────► PENDING ────► engine checks every 5 s ──► FILLED when marketable
     │                                        └─ not marketable ────► stays PENDING
     └─ cannot afford ─────► REJECTED (reservation released, balances untouched)
```

Important consequences, which are good things to say out loud:

- **Reserved cash is still your cash.** `available = cash − reserved`, so two pending buys
  cannot spend the same dollar. That is the Report #1 "$100 vs two $80 orders" example.
- **A MARKET order is not filled instantly.** It joins a basket and fills at the cutoff
  (15 s in demo mode), or immediately if you press *Run trading cycle now*.
- **A fill is atomic.** Cash, holdings, reservation, order status and the equity snapshot
  change in one SQLite transaction. A failure rolls all of it back.
- **An order can complete only once.** The fill function refuses anything not `PENDING` or
  `BASKETED`, so a retry cannot double-fill.

The background engine ticks every 5 seconds and does four things: move the simulated market,
submit due baskets, fill marketable LIMIT orders, and record an equity snapshot. With the
simulated market on, a snapshot is written every tick; with `MARKET_SIM=off` it is throttled
to once a minute.

---

## 4. Screen-by-screen

The left navigation is labelled with the use case each screen demonstrates. The top bar
always shows the selected **Investor** and **Portfolio**; changing either re-renders the
current screen.

### 4.1 Setup — UC-1 and UC-2

**What it is for:** create an investor, set risk tolerance, create a portfolio with a
1-, 2- or 5-year horizon.

**What you see**

- *Register investor*: name, risk tolerance (`LOW` / `MEDIUM` / `HIGH`), **Register**.
- A table of investors. Each row has a risk-tolerance dropdown that saves immediately.
- *Create portfolio*: name, starting cash, horizon, **Create**.
- A table of that investor's portfolios with ID, name, horizon and cash.

**Do this**

1. Register `Demo Carol`, risk `MEDIUM`.
2. Create portfolio `Carol 1y`, cash `100000`, horizon `1 year`.

Creating the portfolio selects it automatically and the dashboard becomes reachable.

**Behind the scenes:** `POST /api/investors` and `POST /api/portfolios`. Cash balances are
stored as integer cents (`initial_cash_cents`, `cash_cents`, `reserved_cash_cents`), so
balances never suffer floating-point drift; prices are converted only for valuation. A
snapshot at the initial cash is written immediately, so the equity chart has a starting point.

**Console line**

```
UC-1 Registered investor #3 "Demo Carol" (MEDIUM)
UC-2 Portfolio #3 "Carol 1y" created for investor #3: horizon 1y, cash $100,000.00
```

**Say this:** "Investor owns portfolios. Horizon is a portfolio field, because the same
person can have a 1-year sandbox and a 5-year retirement account. Cash and availability are
printed, not just shown."

**Likely question — "Why is cash an integer?"** Because cents-as-integers avoids floating
point drift in balances; formatting to dollars happens only at the edges.

---

### 4.2 Dashboard — UC-8

**What it is for:** value the portfolio: cash, market value, equity, return, P&L.

**What you see**

- Five KPI cards: **Total equity**, **Available cash** (with reserved underneath),
  **Market value**, **Unrealized P&L**, **Realized P&L**.
- **Live simulated market** card: a pulsing dot, tick interval, last update and the biggest
  movers with price and change %.
- **Portfolio risk** card: beta, annualized volatility, Sharpe, max drawdown, VaR/CVaR,
  portfolio heat, concentration, benchmark/portfolio return and the `−10% × beta` stress loss.
- **Market regime** card: breadth above SMA 50/200, advancers/decliners, average RSI,
  risk-on / neutral / risk-off and the strongest sectors versus SPY.
- A price-freshness line: `n/m quotes OK · oldest Nh · simulated order flow`.
- **Equity since inception** line chart, with a dashed line at the initial cash. The line
  gains a point every market tick, so it visibly moves.
- **Holdings** table: ticker, shares (and reserved shares), average cost, last price with
  change %, value, unrealized P&L, `SIM`/quote status.
- **Allocation** doughnut: cash plus each holding.
- **Recent orders** (last 10).
- **Refresh** button: re-fetches and re-renders. It does not re-download prices.

The whole live section updates in place every 5 seconds: KPIs, holdings, allocation,
movers and the equity line. The page does **not** reload, so charts and scroll position
survive.

**Do this:** select `Carol 1y` (or `Alice 2y` after trading) and walk the cards left to
right.

**Behind the scenes**

```
market value = Σ shares × latest valid quote
equity       = cash + market value
return       = (equity − initial cash) / initial cash
```

Quotes marked `STALE` (older than 5 calendar days) or `NO_DATA` are **excluded** from market
value and counted in `unpricedHoldings`; the simulator never invents a price to make the
total look complete. The equity line comes from `portfolio_snapshot` and is display-only —
balances always come from the `portfolio` and `holding` tables.

With the simulated market on, `getQuote` returns the intraday `sim_quote`, anchored to the
last real daily close. Each engine tick applies mean-reverting market noise, and each fill
applies square-root order-flow impact: a buy pushes the price up, a sell pushes it down.
MARKET orders pay the post-impact price; LIMIT orders keep their limit and the market moves
afterwards. Simulated quotes are labelled `source: simulated` with `underlyingSource` and
`anchorAsOf`, so they are never confused with real market data. `MARKET_SIM=off` restores
the original static-quote behaviour and the 5-day `STALE` rule.

**Console line**

```
UC-8 Portfolio #3 "Carol 1y": cash $100,000.00, market value $0.00, equity $100,000.00, return 0.00%
```

**Say this:** "Equity is cash plus what the shares are worth right now. The dashed line is
where we started, so the gap is the return. Reserved cash is money already committed to
open buys — it is still ours, but it is not available to spend again."

**Likely question — "Why is return 0.00 % after the hedge?"** Because the hedge buys shares
at the current quote, so cash falls by exactly the market value added (ignoring the small
bid/ask-style buffer). Return moves when prices move or when a sell realises a gain.

---

### 4.3 Suggestions — UC-3

**What it is for:** rank roughly 40 stocks and return a diversified set of about 20.

**What you see:** a *How many* field (5–40, default 20) and **Generate suggestions**. The
result table shows rank, stock, sector, best strategy, check frequency, median return,
worst window, worst drawdown, score, current signal, last price, and two buttons per row:
**Advice** and **Trade**.

**Do this:** click **Generate suggestions**. Point at the first five rows, then at the
sector column.

**Behind the scenes:** for each stock in the 43-name universe, the server backtests the
stock's best rule over every non-overlapping window of the portfolio's horizon, scores it
(`median Sharpe + risk penalty × worst drawdown`), ranks all stocks, then walks the ranking
and keeps at most **2 per sector** until `n` picks are reached. That is why 20 picks span
about 11 sectors rather than clustering in technology.

The first run may take 30–60 seconds because it downloads and caches history for every
ticker. After that it is under a second.

**Console line**

```
UC-3 Suggested 20 stocks across 11 sectors for portfolio #3 (1y, MEDIUM)
```

**Say this:** "This is not a list of the highest-return stocks. It is the stocks whose best
rule held up across every historical window of this horizon, penalised for the worst
drawdown, then diversified by sector. The score is a simulated comparison, not a forecast."

**Buttons:** **Advice** opens the Strategy page with that ticker prefilled. **Trade** opens
the Trade page with that ticker prefilled.

---

### 4.4 Strategy advisor — UC-4

**What it is for:** recommend a rule set and a check schedule for one stock and horizon.

**What you see**

- Inputs: **Ticker**, **Horizon** (1/2/5 years), **Risk tolerance**, **Analyze**.
- A recommendation card: strategy name, check frequency, the exact entry/exit rules,
  signal now, windows tested (with date range), median return, worst window, worst
  drawdown, median Sharpe, average trades per window.
- **Return per N-year window** bar chart: one bar per historical window, green/red.
- Price chart with close, SMA 50, SMA 200 and Bollinger bands, plus an RSI panel.
- A **Bars** selector (`DAILY` / `WEEKLY` / `MONTHLY`) that recomputes the indicator panel
  and charts from resampled bars. The recommendation itself stays a daily-bar backtest;
  the note under the heading says so.
- A ranked table of every rule/schedule combination, with the score formula underneath.

**Do this:** ticker `AAPL`, horizon `2`, risk `LOW` → **Analyze**. Then switch **Bars** to
`WEEKLY`, then `MONTHLY`, and point at the changed indicator panel.

**Behind the scenes:** eleven rule sets — SMA 50/200 trend, SMA 21/51 crossover, RSI 14
reversion, RSI 21 reversion, RSI 51 momentum, MACD, Bollinger, EMA trend, Donchian
breakout, RSI trend pullback, and buy-and-hold. The first ten use daily, weekly and
monthly check schedules (31 combinations; buy-and-hold is daily only). Each
combination is evaluated on every non-overlapping horizon-length window in up to 20 years,
using only data available at each decision and executing at the **next bar's open**. The
score is:

```
score = median Sharpe + penalty × worst drawdown
penalty = 2.0 (LOW risk) · 1.0 (MEDIUM) · 0.5 (HIGH)
```

Because the penalty is negative and drawdown is negative, LOW risk punishes drawdown hardest.
Buy & hold can legitimately win — say so before someone asks.

**Console line**

```
UC-4 AAPL 2y (LOW): Buy & hold (baseline) · check DAILY · 9 window(s) · 1.0 trades/window ·
     median 57.6% · worst 10.9% · drawdown -38.4% · signal now BUY
```

**Say this:** "Nine separate two-year windows, not one lucky period. We show the median and
the worst window. The check schedule is separate from the bar interval: a daily check does
not mean a trade every day."

**Likely questions**

- *"Why does the simplest strategy win?"* The score rewards risk-adjusted consistency. Buy &
  hold earned more across these windows; MACD had a slightly better Sharpe but a similar
  drawdown, so it finished a close second (0.27 vs 0.29).
- *"Is this look-ahead-free?"* Yes: signals are computed at a bar's close and executed at the
  next bar's open. Warm-up bars before each window are used only for indicator history.

---

### 4.5 Research — Report #2

**What it is for:** show the analytics a trader would consult before an order, and a grounded
analyst brief that explains them without inventing any number.

**What you see**

- Inputs: **Ticker**, **Horizon**, **Risk tolerance**, **Analyze**.
- A KPI strip: composite score, RSI, ADX, ATR %, beta, six-month relative strength, VaR 95 %
  and the 52-week range.
- Header: ticker, company, sector, bars, history dates, source, as-of time, quote and a
  `SIM`/`SYNTHETIC`/status badge.
- Composite score: horizontal score bar, label (`BULLISH` / `BEARISH` / `NEUTRAL`), setup
  description, component agreement, and a component table with weights and contributions.
- Indicators: SMA 50/200, EMA 20, RSI, MACD histogram, ATR and ATR %, ADX with +DI/−DI,
  Stochastic %K/%D, ROC, VWAP, Bollinger width, Donchian bounds, 52-week range, OBV slope.
- Charts: price with SMA 50/200, Bollinger bands, Donchian bounds and VWAP; RSI; MACD
  histogram; Stochastic; OBV; ADX.
- Multi-timeframe table (daily/weekly/monthly) with trend, RSI, MACD and an alignment label.
- Levels and sizing: support, resistance, ATR stop, risk per share, reward-to-risk, risk per
  trade, suggested shares and the portfolio equity used.
- Stock risk: 20-day and one-year volatility, one-year max drawdown, VaR/CVaR, distance from
  the 52-week high/low.
- Portfolio risk (when a portfolio is selected): beta, volatility, Sortino, Calmar, max
  drawdown, VaR/CVaR, heat, HHI/effective positions, benchmark and portfolio return, stress
  test, sector weights and a shaded correlation matrix.
- **Analyst brief** card: mode badge (`TEMPLATE` or `LLM`), verification badge, headline,
  summary, insights with fact chips, risks, data caveats, an expandable **Facts used** table,
  a **Regenerate** button and the disclaimer. In LLM mode the card starts behind a
  **Generate brief** button so the analytics are never blocked.

**Do this:** ticker `AAPL`, horizon `1`, risk `MEDIUM` → **Analyze**. Scroll the KPI strip and
score, then open **Facts used** in the brief and point out that the prose has no digits while
every number sits in a labelled fact chip. Then switch to a portfolio with holdings to show the
portfolio-risk and correlation cards.

**Behind the scenes:** `analytics.js` computes everything on demand from cached bars using the
causal indicator functions. `stats.js` supplies beta, alpha, correlation, volatility, Sharpe,
Sortino, Calmar, drawdown, VaR/CVaR and HHI. `risk.js` models the current portfolio's equity on
common price dates with cash fixed. `SPY` is cached like any other ticker and used as the
benchmark; if it is missing or the overlap is too short, the affected field is `null` and the UI
says so. Results are never fabricated.

The brief is built as a typed facts packet first (`price.*`, `trend.*`, `momentum.*`,
`volatility.*`, `relative.*`, `levels.*`, `backtest.*`, `portfolio.*`, `risk.*`, `news.*`).
Template mode narrates those facts offline. LLM mode sends only the facts (never investor or
portfolio names), then `verify.js` rejects any unknown fact ID, digit, `%`, `$`, banned advice
phrase, empty string or over-limit field. If too much is dropped, or the HTTP call fails or
times out, the server returns the template with a visible `fallbackReason`. The brief is cached
in `ai_brief` for 15 minutes and `?force=1` bypasses the cache.

**Console lines**

```
R2 Analytics AAPL: BULLISH score 65 · setup "Trend continuation" · confidence 80% · 5215 bars · 1 caveat(s)
R2 Risk Portfolio #3 "Carol 1y": available · beta 0.42 · vol 18.3% · max DD -12.4% · heat 3.4%
R2 Brief STOCK AAPL: template · verified · 51 fact(s)
R2 Brief STOCK AAPL: llm (gpt-4o-mini) · fallback · VERIFICATION_FAILED: summary: contains a digit...
```

**Say this:** "The app computes every number. The AI is only allowed to narrate the facts it
was handed, and the verifier rejects it if it writes a digit or cites something that was not
computed. The default is a deterministic offline template, so the demo works with no API key.
Nothing in this brief can reach an order, a fill, a quote or a score."

**Likely questions**

- *"Can the model hallucinate?"* It can still be qualitatively wrong, which is why the facts are
  visible, every insight cites them, template mode is the default and the verifier falls back.
- *"Why is beta almost zero on synthetic data?"* Synthetic series are deterministic independent
  random walks, so there is no real market relationship. Real Yahoo data gives meaningful betas;
  the synthetic label and caveat make this explicit.
- *"What is portfolio heat?"* The money at risk if every position hits its two-ATR stop, divided
  by equity. Above 6 % the dashboard marks it as a warning.
- *"Does the brief ever change a score?"* No. It is display-only and is written after all
  analytics, quotes and backtests are already computed.

---

### 4.6 Trade — UC-5

**What it is for:** place and cancel simulated orders.

**What you see**

- *New order*: ticker, side (`BUY`/`SELL`), quantity, type (`MARKET`/`LIMIT`), limit price
  (only shown for LIMIT), and a live quote line.
- The quote line shows ticker, company, price, change %, a `SIM` or status pill, day range,
  timestamp and source. It refreshes every 5 seconds while a ticker is entered.
- *Portfolio funds*: cash, reserved for open buys, available, and each holding's shares
  (plus reserved shares).
- *Orders* table with status, reserved amount, fill price, group (`basket #`/`hedge #`),
  rejection note and a **Cancel** button on open orders.
- **Run trading cycle now** at the top of the orders table.

**Do this**

1. `MSFT`, `BUY`, `10`, `MARKET` → **Place order**. Status is `BASKETED`; reserved cash
   appears immediately.
2. Place an oversized order (e.g. `100000` shares) → `REJECTED` with
   `INSUFFICIENT_CASH`.
3. Place a `LIMIT` buy far below market (e.g. limit `1.00`) → `PENDING`; press **Cancel**
   and show available cash return to its previous value.

**Behind the scenes**

- A MARKET buy reserves `quantity × quote × 1.02` (a 2 % safety buffer). A LIMIT buy
  reserves `quantity × limit price`. A SELL reserves shares.
- MARKET, non-hedge orders join a basket for the same ticker and side. LIMIT orders stay
  `PENDING` and the engine checks them every 5 seconds.
- A fill rechecks affordability at the actual price, then atomically updates cash,
  holdings, average cost, reservations, order status and the equity snapshot.
- Cancel releases the reservation; the order becomes `CANCELLED` and cannot fill later.

**Console lines**

```
UC-5 Order #1 PENDING: BUY 10 MSFT MARKET ($5,314.10 reserved)
UC-7 Basket #1 opened for BUY MSFT, cutoff 2026-11-04T13:45:15Z
UC-7 Order #1 joined basket #1
WARN UC-5 Order #2 REJECTED: BUY 100000 MSFT — INSUFFICIENT_CASH: needs $53,140,980.00, available $94,685.90
UC-5 Order #3 PENDING: BUY 1 MSFT LIMIT @ $1.00 ($1.00 reserved)
```

**Say this:** "The order is not filled yet — it is reserved and queued. That is deliberate:
the assignment asks us to prove that two open orders cannot spend the same cash. The status
column is the audit trail: PENDING, BASKETED, FILLED, REJECTED, CANCELLED."

**Note:** the Trade page refreshes its funds and orders every 5 seconds, so the numbers move
without a manual reload.

---

### 4.7 Coupled investment (hedge) — UC-6

**What it is for:** find long-only weights that reduce the historical volatility of a group
of stocks, then buy or unwind all legs together.

**What you see**

- *1 · Pick legs*: comma-separated tickers, a window (`6 months` / `1 year` / `2 years`),
  **Optimize**, and **Suggest low-correlation candidates**.
- *2 · Proposed weights*: a table of ticker, weight, own annualised volatility; then expected
  volatility, equal-weight volatility, reduction, and the date window. Below that, an
  *Amount to invest* field and **Execute all legs**.
- *Hedges in this portfolio*: status, legs with weights and shares, amount, expected
  volatility, created time, and **Unwind** while open.

**Do this:** keep `KO, XOM, NEE, AAPL`, window `1 year` → **Optimize**. Read the weights and
the volatility reduction. Enter `10000` → **Execute all legs**. Then press **Unwind**.

**Behind the scenes:** the optimizer estimates the return covariance matrix over the chosen
window and minimises portfolio variance subject to `weight ≥ 0` and `Σ weight = 1`. There is
no short selling. Execution creates one order per leg and fills them in a single transaction:
if any leg fails, none execute. Unwind sells the shares the hedge added, again all-or-none.

**Console line**

```
UC-6 Hedge #1 executed for portfolio #3: KO 28.8% (30 sh), XOM 20.3% (11 sh),
     NEE 25.8% (30 sh), AAPL 25.1% (7 sh); expected vol 12.85%
```

**Say this:** "The weights are chosen to minimise variance, not to maximise return. The
comparison is against equal weight: 12.85 % expected annual volatility versus 12.92 %. The
gain is modest — that is an honest result, not a bug. All legs fill together or none do, so
the portfolio can never end up half-hedged."

**Likely question — "Why is the reduction so small?"** These four large caps are already
fairly correlated and all long-only; the optimizer cannot short the expensive leg, so the
achievable variance reduction is limited.

---

### 4.8 Baskets — UC-7

**What it is for:** show compatible MARKET orders from different investors pooled into one
simulated aggregate order, filled at one shared price.

**What you see:** one card per basket with status, ticker, side, total quantity, either a
cutoff countdown (`cutoff in 12s`) or the shared fill price, and a member table (order,
investor, portfolio, quantity, status, fill price). **Run trading cycle now** closes the
window immediately.

**Do this**

1. On **Trade**, place `BUY 5 MSFT MARKET` for Demo Alice.
2. Switch the top-bar investor to **Demo Bob** and place `BUY 5 MSFT MARKET` for Bob.
3. Open **Baskets**: one card shows both members, `OPEN`, cutoff counting down.
4. Press **Run trading cycle now**: the card becomes `FILLED @ $…` and both member rows show
   the same fill price.

**Behind the scenes:** only MARKET, non-hedge orders join a basket; the matching key is
ticker + side; a basket is created by the first eligible order and later compatible orders
join it. At the cutoff the server takes one fresh quote, rechecks every member's cash, and
fills all eligible members at that quote in one transaction. If only one investor remains,
the basket is marked `FAILED` with a reason and that order is processed individually — the
simulator never pretends a one-person basket was pooled.

**Console line**

```
UC-7 Basket #1 FILLED: BUY 10 MSFT @ $520.99 across 2 orders from 2 investors
```

**Say this:** "Both investors get the same price because the fill happens once, at one
quote, for the aggregate quantity. The member rows keep each investor's allocation separate.
If a member can no longer afford the fill, that member is rejected and the rest still
execute — the basket never partially allocates a single investor's order."

**Demo timing:** the demo window is 15 seconds (`npm run demo`). The button forces the
cutoff, so you do not have to wait. With `npm start` the window is 45 seconds.

---

### 4.9 Console — LOG

**What it is for:** prove that every visible outcome is also printed server-side, as the
assignment requires.

**What you see:** a monospace feed with time, level and message, refreshed every 3 seconds.
It mirrors the terminal running the server.

**Do this:** scroll to the top, then point at the UC-1 … UC-8 lines from the run you just
performed.

**Say this:** "The browser is a convenience. The authoritative output is the server console;
this page is the same event log read back from SQLite."

---

## 5. Control reference

Every interactive control, in one place.

| Screen | Control | What it does |
|---|---|---|
| Top bar | **Investor** select | Switches the active investor; reloads that investor's portfolios. |
| Top bar | **Portfolio** select | Switches the active portfolio for every screen. |
| Setup | **Register** | Creates an investor (`POST /api/investors`). |
| Setup | Risk dropdown per investor | Updates risk tolerance immediately (`PATCH /api/investors/:id`). |
| Setup | **Create** | Creates a portfolio for the selected investor. |
| Dashboard | **Refresh** | Re-fetches valuation, orders and history and re-renders. |
| Suggestions | **How many** | Number of picks, 5–40 (default 20). |
| Suggestions | **Generate suggestions** | Runs the ranked, sector-capped screen. |
| Suggestions | **Advice** | Jumps to Strategy with that ticker prefilled. |
| Suggestions | **Trade** | Jumps to Trade with that ticker prefilled. |
| Strategy | **Analyze** | Re-runs the backtest for ticker/horizon/risk. |
| Strategy | **Bars** | Resamples the indicator panel to daily/weekly/monthly. Does not change the recommendation. |
| Research | **Analyze** | Recomputes analytics, the chart, portfolio risk and the brief for the ticker/horizon/risk. |
| Research | **Generate brief** | In LLM mode only: requests the model behind a button so analytics are never blocked. |
| Research | **Regenerate** | Forces a fresh brief (`?force=1`), bypassing the 15-minute cache. |
| Research | **Facts used** | Expands the auditable table of every fact ID, value, source and as-of date sent to the narrator. |
| Trade | Ticker field | Debounced quote lookup (500 ms). |
| Trade | **Type** | Reveals/hides the limit-price field. |
| Trade | **Place order** | Validates, reserves, and queues the order. |
| Trade | **Cancel** | Cancels a `PENDING`/`BASKETED` order and releases its reservation. |
| Trade | **Run trading cycle now** | Forces the basket cutoff and fills marketable orders immediately. |
| Hedge | **Optimize** | Computes long-only minimum-variance weights for the entered tickers. |
| Hedge | **Suggest low-correlation candidates** | Lists stocks least correlated with current holdings (or a sample basket). |
| Hedge | Candidate chip | Appends that ticker to the legs input. |
| Hedge | **Execute all legs** | Buys every leg at the proposed weights, all-or-none. |
| Hedge | **Unwind** | Sells the shares the hedge added, all-or-none. |
| Baskets | **Run trading cycle now** | Same forced cutoff as on the Trade page. |
| Console | *(automatic)* | Polls `/api/events` every 3 seconds. |

---

## 6. The numbers, explained

| Term | Meaning in this app |
|---|---|
| **Cash** | Settled cash in the portfolio. |
| **Reserved cash** | Cash committed to open BUY orders. Still owned, not spendable. |
| **Available cash** | `cash − reserved cash`. This is what a new order can use. |
| **Market value** | `Σ shares × latest valid quote`. Stale/missing quotes are excluded. |
| **Equity** | `cash + market value`. |
| **Total return** | `(equity − initial cash) / initial cash`. |
| **Unrealized P&L** | `(latest price − average cost) × shares`. |
| **Realized P&L** | Profit/loss booked when shares are sold. |
| **Window** | One non-overlapping historical period of the chosen horizon. |
| **Worst drawdown** | Largest peak-to-trough fall inside a window (negative). |
| **Sharpe (median)** | Return per unit of volatility, median across windows. |
| **Score** | `median Sharpe + risk penalty × worst drawdown`. Higher is better. |
| **Expected volatility** | Annualised standard deviation of the hedge portfolio's historical returns. |
| **Sector cap** | At most 2 suggestions per sector, to avoid a one-sector portfolio. |

---

## 7. Where the data comes from

- **History and quotes:** Yahoo Finance chart API, daily OHLCV, up to 20 years, no key.
  The server tries `query1.finance.yahoo.com` first and then `query2.finance.yahoo.com`.
- **Cache:** bars live in SQLite (`price_bar`); the app never re-downloads on every request.
  `npm run refresh` updates the latest quote.
- **Freshness:** with `MARKET_SIM=off`, a quote older than 5 calendar days is `STALE` and no
  order fills against it. With the simulation on, the intraday quote is live; its anchor is
  shown as `underlyingSource` and `anchorAsOf`.
- **Live simulation:** `sim_quote` holds one intraday price per ticker. Market noise and
  order-flow impact move it every 5 seconds. It never modifies `price_bar`; the daily bars
  used by backtests stay untouched.
- **Offline fallback:** if both Yahoo hosts are unreachable, universe tickers fall back to
  deterministic **synthetic** bars, always labelled `synthetic` in the UI and console.
- **News context (optional):** with `TAVILY_API_KEY` set, the Strategy page shows recent
  headlines from Tavily, cached 6 hours. Without a key the panel is not rendered. Headlines
  are context only and never affect quotes, fills, backtests or scores.

No API key is required for the demo.

---

## 8. If something goes wrong

| Symptom | What it means | Fix |
|---|---|---|
| Orders rejected with `STALE` / `NO_DATA` | Cached quote is too old or missing | `npm run refresh`, or restart with `QUOTE_MAX_AGE_DAYS=30` |
| No internet | Yahoo unreachable | `PRICE_SOURCE=synthetic npm run demo` (bars labelled synthetic) |
| Yahoo rate-limited | One host refused | The app retries the `query2` mirror automatically; `npm run refresh` later |
| Suggestions slow | First run is downloading 43 tickers | Wait once before the demo; later runs are cached |
| Basket not filling | 15 s window has not elapsed | Press **Run trading cycle now** (it forces the cutoff) |
| Port 3000 busy | Another server is running | `PORT=3001 npm run demo` |
| State messed up mid-demo | Orders/hedges from a rehearsal | `npm run demo:reset`, then restart |
| News panel missing | No `TAVILY_API_KEY` | Expected; it is optional and off by default |
| Headlines say `Tavily HTTP 401` | Bad/expired key | Unset the key; the rest of the app is unaffected |

---

## 9. Numbers cheat sheet (reference run)

Quote these as "around", because they move as new bars arrive.

- 43 tickers plus the SPY benchmark, ~216,000 cached daily bars (20 years), 156 Jasmine specs.
- **AAPL, 2 years, LOW:** Buy & hold (baseline), check DAILY, 9 windows,
  median **+57.6 %**, worst **+10.9 %**, worst drawdown **−38.4 %**, 1.0 trades/window.
  MACD signal-line (monthly) is a close second: score 0.27 vs 0.29, drawdown −25.4 %.
- **KO / XOM / NEE / AAPL, 1 year:** weights 28.8 / 20.3 / 25.8 / 25.1 %,
  expected volatility **12.85 %** vs **12.92 %** equal weight.
- **Report #1 example:** $100 cash and two $80 limit buys → first `PENDING` with $80
  reserved, second `REJECTED`. Reproduced by the `orders` specs.

---

## 10. Honest limitations (say this if asked)

- **SQLite, not MySQL.** The schema follows Report #1's table list, but storage uses Node's
  built-in `node:sqlite` so the demo needs no database server. Porting means replacing
  `src/db.js`.
- **Backtests use daily bars.** Indicators can be displayed on weekly/monthly bars, but the
  recommendation is always a daily-bar backtest.
- **No dividends or taxes.** Prices are split-adjusted. Backtest fees and slippage are represented by an optional combined per-side cost rate; default zero.
- **Long-only.** No short selling, margin, or derivatives.
- **No authentication.** It is a local single-user demo, not a multi-tenant service.
- **Simulation, not advice.** The strategy comparison is historical, not a forecast.

---

## 11. Glossary

- **MARKET order** — execute at the next available simulated quote.
- **LIMIT order** — execute only at the limit price or better.
- **PENDING** — waiting to become marketable (LIMIT) or to be processed.
- **BASKETED** — queued in a cross-investor basket, waiting for the cutoff.
- **FILLED** — executed; cash, shares and status updated atomically.
- **REJECTED** — could not be afforded or validated; reservation released.
- **CANCELLED** — withdrawn before execution; reservation released.
- **Reservation** — cash or shares set aside for an open order.
- **Cutoff** — the moment an open basket is submitted (15 s demo / 45 s normal).
- **Hedge / coupled investment** — a group of long positions sized to reduce variance.
- **Unwind** — sell the shares a hedge added, all legs together.
- **Snapshot** — a recorded equity value used only for the dashboard chart.
