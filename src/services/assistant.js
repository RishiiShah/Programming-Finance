// Read-only Trader Desk Assistant: resolves tickers and intents from user questions,
// gathers live computed portfolio, technical, strategy, news, market, and bot facts,
// and produces a grounded deterministic response (or optional LLM-narrated response).
// Never modifies orders, holdings, quotes, or balances.
import { q } from '../db.js';
import { AppError, fmtUsd, normalizeTicker } from '../util.js';
import { UNIVERSE, BENCHMARKS } from '../universe.js';
import { getQuote, getStock } from './stock.js';
import { buildAnalytics, getMarketOverview } from './analytics.js';
import { recommend } from './strategy.js';
import { getSummary } from './portfolio.js';
import { portfolioRisk } from './risk.js';
import { listOrders } from './orders.js';
import { getNews, getMarketNews, getPortfolioNews } from './news.js';
import { getMarketLive } from './market.js';
import { listBots } from './bots.js';
import { llmConfigured, llmConfig, llmProvider, configureLlm, generateChatReply } from './llm.js';

const IGNORE_UPPER = new Set([
  'I', 'A', 'AN', 'THE', 'AND', 'OR', 'FOR', 'TO', 'IN', 'ON', 'AT', 'BY', 'OF', 'IS', 'IT',
  'AS', 'BE', 'DO', 'MY', 'ME', 'WE', 'US', 'NO', 'OK', 'UP', 'SO', 'IF', 'VS', 'ALL', 'ANY',
  'BUY', 'SELL', 'HOLD', 'LONG', 'SHORT', 'STOP', 'LIMIT', 'MARKET', 'RSI', 'SMA', 'EMA',
  'MACD', 'ADX', 'ATR', 'OBV', 'VWAP', 'ROC', 'VAR', 'CVAR', 'HHI', 'PNL', 'NLV', 'USD',
  'LOW', 'HIGH', 'MEDIUM', 'NEWS', 'RISK', 'BETA', 'SHARPE', 'WHAT', 'HOW', 'WHY', 'SHOW',
  'GIVE', 'TELL', 'CHECK', 'BOT', 'BOTS', 'ALGO', 'HELP', 'THIS', 'THAT', 'WITH', 'FROM',
]);

const KNOWN_MAP = new Map([
  ...UNIVERSE.map((u) => [u.ticker, u]),
  ...BENCHMARKS.map((b) => [b.ticker, b]),
]);

const pctStr = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`);

const EXEC_ALIASES = new Map([
  ['jensen', 'NVDA'], ['huang', 'NVDA'], ['geforce', 'NVDA'], ['cuda', 'NVDA'],
  ['nadella', 'MSFT'], ['satya', 'MSFT'],
  ['elon', 'TSLA'], ['musk', 'TSLA'], ['spacex', 'TSLA'],
  ['zuckerberg', 'META'], ['instagram', 'META'], ['whatsapp', 'META'],
  ['bezos', 'AMZN'], ['jassy', 'AMZN'], ['aws', 'AMZN'],
  ['pichai', 'GOOGL'], ['sundar', 'GOOGL'], ['youtube', 'GOOGL'],
  ['buffett', 'BRK-B'], ['berkshire', 'BRK-B'],
]);

const TYPO_STOPWORDS = new Set([
  'with', 'from', 'that', 'this', 'what', 'when', 'where', 'which', 'about', 'into',
  'more', 'most', 'some', 'such', 'than', 'then', 'them', 'they', 'have', 'will',
  'your', 'make', 'like', 'look', 'give', 'tell', 'show', 'best', 'good', 'risk',
  'news', 'data', 'rate', 'high', 'last', 'year', 'time', 'long', 'back', 'next',
]);

function damerauOneOrTwo(a, b) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 2) return 99;
  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[m][n];
}

const skeleton = (w) => w[0] + w.slice(1).replace(/[aeiouy]/g, '');

function matchFuzzyTicker(words, add) {
  for (const w of words) {
    if (w.length < 4 || TYPO_STOPWORDS.has(w)) continue;
    const wSkel = skeleton(w);
    for (const u of UNIVERSE) {
      const tl = u.ticker.toLowerCase();
      const firstWord = u.name.toLowerCase().split(/[\s.,]+/)[0];
      if (w[0] === tl[0] && tl.length >= 3 && damerauOneOrTwo(w, tl) <= 1) {
        add(u.ticker);
        return;
      }
      if (firstWord.length >= 5 && w[0] === firstWord[0]) {
        const fwSkel = skeleton(firstWord);
        if (damerauOneOrTwo(w, firstWord) <= 1 || (wSkel.length >= 3 && fwSkel.length >= 3 && damerauOneOrTwo(wSkel, fwSkel) <= 1)) {
          add(u.ticker);
          return;
        }
      }
    }
  }
}

function extractTickers(message, activeTicker = null) {
  const found = [];
  const add = (t) => {
    if (!t || found.includes(t)) return;
    found.push(t);
  };

  // 1. Explicit $TICKER tags
  for (const m of message.matchAll(/\$([A-Za-z]{1,6}(?:-[A-Za-z])?)\b/g)) {
    const t = m[1].toUpperCase();
    if (!IGNORE_UPPER.has(t)) add(t);
  }

  // 2. Known universe / benchmark / cached stock symbols
  const dbStocks = new Set(q.all('SELECT ticker FROM stock').map((r) => r.ticker));
  for (const m of message.matchAll(/\b([A-Za-z][A-Za-z0-9\-]{0,5})\b/g)) {
    const raw = m[1];
    const up = raw.toUpperCase();
    if (IGNORE_UPPER.has(up)) continue;
    const isKnown = KNOWN_MAP.has(up) || dbStocks.has(up);
    if (isKnown && (raw === up || raw.length >= 2)) {
      add(up);
    }
  }

  // 3. Company name, executive alias, and light typo matches (e.g. "apple", "ndvia", "jensen huang")
  const lower = message.toLowerCase();
  const words = lower.match(/\b[a-z]{3,}\b/g) || [];
  for (const w of words) {
    if (EXEC_ALIASES.has(w)) add(EXEC_ALIASES.get(w));
  }
  for (const u of UNIVERSE) {
    const firstWord = u.name.toLowerCase().split(/[\s.,]+/)[0];
    if (firstWord.length >= 4 && new RegExp(`\\b${firstWord}\\b`, 'i').test(lower)) {
      add(u.ticker);
    }
  }
  if (!found.length) matchFuzzyTicker(words, add);

  // 4. Contextual fallback when user asks about "this stock" / "it"
  if (!found.length && activeTicker && /\b(this stock|this ticker|it|current stock|chart)\b/i.test(lower)) {
    try {
      add(normalizeTicker(activeTicker));
    } catch {
      // ignore invalid activeTicker
    }
  }

  return found.slice(0, 3);
}

function detectIntents(message, tickers) {
  const m = message.toLowerCase();
  const wantPlatformHelp = /\b(shortcut|shortcuts|hotkey|hotkeys|what can you|how do i use|capabilities|order type|stop[- ]loss|basket|hedge)\b/.test(m);
  const wantPortfolio = /\b(portfolio|holdings|positions|my book|my cash|buying power|equity|pnl|p&l|profit|loss|orders|allocation|diversif)\b/.test(m);
  const wantForecast = /\b(forecast|outlook|predict\w*|projection|target|scenario)\b/.test(m);
  const wantNews = /\b(news|nes|newz|headline\w*|sentiment|catalyst\w*|tone|moving|why|updates?|recent\w*|latest|ceo|announce\w*|jensen|huang|cook|musk|earnings)\b/.test(m);
  const wantMarket = /\b(market|regime|breadth|macro|mood|movers|sector|spy|s&p|overall)\b/.test(m);
  const wantBots = /\b(bot|bots|auto[- ]?trader|autotrader|algo|algos|leaderboard)\b/.test(m);
  const wantStrategy = /\b(strategy|strategies|backtest|advisor|recommend|rule|signal|best)\b/.test(m) || wantForecast;
  const wantStock = tickers.length > 0 && (/\b(price|quote|analy\w*|rsi|sma|ema|macd|adx|atr|support|resistance|stop|risk|beta|chart|look|check|how|tell|about|help|forecast|outlook|updates?|recent)\b/.test(m) || (!wantNews && !wantStrategy));
  const isHelp = wantPlatformHelp || (/\b(help|guide|explain)\b/.test(m) && !tickers.length && !wantPortfolio && !wantNews && !wantMarket && !wantBots && !wantStrategy);

  // If query is very short or generic without specific keyword, inspect portfolio + market
  const fallbackOverview = !isHelp && !wantPortfolio && !wantNews && !wantMarket && !wantBots && !wantStrategy && !tickers.length;
  return {
    isHelp,
    wantPortfolio: wantPortfolio || fallbackOverview,
    wantNews: wantNews || wantForecast,
    wantMarket: wantMarket || fallbackOverview,
    wantBots,
    wantStrategy,
    wantStock: wantStock || tickers.length > 0,
  };
}

export function assistantStatus() {
  return {
    available: true,
    llmConfigured: llmConfigured(),
    provider: llmProvider(),
    baseUrl: llmConfig.baseUrl,
    model: llmConfigured() ? llmConfig.model : null,
  };
}

export function configureAssistant(opts = {}) {
  try {
    configureLlm(opts);
  } catch (err) {
    throw new AppError(err.message);
  }
  return assistantStatus();
}

export async function chatWithAssistant({
  message,
  portfolioId = null,
  activeTicker = null,
  activeView = null,
  history = [],
  useLlm = true,
} = {}) {
  const prompt = String(message || '').trim();
  if (!prompt) throw new AppError('Message cannot be empty');

  const tickers = extractTickers(prompt, activeTicker);
  const intents = detectIntents(prompt, tickers);
  const chips = [];
  const actions = [];
  const sections = [];
  const contextPacket = { activeView, portfolio: null, stocks: [], news: null, market: null, bots: null };

  // 1. Portfolio context
  if (intents.wantPortfolio && portfolioId != null) {
    try {
      const pfId = Number(portfolioId);
      const s = getSummary(pfId);
      const ords = listOrders(pfId);
      const working = ords.filter((o) => ['PENDING', 'BASKETED'].includes(o.status));
      let risk = null;
      try { risk = await portfolioRisk(pfId); } catch { /* optional */ }
      contextPacket.portfolio = {
        name: s.name,
        equity: s.totalEquity,
        cash: s.availableCash,
        totalReturn: s.totalReturn,
        unrealizedPnl: s.unrealizedPnl,
        realizedPnl: s.realizedPnl,
        holdingsCount: s.holdings.length,
        workingOrders: working.length,
        winners: s.performance.winners,
        losers: s.performance.losers,
        beta: risk?.beta ?? null,
        sharpe: risk?.sharpe ?? null,
        maxDrawdown: risk?.maxDrawdown ?? null,
      };
      chips.push(
        { label: s.name, value: fmtUsd(s.totalEquity), tone: s.totalReturn >= 0 ? 'pos' : 'neg' },
        { label: 'Return', value: pctStr(s.totalReturn, 2), tone: s.totalReturn >= 0 ? 'pos' : 'neg' },
        { label: 'Cash', value: fmtUsd(s.availableCash) },
      );
      if (risk?.available && risk.beta != null) {
        chips.push({ label: 'Beta / Sharpe', value: `${risk.beta.toFixed(2)} / ${risk.sharpe?.toFixed(2) ?? '—'}` });
      }
      const topHold = s.holdings.slice(0, 4).map((h) => `${h.ticker} (${h.shares} sh, ${fmtUsd(h.unrealizedPnl)})`).join(', ');
      sections.push(
        `**Portfolio (${s.name})**: Equity ${fmtUsd(s.totalEquity)} (${pctStr(s.totalReturn, 2)}), buying power ${fmtUsd(s.availableCash)}, ` +
        `${s.holdings.length} open position(s), ${working.length} working order(s).` +
        (topHold ? ` Top holdings: ${topHold}.` : '') +
        (risk?.available ? ` Beta ${risk.beta?.toFixed(2) ?? '—'}, annualized vol ${pctStr(risk.volatility)}, max drawdown ${pctStr(risk.maxDrawdown)}.` : ''),
      );
      actions.push({ label: 'Overview', view: 'dashboard' });
      if (s.holdings.length) actions.push({ label: 'Portfolio News', view: 'news' });
    } catch {
      sections.push('No active portfolio could be loaded. Create or select a portfolio in Books.');
      actions.push({ label: 'Setup Books', view: 'setup' });
    }
  } else if (intents.wantPortfolio && portfolioId == null) {
    sections.push('No portfolio is currently selected. Register an investor and create a portfolio in Books first.');
    actions.push({ label: 'Accounts & Books', view: 'setup' });
  }

  // 2. Stock analytics / strategy / news context
  for (const ticker of tickers) {
    let stockObj = { ticker };
    try {
      const a = await buildAnalytics(ticker, { portfolioId: portfolioId ?? undefined });
      const qt = getQuote(ticker);
      stockObj = {
        ticker,
        companyName: a.companyName,
        price: qt.price ?? a.quote.price,
        changePct: qt.changePct ?? a.quote.changePct,
        compositeScore: a.signals.composite.score,
        compositeLabel: a.signals.composite.label,
        setup: a.signals.composite.setup,
        rsi14: a.indicators.rsi14,
        sma50: a.indicators.sma50,
        sma200: a.indicators.sma200,
        atrStop: a.levels.atrStop,
        support1: a.levels.support?.[0] ?? null,
        resistance1: a.levels.resistance?.[0] ?? null,
        pctFromHigh52w: a.levels.pctFromHigh52w,
        vol252: a.risk.vol252,
        maxDrawdown1y: a.risk.maxDrawdown1y,
        beta: a.relative.beta,
        position: a.position || null,
      };
      chips.push(
        { label: ticker, value: fmtUsd(stockObj.price), tone: (stockObj.changePct ?? 0) >= 0 ? 'pos' : 'neg' },
        { label: `${ticker} Score`, value: `${a.signals.composite.score.toFixed(0)} (${a.signals.composite.label})`, tone: a.signals.composite.score >= 20 ? 'pos' : a.signals.composite.score <= -20 ? 'neg' : '' },
      );
      const trend = a.indicators.sma50 && stockObj.price != null
        ? (stockObj.price >= a.indicators.sma50 ? 'above SMA50' : 'below SMA50')
        : null;
      const lines = [
        `**${ticker} — ${a.companyName}**`,
        `- **Price & Setup**: ${fmtUsd(stockObj.price)} (${pctStr(stockObj.changePct, 2)})${trend ? ` · ${trend}` : ''} · Score ${a.signals.composite.score.toFixed(0)} (${a.signals.composite.label} · ${a.signals.composite.setup})`,
        `- **Technicals & Risk**: RSI(14) ${a.indicators.rsi14?.toFixed(1) ?? '—'} · ATR stop ${fmtUsd(a.levels.atrStop)}` +
          (stockObj.support1 || stockObj.resistance1 ? ` · S/R ${fmtUsd(stockObj.support1)} / ${fmtUsd(stockObj.resistance1)}` : '') +
          ` · Vol ${pctStr(a.risk.vol252)} · Beta ${a.relative.beta?.toFixed(2) ?? '—'}`,
      ];
      if (a.position?.shares) {
        lines.push(`- **Desk Position**: ${a.position.shares} sh (${fmtUsd(a.position.marketValue)}, unrealized ${fmtUsd(a.position.unrealizedPnl)})`);
      }

      if (intents.wantStrategy || tickers.length === 1) {
        try {
          const rec = await recommend(ticker, 1, 'MEDIUM');
          if (rec.best) {
            stockObj.bestStrategy = rec.best.name;
            stockObj.strategySignal = rec.currentSignal;
            lines.push(`- **1y Strategy Signal**: ${rec.best.name} (${rec.best.frequency}, median ${pctStr(rec.best.summary.medianReturn)}, current: ${rec.currentSignal})`);
          }
        } catch { /* ignore short history */ }
      }
      sections.push(lines.join('\n'));
      actions.push({ label: `${ticker} Terminal`, view: 'research', ticker });
      actions.push({ label: `Trade ${ticker}`, view: 'trade', ticker });
    } catch {
      const s = getStock(ticker);
      if (s) {
        sections.push(`**${ticker} (${s.company_name})**: Cached quote ${s.last_price ? fmtUsd(s.last_price) : 'unavailable'}.`);
      } else {
        sections.push(`Could not load cached analytics for ${ticker}. Try looking up the symbol in the search bar.`);
      }
    }

    if (intents.wantNews) {
      try {
        const n = await getNews(ticker);
        if (n.available && n.items.length) {
          const sent = n.analysis.sentiment;
          stockObj.newsSentiment = sent;
          stockObj.topHeadline = n.items[0].title;
          stockObj.headlines = n.items.slice(0, 4).map((it) => ({
            title: it.title,
            source: it.source,
            publishedAt: it.publishedAt,
            sentiment: it.sentiment?.label || 'NEUTRAL',
          }));
          chips.push({ label: `${ticker} News`, value: `${sent.label} (${sent.score >= 0 ? '+' : ''}${sent.score.toFixed(2)})`, tone: sent.label === 'BULLISH' ? 'pos' : sent.label === 'BEARISH' ? 'neg' : '' });
          const bulletHeadlines = n.items.slice(0, 3).map((it) => `- "${it.title}" (${it.source || 'feed'})`).join('\n');
          sections.push(`**${ticker} News**: ${n.items.length} headline(s), weighted sentiment ${sent.label} (${sent.score.toFixed(2)}).\n${bulletHeadlines}`);
        } else {
          sections.push(`**${ticker} News**: ${n.reason ? `Unavailable (${n.reason})` : 'No recent headlines gathered.'}`);
        }
      } catch { /* ignore */ }
    }
    contextPacket.stocks.push(stockObj);
  }

  // 3. Portfolio or Market news when no specific ticker was named
  if (intents.wantNews && !tickers.length) {
    try {
      const n = portfolioId != null ? await getPortfolioNews(portfolioId) : await getMarketNews();
      if (n.items?.length) {
        const sent = n.analysis.sentiment;
        contextPacket.news = { sentiment: sent, count: n.items.length, topHeadline: n.items[0].title };
        chips.push({ label: 'News Tone', value: `${sent.label} (${sent.score.toFixed(2)})`, tone: sent.label === 'BULLISH' ? 'pos' : sent.label === 'BEARISH' ? 'neg' : '' });
        sections.push(`**News Sentiment**: ${n.items.length} headline(s) analyzed — ${sent.label} (${sent.bullish} bullish, ${sent.bearish} bearish, ${sent.neutral} neutral). Latest: "${n.items[0].title}".`);
      } else {
        sections.push('No cached headlines yet. Open the News desk to gather fresh articles.');
      }
      actions.push({ label: 'News Desk', view: 'news' });
    } catch { /* ignore */ }
  }

  // 4. Market Regime / Live Feed context
  if (intents.wantMarket) {
    try {
      const [ov, live] = await Promise.all([
        getMarketOverview().catch(() => null),
        Promise.resolve(getMarketLive(5)),
      ]);
      if (ov) {
        contextPacket.market = {
          regime: ov.regime,
          breadth50: ov.breadth50,
          advancers: ov.advancers,
          decliners: ov.decliners,
          topSector: ov.sectors?.[0]?.sector ?? null,
          practiceMood: live?.practice?.mood ?? null,
        };
        chips.push({ label: 'Regime', value: ov.regime.toUpperCase(), tone: ov.regime === 'risk-on' ? 'pos' : ov.regime === 'risk-off' ? 'neg' : '' });
        sections.push(
          `**Market Regime**: ${ov.regime.toUpperCase()} (${(ov.breadth50 * 100).toFixed(0)}% above SMA50, ${ov.advancers} adv / ${ov.decliners} dec` +
          (ov.sectors?.[0] ? `, leading sector ${ov.sectors[0].sector} ${pctStr(ov.sectors[0].relativeStrength)}` : '') +
          (live?.practice ? `, practice mood ${live.practice.moodLabel} on day ${live.practice.simDay}` : '') + ').',
        );
      }
    } catch { /* ignore */ }
  }

  // 5. Auto-traders context
  if (intents.wantBots) {
    try {
      const b = listBots();
      contextPacket.bots = { enabled: b.enabled, count: b.bots.length, leader: b.bots[0]?.name ?? null, leaderReturn: b.bots[0]?.totalReturn ?? 0 };
      const top = b.bots.slice(0, 3).map((x) => `${x.name} (${x.strategyName}, ${pctStr(x.totalReturn, 2)})`).join('; ');
      chips.push({ label: 'Auto-Traders', value: b.enabled ? 'ACTIVE' : 'PAUSED', tone: b.enabled ? 'pos' : '' });
      sections.push(`**Auto-Traders**: ${b.bots.length} desks (${b.enabled ? 'ON' : 'OFF'}). Top performers: ${top}.`);
      actions.push({ label: 'Baskets & Bots', view: 'baskets' });
    } catch { /* ignore */ }
  }

  // 6. Platform guide / help
  if (intents.isHelp) {
    sections.push(
      '**Desk Capabilities**: Ask about any ticker (`"Analyze NVDA"`, `"AAPL strategy & news"`), your portfolio (`"Summarize my portfolio risk"`), market breadth (`"What is the market regime?"`), or auto-traders (`"How are the bots doing?"`). ' +
      'Shortcuts: `/` symbol search, `?` help, `g o` Overview, `g t` Trade, `g r` Terminal, `g n` News, `c` Assistant.',
    );
  }

  if (!sections.length) {
    sections.push('Ask me to analyze a ticker (e.g., `"Analyze AAPL"`), summarize your portfolio risk, check news sentiment, or inspect market regime and auto-traders.');
  }
  if (intents.wantStrategy || intents.wantStock) {
    sections.push('*Informational analysis from computed data only — not investment advice.*');
  }

  let reply = sections.join('\n\n');
  let mode = 'grounded';
  let model = null;

  if (useLlm && llmConfigured()) {
    try {
      const llmRes = await generateChatReply(prompt, contextPacket, history);
      reply = llmRes.reply;
      mode = 'llm';
      model = llmRes.model;
    } catch {
      // Fall back cleanly to grounded deterministic output on any transport/API failure.
    }
  }

  // Deduplicate quick actions by view+ticker
  const dedupedActions = [];
  const seenAct = new Set();
  for (const a of actions) {
    const k = `${a.view}:${a.ticker || ''}`;
    if (seenAct.has(k)) continue;
    seenAct.add(k);
    dedupedActions.push(a);
  }

  return {
    reply,
    mode,
    model,
    tickers,
    chips: chips.slice(0, 6),
    actions: dedupedActions.slice(0, 4),
    generatedAt: new Date().toISOString(),
  };
}
