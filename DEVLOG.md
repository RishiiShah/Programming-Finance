# Development log (for Report #2+)

Report #1 asks the team to record prompts, bugs, fixes, code versions and test runs as they happen.

| Date | Prompt / change | Bug or issue found | Verification |
|---|---|---|---|
| 2026-11-03 | Gave Claude Code the Report #1 PDF: "make a webapp and start working on it". It generated the Node/Express app, SQLite schema, the 8 concept services, web UI and Jasmine specs. | — | 30 Jasmine specs written alongside the code. |
| 2026-11-03 | First test run | 16 specs failed with `FOREIGN KEY constraint failed`: `saveHistory` inserted price bars before the `stock` row existed. | Fixed by creating the stock row inside the same transaction; 30/30 specs pass. |
| 2026-11-03 | Manual UI check in browser | Wide tables pushed the page sideways on narrow windows. | CSS fix (`min-width: 0` on grid children). |
| 2026-11-03 | End-to-end check with real Yahoo data | — | Alice + Bob KO market orders pooled into basket #1 and filled at one shared price at cutoff; oversized NVDA order rejected with INSUFFICIENT_CASH; 4-leg hedge filled atomically; 20 suggestions spanning 11 sectors. |
| 2026-11-03 | `npm audit` cleanup | 3 moderate advisories through `jasmine → glob → minimatch`; `npm audit fix --force` only offered a downgrade to jasmine 3.6.1 | Upgraded jasmine 4.6 → 7.0 and pinned `glob` 14.0.3 with an override; `npm audit` reports 0 vulnerabilities, 30/30 specs still pass. |
| 2026-11-03 | Console coverage checked against Report #1 §3 ("all visible outcomes print") | UC-4 (strategy advice) and UC-8 (valuation) returned JSON but printed nothing | UC-4 now logs rules, check schedule, windows, median/worst return and drawdown; UC-8 logs cash, market value, equity and return on `?announce=1` (the UI polls the same endpoint, so it is opt-in). |
| 2026-11-03 | Demo-readiness pass | Chart.js came from a CDN, so charts died without internet; the holdings and suggestions tables hid their last columns (Unrealized/Quote and the Advice/Trade buttons) at 1280–1440 px | Vendored Chart.js 4.4.1 in `public/vendor/`; dashboard split layout, two-line ticker cells, responsive table rules. Browser check (headless Chrome, 1280/1366/1512 px): all tables fit, 0 console errors. |
| 2026-11-03 | Weekly/monthly indicator check (§2.4) | The UI only ever showed daily bars | Strategy page has a DAILY/WEEKLY/MONTHLY selector that resamples bars and recomputes indicators and signals; monthly view verified. |
| 2026-11-03 | Demo tooling | Quotes older than `QUOTE_MAX_AGE_DAYS` are STALE and cannot fill, so a demo a week later would fail; no clean starting state | Added `npm run demo` (15 s basket window), `npm run demo:reset` (fresh DB + Alice/Bob) and `npm run refresh` (re-download quotes), documented in `DEMO.md`. |
| 2026-11-03 | Equity-over-time chart (open item from the first build) | The dashboard only showed the current valuation, so a visitor could not see the effect of their own trades | New `portfolio_snapshot` table; a point is written on creation, inside the same transaction as every fill (`settleFill`), and once a minute from the engine (throttled). `GET /api/portfolios/:id/history` returns oldest-first points; the dashboard draws equity plus a dashed initial-cash line. Snapshots are display-only — balances never read from them. |
| 2026-11-03 | Basket accounting audit | `rejectOrder` deleted a basket membership but left `basket.total_quantity` at the old value, so the Baskets page overstated a pooled order after a member was rejected at cutoff | Decrement `total_quantity` before removing the member; covered by the existing "rejects members that can no longer afford the fill" spec. |
| 2026-11-03 | Dashboard freshness line | A STALE quote blocks fills, but nothing on screen said how old the prices were | Dashboard now prints "n/m quotes OK · oldest Nh · source" from `quoteAsOf` and the new `dataSources` field, plus a Refresh button. |
| 2026-11-03 | Spec coverage for valuation and quotes | Valuation, reserved vs available cash, unpriced holdings, snapshot ordering/throttling and bar resampling had no specs | Added `spec/portfolio.spec.js`, `spec/stock.spec.js` and a basket-accounting regression spec (22 specs). Suite is now 52 specs, 0 failures. |
| 2026-11-03 | Data-source review ("can Google search or Tavily help?") | Stooq — the obvious keyless backup for prices — now sits behind a JavaScript proof-of-work bot check, so it cannot be a silent fallback; and the optional news context from Report #1 §5 was still unimplemented | Added a Yahoo mirror fallback (`query2`) and exposed the quote `source` everywhere, so live vs synthetic is never ambiguous. Added the optional news panel behind `TAVILY_API_KEY`: `src/services/news.js`, `news_item` table, `GET /api/stocks/:ticker/news`, 6 h cache, hourly pruning, and a console line. Headlines are display-only — no path from news to a quote, fill or score. |
| 2026-11-03 | News feature safety review | A third-party API in the request path could slow or break the demo | The panel is fetched *after* the strategy page renders (never blocking it), is not rendered at all without a key, falls back to the cached headlines on error, and reports the reason inline. `spec/news.spec.js` covers no-key, success, cache TTL, malformed results, HTTP 429 with and without cache, and "never writes to orders/holdings". |
| 2026-11-04 | Demo button vs basket window | `Run trading cycle now` only submitted baskets whose 15 s window had already elapsed, so clicking it right after placing the two orders did nothing — the runbook said it "forces the cutoff" | Added `force` to `dueBaskets`/`runCycle`, exposed as `POST /api/engine/cycle?force=1` and used by both cycle buttons. The background engine still respects the window, so normal behaviour is unchanged. New spec asserts an open basket is untouched by an ordinary cycle and fills on a forced one. Suite is now 61 specs, 0 failures. |

| 2026-11-12 | Professor asked for a real trading simulation: prices should move when people buy and sell, so invested equity fluctuates | Prices were static cached closes, so the dashboard only changed after a trade and never marked to market | Added `src/services/market.js` and the `sim_quote` table. Every engine tick applies mean-reverting market noise around the last real close; every fill applies a square-root order-flow impact (buys up, sells down, half permanent). MARKET fills pay the post-impact price; LIMIT orders keep their limit and the market moves afterwards; pooled baskets share one post-impact price. `getQuote` prefers the simulated quote and reports `source: simulated` plus `underlyingSource`, while `price_bar` stays untouched. Dashboard polls every 5 s and updates KPIs, holdings, allocation, equity chart and a live movers panel in place; trade quote polls too. `MARKET_SIM=off` restores static quotes and the test suite forces it off. | 12 new `spec/market.spec.js` cases: quote anchoring, buy/sell direction, impact cap, market-fill price, limit semantics, equity revaluation, tick movement, reset on fresh history, off fallback, live feed ordering, shared basket price, lazy safety. End-to-end API smoke test: synthetic AAPL quote → buy 10 → forced cycles → holding marked at a moved simulated price, 5 equity snapshots, live feed enabled. |
| 2026-11-12 | Implemented the rest of Report #2: "build everything proposed — trader analytics, portfolio risk, the grounded AI analyst brief, API, UI, tests and docs". | Report #2 was only a design; its Section 8 brief existed nowhere, analytics and risk had no services, the UI had no Research page, and SPY was not cached so beta/relative strength had no benchmark. | Added `src/services/stats.js` (shared returns, beta, correlation, volatility, Sharpe, Sortino, Calmar, drawdown, VaR/CVaR, HHI); extended `indicators.js` with ATR, ADX/DI, Stochastic, OBV, ROC, VWAP, Donchian and realized volatility; added `analytics.js` (composite score, confidence, setup label, multi-timeframe plus an `alignment` summary, relative metrics, stock risk, levels, ATR sizing, caveats, `classifyRegime`, `getMarketOverview`); `risk.js` (portfolio equity marked on common price dates with cash fixed, beta/alpha, volatility, Sharpe/Sortino/Calmar, drawdown, VaR/CVaR, sector weights, correlation matrix, heat, stress test); `brief.js` (typed facts packet, digit-free deterministic templates, cache, throttle, `template`/`llm`/`off`); `llm.js` (optional server-side OpenAI-compatible JSON call with timeout); and `verify.js` (fact-ID, digit/`%`/`$`, banned-phrase and schema checks with template fallback). Added the `ai_brief` table, SPY to the universe/seed/refresh, six API routes and the extended chart payload, the Research page with fact chips and an auditable "Facts used" table, and dashboard portfolio-risk/market-regime cards. | 3 new spec files (`analytics`, `risk`, `brief`) plus 7 extension cases in `indicators.spec.js`: composite bounds, benchmark-relative null handling, ATR sizing, synthetic provenance, `NO_DATA` rejection, cash-only and SPY beta 1, HHI, heat, stress sign, fact-ID uniqueness, cache hit without `fetch`, template never calling the LLM, invented digit/banned phrase/unknown citation fallback, and the `ai_brief` cache row. Suite is now **113 specs, 0 failures**, all offline with `fetch` mocked and `MARKET_SIM=off`. API smoke test (synthetic, no key): AAPL analytics 5,215 bars → template brief 51 facts; market overview 43 evaluated / 11 sectors; portfolio buy → cycle → risk with 252 observations, beta, Sortino, Calmar, heat, HHI and stress; portfolio brief 31 facts. |

## Independently derived expected results (spec/)

- `$100` cash, two `$80` limit buys → first PENDING with `$80` reserved, second REJECTED (Report #1 example).
- Buy 10 @ $8, sell 6 @ $10 → realized P&L = 6 × ($10 − $8) = **$12**, cash = 100 − 80 + 60 = **$80**.
- Min-variance weights for uncorrelated variances 0.04 / 0.01 → 0.01/(0.05), 0.04/(0.05) = **20 % / 80 %**.
- Hedge whose cost exceeds cash → no hedge, no orders, cash unchanged (all-or-none).
- Daily bars Mon 10 / Tue 11.5 / Wed 9 / Fri 9.5 → one weekly bar, open 10, high 12, low 8, close 9.5, dated Friday.
- Portfolio with $1,000 cash and 10 shares quoted at $12 → equity $1,020, unrealized +$20.

## Report #2 completion - November 22, 2026

- Implemented per-side backtest execution costs with `BACKTEST_COST_BPS` and validated
  per-request overrides. Recompute rankings, show the same rule at zero cost and
  label assumptions in Suggestions and stock-brief facts. Default zero preserves
  earlier behavior; costs never debit actual portfolio cash.
- Added Research sector-shock inputs and a read-only calculation endpoint returning
  position contributions, P&L and projected equity. Missing quotes suppress totals;
  stale estimates are explicit. Cash, holdings and order state are preserved.
- Added twelve Jasmine cases; combined suite now 136 specs, zero failures.
- Local HTTP smoke checks passed for rankings, comparisons, scenario calculations,
  malformed input rejection and unchanged portfolio state. Visual verification
  was blocked by unavailable browser-host access and unapproved native Dia access.
- User confirmed SQLite should stay unless MySQL is required. Available Report #3
  instructions do not require MySQL; no migration was performed.

## Historical algorithms and replay - November 22, 2026

- User selected historical simulations. Added EMA trend, prior-window Donchian
  breakout and RSI trend-pullback strategies; ranking now covers 22 combinations.
- Added isolated replay with whole-share allocation and fee-inclusive ATR risk
  sizing, next-open signal fills, gap-aware protective exits, targets, trailing
  stops, cent-based cash, equity comparison and full trade ledger.
- Corrected flat RSI to neutral 50. Recommendation caches now hash history content,
  so corrected prices invalidate earlier rankings even when dates/counts match.
- Added twenty tests; combined suite: 156 specs, zero failures. HTTP checks covered
  all eight algorithms and malformed requests. A read-only 344-replay sweep across
  43 cached tickers preserved cash/share invariants. Visual browser access remains blocked.

## Open items

- Confirm data provider and rate limits with the team (Yahoo used for now, with the `query2` mirror as backup).
- News context is implemented but off by default; it needs a `TAVILY_API_KEY` to show anything, and the
  report only lists it as optional.
- Equity history is per-session (no backfill from historical bars), so a fresh database starts with one point.
