'use strict';

const store = {
  dots: [],
  messages: [],
  runs: [],
  routines: [],
  agents: [],
  connections: [],
  providers: [],
  hasPlaywright: false,
  urls: { local: '', lan: [], tailscale: [] },
  pin: null,
  activeDotId: 'everything',
  activeTab: 'chat',
  activeLog: null,
  es: null,
};

const el = (id) => document.getElementById(id);
const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const md = (t) => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*]+)\*/g, '<em>$1</em>');
const fmtTime = (iso) => { try { return new Date(iso).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };
const runStatusText = (s) => ({ pending_start: 'Chờ bắt đầu', planning: 'Đang lập kế hoạch', pending_plan_approval: 'Chờ duyệt Plan', await_gate: 'Chờ bạn quyết định', running: 'Đang điều phối', await_merge: 'Chờ Merge', merged: 'Đã Merge', done: 'Hoàn tất', failed: 'Lỗi', stopped: 'Đã dừng', rejected: 'Đã huỷ' })[s] || s;
const stepIcon = (s) => ({ waiting: '⏸', running: '⏳', done: '✅', failed: '❌', stopped: '⏹', reverted: '↩' })[s] || '•';

async function api(url, opts = {}) {
  const res = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}
function maybeNotify(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted' || document.visibilityState === 'visible') return;
  const opts = { body: String(body || '').replace(/[*`]/g, '').slice(0, 140), icon: '/icon.svg' };
  // Chrome Android cấm new Notification(), bắt buộc đi qua service worker.
  if (navigator.serviceWorker?.controller) navigator.serviceWorker.ready.then((reg) => reg.showNotification(title, opts)).catch(() => {});
  else try { new Notification(title, opts); } catch (_) {}
}

// Theme & drawers
if (localStorage.getItem('od_theme')) document.documentElement.setAttribute('data-theme', localStorage.getItem('od_theme'));
el('theme-toggle-btn').addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('od_theme', next);
});
const closeSidebar = () => { el('sidebar').classList.remove('open'); if (el('config-panel').classList.contains('hidden')) el('backdrop').classList.add('hidden'); };
el('open-sidebar-btn').addEventListener('click', () => { el('sidebar').classList.add('open'); el('backdrop').classList.remove('hidden'); });
el('close-sidebar-btn').addEventListener('click', closeSidebar);
el('backdrop').addEventListener('click', () => { el('sidebar').classList.remove('open'); el('config-panel').classList.add('hidden'); el('backdrop').classList.add('hidden'); });

// Tabs
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    store.activeTab = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab-pane').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${store.activeTab}`);
      p.classList.toggle('hidden', p.id !== `tab-${store.activeTab}`);
    });
    if (store.activeTab === 'browser') loadBrowserTab();
    if (store.activeTab === 'routines') renderRoutines();
  });
});

const ROLES = ['planner', 'coder', 'reviewer'];
const modelCache = new Map(); // connectionId -> Promise<string[]>
function fillRoleSelect(role, val = 'auto') {
  const sel = el(`role-${role}`);
  const option = (v, label) => `<option value="${esc(v)}">${esc(label)}</option>`;
  const label = (c) => store.providers.find((p) => p.id === c.provider)?.label || c.provider;
  sel.innerHTML = option('auto', 'Tự chọn CLI')
    + `<optgroup label="CLI trên PC">${store.agents.filter((a) => a.installed).map((a) => option(a.id, a.label)).join('')}</optgroup>`
    + (store.connections.length ? `<optgroup label="Gọi thẳng API">${store.connections.map((c) => option(`api:${c.id}`, `🔑 ${c.name} (${label(c)})`)).join('')}</optgroup>` : '');
  sel.value = val || 'auto';
  if (!sel.value) sel.value = 'auto';
  syncModelInputs();
}
const connectionModels = (id, fresh) => {
  if (fresh || !modelCache.has(id)) {
    const job = api(`/api/connections/${id}/models`).then((r) => r.models);
    modelCache.set(id, job);
    job.catch(() => modelCache.delete(id));
  }
  return modelCache.get(id);
};
function syncModelInputs() {
  let anyApi = false;
  for (const role of ROLES) {
    const val = el(`role-${role}`).value;
    const isApi = val.startsWith('api:');
    anyApi = anyApi || isApi;
    el(`model-${role}`).classList.toggle('hidden', !isApi);
    if (!isApi) continue;
    connectionModels(val.slice(4)).then((models) => {
      if (el(`role-${role}`).value === val) el(`models-${role}`).innerHTML = models.map((m) => `<option value="${esc(m)}"></option>`).join('');
    }).catch((err) => { el('config-status').textContent = `Không tải được danh sách model: ${err.message}`; });
  }
  el('api-turns-group').classList.toggle('hidden', !anyApi);
  el('api-budget-group').classList.toggle('hidden', !anyApi);
}
ROLES.forEach((role) => el(`role-${role}`).addEventListener('change', () => { el(`model-${role}`).value = ''; syncModelInputs(); }));

const renderUsage = () => { el('api-used').textContent = `Hôm nay đã dùng ${(store.usage?.dots?.[store.activeDotId] || 0).toLocaleString('vi-VN')} token (chỉ tính phần gọi API, không gồm CLI).`; };

function renderConnections() {
  const box = el('conn-list');
  box.innerHTML = '';
  for (const c of store.connections) {
    const row = document.createElement('div');
    row.className = 'url-row';
    row.innerHTML = `<span style="min-width:0;overflow-wrap:anywhere"><strong>${esc(c.name)}</strong> <span class="muted small">${esc(c.hint)}<br>${esc(c.baseUrl)}</span></span><span class="row-actions"></span>`;
    const add = (label, cls, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = `btn small ${cls}`; b.textContent = label;
      b.addEventListener('click', async () => {
        b.disabled = true;
        try { el('conn-status').textContent = await fn(); } catch (err) { el('conn-status').textContent = `⚠️ ${err.message}`; }
        b.disabled = false;
      });
      row.querySelector('.row-actions').appendChild(b);
    };
    add('Kiểm tra', 'btn-ghost', async () => `✅ ${c.name}: kết nối được, ${(await connectionModels(c.id, true)).length} model.`);
    add('Đổi key', 'btn-ghost', async () => {
      const key = el('conn-key').value;
      if (!key) return 'Dán key mới vào ô API key bên dưới rồi bấm lại "Đổi key".';
      await api(`/api/connections/${c.id}`, { method: 'PATCH', body: JSON.stringify({ key }) });
      el('conn-key').value = ''; modelCache.delete(c.id);
      return `Đã đổi key của ${c.name}.`;
    });
    add('Xoá', 'btn-danger', async () => {
      if (!confirm(`Xoá API key "${c.name}"?`)) return '';
      await api(`/api/connections/${c.id}`, { method: 'DELETE' });
      return `Đã xoá ${c.name}.`;
    });
    box.appendChild(row);
  }
}
function setConnections(list) {
  store.connections = list;
  renderConnections();
  if (!el('config-panel').classList.contains('hidden')) for (const role of ROLES) fillRoleSelect(role, el(`role-${role}`).value);
}
const syncProviderForm = () => {
  const p = store.providers.find((x) => x.id === el('conn-provider').value);
  if (!p) return;
  el('conn-base').placeholder = p.base;
  el('conn-name').placeholder = p.label;
  el('conn-key').placeholder = p.keyOptional ? 'Không bắt buộc' : 'Bắt buộc';
};
el('conn-provider').addEventListener('change', syncProviderForm);
el('conn-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const c = await api('/api/connections', { method: 'POST', body: JSON.stringify({ provider: el('conn-provider').value, name: el('conn-name').value, key: el('conn-key').value, baseUrl: el('conn-base').value }) });
    for (const id of ['conn-name', 'conn-key', 'conn-base']) el(id).value = '';
    el('conn-status').textContent = `Đã lưu ${c.name}. Bấm "Kiểm tra" để thử, rồi chọn ở Planner / Coder / Reviewer.`;
  } catch (err) { el('conn-status').textContent = `⚠️ ${err.message}`; }
});

function renderDots() {
  const box = el('dot-list');
  box.innerHTML = '';
  const waits = ['pending_start', 'pending_plan_approval', 'await_gate', 'await_merge'];
  for (const d of store.dots) {
    const cnt = d.id === 'everything'
      ? store.runs.filter((r) => waits.includes(r.status)).length
      : store.runs.filter((r) => r.channelId === d.id && waits.includes(r.status)).length;
    const btn = document.createElement('button');
    btn.className = 'channel-item' + (d.id === store.activeDotId ? ' active' : '');
    btn.innerHTML = `
      <div class="channel-item-left">
        <span class="dot-avatar" style="background:${esc(d.color || '#38bdf8')}"></span>
        <div style="min-width:0">
          <div class="channel-item-name">${esc(d.name)}</div>
          <div class="channel-item-sub">${esc(d.persona || d.cwd || '')}</div>
        </div>
      </div>
      ${cnt ? `<span class="badge-count">${cnt}</span>` : ''}
    `;
    btn.addEventListener('click', () => {
      store.activeDotId = d.id;
      renderAll();
      closeSidebar();
      if (store.activeTab === 'browser') loadBrowserTab();
      if (store.activeTab === 'routines') renderRoutines();
      if (!el('config-panel').classList.contains('hidden')) loadConfigPanel();
    });
    box.appendChild(btn);
  }
}

function renderPendingBar() {
  const waits = ['pending_start', 'pending_plan_approval', 'await_gate', 'await_merge'];
  const list = store.activeDotId === 'everything'
    ? store.runs.filter((r) => waits.includes(r.status))
    : store.runs.filter((r) => r.channelId === store.activeDotId && waits.includes(r.status));
  el('pending-bar').classList.toggle('hidden', !list.length);
  if (!list.length) return;
  el('pending-count').textContent = list.length;
  el('pending-pills').innerHTML = '';
  for (const r of list) {
    const p = document.createElement('button');
    p.className = 'pending-pill';
    p.textContent = `⏳ ${r.title} (${runStatusText(r.status)})`;
    p.addEventListener('click', () => {
      if (store.activeDotId === 'everything' && r.channelId !== 'everything') { store.activeDotId = r.channelId; renderAll(); }
      document.querySelector(`[data-run-id="${r.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    el('pending-pills').appendChild(p);
  }
}

async function openLog(title, url, ref = null) {
  store.activeLog = ref || { url };
  const mine = store.activeLog;
  const show = (text) => { if (store.activeLog === mine) el('log-output').textContent = text || '(Chưa có log)'; };
  el('log-modal-title').textContent = title;
  el('log-output').textContent = 'Đang tải...';
  el('log-modal').classList.remove('hidden');
  try { show((await api(url)).output); } catch (err) { show(err.message); }
}
el('close-log-modal').addEventListener('click', () => { store.activeLog = null; el('log-modal').classList.add('hidden'); });

function tokenText(run) {
  const sum = (k) => (run.steps || []).reduce((n, s) => n + (s.usage?.[k] || 0), 0);
  return sum('requests') ? `Token API: vào ${sum('input').toLocaleString('vi-VN')} (cache ${sum('cached').toLocaleString('vi-VN')}), ra ${sum('output').toLocaleString('vi-VN')}` : '';
}

// Đồ thị dạng danh sách: đọc được trên điện thoại. Trước khi duyệt phải thấy đủ prompt, phạm vi ghi và lệnh sẽ chạy.
function buildGraph(run) {
  const g = run.graph;
  const icon = { waiting: '⚪', running: '🔄', integrating: '🔄', done: '✅', failed: '❌', blocked: '⛔', await_gate: '✋' };
  const box = document.createElement('div');
  box.className = 'graph-box';
  const open = new Set([...document.querySelectorAll(`[data-run-id="${run.id}"] .graph-box details[open]`)].map((d) => d.dataset.node));
  box.innerHTML = `${run.verdict ? `<div class="verdict v-${esc(run.verdict.status)}">${esc(run.verdict.status)}</div>` : ''}${g.nodes.map((n) => `<details data-node="${esc(n.id)}"${open.has(n.id) ? ' open' : ''}><summary>${icon[n.status] || '•'} <b>${esc(n.id)}</b> ${esc(n.title)}<small>${esc([n.agent || n.role || n.kind, n.deps.length ? `← ${n.deps.join(', ')}` : '', n.attempt > 1 ? `lần ${n.attempt}` : ''].filter(Boolean).join(' · '))}</small></summary><pre>${esc([n.prompt, n.writes?.length ? `Được ghi: ${n.writes.join(', ')}` : '', n.cmd ? `Lệnh: ${n.cmd}` : '', ...(n.checks || []).map((c) => `Check: ${c.cmd}`), n.feedback ? `Lỗi: ${n.feedback}` : ''].filter(Boolean).join('\n'))}</pre></details>`).join('')}<div class="run-meta">Kiểm tra cuối: ${esc(g.acceptance.map((c) => c.cmd).join(' ; ') || 'KHÔNG CÓ → kết quả tối đa là UNKNOWN')}</div>`;
  return box;
}

function buildRunCard(run) {
  const card = document.createElement('div');
  card.className = `run-card status-${run.status}`;
  card.dataset.runId = run.id;
  const meta = [...(run.kind === 'ask' ? ['planner'] : run.kind === 'fix' ? ['coder', 'reviewer'] : run.kind === 'research' ? ['planner', 'coder'] : ROLES).map((role) => `${run.kind === 'ask' ? 'Trả lời' : run.kind === 'research' ? (role === 'planner' ? 'Trưởng nhóm' : 'Nhánh') : role[0].toUpperCase() + role.slice(1)}: ${run.agentLabels?.[role] || run.agents[role]}`), tokenText(run), run.branchName ? `Nhánh: ${run.branchName}` : ''].filter(Boolean).join(' · ');
  card.innerHTML = `<div class="run-head"><div><div class="run-title">${esc(run.title)}</div><div class="run-meta">${esc(meta)}</div></div><span class="run-badge">${esc(runStatusText(run.status))}</span></div><div class="steps-list"></div>${run.diffStat ? `<pre class="diff-stat">${esc(run.diffStat)}</pre>` : ''}${run.summary ? `<div class="run-meta" style="white-space:pre-wrap">${esc(run.summary)}</div>` : ''}<div class="run-actions"></div>`;
  const stepsBox = card.querySelector('.steps-list');
  if (run.graph) stepsBox.before(buildGraph(run));
  for (const s of run.steps || []) {
    const row = document.createElement('div');
    row.className = 'step-row';
    row.innerHTML = `<div class="step-left"><span class="step-role ${esc(s.role)}">${esc(s.role)}</span><span class="step-title">${esc(s.title)}</span></div><span class="step-state">${stepIcon(s.status)} ${esc(s.agentLabel || s.agentId)}</span>`;
    row.addEventListener('click', () => openLog(`${s.role.toUpperCase()}: ${s.title}`, `/api/runs/${run.id}/steps/${s.id}`, { runId: run.id, stepId: s.id }));
    if (s.checkpoint && ['await_merge', 'failed', 'stopped'].includes(run.status)) {
      const back = document.createElement('button');
      back.className = 'btn btn-ghost small'; back.textContent = '↩'; back.title = 'Quay code về ngay sau bước này';
      back.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`Quay code trong nhánh về ngay sau bước "${s.title}"? Trạng thái hiện tại được chụp lại để hoàn tác nếu cần.`)) return;
        try { await api(`/api/runs/${run.id}/rollback`, { method: 'POST', body: JSON.stringify({ stepId: s.id }) }); } catch (err) { alert(err.message); }
      });
      row.appendChild(back);
    }
    stepsBox.appendChild(row);
  }
  const actions = card.querySelector('.run-actions');
  const addAct = (label, cls, act, ask, extra = {}) => {
    const b = document.createElement('button'); b.className = `btn small ${cls}`; b.textContent = label;
    b.addEventListener('click', async () => { const note = ask ? prompt(ask, '') : ''; if (note === null) return; const v = run.verdict?.status; if (run.graph && ['merge', 'pr'].includes(act) && v && v !== 'CONFIRMED') { if (!confirm(`Kết quả là ${v}, CHƯA được xác nhận:\n- ${run.verdict.reasons.join('\n- ')}\n\nVẫn tiếp tục?`)) return; extra = { accept: v }; } b.disabled = true; try { await api(`/api/runs/${run.id}/${act}`, { method: 'POST', body: JSON.stringify({ note, ...extra }) }); } catch (e) { alert(e.message); b.disabled = false; } });
    actions.appendChild(b);
  };
  if (run.status === 'pending_start') { addAct('🚀 Bắt đầu lập kế hoạch', 'btn-approve', 'start_plan'); addAct('Huỷ', 'btn-danger', 'reject'); }
  else if (run.status === 'pending_plan_approval') { addAct('✓ Duyệt kế hoạch & Tự chạy', 'btn-approve', 'approve_plan', '', { digest: run.graph?.digest }); addAct('Huỷ', 'btn-danger', 'reject'); }
  else if (run.status === 'planning' || run.status === 'running') { addAct('⏹ Dừng', 'btn-danger', 'stop'); }
  else if (run.status === 'await_gate') {
    for (const n of (run.graph?.nodes || []).filter((x) => x.status === 'await_gate')) {
      addAct(`✓ ${n.title}`, 'btn-approve', 'gate', `${n.prompt || n.title}\n\nGhi chú cho các node sau (có thể để trống):`, { nodeId: n.id, decision: 'approve' });
      addAct(`✗ ${n.title}`, 'btn-danger', 'gate', 'Lý do từ chối:', { nodeId: n.id, decision: 'reject' });
    }
    addAct('⏹ Dừng', 'btn-ghost', 'stop');
  } else if (run.status === 'await_merge') { addAct('🔀 Merge', 'btn-approve', 'merge'); addAct('💬 Góp ý', 'btn-ghost', 'resume', 'Cần agent sửa gì thêm trong nhánh này?'); addAct('🔗 Tạo PR', 'btn-ghost', 'pr'); addAct('🗑 Huỷ nhánh', 'btn-danger', 'discard'); }
  else if (run.status === 'failed' || run.status === 'stopped') {
    addAct('▶ Chạy tiếp', 'btn-approve', 'resume', 'Ghi chú thêm cho agent (có thể để trống):');
    if (run.worktreePath) addAct('🗑 Dọn nhánh cô lập', 'btn-danger', 'discard');
  }
  if (/^https:\/\//.test(run.prUrl || '')) {
    const link = document.createElement('a'); link.className = 'btn btn-ghost small'; link.textContent = 'Mở PR'; link.href = run.prUrl; link.target = '_blank'; link.rel = 'noopener';
    actions.appendChild(link);
  }
  if (run.hasDiff || run.diffStat) {
    const b = document.createElement('button'); b.className = 'btn btn-ghost small'; b.textContent = 'Xem Diff';
    b.addEventListener('click', () => openLog(`Git Diff — ${run.branchName || run.title}`, `/api/runs/${run.id}/diff`));
    actions.appendChild(b);
  }
  return card;
}

function renderMessages() {
  const dot = store.dots.find((d) => d.id === store.activeDotId);
  el('dot-title').textContent = dot ? dot.name : 'OpenDuet Dots';
  el('dot-subtitle').textContent = dot ? (dot.persona || dot.cwd || '') : '';
  const box = el('messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const list = store.messages.filter((m) => m.channelId === store.activeDotId);
  const shown = new Set();
  box.innerHTML = '';
  for (const m of list) {
    const w = document.createElement('div');
    w.className = `msg ${m.role}`;
    w.innerHTML = `<div class="bubble">${md(m.text)}</div>`;
    if (m.runId && !shown.has(m.runId)) {
      const r = store.runs.find((x) => x.id === m.runId);
      if (r) { shown.add(r.id); w.appendChild(buildRunCard(r)); }
    }
    const meta = document.createElement('div'); meta.className = 'msg-meta';
    meta.textContent = `${m.role === 'user' ? 'Bạn' : (dot ? dot.name : 'Dot')} · ${fmtTime(m.createdAt)}`;
    w.appendChild(meta);
    box.appendChild(w);
  }
  if (nearBottom || store.shownDotId !== store.activeDotId) box.scrollTop = box.scrollHeight;
  store.shownDotId = store.activeDotId;
}

// Browser Tab
async function loadBrowserTab() {
  try { applyBrowserMeta(await api(`/api/dots/${store.activeDotId}/browser`)); }
  catch (e) { el('browser-title-text').textContent = e.message; }
}
// Gửi thao tác rồi hiện kết quả; khi lỗi vẫn tải lại ảnh để thấy trang đang ở đâu.
async function browserAction(action, body = {}) {
  el('browser-title-text').textContent = 'Đang xử lý...';
  try { applyBrowserMeta(await api(`/api/dots/${store.activeDotId}/browser/${action}`, { method: 'POST', body: JSON.stringify(body) })); }
  catch (err) { await loadBrowserTab(); alert(err.message); }
}
function applyBrowserMeta(meta) {
  if (meta.dotId !== store.activeDotId) return; // đã chuyển Dot trong lúc chờ
  if (document.activeElement !== el('browser-url-input')) el('browser-url-input').value = meta.url === 'about:blank' ? '' : meta.url;
  el('browser-mode-badge').textContent = (meta.mode || 'preview').toUpperCase();
  el('browser-title-text').textContent = meta.title || '';
  el('browser-img').src = meta.imageUrl;
}
el('browser-nav-form').addEventListener('submit', (e) => {
  e.preventDefault();
  el('browser-url-input').blur();
  browserAction('navigate', { url: el('browser-url-input').value.trim() });
});
el('browser-refresh-btn').addEventListener('click', () => browserAction('refresh'));
el('browser-click-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const selector = el('browser-click-sel').value.trim();
  if (selector) browserAction('click', { selector });
});
el('browser-fill-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const selector = el('browser-fill-sel').value.trim();
  const value = el('browser-fill-val').value;
  if (!selector) return;
  el('browser-fill-val').value = ''; // xoá khỏi DOM ngay
  browserAction('fill', { selector, value });
});

// Routines Tab
const routineCall = (path, method = 'POST') => api(`/api/routines/${path}`, { method }).catch((err) => alert(err.message));
function renderRoutines() {
  const list = store.routines.filter((r) => store.activeDotId === 'everything' || r.dotId === store.activeDotId);
  const box = el('routines-list');
  if (!list.length) { box.innerHTML = '<div class="muted small">Chưa có lịch chạy nền nào cho Dot này.</div>'; return; }
  box.innerHTML = '';
  for (const r of list) {
    const item = document.createElement('div');
    item.className = 'rt-item';
    const last = r.lastRunAt ? new Date(r.lastRunAt).toLocaleString('vi-VN', { hour12: false }) : 'Chưa chạy';
    item.innerHTML = `<div><div class="rt-title">${esc(r.title)}</div><div class="rt-meta">${esc(r.type)} · ${r.at ? `mỗi ngày lúc ${esc(r.at)}` : `mỗi ${r.intervalMinutes} phút`} · gần nhất: ${esc(last)}</div></div><div class="row-actions"></div>`;
    const acts = item.querySelector('.row-actions');
    const toggleBtn = document.createElement('button');
    toggleBtn.className = `btn small ${r.enabled ? 'btn-approve' : 'btn-ghost'}`;
    toggleBtn.textContent = r.enabled ? 'Đang bật' : 'Đang tắt';
    toggleBtn.addEventListener('click', () => routineCall(`${r.id}/toggle`));
    const runBtn = document.createElement('button');
    runBtn.className = 'btn small btn-secondary';
    runBtn.textContent = 'Chạy ngay';
    runBtn.addEventListener('click', () => routineCall(`${r.id}/run_now`));
    const delBtn = document.createElement('button');
    delBtn.className = 'btn small btn-danger';
    delBtn.textContent = 'Xoá';
    delBtn.addEventListener('click', () => routineCall(r.id, 'DELETE'));
    acts.append(toggleBtn, runBtn, delBtn);
    box.appendChild(item);
  }
}
el('routine-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/routines', {
      method: 'POST',
      body: JSON.stringify({
        dotId: store.activeDotId,
        title: el('rt-title').value.trim(),
        intervalMinutes: Number(el('rt-interval').value || 60),
        at: el('rt-at').value,
        type: el('rt-type').value,
        target: el('rt-target').value.trim(),
        enabled: true,
      }),
    });
    el('rt-title').value = ''; el('rt-target').value = '';
  } catch (err) { alert(err.message); }
});

function renderAll() { renderDots(); renderPendingBar(); renderMessages(); if (store.activeTab === 'routines') renderRoutines(); }
// Gộp nhiều sự kiện SSE liên tiếp vào một lần vẽ.
let renderQueued = false;
function queueRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderAll(); });
}

// Config Drawer
async function loadConfigPanel() {
  const d = store.dots.find((x) => x.id === store.activeDotId); if (!d) return;
  el('ch-persona').value = d.persona || '';
  el('ch-cwd').value = d.cwd || '';
  el('ch-test').value = d.testCmd || '';
  el('ch-setup').value = d.setupCmd || '';
  el('ch-rounds').value = d.researchRounds || '';
  el('ch-autonomy').value = d.autonomyMode || 'ask_plan';
  el('ch-retries').value = d.maxRetries ?? 2;
  el('ch-worktree').checked = d.useWorktree !== false;
  for (const role of ROLES) { el(`model-${role}`).value = d.models?.[role] || ''; fillRoleSelect(role, d.roles?.[role]); }
  el('ch-api-turns').value = d.apiMaxTurns || '';
  el('ch-api-daily').value = d.apiDailyTokens || '';
  renderUsage();
  renderConnections();
  el('delete-dot-btn').classList.toggle('hidden', d.id === 'everything');
  const res = await api(`/api/dots/${d.id}/memory`);
  if (d.id !== store.activeDotId) return; // đã chuyển Dot trong lúc tải
  el('memory-editor').value = res.content || '';
  el('config-status').textContent = '';
}
el('open-config-btn').addEventListener('click', () => { el('config-panel').classList.remove('hidden'); if (window.innerWidth <= 820) el('backdrop').classList.remove('hidden'); loadConfigPanel().catch((e) => (el('config-status').textContent = e.message)); });
el('close-config-btn').addEventListener('click', () => { el('config-panel').classList.add('hidden'); el('backdrop').classList.add('hidden'); });
el('save-config-btn').addEventListener('click', async () => {
  try {
    await api(`/api/dots/${store.activeDotId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        persona: el('ch-persona').value.trim(),
        cwd: el('ch-cwd').value.trim(),
        testCmd: el('ch-test').value.trim(),
        setupCmd: el('ch-setup').value.trim(),
        researchRounds: Number(el('ch-rounds').value) || 1,
        autonomyMode: el('ch-autonomy').value,
        maxRetries: Number(el('ch-retries').value),
        useWorktree: el('ch-worktree').checked,
        roles: { planner: el('role-planner').value, coder: el('role-coder').value, reviewer: el('role-reviewer').value },
        models: Object.fromEntries(ROLES.map((role) => [role, el(`model-${role}`).value.trim()])),
        apiMaxTurns: Number(el('ch-api-turns').value) || null,
        apiDailyTokens: Number(el('ch-api-daily').value) || null,
      }),
    });
    el('config-status').textContent = 'Đã lưu cấu hình Dot.';
  } catch (e) { el('config-status').textContent = e.message; }
});
el('save-memory-btn').addEventListener('click', async () => {
  try {
    await api(`/api/dots/${store.activeDotId}/memory`, { method: 'PUT', body: JSON.stringify({ content: el('memory-editor').value }) });
    el('config-status').textContent = 'Đã lưu MEMORY.md.';
  } catch (e) { el('config-status').textContent = e.message; }
});
el('delete-dot-btn').addEventListener('click', async () => {
  const d = store.dots.find((x) => x.id === store.activeDotId);
  if (!d || d.id === 'everything' || !confirm(`Xoá Dot "${d.name}"?`)) return;
  try { await api(`/api/dots/${d.id}`, { method: 'DELETE' }); }
  catch (err) { el('config-status').textContent = err.message; return; }
  store.activeDotId = 'everything';
  el('config-panel').classList.add('hidden'); el('backdrop').classList.add('hidden');
});

// New Dot Modal
el('new-dot-btn').addEventListener('click', () => el('dot-modal').classList.remove('hidden'));
const hideDotModal = () => el('dot-modal').classList.add('hidden');
el('close-dot-modal').addEventListener('click', hideDotModal); el('cancel-dot-modal').addEventListener('click', hideDotModal);
el('dot-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const d = await api('/api/dots', { method: 'POST', body: JSON.stringify({ name: el('new-dot-name').value.trim(), color: el('new-dot-color').value, persona: el('new-dot-persona').value.trim(), cwd: el('new-dot-cwd').value.trim(), testCmd: el('new-dot-test').value.trim() }) });
    if (!store.dots.some((x) => x.id === d.id)) store.dots.push(d);
    store.activeDotId = d.id; el('dot-form').reset(); hideDotModal(); closeSidebar(); renderAll();
  } catch (err) { alert(err.message); }
});

// Settings Modal
el('open-settings-btn').addEventListener('click', () => {
  el('pair-pin').textContent = store.pin || '(xem trên PC)';
  const urls = [...(store.urls.tailscale || []).map((u) => ({ l: 'Tailscale', u })), ...(store.urls.lan || []).map((u) => ({ l: 'LAN', u })), { l: 'PC Local', u: store.urls.local }].filter((x) => x.u);
  el('pair-urls').innerHTML = urls.map((x) => `<div class="url-row"><span><strong>${esc(x.l)}:</strong> <code>${esc(x.u)}</code></span><button class="btn btn-ghost small" data-copy="${esc(x.u)}">Copy</button></div>`).join('');
  el('pair-urls').querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => { navigator.clipboard?.writeText(b.dataset.copy); b.textContent = '✓'; setTimeout(() => (b.textContent = 'Copy'), 1200); }));
  el('agents-list').innerHTML = `<div class="url-row"><span>${store.sandbox?.active ? '🟢' : '🔴'} <strong>Sandbox cho agent</strong></span><span class="muted small">${store.sandbox?.active ? 'Đang bật' : `Tắt: ${esc(store.sandbox?.reason)}. Code agent chạy đọc được API key.`}</span></div>` + `<div class="url-row"><span>${store.hasPlaywright ? '🟢' : '🟡'} <strong>Chromium (Playwright)</strong></span><span class="muted small">${store.hasPlaywright ? 'Sẵn sàng' : 'Chế độ Preview'}</span></div>` +
    store.agents.map((a) => `<div class="url-row"><span>${a.installed ? '🟢' : '⚪'} <strong>${esc(a.label)}</strong></span><span class="muted small">${a.installed ? 'Sẵn sàng' : 'Chưa cài'}</span></div>`).join('');
  el('settings-modal').classList.remove('hidden');
});
el('close-settings-modal').addEventListener('click', () => el('settings-modal').classList.add('hidden'));

el('notify-btn').addEventListener('click', async () => { if ('Notification' in window) { await Notification.requestPermission(); el('notify-btn').textContent = Notification.permission === 'granted' ? '🔔 Đã bật' : '🔔'; } });

const msgInput = el('msg-input');
msgInput.addEventListener('input', () => { msgInput.style.height = 'auto'; msgInput.style.height = Math.min(msgInput.scrollHeight, 140) + 'px'; });
msgInput.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); el('composer').requestSubmit(); } });
el('composer').addEventListener('submit', async (e) => {
  e.preventDefault(); const text = msgInput.value.trim(); if (!text) return;
  msgInput.value = ''; msgInput.style.height = 'auto';
  try { await api(`/api/dots/${store.activeDotId}/messages`, { method: 'POST', body: JSON.stringify({ text, mode: el('msg-mode').value }) }); }
  catch (err) { if (!msgInput.value) msgInput.value = text; alert(err.message); }
});

function connectSSE() {
  if (store.es) store.es.close();
  const badge = el('conn-badge'); const es = new EventSource('/api/events'); store.es = es;
  es.addEventListener('open', () => { badge.className = 'conn-badge online'; badge.innerHTML = '<span class="dot"></span>Đã nối PC'; loadState().catch(() => {}); });
  es.addEventListener('error', () => { badge.className = 'conn-badge offline'; badge.innerHTML = '<span class="dot"></span>Nối lại...'; });
  es.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (!store.messages.some((x) => x.id === m.id)) { store.messages.push(m); if (m.notify && !m.sourceChannelId) maybeNotify('OpenDuet Dots', m.text); if (m.channelId === store.activeDotId) queueRender(); } });
  es.addEventListener('run', (e) => { const r = JSON.parse(e.data); const i = store.runs.findIndex((x) => x.id === r.id); if (i >= 0) store.runs[i] = r; else store.runs.push(r); queueRender(); });
  es.addEventListener('step_output', (e) => {
    const { runId, stepId, output } = JSON.parse(e.data);
    if (store.activeLog && store.activeLog.runId === runId && store.activeLog.stepId === stepId) { const pre = el('log-output'); pre.textContent = output; pre.scrollTop = pre.scrollHeight; }
  });
  es.addEventListener('usage', (e) => { store.usage = JSON.parse(e.data); renderUsage(); });
  es.addEventListener('connections', (e) => setConnections(JSON.parse(e.data)));
  es.addEventListener('browser_updated', (e) => { const meta = JSON.parse(e.data); if (meta.dotId === store.activeDotId && store.activeTab === 'browser') applyBrowserMeta(meta); });
  es.addEventListener('dot_created', (e) => { const d = JSON.parse(e.data); if (!store.dots.some((x) => x.id === d.id)) { store.dots.push(d); renderDots(); } });
  es.addEventListener('dot_updated', (e) => { const d = JSON.parse(e.data); const i = store.dots.findIndex((x) => x.id === d.id); if (i >= 0) store.dots[i] = d; renderAll(); });
  es.addEventListener('dot_deleted', (e) => { const { id } = JSON.parse(e.data); store.dots = store.dots.filter((x) => x.id !== id); store.runs = store.runs.filter((x) => x.channelId !== id); store.routines = store.routines.filter((x) => x.dotId !== id); if (store.activeDotId === id) store.activeDotId = 'everything'; renderAll(); });
  es.addEventListener('routine_created', (e) => { const r = JSON.parse(e.data); if (!store.routines.some((x) => x.id === r.id)) { store.routines.push(r); if (store.activeTab === 'routines') renderRoutines(); } });
  es.addEventListener('routine_updated', (e) => { const r = JSON.parse(e.data); const i = store.routines.findIndex((x) => x.id === r.id); if (i >= 0) store.routines[i] = r; if (store.activeTab === 'routines') renderRoutines(); });
  es.addEventListener('routine_deleted', (e) => { const { id } = JSON.parse(e.data); store.routines = store.routines.filter((x) => x.id !== id); if (store.activeTab === 'routines') renderRoutines(); });
}

// Gọi lại mỗi khi SSE nối (lại) để không sót sự kiện xảy ra lúc mất kết nối.
async function loadState() {
  const d = await api('/api/state');
  Object.assign(store, { dots: d.dots, messages: d.messages, runs: d.runs, routines: d.routines || [], agents: d.agents, connections: d.connections, providers: d.providers, usage: d.usage, sandbox: d.sandbox, hasPlaywright: d.hasPlaywright, urls: d.urls, pin: d.pin || null });
  if (!store.dots.some((x) => x.id === store.activeDotId)) store.activeDotId = 'everything';
  if (!el('conn-provider').options.length) {
    el('conn-provider').innerHTML = store.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
    syncProviderForm();
  }
  renderConnections();
  renderAll();
}

async function startApp() {
  await loadState();
  el('login-screen').classList.add('hidden'); el('app').classList.remove('hidden');
  if ('Notification' in window && Notification.permission === 'granted') el('notify-btn').textContent = '🔔 Đã bật';
  connectSSE();
}
el('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('/api/login', { method: 'POST', body: JSON.stringify({ pin: el('pin-input').value.trim() }) }); await startApp(); }
  catch (err) { el('login-error').textContent = err.message; el('login-error').classList.remove('hidden'); }
});
(async () => {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  try { const st = await api('/api/status'); if (st.authenticated) await startApp(); else el('login-screen').classList.remove('hidden'); }
  catch { el('login-screen').classList.remove('hidden'); el('login-error').textContent = 'Không kết nối được server PC.'; el('login-error').classList.remove('hidden'); }
})();
