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

## Independently derived expected results (spec/)

- `$100` cash, two `$80` limit buys → first PENDING with `$80` reserved, second REJECTED (Report #1 example).
- Buy 10 @ $8, sell 6 @ $10 → realized P&L = 6 × ($10 − $8) = **$12**, cash = 100 − 80 + 60 = **$80**.
- Min-variance weights for uncorrelated variances 0.04 / 0.01 → 0.01/(0.05), 0.04/(0.05) = **20 % / 80 %**.
- Hedge whose cost exceeds cash → no hedge, no orders, cash unchanged (all-or-none).
- Daily bars Mon 10 / Tue 11.5 / Wed 9 / Fri 9.5 → one weekly bar, open 10, high 12, low 8, close 9.5, dated Friday.
- Portfolio with $1,000 cash and 10 shares quoted at $12 → equity $1,020, unrealized +$20.

## Open items

- Confirm data provider and rate limits with the team (Yahoo used for now, with the `query2` mirror as backup).
- Decide whether to port storage to MySQL for the final submission.
- News context is implemented but off by default; it needs a `TAVILY_API_KEY` to show anything, and the
  report only lists it as optional.
- Equity history is per-session (no backfill from historical bars), so a fresh database starts with one point.
