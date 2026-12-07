import './env.js';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initDb, q } from './db.js';
import { AppError, fmtUsd, log, normalizeTicker } from './util.js';
import { UNIVERSE } from './universe.js';
import * as investors from './services/investor.js';
import * as portfolios from './services/portfolio.js';
import * as stocks from './services/stock.js';
import * as orders from './services/orders.js';
import * as hedges from './services/hedge.js';
import { listBaskets, basketConfig } from './services/basket.js';
import { recommend, validateCostBps, STRATEGIES, FREQUENCIES } from './services/strategy.js';
import { runSimulation } from './services/simulation.js';
import { INDICATORS, atr, adx, stochastic, obv, vwap, donchian } from './services/indicators.js';
import * as news from './services/news.js';
import { searchTickers } from './services/search.js';
import * as market from './services/market.js';
import * as analytics from './services/analytics.js';
import * as risk from './services/risk.js';
import * as brief from './services/brief.js';
import * as assistant from './services/assistant.js';
import { runCycle, startEngine } from './services/engine.js';
import { liveConfig, refreshLiveQuote, refreshPortfolioQuotes, getLiveMarket } from './services/live.js';
import * as bots from './services/bots.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function createApp() {
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(here, '..', 'public')));
  const api = express.Router();

  // UC-1 Investors
  api.get('/investors', (req, res) => res.json(investors.listInvestors()));
  api.post('/investors', (req, res) => res.status(201).json(investors.register(req.body.name, req.body.riskTolerance)));
  api.patch('/investors/:id', (req, res) => res.json(investors.updateRiskTolerance(Number(req.params.id), req.body.riskTolerance)));

  // UC-2 / UC-8 Portfolios
  api.get('/investors/:id/portfolios', (req, res) => res.json(portfolios.listPortfolios(Number(req.params.id))));
  api.post('/portfolios', (req, res) => res.status(201).json(portfolios.createPortfolio(req.body)));
  api.get('/portfolios/:id', async (req, res) => {
    await refreshPortfolioQuotes(Number(req.params.id));
    const s = portfolios.getSummary(Number(req.params.id));
    // UC-8: report the console result (cash, market value, return) when asked, so the
    // UI's polling refreshes do not flood the console feed.
    if (req.query.announce === '1') {
      log(
        `UC-8 Portfolio #${s.portfolioId} "${s.name}": cash ${fmtUsd(s.cash)}, market value ${fmtUsd(s.marketValue)}, ` +
          `equity ${fmtUsd(s.totalEquity)}, return ${(s.totalReturn * 100).toFixed(2)}%`,
      );
    }
    res.json(s);
  });
  // Equity history for the dashboard chart (display only; balances come from portfolio).
  api.get('/portfolios/:id/history', (req, res) =>
    res.json(portfolios.getHistory(Number(req.params.id), Number(req.query.limit || 300))),
  );

  // UC-3 Suggestions
  api.get('/portfolios/:id/suggestions', async (req, res) => res.json(await portfolios.suggestStocks(Number(req.params.id), Number(req.query.n || 20))));

  // Stocks + indicators
  api.get('/universe', (req, res) => res.json(UNIVERSE));
  // Trade-form typeahead: local universe/cached tickers plus Yahoo symbol search.
  api.get('/stocks/search', async (req, res) => res.json(await searchTickers(req.query.q, { limit: req.query.limit })));
  api.get('/market/status', (req, res) => res.json(liveConfig.enabled
    ? { enabled: true, source: 'yahoo-live', tickMs: liveConfig.pollMs, note: 'External Yahoo snapshots; may be delayed. Regular-session price when closed.' }
    : market.getMarketStatus()));
  api.get('/market/live', (req, res) => res.json(liveConfig.enabled
    ? getLiveMarket(req.query.limit) : market.getMarketLive(Number(req.query.limit || 8))));
  api.get('/stocks/:ticker/quote', async (req, res) => {
    await stocks.loadHistory(req.params.ticker);
    await refreshLiveQuote(req.params.ticker);
    const stock = stocks.getStock(req.params.ticker);
    // Quote fields last so `source` says "simulated" while `underlyingSource` keeps the
    // daily-bar provenance visible.
    res.json({ ...stock, ...stocks.getQuote(req.params.ticker), company_name: stock?.company_name });
  });
  api.get('/stocks/:ticker/chart', async (req, res) => {
    const ticker = normalizeTicker(req.params.ticker);
    await stocks.loadHistory(ticker);
    const interval = String(req.query.interval || 'DAILY').toUpperCase();
    const years = Math.min(Number(req.query.years || 3), 20);
    const all = stocks.getBars(ticker, { interval });
    const close = all.map((b) => b.close);
    const computed = Object.fromEntries(Object.entries(INDICATORS).map(([k, ind]) => [k, ind.compute(close)]));
    const signals = Object.fromEntries(Object.entries(INDICATORS).map(([k, ind]) => [k, { label: ind.label, signal: ind.signal(computed[k], close.length - 1) }]));
    // Report #2 trader overlays, computed on the same (possibly resampled) bars.
    const atrLine = atr(all, 14);
    const adxLine = adx(all, 14);
    const stoch = stochastic(all, 14, 3);
    const obvLine = obv(all);
    const vwapLine = vwap(all, 20);
    const don = donchian(all, 20);
    const cutoff = new Date(Date.now() - years * 365 * 86_400_000).toISOString().slice(0, 10);
    const start = Math.max(0, all.findIndex((b) => b.date >= cutoff));
    const slice = (arr) => arr.slice(start);
    res.json({
      ticker,
      interval,
      stock: stocks.getStock(ticker),
      quote: stocks.getQuote(ticker),
      dates: slice(all.map((b) => b.date)),
      close: slice(close),
      volume: slice(all.map((b) => b.volume ?? null)),
      sma50: slice(computed.SMA.fast),
      sma200: slice(computed.SMA.slow),
      sma21: slice(computed.SMA_21_51.fast),
      sma51: slice(computed.SMA_21_51.slow),
      rsi21: slice(computed.RSI21.rsi),
      rsi51: slice(computed.RSI51.rsi),
      bbUpper: slice(computed.BOLLINGER.upper),
      bbLower: slice(computed.BOLLINGER.lower),
      rsi: slice(computed.RSI.rsi),
      macd: slice(computed.MACD.macd),
      macdSignal: slice(computed.MACD.signal),
      macdHist: slice(computed.MACD.hist),
      atr: slice(atrLine),
      adx: slice(adxLine.adx),
      plusDI: slice(adxLine.plusDI),
      minusDI: slice(adxLine.minusDI),
      stochK: slice(stoch.k),
      stochD: slice(stoch.d),
      obv: slice(obvLine),
      vwap: slice(vwapLine),
      donchianHigh: slice(don.high),
      donchianLow: slice(don.low),
      signals,
    });
  });

  // News gathering & analysis (display-only context; never affects quotes, fills, or scores).
  api.get('/news/status', (req, res) => res.json(news.newsStatus()));
  api.get('/news/market', async (req, res) =>
    res.json(await news.getMarketNews({ force: req.query.force === '1', query: req.query.q })),
  );
  api.get('/news/feed', (req, res) =>
    res.json(news.getNewsFeed({
      limit: req.query.limit,
      sentiment: req.query.sentiment,
      topic: req.query.topic,
      ticker: req.query.ticker,
    })),
  );
  api.post('/news/gather', async (req, res) => {
    const tickers = Array.isArray(req.body?.tickers) ? req.body.tickers : [];
    if (!tickers.length) throw new AppError('tickers must be a non-empty array');
    if (tickers.length > 20) throw new AppError('At most 20 tickers may be gathered at once');
    res.json(await news.gatherNews(tickers, { force: Boolean(req.body?.force) }));
  });
  api.get('/stocks/:ticker/news', async (req, res) =>
    res.json(await news.getNews(req.params.ticker, { force: req.query.force === '1', query: req.query.q })),
  );
  api.get('/portfolios/:id/news', async (req, res) =>
    res.json(await news.getPortfolioNews(Number(req.params.id), { force: req.query.force === '1' })),
  );

  // Report #2 Research: trader analytics, grounded analyst brief, market overview.
  api.get('/stocks/:ticker/analytics', async (req, res) => {
    const a = await analytics.buildAnalytics(req.params.ticker, {
      horizon: req.query.horizon,
      risk: req.query.risk,
      bench: req.query.bench,
      portfolioId: req.query.portfolioId,
    });
    log(
      `R2 Analytics ${a.ticker}: ${a.signals.composite.label} score ${a.signals.composite.score.toFixed(0)} · ` +
        `setup "${a.signals.composite.setup}" · confidence ${(a.signals.composite.confidence * 100).toFixed(0)}% · ` +
        `${a.bars} bars · ${a.quality.caveats.length} caveat(s)`,
    );
    res.json(a);
  });
  api.get('/stocks/:ticker/brief', async (req, res) =>
    res.json(await brief.getStockBrief(req.params.ticker, {
      horizon: req.query.horizon,
      risk: req.query.risk,
      portfolioId: req.query.portfolioId,
      mode: req.query.mode,
      force: req.query.force === '1',
    })),
  );
  api.get('/portfolios/:id/risk', async (req, res) => {
    const r = await risk.portfolioRisk(Number(req.params.id), { window: req.query.window, bench: req.query.bench });
    log(
      `R2 Risk Portfolio #${r.portfolioId} "${r.name}": ${r.available ? 'available' : 'limited'} · ` +
        `beta ${r.beta == null ? '—' : r.beta.toFixed(2)} · vol ${r.volatility == null ? '—' : (r.volatility * 100).toFixed(1) + '%'} · ` +
        `max DD ${r.maxDrawdown == null ? '—' : (r.maxDrawdown * 100).toFixed(1) + '%'} · heat ${r.heat.value == null ? '—' : (r.heat.value * 100).toFixed(1) + '%'}`,
    );
    res.json(r);
  });
  api.post('/portfolios/:id/stress', async (req, res) =>
    res.json(await risk.portfolioSectorStress(Number(req.params.id), req.body?.sectorShocks)),
  );
  api.get('/portfolios/:id/brief', async (req, res) =>
    res.json(await brief.getPortfolioBrief(Number(req.params.id), {
      window: req.query.window,
      bench: req.query.bench,
      mode: req.query.mode,
      force: req.query.force === '1',
    })),
  );
  api.get('/market/overview', async (req, res) => res.json(await analytics.getMarketOverview({ force: req.query.force === '1' })));
  api.get('/ai/status', (req, res) => res.json(brief.briefStatus()));
  api.get('/assistant/status', (req, res) => res.json(assistant.assistantStatus()));
  api.post('/assistant/config', (req, res) => res.json(assistant.configureAssistant(req.body || {})));
  api.post('/assistant/chat', async (req, res) =>
    res.json(await assistant.chatWithAssistant({
      message: req.body?.message,
      portfolioId: req.body?.portfolioId ?? null,
      activeTicker: req.body?.activeTicker ?? null,
      activeView: req.body?.activeView ?? null,
      history: req.body?.history,
      useLlm: req.body?.useLlm !== false,
    })),
  );

  // UC-4 Strategy advice
  api.get('/simulations/strategies', (req, res) => res.json({
    strategies: Object.entries(STRATEGIES).map(([key, s]) => ({ key, name: key === 'BUY_HOLD' ? 'Always-long with protective exits' : s.name, rules: s.rules })),
    frequencies: Object.keys(FREQUENCIES), costBps: validateCostBps(),
  }));
  api.post('/simulations/:ticker', async (req, res) => res.json(await runSimulation(req.params.ticker, req.body)));
  api.get('/strategy/config', (req, res) => res.json({ costBps: validateCostBps() }));
  api.get('/strategy/:ticker', async (req, res) => {
    const rec = await recommend(req.params.ticker, Number(req.query.horizon || 1), String(req.query.risk || 'MEDIUM').toUpperCase(), req.query.costBps);
    // UC-4 console result: rules, check schedule, simulated trades, median/worst window, drawdown.
    if (rec.best) {
      const s = rec.best.summary;
      log(
        `UC-4 ${rec.ticker} ${rec.horizonYears}y (${rec.riskTolerance}): ${rec.best.name} · check ${rec.best.frequency} · ` +
          `${s.windowCount} window(s) · ${s.avgTrades.toFixed(1)} trades/window · median ${(s.medianReturn * 100).toFixed(1)}% · ` +
          `worst ${(s.worstReturn * 100).toFixed(1)}% · drawdown ${(s.worstDrawdown * 100).toFixed(1)}% · signal now ${rec.currentSignal}`,
      );
    }
    res.json(rec);
  });

  // UC-5 Orders
  api.get('/portfolios/:id/orders', (req, res) => res.json(orders.listOrders(Number(req.params.id))));
  api.post('/orders', async (req, res) => {
    await stocks.loadHistory(req.body.ticker);
    await refreshLiveQuote(req.body.ticker);
    const o = orders.placeOrder(req.body, { allowBasket: !liveConfig.enabled });
    if (liveConfig.enabled && o.status === 'PENDING') runCycle();
    const result = orders.getOrder(o.order_id);
    res.status(result.status === 'REJECTED' ? 422 : 201).json(orders.presentOrder(result));
  });
  api.post('/orders/:id/cancel', (req, res) => res.json(orders.presentOrder(orders.cancelOrder(Number(req.params.id)))));

  // UC-6 Hedges
  api.get('/portfolios/:id/hedge-candidates', async (req, res) => res.json(await hedges.findCandidates(Number(req.params.id), Number(req.query.window || 252))));
  api.post('/hedges/optimize', async (req, res) => res.json(await hedges.optimize(req.body.tickers || [], Number(req.body.windowDays || 252))));
  api.post('/hedges', async (req, res) => {
    res.status(201).json(await hedges.executeHedge(req.body));
  });
  api.get('/portfolios/:id/hedges', (req, res) => res.json(hedges.listHedges(Number(req.params.id))));
  api.post('/hedges/:id/unwind', async (req, res) => {
    const h = q.get('SELECT portfolio_id FROM hedge WHERE hedge_id = ?', Number(req.params.id));
    if (h) await refreshPortfolioQuotes(h.portfolio_id);
    res.json(hedges.unwindHedge(Number(req.params.id)));
  });

  // UC-7 Baskets + Auto-traders + engine
  api.get('/baskets', (req, res) => res.json({ windowSec: basketConfig.windowMs / 1000, baskets: listBaskets() }));
  api.get('/bots', (req, res) => res.json(bots.listBots()));
  api.post('/bots/toggle', (req, res) => {
    const next = typeof req.body?.enabled === 'boolean' ? req.body.enabled : !bots.botsConfig.enabled;
    bots.botsConfig.enabled = next;
    if (next) bots.ensureBots();
    res.json(bots.listBots());
  });
  api.post('/bots/step', async (req, res) => {
    bots.ensureBots();
    const step = bots.stepBots(new Date(), { force: true });
    await refreshPortfolioQuotes();
    const cycle = runCycle(new Date(), { force: req.query.force === '1' });
    res.json({ ...step, cycle, ...bots.listBots() });
  });
  // ?force=1 closes any OPEN basket window immediately (demo button); the engine never forces.
  api.post('/engine/cycle', async (req, res) => {
    await refreshPortfolioQuotes();
    res.json(runCycle(new Date(), { force: req.query.force === '1' }));
  });

  // Console feed
  api.get('/events', (req, res) => {
    const after = Number(req.query.after || 0);
    res.json(q.all('SELECT * FROM event_log WHERE id > ? ORDER BY id DESC LIMIT 200', after));
  });

  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
  app.use((err, req, res, next) => {
    if (err instanceof AppError) return res.status(err.status).json({ error: err.message, code: err.code });
    if (/CHECK constraint failed/.test(err.message)) {
      return res.status(409).json({ error: 'Rejected by a database consistency constraint', code: 'CONSTRAINT' });
    }
    log(`Unhandled error on ${req.method} ${req.path}: ${err.stack || err.message}`, 'ERROR');
    res.status(500).json({ error: 'Internal error' });
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  initDb();
  const port = Number(process.env.PORT || 3000);
  createApp().listen(port, () => {
    log(
      `Paper-trading simulator listening on http://localhost:${port} (history: ${stocks.stockConfig.source}, ` +
        `market: ${liveConfig.enabled ? 'external Yahoo quotes, 60s refresh' : market.marketConfig.enabled ? `simulated order-flow, ${market.marketConfig.tickMs / 1000}s tick` : 'static quotes'})`,
    );
    startEngine();
  });
}
