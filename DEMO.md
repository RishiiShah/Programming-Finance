# Demo runbook

Target: walk UC-1 … UC-8 in about 8 minutes, with every outcome visible both on screen
and on the server console (Report #1, Section 3).

For a full explanation of every screen and control — what to click, what happens behind it,
and what to say — see `DEMO_GUIDE.md`. This file is the short version to keep beside you.

## Before the demo (5 minutes)

```bash
npm install
npm run demo:reset     # wipe data/papertrade.db, re-seed 20y of prices + Demo Alice/Bob
npm run refresh        # only if the database is more than a few days old (quotes go STALE)
npm run demo           # http://localhost:3000, basket window shortened to 15s
```

Keep the terminal that runs `npm run demo` visible: every UC prints its outcome there, and the
Console page in the browser mirrors the same feed.

Offline fallback (no internet in the room):

```bash
PRICE_SOURCE=synthetic npm run demo   # synthetic bars are always labelled "synthetic"
```

Checklist right before you start:

- [ ] `npm test` → 156 specs, 0 failures
- [ ] `curl -s localhost:3000/api/investors` returns Demo Alice and Demo Bob
- [ ] Dashboard shows 5 KPI cards, portfolio-risk and market-regime cards, an allocation chart and the equity line (Chart.js is vendored, no CDN)
- [ ] **Live simulated market** panel shows a moving quote list; the equity line gains a point every few seconds
- [ ] **Research** page loads an analytics payload and a template brief without any AI key
- [ ] Browser zoom at 100 %, window at least 1280 px wide

## Script

| # | Screen | Do this | Say / point at |
|---|---|---|---|
| 1 | Setup (UC-1/2) | Register `Demo Carol`, risk MEDIUM. Create portfolio `Carol 1y`, $100,000, 1 year. | Investor owns portfolios; horizon is a Portfolio field; cash and availability print to the console. |
| 2 | Dashboard (UC-8) | Pick `Carol 1y`. | Equity = cash + Σ shares × latest valid quote. Reserved cash is money committed to open buys. Console prints cash / market value / return. The equity line starts at the initial cash and gains a point after every trade. Below the live market: portfolio beta/vol/Sharpe/VaR/heat/stress and the risk-on/neutral/risk-off regime with breadth and sector leaders. |
| 3 | Suggestions (UC-3) | *Generate suggestions* (20). | 43-stock universe ranked by the best strategy's risk-adjusted backtest over every horizon-length window, then a sector cap of 2 keeps it diversified. 20 picks across 11 sectors. |
| 4 | Strategy advisor (UC-4) | Ticker `AAPL`, horizon 2, risk LOW → *Analyze*. Then switch **Bars** to WEEKLY and MONTHLY. | Rules, check schedule, 9 × 2-year windows, median and worst window, drawdown, trades/window. Buy & hold is ranked alongside the rule sets, so it can legitimately win. The indicator panel recomputes on weekly/monthly bars resampled from daily OHLCV (the recommendation itself stays a daily-bar backtest). |
| 4b | Research (Report #2) | Ticker `AAPL`, horizon 1, risk MEDIUM → *Analyze*. Scroll the KPI strip, composite bar, charts, levels and risk. | Analytics are computed by the server: score components, ADX/ATR/Stochastic/OBV/VWAP/Donchian, beta and relative strength vs SPY, ATR stop and suggested shares, portfolio risk, correlation matrix. The **Analyst brief** loads separately; with no key it says TEMPLATE / deterministic. Point at the fact chips: every number in the prose is a computed fact, and the brief has no path to an order or quote. |
| 5 | Trade (UC-5) | BUY 10 MSFT, MARKET → *Place order*. | Status BASKETED, cash reserved immediately so a second order cannot spend it. Oversized order → REJECTED with `INSUFFICIENT_CASH`. LIMIT far below market → PENDING; *Cancel* releases the reserve. |
| 5b | Trade → Dashboard | Leave the ticker in the quote box for a few seconds, then open Dashboard. | The quote ticks every 5 s: market noise plus your order flow. The buy moved MSFT up; a sell moves it down. The KPI cards, holdings, allocation and equity line update in place, so equity fluctuates without another trade. This is simulated price discovery; the daily bars used by backtests are unchanged. |
| 6 | Baskets (UC-7) | Switch investor to **Demo Bob**, buy 5 MSFT MARKET. Back to Alice, open Baskets. | Both orders in one basket, same ticker and side, filled at one shared quote at the cutoff. `Run trading cycle now` forces the cutoff. A basket with one investor is processed individually. |
| 7 | Hedge (UC-6) | Tickers `KO, XOM, NEE, AAPL`, window 1 year → *Optimize*, then execute $10,000. | Long-only min-variance weights (≥ 0, sum 100 %), expected volatility vs equal weight, all legs fill together or none. *Unwind* closes them together. |
| 8 | Console (LOG) | Scroll the feed. | Every UC above printed its result; this page mirrors the server stdout. |
| 9 | *Optional* Strategy → News context | Only if `TAVILY_API_KEY` is set: re-analyse `AAPL` and scroll below the charts. | Headlines from a search API, cached 6 h. Say plainly that it is context only — nothing here changes a quote, a fill or a backtest score — and that the app runs identically with the panel off. |

## Numbers from a reference run

- 43 tickers, ~216,000 cached daily bars (20 years), 156 Jasmine specs.
- AAPL, 2 years, LOW: **Buy & hold (baseline)**, check DAILY, 9 windows, median +57.6 %,
  worst window +10.9 %, worst drawdown −38.4 %, 1.0 trades/window.
  MACD signal-line (monthly) is a very close second (score 0.27 vs 0.29, drawdown −25.4 %),
  so say that if someone asks why the simplest rule wins — the score trades median Sharpe
  against worst drawdown, and buy & hold simply earned more over these windows.
- KO / XOM / NEE / AAPL, 1 year: weights 28.8 / 20.3 / 25.8 / 25.1 %,
  expected volatility 12.85 % vs 12.92 % equal weight.
- Report #1 example: $100 cash and two $80 limit buys → first PENDING with $80 reserved,
  second REJECTED. Reproduced by the `orders` specs.

These move as new bars arrive (the backtest re-runs over the whole cached history), so quote
them as "around" rather than exact. Re-check with `npm run refresh` the morning of the demo.

## Timing

| Action | First run | Cached |
|---|---|---|
| Suggestions (43 tickers) | ~30–60 s (downloads history) | < 1 s |
| Strategy analysis | ~1 s | ~0.1 s |
| Research analytics + template brief | ~1 s first run (SPY cache) | ~0.2 s |
| Optional LLM brief | 2–20 s (timeout) | cache 15 min |
| Hedge optimize | ~1 s | ~0.1 s |
| Basket cutoff | 15 s (`npm run demo`) / 45 s (`npm start`) | — |

## If something goes wrong

| Symptom | Fix |
|---|---|
| Orders rejected with `STALE` / `NO_DATA` | `npm run refresh`, or `QUOTE_MAX_AGE_DAYS=30 npm run demo` |
| No internet | `PRICE_SOURCE=synthetic npm run demo` (bars labelled synthetic) |
| Prices moving when you want a static demo | `MARKET_SIM=off npm run demo` restores cached-quote behaviour |
| Equity jumps sharply after a large order | Expected: the order-flow model moves the price; say it is simulated market impact |
| Yahoo rate-limited | the app retries on the `query2` mirror automatically; `npm run refresh` afterwards |
| News panel missing | expected unless `TAVILY_API_KEY` is set — it is optional and off by default |
| Headlines show "unavailable (Tavily HTTP 401)" | the key is wrong or expired; the rest of the app is unaffected |
| Brief says LLM_NOT_CONFIGURED | expected with `AI_MODE=llm` but no `AI_API_KEY`; use the template or set a key |
| Brief shows VERIFICATION_FAILED | the model invented a number or citation; the template is shown instead, which is the designed fallback |
| Market overview shows skipped tickers | run `npm run seed`/`npm run refresh`; missing history is reported, never invented |
| Messed-up state mid-demo | `npm run demo:reset` and restart |
| Port 3000 busy | `PORT=3001 npm run demo` |
| Suggestions slow | run once before the demo so the history is cached |

## Known differences from Report #1 (say this if asked)

- **Storage:** SQLite through Node's built-in `node:sqlite` instead of MySQL. Same tables and
  columns; porting means replacing `src/db.js`. Money is stored as integer cents.
- **Providers:** Yahoo Finance chart API (no key) for history and quotes. Report #1 left the
  provider to be confirmed.
- **News / LLM headline context** (Section 5, optional) is implemented but off by default: set
  `TAVILY_API_KEY` to show a headline panel on the strategy page. It is context only and never
  feeds a quote, a fill or a backtest.
- **Live market simulation** (Report #2, added after the professor's suggestion): intraday prices
  move with mean-reverting market noise and square-root order-flow impact; MARKET fills pay the
  post-impact price. Simulated quotes are labelled `simulated` and keep the underlying daily-bar
  source. `MARKET_SIM=off` restores static quotes.
- **Research analytics and grounded AI brief** (Report #2): the server computes every metric and
  fact. The default brief is a deterministic offline template; optional LLM mode is verified
  against the facts packet and falls back on any invented number, unknown citation or banned
  advice phrase. The brief is display-only and cannot affect orders, fills, quotes or scores.
- **Returns:** split-adjusted prices; no dividends or taxes. Backtest execution costs default to zero and can be enabled in Strategy using basis points per side.
- **Hedge scope:** long-only minimum variance; no short selling, as decided in the report.

## Report #2 completion demo

1. Strategy: select Include costs, enter 10 bps per side, and Analyze. Show the
   selected rule with and without costs, the best zero-cost rule and paired window
   returns. Exclude costs and Analyze again to restore the zero-cost comparison.
2. Research: select an invested portfolio, set a held-sector shock to -20%, and
   Calculate scenario. Show each position's contribution and projected equity.
   Confirm cash and share counts are unchanged.
3. Storage stays SQLite. MySQL was conditional and is not required by the available
   Report #3 instructions.

## Historical simulation demo

1. Open Historical simulation, choose AAPL and Donchian breakout, then Run simulation.
2. Show whole-share position sizing, the equity comparison and ledger signal/fill dates.
3. Change allocation, risk, ATR stop and cost inputs. Re-run and compare executions,
   fees and drawdown. Re-running unchanged data/settings produces identical results.
4. Explain gap fills, stop-first handling of ambiguous bars and next-bar activation
   of trailing stops. The full-allocation buy-and-hold benchmark uses no stops.
5. Existing virtual portfolio balances remain independent of replay results.
