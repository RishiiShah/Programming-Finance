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

- [ ] `npm test` → 61 specs, 0 failures
- [ ] `curl -s localhost:3000/api/investors` returns Demo Alice and Demo Bob
- [ ] Dashboard shows 5 KPI cards, an allocation chart and the equity line (Chart.js is vendored, no CDN)
- [ ] Browser zoom at 100 %, window at least 1280 px wide

## Script

| # | Screen | Do this | Say / point at |
|---|---|---|---|
| 1 | Setup (UC-1/2) | Register `Demo Carol`, risk MEDIUM. Create portfolio `Carol 1y`, $100,000, 1 year. | Investor owns portfolios; horizon is a Portfolio field; cash and availability print to the console. |
| 2 | Dashboard (UC-8) | Pick `Carol 1y`. | Equity = cash + Σ shares × latest valid quote. Reserved cash is money committed to open buys. Console prints cash / market value / return. The equity line starts at the initial cash and gains a point after every trade. |
| 3 | Suggestions (UC-3) | *Generate suggestions* (20). | 43-stock universe ranked by the best strategy's risk-adjusted backtest over every horizon-length window, then a sector cap of 2 keeps it diversified. 20 picks across 11 sectors. |
| 4 | Strategy advisor (UC-4) | Ticker `AAPL`, horizon 2, risk LOW → *Analyze*. Then switch **Bars** to WEEKLY and MONTHLY. | Rules, check schedule, 9 × 2-year windows, median and worst window, drawdown, trades/window. Buy & hold is ranked alongside the rule sets, so it can legitimately win. The indicator panel recomputes on weekly/monthly bars resampled from daily OHLCV (the recommendation itself stays a daily-bar backtest). |
| 5 | Trade (UC-5) | BUY 10 MSFT, MARKET → *Place order*. | Status BASKETED, cash reserved immediately so a second order cannot spend it. Oversized order → REJECTED with `INSUFFICIENT_CASH`. LIMIT far below market → PENDING; *Cancel* releases the reserve. |
| 6 | Baskets (UC-7) | Switch investor to **Demo Bob**, buy 5 MSFT MARKET. Back to Alice, open Baskets. | Both orders in one basket, same ticker and side, filled at one shared quote at the cutoff. `Run trading cycle now` forces the cutoff. A basket with one investor is processed individually. |
| 7 | Hedge (UC-6) | Tickers `KO, XOM, NEE, AAPL`, window 1 year → *Optimize*, then execute $10,000. | Long-only min-variance weights (≥ 0, sum 100 %), expected volatility vs equal weight, all legs fill together or none. *Unwind* closes them together. |
| 8 | Console (LOG) | Scroll the feed. | Every UC above printed its result; this page mirrors the server stdout. |
| 9 | *Optional* Strategy → News context | Only if `TAVILY_API_KEY` is set: re-analyse `AAPL` and scroll below the charts. | Headlines from a search API, cached 6 h. Say plainly that it is context only — nothing here changes a quote, a fill or a backtest score — and that the app runs identically with the panel off. |

## Numbers from a reference run

- 43 tickers, ~216,000 cached daily bars (20 years), 61 Jasmine specs.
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
| Hedge optimize | ~1 s | ~0.1 s |
| Basket cutoff | 15 s (`npm run demo`) / 45 s (`npm start`) | — |

## If something goes wrong

| Symptom | Fix |
|---|---|
| Orders rejected with `STALE` / `NO_DATA` | `npm run refresh`, or `QUOTE_MAX_AGE_DAYS=30 npm run demo` |
| No internet | `PRICE_SOURCE=synthetic npm run demo` (bars labelled synthetic) |
| Yahoo rate-limited | the app retries on the `query2` mirror automatically; `npm run refresh` afterwards |
| News panel missing | expected unless `TAVILY_API_KEY` is set — it is optional and off by default |
| Headlines show "unavailable (Tavily HTTP 401)" | the key is wrong or expired; the rest of the app is unaffected |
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
- **Returns:** split-adjusted prices, no dividends, no transaction costs.
- **Hedge scope:** long-only minimum variance; no short selling, as decided in the report.
