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

## Independently derived expected results (spec/)

- `$100` cash, two `$80` limit buys → first PENDING with `$80` reserved, second REJECTED (Report #1 example).
- Buy 10 @ $8, sell 6 @ $10 → realized P&L = 6 × ($10 − $8) = **$12**, cash = 100 − 80 + 60 = **$80**.
- Min-variance weights for uncorrelated variances 0.04 / 0.01 → 0.01/(0.05), 0.04/(0.05) = **20 % / 80 %**.
- Hedge whose cost exceeds cash → no hedge, no orders, cash unchanged (all-or-none).

## Open items

- Confirm data provider and rate limits with the team (Yahoo used for now).
- Decide whether to port storage to MySQL for the final submission.
- Optional news/LLM headline context (Section 5) not started.
- Equity-over-time chart for the dashboard (needs daily portfolio snapshots).
