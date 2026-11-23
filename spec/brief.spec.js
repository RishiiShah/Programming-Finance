import { freshDb, makePortfolio, withQuote } from './helpers/fixtures.js';
import {
  getStockBrief,
  getPortfolioBrief,
  briefConfig,
  briefStatus,
  resetBriefState,
} from '../src/services/brief.js';
import { llmConfig } from '../src/services/llm.js';
import { verifyBrief, BANNED_PHRASES } from '../src/services/verify.js';
import { getQuote } from '../src/services/stock.js';
import { q } from '../src/db.js';

const DIGIT = /[0-9%$]/;

function assertDigitFree(brief) {
  for (const text of [brief.headline, brief.summary, ...brief.insights.map((x) => x.text), ...brief.risks.map((x) => x.text)]) {
    expect(text).not.toMatch(DIGIT);
  }
}

const candidate = (overrides = {}) => ({
  headline: 'A balanced setup with cited facts',
  summary: 'Trend and momentum agree, while volatility remains the main uncertainty.',
  insights: [
    { factIds: ['trend.score', 'momentum.rsi14'], text: 'Trend and momentum point in the same direction.' },
    { factIds: ['volatility.var95'], text: 'Tail risk frames the size of a new position.' },
  ],
  risks: [{ factIds: ['volatility.maxDrawdown1y'], text: 'Drawdown history is the main constraint.' }],
  dataCaveats: ['Prices may be synthetic when the provider is offline.'],
  ...overrides,
});

describe('Grounded analyst brief (Report #2, Part C)', () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    freshDb();
    withQuote('AAA', 50);
    withQuote('SPY', 400);
    briefConfig.mode = 'template';
    briefConfig.ttlMin = 15;
    llmConfig.apiKey = '';
    resetBriefState();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    llmConfig.apiKey = '';
    briefConfig.mode = 'template';
  });

  it('works offline in template mode and narrates only computed facts', async () => {
    const b = await getStockBrief('AAA', { horizon: 1, risk: 'MEDIUM' });
    expect(b.available).toBe(true);
    expect(b.mode).toBe('template');
    expect(b.requestedMode).toBe('template');
    expect(b.facts.length).toBeGreaterThan(10);
    expect(b.facts.some((f) => f.id === 'trend.score')).toBe(true);
    expect(b.facts.some((f) => f.id === 'volatility.var95')).toBe(true);
    expect(b.brief.insights.length).toBeGreaterThan(0);
    expect(b.brief.risks.length).toBeGreaterThan(0);
    expect(b.disclaimer).toMatch(/Not investment advice/);
    assertDigitFree(b.brief);
  });

  it('caches by facts hash and rebuilds on force', async () => {
    const a = await getStockBrief('AAA');
    const b = await getStockBrief('AAA');
    expect(b.cached).toBe(true);
    expect(b.brief.headline).toBe(a.brief.headline);
    const forced = await getStockBrief('AAA', { force: true });
    expect(forced.cached).toBe(false);
    expect(forced.factsHash).toBe(a.factsHash);
  });

  it('returns analytics-only when the mode is off', async () => {
    const b = await getStockBrief('AAA', { mode: 'off' });
    expect(b.available).toBe(false);
    expect(b.reason).toBe('AI_MODE_OFF');
    expect(b.facts.length).toBeGreaterThan(0);
  });

  it('falls back to the template when LLM mode has no key', async () => {
    const b = await getStockBrief('AAA', { mode: 'llm', force: true });
    expect(b.mode).toBe('template');
    expect(b.requestedMode).toBe('llm');
    expect(b.fallbackReason).toBe('LLM_NOT_CONFIGURED');
    assertDigitFree(b.brief);
  });

  it('accepts a verified LLM candidate and keeps its fact citations', async () => {
    llmConfig.apiKey = 'test-key';
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(candidate()) } }] }),
    });
    const b = await getStockBrief('AAA', { mode: 'llm', force: true });
    expect(b.mode).toBe('llm');
    expect(b.verified).toBe(true);
    expect(b.fallbackReason).toBeNull();
    expect(b.model).toBe(llmConfig.model);
    expect(b.brief.insights[0].factIds).toContain('trend.score');
    assertDigitFree(b.brief);
  });

  it('rejects an invented number and falls back to the template', async () => {
    llmConfig.apiKey = 'test-key';
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(candidate({ summary: 'The stock will rise 12% this year.' })) } }] }),
    });
    const b = await getStockBrief('AAA', { mode: 'llm', force: true });
    expect(b.mode).toBe('template');
    expect(b.fallbackReason).toMatch(/VERIFICATION_FAILED/);
    assertDigitFree(b.brief);
  });

  it('rejects a banned advice phrase and unknown fact IDs', async () => {
    llmConfig.apiKey = 'test-key';
    const banned = candidate({
      insights: [{ factIds: ['trend.score'], text: 'Buy now before the move.' }],
    });
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(banned) } }] }),
    });
    const b = await getStockBrief('AAA', { mode: 'llm', force: true });
    expect(b.mode).toBe('template');
    expect(b.fallbackReason).toMatch(/VERIFICATION_FAILED/);
    expect(BANNED_PHRASES).toContain('buy now');

    const unknown = candidate({
      insights: [{ factIds: ['not.a.fact'], text: 'This cites something that was never computed.' }],
    });
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify(unknown) } }] }),
    });
    const c = await getStockBrief('AAA', { mode: 'llm', force: true });
    expect(c.mode).toBe('template');
    expect(c.fallbackReason).toMatch(/VERIFICATION_FAILED/);
  });

  it('falls back on an LLM transport error', async () => {
    llmConfig.apiKey = 'test-key';
    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    const b = await getStockBrief('AAA', { mode: 'llm', force: true });
    expect(b.mode).toBe('template');
    expect(b.fallbackReason).toMatch(/LLM_ERROR/);
  });

  it('keeps fact IDs unique and writes an auditable cache row', async () => {
    const b = await getStockBrief('AAA', { force: true });
    const ids = b.facts.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    const row = q.get('SELECT * FROM ai_brief WHERE facts_hash = ? ORDER BY brief_id DESC LIMIT 1', b.factsHash);
    expect(row).toBeTruthy();
    expect(row.prompt_version).toBe('brief-v1');
    expect(row.verified).toBe(1);
    expect(row.mode).toBe('template');
    expect(JSON.parse(row.payload_json).facts.length).toBe(b.facts.length);
  });

  it('never calls the LLM in template mode or on an LLM cache hit', async () => {
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(candidate()) } }] }) };
    };
    await getStockBrief('AAA', { mode: 'template', force: true });
    expect(calls).toBe(0);

    llmConfig.apiKey = 'test-key';
    await getStockBrief('AAA', { mode: 'llm', force: true });
    const first = calls;
    expect(first).toBe(1);
    await getStockBrief('AAA', { mode: 'llm' });
    expect(calls).toBe(first); // cache hit: no second HTTP call
  });

  it('never lets the brief move a quote', async () => {
    const before = getQuote('AAA').price;
    await getStockBrief('AAA', { force: true });
    expect(getQuote('AAA').price).toBe(before);
  });

  it('builds a portfolio brief with portfolio and risk facts', async () => {
    const p = makePortfolio(1000);
    const b = await getPortfolioBrief(p.portfolio_id, { mode: 'template' });
    expect(b.available).toBe(true);
    expect(b.scope).toBe('PORTFOLIO');
    expect(b.facts.some((f) => f.id === 'portfolio.equity')).toBe(true);
    expect(b.facts.some((f) => f.id === 'risk.volatility')).toBe(true);
    expect(b.brief.summary).toMatch(/cash/i);
    assertDigitFree(b.brief);
  });

  it('reports status without exposing the API key', () => {
    llmConfig.apiKey = 'secret';
    const s = briefStatus();
    expect(s.mode).toBe('template');
    expect(s.llmConfigured).toBe(true);
    expect(JSON.stringify(s)).not.toContain('secret');
  });
});

describe('Brief verifier', () => {
  const facts = [
    { id: 'a', section: 'price', label: 'A', formatted: '1' },
    { id: 'b', section: 'trend', label: 'B', formatted: '2' },
  ];

  it('drops an entry with an unknown fact ID and falls back when too much is dropped', () => {
    const r = verifyBrief(candidate({
      insights: [{ factIds: ['missing'], text: 'Digit-free but uncited.' }],
    }), facts);
    expect(r.ok).toBe(false);
    expect(r.brief).toBeNull();
    expect(r.reasons.join(' ')).toMatch(/unknown fact/i);
  });

  it('marks a clean candidate as verified', () => {
    const r = verifyBrief(candidate({
      insights: [{ factIds: ['a'], text: 'Trend and momentum agree.' }],
      risks: [{ factIds: ['b'], text: 'Volatility is the main uncertainty.' }],
      dataCaveats: ['Digit-free caveat'],
    }), facts);
    expect(r.ok).toBe(true);
    expect(r.verified).toBe(true);
    expect(r.dropped).toBe(0);
  });

  it('rejects a headline with a dollar sign', () => {
    const r = verifyBrief(candidate({ headline: 'A $100 setup' }), facts);
    expect(r.ok).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/headline/i);
  });
});
