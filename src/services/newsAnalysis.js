// Deterministic financial news analysis engine: lexicon sentiment scoring with
// negation/intensity handling, catalyst topic classification, relevance & recency
// weighting, and aggregate stock/portfolio/market news summaries.
// Display-only context: analysis outputs never feed quotes, fills, or backtest scores.

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round3 = (x) => Math.round(x * 1000) / 1000;

const NEGATIONS = new Set([
  'not', 'no', 'never', 'neither', 'nor', 'without', 'hardly', 'barely',
  'fails', 'failed', 'failing', 'misses', 'missed', 'avoids', 'avoided', 'unlikely',
]);

const BOOSTERS = new Set([
  'sharply', 'strongly', 'significantly', 'substantially', 'massive', 'massively',
  'record', 'major', 'heavy', 'heavily', 'steep', 'steeply', 'surging', 'plunging',
]);

// Multi-word financial phrases checked before single-word lexicon terms so domain
// collocations (e.g. "raises guidance" vs "cuts guidance") are scored accurately.
const PHRASE_LEXICON = [
  ['beats earnings expectations', 2.0],
  ['beats expectations', 1.8],
  ['beats estimates', 1.8],
  ['earnings beat', 1.7],
  ['raises guidance', 1.8],
  ['raises full-year guidance', 1.9],
  ['raises outlook', 1.7],
  ['raises target', 1.4],
  ['price target raised', 1.5],
  ['analyst upgrade', 1.6],
  ['upgraded to buy', 1.7],
  ['upgraded to outperform', 1.7],
  ['wins a major contract', 1.6],
  ['share buyback', 1.3],
  ['dividend hike', 1.4],
  ['dividend increase', 1.4],
  ['all-time high', 1.5],
  ['52-week high', 1.3],
  ['regulatory approval', 1.6],
  ['fda approval', 1.7],
  ['strong demand', 1.4],
  ['record revenue', 1.7],
  ['record profit', 1.7],
  ['rate cut', 1.1],
  ['misses earnings expectations', -2.0],
  ['misses expectations', -1.8],
  ['misses estimates', -1.8],
  ['earnings miss', -1.7],
  ['cuts guidance', -1.9],
  ['lowers guidance', -1.8],
  ['cuts outlook', -1.7],
  ['lowers outlook', -1.7],
  ['price target cut', -1.5],
  ['cuts target', -1.4],
  ['analyst downgrade', -1.6],
  ['downgraded to sell', -1.8],
  ['downgraded to underperform', -1.7],
  ['product recall', -1.7],
  ['dividend cut', -1.6],
  ['class action', -1.5],
  ['antitrust probe', -1.7],
  ['regulator probe', -1.7],
  ['sec investigation', -1.7],
  ['sec probe', -1.7],
  ['job cuts', -1.2],
  ['bankruptcy filing', -2.2],
  ['52-week low', -1.4],
  ['supply chain disruption', -1.3],
  ['market sell-off', -1.5],
  ['rate hike', -1.0],
  ['profit warning', -1.8],
];

const POSITIVE_WORDS = new Set([
  'beat', 'beats', 'beating', 'exceed', 'exceeds', 'exceeded', 'surpass', 'surpasses', 'surpassed',
  'surge', 'surges', 'surged', 'rally', 'rallies', 'rallied', 'gain', 'gains', 'gained',
  'upgrade', 'upgrades', 'upgraded', 'outperform', 'outperforms', 'overweight',
  'growth', 'grow', 'grows', 'growing', 'profit', 'profits', 'profitable', 'profitability',
  'record', 'strong', 'stronger', 'strongest', 'robust', 'raise', 'raises', 'raised',
  'boost', 'boosts', 'boosted', 'expand', 'expands', 'expansion', 'win', 'wins', 'won', 'awarded',
  'partnership', 'approval', 'approved', 'breakthrough', 'buyback', 'repurchase',
  'upside', 'bullish', 'rebound', 'rebounds', 'recover', 'recovery', 'momentum',
  'soar', 'soars', 'soared', 'jump', 'jumps', 'jumped', 'accelerate', 'accelerates',
  'innovation', 'innovative', 'optimistic', 'optimism', 'outpace', 'resilient', 'dividend',
]);

const NEGATIVE_WORDS = new Set([
  'miss', 'misses', 'missed', 'missing', 'fall', 'falls', 'fell', 'drop', 'drops', 'dropped',
  'plunge', 'plunges', 'plunged', 'slump', 'slumps', 'slumped', 'tumble', 'tumbles', 'tumbled',
  'decline', 'declines', 'declined', 'downgrade', 'downgrades', 'downgraded',
  'underperform', 'underweight', 'loss', 'losses', 'losing', 'weak', 'weaker', 'weakness',
  'cut', 'cuts', 'cutting', 'lower', 'lowers', 'lowered', 'warn', 'warns', 'warned', 'warning',
  'probe', 'investigation', 'investigated', 'lawsuit', 'sued', 'litigation', 'fine', 'fined', 'penalty',
  'recall', 'recalled', 'delay', 'delays', 'delayed', 'layoff', 'layoffs', 'resign', 'resigns', 'resigned',
  'bankruptcy', 'bankrupt', 'default', 'deficit', 'concern', 'concerns', 'fear', 'fears',
  'bearish', 'headwind', 'headwinds', 'slowdown', 'slowing', 'shrink', 'shrinking', 'contraction',
  'shortfall', 'overvalued', 'selloff', 'crash', 'crashed', 'slash', 'slashed', 'slashes',
  'tariff', 'tariffs', 'sluggish', 'disappoint', 'disappoints', 'disappointing', 'disappointment',
  'volatile', 'turmoil', 'crisis', 'pressure', 'pressures',
]);

const TOPIC_RULES = [
  { topic: 'EARNINGS', keywords: ['earnings', 'eps', 'revenue', 'quarter', 'quarterly', 'q1', 'q2', 'q3', 'q4', 'profit', 'margin', 'margins', 'results', 'sales'] },
  { topic: 'GUIDANCE', keywords: ['guidance', 'outlook', 'forecast', 'forecasts', 'projection', 'full-year', 'expects', 'expectation'] },
  { topic: 'ANALYST_RATING', keywords: ['analyst', 'analysts', 'upgrade', 'upgrades', 'upgraded', 'downgrade', 'downgrades', 'downgraded', 'price target', 'rating', 'outperform', 'overweight', 'underweight', 'coverage'] },
  { topic: 'M&A', keywords: ['acquire', 'acquisition', 'merger', 'merge', 'buyout', 'takeover', 'deal', 'stake', 'bid'] },
  { topic: 'REGULATORY', keywords: ['sec', 'ftc', 'doj', 'antitrust', 'regulator', 'regulators', 'regulatory', 'lawsuit', 'sued', 'probe', 'investigation', 'fda', 'compliance', 'tariff', 'tariffs', 'fine'] },
  { topic: 'PRODUCT', keywords: ['launch', 'launches', 'launched', 'product', 'release', 'ai', 'chip', 'chips', 'model', 'platform', 'recall', 'patent', 'clinical', 'trial', 'contract'] },
  { topic: 'CAPITAL_RETURN', keywords: ['dividend', 'buyback', 'repurchase', 'stock split', 'offering', 'bond', 'debt', 'issuance'] },
  { topic: 'LEADERSHIP', keywords: ['ceo', 'cfo', 'executive', 'board', 'resign', 'resigns', 'appoints', 'appointed', 'successor', 'founder'] },
  { topic: 'MACRO', keywords: ['fed', 'federal reserve', 'interest rate', 'rates', 'inflation', 'cpi', 'jobs', 'payroll', 'gdp', 'treasury', 'recession', 's&p', 'nasdaq', 'dow'] },
];

const STOP_COMPANY_WORDS = new Set(['inc', 'corp', 'corporation', 'co', 'company', 'plc', 'group', 'holdings', 'trust', 'etf', 'ltd', 'the', 'and', 'of']);

function scoreSegment(text, segmentWeight) {
  if (!text) return { pos: 0, neg: 0, signals: [] };
  let remaining = String(text).toLowerCase();
  let pos = 0;
  let neg = 0;
  const signals = [];

  for (const [phrase, weight] of PHRASE_LEXICON) {
    const idx = remaining.indexOf(phrase);
    if (idx === -1) continue;
    const prefixTokens = remaining.slice(0, idx).trim().split(/[^a-z0-9'-]+/).filter(Boolean).slice(-3);
    const negated = prefixTokens.some((t) => NEGATIONS.has(t));
    const boosted = prefixTokens.slice(-2).some((t) => BOOSTERS.has(t));
    const effective = weight * segmentWeight * (negated ? -1 : 1) * (boosted ? 1.35 : 1);
    if (effective > 0) {
      pos += effective;
      signals.push({ term: negated ? `not ${phrase}` : phrase, polarity: 'positive' });
    } else if (effective < 0) {
      neg += Math.abs(effective);
      signals.push({ term: negated ? `not ${phrase}` : phrase, polarity: 'negative' });
    }
    remaining = remaining.slice(0, idx) + ' ' + remaining.slice(idx + phrase.length);
  }

  const tokens = remaining.split(/[^a-z0-9'-]+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    let base = 0;
    if (POSITIVE_WORDS.has(tok)) base = 1;
    else if (NEGATIVE_WORDS.has(tok)) base = -1;
    if (base === 0) continue;

    const window = tokens.slice(Math.max(0, i - 3), i);
    const negated = window.some((t) => NEGATIONS.has(t));
    const boosted = window.slice(-2).some((t) => BOOSTERS.has(t));
    const effective = base * segmentWeight * (negated ? -1 : 1) * (boosted ? 1.35 : 1);
    if (effective > 0) {
      pos += effective;
      signals.push({ term: negated ? `not ${tok}` : tok, polarity: 'positive' });
    } else {
      neg += Math.abs(effective);
      signals.push({ term: negated ? `not ${tok}` : tok, polarity: 'negative' });
    }
  }
  return { pos, neg, signals };
}

export function sentimentLabelFor(score) {
  if (score >= 0.15) return 'BULLISH';
  if (score <= -0.15) return 'BEARISH';
  return 'NEUTRAL';
}

export function classifyTopics(title, snippet = '') {
  const hay = `${title || ''} ${snippet || ''}`.toLowerCase();
  const scored = [];
  for (const rule of TOPIC_RULES) {
    let hits = 0;
    for (const kw of rule.keywords) {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i');
      if (re.test(hay)) hits++;
    }
    if (hits > 0) scored.push({ topic: rule.topic, hits });
  }
  scored.sort((a, b) => b.hits - a.hits);
  return scored.length ? scored.slice(0, 3).map((s) => s.topic) : ['GENERAL'];
}

export function recencyWeight(publishedAt, now = new Date()) {
  if (!publishedAt) return 0.5;
  const ts = Date.parse(publishedAt);
  if (!Number.isFinite(ts)) return 0.5;
  const ageDays = Math.max(0, (now.getTime() - ts) / 86_400_000);
  return clamp(Math.exp(-ageDays / 7), 0.1, 1);
}

export function computeRelevance(item, { ticker = null, companyName = null } = {}) {
  let rel = 0.25;
  const title = String(item.title || '');
  const snippet = String(item.snippet || '');
  const upperTitle = title.toUpperCase();
  const upperSnippet = snippet.toUpperCase();

  if (ticker) {
    const t = ticker.toUpperCase();
    const tRe = new RegExp(`(?:^|[^A-Z0-9.])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^A-Z0-9.])`);
    if (tRe.test(upperTitle)) rel += 0.45;
    else if (tRe.test(upperSnippet)) rel += 0.2;
    if (Array.isArray(item.relatedTickers) && item.relatedTickers.includes(t)) rel += 0.25;
  }

  if (companyName) {
    const tokens = String(companyName)
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOP_COMPANY_WORDS.has(w));
    const lowerTitle = title.toLowerCase();
    const lowerSnippet = snippet.toLowerCase();
    if (tokens.some((w) => lowerTitle.includes(w))) rel += 0.35;
    else if (tokens.some((w) => lowerSnippet.includes(w))) rel += 0.15;
  }

  if (Number.isFinite(item.score)) rel += 0.15 * clamp(item.score, 0, 1);
  return round3(clamp(rel, 0.1, 1));
}

export function analyzeArticle(item, context = {}) {
  const titleRes = scoreSegment(item.title, 1.5);
  const snipRes = scoreSegment(item.snippet, 1.0);
  const pos = titleRes.pos + snipRes.pos;
  const neg = titleRes.neg + snipRes.neg;
  const total = pos + neg;
  const rawScore = total > 0 ? (pos - neg) / (total + 2) : 0;
  const score = round3(clamp(rawScore, -1, 1));
  const label = sentimentLabelFor(score);

  const seenSig = new Set();
  const signals = [];
  for (const s of [...titleRes.signals, ...snipRes.signals]) {
    const key = `${s.polarity}:${s.term}`;
    if (seenSig.has(key)) continue;
    seenSig.add(key);
    signals.push(s);
    if (signals.length >= 6) break;
  }

  const confidence = total > 0
    ? round3(clamp(signals.length * 0.2 + (item.snippet ? 0.15 : 0), 0.15, 0.95))
    : 0.2;

  const topics = classifyTopics(item.title, item.snippet);
  const relevance = computeRelevance(item, context);

  return {
    ...item,
    sentiment: { score, label, confidence, signals },
    topics,
    relevance,
  };
}

export function analyzeNewsSet(items, { subject = null, subjectType = 'STOCK', companyName = null, now = new Date() } = {}) {
  const analyzed = (items || []).map((it) => (it.sentiment && Array.isArray(it.topics)
    ? it
    : analyzeArticle(it, { ticker: subjectType === 'STOCK' ? subject : it.ticker, companyName })));

  if (!analyzed.length) {
    return {
      subject,
      subjectType,
      totalItems: 0,
      sentiment: { score: 0, label: 'NEUTRAL', bullish: 0, bearish: 0, neutral: 0, confidence: 0 },
      themes: [],
      sources: [],
      providers: {},
      catalysts: { topBullish: [], topBearish: [] },
      dateRange: { oldest: null, newest: null },
      summary: subject ? `No recent headlines were gathered for ${subject}.` : 'No recent headlines were gathered.',
      caveats: ['No headlines available for analysis.'],
    };
  }

  let weightedSum = 0;
  let weightTotal = 0;
  let bullish = 0;
  let bearish = 0;
  let neutral = 0;
  const themeMap = new Map();
  const sourceMap = new Map();
  const providers = {};
  const dates = [];

  for (const it of analyzed) {
    const s = it.sentiment?.score ?? 0;
    const lbl = it.sentiment?.label || sentimentLabelFor(s);
    if (lbl === 'BULLISH') bullish++;
    else if (lbl === 'BEARISH') bearish++;
    else neutral++;

    const w = recencyWeight(it.publishedAt, now) * (0.5 + 0.5 * (it.relevance ?? 0.5));
    weightedSum += s * w;
    weightTotal += w;

    for (const topic of it.topics?.length ? it.topics : ['GENERAL']) {
      const entry = themeMap.get(topic) || { topic, count: 0, scoreSum: 0 };
      entry.count++;
      entry.scoreSum += s;
      themeMap.set(topic, entry);
    }

    const pub = it.publisher || hostOf(it.url) || 'Unknown';
    sourceMap.set(pub, (sourceMap.get(pub) || 0) + 1);
    const prov = it.provider || 'unknown';
    providers[prov] = (providers[prov] || 0) + 1;

    if (it.publishedAt && Number.isFinite(Date.parse(it.publishedAt))) {
      dates.push(new Date(it.publishedAt).toISOString());
    }
  }

  const avgScore = round3(weightTotal > 0 ? weightedSum / weightTotal : 0);
  const overallLabel = bullish > 0 && bearish > 0 && Math.abs(avgScore) < 0.15 && bullish + bearish >= 2
    ? 'MIXED'
    : sentimentLabelFor(avgScore);

  const agreement = analyzed.length > 0
    ? Math.max(bullish, bearish, neutral) / analyzed.length
    : 0;
  const confidence = round3(clamp((Math.min(analyzed.length, 6) / 6) * 0.5 + agreement * 0.5, 0.1, 0.95));

  const themes = [...themeMap.values()]
    .map((t) => {
      const avg = round3(t.scoreSum / t.count);
      return { topic: t.topic, count: t.count, avgSentiment: avg, label: sentimentLabelFor(avg) };
    })
    .sort((a, b) => b.count - a.count || Math.abs(b.avgSentiment) - Math.abs(a.avgSentiment));

  const sources = [...sourceMap.entries()]
    .map(([publisher, count]) => ({ publisher, count }))
    .sort((a, b) => b.count - a.count || a.publisher.localeCompare(b.publisher));

  const toHighlight = (it) => ({
    title: it.title,
    url: it.url,
    ticker: it.ticker ?? subject ?? null,
    publisher: it.publisher || hostOf(it.url),
    publishedAt: it.publishedAt ?? null,
    score: it.sentiment.score,
    label: it.sentiment.label,
    topics: it.topics,
  });

  const topBullish = analyzed
    .filter((it) => it.sentiment.score > 0)
    .sort((a, b) => b.sentiment.score - a.sentiment.score)
    .slice(0, 3)
    .map(toHighlight);

  const topBearish = analyzed
    .filter((it) => it.sentiment.score < 0)
    .sort((a, b) => a.sentiment.score - b.sentiment.score)
    .slice(0, 3)
    .map(toHighlight);

  dates.sort();
  const dateRange = { oldest: dates[0] ?? null, newest: dates.at(-1) ?? null };

  const caveats = ['News sentiment is derived from headline/snippet text for context only; it never affects quotes, fills, or scores.'];
  if (analyzed.length < 3) caveats.push(`Small sample (${analyzed.length} headline${analyzed.length === 1 ? '' : 's'}); aggregate sentiment may shift with more coverage.`);
  if (dateRange.newest && now.getTime() - Date.parse(dateRange.newest) > 7 * 86_400_000) {
    caveats.push('Latest gathered headline is more than 7 days old.');
  }
  if (!dates.length) caveats.push('Publication timestamps were missing from the provider response.');

  const topicList = themes.slice(0, 3).map((t) => t.topic.toLowerCase().replace('_', ' '));
  const labelWord = overallLabel.toLowerCase();
  const subjectLabel = subject || 'the selection';
  const summary = `Analyzed ${analyzed.length} headline${analyzed.length === 1 ? '' : 's'} for ${subjectLabel} across ${sources.length} source${sources.length === 1 ? '' : 's'}. ` +
    `Weighted sentiment is ${labelWord} (${avgScore >= 0 ? '+' : ''}${avgScore.toFixed(2)}: ${bullish} bullish, ${bearish} bearish, ${neutral} neutral). ` +
    (topicList.length ? `Primary themes: ${topicList.join(', ')}.` : '');

  return {
    subject,
    subjectType,
    totalItems: analyzed.length,
    sentiment: {
      score: avgScore,
      label: overallLabel,
      bullish,
      bearish,
      neutral,
      confidence,
    },
    themes,
    sources,
    providers,
    catalysts: { topBullish, topBearish },
    dateRange,
    summary,
    caveats,
  };
}

export function analyzePortfolioNews(perTickerResults, { portfolioId, portfolioName = null, now = new Date() } = {}) {
  const allItems = [];
  const byTicker = [];

  for (const res of perTickerResults) {
    const items = (res.items || []).map((it) => ({ ...it, ticker: res.ticker }));
    allItems.push(...items);
    const analysis = res.analysis || analyzeNewsSet(items, { subject: res.ticker, subjectType: 'STOCK', now });
    byTicker.push({
      ticker: res.ticker,
      available: res.available,
      count: items.length,
      sentimentScore: analysis.sentiment.score,
      sentimentLabel: analysis.sentiment.label,
      topTopic: analysis.themes[0]?.topic || null,
      latestTitle: items[0]?.title || null,
      cached: Boolean(res.cached),
    });
  }

  byTicker.sort((a, b) => Math.abs(b.sentimentScore) - Math.abs(a.sentimentScore) || b.count - a.count);
  const aggregate = analyzeNewsSet(allItems, {
    subject: portfolioName || `Portfolio #${portfolioId}`,
    subjectType: 'PORTFOLIO',
    now,
  });

  return {
    portfolioId,
    portfolioName,
    tickersCovered: perTickerResults.length,
    byTicker,
    items: allItems.sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0)),
    analysis: aggregate,
  };
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}
