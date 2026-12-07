import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import { q } from '../src/db.js';
import { saveHistory, syntheticHistory } from '../src/services/stock.js';
import { placeOrder, fillOrder } from '../src/services/orders.js';
import { chatWithAssistant, assistantStatus, configureAssistant } from '../src/services/assistant.js';
import { llmConfig, NVIDIA_BASE_URL, NVIDIA_DEFAULT_MODEL, OPENAI_BASE_URL, OPENAI_DEFAULT_MODEL, generateBriefJson } from '../src/services/llm.js';
import { ensureBots } from '../src/services/bots.js';
import { newsConfig } from '../src/services/news.js';
import { createApp } from '../src/server.js';

describe('Desk Assistant Chatbot', () => {
  const realFetch = globalThis.fetch;
  let origFree;

  beforeEach(() => {
    freshDb();
    withQuote('AAPL', 150);
    withQuote('SPY', 450);
    saveHistory('AAPL', syntheticHistory('AAPL', { years: 3 }), 'synthetic');
    llmConfig.apiKey = '';
    origFree = newsConfig.freeSources;
    newsConfig.freeSources = false;
    newsConfig.apiKey = '';
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    llmConfig.apiKey = '';
    llmConfig.baseUrl = OPENAI_BASE_URL;
    llmConfig.model = OPENAI_DEFAULT_MODEL;
    newsConfig.freeSources = origFree;
  });

  it('rejects empty messages', async () => {
    await expectAsync(chatWithAssistant({ message: '   ' })).toBeRejectedWithError(/empty/i);
  });

  it('answers stock technical, strategy and contextual queries offline using computed facts', async () => {
    const res = await chatWithAssistant({ message: 'Analyze $AAPL strategy and chart' });
    expect(res.mode).toBe('grounded');
    expect(res.tickers).toContain('AAPL');
    expect(res.reply).toContain('AAPL');
    expect(res.chips.some((c) => c.label === 'AAPL')).toBeTrue();
    expect(res.actions.some((a) => a.view === 'research' && a.ticker === 'AAPL')).toBeTrue();
    expect(res.actions.some((a) => a.view === 'trade' && a.ticker === 'AAPL')).toBeTrue();

    const contextual = await chatWithAssistant({
      message: 'How does this stock look right now?',
      activeTicker: 'AAPL',
    });
    expect(contextual.tickers).toEqual(['AAPL']);
    expect(contextual.reply).toContain('AAPL');

    const stockHelp = await chatWithAssistant({ message: 'help me with AAPL' });
    expect(stockHelp.tickers).toEqual(['AAPL']);
    expect(stockHelp.reply).not.toContain('Desk Capabilities');

    const jensenForecast = await chatWithAssistant({ message: 'how do you forecast nvda stock based on recent updates of jensen huang' });
    expect(jensenForecast.tickers).toEqual(['NVDA']);
    expect(jensenForecast.reply).toContain('NVDA News');
    expect(jensenForecast.reply).not.toContain('Desk Capabilities');

    const typoNews = await chatWithAssistant({ message: 'recent ndvia nes' });
    expect(typoNews.tickers).toEqual(['NVDA']);
    expect(typoNews.reply).toContain('NVDA News');
  });

  it('summarizes portfolio holdings, market regime, and auto-traders without mutating orders', async () => {
    const pf = makePortfolio(10_000, 'ChatUser', 'MEDIUM', 1);
    const o = placeOrder({ portfolioId: pf.portfolio_id, ticker: 'AAPL', side: 'BUY', quantity: 5, type: 'MARKET' });
    fillOrder(o.order_id, 150);
    ensureBots();

    const res = await chatWithAssistant({
      message: 'Summarize my portfolio risk, market regime, and how the bots are doing',
      portfolioId: pf.portfolio_id,
    });
    expect(res.reply).toContain('1-year portfolio');
    expect(res.reply).toContain('AAPL (5 sh');
    expect(res.reply).toContain('Market Regime');
    expect(res.reply).toContain('Auto-Traders');
    expect(res.chips.length).toBeGreaterThanOrEqual(2);
    expect(q.get('SELECT COUNT(*) AS n FROM orders').n).toBe(1);
    expect(q.get('SELECT shares FROM holding WHERE portfolio_id = ? AND ticker = ?', pf.portfolio_id, 'AAPL').shares).toBe(5);
  });

  it('uses LLM when configured and falls back cleanly on LLM error', async () => {
    llmConfig.apiKey = 'test-key';
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: 'AAPL shows constructive momentum in computed facts.' } }] }),
    });
    const ok = await chatWithAssistant({ message: 'Analyze AAPL' });
    expect(ok.mode).toBe('llm');
    expect(ok.model).toBe(llmConfig.model);
    expect(ok.reply).toContain('constructive momentum');

    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const fb = await chatWithAssistant({ message: 'Analyze AAPL' });
    expect(fb.mode).toBe('grounded');
    expect(fb.reply).toContain('AAPL');
  });

  it('runs true 2-stage NLP tool planning for multi-intent and conceptual queries', async () => {
    llmConfig.apiKey = 'test-nlp-key';
    let call = 0;
    let capturedContext = null;
    globalThis.fetch = async (_url, opts) => {
      call++;
      const body = JSON.parse(opts.body);
      if (call === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ tools: [{ name: 'stock', ticker: 'AAPL', news: false, strategy: true }, { name: 'screen', filter: 'oversold' }] }) } }],
          }),
        };
      }
      if (call === 2) {
        capturedContext = JSON.parse(body.messages[0].content.split('Context:\n')[1]);
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content: 'Compared AAPL with oversold candidates.' } }] }),
        };
      }
      if (call === 3) {
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"tools":[]}' } }] }) };
      }
      capturedContext = JSON.parse(body.messages[0].content.split('Context:\n')[1]);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'ATR Stop scales your exit distance using 2x Average True Range.' } }] }),
      };
    };

    const r1 = await chatWithAssistant({ message: 'Compare AAPL to any oversold tech names right now' });
    expect(r1.mode).toBe('llm');
    expect(r1.tickers).toEqual(['AAPL']);
    expect(capturedContext.plannedBy).toBe('llm');
    expect(capturedContext.toolsExecuted).toContain('stock:AAPL');
    expect(capturedContext.toolsExecuted).toContain('screen:oversold');
    expect(capturedContext.screen.results.length).toBeGreaterThanOrEqual(1);

    const r2 = await chatWithAssistant({ message: 'Explain ATR stop in simple terms' });
    expect(r2.mode).toBe('llm');
    expect(r2.tickers).toEqual([]);
    expect(capturedContext.toolsExecuted).toEqual([]);
    expect(r2.reply).toContain('Average True Range');
  });

  it('serves /api/assistant/status and /api/assistant/chat endpoints', async () => {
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

    const st = await invoke('GET', '/api/assistant/status');
    expect(st.status).toBe(200);
    expect(st.body.available).toBeTrue();
    expect(assistantStatus().llmConfigured).toBeFalse();

    const chat = await invoke('POST', '/api/assistant/chat', { message: 'Help with shortcuts and AAPL' });
    expect(chat.status).toBe(200);
    expect(chat.body.mode).toBe('grounded');
    expect(chat.body.reply).toContain('AAPL');

    const cfg = await invoke('POST', '/api/assistant/config', { apiKey: 'nvapi-secret-key-123' });
    expect(cfg.status).toBe(200);
    expect(cfg.body.llmConfigured).toBeTrue();
    expect(cfg.body.provider).toBe('nvidia');
    expect(cfg.body.baseUrl).toBe(NVIDIA_BASE_URL);
    expect(cfg.body.model).toBe(NVIDIA_DEFAULT_MODEL);
    expect(JSON.stringify(cfg.body)).not.toContain('nvapi-secret-key-123');
    expect(JSON.stringify(assistantStatus())).not.toContain('nvapi-secret-key-123');
  });

  it('retries brief JSON generation without response_format when provider rejects it', async () => {
    configureAssistant({ apiKey: 'nvapi-test-retry', provider: 'nvidia' });
    let calls = 0;
    globalThis.fetch = async (url, opts) => {
      calls++;
      expect(url).toBe(`${NVIDIA_BASE_URL}/chat/completions`);
      const body = JSON.parse(opts.body);
      if (calls === 1) {
        expect(body.response_format).toBeDefined();
        return { ok: false, status: 400, json: async () => ({}) };
      }
      expect(body.response_format).toBeUndefined();
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: '{"headline":"Test","summary":"Summary","insights":[{"factIds":["a"],"text":"Note"}],"risks":[{"factIds":["a"],"text":"Risk"}],"dataCaveats":[]}',
            },
          }],
        }),
      };
    };
    const r = await generateBriefJson([{ id: 'a', section: 'price', label: 'Last', formatted: '$100' }]);
    expect(calls).toBe(2);
    expect(r.candidate.headline).toBe('Test');
  });
});
