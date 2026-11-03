# Development log (for Report #2+)

Report #1 asks the team to record prompts, bugs, fixes, code versions and test runs as they happen.

| Date | Prompt / change | Bug or issue found | Verification |
|---|---|---|---|
| 2026-11-03 | Gave Claude Code the Report #1 PDF: "make a webapp and start working on it". It generated the Node/Express app, SQLite schema, the 8 concept services, web UI and Jasmine specs. | — | 30 Jasmine specs written alongside the code. |
| 2026-11-03 | First test run | 16 specs failed with `FOREIGN KEY constraint failed`: `saveHistory` inserted price bars before the `stock` row existed. | Fixed by creating the stock row inside the same transaction; 30/30 specs pass. |
| 2026-11-03 | Manual UI check in browser | Wide tables pushed the page sideways on narrow windows. | CSS fix (`min-width: 0` on grid children). |
| 2026-11-03 | End-to-end check with real Yahoo data | — | Alice + Bob KO market orders pooled into basket #1 and filled at one shared price at cutoff; oversized NVDA order rejected with INSUFFICIENT_CASH; 4-leg hedge filled atomically; 20 suggestions spanning 11 sectors. |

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
