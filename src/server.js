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
import { recommend } from './services/strategy.js';
import { INDICATORS } from './services/indicators.js';
import * as news from './services/news.js';
import { runCycle, startEngine } from './services/engine.js';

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
  api.get('/portfolios/:id', (req, res) => {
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
  api.get('/stocks/:ticker/quote', async (req, res) => {
    await stocks.loadHistory(req.params.ticker);
    res.json({ ...stocks.getQuote(req.params.ticker), ...stocks.getStock(req.params.ticker) });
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
      sma50: slice(computed.SMA.fast),
      sma200: slice(computed.SMA.slow),
      bbUpper: slice(computed.BOLLINGER.upper),
      bbLower: slice(computed.BOLLINGER.lower),
      rsi: slice(computed.RSI.rsi),
      macd: slice(computed.MACD.macd),
      macdSignal: slice(computed.MACD.signal),
      signals,
    });
  });

  // News context (optional, Section 5). Off unless TAVILY_API_KEY is set; display-only.
  api.get('/news/status', (req, res) => res.json({ enabled: Boolean(news.newsConfig.apiKey), ttlHours: news.newsConfig.ttlMs / 3_600_000 }));
  api.get('/stocks/:ticker/news', async (req, res) => res.json(await news.getNews(req.params.ticker, { force: req.query.force === '1' })));

  // UC-4 Strategy advice
  api.get('/strategy/:ticker', async (req, res) => {
    const rec = await recommend(req.params.ticker, Number(req.query.horizon || 1), String(req.query.risk || 'MEDIUM').toUpperCase());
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
    const o = orders.placeOrder(req.body);
    res.status(o.status === 'REJECTED' ? 422 : 201).json(orders.presentOrder(o));
  });
  api.post('/orders/:id/cancel', (req, res) => res.json(orders.presentOrder(orders.cancelOrder(Number(req.params.id)))));

  // UC-6 Hedges
  api.get('/portfolios/:id/hedge-candidates', async (req, res) => res.json(await hedges.findCandidates(Number(req.params.id), Number(req.query.window || 252))));
  api.post('/hedges/optimize', async (req, res) => res.json(await hedges.optimize(req.body.tickers || [], Number(req.body.windowDays || 252))));
  api.post('/hedges', async (req, res) => res.status(201).json(await hedges.executeHedge(req.body)));
  api.get('/portfolios/:id/hedges', (req, res) => res.json(hedges.listHedges(Number(req.params.id))));
  api.post('/hedges/:id/unwind', (req, res) => res.json(hedges.unwindHedge(Number(req.params.id))));

  // UC-7 Baskets + engine
  api.get('/baskets', (req, res) => res.json({ windowSec: basketConfig.windowMs / 1000, baskets: listBaskets() }));
  // ?force=1 closes any OPEN basket window immediately (demo button); the engine never forces.
  api.post('/engine/cycle', (req, res) => res.json(runCycle(new Date(), { force: req.query.force === '1' })));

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
    log(`Paper-trading simulator listening on http://localhost:${port} (prices: ${stocks.stockConfig.source})`);
    startEngine();
  });
}
