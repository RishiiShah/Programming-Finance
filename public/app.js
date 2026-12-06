// Single-page client for the paper-trading server. Plain ES modules, no build step.
const $ = (sel, root = document) => root.querySelector(sel);
const main = $('#main');

const state = {
  investors: [],
  investorId: Number(localStorage.getItem('investorId')) || null,
  portfolios: [],
  portfolioId: Number(localStorage.getItem('portfolioId')) || null,
  charts: [],
  timers: [],
  prefill: null,
  chartInterval: 'DAILY',
  newsEnabled: false,
};

// Daily bars are dense, so show fewer years; weekly/monthly bars need a longer window.
const chartYears = () => ({ DAILY: 3, WEEKLY: 5, MONTHLY: 10 }[state.chartInterval] ?? 3);

// ---------- helpers ----------
async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 422) throw new Error(data.error || `HTTP ${res.status}`);
  if (res.status === 422 && data.error) throw new Error(data.error);
  return data;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const usd = (v) => (v == null ? '—' : v.toLocaleString('en-US', { style: 'currency', currency: 'USD' }));
const pct = (v, d = 1) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`);
const signCls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const pill = (s) => `<span class="pill ${esc(s)}">${esc(s)}</span>`;
const num = (v, d = 2) => (v == null ? '—' : v.toFixed(d));
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
// Chart series colors come from the theme (--s1 … --s10), so they follow light/dark.
const sc = (n) => css(`--s${n}`);
const seriesPalette = () => Array.from({ length: 10 }, (_, i) => sc(i + 1));
Chart.defaults.font.family = "'Schibsted Grotesk', 'Helvetica Neue', Arial, sans-serif";
Chart.defaults.font.size = 12;

function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast show${isErr ? ' err' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.className = 'toast'), 3800);
}

async function busy(btn, fn) {
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner"></span>${label}`;
  try {
    return await fn();
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.innerHTML = label;
  }
}

function chart(canvas, config) {
  const c = new Chart(canvas, config);
  state.charts.push(c);
  return c;
}

function baseChartOptions(extra = {}) {
  const ink = css('--ink-3');
  const line = css('--line');
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: { legend: { labels: { color: ink, boxWidth: 12, font: { family: css('--sans') } } } },
    scales: {
      x: { ticks: { color: ink, maxTicksLimit: 8, maxRotation: 0 }, grid: { display: false } },
      y: { ticks: { color: ink }, grid: { color: line } },
    },
    ...extra,
  };
}

const currentInvestor = () => state.investors.find((i) => i.investor_id === state.investorId);
const currentPortfolio = () => state.portfolios.find((p) => p.portfolio_id === state.portfolioId);

function needPortfolio() {
  if (currentPortfolio()) return false;
  main.innerHTML = `<h1>No portfolio selected</h1><p class="lede">Register an investor and create a portfolio first.</p><a href="#setup"><button>Go to setup</button></a>`;
  return true;
}

// ---------- context selectors ----------
async function loadInvestors() {
  state.investors = await api('/investors');
  if (!state.investors.some((i) => i.investor_id === state.investorId)) state.investorId = state.investors[0]?.investor_id ?? null;
  $('#investorSelect').innerHTML = state.investors.length
    ? state.investors.map((i) => `<option value="${i.investor_id}" ${i.investor_id === state.investorId ? 'selected' : ''}>${esc(i.name)} · ${i.risk_tolerance}</option>`).join('')
    : '<option>—</option>';
  await loadPortfolios();
}

async function loadPortfolios() {
  state.portfolios = state.investorId ? await api(`/investors/${state.investorId}/portfolios`) : [];
  if (!state.portfolios.some((p) => p.portfolio_id === state.portfolioId)) state.portfolioId = state.portfolios[0]?.portfolio_id ?? null;
  $('#portfolioSelect').innerHTML = state.portfolios.length
    ? state.portfolios.map((p) => `<option value="${p.portfolio_id}" ${p.portfolio_id === state.portfolioId ? 'selected' : ''}>${esc(p.name)} · ${p.horizon_years}y</option>`).join('')
    : '<option>—</option>';
  localStorage.setItem('investorId', state.investorId ?? '');
  localStorage.setItem('portfolioId', state.portfolioId ?? '');
}

$('#investorSelect').addEventListener('change', async (e) => {
  state.investorId = Number(e.target.value);
  await loadPortfolios();
  render();
});
$('#portfolioSelect').addEventListener('change', (e) => {
  state.portfolioId = Number(e.target.value);
  localStorage.setItem('portfolioId', state.portfolioId);
  render();
});

// ---------- views ----------
const views = {};

views.setup = async () => {
  main.innerHTML = `
    <h1>Setup</h1>
    <p class="lede">Register investors (UC-1) and create portfolios with a 1, 2 or 5-year horizon (UC-2). Register at least two investors to see basket aggregation.</p>
    <div class="grid two">
      <section class="card">
        <h2>Register investor</h2>
        <form class="inline" id="invForm">
          <label class="field">Name<input name="name" required placeholder="e.g. Om" /></label>
          <label class="field">Risk tolerance
            <select name="riskTolerance"><option>LOW</option><option selected>MEDIUM</option><option>HIGH</option></select>
          </label>
          <button>Register</button>
        </form>
        <div class="table-wrap" style="margin-top:16px">
          <table><thead><tr><th>ID</th><th>Name</th><th>Risk tolerance</th></tr></thead>
          <tbody>${state.investors.map((i) => `
            <tr><td class="mono">#${i.investor_id}</td><td>${esc(i.name)}</td>
            <td><select data-risk="${i.investor_id}">${['LOW', 'MEDIUM', 'HIGH'].map((l) => `<option ${l === i.risk_tolerance ? 'selected' : ''}>${l}</option>`).join('')}</select></td></tr>`).join('') || '<tr><td colspan="3" class="muted">No investors yet</td></tr>'}
          </tbody></table>
        </div>
      </section>
      <section class="card">
        <h2>Create portfolio ${currentInvestor() ? `for ${esc(currentInvestor().name)}` : ''}</h2>
        <form class="inline" id="pfForm">
          <label class="field">Name<input name="name" placeholder="Retirement sandbox" /></label>
          <label class="field">Starting cash ($)<input name="cash" type="number" min="1" step="0.01" value="100000" required /></label>
          <label class="field">Horizon
            <select name="horizonYears"><option value="1">1 year</option><option value="2" selected>2 years</option><option value="5">5 years</option></select>
          </label>
          <button ${state.investorId ? '' : 'disabled'}>Create</button>
        </form>
        <div class="table-wrap" style="margin-top:16px">
          <table><thead><tr><th>ID</th><th>Name</th><th>Horizon</th><th class="num">Cash</th></tr></thead>
          <tbody>${state.portfolios.map((p) => `<tr><td class="mono">#${p.portfolio_id}</td><td>${esc(p.name)}</td><td>${p.horizon_years}y</td><td class="num">${usd(p.cash_cents / 100)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No portfolios for this investor</td></tr>'}
          </tbody></table>
        </div>
      </section>
    </div>`;

  $('#invForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const inv = await api('/investors', { method: 'POST', body: f });
      state.investorId = inv.investor_id;
      await loadInvestors();
      toast(`Registered ${inv.name}`);
      render();
    } catch (err) { toast(err.message, true); }
  });
  $('#pfForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const p = await api('/portfolios', { method: 'POST', body: { ...f, investorId: state.investorId } });
      state.portfolioId = p.portfolio_id;
      await loadPortfolios();
      toast(`Portfolio "${p.name}" created`);
      render();
    } catch (err) { toast(err.message, true); }
  });
  main.querySelectorAll('[data-risk]').forEach((sel) =>
    sel.addEventListener('change', async () => {
      try {
        await api(`/investors/${sel.dataset.risk}`, { method: 'PATCH', body: { riskTolerance: sel.value } });
        await loadInvestors();
        toast('Risk tolerance updated');
      } catch (err) { toast(err.message, true); }
    }),
  );
};

// Shared dashboard renderers: the 5-second live loop updates these in place instead of
// re-rendering the whole view, so charts and scroll position survive every tick.
function quoteSummary(s) {
  const okQuotes = s.holdings.filter((h) => h.quoteStatus === 'OK').length;
  const quoteTimes = s.holdings.map((h) => Date.parse(h.quoteAsOf)).filter(Number.isFinite);
  const oldestH = quoteTimes.length ? Math.max(0, Math.round((Date.now() - Math.min(...quoteTimes)) / 3_600_000)) : null;
  if (!s.holdings.length) return 'no holdings yet';
  const sources = s.dataSources.includes('simulated')
    ? 'simulated order flow'
    : s.dataSources.length ? `source ${s.dataSources.join(' + ')}` : 'cached prices';
  return `${okQuotes}/${s.holdings.length} quotes OK${oldestH != null ? ` · oldest ${oldestH}h` : ''} · ${sources}`;
}

function holdingsRows(holdings) {
  return holdings.map((h) => `<tr>
    <td><strong>${esc(h.ticker)}</strong> <span class="${signCls(h.unrealizedPnl)}">${h.quoteStatus !== 'OK' ? 'UNPRICED / STALE' : h.unrealizedPnl > 0 ? 'WINNER' : h.unrealizedPnl < 0 ? 'LOSER' : 'FLAT'}</span><div class="muted" style="font-size:11px;white-space:normal;max-width:120px">${esc(h.sector ?? '')}</div></td>
    <td class="num">${h.shares}${h.reservedShares ? ` <span class="muted">(${h.reservedShares} res.)</span>` : ''}</td>
    <td class="num">${usd(h.avgCost)}</td>
    <td class="num">${usd(h.lastPrice)}${h.changePct != null ? `<div class="muted ${signCls(h.changePct)}" style="font-size:11px">${pct(h.changePct, 2)}</div>` : ''}</td>
    <td class="num">${usd(h.marketValue)}</td>
    <td class="num ${signCls(h.unrealizedPnl)}">${usd(h.unrealizedPnl)}</td>
    <td>${h.source === 'simulated' ? '<span class="pill SIM">SIM</span>' : pill(h.quoteStatus)}${h.marketState ? `<div class="muted">${esc(h.marketState)}</div>` : ''}</td></tr>`).join('');
}

function holdingsSection(holdings) {
  return holdings.length ? `<div class="table-wrap"><table>
    <thead><tr><th>Ticker</th><th class="num">Shares</th><th class="num">Avg cost</th><th class="num">Last</th><th class="num">Value</th><th class="num">Unrealized</th><th>Quote</th></tr></thead>
    <tbody id="holdingsBody">${holdingsRows(holdings)}</tbody></table></div>`
    : '<div class="empty">No positions yet. Try <a href="#suggestions">Suggestions</a> or <a href="#trade">Trade</a>.</div>';
}

function equityLabelFor(hist) {
  const span = hist.length > 1 ? Date.parse(hist.at(-1).at) - Date.parse(hist[0].at) : 0;
  return (iso) => {
    const d = new Date(iso);
    if (span > 86_400_000) return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const opts = { hour: '2-digit', minute: '2-digit' };
    if (span <= 600_000) opts.second = '2-digit';
    return d.toLocaleTimeString([], opts);
  };
}

function renderMovers(live) {
  const el = $('#liveMovers');
  const meta = $('#liveUpdated');
  if (!el) return;
  if (!live?.enabled) {
    el.innerHTML = '<div class="empty">Market simulation is off. Quotes come from the cached daily close.</div>';
    if (meta) meta.textContent = 'simulation off';
    return;
  }
  const pr = live.practice;
  if (meta) {
    meta.textContent = pr
      ? `simulated day ${pr.simDay} · 1 day ≈ ${Math.round(pr.secondsPerDay)}s · ${live.updatedAt ? new Date(live.updatedAt).toLocaleTimeString() : 'waiting'}`
      : `tick ${(live.tickMs / 1000).toFixed(0)}s · ${live.updatedAt ? new Date(live.updatedAt).toLocaleTimeString() : 'waiting'}`;
  }
  const moodEl = $('#liveMood');
  if (moodEl) {
    moodEl.hidden = !pr;
    if (pr) moodEl.innerHTML = `<span class="mood ${esc(pr.mood)}">${esc(pr.moodLabel)}</span> <span class="muted">${esc(pr.moodNote)} Since day ${pr.moodSinceDay}.</span>`;
  }
  const newsEl = $('#liveNews');
  if (newsEl) {
    newsEl.hidden = !pr;
    if (pr) {
      newsEl.innerHTML = `<h3>Market news <span class="muted">(simulated)</span></h3>` + (pr.events.length
        ? `<ul class="sim-news">${pr.events.map((e) => `<li>
            <span class="muted mono">Day ${e.simDay}</span>
            <span>${esc(e.headline)}</span>
            ${e.kind === 'MOOD' ? '<span class="pill">MOOD</span>' : `<span class="mono ${signCls(e.move)}">${pct(e.move, 1)}${e.kind === 'SHOCK' ? ' all stocks' : ''}</span>`}
          </li>`).join('')}</ul>`
        : '<div class="empty">No news yet. Company news, market shocks and mood changes appear here as they happen.</div>');
    }
  }
  el.innerHTML = (live.quotes || []).map((q) => `<div class="mover">
    <div class="t">${esc(q.ticker)}<span class="muted"> ${esc(q.companyName ?? '')}</span></div>
    <div class="p ${signCls(q.changePct)}">${usd(q.price)} <span>${pct(q.changePct, 2)}</span></div>
    ${live.source === 'yahoo-live' ? `<div class="muted">${esc(q.marketState)} · ${esc(q.status)} · price as of ${esc(new Date(q.asOf).toLocaleString())}</div>` : ''}
  </div>`).join('') || '<div class="empty">No simulated quotes yet.</div>';
}

function dashboardRiskCard(r) {
  if (!r) return '<section class="card"><h2>Portfolio risk</h2><div class="empty">Risk metrics unavailable.</div></section>';
  if (!r.available) {
    return `<section class="card"><h2>Portfolio risk</h2>
      <p class="note" style="margin-top:0">${esc(r.note ?? 'Risk metrics need more overlapping price history.')}</p>
      <dl class="facts">
        <dt>Positions</dt><dd>${r.positions}</dd>
        <dt>Total equity</dt><dd>${usd(r.totalEquity)}</dd>
      </dl>
      <p class="note">Metrics appear once the current holdings share enough daily observations. <a href="#research">Open Research</a> for single-stock analytics.</p>
    </section>`;
  }
  const heatClass = r.heat.warning ? 'neg' : '';
  return `<section class="card">
    <h2>Portfolio risk <span class="muted" style="font-size:12px;font-weight:400">vs ${esc(r.benchmark)}</span></h2>
    <div class="grid kpis risk-kpis">
      <div class="kpi"><div class="label">Beta</div><div class="value">${num(r.beta)}</div></div>
      <div class="kpi"><div class="label">Annual volatility</div><div class="value">${r.volatility == null ? '—' : (r.volatility * 100).toFixed(1) + '%'}</div></div>
      <div class="kpi"><div class="label">Sharpe</div><div class="value">${num(r.sharpe)}</div></div>
      <div class="kpi"><div class="label">Max drawdown</div><div class="value neg">${pct(r.maxDrawdown)}</div></div>
    </div>
    <dl class="facts">
      <dt>Daily VaR 95%</dt><dd>${pct(r.var95)}</dd>
      <dt>Daily CVaR 95%</dt><dd>${pct(r.cvar95)}</dd>
      <dt>Portfolio heat</dt><dd class="${heatClass}">${pct(r.heat.value)}${r.heat.warning ? ' · above warning line' : ''}</dd>
      <dt>Stress test (${esc(r.benchmark)} −10%)</dt><dd class="neg">${usd(r.stressTest.estimatedLoss)}</dd>
      <dt>Benchmark return</dt><dd class="${signCls(r.benchmarkReturn)}">${pct(r.benchmarkReturn)}</dd>
      <dt>Portfolio return (window)</dt><dd class="${signCls(r.portfolioReturn)}">${pct(r.portfolioReturn)}</dd>
      <dt>Concentration (HHI)</dt><dd>${num(r.concentration.hhi, 3)} · ${num(r.concentration.effectiveN, 1)} effective positions</dd>
      <dt>Window</dt><dd>${esc(r.from ?? '—')} → ${esc(r.to ?? '—')} · ${r.observations} observations</dd>
    </dl>
    ${r.note ? `<p class="note">${esc(r.note)}</p>` : ''}
    <p class="note" style="margin-bottom:0">Risk is computed from the current holdings marked over common price dates. <a href="#research">Open Research →</a></p>
  </section>`;
}

function dashboardRegimeCard(o) {
  if (!o) return '<section class="card"><h2>Market regime</h2><div class="empty">Market overview unavailable.</div></section>';
  const label = o.regime.replace('-', ' ');
  const strongest = o.sectors.slice(0, 3).filter((s) => s.relativeStrength != null);
  return `<section class="card">
    <h2>Market regime <span class="muted" style="font-size:12px;font-weight:400">${o.evaluated}/${o.universeSize} evaluated</span></h2>
    <div class="regime-banner ${esc(o.regime)}">
      <strong>${esc(label)}</strong>
      <span>${(o.breadth50 * 100).toFixed(0)}% above SMA 50 · ${(o.breadth200 * 100).toFixed(0)}% above SMA 200</span>
    </div>
    <dl class="facts">
      <dt>Advancers / decliners</dt><dd>${o.advancers} / ${o.decliners}</dd>
      <dt>Average RSI 14</dt><dd>${num(o.avgRsi, 1)}</dd>
      <dt>Overbought / oversold</dt><dd>${o.pctRsiOver70 == null ? '—' : (o.pctRsiOver70 * 100).toFixed(0) + '%'} / ${o.pctRsiUnder30 == null ? '—' : (o.pctRsiUnder30 * 100).toFixed(0) + '%'}</dd>
      <dt>${esc(o.benchmark.ticker)} 3-month return</dt><dd class="${signCls(o.benchmark.return63)}">${pct(o.benchmark.return63)}</dd>
      <dt>Strongest sectors</dt><dd>${strongest.map((s) => `${esc(s.sector)} <span class="${signCls(s.relativeStrength)}">${pct(s.relativeStrength)}</span>`).join(' · ') || '—'}</dd>
    </dl>
    <p class="note" style="margin-bottom:0">Breadth counts the cached universe; sector strength is the sector's 3-month return minus the benchmark's. ${o.skipped.length ? `${o.skipped.length} ticker(s) skipped for insufficient data.` : ''}</p>
  </section>`;
}

// Briefly tints a figure green or red when its value goes up or down, so a live update
// shows what changed and in which direction.
const lastFigures = new Map();
function flashFigure(el, value) {
  const prev = lastFigures.get(el.id);
  lastFigures.set(el.id, value);
  if (prev == null || value == null || prev === value) return;
  el.classList.remove('flash-up', 'flash-down');
  void el.offsetWidth;
  el.classList.add(value > prev ? 'flash-up' : 'flash-down');
  setTimeout(() => el.classList.remove('flash-up', 'flash-down'), 700);
}

function updateDashboardKpis(s, hist) {
  const text = (id, value) => { const el = document.getElementById(id); if (el) el.textContent = value; };
  const clsText = (id, value, cls) => { const el = document.getElementById(id); if (el) { el.textContent = value; el.className = cls; } };
  text('kpiEquity', usd(s.totalEquity));
  clsText('kpiReturn', pct(s.totalReturn, 2), `sub ${signCls(s.totalReturn)}`);
  text('kpiAvailable', usd(s.availableCash));
  text('kpiReserved', `${usd(s.reservedCash)} reserved`);
  text('kpiMarketValue', usd(s.marketValue));
  text('kpiPositions', `${s.holdings.length} position${s.holdings.length === 1 ? '' : 's'}${s.unpricedHoldings ? ` · ${s.unpricedHoldings} NO_DATA` : ''}`);
  clsText('kpiUnrealized', usd(s.unrealizedPnl), `value ${signCls(s.unrealizedPnl)}`);
  clsText('kpiRealized', usd(s.realizedPnl), `value ${signCls(s.realizedPnl)}`);
  text('kpiQuoteLine', `Prices: ${quoteSummary(s)} · equity history: ${hist.length} point(s)`);
  text('performanceNotice', s.performance.summary);
  // After the text updates, since clsText resets class names.
  for (const [id, v] of [['kpiEquity', s.totalEquity], ['kpiMarketValue', s.marketValue], ['kpiUnrealized', s.unrealizedPnl], ['kpiAvailable', s.availableCash]]) {
    const el = document.getElementById(id);
    if (el) flashFigure(el, Math.round(v * 100));
  }
}

// The equity line turns red while the portfolio is below its starting cash.
const equityColors = (equity, initial) => equity < initial
  ? { borderColor: css('--neg'), backgroundColor: css('--sell-bg'), pointBackgroundColor: css('--neg'), pointBorderColor: css('--neg') }
  : { borderColor: css('--accent'), backgroundColor: css('--accent-soft'), pointBackgroundColor: css('--accent'), pointBorderColor: css('--accent') };

function updateDashboardCharts(s, hist) {
  const eq = state.dash?.equityChart;
  if (eq) {
    const label = equityLabelFor(hist);
    eq.data.labels = hist.map((p) => label(p.at));
    eq.data.datasets[0].data = hist.map((p) => p.equity);
    eq.data.datasets[1].data = hist.map(() => s.initialCash);
    Object.assign(eq.data.datasets[0], equityColors(s.totalEquity, s.initialCash));
    eq.update('none');
  }
  const alloc = state.dash?.allocChart;
  if (alloc) {
    const palette = seriesPalette();
    const labels = ['Cash', ...s.holdings.map((h) => h.ticker)];
    alloc.data.labels = labels;
    alloc.data.datasets[0].data = [s.cash, ...s.holdings.map((h) => h.marketValue ?? 0)];
    alloc.data.datasets[0].backgroundColor = [css('--ink-3'), ...labels.slice(1).map((_, i) => palette[i % palette.length])];
    alloc.update('none');
  }
}

views.dashboard = async () => {
  if (needPortfolio()) return;
  lastFigures.clear();
  const [s, orders, hist, live, portfolioRisk, overview] = await Promise.all([
    api(`/portfolios/${state.portfolioId}?announce=1`),
    api(`/portfolios/${state.portfolioId}/orders`),
    api(`/portfolios/${state.portfolioId}/history?limit=300`),
    api('/market/live?limit=6').catch(() => ({ enabled: false, quotes: [] })),
    api(`/portfolios/${state.portfolioId}/risk`).catch(() => null),
    api('/market/overview').catch(() => null),
  ]);
  const dataLine = quoteSummary(s);
  main.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap">
      <div>
        <h1>${esc(s.name)}</h1>
        <p class="lede" style="margin-bottom:8px">A ${s.horizonYears}-year plan that started with ${usd(s.initialCash)}. Its value is your cash plus each holding at its latest price.</p>
        <p class="note" style="margin:0 0 20px" id="kpiQuoteLine">Prices: ${esc(dataLine)} · equity history: ${hist.length} point(s)</p>
      </div>
      <button class="small ghost" id="dashRefresh">Refresh</button>
    </div>
    <div class="grid kpis">
      <div class="kpi"><div class="label">Total equity</div><div class="value" id="kpiEquity">${usd(s.totalEquity)}</div><div class="sub ${signCls(s.totalReturn)}" id="kpiReturn">${pct(s.totalReturn, 2)}</div></div>
      <div class="kpi"><div class="label">Available cash</div><div class="value" id="kpiAvailable">${usd(s.availableCash)}</div><div class="sub" id="kpiReserved">${usd(s.reservedCash)} reserved</div></div>
      <div class="kpi"><div class="label">Market value</div><div class="value" id="kpiMarketValue">${usd(s.marketValue)}</div><div class="sub" id="kpiPositions">${s.holdings.length} position${s.holdings.length === 1 ? '' : 's'}${s.unpricedHoldings ? ` · ${s.unpricedHoldings} NO_DATA` : ''}</div></div>
      <div class="kpi"><div class="label">Unrealized P&amp;L</div><div class="value ${signCls(s.unrealizedPnl)}" id="kpiUnrealized">${usd(s.unrealizedPnl)}</div></div>
      <div class="kpi"><div class="label">Realized P&amp;L</div><div class="value ${signCls(s.realizedPnl)}" id="kpiRealized">${usd(s.realizedPnl)}</div></div>
    </div>
    <section class="card live-card" style="margin-bottom:16px">
      <div class="live-head">
        <h2 style="margin:0"><span class="live-dot"></span> ${live.source === 'yahoo-live' ? 'External market quotes' : live.practice ? 'Practice market' : 'Live simulated market'}</h2>
        <span class="muted mono" id="liveUpdated">initializing…</span>
      </div>
      <p class="note" style="margin:6px 0 12px">${live.source === 'yahoo-live'
        ? 'Yahoo snapshots refresh at most once per minute per ticker. Free quotes may be delayed. CLOSED means the displayed price is from the last regular session; its timestamp is shown below.'
        : live.practice
          ? 'Prices are random, like a real market: each stock moves with its own historical volatility, the whole market drifts with its mood, and surprise news can jump a price. Nobody knows the next move, so trades can win or lose. Historical daily bars and backtests are unchanged.'
          : 'Quotes move with simulated market noise and order flow. Historical daily bars remain unchanged.'}</p>
      <p id="liveMood" class="mood-line" hidden></p>
      <div class="movers" id="liveMovers"></div>
      <div id="liveNews" hidden></div>
    </section>
    <section class="card" style="margin-bottom:16px"><h2>Portfolio performance update</h2>
      <p id="performanceNotice" role="status" aria-live="polite">${esc(s.performance.summary)}</p>
      <p class="note">Updates while Dashboard is open. Winners and losers use unrealized gain or loss since purchase; overall performance includes realized gains and losses.</p>
    </section>
    <div class="grid two" style="margin-bottom:16px">
      ${dashboardRiskCard(portfolioRisk)}
      ${dashboardRegimeCard(overview)}
    </div>
    <section class="card" style="margin-bottom:16px">
      <h2>Equity since inception</h2>
      <div class="chart-box short" style="height:220px"><canvas id="equityChart"></canvas></div>
      ${hist.length > 1 ? '' : '<p class="note">One point so far — the line starts moving after the next market tick or trade.</p>'}
    </section>
    <div class="grid split">
      <section class="card">
        <h2>Holdings</h2>
        <div id="holdingsBox">${holdingsSection(s.holdings)}</div>
      </section>
      <section class="card">
        <h2>Allocation</h2>
        <div class="chart-box"><canvas id="allocChart"></canvas></div>
      </section>
    </div>
    <section class="card" style="margin-top:16px">
      <h2>Recent orders</h2>
      <div id="recentOrders">${ordersTable(orders.slice(0, 10), false)}</div>
    </section>`;

  state.dash = { equityChart: null, allocChart: null };
  const canvas = $('#allocChart');
  if (canvas) {
    const palette = seriesPalette();
    const labels = ['Cash', ...s.holdings.map((h) => h.ticker)];
    const data = [s.cash, ...s.holdings.map((h) => h.marketValue ?? 0)];
    state.dash.allocChart = chart(canvas, {
      type: 'doughnut',
      data: { labels, datasets: [{ data, backgroundColor: [css('--ink-3'), ...labels.slice(1).map((_, i) => palette[i % palette.length])], borderColor: css('--surface'), borderWidth: 2 }] },
      options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { position: 'right', labels: { color: css('--ink-2'), boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => `${c.label}: ${usd(c.parsed)}` } } } },
    });
  }

  const eq = $('#equityChart');
  if (eq) {
    const label = equityLabelFor(hist);
    state.dash.equityChart = chart(eq, {
      type: 'line',
      data: {
        labels: hist.map((p) => label(p.at)),
        datasets: [
          { label: 'Equity', data: hist.map((p) => p.equity), ...equityColors(s.totalEquity, s.initialCash), borderWidth: 2, pointRadius: 2, tension: 0.25, fill: true },
          { label: 'Initial cash', data: hist.map(() => s.initialCash), borderColor: css('--ink-3'), borderDash: [5, 4], borderWidth: 1, pointRadius: 0 },
        ],
      },
      options: baseChartOptions({
        scales: {
          x: { ticks: { color: css('--ink-3'), maxTicksLimit: 6, maxRotation: 0 }, grid: { display: false } },
          y: { ticks: { color: css('--ink-3') }, grid: { color: css('--line') } },
        },
        plugins: { legend: { labels: { color: css('--ink-3'), boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${usd(c.parsed.y)}` } } },
      }),
    });
  }

  renderMovers(live);
  let lastNotice = s.performance.summary;
  let lastNoticeAt = Date.now();
  $('#dashRefresh').addEventListener('click', () => render());

  // Live mark-to-market: update KPIs, holdings, charts and movers in place every 5 seconds
  // without rebuilding the view (so charts and scroll position survive).
  async function liveTick() {
    if (!state.dash) return;
    if (location.hash && location.hash !== '#dashboard') return;
    try {
      const [next, nextHist, nextLive, nextOrders] = await Promise.all([
        api(`/portfolios/${state.portfolioId}`),
        api(`/portfolios/${state.portfolioId}/history?limit=300`),
        api('/market/live?limit=6'),
        api(`/portfolios/${state.portfolioId}/orders`),
      ]);
      if (!state.dash) return; // navigated away while the request was in flight
      updateDashboardKpis(next, nextHist);
      if (next.performance.summary !== lastNotice && Date.now() - lastNoticeAt >= 60_000) {
        toast(next.performance.summary);
        lastNotice = next.performance.summary;
        lastNoticeAt = Date.now();
      }
      // Rebuild the whole section so a first fill replaces the "No positions yet" message.
      const box = $('#holdingsBox');
      if (box) box.innerHTML = holdingsSection(next.holdings);
      const recent = $('#recentOrders');
      if (recent) recent.innerHTML = ordersTable(nextOrders.slice(0, 10), false);
      updateDashboardCharts(next, nextHist);
      renderMovers(nextLive);
    } catch {
      // A transient failure should not break the page; the next tick retries.
    }
  }
  state.timers.push(setInterval(liveTick, 5000));
};

// Plain-language confirmation for a placed order, named after what happens next.
function orderMessage(o) {
  const what = `${o.side === 'BUY' ? 'Buy' : 'Sell'} ${o.quantity} ${o.ticker}`;
  const sl = o.stopLossPrice ? ` A stop-loss at ${usd(o.stopLossPrice)} is added once it fills.` : '';
  if (o.status === 'REJECTED') return `${what} was not placed: ${o.rejectReason}`;
  if (o.status === 'FILLED') return `${o.side === 'BUY' ? 'Bought' : 'Sold'} ${o.quantity} ${o.ticker} at ${usd(o.fillPrice)}.${sl}`;
  if (o.status === 'BASKETED') {
    const secs = o.basketWindowEnd ? Math.max(0, Math.round((Date.parse(o.basketWindowEnd) - Date.now()) / 1000)) : null;
    return `${what} placed. It is pooled with other investors' orders and fills ${secs != null ? `in about ${secs}s` : 'shortly'} (basket #${o.basketId}).${sl}`;
  }
  if (o.type === 'STOP') return `${what} placed. It trades once the price ${o.side === 'SELL' ? 'falls to' : 'rises to'} ${usd(o.stopPrice)}.`;
  if (o.type === 'LIMIT') return `${what} placed. It fills when the price reaches ${usd(o.limitPrice)} or better.${sl}`;
  return `${what} placed (order #${o.orderId}).${sl}`;
}

// "LIMIT @ $95", "STOP ≤ $90" (sell stop) / "STOP ≥ $110" (buy stop), plus an attached stop-loss.
function orderTypeText(o) {
  let t = o.type;
  if (o.limitPrice) t += ` @ ${usd(o.limitPrice)}`;
  if (o.stopPrice) t += ` ${o.side === 'SELL' ? '≤' : '≥'} ${usd(o.stopPrice)}`;
  if (o.stopLossPrice) t += `<div class="muted" style="font-size:11px">stop-loss ${usd(o.stopLossPrice)}</div>`;
  return t;
}

function ordersTable(orders, withCancel) {
  if (!orders.length) return '<div class="empty">No orders yet.</div>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>#</th><th>Created</th><th>Side</th><th>Ticker</th><th class="num">Qty</th><th>Type</th><th>Status</th><th class="num">Reserved</th><th class="num">Fill</th><th>Group</th><th>Note</th>${withCancel ? '<th></th>' : ''}</tr></thead>
    <tbody>${orders.map((o) => `<tr>
      <td class="mono">${o.orderId}</td>
      <td class="muted mono">${new Date(o.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
      <td>${pill(o.side)}</td><td><strong>${esc(o.ticker)}</strong></td><td class="num">${o.quantity}</td>
      <td>${orderTypeText(o)}</td><td>${pill(o.status)}</td>
      <td class="num">${o.reservedCash ? usd(o.reservedCash) : o.reservedShares ? `${o.reservedShares} sh` : '—'}</td>
      <td class="num">${o.fillPrice ? usd(o.fillPrice) : '—'}</td>
      <td class="mono muted">${o.basketId ? `basket #${o.basketId}` : o.hedgeId ? `hedge #${o.hedgeId}` : ''}</td>
      <td class="muted" style="white-space:normal;max-width:260px">${o.parentOrderId ? `Stop-loss for #${o.parentOrderId}${o.rejectReason ? ' · ' : ''}` : ''}${esc(o.rejectReason ?? '')}</td>
      ${withCancel ? `<td>${['PENDING', 'BASKETED'].includes(o.status) ? `<button class="small danger" data-cancel="${o.orderId}">Cancel</button>` : ''}</td>` : ''}
    </tr>`).join('')}</tbody></table></div>`;
}

views.suggestions = async () => {
  if (needPortfolio()) return;
  const p = currentPortfolio();
  const inv = currentInvestor();
  main.innerHTML = `
    <h1>Stock suggestions</h1>
    <p class="lede">Ranks ${'~'}40 large-cap stocks by the best strategy's consistent, risk-adjusted backtest over every ${p.horizon_years}-year window in 20 years of history, penalised by worst drawdown for ${inv.risk_tolerance} risk tolerance, then diversifies with a per-sector cap.</p>
    <form class="inline" id="sugForm">
      <label class="field">How many<input name="n" type="number" min="5" max="40" value="20" /></label>
      <button>Generate suggestions</button>
    </form>
    <div id="sugOut" style="margin-top:16px"><div class="empty">The first run downloads and caches price history for each stock, which can take ~30 seconds.</div></div>`;
  $('#sugForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const n = new FormData(e.target).get('n');
    busy(e.submitter, async () => {
      const r = await api(`/portfolios/${state.portfolioId}/suggestions?n=${n}`);
      $('#sugOut').innerHTML = `<section class="card"><div class="table-wrap tight"><table>
        <thead><tr><th>#</th><th>Stock</th><th>Sector</th><th>Best strategy</th><th>Check</th><th class="num">Median return</th><th class="num">Worst window</th><th class="num">Worst DD</th><th class="num">Score</th><th>Signal now</th><th class="num col-narrow">Last</th><th></th></tr></thead>
        <tbody>${r.suggestions.map((s) => `<tr>
          <td class="mono">${s.rank}</td>
          <td><strong>${esc(s.ticker)}</strong><div class="muted" style="font-size:11px;white-space:normal;max-width:170px">${esc(s.companyName)}</div></td>
          <td class="muted">${esc(s.sector)}</td>
          <td>${esc(s.strategyName)}</td><td class="mono">${s.frequency}</td>
          <td class="num ${signCls(s.medianReturn)}">${pct(s.medianReturn)}</td><td class="num ${signCls(s.worstReturn)}">${pct(s.worstReturn)}</td>
          <td class="num neg">${pct(s.worstDrawdown)}</td><td class="num">${num(s.score)}</td><td>${pill(s.currentSignal)}</td><td class="num col-narrow">${usd(s.lastPrice)}</td>
          <td><button class="small ghost" data-advise="${esc(s.ticker)}">Advice</button> <button class="small" data-trade="${esc(s.ticker)}">Trade</button></td>
        </tr>`).join('')}</tbody></table></div>
        <p class="note">Sector cap ${r.sectorCap} per sector · ${r.costBps} bps execution cost per side · ${r.suggestions[0]?.windowCount ?? 0} historical windows per stock · ${r.suggestions.some((s) => s.source === 'synthetic') ? 'Some stocks use SYNTHETIC data (provider unreachable).' : 'Data source: Yahoo Finance daily bars.'} Simulated comparison, not a prediction.</p></section>`;
      wireJump();
    });
  });
};

function wireJump() {
  main.querySelectorAll('[data-trade]').forEach((b) => b.addEventListener('click', () => { state.prefill = { ticker: b.dataset.trade }; location.hash = '#trade'; }));
  main.querySelectorAll('[data-advise]').forEach((b) => b.addEventListener('click', () => { state.prefill = { ticker: b.dataset.advise }; location.hash = '#strategy'; }));
}

views.strategy = async () => {
  const p = currentPortfolio();
  const inv = currentInvestor();
  const ticker = state.prefill?.ticker || 'AAPL';
  state.prefill = null;
  const config = await api('/strategy/config');
  const includeCosts = state.backtestCostsEnabled ?? config.costBps > 0;
  const costBps = state.backtestCostBps ?? (config.costBps || 10);
  main.innerHTML = `
    <h1>Strategy advisor</h1>
    <p class="lede">Tests eleven trading rules, each checked daily, weekly or monthly (31 combinations), on every past period as long as your horizon, then recommends the one that best fits your risk tolerance. Signals trade at the next day's open, so no test peeks ahead. <a href="#simulation">Historical simulation</a> adds position sizing, stops and a trade ledger.</p>
    <form class="inline" id="stratForm">
      <label class="field">Ticker<input name="ticker" value="${esc(ticker)}" required style="width:110px;text-transform:uppercase" /></label>
      <label class="field">Horizon
        <select name="horizon">${[1, 2, 5].map((h) => `<option value="${h}" ${h === (p?.horizon_years ?? 2) ? 'selected' : ''}>${h} year${h > 1 ? 's' : ''}</option>`).join('')}</select>
      </label>
      <label class="field">Risk tolerance
        <select name="risk">${['LOW', 'MEDIUM', 'HIGH'].map((l) => `<option ${l === (inv?.risk_tolerance ?? 'MEDIUM') ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </label>
      <label class="field">Execution costs<select name="costMode"><option value="off" ${!includeCosts ? 'selected' : ''}>Exclude costs</option><option value="on" ${includeCosts ? 'selected' : ''}>Include costs</option></select></label>
      <label class="field">Basis points per side<input name="costBps" type="number" min="0" max="1000" step="0.1" value="${costBps}" ${!includeCosts ? 'disabled' : ''} required style="width:130px" /></label>
      <button>Analyze</button>
    </form>
    <div id="stratOut" style="margin-top:16px"></div>`;

  const run = (btn) => {
    const f = Object.fromEntries(new FormData($('#stratForm')));
    state.backtestCostsEnabled = f.costMode === 'on';
    state.backtestCostBps = Number($('#stratForm').elements.costBps.value);
    const selectedCost = state.backtestCostsEnabled ? state.backtestCostBps : 0;
    return busy(btn, async () => {
      const [rec, ch] = await Promise.all([
        api(`/strategy/${encodeURIComponent(f.ticker)}?horizon=${f.horizon}&risk=${f.risk}&costBps=${selectedCost}`),
        api(`/stocks/${encodeURIComponent(f.ticker)}/chart?years=${chartYears()}&interval=${state.chartInterval}`),
      ]);
      renderStrategy(rec, ch);
    });
  };
  $('#stratForm').addEventListener('submit', (e) => { e.preventDefault(); run(e.submitter); });
  $('#stratForm').elements.costMode.addEventListener('change', (e) => {
    $('#stratForm').elements.costBps.disabled = e.target.value !== 'on';
  });
  run($('#stratForm button'));
};

// RSI panel: RSI 14 (classic 30/70), RSI 21 (35/65 bands) and the slow RSI 51 momentum line.
function rsiDatasets(ch, ds) {
  return [
    ds('RSI 14', ch.rsi, sc(4)),
    ds('RSI 21', ch.rsi21, sc(3), { borderWidth: 1.2 }),
    ds('RSI 51', ch.rsi51, sc(2), { borderWidth: 1.5, borderDash: [5, 3] }),
  ];
}

function renderStrategy(rec, ch) {
  if (!$('#stratOut')) return; // navigated away while the request was in flight
  state.charts.forEach((c) => c.destroy());
  state.charts = [];
  const b = rec.best;
  const s = b.summary;
  $('#stratOut').innerHTML = `
    <div class="grid two">
      <section class="callout">
        <div class="muted" style="font-size:13px">Recommended for ${esc(rec.ticker)}, ${rec.horizonYears}-year horizon, ${rec.riskTolerance.toLowerCase()} risk</div>
        <div class="big">${esc(b.name)} · check ${b.frequency.toLowerCase()}</div>
        <div style="margin-top:6px">${esc(b.rules)}</div>
        <dl class="facts">
          <dt>Signal now</dt><dd>${pill(rec.currentSignal)}</dd>
          <dt>Windows tested</dt><dd>${s.windowCount} × ${rec.horizonYears}y (${rec.historyFrom} → ${rec.historyTo})</dd>
          <dt>Median return</dt><dd class="${signCls(s.medianReturn)}">${pct(s.medianReturn)}</dd>
          <dt>Worst window</dt><dd class="${signCls(s.worstReturn)}">${pct(s.worstReturn)}</dd>
          <dt>Worst drawdown</dt><dd class="neg">${pct(s.worstDrawdown)}</dd>
          <dt>Median Sharpe</dt><dd>${num(s.medianSharpe)}</dd>
          <dt>Avg trades / window</dt><dd>${num(s.avgTrades, 1)}</dd>
          <dt>Execution cost per side</dt><dd>${rec.costBps} bps (${(rec.costBps / 100).toFixed(2)}%)</dd>
          <dt>Average costs / initial capital</dt><dd>${pct(s.avgCostPaid, 2)}</dd>
        </dl>
        ${rec.source === 'synthetic' ? '<p class="note"><strong>Synthetic data</strong> — the price provider was unreachable.</p>' : ''}
      </section>
      <section class="card">
        <h2>Return per ${rec.horizonYears}-year window (recommended rule)</h2>
        <div class="chart-box short" style="height:250px"><canvas id="winChart"></canvas></div>
      </section>
    </div>
    ${rec.costComparison ? `<section class="card" style="margin-top:16px">
      <h2>Effect of execution costs</h2>
      <dl class="facts">
        <dt>Selected rule without costs</dt><dd>${pct(rec.costComparison.sameRuleZeroCost.summary.medianReturn, 2)} median return</dd>
        <dt>Selected rule with costs</dt><dd>${pct(s.medianReturn, 2)} median return</dd>
        <dt>Change in median return</dt><dd class="${signCls(s.medianReturn - rec.costComparison.sameRuleZeroCost.summary.medianReturn)}">${((s.medianReturn - rec.costComparison.sameRuleZeroCost.summary.medianReturn) * 100).toFixed(2)} percentage points</dd>
        <dt>Best rule without costs</dt><dd>${esc(rec.costComparison.zeroCostBest.name)} · ${esc(rec.costComparison.zeroCostBest.frequency)}</dd>
      </dl>
      <p class="note">Costs apply to each executed buy and sell. Open positions are marked at the last close; no final sale or exit cost is assumed. Signals and next-open timing stay the same.</p>
    </section>` : ''}
    <section class="card" style="margin-top:16px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
        <h2 style="margin:0">${esc(rec.ticker)} · ${esc(ch.stock.company_name)} — last ${chartYears()} years</h2>
        <label class="field" style="margin:0">Bars
          <select id="chartInterval">${['DAILY', 'WEEKLY', 'MONTHLY'].map((i) => `<option ${i === state.chartInterval ? 'selected' : ''}>${i}</option>`).join('')}</select>
        </label>
      </div>
      <p class="note" style="margin:6px 0 10px">Indicator panel recomputed on ${state.chartInterval.toLowerCase()} bars (resampled from daily OHLCV); the recommendation above is backtested on daily bars.</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">${Object.values(ch.signals).map((x) => `<span class="muted" style="font-size:12px">${esc(x.label)} ${pill(x.signal)}</span>`).join('')}</div>
      <div class="chart-box"><canvas id="priceChart"></canvas></div>
      <div class="chart-box short"><canvas id="rsiChart"></canvas></div>
    </section>
    ${state.newsEnabled ? `
    <section class="card" style="margin-top:16px">
      <h2>News context</h2>
      <p class="note" style="margin:0 0 10px">Recent headlines from a search API. Context only — headlines never affect quotes, fills or backtest scores.</p>
      <div id="newsBody" class="muted"><span class="spinner"></span>Loading headlines…</div>
    </section>` : ''}
    <section class="card" style="margin-top:16px">
      <h2>All rule sets and schedules, ranked</h2>
      <div class="table-wrap"><table>
        <thead><tr><th>#</th><th>Strategy</th><th>Check</th><th class="num">Median return</th><th class="num">Worst</th><th class="num">Best</th><th class="num">Median Sharpe</th><th class="num">Worst DD</th><th class="num">Trades</th><th class="num">Score</th><th>Now</th></tr></thead>
        <tbody>${rec.ranking.map((r, i) => `<tr>
          <td class="mono">${i + 1}</td><td>${esc(r.name)}</td><td class="mono">${r.frequency}</td>
          <td class="num ${signCls(r.summary.medianReturn)}">${pct(r.summary.medianReturn)}</td>
          <td class="num ${signCls(r.summary.worstReturn)}">${pct(r.summary.worstReturn)}</td>
          <td class="num ${signCls(r.summary.bestReturn)}">${pct(r.summary.bestReturn)}</td>
          <td class="num">${num(r.summary.medianSharpe)}</td><td class="num neg">${pct(r.summary.worstDrawdown)}</td>
          <td class="num">${num(r.summary.avgTrades, 1)}</td><td class="num">${num(r.score)}</td><td>${pill(rec.currentSignals[r.strategy])}</td>
        </tr>`).join('')}</tbody></table></div>
      <p class="note">Score = median Sharpe + penalty × worst drawdown (penalty 2.0 LOW, 1.0 MEDIUM, 0.5 HIGH). Results include ${rec.costBps} bps per executed side, representing combined fees and slippage. Taxes and dividends are excluded.</p>
    </section>`;

  const pos = css('--pos');
  const neg = css('--neg');
  chart($('#winChart'), {
    type: 'bar',
    data: { labels: b.windows.map((w) => w.from.slice(0, 4) + '–' + w.to.slice(2, 4)), datasets: [
      { label: `${rec.costBps} bps per side`, data: b.windows.map((w) => w.totalReturn * 100), backgroundColor: b.windows.map((w) => (w.totalReturn >= 0 ? pos : neg)) },
      ...(rec.costComparison ? [{ label: 'Same rule without costs', data: rec.costComparison.sameRuleZeroCost.windows.map(w => w.totalReturn * 100), backgroundColor: sc(4) }] : []),
    ] },
    options: baseChartOptions({ plugins: { legend: { display: Boolean(rec.costComparison) }, tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${c.parsed.y.toFixed(1)}%` } } } }),
  });
  const ds = (label, data, color, extra = {}) => ({ label, data, borderColor: color, backgroundColor: color, pointRadius: 0, borderWidth: 1.5, spanGaps: true, ...extra });
  chart($('#priceChart'), {
    type: 'line',
    data: {
      labels: ch.dates,
      datasets: [
        ds('Close', ch.close, css('--ink')),
        ds('SMA 21', ch.sma21, sc(7), { borderWidth: 1.2 }),
        ds('SMA 51', ch.sma51, sc(5), { borderWidth: 1.2 }),
        ds('SMA 50', ch.sma50, sc(3)),
        ds('SMA 200', ch.sma200, sc(2)),
        ds('Bollinger upper', ch.bbUpper, css('--line'), { borderDash: [4, 3], borderWidth: 1 }),
        ds('Bollinger lower', ch.bbLower, css('--line'), { borderDash: [4, 3], borderWidth: 1 }),
      ],
    },
    options: baseChartOptions(),
  });
  chart($('#rsiChart'), {
    type: 'line',
    data: { labels: ch.dates, datasets: rsiDatasets(ch, ds) },
    options: baseChartOptions({ scales: { x: { display: false }, y: { min: 0, max: 100, ticks: { stepSize: 30, color: css('--ink-3') }, grid: { color: css('--line') } } } }),
  });

  // Recompute the indicator panel on DAILY / WEEKLY / MONTHLY bars (Report #1, 2.4).
  $('#chartInterval').addEventListener('change', async (e) => {
    state.chartInterval = e.target.value;
    try {
      const next = await api(`/stocks/${encodeURIComponent(rec.ticker)}/chart?years=${chartYears()}&interval=${state.chartInterval}`);
      renderStrategy(rec, next);
    } catch (err) {
      toast(err.message, true);
    }
  });

  loadNews(rec.ticker);
}

// Headlines are fetched after the page renders, so a slow search API never delays the
// strategy analysis. Without a key the card is not rendered at all.
const hostOf = (url) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};

async function loadNews(ticker) {
  if (!$('#newsBody')) return;
  try {
    const n = await api(`/stocks/${encodeURIComponent(ticker)}/news`);
    const el = $('#newsBody');
    if (!el) return; // navigated away while the request was in flight
    if (!n.items?.length) {
      el.className = 'muted';
      el.textContent = n.reason ? `Headlines unavailable (${n.reason}).` : 'No recent headlines.';
      return;
    }
    el.className = '';
    el.innerHTML = `<ul class="news-list">${n.items.map((it) => `<li>
      <a href="${esc(it.url)}" target="_blank" rel="noopener noreferrer">${esc(it.title)}</a>
      <div class="muted" style="font-size:12px">${esc(hostOf(it.url))}${it.publishedAt ? ' · ' + esc(String(it.publishedAt).slice(0, 10)) : ''}</div>
      ${it.snippet ? `<p>${esc(it.snippet)}</p>` : ''}
    </li>`).join('')}</ul>`;
  } catch (err) {
    const el = $('#newsBody');
    if (el) {
      el.className = 'muted';
      el.textContent = `Headlines unavailable (${err.message}).`;
    }
  }
}

function factChips(ids, facts) {
  const map = new Map((facts || []).map((f) => [f.id, f]));
  return (ids || [])
    .map((id) => {
      const f = map.get(id);
      if (!f) return '';
      const tip = [f.section, f.source, f.asOf].filter(Boolean).join(' · ');
      return `<span class="fact-chip" title="${esc(tip)}">${esc(f.label)} <strong>${esc(f.formatted)}</strong></span>`;
    })
    .join(' ');
}

function briefPanel(b) {
  if (!b) return '<section class="card" id="briefPanel"><h2>Analyst brief</h2><div class="empty">Brief unavailable.</div></section>';
  if (!b.available) {
    return `<section class="card" id="briefPanel"><h2>Analyst brief</h2>
      <p class="note" style="margin-top:0">The brief is turned off on this server${b.reason ? ` (${esc(b.reason)})` : ''}. The computed facts and charts on this page are unaffected.</p>
      <p class="note">Set AI_MODE=template for the offline deterministic brief, or AI_MODE=llm with a key for the narrated version.</p>
    </section>`;
  }
  const llm = b.mode === 'llm';
  const modeBadge = llm ? '<span class="pill OK">LLM</span>' : '<span class="pill PENDING">TEMPLATE</span>';
  const verifyBadge = llm
    ? b.verified ? '<span class="pill OK">verified</span>' : '<span class="pill STALE">partial verification</span>'
    : '<span class="pill PENDING">deterministic</span>';
  const insight = (x) => `<li><p>${esc(x.text)}</p><div class="fact-chips">${factChips(x.factIds, b.facts)}</div></li>`;
  return `<section class="card brief" id="briefPanel">
    <div class="brief-head">
      <h2 style="margin:0">Analyst brief</h2>
      <div>${modeBadge} ${verifyBadge}</div>
    </div>
    <p class="note" style="margin:4px 0 12px">${esc(b.generatedAt ? new Date(b.generatedAt).toLocaleString() : '')}${b.cached ? ' · cached' : ''} · prompt ${esc(b.promptVersion ?? '—')}</p>
    <h3 class="brief-headline">${esc(b.brief.headline)}</h3>
    <p class="brief-summary">${esc(b.brief.summary)}</p>
    ${b.fallbackReason ? `<p class="note warn-note">${esc(b.fallbackReason)}</p>` : ''}
    <h4>What the data shows</h4>
    <ul class="brief-list">${b.brief.insights.map(insight).join('')}</ul>
    <h4>Risks and limits</h4>
    <ul class="brief-list risks">${b.brief.risks.map(insight).join('')}</ul>
    ${b.brief.dataCaveats?.length ? `<h4>Data caveats</h4><ul class="caveats">${b.brief.dataCaveats.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>` : ''}
    <details class="facts-used">
      <summary>Facts used (${b.facts?.length ?? 0})</summary>
      <div class="table-wrap"><table>
        <thead><tr><th>ID</th><th>Section</th><th>Label</th><th>Value</th><th>As of</th><th>Source</th></tr></thead>
        <tbody>${(b.facts ?? []).map((f) => `<tr><td class="mono">${esc(f.id)}</td><td>${esc(f.section)}</td><td>${esc(f.label)}</td><td class="num">${esc(f.formatted)}</td><td class="muted">${esc(f.asOf ?? '—')}</td><td class="muted">${esc(f.source ?? 'computed')}</td></tr>`).join('')}</tbody>
      </table></div>
    </details>
    <div class="brief-foot">
      <button class="small ghost" id="briefRefresh">Regenerate</button>
      <span class="muted mono" style="font-size:11px">facts ${esc((b.factsHash ?? '').slice(0, 8))} · ${b.facts?.length ?? 0} items</span>
    </div>
    <p class="note" style="margin-bottom:0">${esc(b.disclaimer ?? 'Generated from computed data. Not investment advice.')} Headlines, when present, are context only and never affect orders, fills, quotes or scores.</p>
  </section>`;
}

function briefPlaceholder(kind, text) {
  const body = kind === 'prompt'
    ? '<button class="small" id="briefLoad">Generate brief</button>'
    : kind === 'loading'
      ? '<span class="muted"><span class="spinner"></span>Generating the grounded brief…</span>'
      : '';
  return `<section class="card brief" id="briefPanel"><h2>Analyst brief</h2><p class="note" style="margin:6px 0 12px">${esc(text)}</p>${body}</section>`;
}

function briefQuery(a, params) {
  return `horizon=${params.horizon}&risk=${params.risk}${params.portfolioId ? `&portfolioId=${params.portfolioId}` : ''}`;
}

function renderBrief(b, a, params) {
  const panel = $('#briefPanel');
  if (!panel) return;
  panel.outerHTML = briefPanel(b);
  wireBriefActions(a, params);
}

function wireBriefActions(a, params) {
  const load = $('#briefLoad');
  if (load) {
    load.addEventListener('click', () => busy(load, async () => {
      const panel = $('#briefPanel');
      if (panel) panel.outerHTML = briefPlaceholder('loading', 'Generating the grounded brief…');
      const b = await api(`/stocks/${encodeURIComponent(a.ticker)}/brief?${briefQuery(a, params)}&force=1`);
      renderBrief(b, a, params);
    }));
  }
  const refresh = $('#briefRefresh');
  if (refresh) {
    refresh.addEventListener('click', () => busy(refresh, async () => {
      const panel = $('#briefPanel');
      if (panel) panel.outerHTML = briefPlaceholder('loading', 'Regenerating the grounded brief…');
      const b = await api(`/stocks/${encodeURIComponent(a.ticker)}/brief?${briefQuery(a, params)}&force=1`);
      renderBrief(b, a, params);
    }));
  }
}

async function loadBrief(a, params) {
  try {
    const b = await api(`/stocks/${encodeURIComponent(a.ticker)}/brief?${briefQuery(a, params)}`);
    renderBrief(b, a, params);
  } catch (err) {
    const panel = $('#briefPanel');
    if (panel) panel.outerHTML = `<section class="card brief" id="briefPanel"><h2>Analyst brief</h2><p class="note neg" style="margin-top:0">Brief unavailable: ${esc(err.message)}</p><p class="note">Analytics and charts on this page are unaffected.</p></section>`;
  }
}

function sectorStressResult(s) {
  return `<div role="status" aria-live="polite">
    ${!s.available ? `<p class="note">${s.missingTickers.length ? `Missing quotes: ${esc(s.missingTickers.join(', '))}. Portfolio scenario totals are unavailable.` : `Stale quotes: ${esc(s.staleTickers.join(', '))}. Scenario values are estimates using those quotes.`}</p>` : ''}
    <dl class="facts">
      <dt>Estimated gain / loss</dt><dd class="${signCls(s.estimatedPnl)}">${usd(s.estimatedPnl)}</dd>
      <dt>Change in equity</dt><dd class="${signCls(s.changePctEquity)}">${pct(s.changePctEquity, 2)}</dd>
      <dt>Projected equity</dt><dd>${usd(s.projectedEquity)}</dd>
      <dt>Cash unchanged</dt><dd>${usd(s.cash)}</dd>
    </dl>
    ${s.positions.length ? `<div class="table-wrap"><table><thead><tr><th>Stock</th><th class="num">Sector shock</th><th class="num">Gain / loss</th><th class="num">Projected value</th></tr></thead><tbody>${s.positions.map(p => `<tr><td>${esc(p.ticker)}</td><td class="num">${pct(p.shock)}</td><td class="num ${signCls(p.estimatedPnl)}">${usd(p.estimatedPnl)}</td><td class="num">${usd(p.projectedValue)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Cash-only portfolio: sector price shocks have no effect.</p>'}
  </div>`;
}

function sectorStressPanel(s) {
  if (!s) return '';
  const sectors = [...new Set(s.positions.map(p => p.sector))].sort();
  return `<section class="card"><h2>Sector price scenario</h2>
    <p class="note">Set a percentage price change for each held sector. Example: -20 means a 20% decline. This scenario is separate from the benchmark-beta stress test.</p>
    <form id="sectorStressForm" class="stack">
      ${sectors.map((sector, i) => `<label class="field">${esc(sector)} shock (%)<input type="number" name="sector${i}" data-sector="${esc(sector)}" min="-100" max="100" step="0.1" value="0" required /></label>`).join('')}
      <div><button>Calculate scenario</button></div>
    </form>
    <div id="sectorStressResult" style="margin-top:12px">${sectorStressResult(s)}</div>
    <p class="note">Direct price changes only; no estimated correlations or second-order effects. Scenario calculations never place trades.</p>
  </section>`;
}

function wireSectorStress(portfolioId) {
  const form = $('#sectorStressForm');
  if (!form) return;
  form.addEventListener('submit', e => {
    e.preventDefault();
    const sectorShocks = Object.fromEntries([...form.querySelectorAll('[data-sector]')].map(input => [input.dataset.sector, Number(input.value) / 100]));
    busy(e.submitter, async () => {
      const scenario = await api(`/portfolios/${portfolioId}/stress`, { method: 'POST', body: { sectorShocks } });
      const output = $('#sectorStressResult');
      if (output) output.innerHTML = sectorStressResult(scenario);
    });
  });
}

function renderResearch(a, chartData, params, portfolioRisk, sectorScenario) {
  if (!$('#researchOut')) return;
  state.charts.forEach((c) => c.destroy());
  state.charts = [];
  const c = a.signals.composite;
  const q = a.quote;
  const sourceBadge = a.underlyingSource === 'synthetic'
    ? '<span class="pill STALE">SYNTHETIC</span>'
    : a.source === 'simulated'
      ? '<span class="pill SIM">SIM</span>'
      : pill(q.status);
  const metric = (label, value) => `<dt>${esc(label)}</dt><dd>${value}</dd>`;
  const levelRows = (arr) => (arr.length ? arr.map((v) => usd(v)).join(' · ') : '—');
  const components = c.components.map((x) => `
    <div class="component">
      <div class="component-head"><span>${esc(x.name)}</span><span class="${signCls(x.value)}">${(x.value * 100).toFixed(0)}</span></div>
      <div class="component-track"><div class="component-fill ${signCls(x.value)}" style="width:${Math.min(100, Math.abs(x.value) * 100)}%"></div></div>
      <div class="muted" style="font-size:11px">weight ${(x.weight * 100).toFixed(0)}% · contribution ${x.contribution.toFixed(0)}</div>
    </div>`).join('');
  const alignment = a.alignment === 'BULLISH'
    ? 'aligned bullish'
    : a.alignment === 'BEARISH'
      ? 'aligned bearish'
      : 'mixed';
  const mtfRows = Object.entries(a.multiTimeframe).map(([tf, v]) => `<tr>
    <td class="mono">${tf}</td><td>${pill(v.trend)}</td><td class="num">${num(v.rsi, 1)}</td>
    <td class="num ${signCls(v.macdHist)}">${num(v.macdHist, 3)}</td><td class="num">${v.bars}</td></tr>`).join('');
  const relativeRows = a.relative.available
    ? `<dl class="facts">
        <dt>Benchmark</dt><dd>${esc(a.relative.bench)}</dd>
        <dt>Relative strength 21d / 51d</dt><dd><span class="${signCls(a.relative.rs21)}">${pct(a.relative.rs21)}</span> / <span class="${signCls(a.relative.rs51)}">${pct(a.relative.rs51)}</span></dd>
        <dt>Relative strength 3m / 6m / 1y</dt><dd>${pct(a.relative.rs63)} / ${pct(a.relative.rs126)} / ${pct(a.relative.rs252)}</dd>
        <dt>Beta</dt><dd>${num(a.relative.beta)}</dd>
        <dt>Annualized alpha</dt><dd class="${signCls(a.relative.alpha)}">${pct(a.relative.alpha)}</dd>
        <dt>Correlation</dt><dd>${num(a.relative.correlation)}</dd>
      </dl>`
    : '<p class="note" style="margin-top:0">The benchmark could not be loaded, so beta, alpha and relative strength are blank rather than estimated.</p>';
  const caveats = a.quality.caveats.length
    ? `<ul class="caveats">${a.quality.caveats.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`
    : '<p class="note" style="margin:0">No data-quality caveats for this run.</p>';
  const scoreLeft = ((Math.max(-100, Math.min(100, c.score)) + 100) / 2).toFixed(1);

  const portfolioRiskCard = !portfolioRisk
    ? '<section class="card"><h2>Portfolio risk</h2><p class="note" style="margin-top:0">Select a portfolio to see portfolio-level risk, sector weights and the correlation matrix.</p></section>'
    : !portfolioRisk.available
      ? `<section class="card"><h2>Portfolio risk</h2><p class="note" style="margin-top:0">${esc(portfolioRisk.note ?? 'Not enough overlapping observations for portfolio risk metrics.')}</p></section>`
      : `<section class="card"><h2>Portfolio risk <span class="muted" style="font-size:12px;font-weight:400">vs ${esc(portfolioRisk.benchmark)}</span></h2>
          <dl class="facts tight-facts">
            ${metric('Beta', num(portfolioRisk.beta))}
            ${metric('Annualized volatility', pct(portfolioRisk.volatility))}
            ${metric('Sortino', num(portfolioRisk.sortino))}
            ${metric('Calmar', num(portfolioRisk.calmar))}
            ${metric('Maximum drawdown', pct(portfolioRisk.maxDrawdown))}
            ${metric('Daily VaR 95% / CVaR 95%', `${pct(portfolioRisk.var95)} / ${pct(portfolioRisk.cvar95)}`)}
            ${metric('Portfolio heat', `${pct(portfolioRisk.heat.value)}${portfolioRisk.heat.warning ? ' · above warning line' : ''}`)}
            ${metric('Concentration (HHI)', `${num(portfolioRisk.concentration.hhi, 3)} · ${num(portfolioRisk.concentration.effectiveN, 1)} effective positions`)}
            ${metric('Benchmark return', pct(portfolioRisk.benchmarkReturn))}
            ${metric('Portfolio return', pct(portfolioRisk.portfolioReturn))}
            ${metric('Stress test', `${pct(portfolioRisk.stressTest.spyShock)} × beta → ${usd(portfolioRisk.stressTest.estimatedLoss)}`)}
          </dl>
          ${portfolioRisk.sectorWeights.length ? `<h4>Sector weights</h4><div class="table-wrap"><table><thead><tr><th>Sector</th><th class="num">Value</th><th class="num">Weight</th></tr></thead><tbody>${portfolioRisk.sectorWeights.map((s) => `<tr><td>${esc(s.sector)}</td><td class="num">${usd(s.marketValue)}</td><td class="num">${pct(s.weight)}</td></tr>`).join('')}</tbody></table></div>` : ''}
          ${portfolioRisk.correlation.tickers.length > 1 ? `<h4>Correlation matrix</h4><div class="table-wrap"><table class="corr-table"><thead><tr><th></th>${portfolioRisk.correlation.tickers.map((t) => `<th>${esc(t)}</th>`).join('')}</tr></thead><tbody>${portfolioRisk.correlation.tickers.map((t, i) => `<tr><th>${esc(t)}</th>${portfolioRisk.correlation.matrix[i].map((v) => {
            const shade = v == null ? 0 : Math.round(Math.abs(v) * 32);
            const color = v == null ? 'transparent' : v >= 0 ? `rgba(31,111,92,${shade / 100})` : `rgba(180,56,47,${shade / 100})`;
            return `<td class="num" style="background:${color}">${v == null ? '—' : v.toFixed(2)}</td>`;
          }).join('')}</tr>`).join('')}</tbody></table></div>` : ''}
          <p class="note">Correlation cells shade green for positive and red for negative. Risk is measured over ${portfolioRisk.observations} overlapping daily returns.</p>
        </section>`;

  $('#researchOut').innerHTML = `
    <div class="grid kpis research-kpis">
      <div class="kpi"><div class="label">Composite</div><div class="value ${signCls(c.score)}">${c.score.toFixed(0)}</div><div class="sub">${esc(c.label)} · ${esc(c.setup)}</div></div>
      <div class="kpi"><div class="label">RSI 14</div><div class="value">${num(a.indicators.rsi14, 1)}</div><div class="sub">${a.indicators.rsi14 == null ? '—' : a.indicators.rsi14 < 30 ? 'oversold' : a.indicators.rsi14 > 70 ? 'overbought' : 'neutral'}</div></div>
      <div class="kpi"><div class="label">ADX 14</div><div class="value">${num(a.indicators.adx14, 1)}</div><div class="sub">+DI ${num(a.indicators.plusDI, 1)} / −DI ${num(a.indicators.minusDI, 1)}</div></div>
      <div class="kpi"><div class="label">ATR %</div><div class="value">${pct(a.indicators.atrPct)}</div><div class="sub">${usd(a.indicators.atr14)} per bar</div></div>
      <div class="kpi"><div class="label">Beta</div><div class="value">${num(a.relative.beta)}</div><div class="sub">vs ${esc(a.relative.bench)}</div></div>
      <div class="kpi"><div class="label">6-month relative</div><div class="value ${signCls(a.relative.rs126)}">${pct(a.relative.rs126)}</div><div class="sub">vs ${esc(a.relative.bench)}</div></div>
      <div class="kpi"><div class="label">Daily VaR 95%</div><div class="value">${pct(a.risk.var95)}</div><div class="sub">CVaR ${pct(a.risk.cvar95)}</div></div>
      <div class="kpi"><div class="label">52-week range</div><div class="value" style="font-size:15px">${usd(a.indicators.low52w)} – ${usd(a.indicators.high52w)}</div><div class="sub">${pct(a.levels.pctFromHigh52w)} from high</div></div>
    </div>
    <div class="grid split">
      <div class="stack">
        <section class="card">
          <div class="research-head">
            <div>
              <h2 style="margin:0">${esc(a.ticker)} · ${esc(a.companyName ?? '')}</h2>
              <p class="note" style="margin:2px 0 0">${esc(a.sector ?? 'Unknown')} · ${a.bars} bars · ${esc(a.historyFrom)} → ${esc(a.historyTo)} · source ${esc(a.source ?? 'cached')} · as of ${esc(a.asOf ?? '—')}</p>
            </div>
            <div class="research-quote">${usd(q.price)} <span class="${signCls(q.changePct)}">${pct(q.changePct, 2)}</span> ${sourceBadge}</div>
          </div>
          <div class="score-row">
            <div class="score-big ${signCls(c.score)}">${c.score.toFixed(0)}</div>
            <div class="score-meta">
              <div>${pill(c.label)} <span class="muted">·</span> <strong>${esc(c.setup)}</strong></div>
              <div class="confidence-label muted">Component agreement ${(c.confidence * 100).toFixed(0)}%</div>
              <div class="confidence-track"><div class="confidence-fill" style="width:${(c.confidence * 100).toFixed(0)}%"></div></div>
            </div>
          </div>
          <div class="score-track-wrap">
            <div class="score-track"><div class="score-zero"></div><div class="score-marker" style="left:${scoreLeft}%"></div></div>
            <div class="score-scale muted"><span>−100</span><span>0</span><span>+100</span></div>
          </div>
          <p class="note" style="margin-bottom:0">Composite score blends trend, momentum, mean reversion and volume. It describes the current setup; it is not a forecast.</p>
        </section>
        <div class="grid two">
          <section class="card"><h2>Score components</h2><div class="components">${components}</div></section>
          <section class="card"><h2>Indicators</h2>
            <dl class="facts tight-facts">
              ${metric('SMA 21 / 51', `${usd(a.indicators.sma21)} / ${usd(a.indicators.sma51)} · ${a.indicators.sma21 == null || a.indicators.sma51 == null ? '—' : a.indicators.sma21 > a.indicators.sma51 ? 'short-term uptrend' : 'short-term downtrend'}`)}
              ${metric('SMA 50', usd(a.indicators.sma50))}
              ${metric('SMA 200', usd(a.indicators.sma200))}
              ${metric('EMA 20', usd(a.indicators.ema20))}
              ${metric('RSI 14', num(a.indicators.rsi14, 1))}
              ${metric('RSI 21', `${num(a.indicators.rsi21, 1)} · ${a.indicators.rsi21 == null ? '—' : a.indicators.rsi21 < 35 ? 'oversold' : a.indicators.rsi21 > 65 ? 'overbought' : 'neutral'}`)}
              ${metric('RSI 51', `${num(a.indicators.rsi51, 1)} · ${a.indicators.rsi51 == null ? '—' : a.indicators.rsi51 > 55 ? 'positive momentum' : a.indicators.rsi51 < 45 ? 'negative momentum' : 'no clear momentum'}`)}
              ${metric('MACD hist', num(a.indicators.macdHist, 3))}
              ${metric('ATR 14', `${usd(a.indicators.atr14)} · ${pct(a.indicators.atrPct)}`)}
              ${metric('ADX 14', `${num(a.indicators.adx14, 1)} (+DI ${num(a.indicators.plusDI, 1)} / −DI ${num(a.indicators.minusDI, 1)})`)}
              ${metric('Stochastic %K / %D', `${num(a.indicators.stochK, 1)} / ${num(a.indicators.stochD, 1)}`)}
              ${metric('ROC 20', pct(a.indicators.roc20 == null ? null : a.indicators.roc20 / 100))}
              ${metric('VWAP 20', usd(a.indicators.vwap20))}
              ${metric('Bollinger width', num(a.indicators.bbWidth, 3))}
              ${metric('Donchian 20', `${usd(a.indicators.donchianLow20)} – ${usd(a.indicators.donchianHigh20)}`)}
              ${metric('52-week range', `${usd(a.indicators.low52w)} – ${usd(a.indicators.high52w)}`)}
              ${metric('OBV slope', num(a.indicators.obvSlope, 0))}
            </dl>
          </section>
        </div>
        <div class="grid two">
          <section class="card"><h2>Levels and position sizing</h2>
            <dl class="facts tight-facts">
              ${metric('Support', levelRows(a.levels.support))}
              ${metric('Resistance', levelRows(a.levels.resistance))}
              ${metric('ATR stop (2 × ATR)', usd(a.levels.atrStop))}
              ${metric('Risk per share', usd(a.levels.riskPerShare))}
              ${metric('Reward-to-risk', num(a.levels.rewardRisk))}
              ${metric('Risk per trade', pct(a.levels.riskPerTradePct))}
              ${metric('Suggested shares', a.levels.suggestedShares == null ? '—' : a.levels.suggestedShares.toLocaleString('en-US'))}
            </dl>
            <p class="note">${a.levels.suggestedShares == null ? 'Select a portfolio to size a position against its current equity.' : `Sized from ${usd(a.levels.equity)} equity and the ATR-based stop.`} Reward-to-risk uses the nearest resistance.</p>
          </section>
          <section class="card"><h2>Stock risk</h2>
            <dl class="facts tight-facts">
              ${metric('20-day volatility', pct(a.risk.vol20))}
              ${metric('1-year volatility', pct(a.risk.vol252))}
              ${metric('1-year max drawdown', pct(a.risk.maxDrawdown1y))}
              ${metric('Daily VaR 95%', pct(a.risk.var95))}
              ${metric('Daily CVaR 95%', pct(a.risk.cvar95))}
              ${metric('From 52-week high', pct(a.levels.pctFromHigh52w))}
              ${metric('From 52-week low', pct(a.levels.pctFromLow52w))}
            </dl>
            <p class="note">Positive VaR and CVaR figures are loss fractions; drawdown is shown as a negative return.</p>
          </section>
        </div>
        <section class="card"><h2>Relative to ${esc(a.relative.bench)}</h2>${relativeRows}</section>
        ${portfolioRiskCard}
        ${sectorStressPanel(sectorScenario)}
      </div>
      <div>${briefPlaceholder('loading', 'Analytics are ready. The grounded brief loads separately.')}</div>
    </div>
    <section class="card" style="margin-top:16px">
      <h2>${esc(a.ticker)} price with trader overlays</h2>
      <div class="chart-box"><canvas id="researchPriceChart"></canvas></div>
      <div class="grid two" style="margin-top:12px">
        <div class="chart-box short"><canvas id="researchRsiChart"></canvas></div>
        <div class="chart-box short"><canvas id="researchMacdChart"></canvas></div>
        <div class="chart-box short"><canvas id="researchStochChart"></canvas></div>
        <div class="chart-box short"><canvas id="researchObvChart"></canvas></div>
        <div class="chart-box short"><canvas id="researchAdxChart"></canvas></div>
      </div>
    </section>
    <div class="grid two" style="margin-top:16px">
      <section class="card"><h2>Multi-timeframe view</h2>
        <p class="note" style="margin-top:0">Trend alignment: <strong>${esc(alignment)}</strong>.</p>
        <div class="table-wrap"><table><thead><tr><th>Timeframe</th><th>Trend</th><th class="num">RSI</th><th class="num">MACD hist</th><th class="num">Bars</th></tr></thead><tbody>${mtfRows}</tbody></table></div>
        <p class="note">Resampled from the same daily history. Weekly and monthly views use fewer bars, so long averages may still be warming up.</p>
      </section>
      <section class="card"><h2>Simple signals</h2>
        <div class="signal-grid">${Object.entries(a.signals.simple).map(([k, s]) => `<div><span class="muted">${esc(k)}</span> ${pill(s)}</div>`).join('')}</div>
        <h2 style="margin-top:16px">Data quality</h2>${caveats}
      </section>
    </div>`;

  const ds = (label, data, color, extra = {}) => ({ label, data, borderColor: color, backgroundColor: color, pointRadius: 0, borderWidth: 1.5, spanGaps: true, ...extra });
  chart($('#researchPriceChart'), {
    type: 'line',
    data: {
      labels: chartData.dates,
      datasets: [
        ds('Close', chartData.close, css('--ink'), { borderWidth: 2 }),
        ds('SMA 21', chartData.sma21, sc(7), { borderWidth: 1.2 }),
        ds('SMA 51', chartData.sma51, sc(5), { borderWidth: 1.2 }),
        ds('SMA 50', chartData.sma50, sc(3)),
        ds('SMA 200', chartData.sma200, sc(2)),
        ds('Bollinger upper', chartData.bbUpper, css('--line'), { borderDash: [3, 3], borderWidth: 1 }),
        ds('Bollinger lower', chartData.bbLower, css('--line'), { borderDash: [3, 3], borderWidth: 1 }),
        ds('Donchian high', chartData.donchianHigh, sc(4), { borderDash: [4, 3], borderWidth: 1 }),
        ds('Donchian low', chartData.donchianLow, sc(4), { borderDash: [4, 3], borderWidth: 1 }),
        ds('VWAP 20', chartData.vwap, sc(5), { borderDash: [2, 2], borderWidth: 1 }),
      ],
    },
    options: baseChartOptions(),
  });
  chart($('#researchRsiChart'), {
    type: 'line',
    data: { labels: chartData.dates, datasets: rsiDatasets(chartData, ds) },
    options: baseChartOptions({ scales: { x: { display: false }, y: { min: 0, max: 100, ticks: { stepSize: 30, color: css('--ink-3') }, grid: { color: css('--line') } } } }),
  });
  chart($('#researchMacdChart'), {
    type: 'bar',
    data: { labels: chartData.dates, datasets: [{ label: 'MACD hist', data: chartData.macdHist, backgroundColor: chartData.macdHist.map((v) => (v == null ? 'transparent' : v >= 0 ? css('--pos') : css('--neg'))) }] },
    options: baseChartOptions({ plugins: { legend: { display: false } } }),
  });
  chart($('#researchStochChart'), {
    type: 'line',
    data: { labels: chartData.dates, datasets: [ds('%K', chartData.stochK, sc(3)), ds('%D', chartData.stochD, sc(2))] },
    options: baseChartOptions({ scales: { x: { display: false }, y: { min: 0, max: 100, ticks: { stepSize: 25, color: css('--ink-3') }, grid: { color: css('--line') } } } }),
  });
  chart($('#researchObvChart'), {
    type: 'line',
    data: { labels: chartData.dates, datasets: [ds('OBV', chartData.obv, sc(5), { fill: true, backgroundColor: css('--sell-bg') })] },
    options: baseChartOptions({ plugins: { legend: { display: false } } }),
  });
  chart($('#researchAdxChart'), {
    type: 'line',
    data: { labels: chartData.dates, datasets: [ds('ADX', chartData.adx, sc(4)), ds('+DI', chartData.plusDI, css('--pos')), ds('−DI', chartData.minusDI, css('--neg'))] },
    options: baseChartOptions(),
  });
  wireSectorStress(params.portfolioId);
}

views.research = async () => {
  const p = currentPortfolio();
  const inv = currentInvestor();
  const ticker = state.prefill?.ticker || state.researchTicker || 'AAPL';
  state.prefill = null;
  main.innerHTML = `
    <h1>Research</h1>
    <p class="lede">What a trader checks before buying one stock: trend, momentum, risk and how it compares with the market. The app calculates every number; the written summary only describes those numbers and never places or changes an order.</p>
    <form class="inline" id="researchForm">
      <label class="field">Ticker<input name="ticker" value="${esc(ticker)}" required style="width:110px;text-transform:uppercase" /></label>
      <label class="field">Horizon
        <select name="horizon">${[1, 2, 5].map((h) => `<option value="${h}" ${h === (p?.horizon_years ?? 1) ? 'selected' : ''}>${h} year${h > 1 ? 's' : ''}</option>`).join('')}</select>
      </label>
      <label class="field">Risk tolerance
        <select name="risk">${['LOW', 'MEDIUM', 'HIGH'].map((l) => `<option ${l === (inv?.risk_tolerance ?? 'MEDIUM') ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </label>
      <button>Analyze</button>
    </form>
    <div id="researchOut" style="margin-top:16px"><div class="empty">Loading analytics…</div></div>`;

  const run = (btn) => busy(btn, async () => {
    const f = Object.fromEntries(new FormData($('#researchForm')));
    const t = String(f.ticker || '').trim().toUpperCase();
    if (!t) throw new Error('Enter a ticker');
    const params = { horizon: Number(f.horizon), risk: f.risk, portfolioId: state.portfolioId || null };
    const query = briefQuery({ ticker: t }, params);
    const [a, chartData, pr, ai, sectorScenario] = await Promise.all([
      api(`/stocks/${encodeURIComponent(t)}/analytics?${query}`),
      api(`/stocks/${encodeURIComponent(t)}/chart?years=${chartYears()}&interval=DAILY`),
      params.portfolioId
        ? api(`/portfolios/${params.portfolioId}/risk`).catch(() => null)
        : Promise.resolve(null),
      api('/ai/status').catch(() => ({ mode: 'template' })),
      params.portfolioId
        ? api(`/portfolios/${params.portfolioId}/stress`, { method: 'POST', body: { sectorShocks: {} } })
        : Promise.resolve(null),
    ]);
    state.researchTicker = t;
    renderResearch(a, chartData, params, pr, sectorScenario);
    if (ai.mode === 'llm') {
      const panel = $('#briefPanel');
      if (panel) panel.outerHTML = briefPlaceholder('prompt', 'LLM mode is configured. Generate the brief on demand; the analytics above are already complete.');
      wireBriefActions(a, params);
    } else {
      await loadBrief(a, params);
    }
  });
  $('#researchForm').addEventListener('submit', (e) => { e.preventDefault(); run(e.submitter); });
  await run($('#researchForm button'));
};

// Typeahead for a ticker input: matches the typed text against ticker symbols and company
// names (server merges the local universe with Yahoo symbol search). Arrow keys move,
// Enter or click picks, Escape closes. `onPick` runs after the input is filled in;
// `onExact` runs when the typed text is itself one of the suggested tickers.
// With `actions`, each row also offers Analyze / Trade buttons and `onPick` gets the choice.
function tickerSuggest(input, list, onPick, onExact, { actions = false } = {}) {
  let items = [];
  let active = -1;
  let seq = 0;
  let timer;
  let suppressed = false; // closed by Escape, a pick or blur: late results must not reopen it
  const close = () => {
    suppressed = true;
    list.hidden = true;
    active = -1;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  };
  const mark = (text, needle) => {
    const i = text.toUpperCase().indexOf(needle);
    if (!needle || i < 0) return esc(text);
    return `${esc(text.slice(0, i))}<mark>${esc(text.slice(i, i + needle.length))}</mark>${esc(text.slice(i + needle.length))}`;
  };
  const highlight = (i) => {
    active = i;
    list.querySelectorAll('[role=option]').forEach((li, k) => li.setAttribute('aria-selected', String(k === i)));
    const li = list.children[i];
    if (li) { input.setAttribute('aria-activedescendant', li.id); li.scrollIntoView({ block: 'nearest' }); }
  };
  const render = (needle, note) => {
    if (!items.length) {
      list.innerHTML = `<li class="ac-empty">${esc(note || `No US stocks match "${needle}"`)}</li>`;
    } else {
      list.innerHTML = items.map((it, i) => `
        <li id="${list.id}-opt${i}" role="option" aria-selected="false" data-i="${i}">
          <span class="ac-ticker">${mark(it.ticker, needle)}</span>
          <span class="ac-name">${mark(it.name || '', needle)}</span>
          <span class="ac-tag">${it.inUniverse ? 'Universe' : esc(it.type === 'ETF' ? 'ETF' : it.exchange || it.sector || '')}${actions
            ? `<span class="ac-acts"><button type="button" class="small ghost" tabindex="-1" data-act="research">Analyze</button><button type="button" class="small" tabindex="-1" data-act="trade">Trade</button></span>`
            : ''}</span>
        </li>`).join('') + (note ? `<li class="ac-empty">${esc(note)}</li>` : '');
    }
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    active = -1;
  };
  const pick = (i, act) => {
    const it = items[i];
    if (!it) return;
    input.value = it.ticker;
    close();
    onPick?.(it, act);
  };
  const search = async () => {
    const text = input.value.trim();
    if (!text) { close(); return; }
    const mine = ++seq;
    try {
      const r = await api(`/stocks/search?q=${encodeURIComponent(text)}&limit=10`);
      if (mine !== seq || input.value.trim() !== text) return; // a newer keystroke won
      // An exact ticker still loads its quote even if the list was closed meanwhile.
      if (r.results.some((it) => it.ticker === text.toUpperCase())) onExact?.();
      if (suppressed || document.activeElement !== input) return;
      items = r.results;
      render(text.toUpperCase(), r.remote === 'unavailable' ? 'Showing saved stocks only; live search is unavailable.' : '');
    } catch {
      if (mine === seq) close();
    }
  };
  input.addEventListener('input', () => { suppressed = false; clearTimeout(timer); timer = setTimeout(search, 150); });
  input.addEventListener('focus', () => { if (input.value.trim()) { suppressed = false; search(); } });
  input.addEventListener('keydown', (e) => {
    // Escape also counts before the list has appeared, so a search still loading stays closed.
    if (e.key === 'Escape') { if (!list.hidden) e.preventDefault(); close(); return; }
    if (list.hidden) {
      if (e.key === 'ArrowDown' && input.value.trim()) { e.preventDefault(); suppressed = false; search(); }
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); highlight(Math.min(items.length - 1, active + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); highlight(Math.max(0, active - 1)); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); pick(active); }
    else if (e.key === 'Tab' && active >= 0) pick(active);
  });
  // mousedown (not click) so the choice lands before the input's blur closes the list.
  list.addEventListener('mousedown', (e) => {
    const li = e.target.closest('[role=option]');
    if (!li) return;
    e.preventDefault();
    pick(Number(li.dataset.i), e.target.closest('[data-act]')?.dataset.act);
  });
  input.addEventListener('blur', () => setTimeout(close, 100));
}

views.trade = async () => {
  if (needPortfolio()) return;
  const pre = state.prefill || {};
  state.prefill = null;
  main.innerHTML = `
    <h1>Trade</h1>
    <p class="lede">Buy or sell with simulated money; nothing is sent to a real broker. Market orders trade at the current price, limit orders wait for your price, and stop orders trade once the price crosses your stop. Add a stop-loss to a buy to sell automatically if the price falls.</p>
    <div class="grid two">
      <section class="card">
        <h2>New order</h2>
        <form id="orderForm" class="stack" style="gap:12px">
          <div class="inline" style="display:flex;gap:10px;flex-wrap:wrap">
            <div class="field ac">
              <label for="tickerInput">Ticker</label>
              <input id="tickerInput" name="ticker" value="${esc(pre.ticker ?? '')}" required autocomplete="off" spellcheck="false"
                placeholder="AAPL or Apple" style="width:150px;text-transform:uppercase"
                role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="tickerList" />
              <ul id="tickerList" class="ac-list" role="listbox" aria-label="Matching stocks" hidden></ul>
            </div>
            <div class="seg-field" role="radiogroup" aria-label="Buy or sell">Side
              <div class="seg side">
                <input type="radio" id="sideBuy" name="side" value="BUY" checked /><label for="sideBuy">Buy</label>
                <input type="radio" id="sideSell" name="side" value="SELL" /><label for="sideSell">Sell</label>
              </div>
            </div>
            <div class="field">
              <label for="qtyInput">Shares</label>
              <div class="stepper">
                <button type="button" data-step="-1" aria-label="One share fewer">−</button>
                <input id="qtyInput" name="quantity" type="number" min="1" step="1" value="10" required inputmode="numeric" />
                <button type="button" data-step="1" aria-label="One share more">+</button>
              </div>
            </div>
          </div>
          <div class="inline" style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">
            <div class="seg-field" role="radiogroup" aria-label="Order type">Order type
              <div class="seg">
                <input type="radio" id="typeMarket" name="type" value="MARKET" checked /><label for="typeMarket" title="Trade now at the current price">Market</label>
                <input type="radio" id="typeLimit" name="type" value="LIMIT" /><label for="typeLimit" title="Trade only at your price or better">Limit</label>
                <input type="radio" id="typeStop" name="type" value="STOP" /><label for="typeStop" title="Trade at the market once the price crosses your stop">Stop</label>
              </div>
            </div>
            <label class="field" id="limitField" hidden>Limit price<input name="limitPrice" type="number" min="0.01" step="0.01" style="width:120px" /></label>
            <label class="field" id="stopField" hidden>Stop price<input name="stopPrice" type="number" min="0.01" step="0.01" style="width:120px" /></label>
          </div>
          <div id="stopLossRow" class="stop-loss">
            <label class="check"><input type="checkbox" name="useStopLoss" /> Add a stop-loss</label>
            <div class="stop-loss-inputs" id="stopLossInputs" hidden>
              <label class="field">Sell if price falls to<input name="stopLossPrice" type="number" min="0.01" step="0.01" style="width:120px" /></label>
              <div class="sl-presets" role="group" aria-label="Stop-loss distance">
                ${[3, 5, 10].map((p) => `<button type="button" class="small ghost" data-sl="${p}">−${p}%</button>`).join('')}
              </div>
            </div>
          </div>
          <div id="stopHint" class="note" hidden></div>
          <div id="quoteBox" class="muted">Enter a ticker to see its quote.</div>
          <div id="orderPreview" class="order-preview" hidden></div>
          <div><button id="placeBtn" class="big buy">Place order</button></div>
        </form>
      </section>
      <section class="card">
        <h2>Portfolio funds</h2>
        <div id="fundsBox"><span class="spinner"></span></div>
      </section>
    </div>
    <section class="card" style="margin-top:16px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
        <h2 style="margin:0">Orders</h2>
        <button class="small ghost" id="cycleBtn">Run trading cycle now</button>
      </div>
      <div id="ordersBox"></div>
    </section>`;

  const form = $('#orderForm');
  let quoteTimer;
  let quoteBusy = false;
  let quoted = null; // ticker whose quote is on screen; the 5 s refresh only follows it
  let lastPrice = null; // that ticker's latest price, for stop defaults and the risk hint
  let holdingsNow = []; // current holdings, so a sell stop can show the result vs average cost

  // Which price fields apply: LIMIT → limit price; STOP → stop price; a MARKET or LIMIT
  // buy can carry an optional stop-loss. The hint explains what the stop will do in money.
  const syncOrderFields = () => {
    const type = form.type.value;
    const buy = form.side.value === 'BUY';
    $('#limitField').hidden = type !== 'LIMIT';
    $('#stopField').hidden = type !== 'STOP';
    $('#stopLossRow').hidden = !(buy && type !== 'STOP');
    $('#stopLossInputs').hidden = $('#stopLossRow').hidden || !form.useStopLoss.checked;
    if (type === 'STOP' && !form.stopPrice.value && lastPrice) {
      form.stopPrice.value = (lastPrice * (buy ? 1.05 : 0.95)).toFixed(2);
    }
    if (!$('#stopLossInputs').hidden && !form.stopLossPrice.value && lastPrice) {
      form.stopLossPrice.value = (entryPrice() * 0.95).toFixed(2);
    }
    renderStopHint();
  };
  // Live summary under the form: what the order does, its estimated cost or proceeds,
  // and what is left; the main button says the same thing ("Buy 10 AAPL").
  let fundsNow = null;
  const renderPreview = () => {
    const side = form.side.value;
    const qty = Number(form.quantity.value) || 0;
    const t = form.ticker.value.trim().toUpperCase();
    const btn = $('#placeBtn');
    btn.className = `big ${side === 'BUY' ? 'buy' : 'sell'}`;
    btn.textContent = t && qty ? `${side === 'BUY' ? 'Buy' : 'Sell'} ${qty} ${t}` : 'Place order';
    const box = $('#orderPreview');
    const type = form.type.value;
    const px = type === 'LIMIT' && Number(form.limitPrice.value) > 0 ? Number(form.limitPrice.value)
      : type === 'STOP' && Number(form.stopPrice.value) > 0 ? Number(form.stopPrice.value) : lastPrice;
    if (!t || !qty || !px || t !== quoted) { box.hidden = true; return; }
    const amount = px * qty;
    let right = '';
    if (side === 'BUY' && fundsNow) {
      const left = fundsNow.availableCash - amount;
      right = left < 0
        ? `<span class="warn">Needs ${usd(amount)}; only ${usd(fundsNow.availableCash)} available</span>`
        : `<span class="muted">Leaves ${usd(left)} available</span>`;
    } else if (side === 'SELL') {
      const h = holdingsNow.find((x) => x.ticker === t);
      const free = h ? h.shares - h.reservedShares : 0;
      right = free < qty
        ? `<span class="warn">You have ${free} free share${free === 1 ? '' : 's'} of ${esc(t)}</span>`
        : `<span class="muted">${h ? `${usd((px - h.avgCost) * qty)} vs. your average cost` : ''}</span>`;
    }
    const verb = side === 'BUY' ? 'Estimated cost' : 'Estimated proceeds';
    const basis = type === 'MARKET' ? 'at the current price' : type === 'LIMIT' ? 'at your limit' : 'at your stop';
    box.innerHTML = `<span>${verb} <strong>${usd(amount)}</strong> <span class="muted">${qty} × ${usd(px)} ${basis}</span></span>${right}`;
    box.hidden = false;
  };
  const entryPrice = () => (form.type.value === 'LIMIT' && Number(form.limitPrice.value) > 0 ? Number(form.limitPrice.value) : lastPrice);
  const renderStopHint = () => {
    const hint = $('#stopHint');
    const qty = Number(form.quantity.value) || 0;
    const t = form.ticker.value.trim().toUpperCase();
    let text = '';
    if (form.type.value === 'STOP') {
      const stop = Number(form.stopPrice.value);
      if (stop > 0 && lastPrice) {
        const dist = stop / lastPrice - 1;
        if (form.side.value === 'SELL') {
          const h = holdingsNow.find((x) => x.ticker === t);
          const vsCost = h ? ` Compared with your average cost ${usd(h.avgCost)}, that is ${usd((stop - h.avgCost) * qty)} if it fills at the stop.` : '';
          text = `Sells ${qty} ${esc(t)} at the market if the price falls to ${usd(stop)} (${pct(dist, 1)} from ${usd(lastPrice)}).${vsCost} A sudden drop can fill below the stop.`;
        } else {
          text = `Buys ${qty} ${esc(t)} at the market if the price rises to ${usd(stop)} (${pct(dist, 1)} from ${usd(lastPrice)}).`;
        }
      }
    } else if (!$('#stopLossInputs').hidden) {
      const sl = Number(form.stopLossPrice.value);
      const entry = entryPrice();
      if (sl > 0 && entry) {
        text = sl >= entry
          ? `The stop-loss must be below the buy price ${usd(entry)}.`
          : `After the buy fills, a stop order sells all ${qty} shares if ${esc(t)} falls to ${usd(sl)} (${pct(sl / entry - 1, 1)}). Planned maximum loss about ${usd((entry - sl) * qty)}, more if the price gaps down.`;
      }
    }
    hint.hidden = !text;
    hint.innerHTML = text;
  };
  // Side and type are radio groups, so listen on the form rather than on one element.
  form.addEventListener('change', (e) => {
    if (['type', 'side', 'useStopLoss'].includes(e.target.name)) syncOrderFields();
    renderPreview();
  });
  form.addEventListener('input', (e) => {
    if (['quantity', 'stopPrice', 'stopLossPrice', 'limitPrice'].includes(e.target.name)) renderStopHint();
    renderPreview();
  });
  form.querySelectorAll('[data-step]').forEach((b) => b.addEventListener('click', () => {
    form.quantity.value = Math.max(1, (Number(form.quantity.value) || 0) + Number(b.dataset.step));
    renderStopHint();
    renderPreview();
  }));
  $('#stopLossRow').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sl]');
    if (!b || !entryPrice()) return;
    form.stopLossPrice.value = (entryPrice() * (1 - Number(b.dataset.sl) / 100)).toFixed(2);
    renderStopHint();
  });
  syncOrderFields();
  const showQuote = async () => {
    const t = form.ticker.value.trim().toUpperCase();
    if (!t || quoteBusy) return;
    quoteBusy = true;
    if (t !== quoted) $('#quoteBox').innerHTML = '<span class="spinner"></span>Loading quote…';
    try {
      const qt = await api(`/stocks/${encodeURIComponent(t)}/quote`);
      // A new stock gets fresh price defaults instead of the previous stock's prices.
      const newStock = qt.ticker !== quoted;
      if (newStock) form.limitPrice.value = form.stopPrice.value = form.stopLossPrice.value = '';
      quoted = qt.ticker;
      lastPrice = qt.price ?? null;
      const sim = qt.source === 'simulated';
      const range = qt.dayLow != null && qt.dayHigh != null ? ` · day ${usd(qt.dayLow)}–${usd(qt.dayHigh)}` : '';
      $('#quoteBox').innerHTML = `<strong>${esc(qt.ticker)}</strong> ${esc(qt.company_name)} · <strong>${usd(qt.price)}</strong> ` +
        `${sim ? '<span class="pill SIM">SIM</span>' : pill(qt.status)} ` +
        `${qt.changePct != null ? `<span class="${signCls(qt.changePct)}">${pct(qt.changePct, 2)}</span> ` : ''}` +
        `<span class="muted">as of ${qt.asOf ? new Date(qt.asOf).toLocaleString() : '—'}${sim ? ` · simulated from ${esc(qt.underlyingSource ?? 'cached close')}${range}` : qt.source ? ' · ' + esc(qt.source) : ''}${qt.marketState ? ` · ${esc(qt.marketState)} · ${esc(qt.note)}` : ''}</span>`;
      if (!form.limitPrice.value && qt.price) form.limitPrice.value = qt.price.toFixed(2);
      if (newStock) syncOrderFields(); else renderStopHint();
      renderPreview();
    } catch (err) {
      quoted = null;
      lastPrice = null;
      $('#quoteBox').innerHTML = `<span class="neg">${esc(err.message)}</span>`;
    } finally {
      quoteBusy = false;
    }
  };
  // Typing a partial symbol or a company name only updates the suggestions; a quote is
  // loaded once the text is an exact ticker from the list, or a suggestion is picked.
  form.ticker.addEventListener('input', () => {
    clearTimeout(quoteTimer);
    const t = form.ticker.value.trim().toUpperCase();
    if (t === quoted) return;
    quoted = null;
    $('#quoteBox').innerHTML = `<span class="muted">${t ? 'Pick a stock from the list to see its quote.' : 'Enter a ticker to see its quote.'}</span>`;
  });
  tickerSuggest(form.ticker, $('#tickerList'), () => { clearTimeout(quoteTimer); showQuote(); },
    () => { clearTimeout(quoteTimer); quoteTimer = setTimeout(showQuote, 300); });
  state.timers.push(setInterval(() => { if (quoted && form.ticker.value.trim().toUpperCase() === quoted) showQuote(); }, 5000));
  if (pre.ticker) showQuote();

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    // Send only the price fields that apply to this order type.
    if (body.type !== 'LIMIT') delete body.limitPrice;
    if (body.type !== 'STOP') delete body.stopPrice;
    if ($('#stopLossInputs').hidden) delete body.stopLossPrice;
    delete body.useStopLoss;
    busy(e.submitter, async () => {
      const res = await fetch('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, portfolioId: state.portfolioId, quantity: Number(body.quantity) }) });
      const o = await res.json();
      if (!res.ok && res.status !== 422) throw new Error(o.error);
      toast(orderMessage(o), o.status === 'REJECTED');
      refresh();
    });
  });
  $('#cycleBtn').addEventListener('click', (e) => busy(e.target, async () => {
    const r = await api('/engine/cycle?force=1', { method: 'POST' });
    toast(`Cycle: ${r.basketsSubmitted} basket(s) submitted, ${r.ordersFilled} filled, ${r.ordersWaiting} waiting`);
    refresh();
  }));

  async function refresh() {
    const [s, orders] = await Promise.all([api(`/portfolios/${state.portfolioId}`), api(`/portfolios/${state.portfolioId}/orders`)]);
    holdingsNow = s.holdings;
    fundsNow = s;
    renderPreview();
    $('#fundsBox').innerHTML = `<dl class="facts">
      <dt>Cash</dt><dd>${usd(s.cash)}</dd><dt>Reserved for open buys</dt><dd>${usd(s.reservedCash)}</dd>
      <dt>Available</dt><dd><strong>${usd(s.availableCash)}</strong></dd>
      ${s.holdings.map((h) => `<dt>${esc(h.ticker)}</dt><dd>${h.shares} sh${h.reservedShares ? ` (${h.reservedShares} reserved)` : ''}</dd>`).join('')}
    </dl>`;
    $('#ordersBox').innerHTML = ordersTable(orders, true);
    main.querySelectorAll('[data-cancel]').forEach((b) => b.addEventListener('click', () => busy(b, async () => {
      await api(`/orders/${b.dataset.cancel}/cancel`, { method: 'POST' });
      toast(`Order #${b.dataset.cancel} cancelled`);
      refresh();
    })));
  }
  await refresh();
  state.timers.push(setInterval(refresh, 5000));
};

views.hedge = async () => {
  if (needPortfolio()) return;
  main.innerHTML = `
    <h1>Coupled investment (hedge)</h1>
    <p class="lede">Finds long-only weights that minimise the historical variance of a group of stocks (UC-6). No short selling: every weight is ≥ 0 and weights sum to 100%. All legs execute together or none do.</p>
    <div class="grid two">
      <section class="card">
        <h2>1 · Pick legs</h2>
        <form class="inline" id="optForm">
          <label class="field" style="flex:1;min-width:220px">Tickers (comma separated)<input name="tickers" id="legInput" value="KO, XOM, NEE, AAPL" required /></label>
          <label class="field">Window<select name="windowDays"><option value="126">6 months</option><option value="252" selected>1 year</option><option value="504">2 years</option></select></label>
          <button>Optimize</button>
        </form>
        <div id="candBox" style="margin-top:14px"><button class="small ghost" id="candBtn">Suggest low-correlation candidates</button></div>
      </section>
      <section class="card">
        <h2>2 · Proposed weights</h2>
        <div id="optOut"><div class="empty">Run the optimizer to see weights and volatility.</div></div>
      </section>
    </div>
    <section class="card" style="margin-top:16px">
      <h2>Hedges in this portfolio</h2>
      <div id="hedgeList"></div>
    </section>`;

  $('#candBtn').addEventListener('click', (e) => busy(e.target, async () => {
    const r = await api(`/portfolios/${state.portfolioId}/hedge-candidates`);
    $('#candBox').innerHTML = `<p class="note" style="margin-top:0">Least correlated with ${r.basedOnHoldings ? 'your holdings' : 'a sample basket'} (${r.base.join(', ')}):</p>
      <div style="display:flex;gap:6px;flex-wrap:wrap">${r.candidates.map((c) => `<button class="small ghost" data-add="${esc(c.ticker)}" title="${esc(c.sector)}">${esc(c.ticker)} · ρ ${c.avgCorrelation.toFixed(2)}</button>`).join('')}</div>`;
    main.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => {
      const cur = $('#legInput').value.split(',').map((s) => s.trim()).filter(Boolean);
      if (!cur.includes(b.dataset.add)) $('#legInput').value = [...cur, b.dataset.add].join(', ');
    }));
  }));

  $('#optForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const tickers = f.tickers.split(',').map((s) => s.trim()).filter(Boolean);
    busy(e.submitter, async () => {
      const r = await api('/hedges/optimize', { method: 'POST', body: { tickers, windowDays: Number(f.windowDays) } });
      const reduction = 1 - r.expectedVolatility / r.equalWeightVolatility;
      $('#optOut').innerHTML = `
        <div class="table-wrap"><table><thead><tr><th>Ticker</th><th class="num">Weight</th><th class="num">Own vol (ann.)</th></tr></thead>
        <tbody>${r.legs.map((l) => `<tr><td><strong>${esc(l.ticker)}</strong></td><td class="num">${(l.weight * 100).toFixed(1)}%</td><td class="num">${(l.annualVolatility * 100).toFixed(1)}%</td></tr>`).join('')}</tbody></table></div>
        <dl class="facts">
          <dt>Expected volatility</dt><dd><strong>${(r.expectedVolatility * 100).toFixed(2)}%</strong> / yr</dd>
          <dt>Equal-weight volatility</dt><dd>${(r.equalWeightVolatility * 100).toFixed(2)}% / yr</dd>
          <dt>Reduction</dt><dd class="${signCls(reduction)}">${(reduction * 100).toFixed(1)}%</dd>
          <dt>Window</dt><dd>${r.from} → ${r.to}</dd>
        </dl>
        <form class="inline" id="execForm" style="margin-top:14px">
          <label class="field">Amount to invest ($)<input name="amount" type="number" min="1" step="0.01" value="10000" required /></label>
          <button>Execute all legs</button>
        </form>`;
      $('#execForm').addEventListener('submit', (ev) => {
        ev.preventDefault();
        const amount = Number(new FormData(ev.target).get('amount'));
        busy(ev.submitter, async () => {
          const h = await api('/hedges', { method: 'POST', body: { portfolioId: state.portfolioId, tickers, amount, windowDays: Number(f.windowDays) } });
          toast(`Hedge #${h.hedgeId} executed: ${h.legs.filter((l) => l.shares).length} legs filled`);
          loadHedges();
        });
      });
    });
  });

  async function loadHedges() {
    const hs = await api(`/portfolios/${state.portfolioId}/hedges`);
    $('#hedgeList').innerHTML = hs.length ? `<div class="table-wrap"><table>
      <thead><tr><th>#</th><th>Status</th><th>Legs</th><th class="num">Amount</th><th class="num">Expected vol</th><th>Created</th><th></th></tr></thead>
      <tbody>${hs.map((h) => `<tr><td class="mono">${h.hedgeId}</td><td>${pill(h.status)}</td>
        <td>${h.legs.map((l) => `${esc(l.ticker)} ${(l.weight * 100).toFixed(0)}% <span class="muted">(${l.shares} sh)</span>`).join(' · ')}</td>
        <td class="num">${usd(h.amount)}</td><td class="num">${(h.expectedVolatility * 100).toFixed(2)}%</td>
        <td class="muted">${new Date(h.createdAt).toLocaleString()}</td>
        <td>${h.status === 'OPEN' ? `<button class="small danger" data-unwind="${h.hedgeId}">Unwind</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">No coupled investments yet.</div>';
    main.querySelectorAll('[data-unwind]').forEach((b) => b.addEventListener('click', () => busy(b, async () => {
      await api(`/hedges/${b.dataset.unwind}/unwind`, { method: 'POST' });
      toast(`Hedge #${b.dataset.unwind} unwound`);
      loadHedges();
    })));
  }
  loadHedges();
};

views.baskets = async () => {
  main.innerHTML = `
    <h1>Basket trades</h1>
    <p class="lede">MARKET orders from different investors for the same ticker and side are pooled until the cutoff, then filled together at one shared quote (UC-7). A basket with only one investor at cutoff is processed individually.</p>
    <div style="margin-bottom:12px"><button class="ghost" id="cycleBtn">Run trading cycle now</button></div>
    <div id="basketList"></div>`;
  $('#cycleBtn').addEventListener('click', (e) => busy(e.target, async () => {
    const r = await api('/engine/cycle?force=1', { method: 'POST' });
    toast(`Cycle: ${r.basketsSubmitted} basket(s) submitted, ${r.ordersFilled} filled`);
    refresh();
  }));
  async function refresh() {
    const { baskets, windowSec } = await api('/baskets');
    $('#basketList').innerHTML = baskets.length ? `<div class="stack">${baskets.map((b) => {
      const left = Math.max(0, Math.round((Date.parse(b.windowEnd) - Date.now()) / 1000));
      return `<section class="card">
        <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px">
          <h2 style="margin:0">Basket #${b.basketId} · ${pill(b.side)} ${esc(b.ticker)} · ${b.totalQuantity} sh</h2>
          <div>${pill(b.status)} ${b.status === 'OPEN' ? `<span class="mono muted">cutoff in ${left}s</span>` : b.fillPrice ? `<span class="mono">@ ${usd(b.fillPrice)}</span>` : ''}</div>
        </div>
        ${b.reason ? `<p class="note">${esc(b.reason)}</p>` : ''}
        <div class="table-wrap" style="margin-top:8px"><table><thead><tr><th>Order</th><th>Investor</th><th>Portfolio</th><th class="num">Qty</th><th>Status</th><th class="num">Fill</th></tr></thead>
        <tbody>${b.members.map((m) => `<tr><td class="mono">#${m.orderId}</td><td>${esc(m.investorName)}</td><td class="mono">#${m.portfolioId}</td><td class="num">${m.quantity}</td><td>${pill(m.status)}</td><td class="num">${m.fillPrice ? usd(m.fillPrice) : '—'}</td></tr>`).join('')}</tbody></table></div>
      </section>`;
    }).join('')}</div>` : `<div class="empty">No baskets yet. Place MARKET orders for the same ticker from two investors within ${windowSec}s.</div>`;
  }
  await refresh();
  state.timers.push(setInterval(refresh, 2000));
};

views.simulation = async () => {
  const config = await api('/simulations/strategies');
  main.innerHTML = `<h1>Historical trading simulation</h1>
    <p class="lede">Replay a chosen trading algorithm against cached daily OHLC prices. Each run uses an isolated cash account with whole shares, execution costs and protective exits.</p>
    <form id="simulationForm" class="stack">
      <div class="inline" style="display:flex;gap:10px;flex-wrap:wrap">
        <label class="field">Ticker<input name="ticker" value="AAPL" required style="width:100px" /></label>
        <label class="field">Algorithm<select name="strategy">${config.strategies.map(s => `<option value="${esc(s.key)}" ${s.key === 'EMA_TREND' ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></label>
        <label class="field">Signal cadence<select name="frequency">${config.frequencies.map(f => `<option>${esc(f)}</option>`).join('')}</select></label>
        <label class="field">Starting cash ($)<input type="number" name="initialCash" value="100000" min="1" max="1000000000" step="0.01" required /></label>
      </div>
      <div class="inline" style="display:flex;gap:10px;flex-wrap:wrap">
        <label class="field">Maximum allocation (%)<input type="number" name="allocationPct" value="25" min="0.1" max="100" step="0.1" required /></label>
        <label class="field">Planned risk per entry (%)<input type="number" name="riskPct" value="1" min="0.01" max="10" step="0.01" required /></label>
        <label class="field">Stop distance (ATR)<input type="number" name="stopAtr" value="2" min="0.1" max="10" step="0.1" required /></label>
        <label class="field">Profit target (risk multiple; 0 = off)<input type="number" name="takeProfitR" value="3" min="0" max="20" step="0.1" required /></label>
        <label class="field">Trailing stop<select name="trailingStop"><option value="true">Enabled</option><option value="false">Disabled</option></select></label>
        <label class="field">Execution costs (bps per side)<input type="number" name="costBps" value="${config.costBps || 10}" min="0" max="1000" step="0.1" required /></label>
      </div>
      <div class="inline" style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end">
        <label class="field">From (blank = latest 252 bars)<input type="date" name="from" /></label>
        <label class="field">Through<input type="date" name="to" /></label>
        <button>Run simulation</button>
      </div>
    </form>
    <p class="note" id="simulationRule"></p>
    <div id="simulationOut"><p class="note">Choose settings and run. Opening gaps can exceed the planned stop risk. No run is selected automatically from future results.</p></div>`;
  const form = $('#simulationForm');
  const showRule = () => { $('#simulationRule').textContent = config.strategies.find(s => s.key === form.elements.strategy.value).rules; };
  showRule();
  form.elements.strategy.addEventListener('change', showRule);
  form.addEventListener('submit', e => {
    e.preventDefault();
    const fields = Object.fromEntries(new FormData(form));
    const options = { ...fields, trailingStop: fields.trailingStop === 'true' };
    for (const key of ['initialCash','stopAtr','takeProfitR','costBps']) options[key] = Number(fields[key]);
    options.allocationPct = Number(fields.allocationPct) / 100;
    options.riskPct = Number(fields.riskPct) / 100;
    delete options.ticker;
    busy(e.submitter, async () => {
      const result = await api(`/simulations/${encodeURIComponent(fields.ticker)}`, { method: 'POST', body: options });
      if ($('#simulationOut')) renderSimulation(result);
    });
  });
};

function renderSimulation(r) {
  state.charts.forEach(c => c.destroy());
  state.charts = [];
  const s = r.summary;
  $('#simulationOut').innerHTML = `<section class="card" style="margin-top:16px">
    <h2>${esc(r.ticker)} · ${esc(r.strategyName)}</h2>
    <p class="note">${esc(r.from)} through ${esc(r.to)} · ${r.bars} bars · source ${esc(r.source)}${r.source === 'synthetic' ? ' (generated offline data)' : ''} · ${r.settings.costBps} bps per side</p>
    <div class="grid kpis">
      <div class="kpi"><div class="label">Final equity</div><div class="value">${usd(s.finalEquity)}</div></div>
      <div class="kpi"><div class="label">Strategy return</div><div class="value ${signCls(s.totalReturn)}">${pct(s.totalReturn, 2)}</div></div>
      <div class="kpi"><div class="label">Buy &amp; hold return (100% allocation)</div><div class="value ${signCls(s.benchmarkReturn)}">${pct(s.benchmarkReturn, 2)}</div></div>
      <div class="kpi"><div class="label">Maximum drawdown</div><div class="value neg">${pct(s.maxDrawdown, 2)}</div></div>
      <div class="kpi"><div class="label">Sharpe / volatility</div><div class="value">${num(s.sharpe)} / ${pct(s.volatility)}</div></div>
      <div class="kpi"><div class="label">Closed trades / win rate</div><div class="value">${s.closedTrades} / ${pct(s.winRate)}</div></div>
    </div>
    <p class="note">Fees ${usd(s.totalFees)} · ${s.executions} executions · ${s.skippedEntries} entries skipped by sizing · close-of-day exposure ${pct(s.exposure)}. Open position: ${r.openPosition ? `${r.openPosition.shares} shares at ${usd(r.openPosition.price)}, active stop ${usd(r.openPosition.stop)}` : 'none'}.</p>
    <div class="chart-box"><canvas id="simulationEquity"></canvas></div>
    <details><summary>Execution assumptions</summary><ul>${r.assumptions.map(a => `<li>${esc(a)}</li>`).join('')}</ul></details>
  </section>
  <section class="card" style="margin-top:16px"><h2>Trade ledger</h2>
    ${r.trades.length ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>Signal date</th><th>Side</th><th class="num">Shares</th><th class="num">Price</th><th class="num">Cost</th><th class="num">Cash after</th><th class="num">Realized P&amp;L</th><th>Reason</th></tr></thead><tbody>${r.trades.map(t => `<tr><td>${esc(t.date)}</td><td>${esc(t.signalDate ?? 'Protective exit')}</td><td>${pill(t.side)}</td><td class="num">${t.quantity}</td><td class="num">${usd(t.price)}</td><td class="num">${usd(t.fee)}</td><td class="num">${usd(t.cashAfter)}</td><td class="num ${signCls(t.realizedPnl)}">${usd(t.realizedPnl)}</td><td>${esc(t.reason)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="note">No fills under these settings. Try another period or strategy; the simulator does not fabricate trades.</p>'}
  </section>`;
  chart($('#simulationEquity'), {
    type: 'line',
    data: { labels: r.equity.map(p => p.date), datasets: [
      { label: 'Strategy equity', data: r.equity.map(p => p.equity), borderColor: css('--accent'), pointRadius: 0 },
      { label: 'Buy & hold: full initial capital', data: r.equity.map(p => p.benchmarkEquity), borderColor: sc(4), pointRadius: 0, borderDash: [5, 3] },
    ] }, options: baseChartOptions(),
  });
}

views.console = async () => {
  main.innerHTML = `<h1>Server console</h1><p class="lede">Every visible outcome is printed on the server console; this is the same feed.</p><div class="console" id="log"></div>`;
  async function refresh() {
    const rows = await api('/events');
    $('#log').innerHTML = rows.map((r) => `<div class="${r.level}"><time>${new Date(r.at).toLocaleTimeString()}</time>${esc(r.level.padEnd(5))} ${esc(r.message)}</div>`).join('') || '<span class="muted">No events yet.</span>';
  }
  await refresh();
  state.timers.push(setInterval(refresh, 3000));
};

// ---------- router ----------
async function render() {
  state.dash = null;
  state.charts.forEach((c) => c.destroy());
  state.charts = [];
  state.timers.forEach(clearInterval);
  state.timers = [];
  const view = location.hash.slice(1) || (state.portfolioId ? 'dashboard' : 'setup');
  document.querySelectorAll('#nav a').forEach((a) => {
    const active = a.dataset.view === view;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  main.innerHTML = '<p class="muted"><span class="spinner"></span>Loading…</p>';
  main.classList.remove('enter');
  try {
    await (views[view] || views.dashboard)();
  } catch (err) {
    main.innerHTML = `<h1>This page could not load</h1><p class="neg">${esc(err.message)}</p><p><button class="ghost" onclick="location.reload()">Reload</button></p>`;
  }
  // One short fade when a page opens, so it is clear the content changed.
  void main.offsetWidth;
  main.classList.add('enter');
  main.focus({ preventScroll: true });
}

// ---------- light / dark switch ----------
const SUN = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="3.2" stroke="currentColor" stroke-width="1.5"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
const MOON = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.5 9.6A5.6 5.6 0 0 1 6.4 2.5a5.6 5.6 0 1 0 7.1 7.1Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>';
const isDark = () => document.documentElement.dataset.theme
  ? document.documentElement.dataset.theme === 'dark'
  : matchMedia('(prefers-color-scheme: dark)').matches;
function paintThemeToggle() {
  const b = $('#themeToggle');
  b.innerHTML = isDark() ? SUN : MOON;
  b.title = isDark() ? 'Switch to light' : 'Switch to dark';
}
$('#themeToggle').addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch {}
  paintThemeToggle();
  render(); // charts read colors when drawn, so redraw them in the new theme
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (!document.documentElement.dataset.theme) { paintThemeToggle(); render(); }
});
paintThemeToggle();

// ---------- look up a stock (top bar) ----------
// Enter or click opens Research for the stock; the Trade button opens the order form.
const openStock = (it, act = 'research') => {
  $('#globalSearch').value = '';
  $('#globalSearch').blur();
  state.prefill = { ticker: it.ticker };
  if (location.hash === `#${act}`) render();
  else location.hash = act;
};
tickerSuggest($('#globalSearch'), $('#globalList'), openStock, null, { actions: true });
document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName) || document.activeElement?.isContentEditable;
  if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    $('#globalSearch').focus();
  }
});

window.addEventListener('hashchange', render);
await loadInvestors();
// News context is optional: only offer it when the server has a search API key.
try {
  state.newsEnabled = (await api('/news/status')).enabled;
} catch {
  state.newsEnabled = false;
}
render();
