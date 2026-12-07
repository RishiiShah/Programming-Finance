// Optional OpenAI-compatible & NVIDIA NIM client for the grounded analyst brief and
// Desk Assistant. The API key stays in server memory only and is never returned to clients.
import { BANNED_PHRASES } from './verify.js';

export const NVIDIA_BASE_URL = 'https://integrate.api.nvidia.com/v1';
export const NVIDIA_DEFAULT_MODEL = 'nvidia/nemotron-3.5-lightning-30b-a3b';
export const OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const OPENAI_DEFAULT_MODEL = 'gpt-4o-mini';

const rawEnvKey = process.env.AI_API_KEY || process.env.NVIDIA_API_KEY || '';
const envKey = /PASTE_YOUR_KEY_HERE/i.test(rawEnvKey) ? '' : rawEnvKey.trim();
const envIsNvidia = Boolean(
  (!process.env.AI_API_KEY && process.env.NVIDIA_API_KEY) ||
  envKey.startsWith('nvapi-') ||
  (process.env.AI_BASE_URL || '').includes('nvidia.com'),
);

export const llmConfig = {
  baseUrl: (process.env.AI_BASE_URL || (envIsNvidia ? NVIDIA_BASE_URL : OPENAI_BASE_URL)).replace(/\/+$/, ''),
  apiKey: envKey,
  model: process.env.AI_MODEL || process.env.NVIDIA_MODEL || (envIsNvidia ? NVIDIA_DEFAULT_MODEL : OPENAI_DEFAULT_MODEL),
  timeoutMs: Number(process.env.AI_TIMEOUT_MS || 20_000),
};

export const llmConfigured = () => Boolean(llmConfig.apiKey);
export const llmProvider = () => (llmConfig.baseUrl.includes('nvidia.com') ? 'nvidia' : 'openai-compatible');

export function configureLlm({ apiKey, provider, baseUrl, model } = {}) {
  const cleanKey = apiKey === undefined ? llmConfig.apiKey : String(apiKey || '').trim();
  const isNvidia = provider === 'nvidia' || cleanKey.startsWith('nvapi-') || String(baseUrl || '').includes('nvidia.com');

  if (baseUrl !== undefined && String(baseUrl).trim()) {
    const cleanUrl = String(baseUrl).trim().replace(/\/+$/, '');
    if (!/^https?:\/\/.+/.test(cleanUrl)) throw new Error('baseUrl must start with http:// or https://');
    llmConfig.baseUrl = cleanUrl;
  } else if (provider === 'nvidia' || (apiKey !== undefined && cleanKey.startsWith('nvapi-'))) {
    llmConfig.baseUrl = NVIDIA_BASE_URL;
  } else if (provider === 'openai') {
    llmConfig.baseUrl = OPENAI_BASE_URL;
  }

  if (model !== undefined && String(model).trim()) {
    llmConfig.model = String(model).trim();
  } else if (isNvidia && llmConfig.model === OPENAI_DEFAULT_MODEL) {
    llmConfig.model = NVIDIA_DEFAULT_MODEL;
  } else if (provider === 'openai' && llmConfig.model === NVIDIA_DEFAULT_MODEL) {
    llmConfig.model = OPENAI_DEFAULT_MODEL;
  }

  llmConfig.apiKey = cleanKey;
  return {
    configured: llmConfigured(),
    provider: llmProvider(),
    baseUrl: llmConfig.baseUrl,
    model: llmConfig.model,
  };
}

const SYSTEM_PROMPT = `You are a financial research narrator.
You explain facts that the application has already computed. You never invent a number.
Rules:
- Write no digits, no percent signs and no dollar signs in any field.
- Cite only the fact IDs supplied. Every insight and risk must cite at least one.
- Do not give advice, price targets or predictions.
- Never use these phrases: ${BANNED_PHRASES.join(', ')}.
Return only JSON with this shape:
{"headline":"...","summary":"...","insights":[{"factIds":["id"],"text":"..."}],"risks":[{"factIds":["id"],"text":"..."}],"dataCaveats":["..."]}`;

function stripThinking(content) {
  return String(content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

function parseContent(content) {
  const raw = stripThinking(content);
  const cleaned = raw.startsWith('```') ? raw.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim() : raw;
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(cleaned.slice(start, end + 1));
    throw new Error('LLM returned non-JSON content');
  }
}

async function callChatCompletion(body) {
  const payload = llmProvider() === 'nvidia' && !body.chat_template_kwargs
    ? { ...body, chat_template_kwargs: { enable_thinking: false } }
    : body;
  const doFetch = (b) => fetch(`${llmConfig.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${llmConfig.apiKey}`,
    },
    body: JSON.stringify(b),
    signal: AbortSignal.timeout(llmConfig.timeoutMs),
  });
  let res = await doFetch(payload);
  if ((res.status === 400 || res.status === 422) && payload.chat_template_kwargs && !body.response_format) {
    const { chat_template_kwargs, ...rest } = payload;
    res = await doFetch(rest);
  }
  return res;
}

export async function generateBriefJson(facts, context = {}) {
  if (!llmConfigured()) throw new Error('LLM not configured');
  const packet = {
    subject: context.subject ?? null,
    scope: context.scope ?? null,
    facts: facts.map((f) => ({
      id: f.id,
      section: f.section,
      label: f.label,
      formatted: f.formatted,
      unit: f.unit,
      asOf: f.asOf,
      source: f.source,
    })),
  };
  const payload = {
    model: llmConfig.model,
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify(packet) },
    ],
  };
  let res = await callChatCompletion(payload);
  // Some OpenAI-compatible endpoints (including certain NVIDIA NIM models) reject response_format.
  if ((res.status === 400 || res.status === 422) && payload.response_format) {
    const { response_format, ...withoutFormat } = payload;
    res = await callChatCompletion(withoutFormat);
  }
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const json = await res.json();
  const content = json?.choices?.[0]?.message?.content;
  if (!content) throw new Error('LLM returned no content');
  return { candidate: parseContent(content), model: llmConfig.model };
}

const CHAT_SYSTEM_PROMPT = `You are Paper Trader Desk Assistant, a sharp institutional equity trading desk analyst.
Answer the user's question directly, structured cleanly with bold section headers and concise bullet points (- ).
Use ONLY the computed facts provided in Context. Never invent prices, percentages, statistics, or news items.
Highlight what matters cleanly in ~180-220 words max: price/change, trend regime (vs SMA50/SMA200), composite setup, momentum (RSI), key levels (ATR stop, support/resistance), recent headlines/sentiment if present, strategy signal, and portfolio exposure if present.
Never give buy/sell advice or guaranteed targets. End stock/strategy notes with one short informational disclaimer line.`;

export async function generateChatReply(userMessage, contextPacket, history = []) {
  if (!llmConfigured()) throw new Error('LLM not configured');
  const recent = Array.isArray(history)
    ? history.slice(-6).filter((m) => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
        .map((m) => ({ role: m.role, content: m.content.slice(0, 600) }))
    : [];
  const res = await callChatCompletion({
    model: llmConfig.model,
    temperature: 0.2,
    max_tokens: 750,
    messages: [
      { role: 'system', content: `${CHAT_SYSTEM_PROMPT}\nContext:\n${JSON.stringify(contextPacket)}` },
      ...recent,
      { role: 'user', content: String(userMessage).slice(0, 800) },
    ],
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const json = await res.json();
  const content = stripThinking(json?.choices?.[0]?.message?.content);
  if (!content) throw new Error('LLM returned no content');
  return { reply: content, model: llmConfig.model };
}
