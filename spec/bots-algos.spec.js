import { freshDb, withQuote } from './helpers/fixtures.js';
import { q } from '../src/db.js';
import { STRATEGIES, backtestBars } from '../src/services/strategy.js';
import { simulateBars } from '../src/services/simulation.js';
import { saveHistory, syntheticHistory } from '../src/services/stock.js';
import { BOT_PROFILES, botsConfig, ensureBots, listBots, stepBots } from '../src/services/bots.js';
import { marketConfig } from '../src/services/market.js';
import { liveConfig } from '../src/services/live.js';
import { createApp } from '../src/server.js';

describe('Extended institutional trading algorithms', () => {
  const newKeys = [
    'ADX_TREND',
    'STOCHASTIC_REVERSION',
    'VWAP_MOMENTUM',
    'ROC_MOMENTUM',
    'ATR_CHANNEL_BREAKOUT',
  ];

  it('produces causal BUY/SELL/HOLD signals and backtests cleanly across all 5 new strategies', () => {
    const base = syntheticHistory('ALGO', { years: 3 }).bars;
    const extended = [...base, { date: '2099-01-01', open: 100, high: 999, low: 1, close: 500, volume: 1e7 }];
    for (const key of newKeys) {
      const strat = STRATEGIES[key];
      expect(strat).toBeDefined();
      const a = strat.prepare(base.map((b) => b.close), base);
      const b = strat.prepare(extended.map((x) => x.close), extended);
      for (let i = 0; i < base.length; i++) {
        expect(strat.signal(a, i)).toBe(strat.signal(b, i));
      }
      const bt = backtestBars(base, key, 1, 'DAILY', 10);
      expect(bt.summary.windowCount).toBeGreaterThanOrEqual(2);
      const sim = simulateBars(base, { strategy: key, initialCash: 50000, costBps: 10 });
      expect(sim.summary.finalEquity).toBeGreaterThan(0);
    }
  });

  it('fires ROC_MOMENTUM and ATR_CHANNEL_BREAKOUT on sharp directional moves', () => {
    const up = Array.from({ length: 80 }, (_, i) => ({
      date: new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10),
      open: 100 + i * 0.5,
      high: 101 + i * 0.5,
      low: 99 + i * 0.5,
      close: 100 + i * 0.5,
      volume: 100000,
    }));
    // Sharp breakout on final bar
    up[79] = { ...up[79], open: 140, high: 165, low: 140, close: 164 };
    const rocSig = STRATEGIES.ROC_MOMENTUM.signal(STRATEGIES.ROC_MOMENTUM.prepare(up.map((b) => b.close), up), 79);
    const atrSig = STRATEGIES.ATR_CHANNEL_BREAKOUT.signal(STRATEGIES.ATR_CHANNEL_BREAKOUT.prepare(up.map((b) => b.close), up), 79);
    expect(rocSig).toBe('BUY');
    expect(atrSig).toBe('BUY');
  });
});

describe('Algorithmic Auto-Traders', () => {
  const savedBots = { ...botsConfig };
  const savedMarket = { ...marketConfig };
  const savedLive = liveConfig.enabled;

  beforeEach(() => {
    freshDb();
    liveConfig.enabled = false;
    marketConfig.enabled = true;
    marketConfig.mode = 'anchored';
    botsConfig.enabled = false;
    botsConfig.everyCycles = 1;
    botsConfig.maxActionsPerStep = 6;
    for (const ticker of ['NVDA', 'AAPL', 'MSFT', 'JPM', 'JNJ', 'PG', 'AMZN', 'CAT', 'GS', 'XOM']) {
      withQuote(ticker, 100);
    }
  });

  afterEach(() => {
    Object.assign(botsConfig, savedBots);
    Object.assign(marketConfig, savedMarket);
    liveConfig.enabled = savedLive;
  });

  it('seeds all 6 distinct bot desks idempotently and exposes leaderboard stats', () => {
    expect(BOT_PROFILES.length).toBe(6);
    expect(ensureBots()).toBe(6);
    expect(ensureBots()).toBe(0);
    const res = listBots();
    expect(res.bots.length).toBe(6);
    expect(new Set(res.bots.map((b) => b.strategy)).size).toBe(6);
  });

  it('places real market/limit orders with stop-losses and pools market orders into baskets', () => {
    ensureBots();
    const step = stepBots(new Date('2026-11-10T15:00:00Z'), { force: true });
    expect(step.skipped).toBeFalse();
    expect(step.actions.length).toBeGreaterThanOrEqual(3);

    const ordersCount = q.get('SELECT COUNT(*) AS n FROM orders').n;
    expect(ordersCount).toBeGreaterThanOrEqual(3);

    const basketed = q.get(`SELECT COUNT(*) AS n FROM orders WHERE status = 'BASKETED'`).n;
    const pendingLimits = q.get(`SELECT COUNT(*) AS n FROM orders WHERE type = 'LIMIT' AND status = 'PENDING'`).n;
    expect(basketed).toBeGreaterThan(0);
    expect(pendingLimits).toBeGreaterThan(0);

    const board = listBots();
    expect(board.bots.some((b) => b.lastAction != null)).toBeTrue();
  });

  it('serves /api/bots, /api/bots/toggle, and /api/bots/step endpoints', async () => {
    const app = createApp();
    const invoke = (method, url, body = null) => new Promise((resolve, reject) => {
      const req = {
        method, url, originalUrl: url,
        headers: { 'content-type': 'application/json' },
        body, query: {}, params: {}, on: () => {}, once: () => {}, emit: () => {},
      };
      let statusCode = 200;
      const res = {
        statusCode: 200, locals: {},
        setHeader() { return this; },
        getHeader() { return undefined; },
        status(c) { statusCode = c; this.statusCode = c; return this; },
        json(d) { resolve({ status: statusCode, body: d }); return this; },
        send(d) { resolve({ status: statusCode, body: d }); return this; },
        end() { resolve({ status: statusCode, body: null }); return this; },
      };
      app.handle(req, res, (err) => (err ? reject(err) : resolve({ status: 404, body: null })));
    });

    const toggleOn = await invoke('POST', '/api/bots/toggle', { enabled: true });
    expect(toggleOn.status).toBe(200);
    expect(toggleOn.body.enabled).toBeTrue();
    expect(toggleOn.body.bots.length).toBe(6);

    const stepped = await invoke('POST', '/api/bots/step?force=1');
    expect(stepped.status).toBe(200);
    expect(stepped.body.actions.length).toBeGreaterThan(0);

    const list = await invoke('GET', '/api/bots');
    expect(list.status).toBe(200);
    expect(list.body.bots.length).toBe(6);
  });
});
