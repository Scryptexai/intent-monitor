/* INTENT — Agent Control Center (dashboard SPA) */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const api = async (path, opts = {}) => {
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...opts });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (iso) => iso ? new Date(iso).toLocaleTimeString('id-ID', { hour12: false }) : '—';
const ago = (iso) => {
  if (!iso) return '—';
  const s = Math.max(0, (Date.now() - new Date(iso)) / 1000);
  if (s < 60) return `${s | 0}s ago`;
  if (s < 3600) return `${(s / 60) | 0}m ago`;
  return `${(s / 3600) | 0}h ago`;
};

const STATUS = {
  running:     { icon: '🟢', label: 'Running',   cls: 'pill-run' },
  idle:        { icon: '🟡', label: 'Idle',      cls: 'pill-warn' },
  error:       { icon: '🔴', label: 'Error',     cls: 'pill-err' },
  api_limit:   { icon: '⚠️', label: 'API Limit', cls: 'pill-limit' },
  paused:      { icon: '⏸️', label: 'Paused',    cls: 'pill-dim' },
  awaiting:    { icon: '⏳', label: 'Awaiting',  cls: 'pill-dim' },
};
const stMeta = (s) => STATUS[s] || { icon: '⚪', label: s, cls: 'pill-dim' };

const HOP_STATUS = {
  queued: '⏳ queued', running: '⚙️ running', synthesizing: '🧠 synthesizing',
  awaiting_children: '⏳ awaiting sub-agents', done: '✅ done', error: '❌ error',
};

const state = {
  agents: [], threads: [], providers: [], metrics: null,
  selectedThread: null, modalAgent: null, feed: [],
  agentNames: {},
};

// ─────────────────────────────────────────────── tabs
$$('.tab').forEach(t => t.addEventListener('click', () => {
  $$('.tab').forEach(x => x.classList.toggle('active', x === t));
  $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${t.dataset.tab}`));
  if (t.dataset.tab === 'analytics') loadMetrics();
  if (t.dataset.tab === 'config') { loadTelegram(); renderConfig(); }
  if (t.dataset.tab === 'company') loadCompany();
}));

// ─────────────────────────────────────────────── toasts
const toastWrap = document.createElement('div');
toastWrap.className = 'toast-wrap';
document.body.appendChild(toastWrap);
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  toastWrap.appendChild(el);
  setTimeout(() => el.remove(), 4200);
}

// ─────────────────────────────────────────────── data loading
async function loadAgents() {
  state.agents = await api('/api/agents');
  state.agentNames = Object.fromEntries(state.agents.map(a => [a.agentId, `${a.emoji} ${a.name}`]));
  state.agentNames.user = '👤 User';
  renderOrgChart();
  renderDashboardSummary();
}

function renderDashboardSummary() {
  const counts = state.agents.reduce((m, a) => { m[a.status] = (m[a.status] || 0) + 1; return m; }, {});
  const queued = state.agents.reduce((n, a) => n + (a.queueDepth || 0), 0);
  const el = $('#dashboard-summary');
  if (!el) return;
  const cards = [
    ['Agents', state.agents.length, 'all'], ['Running', counts.running || 0, 'running'],
    ['Idle', counts.idle || 0, 'idle'], ['Queued / delegated', queued, 'queue'],
    ['Errors / limits', (counts.error || 0) + (counts.api_limit || 0), 'error'],
  ];
  el.innerHTML = cards.map(([label, value, cls]) => `<button class="summary-card ${cls}" data-filter="${cls}"><span>${label}</span><b>${value}</b></button>`).join('');
  $$('.summary-card', el).forEach(b => b.addEventListener('click', () => {
    $$('.agent-card').forEach(card => { card.hidden = b.dataset.filter !== 'all' && b.dataset.filter !== 'queue' && !card.classList.contains(`st-${b.dataset.filter}`); });
  }));
}
async function loadThreads() {
  state.threads = await api('/api/threads');
  renderThreadList();
  if (state.selectedThread) loadThreadView(state.selectedThread, true);
}
async function loadMetrics() {
  state.metrics = await api('/api/metrics');
  renderAnalytics();
  renderSysStatus();
}
async function loadProviders() {
  state.providers = await api('/api/providers');
}

// ─────────────────────────────────────────────── org chart (Pyramid)
function agentCard(a) {
  const m = stMeta(a.status);
  const q = a.queueDepth || 0;
  const engineBadge = a.engine === 'live'
    ? '<span class="eng-tag eng-live">⚡ LIVE</span>'
    : a.engine === 'auto'
      ? '<span class="eng-tag eng-auto">◍ AUTO</span>'
      : `<span class="eng-tag eng-sim" title="${esc(a.engine)}">SIM</span>`;
  const delegs = (a.lastDelegations || []).filter(d => d !== a.agentId);
  const roleIcon = { founder: '👑', ceo: '🧭', cto: '🛠️', cmo: '📣', cfo: '💰', specialist: '🎯', worker: '⚙️', monitor: '👁️', control_plane: '🔀' };
  const roleBadge = roleIcon[a.role] ? `<span class="role-badge" title="${a.role}">${roleIcon[a.role]}</span>` : '';
  return `<div class="agent-card st-${a.status}" data-agent="${a.agentId}" data-role="${a.role}" data-depth="${a._depth||0}">
    <div class="ac-head">
      <span class="ac-name">${roleBadge}${a.emoji} ${esc(a.name)} ${engineBadge}</span>
      <span class="pill ${m.cls}">${m.icon} ${m.label}</span>
    </div>
    <div class="ac-meta">
      <span class="ac-id">${a.agentId}</span>
      <span>model <b>${esc(a.model.modelName)}</b></span>
      <span>provider <b>${esc(a.model.provider)}</b></span>
      <span class="qbadge ${q > 2 ? 'hot' : ''}">queue ${q}</span>
      <span>${ago(a.metrics.lastActive)}</span>
    </div>
    ${a.currentTask ? `<div class="ac-task ${a.status === 'error' || a.status === 'api_limit' ? 'err' : ''}">${esc(a.currentTask)}</div>` : ''}
    ${delegs.length ? `<div class="ac-delegs">↳ ${delegs.map(d => `<b>${esc((state.agentNames[d] || d).replace(/^\S+ /, ''))}</b>`).join(', ')}</div>` : ''}
  </div>`;
}

function renderOrgChart() {
  const byId = Object.fromEntries(state.agents.map(a => [a.agentId, a]));
  const depth = (a, seen = new Set()) => {
    if (!a.parentId || !byId[a.parentId] || seen.has(a.agentId)) return 0;
    seen.add(a.agentId);
    return depth(byId[a.parentId], seen) + 1;
  };
  // Compute depth & sort within tier by role priority
  const roleOrder = { founder: 0, ceo: 1, cto: 2, cmo: 3, cfo: 4, specialist: 5, worker: 6, monitor: 7, control_plane: 8 };
  const agentsWithDepth = state.agents.map(a => ({ ...a, _depth: Math.min(depth(a), 3) }));
  agentsWithDepth.sort((x, y) => (roleOrder[x.role] || 9) - (roleOrder[y.role] || 9));

  const tiers = [[], [], [], []];
  for (const a of agentsWithDepth) tiers[a._depth].push(a);

  // Pyramid layout: tier 0 (1), tier 1 (2-4), tier 2 (4-8), tier 3 (8+)
  $('#org-chart').innerHTML = `
    <svg id="org-lines" class="org-lines"></svg>
    <div class="pyramid">
      <div class="pyr-level pyr-0">${tiers[0].map(agentCard).join('')}</div>
      <div class="pyr-level pyr-1">${tiers[1].map(agentCard).join('')}</div>
      <div class="pyr-level pyr-2">${tiers[2].map(agentCard).join('')}</div>
      <div class="pyr-level pyr-3">${tiers[3].map(agentCard).join('')}</div>
    </div>
  `;
  $$('#org-chart .agent-card').forEach(el =>
    el.addEventListener('click', () => openModal(el.dataset.agent)));
  requestAnimationFrame(drawOrgLines);
  renderSysStatus();
}

/** Draw connector lines parent → child between agent cards. */
function drawOrgLines() {
  const svg = $('#org-lines');
  const chart = $('#org-chart');
  if (!svg || !chart) return;
  const cRect = chart.getBoundingClientRect();
  svg.setAttribute('width', cRect.width);
  svg.setAttribute('height', cRect.height);
  svg.setAttribute('viewBox', `0 0 ${cRect.width} ${cRect.height}`);
  const pos = {};
  $$('#org-chart .agent-card').forEach(el => {
    const r = el.getBoundingClientRect();
    pos[el.dataset.agent] = {
      top: { x: r.left - cRect.left + r.width / 2, y: r.top - cRect.top },
      bot: { x: r.left - cRect.left + r.width / 2, y: r.bottom - cRect.top },
    };
  });
  let paths = '';
  for (const a of state.agents) {
    if (!a.parentId || !pos[a.parentId] || !pos[a.agentId]) continue;
    const p = pos[a.parentId].bot, c = pos[a.agentId].top;
    const midY = (p.y + c.y) / 2;
    const active = a.status === 'running' ? ' org-line-active' : (a.status === 'error' || a.status === 'api_limit' ? ' org-line-err' : '');
    paths += `<path class="org-line${active}" d="M ${p.x} ${p.y} C ${p.x} ${midY}, ${c.x} ${midY}, ${c.x} ${c.y}"/>`;
  }
  svg.innerHTML = paths;
}
window.addEventListener('resize', () => debounce('orglines', drawOrgLines, 150));

function renderSysStatus() {
  const errs = state.agents.filter(a => a.status === 'error').length;
  const limits = state.agents.filter(a => a.status === 'api_limit').length;
  const el = $('#sys-status');
  if (errs) { el.className = 'pill pill-err'; el.textContent = `● ${errs} Agent Error`; }
  else if (limits) { el.className = 'pill pill-limit'; el.textContent = `● ${limits} Agent API-Limited`; }
  else { el.className = 'pill pill-ok'; el.textContent = '● All Systems Online'; }
  const tg = state.metrics?.telegram;
  const tgEl = $('#tg-status');
  if (tg?.running) { tgEl.className = 'pill pill-ok'; tgEl.textContent = `Telegram: @${tg.bot?.username} ●`; }
  else if (tg?.configured) { tgEl.className = 'pill pill-warn'; tgEl.textContent = 'Telegram: configured, offline'; }
  else { tgEl.className = 'pill pill-dim'; tgEl.textContent = 'Telegram: not configured'; }
}

// ─────────────────────────────────────────────── event feed
function pushFeed(evt) {
  const label = {
    agent_status_change: 'status', delegation: 'delegation', error: 'error',
    api_limit_warning: 'api_limit_warning', circuit_breaker: 'circuit_breaker',
    hop_update: 'hop', thread_update: 'thread', telegram: 'telegram', queue_update: 'queue',
    fallback: 'fallback',
  }[evt.event];
  if (!label || evt.event === 'hop_update' || evt.event === 'queue_update') return;
  const d = evt.data;
  let text = '';
  if (evt.event === 'agent_status_change') text = `${state.agentNames[d.agentId] || d.agentId} → ${stMeta(d.status).icon} ${d.status}${d.currentTask ? ` · ${d.currentTask.slice(0, 60)}` : ''}`;
  else if (evt.event === 'delegation') text = `${state.agentNames[d.from] || d.from} → ${state.agentNames[d.to] || d.to}: "${(d.reconstructedMessage || '').slice(0, 80)}"`;
  else if (evt.event === 'error') text = `${state.agentNames[d.agentId] || d.agentId}: ${d.error}`;
  else if (evt.event === 'api_limit_warning') text = `${d.provider}: sisa ${d.remaining}/${d.limit} — reset ${fmtTime(d.resetTime)}`;
  else if (evt.event === 'circuit_breaker') text = `${d.provider} breaker → ${d.state.toUpperCase()} (${d.reason})`;
  else if (evt.event === 'fallback') text = `${state.agentNames[d.agentId] || d.agentId}: fallback ${d.from} → ${d.to} (${d.reason})`;
  else if (evt.event === 'thread_update') text = `Thread ${d.threadId} → ${d.status}`;
  else if (evt.event === 'telegram') text = `${d.direction === 'in' ? '📥' : d.direction === 'out' ? '📤' : 'ℹ️'} ${d.preview || ''}`;

  state.feed.unshift({ label, text, ts: evt.timestamp, kind: evt.event });
  state.feed = state.feed.slice(0, 60);
  $('#event-feed').innerHTML = state.feed.map(f =>
    `<div class="feed-item fe-${f.kind}">
       <div class="fi-head"><span>${f.label}</span><span>${fmtTime(f.ts)}</span></div>
       <div>${esc(f.text)}</div>
     </div>`).join('');
}

// ─────────────────────────────────────────────── delegations
function threadPill(status) {
  return { running: '<span class="pill pill-run">⚙️ running</span>',
    completed: '<span class="pill pill-ok">✅ completed</span>',
    partial_completion: '<span class="pill pill-limit">◐ partial completion</span>' }[status]
    || `<span class="pill pill-dim">${esc(status)}</span>`;
}

function renderThreadList() {
  const el = $('#thread-list');
  if (!state.threads.length) { el.innerHTML = '<div class="empty">Belum ada thread. Kirim pesan di atas ⤴</div>'; return; }
  el.innerHTML = state.threads.map(t =>
    `<div class="thread-item ${t.threadId === state.selectedThread ? 'sel' : ''}" data-id="${t.threadId}">
      <div class="ti-title">${t.source === 'telegram' ? '📨' : '🖥️'} ${esc(t.title)}</div>
      <div class="ti-meta">${threadPill(t.status)}<span>${t.hopCount} hops</span>${t.errorCount ? `<span style="color:var(--err)">${t.errorCount} error</span>` : ''}<span>${ago(t.createdAt)}</span></div>
    </div>`).join('');
  $$('#thread-list .thread-item').forEach(el =>
    el.addEventListener('click', () => { state.selectedThread = el.dataset.id; renderThreadList(); loadThreadView(el.dataset.id); }));
}

async function loadThreadView(threadId, silent = false) {
  try {
    const t = await api(`/api/threads/${threadId}`);
    renderThreadView(t);
  } catch (e) { if (!silent) toast(e.message, 'err'); }
}

function renderThreadView(t) {
  $('#thread-view-title').textContent = `— ${t.threadId} ${t.status === 'partial_completion' ? '(partial)' : ''}`;
  const el = $('#thread-view');
  el.innerHTML = t.hops.map(h => {
    const isRoot = h.from === 'user' || !h.parentHopId;
    const ctx = Object.entries(h.context || {}).filter(([k]) => k !== 'source');
    return `<div class="hop h-${h.status}">
      <div class="hop-card">
        <div class="hop-route">
          <span>${state.agentNames[h.from] || esc(h.from)}</span>
          <span class="arrow">→</span>
          <span>${state.agentNames[h.to] || esc(h.to)}</span>
          <span class="pill pill-dim">${HOP_STATUS[h.status] || h.status}</span>
          ${h.engine ? `<span class="pill ${h.engine === 'live' ? 'pill-ok' : h.engine.startsWith('live·fallback') ? 'pill-limit' : 'pill-dim'}" title="engine eksekusi">${h.engine === 'sim' ? '🧪 sim' : h.engine.startsWith('live·fallback') ? `↩ ${esc(h.engine.slice(5))}` : '⚡ live'}</span>` : ''}
          ${h.attempts > 1 ? `<span class="pill pill-warn">attempt ${h.attempts}</span>` : ''}
          ${h.tokens ? `<span class="pill pill-dim">${h.tokens} tok</span>` : ''}
          <span class="hop-ts">${fmtTime(h.createdAt)}</span>
        </div>
        ${!isRoot && h.originalMessage !== h.reconstructedMessage
          ? `<div class="hop-msg orig"><span class="lbl">pesan asli (dari atasan)</span>${esc(h.originalMessage)}</div>` : ''}
        <div class="hop-msg"><span class="lbl">${isRoot ? 'pesan user' : 'pesan rekonstruksi'}</span>${esc(h.reconstructedMessage)}</div>
        ${ctx.length ? `<div class="hop-ctx">${ctx.map(([k, v]) => `<span class="ctx-chip">${esc(k)}: ${esc(JSON.stringify(v))}</span>`).join('')}</div>` : ''}
        ${h.response ? `<div class="hop-resp">${esc(h.response)}</div>` : ''}
        ${h.status === 'error' ? `
          <div class="hop-error-box">
            <div class="he-msg">❌ ${esc(h.error)}</div>
            ${h.stack ? `<pre>${esc(h.stack)}</pre>` : ''}
            <div class="row-gap">
              <button class="btn btn-sm btn-primary" data-retry-hop="${h.hopId}">🔁 Retry ${esc(state.agentNames[h.to] || h.to)}</button>
              <button class="btn btn-sm" data-skip-hop="${h.hopId}">⏭ Skip</button>
              <span class="dim" style="font-size:11px">${h.recoverable ? 'recoverable — chain tidak diulang dari awal' : 'non-recoverable'}</span>
            </div>
          </div>` : ''}
      </div>
    </div>`;
  }).join('') + (t.finalReply ? `<div class="hop h-done"><div class="hop-card"><div class="hop-route">🏁 Final reply → 👤 User</div><div class="hop-resp">${esc(t.finalReply)}</div></div></div>` : '');

  $$('[data-retry-hop]', el).forEach(b => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api(`/api/hops/${b.dataset.retryHop}/retry`, { method: 'POST' }); toast('Hop di-retry — chain melanjut tanpa restart', 'ok'); }
    catch (e) { toast(e.message, 'err'); b.disabled = false; }
  }));
  $$('[data-skip-hop]', el).forEach(b => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api(`/api/hops/${b.dataset.skipHop}/skip`, { method: 'POST' }); toast('Hop dilewati (partial completion)', 'ok'); }
    catch (e) { toast(e.message, 'err'); b.disabled = false; }
  }));
}

$('#btn-send').addEventListener('click', sendMessage);
$('#msg-input').addEventListener('keydown', e => { if (e.key === 'Enter') sendMessage(); });
async function sendMessage() {
  const input = $('#msg-input');
  const msg = input.value.trim();
  if (!msg) return;
  input.value = '';
  try {
    const r = await api('/api/messages', { method: 'POST', body: JSON.stringify({ message: msg }) });
    state.selectedThread = r.threadId;
    toast('Pesan dikirim ke CEO Agent', 'ok');
    await loadThreads();
  } catch (e) { toast(e.message, 'err'); }
}

// ─────────────────────────────────────────────── analytics
function renderAnalytics() {
  const m = state.metrics;
  if (!m) return;
  $('#analytics-totals').innerHTML = [
    ['Total Tokens', m.totals.tokensUsed.toLocaleString()],
    ['API Calls', m.totals.apiCalls.toLocaleString()],
    ['Errors', m.totals.errors],
    ['Threads Done', m.threads.completed || 0],
    ['Partial', m.threads.partial_completion || 0],
    ['Running', m.threads.running || 0],
  ].map(([l, v]) => `<div class="total-card"><div class="tc-label">${l}</div><div class="tc-value">${v}</div></div>`).join('');

  // quota bars
  const rl = m.rateLimits || {};
  $('#quota-bars').innerHTML = Object.keys(rl).length ? Object.entries(rl).map(([p, r]) => {
    const used = r.limit ? (r.limit - r.remaining) / r.limit : 0;
    const mins = r.resetAt ? Math.max(0, Math.round((new Date(r.resetAt) - Date.now()) / 60000)) : null;
    return `<div class="quota-row">
      <div class="quota-head"><b>${esc(p)}</b><span>${r.remaining}/${r.limit} tersisa ${mins !== null ? `· reset ~${mins}m` : ''}</span></div>
      <div class="quota-track"><div class="quota-fill ${used > 0.8 ? 'danger' : ''}" style="width:${Math.min(100, used * 100)}%"></div></div>
    </div>`;
  }).join('') : '<div class="empty">Belum ada data rate limit — akan muncul dari response header / simulasi.</div>';

  // breakers — traffic light
  const bk = m.circuitBreakers || {};
  $('#breaker-list').innerHTML = Object.keys(bk).length ? Object.entries(bk).map(([p, b]) => `
    <div class="breaker-row">
      <span><span class="bk-light">
        <span class="bk-dot ${b.state === 'closed' ? 'on-ok' : ''}"></span>
        <span class="bk-dot ${b.state === 'half-open' ? 'on-warn' : ''}"></span>
        <span class="bk-dot ${b.state === 'open' ? 'on-err' : ''}"></span>
      </span><b>${esc(p)}</b></span>
      <span class="dim">${b.state.toUpperCase()}${b.lastError ? ` · ${esc(b.lastError.slice(0, 50))}` : ''}</span>
    </div>`).join('') : '<div class="empty">Semua breaker CLOSED.</div>';

  // token bars
  const maxTok = Math.max(1, ...m.agents.map(a => a.tokensUsed));
  $('#token-bars').innerHTML = m.agents.map(a => `
    <div class="tbar-row">
      <span>${esc(a.name)}</span>
      <div class="tbar-track"><div class="tbar-fill" style="width:${(a.tokensUsed / maxTok) * 100}%"></div></div>
      <span class="tbar-val">${a.tokensUsed.toLocaleString()} tok · ${a.apiCalls} calls</span>
    </div>`).join('');

  // hourly
  const maxH = Math.max(1, ...m.hourly.map(h => h.hops));
  $('#hourly-chart').innerHTML = m.hourly.length
    ? m.hourly.map(h => `<div class="hbar" style="height:${(h.hops / maxH) * 100}%" data-tip="${h.hour}:00 · ${h.hops} hops · ${h.tokens || 0} tok"></div>`).join('')
    : '<div class="empty" style="width:100%">Belum ada aktivitas 24 jam terakhir.</div>';
}

// ─────────────────────────────────────────────── config tab
async function loadTelegram() {
  try {
    const t = await api('/api/telegram');
    $('#tg-info').innerHTML = `
      <span>Status: ${t.running ? '<b style="color:var(--ok)">🟢 Online</b>' : t.configured ? '<b style="color:var(--warn)">🟡 Configured, offline</b>' : '<b class="dim">⚪ Belum dikonfigurasi</b>'}</span>
      ${t.bot ? `<span>Bot: <b>@${esc(t.bot.username)}</b></span>` : ''}
      <span>Messages: 📥 ${t.messagesIn} · 📤 ${t.messagesOut}</span>
      ${t.lastError ? `<span style="color:var(--err)">Error: ${esc(t.lastError)}</span>` : ''}`;
    if (t.allowedUserId) $('#tg-user').value = t.allowedUserId;
  } catch { /* ignore */ }
}

$('#btn-tg-save').addEventListener('click', async () => {
  const btn = $('#btn-tg-save');
  btn.disabled = true;
  try {
    const body = { allowedUserId: $('#tg-user').value.trim() };
    if ($('#tg-token').value.trim()) body.botToken = $('#tg-token').value.trim();
    const t = await api('/api/telegram', { method: 'POST', body: JSON.stringify(body) });
    toast(t.running ? `Bot @${t.bot.username} terhubung!` : (t.lastError || 'Tersimpan'), t.running ? 'ok' : 'err');
    loadTelegram(); loadMetrics();
  } catch (e) { toast(e.message, 'err'); }
  btn.disabled = false;
});

function renderConfig() {
  $('#provider-table').innerHTML = state.providers.map(p => `
    <div class="prov-row">
      <span><b>${esc(p.label)}</b> <span class="dim">(${p.id})</span></span>
      <span class="row-gap">
        <span class="prov-url">${esc(p.baseUrl || 'manual')}</span>
        <span class="pill ${p.envKeySet ? 'pill-ok' : 'pill-dim'}">${p.envKeySet ? 'env key ✓' : 'no env key'}</span>
      </span>
    </div>`).join('');
  const c = state.metrics?.config;
  if (c) $('#resilience-info').innerHTML = `
    <div class="kv"><span>Circuit breaker threshold</span><b>${c.circuitBreakerThreshold * 100}% quota</b></div>
    <div class="kv"><span>Breaker cooldown</span><b>${c.cooldown}s</b></div>
    <div class="kv"><span>Max auto-retries (5xx)</span><b>${c.maxRetries}</b></div>
    <div class="kv"><span>Backoff</span><b>exponential + jitter</b></div>
    <div class="kv"><span>Rate-limit (429)</span><b>manual retry / switch model</b></div>`;
}

// ─────────────────────────────────────────────── agent modal
const backdrop = $('#modal-backdrop');
$('#modal-close').addEventListener('click', () => backdrop.classList.add('hidden'));
backdrop.addEventListener('click', e => { if (e.target === backdrop) backdrop.classList.add('hidden'); });

async function openModal(agentId) {
  const a = await api(`/api/agents/${agentId}`);
  state.modalAgent = a;
  $('#modal-title').textContent = `${a.emoji} ${a.name}`;
  const m = stMeta(a.status);
  $('#modal-status').className = `pill ${m.cls}`;
  $('#modal-status').textContent = `${m.icon} ${m.label}${a.simulated ? ' · SIMULATION' : ''}`;

  // provider select
  $('#m-provider').innerHTML = state.providers.map(p =>
    `<option value="${p.id}" ${p.id === a.model.provider ? 'selected' : ''}>${esc(p.label)}</option>`).join('');
  $('#m-baseurl').value = a.model.baseUrl || '';
  $('#m-baseurl').placeholder = state.providers.find(p => p.id === a.model.provider)?.baseUrl || 'https://…/v1';
  $('#m-apikey').value = a.model.apiKey || '';
  $('#m-apikey').type = 'password';
  $('#m-showkey').textContent = 'Show';
  $('#m-temp').value = a.model.temperature;
  $('#m-maxtok').value = a.model.maxTokens;
  $('#m-prompt').value = a.systemPrompt;
  $('#m-pause').textContent = a.paused ? '▶ Resume' : '⏸ Pause';
  $('#m-test-result').classList.add('hidden');

  await refreshModels(a.model.provider, a.model.modelName);
  renderModalQueue(a);
  renderModalThread(agentId);
  renderModalLogs(agentId);
  backdrop.classList.remove('hidden');
}

async function renderModalLogs(agentId) {
  try {
    const r = await api(`/api/agents/${agentId}/logs`);
    $('#m-logs').innerHTML = r.events.length ? r.events.slice(0, 40).map(e => `
      <div class="mh ${e.event === 'error' ? 'err' : ''}">
        <div class="mh-head"><span>${esc(e.event)}</span><span>${fmtTime(e.timestamp)}</span></div>
        <div style="font-size:11px">${esc(logLine(e))}</div>
      </div>`).join('') : '<div class="empty">Belum ada log untuk agent ini.</div>';
  } catch { /* ignore */ }
}

function logLine(e) {
  const d = e.data || {};
  if (e.event === 'error') return `${d.error}${d.stack ? ` · ${String(d.stack).split('\n')[0]}` : ''}`;
  if (e.event === 'agent_status_change') return `→ ${d.status}${d.currentTask ? ` · ${d.currentTask.slice(0, 80)}` : ''}`;
  if (e.event === 'delegation') return `${d.from} → ${d.to}: ${(d.reconstructedMessage || '').slice(0, 90)}`;
  if (e.event === 'hop_update') return `hop ${d.status}${d.engine ? ` [${d.engine}]` : ''}${d.error ? ` · ${d.error}` : ''}`;
  if (e.event === 'api_limit_warning') return `${d.provider}: sisa ${d.remaining}/${d.limit}`;
  return JSON.stringify(d).slice(0, 120);
}

async function refreshModels(provider, selected) {
  $('#m-model').innerHTML = '<option>memuat…</option>';
  try {
    const r = await api(`/v1/models?provider=${provider}&kind=llm`);
    const src = r.data.some(m => m.source === 'live') ? '(live dari /v1/models)' : '(katalog)';
    $('#m-model-src').textContent = src;
    $('#m-model').innerHTML = r.data.map(m =>
      `<option value="${esc(m.id)}" ${m.id === selected ? 'selected' : ''}>${esc(m.id)}</option>`).join('') || '<option value="">—</option>';
    if (selected && !r.data.some(m => m.id === selected)) {
      $('#m-model').insertAdjacentHTML('afterbegin', `<option value="${esc(selected)}" selected>${esc(selected)} (current)</option>`);
    }
  } catch { $('#m-model').innerHTML = `<option value="${esc(selected)}">${esc(selected)}</option>`; }
}

$('#m-provider').addEventListener('change', () => {
  const p = state.providers.find(x => x.id === $('#m-provider').value);
  $('#m-baseurl').value = '';
  $('#m-baseurl').placeholder = p?.baseUrl || 'https://…/v1  (wajib untuk Custom)';
  refreshModels($('#m-provider').value, null);
});

$('#m-showkey').addEventListener('click', () => {
  const inp = $('#m-apikey');
  inp.type = inp.type === 'password' ? 'text' : 'password';
  $('#m-showkey').textContent = inp.type === 'password' ? 'Show' : 'Hide';
});

$('#m-save').addEventListener('click', async () => {
  const a = state.modalAgent;
  try {
    await api(`/api/agents/${a.agentId}/provider`, {
      method: 'PUT',
      body: JSON.stringify({
        provider: $('#m-provider').value,
        baseUrl: $('#m-baseurl').value.trim(),
        apiKey: $('#m-apikey').value.trim(),
        modelName: $('#m-model-custom').value.trim() || $('#m-model').value,
      }),
    });
    await api(`/api/agents/${a.agentId}/model`, {
      method: 'PUT',
      body: JSON.stringify({
        modelName: $('#m-model-custom').value.trim() || $('#m-model').value,
        temperature: Number($('#m-temp').value),
        maxTokens: Number($('#m-maxtok').value),
      }),
    });
    $('#m-model-custom').value = '';
    toast('Konfigurasi agent tersimpan — berlaku pada task berikutnya', 'ok');
    await loadAgents();
    openModal(a.agentId);
  } catch (e) { toast(e.message, 'err'); }
});

$('#m-test').addEventListener('click', async () => {
  const a = state.modalAgent;
  const btn = $('#m-test');
  btn.disabled = true; btn.textContent = '⏳ Testing…';
  const box = $('#m-test-result');
  try {
    const r = await api(`/api/agents/${a.agentId}/test`, {
      method: 'POST',
      body: JSON.stringify({
        provider: $('#m-provider').value,
        modelName: $('#m-model-custom').value.trim() || $('#m-model').value,
        baseUrl: $('#m-baseurl').value.trim(),
        apiKey: $('#m-apikey').value.trim(),
      }),
    });
    const chk = (ok, label) => `<span>${ok ? '✅' : '❌'} ${label}</span>`;
    box.className = `test-result ${r.ok ? 'ok' : 'fail'}`;
    box.innerHTML = `
      <b>${r.ok ? '✅' : '❌'} ${esc(r.message)}</b>
      <div class="checks">
        ${chk(r.checks.baseUrlReachable, 'Base URL reachable')}
        ${chk(r.checks.apiKeyValid, 'API key valid')}
        ${chk(r.checks.modelAvailable, 'Model tersedia')}
        ${r.latencyMs != null ? `<span>⏱ ${r.latencyMs}ms</span>` : ''}
      </div>
      ${r.sample ? `<pre>sample: ${esc(r.sample)}</pre>` : ''}`;
    box.classList.remove('hidden');
  } catch (e) {
    box.className = 'test-result fail';
    box.innerHTML = `<b>❌ ${esc(e.message)}</b>`;
    box.classList.remove('hidden');
  }
  btn.disabled = false; btn.textContent = '🔍 Test Connection';
});

$('#m-pause').addEventListener('click', async () => {
  const a = state.modalAgent;
  const action = a.paused ? 'resume' : 'pause';
  try {
    await api(`/api/agents/${a.agentId}/${action}`, { method: 'POST' });
    toast(`Agent ${action}d`, 'ok');
    await loadAgents(); openModal(a.agentId);
  } catch (e) { toast(e.message, 'err'); }
});

$('#m-retry').addEventListener('click', async () => {
  const a = state.modalAgent;
  try {
    const r = await api(`/api/agents/${a.agentId}/retry`, { method: 'POST' });
    toast(`${r.retried} hop di-retry`, 'ok');
    await loadAgents(); openModal(a.agentId);
  } catch (e) { toast(e.message, 'err'); }
});

$('#m-chaos').addEventListener('click', async () => {
  const a = state.modalAgent;
  try {
    await api(`/api/agents/${a.agentId}/config`, { method: 'PUT', body: JSON.stringify({ injectError: true }) });
    toast(`${a.name} akan gagal (simulasi rate-limit) pada task berikutnya — kirim pesan untuk melihat error capture`, 'ok');
  } catch (e) { toast(e.message, 'err'); }
});

$('#m-save-prompt').addEventListener('click', async () => {
  const a = state.modalAgent;
  try {
    await api(`/api/agents/${a.agentId}/config`, { method: 'PUT', body: JSON.stringify({ systemPrompt: $('#m-prompt').value }) });
    toast('System prompt tersimpan', 'ok');
  } catch (e) { toast(e.message, 'err'); }
});

async function renderModalQueue(a) {
  try {
    const q = await api(`/api/agents/${a.agentId}/queue`);
    $('#m-queue').innerHTML = `<b>Queue: ${q.depth} pesan</b>` +
      q.items.map(i => `<div class="q-item">[${esc(i.phase)}] ${esc(i.from)} → "${esc((i.message || '').slice(0, 90))}"</div>`).join('');
  } catch { /* ignore */ }
}

async function renderModalThread(agentId) {
  try {
    const hops = await api(`/api/agents/${agentId}/thread`);
    $('#m-thread').innerHTML = hops.length ? hops.map(h => `
      <div class="mh ${h.status === 'error' ? 'err' : ''}">
        <div class="mh-head"><span>${fmtTime(h.createdAt)} · ${esc(h.from)} → ${esc(h.to)}</span><span>${HOP_STATUS[h.status] || h.status}</span></div>
        <div>${esc((h.reconstructedMessage || '').slice(0, 140))}</div>
        ${h.status === 'error' ? `<div style="color:var(--err);font-size:11px;margin-top:3px">${esc(h.error)} <button class="btn btn-sm" data-retry-hop-m="${h.hopId}">Retry from here</button></div>` : ''}
      </div>`).join('') : '<div class="empty">Belum ada aktivitas.</div>';
    $$('#m-thread [data-retry-hop-m]').forEach(b => b.addEventListener('click', async () => {
      try { await api(`/api/hops/${b.dataset.retryHopM}/retry`, { method: 'POST' }); toast('Retry dijadwalkan', 'ok'); renderModalThread(agentId); }
      catch (e) { toast(e.message, 'err'); }
    }));
  } catch { /* ignore */ }
}

// ─────────────────────────────────────────────── company os
const WF_ORDER = ['REQUESTED','PLANNED','RESEARCHING','EVIDENCE_READY','BRIEF_READY','DRAFTING','MEDIA_PENDING','REVIEW_PENDING','APPROVED','SCHEDULED','PUBLISHED','MEASURING','LEARNING','FAILED','QUARANTINED'];

async function loadCompany() {
  try {
    const [co, st] = await Promise.all([api('/api/company'), api('/api/company/state')]);
    renderCompany(co, st);
  } catch (e) { toast(e.message, 'err'); }
}

function renderCompany(co, st) {
  $('#co-repo').textContent = ` ${co.repo} @ ${co.branch}${co.localPath ? ` · local: ${co.localPath}` : ''}`;
  const s = co.sync;
  $('#co-sync-meta').innerHTML = s
    ? `Last sync: ${fmtTime(s.syncedAt)} · ${s.fetched?.length || 0} files · ${s.agents} agents · ${s.aliases} aliases` +
      (s.commit ? ` · commit <span class="mono">${esc(s.commit.sha)}</span> "${esc(s.commit.message || '')}"` : '') +
      (s.failed?.length ? ` · <span style="color:var(--err)">${s.failed.length} gagal</span>` : '')
    : 'Belum pernah sync — klik "Sync dari GitHub".';

  // Registry
  $('#co-registry').innerHTML = (co.registry || []).map(r => `
    <div class="co-row">
      <div>
        <div>${r.emoji} <b>${esc(r.name || r.id)}</b> <span class="mono dim">${esc(r.id)}</span>
          <span class="auth-${esc(r.authority)}" style="font-size:10px">● ${esc(r.authority)}</span></div>
        <div class="cr-obj">${esc(r.objective)}${r.reportsTo ? ` · ⤴ ${esc(r.reportsTo)}` : ''}</div>
      </div>
      <div style="text-align:right">
        <div class="mono" style="font-size:11px;color:var(--accent)">${esc(r.modelAlias)}${r.aliasUnresolved ? ' <span style="color:var(--warn)" title="Alias belum ada di model-routing.yaml — gateway pakai default model">⚠</span>' : ''}</div>
        <div class="mono dim" style="font-size:10px">${esc(r.model)}${r.tier !== null && r.tier !== undefined ? ` · T${r.tier}` : ''}</div>
      </div>
    </div>`).join('') || '<div class="empty">Registry belum di-sync.</div>';

  // Routing
  if (co.routing) {
    const gw = co.routing.gateway || {};
    $('#co-routing').innerHTML = `
      <div class="gw-box">
        <b>Gateway:</b> <span class="mono">${esc(gw.base_url || '—')}</span><br>
        <b>Default model:</b> <span class="mono">${esc(gw.observed_default_model || '—')}</span>
      </div>` +
      co.routing.aliases.map(a => `
        <div class="alias-row">
          <span class="tier-badge">T${a.tier ?? '-'}</span>
          <span><b>${esc(a.id)}</b><br><span class="dim" style="font-size:10px">${esc(a.purpose)}</span></span>
          <span style="text-align:right"><span class="ar-model">${esc(a.model)}</span><br>${a.fallback ? `<span class="ar-fb">↩ ${esc(a.fallback)}</span>` : ''}</span>
        </div>`).join('');
  } else $('#co-routing').innerHTML = '<div class="empty">Belum di-sync.</div>';

  // Jobs kanban
  const byState = {};
  for (const j of st.jobs || []) (byState[j.state] ||= []).push(j);
  const cols = WF_ORDER.filter(w => byState[w]?.length);
  $('#co-jobs').innerHTML = st.available
    ? (cols.length
      ? WF_ORDER.map(w => {
          const jobs = byState[w] || [];
          if (!jobs.length && !['REQUESTED','PLANNED','REVIEW_PENDING','APPROVED','PUBLISHED'].includes(w)) return '';
          return `<div class="kb-col ${jobs.length ? 'kb-hot' : ''}">
            <h4>${esc(w)} <span>${jobs.length}</span></h4>
            ${jobs.map(j => `<div class="kb-job">
              <div class="kj-id">${esc(j.job_id?.slice(0, 14))}…</div>
              <div class="kj-owner">${esc(j.owner_agent)}</div>
              <div>${esc((j.payload?.title || j.payload?.objective || j.payload?.summary || '').slice(0, 60)) || '<span class="dim">—</span>'}</div>
              <div class="dim">risk: ${esc(j.risk || '-')} · attempts: ${j.attempts}</div>
              ${j.last_error ? `<div class="kj-err">${esc(j.last_error.slice(0, 60))}</div>` : ''}
            </div>`).join('')}
          </div>`;
        }).join('')
      : '<div class="empty">Store aktif, belum ada job.</div>')
    : `<div class="empty">state/intent_os.db belum tersedia${st.error ? ` — ${esc(st.error)}` : ''}. Sync dulu.</div>`;

  // Approvals
  $('#co-approvals').innerHTML = (st.approvals || []).length ? st.approvals.map(a => `
    <div class="appr-row">
      <b>${esc(a.action)}</b> — ${a.status === 'PENDING' ? '<span style="color:var(--warn)">⏳ PENDING</span>' : a.status === 'APPROVED' ? '<span style="color:var(--ok)">✅ APPROVED</span>' : `<span style="color:var(--err)">✖ ${esc(a.status)}</span>`}<br>
      <span class="dim" style="font-size:11px">subject: <span class="mono">${esc(a.subject_id?.slice(0, 20))}</span> · by ${esc(a.requested_by)}${a.decided_by ? ` · decided by ${esc(a.decided_by)}` : ''}</span>
      ${a.rationale ? `<div class="dim" style="font-size:11px">"${esc(a.rationale)}"</div>` : ''}
    </div>`).join('') : '<div class="empty">Tidak ada approval tercatat.</div>';

  // Events
  $('#co-events').innerHTML = (st.events || []).length ? st.events.map(e => `
    <div class="co-event">
      <div class="ce-head"><span>${esc(e.type || e.event_type || 'EVENT')}</span><span>${esc((e.created_at || e.timestamp || '').slice(0, 19))}</span></div>
      <div>${esc(e.summary || e.payload?.summary || JSON.stringify(e).slice(0, 100))}</div>
      <div class="dim" style="font-size:10px">${esc(e.source || '')} ${e.routed_to ? `→ ${esc(Array.isArray(e.routed_to) ? e.routed_to.join(', ') : e.routed_to)}` : ''}</div>
    </div>`).join('') : '<div class="empty">events.jsonl kosong / belum di-sync.</div>';

  // Artifacts + claims
  const arts = (st.artifacts || []).map(a => `
    <div class="art-row">
      <b>${esc(a.artifact_type)}</b> <span class="pill pill-dim">v${a.version}</span> <span class="pill ${a.status === 'APPROVED' ? 'pill-ok' : 'pill-dim'}">${esc(a.status || '-')}</span>
      <span class="mono dim" style="font-size:10px">${esc(a.artifact_id?.slice(0, 18))}…</span>
      <div class="ar-preview">${esc(a.preview || '')}</div>
    </div>`).join('');
  const claims = (st.claims || []).map(c => `
    <div class="art-row">
      🔎 <b>claim</b> conf ${Number(c.confidence ?? 0).toFixed(2)} — ${c.review_result === 'PASS' ? '<span style="color:var(--ok)">PASS</span>' : c.review_result === 'CONFLICT' ? '<span style="color:var(--limit)">CONFLICT</span>' : esc(c.review_result || 'PENDING')}
      <div class="ar-preview">${esc((c.claim || '').slice(0, 160))} <span class="mono">(${esc((c.source || '').slice(0, 60))})</span></div>
    </div>`).join('');
  $('#co-artifacts').innerHTML = (arts + claims) || '<div class="empty">Belum ada artifact/claim.</div>';
}

$('#btn-co-sync').addEventListener('click', async () => {
  const b = $('#btn-co-sync');
  b.disabled = true; b.textContent = '⏳ Syncing…';
  try {
    const r = await api('/api/company/sync', { method: 'POST', body: JSON.stringify({ adopt: false }) });
    toast(`Sync OK: ${r.fetched.length} file, ${r.agents} agent di registry. Roster diadopsi: tidak.`, 'ok');
    await Promise.all([loadCompany(), loadAgents()]);
  } catch (e) { toast(e.message, 'err'); }
  b.disabled = false; b.textContent = '⇅ Sync dari GitHub';
});

$('#btn-co-gateway').addEventListener('click', async () => {
  const b = $('#btn-co-gateway');
  b.disabled = true;
  const box = $('#co-gateway-result');
  try {
    const r = await api('/api/company/gateway');
    box.className = `test-result ${r.reachable ? 'ok' : 'fail'}`;
    box.innerHTML = r.reachable
      ? `<b>✅ Hermes gateway reachable</b> — ${esc(r.baseUrl)} (${r.latencyMs}ms)<br>
         <span class="dim">default: <span class="mono">${esc(r.defaultModel || '-')}</span>${r.models?.length ? ` · models: ${r.models.map(esc).join(', ')}` : ''}</span>`
      : `<b>❌ Gateway tidak terjangkau</b> — <span class="mono">${esc(r.baseUrl)}</span><br>
         <span class="dim">${esc(r.error)} · ${esc(r.hint || '')}</span>`;
    box.classList.remove('hidden');
  } catch (e) { toast(e.message, 'err'); }
  b.disabled = false;
});

// ─────────────────────────────────────────────── websocket
let ws, wsRetry = 0;
function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    wsRetry = 0;
    $('#ws-status').className = 'pill pill-ok';
    $('#ws-status').textContent = 'WS: live ●';
  };
  ws.onclose = () => {
    $('#ws-status').className = 'pill pill-err';
    $('#ws-status').textContent = 'WS: reconnecting…';
    setTimeout(connectWS, Math.min(10000, 500 * 2 ** wsRetry++));
  };
  ws.onmessage = (e) => {
    const evt = JSON.parse(e.data);
    pushFeed(evt);
    const { event, data } = evt;
    if (event === 'agent_status_change' || event === 'queue_update' || event === 'agent_config_change') {
      debounce('agents', loadAgents, 300);
    }
    if (event === 'delegation' || event === 'thread_update') {
      debounce('threads', loadThreads, 400);
    }
    if (event === 'hop_update' && state.selectedThread === data.threadId) {
      debounce('view', () => loadThreadView(state.selectedThread, true), 300);
    }
    if (event === 'error' && data.agentId) {
      toast(`❌ ${state.agentNames[data.agentId] || data.agentId}: ${data.error}`, 'err');
    }
    if (event === 'company_sync') {
      toast(`🏢 Company OS synced (${data.fetched?.length || 0} file, roster: ${data.adopted || 0} agent)`, 'ok');
      debounce('agents', loadAgents, 300);
    }
    if (event === 'roster_adopted') {
      debounce('agents', loadAgents, 300);
    }
    if (event === 'api_limit_warning') {
      toast(`⚠️ ${data.provider}: quota menipis (${data.remaining} tersisa)`, 'err');
    }
    if (['error', 'api_limit_warning', 'circuit_breaker'].includes(event)) {
      debounce('metrics', loadMetrics, 500);
    }
  };
}

const timers = {};
function debounce(key, fn, ms) { clearTimeout(timers[key]); timers[key] = setTimeout(fn, ms); }

// ─────────────────────────────────────────────── boot
$('#btn-refresh').addEventListener('click', () => { loadAgents(); loadThreads(); loadMetrics(); });

$('#mode-select').addEventListener('change', async (e) => {
  try {
    await api('/api/mode', { method: 'POST', body: JSON.stringify({ mode: e.target.value }) });
    toast(`Engine mode: ${e.target.value.toUpperCase()}${e.target.value === 'live' ? ' — semua call ke endpoint real, error akan tampil apa adanya' : e.target.value === 'sim' ? ' — simulasi (demo)' : ' — real bila kredensial/gateway tersedia'}`, 'ok');
    loadAgents();
  } catch (err) { toast(err.message, 'err'); }
});

(async function boot() {
  await loadProviders();
  try { const m = await api('/api/mode'); $('#mode-select').value = m.mode; } catch { /* default */ }
  await Promise.all([loadAgents(), loadThreads(), loadMetrics()]);
  const evts = await api('/api/events?limit=30').catch(() => []);
  for (const e of evts.reverse()) pushFeed(e);
  if (state.threads.length && !state.selectedThread) {
    state.selectedThread = state.threads[0].threadId;
    renderThreadList();
    loadThreadView(state.selectedThread, true);
  }
  connectWS();
  setInterval(loadMetrics, 15000);
  setInterval(loadAgents, 20000);
})();
