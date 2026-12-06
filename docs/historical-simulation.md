# Historical trading algorithms and replay

Implemented November 22, 2026 for the paper-trading project.
Historical replay is the user-selected simulation mode. Each run has its own
cash account and reads daily price history; it does not execute portfolio orders.

## Algorithms

| Strategy key | Signal rules |
|---|---|
| `SMA_CROSS` | SMA50 above SMA200 enters; below exits |
| `RSI_REVERSION` | RSI14 below 30 enters; above 70 exits |
| `MACD_CROSS` | MACD12/26 above its EMA9 signal enters; below exits |
| `BOLLINGER_REVERSION` | Close below the lower 20/2 band enters; above the middle exits |
| `EMA_TREND` | EMA20 above EMA50 enters; below exits; equal averages hold |
| `DONCHIAN_BREAKOUT` | Close above the preceding 20-bar high enters; below the preceding 10-bar low exits |
| `RSI_TREND` | Above SMA200 and RSI below 40 enters; below SMA200 or RSI above 60 exits |
| `BUY_HOLD` | Always-long signal; replay's protective exits may close positions and allow later re-entry |

Ten strategies plus buy-and-hold participate in Strategy advisor ranking, giving
31 strategy/cadence combinations (SMA 21/51 crossover, RSI 21 reversion and RSI 51
momentum were added later). Buy-and-hold uses daily cadence in that ranking.
Historical replay allows an explicitly selected cadence and adds its own allocation
and protective-exit controls. Ranking backtests retain their existing fully invested,
fractional-share model; replay uses risk-sized whole shares. Those results need not match.

The EMA, ATR and channel definitions follow the
[Fidelity EMA guide](https://www.fidelity.com/learning-center/trading-investing/technical-analysis/technical-indicator-guide/ema),
[Fidelity ATR guide](https://www.fidelity.com/learning-center/trading-investing/technical-analysis/technical-indicator-guide/atr),
and [TradingView Donchian guide](https://www.tradingview.com/support/solutions/43000502253-donchian-channels-dc/).
The specific periods and entry/exit combinations above are fixed application model
choices, not claims of optimal trading performance. Flat-price RSI now returns neutral 50.

## Execution and accounting

- Use 200 warm-up bars. Blank dates use the final 252 bars ending at the requested
  end date, or at the latest cached date. Actual dates are included in results.
- At a signal bar's close, schedule an order for the following bar's open.
  Donchian signals exclude the current bar from channel bounds.
- Entry stop distance is prior-bar ATR14 times `stopAtr`.
  Size whole shares to fit cash, maximum allocation and planned stop-risk budgets.
  Include entry and planned stop-exit costs in that risk budget.
- Cash and notional amounts use integer cents. Per-side costs are rounded up to
  the next cent. A bounded sizing search prevents rounding from overspending cash.
- Existing stops and targets check the opening price first. A gap through a stop
  exits at the open, not at the unavailable stop price. A target gap also fills at
  the open. An opening protective exit takes precedence over a signal exit.
- Intraday low/high then check stop and target. If both were touched, assume the
  stop occurred first because daily OHLC cannot establish event order.
- A newly entered position can hit its protection on the entry bar. Trailing stops
  update after the close and first apply on the following bar.
- Stops/targets check every bar regardless of the signal cadence. `takeProfitR=0`
  disables the target. Trailing can be disabled independently.
- Mark open positions at the final close without inventing a liquidation.
  Closed-trade win rate excludes open positions; profit factor is unavailable when
  there are no realized losses. Sharpe/volatility use daily arithmetic equity returns.
- The separate benchmark invests full initial capital in whole shares at the first
  executable open, applies the same entry cost, and has no stops or forced exit.

## Controls and API

`GET /api/simulations/strategies` lists algorithm keys and rules.
`POST /api/simulations/:ticker` accepts:

| Input | Default | Allowed values |
|---|---|---|
| `strategy` | `EMA_TREND` | Algorithm keys above |
| `frequency` | `DAILY` | `DAILY`, `WEEKLY`, `MONTHLY` |
| `initialCash` | 100000 USD | 1 through 1 billion USD |
| `allocationPct` | 0.25 | 0.001 through 1 |
| `riskPct` | 0.01 | 0.0001 through 0.1 |
| `stopAtr` | 2 | 0.1 through 10 |
| `takeProfitR` | 3 | 0 through 20 |
| `trailingStop` | true | Boolean |
| `costBps` | Server's `BACKTEST_COST_BPS` | 0 through 1000 bps per side |
| `from`, `to` | Latest 252 bars | Optional ISO dates, inclusive |

UI allocation/risk fields are percentages; API fields are decimal fractions.
The UI initially displays 10 bps if the server default is zero, making the chosen
cost explicit; it can be set to zero. Data source, dates and assumptions accompany
every result. Synthetic history is labelled. Malformed bars and unsafe share
counts are rejected instead of producing plausible-looking results.

## Verification and limits

Combined Jasmine suite: **156 specs, zero failures**.
Tests cover all new signals, causality, data-revision cache invalidation, exact
fee arithmetic, prior-bar ATR, sizing budgets, gap exits, same-bar ambiguity,
trailing activation, monthly protective checks, no-fill cases, date ranges,
reproducibility, malformed inputs and unchanged persisted portfolio state.

HTTP checks exercised all eight algorithms and 22 ranked combinations.
A read-only sweep ran **344 replays across all 43 cached Yahoo-history tickers**;
cash and share invariants held throughout. Browser visual verification remains
unavailable under the current computer-use restrictions.

This is a daily-bar execution model. It omits dividends, taxes, exchange order
books, partial fills and volume-based liquidity limits. Fixed costs approximate
fees/slippage. Gaps can exceed stop risk, and daily price paths are ambiguous.
Ticker selection is a fixed current-company universe, so historical results have
survivorship bias. Ranking is retrospective, not out-of-sample validation; replay
uses the strategy explicitly chosen by the user. No profitable outcome is assumed.
