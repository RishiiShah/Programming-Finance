# Project Report 2 — Research Analytics and Grounded AI Analyst

**Project:** Paper Trader — Programming Finance
**Status:** Implemented. Parts A–C, Section 18 order-flow simulation, Section 19 costs/sector scenarios, and Section 20 historical algorithm replay are in the repository. Current suite: 156 Jasmine specs passing offline, including Report #3. SQLite remains the selected database; conditional MySQL migration is not required by the available submission instructions.
**Intended repository path:** `docs/project report 2.md`
**Baseline:** Report #1 build (8 concepts, 61 Jasmine specs, optional Tavily news)

---

## 1. Purpose

Report #1 delivered the core paper-trading simulator: investors, portfolios, stocks, technical indicators, strategy backtests, orders, hedges, baskets, equity history, and optional display-only news.

Report #2 adds the layer that makes the simulator useful for research rather than only execution:

1. **Trader-grade analytics** — the indicators, relative-strength measures, risk statistics, levels, and position-sizing tools that working traders actually consult.
2. **A grounded AI analyst brief** — an AI feature that explains the computed facts in plain language while being structurally prevented from inventing numbers.

The central design rule:

> **The application computes every number. The AI only narrates facts it is given.**

News remains context-only, as established in Report #1. The AI brief is never part of the order, fill, quote, or scoring path.

---

## 2. Goals and non-goals

### Goals

- Add ATR, ADX, Stochastic, OBV, ROC, VWAP, Donchian channels, 52-week range, and support/resistance levels.
- Add relative strength versus SPY, beta, alpha, correlation, volatility, Sharpe, Sortino, Calmar, VaR/CVaR, maximum drawdown, concentration, portfolio heat, and a stress test.
- Add a multi-timeframe view (daily, weekly, monthly) and an explainable composite signal score.
- Add ATR-based stop suggestions and risk-based position sizing.
- Add a deterministic, offline AI brief that works with no API key.
- Add an optional LLM mode with fact-ID citations, digit-free prose, a post-generation verifier, and template fallback.
- Add tests proving the verifier rejects invented numbers and uncited claims.

### Non-goals (Report #2)

- No real-money execution, short selling, options, or margin.
- No price prediction or “buy/sell” advice from the AI.
- No automatic trading driven by the AI or by news.
- No user accounts, authentication, or multi-tenant deployment.
- No machine-learning price model in this release (possible Report #3 extension).
- No alerting/watchlist feature in this release (Track 4 from the feature menu; deferred).

---

## 3. Report #1 baseline before these additions

| Area | Existing implementation |
|---|---|
| Indicators | SMA, EMA, RSI, MACD, Bollinger in `src/services/indicators.js` |
| Strategy | Five rule sets × three check frequencies, non-overlapping window backtests in `src/services/strategy.js` |
| Portfolio | Cash, reserved cash, holdings, valuation, snapshots in `src/services/portfolio.js` |
| Hedge | Long-only minimum-variance optimizer in `src/services/hedge.js` |
| News | Optional Tavily headlines, cached, display-only in `src/services/news.js` |
| Storage | SQLite via `node:sqlite`, schema in `src/db.js` |
| API/UI | Express routes in `src/server.js`, single-page client in `public/app.js` |
| Tests | 61 Jasmine specs, no network in the suite |

Analytical gaps at that baseline (addressed by the later implementation sections):

- No ATR, ADX, Stochastic, OBV, VWAP, Donchian, or 52-week context.
- No beta, alpha, relative strength, VaR, Sortino, Calmar, concentration, or portfolio heat.
- Backtests have no transaction costs or benchmark comparison.
- No explainable composite signal and no position-sizing helper.
- News is listed but not interpreted.
- No AI layer at all.

---

## 4. Architecture

```
cached OHLCV ──> analytics.js ──> per-ticker facts ──┐
                     │                               ├──> brief.js ──> UI
                     └──> risk.js ──> portfolio facts ┘        │
                                                    optional LLM ──> verify.js
                                                              │
                                                    fail ──> template fallback
```

Data rules:

- All prices come from the existing `stock` / `price_bar` tables, populated by Yahoo or the labelled synthetic fallback.
- All analytics are computed on demand from cached bars; nothing is stored except the brief cache.
- The LLM receives a compact facts packet, never the database, never investor names, and never portfolio names.
- The brief is display-only. It cannot change a quote, a fill, a backtest score, an order, or a holding.

---

## 5. New and changed files

| File | Change |
|---|---|
| `src/services/indicators.js` | Add ATR, ADX, Stochastic, OBV, ROC, rolling VWAP, Donchian; keep existing functions and `INDICATORS` API |
| `src/services/stats.js` | **New.** Extract `covariance` and `alignedReturns` from `hedge.js`; add beta, correlation, percentile, Sharpe, Sortino, Calmar, maximum drawdown, annualized volatility |
| `src/services/analytics.js` | **New.** Per-ticker indicators, multi-timeframe view, relative strength, composite score, levels, sizing |
| `src/services/risk.js` | **New.** Portfolio beta/alpha, VaR/CVaR, heat, concentration, correlation matrix, stress test |
| `src/services/brief.js` | **New.** Fact packet, template narrator, LLM orchestration, cache |
| `src/services/llm.js` | **New.** Optional OpenAI-compatible client |
| `src/services/verify.js` | **New.** Fact-ID, digit, banned-phrase, and schema validation |
| `src/services/hedge.js` | Import shared statistics from `stats.js`; re-export `covariance` for existing specs |
| `src/universe.js` | Add `BENCHMARKS` (SPY) and `isKnownTicker`; keep SPY out of suggestion ranking |
| `src/services/stock.js` | Allow benchmark tickers in metadata and synthetic fallback |
| `src/db.js` | Add the `ai_brief` table (new table, no column migration) |
| `src/server.js` | Add analytics, risk, brief, market-overview, and AI-status routes |
| `public/index.html` | Add the Research navigation item |
| `public/app.js` | Add Research view, dashboard risk card, AI brief card |
| `public/styles.css` | Styles for score bar, fact chips, correlation heatmap, badges |
| `scripts/seed.js`, `scripts/refresh.js` | Preload and refresh SPY alongside the universe |
| `spec/indicators.spec.js` | Extend with new indicator tests |
| `spec/analytics.spec.js` | **New.** |
| `spec/risk.spec.js` | **New.** |
| `spec/brief.spec.js` | **New.** |
| `spec/market.spec.js` | **New.** |
| `README.md`, `DEMO.md`, `DEVLOG.md` | Document endpoints, configuration, demo steps, and decisions |

---

## 6. Part A — Trader analytics engine

### 6.1 New indicator functions

All functions are causal: the value at bar `i` uses only bars `0..i`. Warm-up positions are `null`.

| Function | Definition |
|---|---|
| `atr(bars, n = 14)` | Wilder smoothing of true range `max(high−low, |high−prevClose|, |low−prevClose|)` |
| `adx(bars, n = 14)` | Wilder smoothing of +DM, −DM, and true range; returns ADX and +DI/−DI |
| `stochastic(bars, k = 14, d = 3)` | `%K = (close − lowK) / (highK − lowK) × 100`; `%D = SMA(%K, d)` |
| `obv(bars)` | Cumulative volume signed by close-to-close direction |
| `roc(values, n = 20)` | `(close[i] / close[i−n] − 1) × 100` |
| `vwap(bars, n = 20)` | Rolling `Σ(typical price × volume) / Σ(volume)` |
| `donchian(bars, n = 20)` | Highest high and lowest low over the window |
| `realizedVol(values, n)` | Standard deviation of daily returns, annualized by `√252` |

Existing SMA/EMA/RSI/MACD/Bollinger functions and the `INDICATORS` registry remain unchanged so the current Strategy page keeps working.

### 6.2 `analytics.js` output

```js
{
  ticker, companyName, sector, source, asOf, bars, historyFrom, historyTo,
  quote,
  indicators: {
    sma50, sma200, ema20, rsi14, macd, macdSignal, macdHist,
    bbUpper, bbLower, bbWidth, atr14, atrPct, adx14, plusDI, minusDI,
    stochK, stochD, obv, obvSlope, vwap20, roc20,
    donchianHigh20, donchianLow20, high52w, low52w
  },
  signals: {
    simple: { SMA: 'BUY', EMA: 'BUY', RSI: 'HOLD', MACD: 'BUY', BOLLINGER: 'HOLD' },
    composite: {
      score,          // -100..100
      label,          // BULLISH | NEUTRAL | BEARISH
      confidence,     // 0..1, agreement among components, not a probability
      setup,          // "Trend continuation", "Oversold in uptrend", "No clear edge"
      components: [{ name, value, weight, contribution }]
    }
  },
  multiTimeframe: {
    DAILY:   { trend, rsi, macd, alignment },
    WEEKLY:  { trend, rsi, macd, alignment },
    MONTHLY: { trend, rsi, macd, alignment }
  },
  relative: { bench: 'SPY', rs63, rs126, rs252, beta, alpha, correlation },
  risk: { vol20, vol252, maxDrawdown1y, var95, cvar95 },
  levels: { support: [...], resistance: [...], atrStop, riskPerShare },
  quality: { synthetic, stale, sufficientHistory, caveats: [...] }
}
```

### 6.3 Composite signal

The composite score is deliberately explainable. Weights sum to 1:

| Component | Weight | Sub-signals (+1 / 0 / −1) |
|---|---:|---|
| Trend | 35% | Close > SMA50; SMA50 > SMA200; ADX > 20 |
| Momentum | 30% | MACD histogram > 0; ROC20 > 0; RSI between 50 and 70 |
| Mean reversion | 15% | RSI < 30; close < lower Bollinger band |
| Volume | 20% | OBV slope > 0; close > VWAP20 |

Each sub-signal is −1, 0, or +1. The weighted sum is normalized to −100…+100.

- **Confidence** = agreeing components ÷ non-neutral components, multiplied by a data-quality factor. Fewer than 200 bars or synthetic data lowers it.
- **Setup labels** are rule-based, for example:
  - `score > 40`, `ADX > 20`, `close > SMA50` → “Trend continuation”
  - `RSI < 30`, `close > SMA200` → “Oversold in uptrend”
  - `|score| < 20` → “No clear edge”
  - Low Bollinger width percentile → “Volatility squeeze”
- The UI shows every component and its contribution, so the score is auditable.

The label is descriptive, not predictive. It is never presented as a forecast.

### 6.4 Relative strength and beta

Using `stats.js` and daily log returns aligned on common dates:

- **Beta** = `Cov(stock, SPY) / Var(SPY)`
- **Alpha** (annualized) = `(mean(stock) − rf_daily − beta × (mean(SPY) − rf_daily)) × 252`
- **Relative strength** = stock return minus SPY return over 63, 126, and 252 trading days
- **Correlation** = `Cov(stock, SPY) / (σ_stock × σ_SPY)`

If SPY is unavailable or the overlap is too short, these fields are `null` and the UI says “benchmark unavailable”. Nothing is fabricated.

### 6.5 Levels and position sizing

- Support/resistance from recent Donchian bounds and swing highs/lows.
- 52-week high/low and distance from each.
- **ATR stop** = `last price − 2 × ATR(14)` for a long position.
- **Risk per share** = `2 × ATR(14)`.
- **Suggested shares** = `floor(equity × RISK_PER_TRADE_PCT / riskPerShare)`, default risk per trade 1%.
- **Reward-to-risk** versus the nearest resistance level.

Position sizing uses portfolio equity, so the UI calls the portfolio-aware endpoint when a portfolio is selected.

### 6.6 Multi-timeframe view

Resample daily bars to weekly and monthly using the existing `resample()` function, then compute:

- Trend: close vs SMA50 and SMA50 vs SMA200
- RSI
- MACD histogram

`alignment` is `BULLISH` if all three timeframes agree, `BEARISH` if all three agree down, otherwise `MIXED`. This is the “multi-timeframe confirmation” check traders commonly use.

### 6.7 Market overview

`GET /api/market/overview` computes, from cached universe bars with concurrency 6:

- Percentage of the 43-stock universe above SMA50 and SMA200
- Advancers vs decliners on the latest bar
- Average RSI and percentage of names with RSI > 70 or < 30
- Regime: **risk-on** when breadth50 > 60% and breadth200 > 55%; **risk-off** when breadth50 < 40% and breadth200 < 45%; otherwise **neutral**
- Sector 3-month relative strength versus SPY, sorted

Results are cached in memory for 5 minutes. Missing tickers are skipped and reported, never invented.

---

## 7. Part B — Portfolio risk

`risk.js` aligns daily returns for holdings, cash, and SPY over a configurable window (default 252 trading days).

| Metric | Definition |
|---|---|
| Portfolio beta | `Cov(portfolio, SPY) / Var(SPY)`; cash contributes zero |
| Alpha | Annualized excess return after beta adjustment |
| Volatility | Annualized standard deviation of portfolio daily returns |
| Sharpe | `mean excess return / σ × √252` |
| Sortino | `mean excess return / downside deviation × √252` |
| Calmar | `CAGR / |max drawdown|` |
| Max drawdown | Largest peak-to-trough decline over the window |
| VaR 95% | Positive loss percentage at the 5th percentile of daily returns |
| CVaR 95% | Mean loss beyond the 5th percentile |
| Concentration | Herfindahl–Hirschman index `Σ wᵢ²`; effective number of positions `1 / HHI` |
| Sector weights | Market value by sector |
| Correlation matrix | Pairwise correlation of holdings |
| Portfolio heat | `Σ(shares × 2 × ATR) / equity`; warning above 6% |
| Stress test | `−10% SPY shock × beta × market value` |
| Benchmark comparison | Portfolio return minus SPY return over the window |

Edge cases:

- Empty portfolio → `available: false` with a reason.
- One holding → beta and volatility still computed; correlation matrix is trivially 1.
- Cash-only → beta 0, volatility 0, VaR 0, with an explanatory note.
- Missing overlap dates → affected metric is `null`, not zero.
- Fewer than 60 overlapping returns → metrics marked unavailable.

---

## 8. Part C — Grounded AI analyst brief

### 8.1 Facts packet

`buildFacts()` produces a flat, typed list with stable IDs:

```js
{
  id: 'rsi14',
  section: 'momentum',
  label: 'RSI(14)',
  value: 31.2,
  formatted: '31.2',
  unit: 'index',
  asOf: '2026-11-11',
  source: 'yahoo'
}
```

Sections: price, trend, momentum, volatility, relative, levels, risk, backtest, portfolio, news.

News facts include title, source, date, and URL, and are only included when available. Investor names and portfolio names are never included in the packet sent to an LLM.

### 8.2 Three modes

| Mode | Behavior |
|---|---|
| `template` **(default)** | Deterministic prose selected by threshold rules. Works offline. No LLM risk. |
| `llm` | Optional OpenAI-compatible call. Falls back to template on timeout, error, or verifier failure. |
| `off` | Analytics only; no brief card. |

### 8.3 LLM contract

The model must return JSON:

```json
{
  "headline": "Digit-free, at most 90 characters",
  "summary": "Digit-free, at most 400 characters",
  "insights": [
    { "factIds": ["rsi14", "adx14"], "text": "Digit-free commentary" }
  ],
  "risks": [
    { "factIds": ["var95"], "text": "Digit-free commentary" }
  ],
  "dataCaveats": ["Digit-free"]
}
```

The model never writes numbers. The server renders the cited fact values next to each insight.

### 8.4 Verification

`verify.js` enforces:

1. Every cited fact ID exists in the packet.
2. Headline, summary, and commentary contain no digits, `%`, or `$`.
3. Banned phrases are rejected: “price target”, “guaranteed”, “will rise”, “will fall”, “buy now”, “sell now”, “recommend buying”, “recommend selling”.
4. Lengths and item counts are within limits.
5. Strings are non-empty.

Invalid entries are dropped. If no valid insight remains, or more than 20% of entries were dropped, the server returns the template brief with a `fallbackReason`.

`verified = true` only when nothing was dropped.

This does not prove qualitative correctness. Citations, the visible facts panel, and the template default are the mitigations. The report should state this limitation explicitly.

### 8.5 Audit cache

```sql
CREATE TABLE IF NOT EXISTS ai_brief (
  brief_id       INTEGER PRIMARY KEY,
  scope          TEXT NOT NULL,            -- STOCK | PORTFOLIO
  subject        TEXT NOT NULL,            -- ticker or portfolio id
  horizon        INTEGER,
  risk           TEXT,
  mode           TEXT NOT NULL,            -- template | llm
  facts_hash     TEXT NOT NULL,
  model          TEXT,
  prompt_version TEXT NOT NULL,
  verified       INTEGER NOT NULL,
  payload_json   TEXT NOT NULL,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
```

- Cache key: SHA-256 of the facts packet, mode, model, and `PROMPT_VERSION` (`brief-v1`).
- TTL: 15 minutes (`AI_BRIEF_TTL_MIN`).
- `?force=1` bypasses the cache.
- In-memory throttle per subject to limit repeated LLM calls.
- The payload stores the full brief, including citations and the facts used, for auditability.

### 8.6 Guardrails

- No path from the brief to orders, fills, quotes, holdings, or strategy scores.
- No price targets, forecasts, or buy/sell directives.
- Refuses when history is insufficient.
- Labels synthetic and stale data prominently.
- Visible disclaimer: “Generated from computed data. Not investment advice.”
- API key stays server-side and never reaches the browser.
- LLM timeout defaults to 20 seconds; failure is non-blocking.
- The page renders analytics first; the brief loads separately.

---

## 9. API additions

| Method | Path | Returns |
|---|---|---|
| `GET` | `/api/stocks/:ticker/analytics?horizon=&risk=&bench=` | Per-ticker analytics payload |
| `GET` | `/api/stocks/:ticker/brief?horizon=&risk=&mode=&force=1` | Brief plus facts |
| `GET` | `/api/portfolios/:id/risk?window=252&bench=SPY` | Portfolio risk payload |
| `GET` | `/api/portfolios/:id/brief?mode=&force=1` | Portfolio brief plus facts |
| `GET` | `/api/market/overview` | Breadth, regime, sector relative strength |
| `GET` | `/api/ai/status` | `{ mode, llmConfigured, model, cacheTtlMin }` |

Console output follows the existing event-log style:

- Analytics: ticker, composite score, label, confidence, key indicator values.
- Brief: mode, model, verified/fallback, fact count.
- Risk: beta, volatility, VaR, heat, benchmark return.

---

## 10. UI

### 10.1 Research view

Add a **Research** item to the navigation after Strategy.

Sections:

1. **Header** — ticker, company, price, quote status, source, as-of date.
2. **KPI strip** — composite score, RSI, ADX, ATR%, beta, 6-month relative strength, VaR95, 52-week range.
3. **Composite score** — horizontal score bar, label, confidence, setup, component table with contributions.
4. **Charts** — price with SMA50/200, Bollinger bands, Donchian bounds, and VWAP; RSI; MACD histogram; Stochastic; OBV; ADX.
5. **Multi-timeframe grid** — daily/weekly/monthly trend, RSI, MACD, alignment.
6. **Risk card** — beta, volatility, Sortino, Calmar, max drawdown, VaR/CVaR, heat, HHI, sector weights, correlation heatmap (styled HTML table, no new chart library), stress test.
7. **Levels and sizing** — support, resistance, ATR stop, risk per share, suggested shares, reward-to-risk.
8. **AI brief card** — mode badge, insights with fact chips, risks, caveats, expandable “Facts used” table, disclaimer, Regenerate button.

Data-quality notes appear whenever data is synthetic, stale, or insufficient.

### 10.2 Dashboard additions

- **Risk snapshot** card: beta, VaR95, portfolio heat, benchmark return, link to Research.
- **Market regime** line: breadth above SMA50/200, advancers/decliners, risk-on/neutral/risk-off, sector leaders.

### 10.3 Brief loading behavior

- Template mode: renders immediately with the analytics.
- LLM mode: loads behind a “Generate brief” button so the page is never blocked and demo cost is controlled.
- Fallback: visible amber badge with the reason, plus the template content.

---

## 11. Configuration

| Env variable | Default | Purpose |
|---|---|---|
| `AI_MODE` | `template` | `template`, `llm`, or `off` |
| `AI_BASE_URL` | `https://api.openai.com/v1` | OpenAI-compatible endpoint |
| `AI_API_KEY` | empty | Server-side key |
| `AI_MODEL` | small/cheap model | Operator choice |
| `AI_TIMEOUT_MS` | `20000` | Request timeout before fallback |
| `AI_BRIEF_TTL_MIN` | `15` | Cache freshness |
| `BENCHMARK` | `SPY` | Beta and relative-strength baseline |
| `RISK_FREE_RATE` | `0` | Keeps Sharpe consistent with existing backtests |
| `RISK_PER_TRADE_PCT` | `0.01` | Position sizing |
| `BACKTEST_COST_BPS` | `0` | Opt-in transaction costs; preserves existing demo numbers |

`AI_MODE=llm` without a key behaves like `template` and reports `llmConfigured: false`.

---

## 12. Testing plan

All tests run without network access. External calls are mocked, following the pattern in `spec/news.spec.js`.

### Indicators

- ATR on a hand-computed series.
- ADX trend strength on a monotonic series.
- Stochastic bounds 0–100 and warm-up nulls.
- OBV sign behavior.
- VWAP against a hand-computed weighted average.
- Donchian highs/lows.
- ROC.
- Causality: adding future bars does not change earlier values.

### Analytics

- Composite score stays within −100…+100.
- Confidence stays within 0…1.
- Beta of a series against itself is 1.
- Relative strength of a series against itself is 0.
- Insufficient history raises `NO_DATA`.
- Synthetic provenance is preserved in `quality`.
- Multi-timeframe resampling does not throw on short histories.

### Risk

- 100% SPY portfolio has beta 1.
- Cash-only portfolio has beta 0 and VaR 0.
- Covariance matrix is symmetric.
- Correlation diagonal is 1.
- HHI is 1 for a single holding.
- Empty portfolio returns `available: false`.
- Heat formula matches a hand calculation.
- Stress test sign and magnitude.

### Brief

- Fact IDs are unique.
- Every template number comes from a fact.
- Valid mocked LLM JSON yields `verified: true`.
- Invented digit in commentary causes rejection or fallback.
- Unknown fact ID is dropped.
- Banned advice phrase triggers fallback.
- Cache hit does not call `fetch`.
- `force=1` bypasses the cache.
- Template mode never calls the LLM.
- Brief generation writes nothing to orders or holdings.
- `ai_brief` row is written with the facts hash and prompt version.

### Market overview

- Breadth with known SMA positions.
- Regime thresholds at the boundaries.
- Sector relative-strength ordering.

### Regression

- Existing 61 specs continue to pass.
- Existing strategy numbers are unchanged with `BACKTEST_COST_BPS=0`.
- Existing pages load with no AI configuration.

Target: approximately 90+ specs, zero failures.

**Result:** 113 specs, zero failures. `npm test` runs fully offline; every external call is
mocked and the market simulation is forced off so the results are deterministic.

---

## 13. Build order

1. Extract `stats.js`; add indicator functions and tests.
2. Implement `analytics.js`, composite score, relative strength, and tests.
3. Implement `risk.js`, SPY benchmark support, and tests.
4. Add API routes and market overview.
5. Build the facts packet, template narrator, `ai_brief` cache, and tests.
6. Build `llm.js`, `verify.js`, mocked-fetch tests, and fallback behavior.
7. Build the Research UI and dashboard risk card.
8. Add SPY to seed/refresh scripts; update README, DEMO, and DEVLOG.
9. Run `npm test`, then a browser check at 1280/1366/1512 px with zero console errors.

---

## 14. Acceptance criteria

- `npm test` passes with the new specs.
- Research works offline with no AI key, using template mode and labelled synthetic data.
- LLM mode shows “verified” for valid output and visibly falls back for invalid output.
- No path exists from a brief to quotes, fills, scores, orders, or holdings.
- Dashboard risk card handles zero, one, and many holdings.
- Existing pages, demo flow, and expected numbers are unchanged with costs off.
- README, DEMO, and DEVLOG document the new endpoints, configuration, and decisions.
- The report states the AI limitation honestly: numbers are verified, qualitative prose is constrained and cited but not mathematically proven.

---

## 15. Risks and trade-offs

| Risk | Mitigation |
|---|---|
| LLM prose can be qualitatively wrong | Fact citations, visible facts panel, template default, verifier, fallback |
| LLM outage or slow response | 20 s timeout, non-blocking UI, cached template fallback |
| Yahoo rate limits during breadth scan | Cached bars, concurrency 6, 5-minute cache, skip failures |
| SPY unavailable | Beta/alpha/RS set to `null`, explicit “benchmark unavailable” label |
| VaR based on 252 observations | Label as a sample estimate; show the window |
| Correlation heatmap cost with many holdings | Cap at held positions; pairwise O(n²) is small for this universe |
| Backtest costs change existing demo numbers | Default costs to 0, expose a UI toggle, document the change |
| Synthetic data mistaken for market data | Source labels everywhere, brief caveat, existing quote-status rules |
| API key exposure | Server-side only, never returned by `/api/ai/status` |
| Cost of repeated LLM calls | Cache, per-subject throttle, explicit “Generate brief” button |

---

## 16. Suggested demo flow

1. Open **Research** for `NVDA`.
2. Show the composite score and its component table.
3. Point out ADX, ATR%, beta, 6-month relative strength, and the 52-week range.
4. Show multi-timeframe alignment and the levels/sizing table.
5. Generate the AI brief; open “Facts used” and show that every number is a computed fact.
6. Show the badge: “Deterministic template” without a key, or “LLM · verified” with one.
7. (Optional) Point the LLM at a mock endpoint that returns an invented number; show the verifier rejecting it and the template fallback.
8. Open the dashboard and show the risk snapshot and market regime.

---

## 17. Mapping to course concepts

| Course concept | Report #2 contribution |
|---|---|
| Technical Indicator | Seven new indicators, multi-timeframe analysis, support/resistance |
| Trading Strategy | Composite signal, benchmark comparison, optional cost-aware backtests |
| Portfolio | Risk metrics, concentration, correlation, stress test |
| Hedge | Shared covariance/return utilities; risk framework supports hedge evaluation |
| Stock | Benchmark support and data-quality metadata |
| Order | Position sizing and ATR stops inform order quantity (no automatic execution) |
| Investor | Risk tolerance continues to drive strategy ranking and brief context |
| Basket | Unchanged; briefs never enter basket execution |

The AI layer is an explanatory interface over these concepts, not a replacement for them.

---

## 18. Implemented add-on — order-flow market simulation

After the plan above was written, the professor suggested that stock prices should actually move
when people buy and sell, so the value of an invested portfolio fluctuates like a real market.
That feature is implemented in `src/services/market.js` and the `sim_quote` table.

### 18.1 Price process

Each ticker keeps one intraday quote, anchored to its last real daily close:

- **Market noise:** a mean-reverting random walk in log price. The fair price is the anchor, so
  the quote fluctuates without drifting away from the cached data. The default tick volatility is
  deliberately exaggerated for a visible demo and is configurable.
- **Order flow impact:** a square-root model,
  `impact = coef × sqrt(shares / simulated liquidity)`, capped at 5 %.
  A BUY raises the price, a SELL lowers it. Half of the impact moves the fair price permanently;
  the other half decays back over later ticks.
- **Liquidity:** 0.1 % of 20-day average daily volume by default, so a small order has a small
  effect and a large order visibly moves the quote.
- **Bounds:** price and fair value are clamped to ±50–200 % of the previous close, preventing
  runaway simulations.

### 18.2 Execution and valuation

- MARKET orders execute at the post-impact price they create.
- LIMIT orders keep their limit semantics: they execute at the resting price and the market moves
  afterwards, so a limit buy is never filled above its limit.
- Pooled baskets compute one aggregate impact and charge every member the same shared price.
- `getQuote` prefers the simulated quote, so portfolio valuation, unrealized P&L, suggestions and
  hedge execution all mark to the live simulated price.
- Every valuation while the simulation is on writes a `portfolio_snapshot` point, so the equity
  line moves even when no trade is placed.
- Historical `price_bar` rows are never modified. Data provenance is explicit:
  `source: "simulated"`, `underlyingSource: "yahoo" | "synthetic"`, and `anchorAsOf`.

### 18.3 Dashboard and API

- **Live simulated market** card: biggest movers, tick interval and last update.
- Dashboard polls every 5 seconds and updates KPI cards, holdings table, allocation doughnut,
  equity chart and movers in place, without rebuilding the page.
- Trade page polls the selected ticker's quote every 5 seconds and shows the change, day range and
  simulated-from label.
- `GET /api/market/live` returns current simulated quotes; `GET /api/market/status` returns the
  tick settings.
- `MARKET_SIM=off` restores the original static-quote behaviour. The test suite forces it off so
  every spec remains deterministic.

### 18.4 Verification

`spec/market.spec.js` covers quote anchoring, buy/sell direction, impact capping, market-fill
pricing, limit semantics, equity revaluation, market ticks, reset on fresh history, the off
switch, live feed ordering, shared basket pricing and lazy initialisation. The suite is now
113 specs, 0 failures. An end-to-end API smoke test loaded a synthetic quote, bought shares, forced
market cycles and confirmed the holding was marked to a moved simulated price with equity
snapshots recorded.

### 18.5 Limitation

This is a plausible simulation, not a calibrated market-impact model. The liquidity fraction and
volatility are configurable demo parameters, and the simulated quote is explicitly labelled so it
is never presented as real market data.

---

## 19. Completed follow-up work - November 22, 2026

### 19.1 Execution costs and comparisons

`strategy.js` now applies configurable costs at each executed buy and sell. Cost
in basis points divided by 10,000 gives `c`; buys acquire
`cash / (nextOpen * (1 + c))` shares, and sells receive
`shares * nextOpen * (1 - c)`. Signals remain causal. Holdings still open at a
window's end are marked at the last close, without a forced sale or exit fee.
`BACKTEST_COST_BPS` defaults to zero; `costBps` overrides it per Strategy request.
Valid values range from 0 to 1000 bps per executed side.

Strategy offers Include/Exclude costs and an editable bps field. Ranking and
metrics use the selected costs. A comparison table and chart show the chosen
rule at zero cost and with costs, and identify the best zero-cost rule separately.
The response reports cost assumptions, average costs as a fraction of initial
capital, and matching window results. Cost is included in recommendation cache
keys, Suggestions labels and stock-brief backtest facts. Taxes and dividends
remain excluded; fees and slippage are represented by the combined cost rate.

### 19.2 User-defined sector scenarios

`POST /api/portfolios/:id/stress` accepts a `sectorShocks` object whose keys are
sector names and whose values are decimal price changes from -1 through +1.
Research exposes percentage inputs for each held sector. Each position contributes
`marketValue * sectorShock`; cash remains fixed and unmentioned sectors are unchanged.
Results report position contributions, estimated P&L, change as a share of equity,
and projected equity, alongside the existing benchmark-beta stress scenario.
Missing quotes suppress aggregate scenario totals; stale estimates are explicit.
The scenario does not mutate holdings, balances or order state.

### 19.3 Storage and verification

SQLite remains the selected storage engine, per the user's instruction to keep it
unless MySQL is required. MySQL was a conditional migration, not a completed port.
The available Report #3 assignment does not require that migration.

Twelve new Jasmine cases cover exact entry and round-trip costs, zero-cost
regression, validation, cost comparisons and cache separation; sector aggregation,
cash-only portfolios, total sector loss, invalid shocks, missing/stale data and
unchanged portfolio state. Current combined suite, including later replay tests: **156 specs, 0 failures**.

## 20. Historical algorithm replay

Added EMA20/50 trend, prior-window Donchian20/10 breakout, and RSI trend-pullback
strategies. Strategy advisor now ranks eight algorithms and 22 cadence combinations.
Recommendation caches include the history content hash, preventing revised data
from reusing stale results. Flat-price RSI is neutral 50.

Historical simulation provides isolated cash, whole-share sizing, allocation/risk
limits, prior-bar ATR stops, optional targets, trailing stops, realistic opening-gap
handling and conservative intraday event ordering. Results include equity versus
full-capital buy-and-hold, drawdown, fees, win rate, open position and a fill ledger.
No replay places orders in an existing portfolio. Details and verification appear
in `docs/historical-simulation.md`.
