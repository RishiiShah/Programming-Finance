// Grounded AI analyst brief (Report #2, Part C). The application computes every fact;
// the template or the optional LLM only narrates them. The brief is display-only and
// is never read by orders, fills, quotes, holdings, backtests or scores.
import { createHash } from 'node:crypto';
import { AppError, fmtUsd, log, normalizeTicker } from '../util.js';
import { q } from '../db.js';
import { buildAnalytics } from './analytics.js';
import { getSummary } from './portfolio.js';
import { portfolioRisk } from './risk.js';
import { recommend } from './strategy.js';
import { getNews } from './news.js';
import { llmConfig, llmConfigured, generateBriefJson } from './llm.js';
import { verifyBrief } from './verify.js';

export const briefConfig = {
  mode: String(process.env.AI_MODE || 'template').toLowerCase(),
  ttlMin: Number(process.env.AI_BRIEF_TTL_MIN || 15),
  throttleMs: Number(process.env.AI_BRIEF_THROTTLE_MS || 10_000),
  promptVersion: 'brief-v1',
};

export const DISCLAIMER = 'Generated from computed data. Not investment advice.';

const throttle = new Map();

const num = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : v.toFixed(d));
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? null : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`);
const usd = (v) => (v == null || !Number.isFinite(v) ? null : fmtUsd(v));
const integer = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v).toLocaleString('en-US'));

function makeFacts() {
  const facts = [];
  const seen = new Set();
  return {
    facts,
    add(id, section, label, value, unit = 'index', formatted = null, meta = {}) {
      if (seen.has(id) || value == null) return;
      seen.add(id);
      facts.push({
        id,
        section,
        label,
        value,
        formatted: formatted ?? (typeof value === 'number' ? num(value) : String(value)),
        unit,
        asOf: meta.asOf ?? null,
        source: meta.source ?? null,
      });
    },
  };
}

function stockFactsFrom(analytics, rec, news) {
  const { facts, add } = makeFacts();
  const a = analytics;
  const quote = a.quote;
  const asOf = a.asOf;
  const source = a.source;
  const meta = { asOf, source };

  add('price.last', 'price', 'Last price', quote.price, 'USD', usd(quote.price), meta);
  add('price.changePct', 'price', 'Change today', quote.changePct, '%', pct(quote.changePct, 2), meta);
  add('price.range52High', 'price', '52-week high', a.indicators.high52w, 'USD', usd(a.indicators.high52w), meta);
  add('price.range52Low', 'price', '52-week low', a.indicators.low52w, 'USD', usd(a.indicators.low52w), meta);
  add('price.fromHighPct', 'price', 'Distance from 52-week high', a.levels.pctFromHigh52w, '%', pct(a.levels.pctFromHigh52w), meta);
  add('price.fromLowPct', 'price', 'Distance from 52-week low', a.levels.pctFromLow52w, '%', pct(a.levels.pctFromLow52w), meta);

  add('trend.sma50', 'trend', 'SMA 50', a.indicators.sma50, 'USD', usd(a.indicators.sma50), meta);
  add('trend.sma200', 'trend', 'SMA 200', a.indicators.sma200, 'USD', usd(a.indicators.sma200), meta);
  add('trend.sma21', 'trend', 'SMA 21', a.indicators.sma21, 'USD', usd(a.indicators.sma21), meta);
  add('trend.sma51', 'trend', 'SMA 51', a.indicators.sma51, 'USD', usd(a.indicators.sma51), meta);
  add('trend.adx14', 'trend', 'ADX 14', a.indicators.adx14, 'index', num(a.indicators.adx14, 1), meta);
  add('trend.plusDI', 'trend', '+DI', a.indicators.plusDI, 'index', num(a.indicators.plusDI, 1), meta);
  add('trend.minusDI', 'trend', '-DI', a.indicators.minusDI, 'index', num(a.indicators.minusDI, 1), meta);
  add('trend.score', 'trend', 'Composite score', a.signals.composite.score, 'score', num(a.signals.composite.score, 0), meta);
  add('trend.label', 'trend', 'Composite label', a.signals.composite.label, 'text', a.signals.composite.label, meta);
  add('trend.confidence', 'trend', 'Component agreement', a.signals.composite.confidence, 'ratio', pct(a.signals.composite.confidence, 0), meta);
  add('trend.setup', 'trend', 'Setup', a.signals.composite.setup, 'text', a.signals.composite.setup, meta);

  add('momentum.rsi14', 'momentum', 'RSI 14', a.indicators.rsi14, 'index', num(a.indicators.rsi14, 1), meta);
  add('momentum.rsi21', 'momentum', 'RSI 21', a.indicators.rsi21, 'index', num(a.indicators.rsi21, 1), meta);
  add('momentum.rsi51', 'momentum', 'RSI 51', a.indicators.rsi51, 'index', num(a.indicators.rsi51, 1), meta);
  add('momentum.macdHist', 'momentum', 'MACD histogram', a.indicators.macdHist, 'USD', num(a.indicators.macdHist, 3), meta);
  add('momentum.roc20', 'momentum', 'Rate of change 20', a.indicators.roc20, '%', pct(a.indicators.roc20 / 100), meta);
  add('momentum.stochK', 'momentum', 'Stochastic %K', a.indicators.stochK, 'index', num(a.indicators.stochK, 1), meta);
  add('momentum.stochD', 'momentum', 'Stochastic %D', a.indicators.stochD, 'index', num(a.indicators.stochD, 1), meta);
  add('momentum.obvSlope', 'momentum', 'OBV slope', a.indicators.obvSlope, 'shares/day', integer(a.indicators.obvSlope), meta);

  add('volatility.atr14', 'volatility', 'ATR 14', a.indicators.atr14, 'USD', usd(a.indicators.atr14), meta);
  add('volatility.atrPct', 'volatility', 'ATR percent', a.indicators.atrPct, '%', pct(a.indicators.atrPct), meta);
  add('volatility.vol20', 'volatility', '20-day volatility', a.risk.vol20, '%', pct(a.risk.vol20), meta);
  add('volatility.vol252', 'volatility', '1-year volatility', a.risk.vol252, '%', pct(a.risk.vol252), meta);
  add('volatility.bbWidth', 'volatility', 'Bollinger width', a.indicators.bbWidth, 'ratio', num(a.indicators.bbWidth, 3), meta);
  add('volatility.maxDrawdown1y', 'volatility', '1-year max drawdown', a.risk.maxDrawdown1y, '%', pct(a.risk.maxDrawdown1y), meta);
  add('volatility.var95', 'volatility', 'Daily VaR 95%', a.risk.var95, '%', pct(a.risk.var95), meta);
  add('volatility.cvar95', 'volatility', 'Daily CVaR 95%', a.risk.cvar95, '%', pct(a.risk.cvar95), meta);

  if (a.relative.available) {
    add('relative.bench', 'relative', 'Benchmark', a.relative.bench, 'text', a.relative.bench, meta);
    add('relative.rs21', 'relative', '21-day relative strength', a.relative.rs21, '%', pct(a.relative.rs21), meta);
    add('relative.rs51', 'relative', '51-day relative strength', a.relative.rs51, '%', pct(a.relative.rs51), meta);
    add('relative.rs63', 'relative', '3-month relative strength', a.relative.rs63, '%', pct(a.relative.rs63), meta);
    add('relative.rs126', 'relative', '6-month relative strength', a.relative.rs126, '%', pct(a.relative.rs126), meta);
    add('relative.rs252', 'relative', '1-year relative strength', a.relative.rs252, '%', pct(a.relative.rs252), meta);
    add('relative.beta', 'relative', 'Beta', a.relative.beta, 'ratio', num(a.relative.beta), meta);
    add('relative.alpha', 'relative', 'Annualized alpha', a.relative.alpha, '%', pct(a.relative.alpha), meta);
    add('relative.correlation', 'relative', 'Correlation', a.relative.correlation, 'ratio', num(a.relative.correlation), meta);
  }

  a.levels.support.forEach((v, i) => add(`levels.support${i + 1}`, 'levels', `Support ${i + 1}`, v, 'USD', usd(v), meta));
  a.levels.resistance.forEach((v, i) => add(`levels.resistance${i + 1}`, 'levels', `Resistance ${i + 1}`, v, 'USD', usd(v), meta));
  add('levels.atrStop', 'levels', 'ATR stop', a.levels.atrStop, 'USD', usd(a.levels.atrStop), meta);
  add('levels.riskPerShare', 'levels', 'Risk per share', a.levels.riskPerShare, 'USD', usd(a.levels.riskPerShare), meta);
  add('levels.suggestedShares', 'levels', 'Suggested shares', a.levels.suggestedShares, 'shares', integer(a.levels.suggestedShares), meta);
  add('levels.rewardRisk', 'levels', 'Reward-to-risk', a.levels.rewardRisk, 'ratio', num(a.levels.rewardRisk), meta);
  add('portfolio.equity', 'portfolio', 'Portfolio equity used for sizing', a.levels.equity, 'USD', usd(a.levels.equity), meta);
  add('portfolio.riskPerTradePct', 'portfolio', 'Risk per trade', a.levels.riskPerTradePct, '%', pct(a.levels.riskPerTradePct), meta);

  if (rec?.best) {
    const s = rec.best.summary;
    add('backtest.strategy', 'backtest', 'Recommended strategy', rec.best.name, 'text', rec.best.name, meta);
    add('backtest.frequency', 'backtest', 'Check frequency', rec.best.frequency, 'text', rec.best.frequency, meta);
    add('backtest.medianReturn', 'backtest', 'Median window return', s.medianReturn, '%', pct(s.medianReturn), meta);
    add('backtest.worstReturn', 'backtest', 'Worst window return', s.worstReturn, '%', pct(s.worstReturn), meta);
    add('backtest.medianSharpe', 'backtest', 'Median Sharpe', s.medianSharpe, 'ratio', num(s.medianSharpe), meta);
    add('backtest.worstDrawdown', 'backtest', 'Worst drawdown', s.worstDrawdown, '%', pct(s.worstDrawdown), meta);
    add('backtest.windows', 'backtest', 'Windows tested', s.windowCount, 'count', integer(s.windowCount), meta);
    add('backtest.signal', 'backtest', 'Current signal', rec.currentSignal, 'text', rec.currentSignal, meta);
    add('backtest.costBps', 'backtest', 'Execution cost per side', rec.costBps, 'bps', num(rec.costBps), meta);
  }

  if (news?.available && news.items?.length) {
    const item = news.items[0];
    add('news.1.title', 'news', 'Latest headline', item.title, 'text', item.title, { asOf: item.publishedAt, source: 'news' });
    add('news.1.source', 'news', 'Headline host', hostOf(item.url), 'text', hostOf(item.url), { asOf: item.publishedAt, source: 'news' });
    add('news.1.date', 'news', 'Headline date', item.publishedAt || 'unknown', 'text', String(item.publishedAt || 'unknown').slice(0, 10), { asOf: item.publishedAt, source: 'news' });
    if (news.analysis) {
      const aMeta = { asOf: news.fetchedAt ?? item.publishedAt, source: 'news-analysis' };
      add('news.count', 'news', 'Headlines analyzed', news.items.length, 'count', integer(news.items.length), aMeta);
      add('news.sentimentLabel', 'news', 'News sentiment', news.analysis.sentiment.label, 'text', news.analysis.sentiment.label, aMeta);
      add('news.sentimentScore', 'news', 'News sentiment score', news.analysis.sentiment.score, 'score', num(news.analysis.sentiment.score), aMeta);
      add('news.bullishCount', 'news', 'Bullish headlines', news.analysis.sentiment.bullish, 'count', integer(news.analysis.sentiment.bullish), aMeta);
      add('news.bearishCount', 'news', 'Bearish headlines', news.analysis.sentiment.bearish, 'count', integer(news.analysis.sentiment.bearish), aMeta);
      if (news.analysis.themes?.length) {
        const topTheme = news.analysis.themes[0].topic.toLowerCase().replace(/_/g, ' ');
        add('news.topTheme', 'news', 'Dominant news theme', topTheme, 'text', topTheme, aMeta);
      }
    }
  }

  return facts;
}

function portfolioFactsFrom(summary, risk) {
  const { facts, add } = makeFacts();
  const meta = { asOf: risk.to, source: 'computed' };
  add('portfolio.equity', 'portfolio', 'Total equity', summary.totalEquity, 'USD', usd(summary.totalEquity), meta);
  add('portfolio.cash', 'portfolio', 'Cash', summary.cash, 'USD', usd(summary.cash), meta);
  add('portfolio.marketValue', 'portfolio', 'Market value', summary.marketValue, 'USD', usd(summary.marketValue), meta);
  add('portfolio.return', 'portfolio', 'Total return', summary.totalReturn, '%', pct(summary.totalReturn), meta);
  add('portfolio.positions', 'portfolio', 'Positions', summary.holdings.length, 'count', integer(summary.holdings.length), meta);
  add('portfolio.unrealizedPnl', 'portfolio', 'Unrealized P&L', summary.unrealizedPnl, 'USD', usd(summary.unrealizedPnl), meta);
  add('portfolio.realizedPnl', 'portfolio', 'Realized P&L', summary.realizedPnl, 'USD', usd(summary.realizedPnl), meta);

  add('risk.beta', 'risk', 'Portfolio beta', risk.beta, 'ratio', num(risk.beta), meta);
  add('risk.alpha', 'risk', 'Annualized alpha', risk.alpha, '%', pct(risk.alpha), meta);
  add('risk.volatility', 'risk', 'Annualized volatility', risk.volatility, '%', pct(risk.volatility), meta);
  add('risk.sharpe', 'risk', 'Sharpe ratio', risk.sharpe, 'ratio', num(risk.sharpe), meta);
  add('risk.sortino', 'risk', 'Sortino ratio', risk.sortino, 'ratio', num(risk.sortino), meta);
  add('risk.calmar', 'risk', 'Calmar ratio', risk.calmar, 'ratio', num(risk.calmar), meta);
  add('risk.maxDrawdown', 'risk', 'Maximum drawdown', risk.maxDrawdown, '%', pct(risk.maxDrawdown), meta);
  add('risk.var95', 'risk', 'Daily VaR 95%', risk.var95, '%', pct(risk.var95), meta);
  add('risk.cvar95', 'risk', 'Daily CVaR 95%', risk.cvar95, '%', pct(risk.cvar95), meta);
  add('risk.hhi', 'risk', 'Concentration (HHI)', risk.concentration.hhi, 'ratio', num(risk.concentration.hhi, 3), meta);
  add('risk.effectiveN', 'risk', 'Effective positions', risk.concentration.effectiveN, 'count', num(risk.concentration.effectiveN, 1), meta);
  add('risk.heat', 'risk', 'Portfolio heat', risk.heat.value, '%', pct(risk.heat.value), meta);
  add('risk.heatWarning', 'risk', 'Heat warning', risk.heat.warning ? 'above limit' : 'within limit', 'text', risk.heat.warning ? 'above limit' : 'within limit', meta);
  add('risk.benchmarkReturn', 'risk', 'Benchmark return', risk.benchmarkReturn, '%', pct(risk.benchmarkReturn), meta);
  add('risk.portfolioReturn', 'risk', 'Portfolio return over window', risk.portfolioReturn, '%', pct(risk.portfolioReturn), meta);
  add('risk.excessReturn', 'risk', 'Excess versus benchmark', risk.excessReturn, '%', pct(risk.excessReturn), meta);
  add('risk.stressLoss', 'risk', 'Stress-test loss', risk.stressTest.estimatedLoss, 'USD', usd(risk.stressTest.estimatedLoss), meta);
  add('risk.stressLossPct', 'risk', 'Stress loss as equity share', risk.stressTest.estimatedLossPctEquity, '%', pct(risk.stressTest.estimatedLossPctEquity), meta);
  add('risk.stressShock', 'risk', 'Stress-test shock', risk.stressTest.spyShock, '%', pct(risk.stressTest.spyShock), meta);
  if (risk.sectorWeights.length) {
    add('risk.topSector', 'risk', 'Largest sector', risk.sectorWeights[0].sector, 'text', risk.sectorWeights[0].sector, meta);
    add('risk.topSectorWeight', 'risk', 'Largest sector weight', risk.sectorWeights[0].weight, '%', pct(risk.sectorWeights[0].weight), meta);
  }
  add('risk.observations', 'risk', 'Overlapping return observations', risk.observations, 'count', integer(risk.observations), meta);
  add('risk.from', 'risk', 'Window start', risk.from, 'date', risk.from, meta);
  add('risk.to', 'risk', 'Window end', risk.to, 'date', risk.to, meta);
  return facts;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'news';
  }
}

function word(condition, yes, no, middle = null) {
  if (condition == null) return middle ?? no;
  return condition ? yes : no;
}

function confidenceWord(c) {
  if (c == null) return 'limited';
  if (c >= 0.7) return 'broad';
  if (c >= 0.4) return 'partial';
  return 'limited';
}

function trendWord(a) {
  const close = a.indicators.close;
  if (a.indicators.sma50 == null) return 'mixed against';
  return close > a.indicators.sma50 ? 'above' : 'below';
}

function rsiWord(v) {
  if (v == null) return 'unavailable';
  if (v < 30) return 'oversold';
  if (v > 70) return 'overbought';
  if (v >= 50) return 'constructive';
  return 'soft';
}

function adxWord(v) {
  if (v == null) return 'unmeasured';
  if (v >= 25) return 'strong';
  if (v >= 20) return 'developing';
  return 'weak';
}

function volWord(v) {
  if (v == null) return 'unmeasured';
  if (v >= 0.03) return 'high';
  if (v >= 0.015) return 'moderate';
  return 'low';
}

function betaWord(v) {
  if (v == null) return 'unmeasured';
  if (v >= 1.2) return 'above the benchmark';
  if (v <= 0.8) return 'below the benchmark';
  return 'close to the benchmark';
}

function relativeWord(v) {
  if (v == null) return 'unmeasured';
  return v >= 0 ? 'ahead of the benchmark' : 'behind the benchmark';
}

function stockTemplate(a, rec, news, facts) {
  const c = a.signals.composite;
  const label = c.label.toLowerCase();
  const rangeWord = a.levels.pctFromHigh52w != null && a.levels.pctFromHigh52w > -0.05
    ? 'near its yearly high'
    : a.levels.pctFromLow52w != null && a.levels.pctFromLow52w < 0.1
      ? 'near its yearly low'
      : 'inside its yearly range';

  const headline = `${a.ticker} research brief`;
  const summary = `${a.ticker} screens ${label} with ${confidenceWord(c.confidence)} component agreement. ` +
    `Price is ${trendWord(a)} its medium-term average, momentum reads ${rsiWord(a.indicators.rsi14)}, ` +
    `and volatility is ${volWord(a.risk.vol252)}. The shares are ${rangeWord}. ` +
    `Relative to the benchmark, the stock is ${relativeWord(a.relative.rs126)} over the last six months.`;

  const insights = [
    {
      factIds: ['trend.score', 'trend.adx14'],
      text: `The composite score blends trend, momentum, mean reversion and volume; ADX shows a ${adxWord(a.indicators.adx14)} directional trend.`,
    },
    {
      factIds: a.relative.available ? ['relative.beta', 'relative.rs126'] : ['price.changePct'],
      text: a.relative.available
        ? `Sensitivity to the benchmark is ${betaWord(a.relative.beta)}, and six-month relative performance is ${relativeWord(a.relative.rs126)}.`
        : 'The benchmark could not be loaded, so relative sensitivity is left blank rather than estimated.',
    },
    {
      factIds: ['levels.atrStop', 'levels.riskPerShare'],
      text: `The volatility-based stop and per-share risk accompany the suggested position size on the research panel.`,
    },
    {
      factIds: ['volatility.var95', 'volatility.maxDrawdown1y'],
      text: `Recent downside risk and the one-year drawdown frame the risk budget for a new position.`,
    },
    {
      factIds: ['momentum.obvSlope'],
      text: 'On-balance volume and price versus VWAP describe whether volume is supporting the move.',
    },
  ];
  if (rec?.best) {
    insights.push({
      factIds: ['backtest.medianReturn', 'backtest.worstDrawdown'],
      text: `The ranked backtest for this horizon reports its median window return and worst drawdown beside this note.`,
    });
  }
  if (news?.available && news.items?.length && news.analysis) {
    const sentLabel = String(news.analysis.sentiment?.label || 'neutral').toLowerCase();
    const topTheme = news.analysis.themes?.[0]?.topic
      ? news.analysis.themes[0].topic.toLowerCase().replace(/_/g, ' ')
      : 'general coverage';
    insights.push({
      factIds: news.analysis.themes?.length ? ['news.sentimentLabel', 'news.topTheme'] : ['news.sentimentLabel', 'news.count'],
      text: `Recent headline sentiment reads ${sentLabel} around ${topTheme}; news stays context only and never alters quotes or signals.`,
    });
  }

  const risks = [];
  if ((a.risk.var95 ?? 0) > 0.02 || (a.risk.maxDrawdown1y ?? 0) < -0.25) {
    risks.push({ factIds: ['volatility.var95'], text: 'Downside risk is elevated relative to recent history.' });
  }
  if (a.relative.available && (a.relative.beta ?? 0) > 1.2) {
    risks.push({ factIds: ['relative.beta'], text: 'The position has moved more than the benchmark in the past.' });
  }
  if (c.score < -20) {
    risks.push({ factIds: ['trend.score'], text: 'Trend and momentum components are negative.' });
  }
  if (a.levels.rewardRisk != null && a.levels.rewardRisk < 1) {
    risks.push({ factIds: ['levels.rewardRisk'], text: 'Reward to the nearest resistance is small relative to per-share risk.' });
  }
  if (!risks.length) {
    risks.push({ factIds: ['volatility.cvar95'], text: 'Tail risk remains the main uncertainty even in a constructive setup.' });
  }

  return {
    headline,
    summary,
    insights,
    risks,
    dataCaveats: a.quality.caveats,
    facts,
    newsUsed: Boolean(news?.available && news.items?.length),
  };
}

function portfolioTemplate(summary, risk, facts) {
  const heatWord = risk.heat.warning ? 'above the warning line' : 'within the warning line';
  const headline = 'Portfolio risk brief';
  const summaryText = risk.cashOnly
    ? 'The portfolio holds only cash, so market sensitivity, volatility and drawdown are zero by construction.'
    : `The portfolio is invested across ${summary.holdings.length === 1 ? 'one position' : 'several positions'}. ` +
      `Market sensitivity is ${betaWord(risk.beta)}, volatility is ${volWord(risk.volatility)}, and open risk to volatility stops is ${heatWord}. ` +
      `Return is ${relativeWord(risk.excessReturn)} the benchmark over the measured window.`;

  const insights = [];
  if (!risk.cashOnly) {
    insights.push({
      factIds: ['risk.beta', 'risk.benchmarkReturn'],
      text: `Market sensitivity and the benchmark return explain how much of the move came from the market itself.`,
    });
    insights.push({
      factIds: ['risk.var95', 'risk.maxDrawdown'],
      text: `Daily tail risk and the largest peak-to-trough decline describe the recent drawdown experience.`,
    });
    insights.push({
      factIds: ['risk.hhi', 'risk.effectiveN'],
      text: `Concentration and the effective number of positions show how diversified the holdings really are.`,
    });
    insights.push({
      factIds: ['risk.heat', 'risk.heatWarning'],
      text: `Portfolio heat adds the risk to volatility-based stops and compares it with the warning line.`,
    });
    insights.push({
      factIds: ['risk.stressShock', 'risk.stressLoss'],
      text: `The stress test applies a benchmark shock scaled by beta to the invested market value.`,
    });
  } else {
    insights.push({ factIds: ['portfolio.cash'], text: 'Cash has no market exposure, so risk statistics are zero.' });
  }

  const risks = [];
  if (risk.heat.warning) risks.push({ factIds: ['risk.heat'], text: 'Open risk to stops is above the warning line.' });
  if ((risk.var95 ?? 0) > 0.02) risks.push({ factIds: ['risk.var95'], text: 'Daily tail risk is elevated relative to recent history.' });
  if ((risk.concentration.hhi ?? 0) > 0.35) risks.push({ factIds: ['risk.hhi'], text: 'The portfolio is concentrated in a small number of positions.' });
  if (risk.excessReturn != null && risk.excessReturn < 0) {
    risks.push({ factIds: ['risk.excessReturn'], text: 'The portfolio trails the benchmark over the measured window.' });
  }
  if (!risks.length) risks.push({ factIds: ['risk.observations'], text: 'Estimates rest on the overlapping observations shown beside this note.' });

  const caveats = [];
  if (risk.cashOnly) caveats.push('Cash-only portfolio.');
  if (risk.missingTickers?.length) caveats.push(`No valid quote for ${risk.missingTickers.join(', ')}; those positions are excluded.`);
  if (!risk.available && risk.note) caveats.push(risk.note);
  if (risk.benchmarkReturn == null) caveats.push('The benchmark is unavailable, so beta and excess return are blank.');

  return { headline, summary: summaryText, insights, risks, dataCaveats: caveats, facts };
}

function hashFacts(facts, mode, model) {
  return createHash('sha256')
    .update(JSON.stringify({ facts, mode, model: model ?? null, promptVersion: briefConfig.promptVersion }))
    .digest('hex');
}

function readCache(hash, mode, now) {
  const row = q.get(
    'SELECT * FROM ai_brief WHERE facts_hash = ? AND mode = ? AND prompt_version = ? ORDER BY brief_id DESC LIMIT 1',
    hash, mode, briefConfig.promptVersion,
  );
  if (!row) return null;
  if (now.getTime() - Date.parse(row.created_at) >= briefConfig.ttlMin * 60_000) return null;
  try {
    return { ...JSON.parse(row.payload_json), cached: true };
  } catch {
    return null;
  }
}

function writeCache({ scope, subject, horizon, risk, mode, hash, model, verified, payload }) {
  q.run(
    `INSERT INTO ai_brief (scope, subject, horizon, risk, mode, facts_hash, model, prompt_version, verified, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    scope, subject, horizon ?? null, risk ?? null, mode, hash, model ?? null,
    briefConfig.promptVersion, verified ? 1 : 0, JSON.stringify(payload),
  );
}

function normalizeMode(mode) {
  const m = String(mode || briefConfig.mode).toLowerCase();
  return ['template', 'llm', 'off'].includes(m) ? m : 'template';
}

async function buildStockContext(ticker, opts) {
  const analytics = await buildAnalytics(ticker, opts);
  let rec = null;
  try {
    rec = await recommend(ticker, analytics.horizon, analytics.riskTolerance);
  } catch {
    // Backtest facts are optional; analytics still stand on their own.
  }
  let news = null;
  try {
    news = await getNews(ticker);
  } catch {
    news = null;
  }
  return { analytics, rec, news };
}

export async function getStockBrief(rawTicker, opts = {}) {
  const ticker = normalizeTicker(rawTicker);
  const mode = normalizeMode(opts.mode);
  const { analytics, rec, news } = await buildStockContext(ticker, opts);
  const facts = stockFactsFrom(analytics, rec, news);
  return finishBrief({
    scope: 'STOCK',
    subject: ticker,
    horizon: analytics.horizon,
    risk: analytics.riskTolerance,
    mode,
    facts,
    force: Boolean(opts.force),
    context: { ticker, analytics, rec, news },
  });
}

export async function getPortfolioBrief(rawPortfolioId, opts = {}) {
  const portfolioId = Number(rawPortfolioId);
  if (!Number.isFinite(portfolioId)) throw new AppError('Invalid portfolio id');
  const mode = normalizeMode(opts.mode);
  const summary = getSummary(portfolioId);
  const risk = await portfolioRisk(portfolioId, { window: opts.window, bench: opts.bench });
  const facts = portfolioFactsFrom(summary, risk);
  return finishBrief({
    scope: 'PORTFOLIO',
    subject: String(portfolioId),
    horizon: summary.horizonYears,
    risk: null,
    mode,
    facts,
    force: Boolean(opts.force),
    context: { summary, risk },
  });
}

async function finishBrief({ scope, subject, horizon, risk, mode, facts, force, context }) {
  if (mode === 'off') {
    return {
      available: false,
      reason: 'AI_MODE_OFF',
      scope,
      subject,
      facts,
      disclaimer: DISCLAIMER,
    };
  }

  const model = mode === 'llm' && llmConfigured() ? llmConfig.model : null;
  const hash = hashFacts(facts, mode, model);
  const now = new Date();
  if (!force) {
    const hit = readCache(hash, mode, now);
    if (hit) return hit;
  }

  let usedMode = 'template';
  let verified = true;
  let fallbackReason = null;
  let brief = scope === 'STOCK'
    ? stockTemplate(context.analytics, context.rec, context.news, facts)
    : portfolioTemplate(context.summary, context.risk, facts);

  if (mode === 'llm') {
    if (!llmConfigured()) {
      fallbackReason = 'LLM_NOT_CONFIGURED';
    } else {
      const key = `${scope}:${subject}`;
      const lastCall = throttle.get(key) ?? 0;
      if (!force && now.getTime() - lastCall < briefConfig.throttleMs) {
        fallbackReason = 'THROTTLED';
      } else {
        throttle.set(key, now.getTime());
        try {
          const { candidate, model: usedModel } = await generateBriefJson(facts, { scope, subject });
          const result = verifyBrief(candidate, facts);
          if (result.ok) {
            usedMode = 'llm';
            verified = result.verified;
            brief = { ...brief, ...result.brief, facts, newsUsed: brief.newsUsed ?? false };
            fallbackReason = result.verified ? null : `PARTIAL_VERIFICATION: ${result.reasons.join('; ')}`;
          } else {
            fallbackReason = `VERIFICATION_FAILED: ${result.reasons.join('; ')}`;
          }
          if (usedMode === 'llm') brief.model = usedModel;
        } catch (err) {
          fallbackReason = `LLM_ERROR: ${err.message}`;
        }
      }
    }
  }

  const payload = {
    available: true,
    scope,
    subject,
    horizon,
    risk,
    mode: usedMode,
    requestedMode: mode,
    model: usedMode === 'llm' ? brief.model ?? llmConfig.model : null,
    verified,
    fallbackReason,
    generatedAt: now.toISOString(),
    promptVersion: briefConfig.promptVersion,
    factsHash: hash,
    facts,
    brief: {
      headline: brief.headline,
      summary: brief.summary,
      insights: brief.insights,
      risks: brief.risks,
      dataCaveats: brief.dataCaveats,
    },
    newsUsed: Boolean(brief.newsUsed),
    disclaimer: DISCLAIMER,
    cached: false,
  };

  writeCache({ scope, subject, horizon, risk, mode: usedMode, hash, model: payload.model, verified, payload });
  log(
    `R2 Brief ${scope} ${subject}: ${usedMode}${payload.model ? ` (${payload.model})` : ''} · ` +
      `${verified ? 'verified' : 'fallback'} · ${facts.length} fact(s)${fallbackReason ? ` · ${fallbackReason}` : ''}`,
  );
  return payload;
}

export function briefStatus() {
  return {
    mode: normalizeMode(briefConfig.mode),
    llmConfigured: llmConfigured(),
    model: llmConfig.model,
    cacheTtlMin: briefConfig.ttlMin,
    promptVersion: briefConfig.promptVersion,
  };
}

export function resetBriefState() {
  throttle.clear();
}
