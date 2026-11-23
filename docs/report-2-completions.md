# Report #2 completions

**Team:** Rishabh Shah, Om Patel, Chandan Bhopi
**Completed:** November 22, 2026

The remaining backtest-cost and custom-sector-scenario work is implemented.
The original Report #2 PDFs retain their historical status; this document records
the later completion. MySQL migration remains conditional; SQLite is the selected
runtime database, as confirmed by the user.

| Item | Result | Main files |
|---|---|---|
| Cost-aware backtests | Per-side costs change executed quantities, proceeds, returns, risk metrics and rankings | `src/services/strategy.js` |
| UI cost controls | Include/exclude costs; editable basis points; matching zero-cost chart and table | `public/app.js` |
| Cost provenance | API labels, cache separation, Suggestions label and analyst-brief fact | `strategy.js`, `portfolio.js`, `brief.js`, `server.js` |
| Sector scenarios | Multiple sector shocks, position contributions and projected portfolio equity | `src/services/risk.js`, `server.js`, `public/app.js` |
| Validation | Hand-calculated examples, invalid inputs, missing quotes and unchanged portfolio state | `spec/strategy.spec.js`, `spec/risk.spec.js` |
| Storage decision | Keep SQLite; MySQL is not required by the available Report #3 assignment | `src/db.js` |

## Reproduction

1. Run `npm ci`, `npm run data:import`, `npm test`, then `npm start`.
2. Open Strategy, choose AAPL and a horizon, select Include costs, set 10 bps,
   then Analyze. Inspect the comparison and the paired window-return bars.
3. Disable costs and Analyze again. The original zero-cost ranking is restored.
4. Create a portfolio and virtually buy shares. Open Research; enter -20 for
   Information Technology in Sector price scenario, then Calculate scenario.
5. Inspect position-level loss, equity change and projected equity. Existing
   holdings and order status remain unchanged.

An entry at 100 bps consumes 1% of traded notional. With flat prices and initial
capital normalized to 1, an open buy leaves `1 / 1.01` in marked equity. A completed
buy/sell round trip leaves `0.99 / 1.01`, or a 1.9802% loss. No sale is invented
at a window boundary. The model combines fees and slippage into the selected rate;
it excludes taxes and dividends.

For $400 cash, $400 in technology and $200 in health care, shocks of -20% and +10%
produce `-80 + 20 = -60` P&L and $940 projected equity. Cash remains $400.
Unspecified sectors use zero shock. Missing prices suppress portfolio totals;
stale prices produce explicitly labelled estimates. Cross-sector correlations and
secondary effects are outside this direct-price scenario.

## Verification

The combined suite has **156 passing Jasmine specs**, including later historical-replay tests. Twelve Report #2 completion cases verify
execution-cost arithmetic, defaults, invalid values, matching comparisons and
cache separation; sector P&L aggregation, bounds, cash-only behavior, missing or
stale data and unchanged persisted balances/holdings/orders.

Local HTTP checks also verified all 22 current cost-adjusted strategy combinations,
matching zero-cost comparison, exact scenario P&L, rejected malformed inputs and
unchanged persisted portfolio state. Visual browser verification was blocked:
browser access host unavailable and native Dia access not approved.

`BACKTEST_COST_BPS` sets the default for Strategy, Suggestions and stock briefs.
Strategy's controls override the cost for that Strategy request only.
Both new features are research calculations; they do not charge actual portfolio
cash or place orders. Report #3 external quote capture and both submitted CSVs
remain separate from these calculations.
