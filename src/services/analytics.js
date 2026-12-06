// Trader analytics (Report #2, Part A): per-ticker indicators, multi-timeframe view,
// benchmark-relative measures, an explainable composite score, support/resistance and
// risk-based position sizing. Everything is computed on demand from cached bars.
import { AppError, normalizeTicker } from '../util.js';
import { getBars, getQuote, getStock, loadHistory } from './stock.js';
import { refreshLiveQuote } from './live.js';
import {
  sma, ema, rsi, macd, bollinger, atr, adx, stochastic, obv, roc, vwap, donchian, realizedVol,
  INDICATORS,
} from './indicators.js';
import * as stats from './stats.js';
import { BENCHMARKS, UNIVERSE, findBenchmark } from '../universe.js';
import { getSummary } from './portfolio.js';

export const analyticsConfig = {
  benchmark: (process.env.BENCHMARK || 'SPY').toUpperCase(),
  riskFreeRate: Number(process.env.RISK_FREE_RATE || 0),
  riskPerTradePct: Number(process.env.RISK_PER_TRADE_PCT || 0.01),
  minimumBars: 60,
  sufficientBars: 200,
  overviewTtlMs: 5 * 60_000,
};

const last = (arr) => (arr?.length ? arr[arr.length - 1] : null);
const sign = (x) => (x > 0 ? 1 : x < 0 ? -1 : 0);
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

function pctValue(x) {
  return Number.isFinite(x) ? x : null;
}

function multiTimeframeView(bars) {
  const close = bars.map((b) => b.close);
  const s50 = last(sma(close, 50));
  const s200 = last(sma(close, 200));
  const r = last(rsi(close, 14));
  const hist = last(macd(close).hist);
  let trend = 'MIXED';
  if (s50 != null && s200 != null) {
    if (close.at(-1) > s50 && s50 > s200) trend = 'BULLISH';
    else if (close.at(-1) < s50 && s50 < s200) trend = 'BEARISH';
  }
  return { trend, rsi: pctValue(r), macdHist: pctValue(hist), bars: bars.length };
}

function swingLevels(bars, lookback = 120) {
  const slice = bars.slice(-lookback);
  const support = [];
  const resistance = [];
  for (let i = 2; i < slice.length - 2; i++) {
    const b = slice[i];
    if (b.low <= slice[i - 1].low && b.low <= slice[i - 2].low && b.low <= slice[i + 1].low && b.low <= slice[i + 2].low) {
      support.push(b.low);
    }
    if (b.high >= slice[i - 1].high && b.high >= slice[i - 2].high && b.high >= slice[i + 1].high && b.high >= slice[i + 2].high) {
      resistance.push(b.high);
    }
  }
  return { support, resistance };
}

function dedupeNear(levels, tolerance = 0.01) {
  const out = [];
  for (const level of levels) {
    if (!Number.isFinite(level)) continue;
    if (!out.some((x) => Math.abs(x - level) / level < tolerance)) out.push(level);
  }
  return out;
}

function composite(indicators, close, relative = {}) {
  const c = close.at(-1);
  const trend = [
    indicators.sma50 != null ? (c > indicators.sma50 ? 1 : -1) : 0,
    indicators.sma200 != null && indicators.sma50 != null ? (indicators.sma50 > indicators.sma200 ? 1 : -1) : 0,
    indicators.adx14 != null && indicators.adx14 > 20 ? 1 : 0,
    // Short-term trend: SMA 21 above / below SMA 51.
    indicators.sma21 != null && indicators.sma51 != null ? (indicators.sma21 > indicators.sma51 ? 1 : -1) : 0,
  ];
  const momentum = [
    indicators.macdHist != null ? sign(indicators.macdHist) : 0,
    indicators.roc20 != null ? sign(indicators.roc20) : 0,
    indicators.rsi14 != null && indicators.rsi14 >= 50 && indicators.rsi14 <= 70 ? 1 : 0,
    // RSI 51 as a momentum regime (above 55 / below 45), and one-month relative strength.
    indicators.rsi51 != null ? (indicators.rsi51 > 55 ? 1 : indicators.rsi51 < 45 ? -1 : 0) : 0,
    relative.rs21 != null ? sign(relative.rs21) : 0,
  ];
  const meanReversion = [
    indicators.rsi14 != null && indicators.rsi14 < 30 ? 1 : 0,
    indicators.bbLower != null && c < indicators.bbLower ? 1 : 0,
    indicators.rsi21 != null && indicators.rsi21 < 35 ? 1 : 0,
  ];
  const volume = [
    indicators.obvSlope != null ? sign(indicators.obvSlope) : 0,
    indicators.vwap20 != null ? (c > indicators.vwap20 ? 1 : -1) : 0,
  ];

  const component = (name, weight, values) => {
    const value = values.reduce((a, b) => a + b, 0) / values.length;
    return { name, value: clamp(value, -1, 1), weight, contribution: clamp(value, -1, 1) * weight * 100 };
  };
  const components = [
    component('Trend', 0.35, trend),
    component('Momentum', 0.3, momentum),
    component('Mean reversion', 0.15, meanReversion),
    component('Volume', 0.2, volume),
  ];
  const raw = components.reduce((a, c) => a + c.value * c.weight, 0);
  const score = clamp(raw * 100, -100, 100);
  return { score, components };
}

function confidenceFor(components, score, qualityFactor) {
  const active = components.filter((c) => Math.abs(c.value) >= 0.34);
  if (!active.length) return 0;
  const agreeing = active.filter((c) => sign(c.value) === sign(score)).length;
  return clamp((agreeing / active.length) * qualityFactor, 0, 1);
}

function setupLabel({ score, indicators, bbWidthPercentile }) {
  const c = indicators.close;
  if (score > 40 && indicators.adx14 != null && indicators.adx14 > 20 && indicators.sma50 != null && c > indicators.sma50) {
    return 'Trend continuation';
  }
  if (indicators.rsi14 != null && indicators.rsi14 < 30 && indicators.sma200 != null && c > indicators.sma200) {
    return 'Oversold in uptrend';
  }
  if (bbWidthPercentile != null && bbWidthPercentile <= 20) return 'Volatility squeeze';
  if (Math.abs(score) < 20) return 'No clear edge';
  return score > 0 ? 'Bullish bias' : 'Bearish bias';
}

function stockRiskMetrics(close) {
  const rets = [];
  for (let i = Math.max(1, close.length - 253); i < close.length; i++) rets.push(Math.log(close[i] / close[i - 1]));
  const recent20 = rets.slice(-20);
  const recent252 = rets.slice(-252);
  const dd = stats.maxDrawdownFromEquity(close.slice(-253));
  const { var95, cvar95 } = stats.varCvar(recent252);
  return {
    vol20: stats.annualizedVolatility(recent20),
    vol252: stats.annualizedVolatility(recent252),
    maxDrawdown1y: dd,
    var95,
    cvar95,
  };
}

async function relativeMetrics(ticker, benchTicker) {
  const empty = {
    bench: benchTicker,
    available: false,
    rs21: null,
    rs51: null,
    rs63: null,
    rs126: null,
    rs252: null,
    beta: null,
    alpha: null,
    correlation: null,
  };
  try {
    if (benchTicker !== ticker) await loadHistory(benchTicker);
    const a = getBars(ticker);
    const b = getBars(benchTicker);
    if (a.length < 70 || b.length < 70) return empty;
    const mapA = new Map(a.map((x) => [x.date, x.close]));
    const mapB = new Map(b.map((x) => [x.date, x.close]));
    const dates = [...mapA.keys()].filter((d) => mapB.has(d)).sort();
    if (dates.length < 70) return empty;
    const rs = (n) => {
      if (dates.length <= n) return null;
      const first = dates[dates.length - 1 - n];
      const lastDate = dates[dates.length - 1];
      return mapA.get(lastDate) / mapA.get(first) - 1 - (mapB.get(lastDate) / mapB.get(first) - 1);
    };
    const aligned = stats.alignedReturns([ticker, benchTicker], 252);
    const [stockRet, benchRet] = aligned.returns;
    const bta = stats.beta(stockRet, benchRet);
    const rfDaily = analyticsConfig.riskFreeRate / stats.TRADING_DAYS;
    const alpha = bta == null
      ? null
      : (stats.mean(stockRet) - rfDaily - bta * (stats.mean(benchRet) - rfDaily)) * stats.TRADING_DAYS;
    return {
      bench: benchTicker,
      available: true,
      rs21: rs(21), // about one month of trading days
      rs51: rs(51), // about ten weeks
      rs63: rs(63),
      rs126: rs(126),
      rs252: rs(252),
      beta: bta,
      alpha,
      correlation: stats.correlation(stockRet, benchRet),
    };
  } catch {
    return empty;
  }
}

export async function buildAnalytics(rawTicker, opts = {}) {
  const ticker = normalizeTicker(rawTicker);
  const horizon = [1, 2, 5].includes(Number(opts.horizon)) ? Number(opts.horizon) : 1;
  const riskTolerance = ['LOW', 'MEDIUM', 'HIGH'].includes(String(opts.risk || '').toUpperCase())
    ? String(opts.risk).toUpperCase()
    : 'MEDIUM';
  const benchTicker = normalizeTicker(opts.bench || analyticsConfig.benchmark);

  await loadHistory(ticker);
  await refreshLiveQuote(ticker);
  const stock = getStock(ticker);
  const bars = getBars(ticker);
  if (bars.length < analyticsConfig.minimumBars) {
    throw new AppError(`NO_DATA: ${ticker} has only ${bars.length} bars; at least ${analyticsConfig.minimumBars} are needed`, 422, 'NO_DATA');
  }
  const quote = getQuote(ticker);
  const close = bars.map((b) => b.close);
  const c = close.at(-1);

  const s50 = sma(close, 50);
  const s200 = sma(close, 200);
  const s21 = sma(close, 21);
  const s51 = sma(close, 51);
  const e20 = ema(close, 20);
  const r14 = rsi(close, 14);
  const r21 = rsi(close, 21);
  const r51 = rsi(close, 51);
  const mac = macd(close);
  const bb = bollinger(close, 20, 2);
  const atr14 = atr(bars, 14);
  const adx14 = adx(bars, 14);
  const stoch = stochastic(bars, 14, 3);
  const obvLine = obv(bars);
  const roc20 = roc(close, 20);
  const vwap20 = vwap(bars, 20);
  const don = donchian(bars, 20);
  const rv20 = realizedVol(close, 20);
  const rv252 = realizedVol(close, 252);

  const bbWidth = bb.mid.map((m, i) => (m ? (bb.upper[i] - bb.lower[i]) / m : null));
  const widthHistory = bbWidth.slice(-252).filter((x) => x != null);
  const currentWidth = bbWidth.at(-1);
  const bbWidthPercentile = currentWidth != null && widthHistory.length
    ? (widthHistory.filter((x) => x <= currentWidth).length / widthHistory.length) * 100
    : null;

  const obvSlope = obvLine.length > 21 ? (obvLine.at(-1) - obvLine.at(-21)) / 20 : null;
  const highs = bars.slice(-252).map((b) => b.high);
  const lows = bars.slice(-252).map((b) => b.low);

  const indicators = {
    close: c,
    sma50: last(s50),
    sma200: last(s200),
    sma21: last(s21),
    sma51: last(s51),
    ema20: last(e20),
    rsi14: last(r14),
    rsi21: last(r21),
    rsi51: last(r51),
    macd: last(mac.macd),
    macdSignal: last(mac.signal),
    macdHist: last(mac.hist),
    bbUpper: last(bb.upper),
    bbLower: last(bb.lower),
    bbWidth: currentWidth,
    atr14: last(atr14),
    atrPct: last(atr14) != null && c ? last(atr14) / c : null,
    adx14: last(adx14.adx),
    plusDI: last(adx14.plusDI),
    minusDI: last(adx14.minusDI),
    stochK: last(stoch.k),
    stochD: last(stoch.d),
    obv: last(obvLine),
    obvSlope,
    vwap20: last(vwap20),
    roc20: last(roc20),
    donchianHigh20: last(don.high),
    donchianLow20: last(don.low),
    high52w: highs.length ? Math.max(...highs) : null,
    low52w: lows.length ? Math.min(...lows) : null,
  };

  const signalsSimple = Object.fromEntries(
    Object.entries(INDICATORS).map(([k, ind]) => [k, ind.signal(ind.compute(close), close.length - 1)]),
  );

  const quality = {
    synthetic: stock?.source === 'synthetic' || quote.underlyingSource === 'synthetic',
    stale: quote.status === 'STALE',
    simulated: quote.source === 'simulated',
    sufficientHistory: bars.length >= analyticsConfig.sufficientBars,
    caveats: [],
  };
  const qualityFactor = (quality.synthetic ? 0.8 : 1) * (quality.stale ? 0.9 : 1) * (quality.sufficientHistory ? 1 : 0.7);

  // Relative strength first: the composite's momentum uses the 21-day value.
  const relative = await relativeMetrics(ticker, benchTicker);
  const comp = composite(indicators, close, relative);
  const confidence = confidenceFor(comp.components, comp.score, qualityFactor);
  const label = comp.score > 20 ? 'BULLISH' : comp.score < -20 ? 'BEARISH' : 'NEUTRAL';

  const stockRisk = stockRiskMetrics(close);

  const swings = swingLevels(bars);
  const near = dedupeNear([...swings.support, indicators.donchianLow20].filter((x) => x != null && x < c)).sort((a, b) => b - a);
  const far = dedupeNear([...swings.resistance, indicators.donchianHigh20].filter((x) => x != null && x > c)).sort((a, b) => a - b);
  const support = near.slice(0, 3);
  const resistance = far.slice(0, 3);
  const riskPerShare = indicators.atr14 != null ? 2 * indicators.atr14 : null;
  const atrStop = riskPerShare != null ? c - riskPerShare : null;
  let suggestedShares = null;
  let equity = null;
  if (opts.portfolioId) {
    try {
      const summary = getSummary(Number(opts.portfolioId));
      equity = summary.totalEquity;
      if (riskPerShare && riskPerShare > 0) {
        suggestedShares = Math.floor((equity * analyticsConfig.riskPerTradePct) / riskPerShare);
      }
    } catch {
      // A missing portfolio simply means position sizing is unavailable.
    }
  }
  const rewardRisk = riskPerShare && resistance.length ? (resistance[0] - c) / riskPerShare : null;

  if (quality.synthetic) quality.caveats.push('Prices are synthetic because the market-data provider was unreachable.');
  if (quality.stale) quality.caveats.push('The latest quote is older than the freshness limit.');
  if (quality.simulated) quality.caveats.push('The intraday quote is simulated from the last cached close.');
  if (!quality.sufficientHistory) quality.caveats.push('Fewer than 200 daily bars: the long moving averages are still warming up.');
  if (!relative.available) quality.caveats.push('The benchmark is unavailable, so beta and relative strength are blank.');

  const multiTimeframe = {
    DAILY: multiTimeframeView(bars),
    WEEKLY: multiTimeframeView(getBars(ticker, { interval: 'WEEKLY' })),
    MONTHLY: multiTimeframeView(getBars(ticker, { interval: 'MONTHLY' })),
  };
  const mtfTrends = Object.values(multiTimeframe).map((v) => v.trend);
  const alignment = mtfTrends.every((t) => t === 'BULLISH')
    ? 'BULLISH'
    : mtfTrends.every((t) => t === 'BEARISH')
      ? 'BEARISH'
      : 'MIXED';

  return {
    ticker,
    companyName: stock?.company_name,
    sector: stock?.sector,
    source: quote.source ?? stock?.source,
    underlyingSource: quote.underlyingSource ?? stock?.source,
    asOf: quote.asOf ?? bars.at(-1).date,
    bars: bars.length,
    historyFrom: bars[0].date,
    historyTo: bars.at(-1).date,
    horizon,
    riskTolerance,
    quote,
    indicators,
    signals: {
      simple: signalsSimple,
      composite: {
        score: comp.score,
        label,
        confidence,
        setup: setupLabel({ score: comp.score, indicators, bbWidthPercentile }),
        components: comp.components,
      },
    },
    multiTimeframe,
    alignment,
    relative,
    risk: stockRisk,
    levels: {
      support,
      resistance,
      atrStop,
      riskPerShare,
      suggestedShares,
      equity,
      riskPerTradePct: analyticsConfig.riskPerTradePct,
      rewardRisk,
      bbWidthPercentile,
      pctFromHigh52w: indicators.high52w ? c / indicators.high52w - 1 : null,
      pctFromLow52w: indicators.low52w ? c / indicators.low52w - 1 : null,
    },
    quality,
  };
}

// ---------------------------------------------------------------------------
// Market overview: breadth, regime and sector relative strength from cached bars.
// Results are cached for five minutes; failed tickers are skipped and reported.
// ---------------------------------------------------------------------------

let overviewCache = null;

export function classifyRegime(breadth50, breadth200) {
  if (breadth50 == null || breadth200 == null) return 'neutral';
  if (breadth50 > 0.6 && breadth200 > 0.55) return 'risk-on';
  if (breadth50 < 0.4 && breadth200 < 0.45) return 'risk-off';
  return 'neutral';
}

export function sortSectorStrength(rows) {
  return [...rows].sort((a, b) => (b.relativeStrength ?? -Infinity) - (a.relativeStrength ?? -Infinity));
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      try {
        out[i] = { ok: true, value: await fn(items[i]) };
      } catch (err) {
        out[i] = { ok: false, error: err.message, item: items[i] };
      }
    }
  });
  await Promise.all(workers);
  return out;
}

export async function getMarketOverview({ force = false, now = new Date() } = {}) {
  if (!force && overviewCache && now.getTime() - overviewCache.at < analyticsConfig.overviewTtlMs) {
    return { ...overviewCache.value, cached: true };
  }
  const skipped = [];
  const results = await mapLimit(UNIVERSE, 6, async (u) => {
    await loadHistory(u.ticker);
    const bars = getBars(u.ticker);
    if (bars.length < 60) throw new Error(`only ${bars.length} bars`);
    const close = bars.map((b) => b.close);
    return { u, bars, close };
  });
  const rows = [];
  for (const r of results) {
    if (!r.ok) {
      skipped.push({ ticker: r.item.ticker, reason: r.error });
      continue;
    }
    rows.push(r.value);
  }

  let above50 = 0;
  let above200 = 0;
  let advancers = 0;
  let decliners = 0;
  const rsis = [];
  for (const { bars, close } of rows) {
    const s50 = last(sma(close, 50));
    const s200 = last(sma(close, 200));
    if (s50 != null && close.at(-1) > s50) above50++;
    if (s200 != null && close.at(-1) > s200) above200++;
    if (bars.length > 1) {
      if (close.at(-1) > close.at(-2)) advancers++;
      else if (close.at(-1) < close.at(-2)) decliners++;
    }
    const r = last(rsi(close, 14));
    if (r != null) rsis.push(r);
  }
  const n = rows.length || 1;
  const breadth50 = above50 / n;
  const breadth200 = above200 / n;
  const avgRsi = stats.mean(rsis);

  let benchReturn63 = null;
  let benchSource = null;
  try {
    await loadHistory(analyticsConfig.benchmark);
    const b = getBars(analyticsConfig.benchmark);
    benchSource = getStock(analyticsConfig.benchmark)?.source ?? null;
    if (b.length > 63) benchReturn63 = b.at(-1).close / b.at(-64).close - 1;
  } catch {
    // Sector relative strength is omitted when the benchmark cannot be loaded.
  }

  const bySector = new Map();
  for (const { u, close } of rows) {
    const ret = close.length > 63 ? close.at(-1) / close.at(-64) - 1 : null;
    if (!bySector.has(u.sector)) bySector.set(u.sector, []);
    if (ret != null) bySector.get(u.sector).push(ret);
  }
  const sectors = sortSectorStrength(
    [...bySector.entries()].map(([sector, rets]) => {
      const avg = stats.mean(rets);
      return {
        sector,
        return63: avg,
        relativeStrength: avg != null && benchReturn63 != null ? avg - benchReturn63 : null,
        count: rets.length,
      };
    }),
  );

  const value = {
    asOf: now.toISOString(),
    universeSize: UNIVERSE.length,
    evaluated: rows.length,
    skipped,
    breadth50,
    breadth200,
    advancers,
    decliners,
    avgRsi,
    pctRsiOver70: rsis.length ? rsis.filter((r) => r > 70).length / rsis.length : null,
    pctRsiUnder30: rsis.length ? rsis.filter((r) => r < 30).length / rsis.length : null,
    regime: classifyRegime(breadth50, breadth200),
    benchmark: { ticker: analyticsConfig.benchmark, return63: benchReturn63, source: benchSource },
    sectors,
    cached: false,
  };
  overviewCache = { at: now.getTime(), value };
  return value;
}

export function resetAnalyticsCaches() {
  overviewCache = null;
}

export const BENCHMARK_TICKERS = BENCHMARKS.map((b) => b.ticker);
export const benchmarkMeta = findBenchmark;
