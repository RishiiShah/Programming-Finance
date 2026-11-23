// Optional OpenAI-compatible client for the grounded analyst brief. The key stays on
// the server. A timeout or any transport/shape error is thrown to the caller, which
// falls back to the deterministic template.
import { BANNED_PHRASES } from './verify.js';

export const llmConfig = {
  baseUrl: (process.env.AI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
  apiKey: process.env.AI_API_KEY || '',
  model: process.env.AI_MODEL || 'gpt-4o-mini',
  timeoutMs: Number(process.env.AI_TIMEOUT_MS || 20_000),
};

export const llmConfigured = () => Boolean(llmConfig.apiKey);

const SYSTEM_PROMPT = `You are a financial research narrator.
You explain facts that the application has already computed. You never invent a number.
Rules:
- Write no digits, no percent signs and no dollar signs in any field.
- Cite only the fact IDs supplied. Every insight and risk must cite at least one.
- Do not give advice, price targets or predictions.
- Never use these phrases: ${BANNED_PHRASES.join(', ')}.
Return only JSON with this shape:
{"headline":"...","summary":"...","insights":[{"factIds":["id"],"text":"..."}],"risks":[{"factIds":["id"],"text":"..."}],"dataCaveats":["..."]}`;

function parseContent(content) {
  const raw = String(content || '').trim();
  const cleaned = raw.startsWith('```') ? raw.replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim() : raw;
  return JSON.parse(cleaned);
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
  const res = await fetch(`${llmConfig.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${llmConfig.apiKey}`,
    },
    body: JSON.stringify({
      model: llmConfig.model,
      temperature: 0,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(packet) },
      ],
    }),
    signal: AbortSignal.timeout(llmConfig.timeoutMs),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const json = await res.json();
  const content = json?.choices?.[0]?.message?.content;
  if (!content) throw new Error('LLM returned no content');
  return { candidate: parseContent(content), model: llmConfig.model };
}
