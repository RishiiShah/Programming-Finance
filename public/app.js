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
    plugins: { legend: { labels: { color: ink, boxWidth: 12, font: { family: 'IBM Plex Sans' } } } },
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

views.dashboard = async () => {
  if (needPortfolio()) return;
  const [s, orders, hist] = await Promise.all([
    api(`/portfolios/${state.portfolioId}?announce=1`),
    api(`/portfolios/${state.portfolioId}/orders`),
    api(`/portfolios/${state.portfolioId}/history?limit=300`),
  ]);
  const okQuotes = s.holdings.filter((h) => h.quoteStatus === 'OK').length;
  const quoteTimes = s.holdings.map((h) => Date.parse(h.quoteAsOf)).filter(Number.isFinite);
  const oldestH = quoteTimes.length ? Math.max(0, Math.round((Date.now() - Math.min(...quoteTimes)) / 3_600_000)) : null;
  const dataLine = s.holdings.length
    ? `${okQuotes}/${s.holdings.length} quotes OK${oldestH != null ? ` · oldest ${oldestH}h` : ''}${s.dataSources.length ? ` · ${s.dataSources.join(' + ')}` : ''}`
    : 'no positions yet — prices are cached daily bars';
  main.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap">
      <div>
        <h1>${esc(s.name)}</h1>
        <p class="lede" style="margin-bottom:8px">${s.horizonYears}-year horizon · started with ${usd(s.initialCash)} · value = cash + Σ shares × latest valid quote.</p>
        <p class="note" style="margin:0 0 20px">Prices: ${esc(dataLine)} · equity history: ${hist.length} point(s)</p>
      </div>
      <button class="small ghost" id="dashRefresh">Refresh</button>
    </div>
    <div class="grid kpis">
      <div class="kpi"><div class="label">Total equity</div><div class="value">${usd(s.totalEquity)}</div><div class="sub ${signCls(s.totalReturn)}">${pct(s.totalReturn, 2)}</div></div>
      <div class="kpi"><div class="label">Available cash</div><div class="value">${usd(s.availableCash)}</div><div class="sub">${usd(s.reservedCash)} reserved</div></div>
      <div class="kpi"><div class="label">Market value</div><div class="value">${usd(s.marketValue)}</div><div class="sub">${s.holdings.length} positions${s.unpricedHoldings ? ` · ${s.unpricedHoldings} NO_DATA` : ''}</div></div>
      <div class="kpi"><div class="label">Unrealized P&amp;L</div><div class="value ${signCls(s.unrealizedPnl)}">${usd(s.unrealizedPnl)}</div></div>
      <div class="kpi"><div class="label">Realized P&amp;L</div><div class="value ${signCls(s.realizedPnl)}">${usd(s.realizedPnl)}</div></div>
    </div>
    <section class="card" style="margin-bottom:16px">
      <h2>Equity since inception</h2>
      ${hist.length > 1
        ? '<div class="chart-box short" style="height:220px"><canvas id="equityChart"></canvas></div>'
        : `<div class="empty">Recorded on creation, after each trade and once a minute — ${hist.length} point so far. Place an order to start the line.</div>`}
    </section>
    <div class="grid split">
      <section class="card">
        <h2>Holdings</h2>
        ${s.holdings.length ? `<div class="table-wrap"><table>
          <thead><tr><th>Ticker</th><th class="num">Shares</th><th class="num">Avg cost</th><th class="num">Last</th><th class="num">Value</th><th class="num">Unrealized</th><th>Quote</th></tr></thead>
          <tbody>${s.holdings.map((h) => `<tr>
            <td><strong>${esc(h.ticker)}</strong><div class="muted" style="font-size:11px;white-space:normal;max-width:120px">${esc(h.sector ?? '')}</div></td>
            <td class="num">${h.shares}${h.reservedShares ? ` <span class="muted">(${h.reservedShares} res.)</span>` : ''}</td>
            <td class="num">${usd(h.avgCost)}</td><td class="num">${usd(h.lastPrice)}</td><td class="num">${usd(h.marketValue)}</td>
            <td class="num ${signCls(h.unrealizedPnl)}">${usd(h.unrealizedPnl)}</td><td>${pill(h.quoteStatus)}</td></tr>`).join('')}
          </tbody></table></div>` : '<div class="empty">No positions yet. Try <a href="#suggestions">Suggestions</a> or <a href="#trade">Trade</a>.</div>'}
      </section>
      <section class="card">
        <h2>Allocation</h2>
        ${s.holdings.length
          ? '<div class="chart-box"><canvas id="allocChart"></canvas></div>'
          : '<div class="empty">Allocation appears once the portfolio holds positions.</div>'}
      </section>
    </div>
    <section class="card" style="margin-top:16px">
      <h2>Recent orders</h2>
      ${ordersTable(orders.slice(0, 10), false)}
    </section>`;

  const canvas = $('#allocChart');
  if (canvas) {
    const palette = ['#1f6f5c', '#3b8ea5', '#c38d2f', '#8a5a9e', '#b4544a', '#5a7d2a', '#2f5d8a', '#a0677c', '#6b7f86', '#9a8a3a'];
    const labels = ['Cash', ...s.holdings.map((h) => h.ticker)];
    const data = [s.cash, ...s.holdings.map((h) => h.marketValue ?? 0)];
    chart(canvas, {
      type: 'doughnut',
      data: { labels, datasets: [{ data, backgroundColor: [css('--ink-3'), ...labels.slice(1).map((_, i) => palette[i % palette.length])], borderColor: css('--surface'), borderWidth: 2 }] },
      options: { responsive: true, maintainAspectRatio: false, animation: false, plugins: { legend: { position: 'right', labels: { color: css('--ink-2'), boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => `${c.label}: ${usd(c.parsed)}` } } } },
    });
  }

  const eq = $('#equityChart');
  if (eq) {
    // Show clock times for a same-day session, dates once the history spans more than a day.
    const span = hist.length > 1 ? Date.parse(hist.at(-1).at) - Date.parse(hist[0].at) : 0;
    const label = (iso) => {
      const d = new Date(iso);
      if (span > 86_400_000) return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      const opts = { hour: '2-digit', minute: '2-digit' };
      if (span <= 600_000) opts.second = '2-digit';
      return d.toLocaleTimeString([], opts);
    };
    chart(eq, {
      type: 'line',
      data: {
        labels: hist.map((p) => label(p.at)),
        datasets: [
          { label: 'Equity', data: hist.map((p) => p.equity), borderColor: css('--accent'), backgroundColor: css('--accent-soft'), borderWidth: 2, pointRadius: 2, tension: 0.25, fill: true },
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
  $('#dashRefresh').addEventListener('click', () => render());
};

function ordersTable(orders, withCancel) {
  if (!orders.length) return '<div class="empty">No orders yet.</div>';
  return `<div class="table-wrap"><table>
    <thead><tr><th>#</th><th>Created</th><th>Side</th><th>Ticker</th><th class="num">Qty</th><th>Type</th><th>Status</th><th class="num">Reserved</th><th class="num">Fill</th><th>Group</th><th>Note</th>${withCancel ? '<th></th>' : ''}</tr></thead>
    <tbody>${orders.map((o) => `<tr>
      <td class="mono">${o.orderId}</td>
      <td class="muted mono">${new Date(o.createdAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
      <td>${pill(o.side)}</td><td><strong>${esc(o.ticker)}</strong></td><td class="num">${o.quantity}</td>
      <td>${o.type}${o.limitPrice ? ` @ ${usd(o.limitPrice)}` : ''}</td><td>${pill(o.status)}</td>
      <td class="num">${o.reservedCash ? usd(o.reservedCash) : o.reservedShares ? `${o.reservedShares} sh` : '—'}</td>
      <td class="num">${o.fillPrice ? usd(o.fillPrice) : '—'}</td>
      <td class="mono muted">${o.basketId ? `basket #${o.basketId}` : o.hedgeId ? `hedge #${o.hedgeId}` : ''}</td>
      <td class="muted" style="white-space:normal;max-width:260px">${esc(o.rejectReason ?? '')}</td>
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
        <p class="note">Sector cap ${r.sectorCap} per sector · ${r.suggestions[0]?.windowCount ?? 0} historical windows per stock · ${r.suggestions.some((s) => s.source === 'synthetic') ? 'Some stocks use SYNTHETIC data (provider unreachable).' : 'Data source: Yahoo Finance daily bars.'} Simulated comparison, not a prediction.</p></section>`;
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
  main.innerHTML = `
    <h1>Strategy advisor</h1>
    <p class="lede">Backtests five rule sets across daily, weekly and monthly check schedules (13 combinations) over every non-overlapping horizon-length window in up to 20 years of history. Signals use only data available at each decision and execute at the next open.</p>
    <form class="inline" id="stratForm">
      <label class="field">Ticker<input name="ticker" value="${esc(ticker)}" required style="width:110px;text-transform:uppercase" /></label>
      <label class="field">Horizon
        <select name="horizon">${[1, 2, 5].map((h) => `<option value="${h}" ${h === (p?.horizon_years ?? 2) ? 'selected' : ''}>${h} year${h > 1 ? 's' : ''}</option>`).join('')}</select>
      </label>
      <label class="field">Risk tolerance
        <select name="risk">${['LOW', 'MEDIUM', 'HIGH'].map((l) => `<option ${l === (inv?.risk_tolerance ?? 'MEDIUM') ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </label>
      <button>Analyze</button>
    </form>
    <div id="stratOut" style="margin-top:16px"></div>`;

  const run = (btn) => {
    const f = Object.fromEntries(new FormData($('#stratForm')));
    return busy(btn, async () => {
      const [rec, ch] = await Promise.all([
        api(`/strategy/${encodeURIComponent(f.ticker)}?horizon=${f.horizon}&risk=${f.risk}`),
        api(`/stocks/${encodeURIComponent(f.ticker)}/chart?years=${chartYears()}&interval=${state.chartInterval}`),
      ]);
      renderStrategy(rec, ch);
    });
  };
  $('#stratForm').addEventListener('submit', (e) => { e.preventDefault(); run(e.submitter); });
  run($('#stratForm button'));
};

function renderStrategy(rec, ch) {
  if (!$('#stratOut')) return; // navigated away while the request was in flight
  state.charts.forEach((c) => c.destroy());
  state.charts = [];
  const b = rec.best;
  const s = b.summary;
  $('#stratOut').innerHTML = `
    <div class="grid two">
      <section class="callout">
        <div class="muted" style="font-size:12px">RECOMMENDED FOR ${esc(rec.ticker)} · ${rec.horizonYears}Y · ${rec.riskTolerance}</div>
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
        </dl>
        ${rec.source === 'synthetic' ? '<p class="note"><strong>Synthetic data</strong> — the price provider was unreachable.</p>' : ''}
      </section>
      <section class="card">
        <h2>Return per ${rec.horizonYears}-year window (recommended rule)</h2>
        <div class="chart-box short" style="height:250px"><canvas id="winChart"></canvas></div>
      </section>
    </div>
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
      <p class="note">Score = median Sharpe + penalty × worst drawdown (penalty 2.0 LOW, 1.0 MEDIUM, 0.5 HIGH). No transaction costs. Results are a simulated comparison, not a forecast.</p>
    </section>`;

  const pos = css('--pos');
  const neg = css('--neg');
  chart($('#winChart'), {
    type: 'bar',
    data: { labels: b.windows.map((w) => w.from.slice(0, 4) + '–' + w.to.slice(2, 4)), datasets: [{ label: 'Window return', data: b.windows.map((w) => w.totalReturn * 100), backgroundColor: b.windows.map((w) => (w.totalReturn >= 0 ? pos : neg)) }] },
    options: baseChartOptions({ plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${c.parsed.y.toFixed(1)}%` } } } }),
  });
  const ds = (label, data, color, extra = {}) => ({ label, data, borderColor: color, backgroundColor: color, pointRadius: 0, borderWidth: 1.5, spanGaps: true, ...extra });
  chart($('#priceChart'), {
    type: 'line',
    data: {
      labels: ch.dates,
      datasets: [
        ds('Close', ch.close, css('--ink')),
        ds('SMA 50', ch.sma50, '#3b8ea5'),
        ds('SMA 200', ch.sma200, '#c38d2f'),
        ds('Bollinger upper', ch.bbUpper, css('--line'), { borderDash: [4, 3], borderWidth: 1 }),
        ds('Bollinger lower', ch.bbLower, css('--line'), { borderDash: [4, 3], borderWidth: 1 }),
      ],
    },
    options: baseChartOptions(),
  });
  chart($('#rsiChart'), {
    type: 'line',
    data: { labels: ch.dates, datasets: [ds('RSI 14', ch.rsi, '#8a5a9e')] },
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

views.trade = async () => {
  if (needPortfolio()) return;
  const pre = state.prefill || {};
  state.prefill = null;
  main.innerHTML = `
    <h1>Trade</h1>
    <p class="lede">Place simulated orders (UC-5). Placing an order reserves cash or shares so pending orders can't double-spend. MARKET orders join a cross-investor basket for the cutoff window; LIMIT orders fill when the quote reaches the limit.</p>
    <div class="grid two">
      <section class="card">
        <h2>New order</h2>
        <form id="orderForm" class="stack" style="gap:12px">
          <div class="inline" style="display:flex;gap:10px;flex-wrap:wrap">
            <label class="field">Ticker<input name="ticker" value="${esc(pre.ticker ?? '')}" required style="width:110px;text-transform:uppercase" /></label>
            <label class="field">Side<select name="side"><option>BUY</option><option>SELL</option></select></label>
            <label class="field">Quantity<input name="quantity" type="number" min="1" step="1" value="10" required style="width:100px" /></label>
            <label class="field">Type<select name="type"><option>MARKET</option><option>LIMIT</option></select></label>
            <label class="field" id="limitField" hidden>Limit price<input name="limitPrice" type="number" min="0.01" step="0.01" style="width:110px" /></label>
          </div>
          <div id="quoteBox" class="muted">Enter a ticker to see its quote.</div>
          <div><button>Place order</button></div>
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
  form.type.addEventListener('change', () => ($('#limitField').hidden = form.type.value !== 'LIMIT'));
  let quoteTimer;
  const showQuote = async () => {
    const t = form.ticker.value.trim();
    if (!t) return;
    $('#quoteBox').innerHTML = '<span class="spinner"></span>Loading quote…';
    try {
      const qt = await api(`/stocks/${encodeURIComponent(t)}/quote`);
      $('#quoteBox').innerHTML = `<strong>${esc(qt.ticker)}</strong> ${esc(qt.company_name)} · ${usd(qt.price)} ${pill(qt.status)} <span class="muted">as of ${qt.asOf ? new Date(qt.asOf).toLocaleString() : '—'}${qt.source ? ' · ' + esc(qt.source) : ''}</span>`;
      if (!form.limitPrice.value && qt.price) form.limitPrice.value = qt.price.toFixed(2);
    } catch (err) {
      $('#quoteBox').innerHTML = `<span class="neg">${esc(err.message)}</span>`;
    }
  };
  form.ticker.addEventListener('input', () => { clearTimeout(quoteTimer); quoteTimer = setTimeout(showQuote, 500); });
  if (pre.ticker) showQuote();

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    busy(e.submitter, async () => {
      const res = await fetch('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, portfolioId: state.portfolioId, quantity: Number(body.quantity) }) });
      const o = await res.json();
      if (!res.ok && res.status !== 422) throw new Error(o.error);
      if (o.status === 'REJECTED') toast(`Rejected: ${o.rejectReason}`, true);
      else toast(`Order #${o.orderId} ${o.status}${o.basketId ? ` in basket #${o.basketId}` : ''}`);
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
  try {
    await (views[view] || views.dashboard)();
  } catch (err) {
    main.innerHTML = `<h1>Something went wrong</h1><p class="neg">${esc(err.message)}</p>`;
  }
  main.focus({ preventScroll: true });
}

window.addEventListener('hashchange', render);
await loadInvestors();
// News context is optional: only offer it when the server has a search API key.
try {
  state.newsEnabled = (await api('/news/status')).enabled;
} catch {
  state.newsEnabled = false;
}
render();
