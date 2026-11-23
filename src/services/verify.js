// Verifier for the grounded AI brief (Report #2, 8.4). The model may describe only
// facts it was given; it never writes numbers, percentages or dollar amounts.
export const BANNED_PHRASES = [
  'price target',
  'guaranteed',
  'will rise',
  'will fall',
  'buy now',
  'sell now',
  'recommend buying',
  'recommend selling',
];

export const LIMITS = {
  headline: 90,
  summary: 400,
  insight: 240,
  risk: 240,
  caveat: 160,
  maxInsights: 6,
  maxRisks: 4,
  maxCaveats: 6,
  maxDropRatio: 0.2,
};

const hasDigitOrMoney = (s) => /[0-9%$]/.test(s);
const badPhrase = (s) => BANNED_PHRASES.find((p) => s.toLowerCase().includes(p));

function textCheck(value, max) {
  if (typeof value !== 'string') return { ok: false, reason: 'not a string' };
  const text = value.trim();
  if (!text) return { ok: false, reason: 'empty' };
  if (text.length > max) return { ok: false, reason: `longer than ${max} characters` };
  if (hasDigitOrMoney(text)) return { ok: false, reason: 'contains a digit, percent sign or dollar sign' };
  const banned = badPhrase(text);
  if (banned) return { ok: false, reason: `banned phrase "${banned}"` };
  return { ok: true, text };
}

function cited(value, ids) {
  if (!Array.isArray(value) || value.length === 0) return { ok: false, reason: 'no fact IDs' };
  const unknown = value.filter((id) => !ids.has(id));
  if (unknown.length) return { ok: false, reason: `unknown fact ID(s): ${unknown.join(', ')}` };
  if (value.length > 4) return { ok: false, reason: 'more than 4 fact IDs' };
  return { ok: true, factIds: [...new Set(value)] };
}

// Returns { ok, verified, dropped, reasons, brief }. `ok:false` means the whole
// candidate is unusable; the caller then falls back to the deterministic template.
export function verifyBrief(candidate, facts) {
  const ids = new Set((facts || []).map((f) => f.id));
  const reasons = [];
  if (!candidate || typeof candidate !== 'object') {
    return { ok: false, verified: false, dropped: 0, reasons: ['not an object'], brief: null };
  }

  const headline = textCheck(candidate.headline, LIMITS.headline);
  if (!headline.ok) reasons.push(`headline: ${headline.reason}`);
  const summary = textCheck(candidate.summary, LIMITS.summary);
  if (!summary.ok) reasons.push(`summary: ${summary.reason}`);
  if (!headline.ok || !summary.ok) {
    return { ok: false, verified: false, dropped: 0, reasons, brief: null };
  }

  let dropped = 0;
  let total = 0;
  const clean = (items, max, maxItems, kind) => {
    const list = Array.isArray(items) ? items.slice(0, maxItems) : [];
    total += Array.isArray(items) ? items.length : 0;
    const out = [];
    for (const item of list) {
      const t = textCheck(item?.text, max);
      const c = cited(item?.factIds, ids);
      if (!t.ok || !c.ok) {
        dropped++;
        reasons.push(`${kind}: ${!t.ok ? t.reason : c.reason}`);
        continue;
      }
      out.push({ factIds: c.factIds, text: t.text });
    }
    if (Array.isArray(items) && items.length > maxItems) dropped += items.length - maxItems;
    return out;
  };

  const insights = clean(candidate.insights, LIMITS.insight, LIMITS.maxInsights, 'insight');
  const risks = clean(candidate.risks, LIMITS.risk, LIMITS.maxRisks, 'risk');

  const caveats = [];
  const rawCaveats = Array.isArray(candidate.dataCaveats) ? candidate.dataCaveats.slice(0, LIMITS.maxCaveats) : [];
  total += Array.isArray(candidate.dataCaveats) ? candidate.dataCaveats.length : 0;
  for (const c of rawCaveats) {
    const t = textCheck(c, LIMITS.caveat);
    if (t.ok) caveats.push(t.text);
    else {
      dropped++;
      reasons.push(`caveat: ${t.reason}`);
    }
  }
  if (Array.isArray(candidate.dataCaveats) && candidate.dataCaveats.length > LIMITS.maxCaveats) {
    dropped += candidate.dataCaveats.length - LIMITS.maxCaveats;
  }

  const dropRatio = total > 0 ? dropped / total : 0;
  const ok = insights.length > 0 && dropRatio <= LIMITS.maxDropRatio;
  if (!ok && insights.length === 0) reasons.push('no valid insight remains');
  if (!ok && dropRatio > LIMITS.maxDropRatio) reasons.push(`dropped ${dropped} of ${total} entries`);

  return {
    ok,
    verified: ok && dropped === 0,
    dropped,
    dropRatio,
    reasons,
    brief: ok
      ? { headline: headline.text, summary: summary.text, insights, risks, dataCaveats: caveats }
      : null,
  };
}
