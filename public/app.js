'use strict';
// Giao diện v5: chat để bàn, Tasks để theo dõi. Mọi dữ liệu từ server được gán bằng textContent (không innerHTML).
const $ = (s, el = document) => el.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
};
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
let S = null;
let replyTo = null;
let tab = 'tasks';

// v5.1: mọi lệnh ghi mang Idempotency-Key. Một hành động logic (cùng phương thức, URL, nội dung) giữ CÙNG khoá cho tới
// khi server trả lời: bấm đúp hay gửi lại sau lỗi mạng không tạo việc thứ hai. Có câu trả lời thì bỏ khoá; lần bấm sau
// (hành động mới) lấy khoá mới.
const pendingKeys = new Map();
const NO_KEY = new Set(['/api/login', '/api/logout']);
async function api(method, url, body) {
  const headers = { 'Content-Type': 'application/json' };
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const action = `${method} ${url} ${payload || ''}`;
  const write = method !== 'GET' && !NO_KEY.has(url);
  if (write) {
    if (!pendingKeys.has(action)) pendingKeys.set(action, newKey());
    headers['Idempotency-Key'] = pendingKeys.get(action);
  }
  let res;
  try { res = await fetch(url, { method, headers, body: payload, credentials: 'same-origin' }); } catch (err) { throw new Error(`Mất kết nối, bấm lại sẽ dùng cùng khoá: ${err.message}`); }
  if (write) pendingKeys.delete(action);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== '/api/login') { showLogin(); throw new Error('Chưa đăng nhập'); }
  if (res.status === 503 && data.code === 'recovery_required') { document.body.textContent = `OpenDuet đang ở chế độ phục hồi: trạng thái "${data.recovery.store}" hỏng. ${data.recovery.next}`; throw new Error('recovery'); }
  if (!res.ok) throw Object.assign(new Error(data.error || `Lỗi ${res.status}`), { data, status: res.status });
  return data;
}
const fail = (err) => alert(err.message);

function showLogin() { $('#pin').value = ''; $('#login').hidden = false; $('#app').hidden = true; }
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { await api('POST', '/api/login', { pin: $('#pin').value }); $('#pin').value = ''; start(); } catch (err) { $('#login-err').textContent = err.message; }
});

// ---------- Chat ----------
function renderChat() {
  const box = $('#chat');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.replaceChildren(...S.chat.map((m) => {
    const task = m.taskId && S.tasks.find((t) => t.id === m.taskId);
    return el('div', { class: `msg ${m.role}` }, m.text, task ? el('div', {}, el('a', { onclick: () => focusTask(task.id) }, `↳ ${task.title}`)) : null);
  }));
  if (atBottom) box.scrollTop = box.scrollHeight;
}
function setReply(task) {
  replyTo = task ? task.id : null;
  $('#reply-to').hidden = !task;
  if (task) { $('#reply-to span').textContent = `Tiếp nối: ${task.title}`; $('#chat-input').focus(); }
}
$('#reply-cancel').addEventListener('click', () => setReply(null));
$('#chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) return;
  try { await api('POST', '/api/chat', { text: replyTo ? `#${replyTo} ${text}` : text }); input.value = ''; setReply(null); } catch (err) { fail(err); }
});
$('#chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#chat-form').requestSubmit(); } });

// ---------- Tasks ----------
const GROUPS = [['needs_you', 'Cần bạn'], ['working', 'Đang làm'], ['queued', 'Chờ việc khác'], ['proposed', 'Gợi ý'], ['stopped', 'Đã dừng'], ['done', 'Xong']];
const STATE_LABEL = Object.fromEntries(GROUPS);
const repoName = (id) => S.repos.find((r) => r.id === id)?.name || '?';

function taskCard(t) {
  const node = $('#tpl-task').content.firstElementChild.cloneNode(true);
  node.id = `t-${t.id}`;
  node.classList.add(t.state);
  $('.state', node).textContent = STATE_LABEL[t.state];
  $('.title', node).textContent = t.title;
  $('.meta', node).textContent = `${repoName(t.repoId)} · ${t.kind}${t.origin !== 'user' ? ` · ${t.origin === 'schedule' ? 'theo lịch' : 'check-in'}` : ''}`;
  if (t.question) {
    const q = $('.question', node);
    q.hidden = false;
    $('.q-text', q).textContent = t.question.text;
    const rec = t.question.options.find((o) => o.id === t.question.recommend);
    $('.q-why', q).textContent = rec ? `Đề xuất: ${rec.label}. ${t.question.why}` : t.question.why;
    for (const o of t.question.options) {
      $('.q-opts', q).append(el('button', { class: o.id === t.question.recommend ? 'rec' : '', title: o.detail, onclick: () => answer(t, o.id, $('.q-note', q).value) }, o.label));
    }
  }
  if (t.blocked) { $('.blocked', node).hidden = false; $('.blocked', node).textContent = t.blocked.reason; }
  $('.steps', node).append(...t.steps.filter((s) => s.role !== 'backup').map((s, i) => el('li', { class: s.status }, el('a', { onclick: () => showLog(t, i) }, s.title))));
  $('.result', node).textContent = t.answer || t.result || '';
  const acts = $('.actions', node);
  if (t.state === 'proposed') {
    acts.append(el('button', { class: 'rec', onclick: () => act(t, 'accept') }, 'Nhận'), el('button', { onclick: () => act(t, 'dismiss') }, 'Bỏ'));
  }
  if (t.state === 'working') acts.append(el('button', { onclick: () => act(t, 'stop') }, 'Dừng'));
  if (t.state === 'stopped') acts.append(el('button', { onclick: () => act(t, 'resume') }, 'Chạy tiếp'));
  if (t.hasDiff) acts.append(el('button', { onclick: () => showDiff(t) }, `Diff ${t.diffStat ? `(${t.diffStat.split('\n').pop().trim()})` : ''}`));
  if (t.state !== 'proposed') acts.append(el('button', { onclick: () => setReply(t) }, 'Nhắn thêm'));
  if (t.state === 'done') acts.append(el('button', { title: 'Ghi thành giả thuyết, bạn xác nhận ở Bộ nhớ', onclick: () => feedback(t, 'up') }, '👍'), el('button', { onclick: () => feedback(t, 'down') }, '👎'));
  if (t.updates.length) acts.append(el('span', { class: 'muted' }, t.updates[t.updates.length - 1].text));
  return node;
}
// B23: show only a historical, operator-pinned reference; do not promote
// an ordinary task or imply the current AIOS provider has been contacted.
function aiosReferenceCard(ref) {
  if (!ref) return null;
  const rows = [el('p', {}, 'Trạng thái AIOS hiện tại: CHƯA XÁC MINH. Không có quyền điều khiển hay liên kết Task.')];
  if (!ref.capturedAt) rows.push(el('p', {}, 'Snapshot không có hoặc không hợp lệ.'));
  else {
    rows.push(el('p', {}, 'Mốc snapshot lịch sử: ', ref.capturedAt));
    if (ref.status) {
      const x = ref.status;
      rows.push(el('p', {}, 'AIOS tại mốc snapshot: ', x.state, x.result ? ' · ' + x.result : '',
        ' · thu hồi: ', x.revocation, ' · dừng: ', x.cancellation),
        el('p', {}, 'Mission: ', x.mission), el('p', {}, 'Operation: ', x.operation || '—'),
        el('p', {}, 'Receipt: ', x.receipt || '—'), el('p', {}, 'Decision: ', x.decision || '—'));
    }
    if (ref.history) {
      const h = ref.history;
      rows.push(el('p', {}, 'Orchestra lịch sử: ', h.result, ' · ', h.cases, ' ca · production HOLD'),
        el('p', {}, 'Mission: ', h.mission), el('p', {}, 'Operation: ', h.operation),
        el('p', {}, 'Candidate: ', h.candidate), el('p', {}, 'Receipt: ', h.receipt),
        el('p', {}, 'Proof: ', h.proof), el('p', {}, 'Evidence: ', h.evidenceId, ' · ', h.decision));
    }
  }
  return el('section', { class: 'group', id: 'aios-reference' }, el('h3', {}, 'AIOS · Bằng chứng tham chiếu chỉ đọc'), ...rows);
}
// OD-ICM/1 (staging): shared ICM context. Read-only view; the only writes are explicit owner buttons. Agent
// claims are shown as UNVERIFIED; nothing here starts a task, grants an edit or calls a model.
function icmCard(x) {
  if (!x) return null;
  const post = (url, body) => api('POST', url, body).then(load).catch(fail);
  const rows = [el('p', {}, 'Authority: NONE · production HOLD · agent thật: CHƯA KẾT NỐI'),
    el('p', {}, 'Snapshot: ', x.snapshot.commit, ' · tree ', x.snapshot.tree),
    el('p', {}, x.imported ? `Thế hệ ${x.generation} · governance ${x.governance}${x.governanceReason ? ` (${x.governanceReason})` : ''} · ${x.counts.approved} mục đã duyệt, ${x.counts.proposed} đề xuất chưa duyệt, ${x.counts.handoffs} handoff, ${x.counts.rejected} bị từ chối` : `Chưa nhập${x.error ? ` · HOLD: ${x.error}` : ''}`),
    el('div', { class: 'row' }, el('button', { onclick: () => post('/api/icm/import', {}) }, 'Nhập snapshot đã ghim'),
      x.imported ? el('button', { onclick: () => api('POST', '/api/icm/roundtable', {}).then((r) => modal('Roundtable (khuyến nghị, không phải quyết định)', JSON.stringify(r, null, 2))).catch(fail) }, 'Roundtable') : null,
      x.imported ? el('button', { onclick: () => api('POST', '/api/icm/export', {}).then((r) => modal('Bundle Git cục bộ (không push)', JSON.stringify(r, null, 2))).catch(fail) }, 'Xuất bundle') : null)];
  for (const t of x.tasks || []) {
    const steps = (t.chain || []).map((h) => el('p', { class: 'muted' }, `${h.step} · ${h.producer}/${h.role} · claim ${h.claim} (chưa xác minh) · ${h.digest.slice(0, 12)}`));
    const held = (t.held || []).map((h) => el('p', { class: 'muted' }, `HOLD ${h.hold}: ${h.step} · ${h.producer} · ${h.digest.slice(0, 12)}`));
    // PIN session alone files an UNSIGNED request; a portable owner decision needs the owner's offline Ed25519
    // signature over GET /api/icm/tasks/:task/decision-body (pasted here). Nothing here starts or grants anything.
    const decide = (decision) => { const sig = (window.prompt(`Chữ ký Ed25519 (base64) của owner cho "${decision}". Để trống = chỉ ghi yêu cầu chưa ký.`) || '').trim(); return post(`/api/icm/tasks/${t.task}/decision`, { handoff: t.decision, decision, expectSeq: t.seq, ...(sig ? { ownerSig: sig } : {}) }); };
    const act = ['DECISION_PROPOSED', 'OWNER_SIGNATURE_REQUIRED'].includes(t.state) ? el('div', { class: 'row' },
      el('button', { onclick: () => decide('accept') }, 'Owner chấp nhận'), el('button', { onclick: () => decide('reject') }, 'Từ chối')) : null;
    rows.push(el('div', { class: 'task' }, el('p', {}, `${t.task} · ${t.state}${t.hold ? ` (${t.hold})` : ''}`, t.title ? ` · ${t.title}` : ''), ...steps, ...held,
      t.ownerRecord ? el('p', { class: 'muted' }, `Bản ghi owner #${t.ownerRecord.seq}: ${t.ownerRecord.decision}${t.ownerRecord.signed ? ' (đã ký)' : ' (chưa ký)'}${t.ownerRecord.stale ? ' (cho đề xuất/bối cảnh cũ)' : ''}`) : null, act));
  }
  const proposals = (x.entries || []).filter((e) => e.status === 'proposed' && e.kind !== 'readme');
  if (proposals.length) rows.push(el('p', { class: 'muted' }, `Đề xuất chưa duyệt (không vào bối cảnh agent): ${proposals.map((e) => `${e.kind} ${e.id}`).join(', ')}`));
  return el('section', { class: 'group', id: 'icm' }, el('h3', {}, 'ICM · Bối cảnh dùng chung (staging)'), ...rows);
}
function renderTasks() {
  const box = $('#tab-tasks');
  const sorted = [...S.tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  box.replaceChildren(...GROUPS.map(([st, label]) => {
    const list = sorted.filter((t) => t.state === st);
    if (!list.length) return null;
    return el('div', { class: 'group' }, el('h3', {}, `${label} (${list.length})`), ...list.slice(0, st === 'done' ? 30 : undefined).map(taskCard));
  }).filter(Boolean));
  const reference = aiosReferenceCard(S.aiosReference);
  if (reference) box.prepend(reference);
  const icmBox = icmCard(S.icm);
  if (icmBox) box.prepend(icmBox);
  if (!S.tasks.length) box.append(el('p', { class: 'muted' }, S.repos.length ? 'Chưa có việc. Giao việc ở khung chat.' : 'Thêm repo ở Cài đặt rồi giao việc ở khung chat.'));
}
function focusTask(id) { switchTab('tasks'); $(`#t-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }

async function answer(t, choice, note) {
  try { await api('POST', `/api/tasks/${t.id}/answer`, { questionId: t.question.id, choice, note }); } catch (err) {
    if (err.data?.code === 'stale_question' || err.data?.code === 'stale_target') alert(`${err.message} Câu hỏi đã được cập nhật.`); else fail(err);
    load();
  }
}
const act = (t, op) => api('POST', `/api/tasks/${t.id}/${op}`, {}).catch(fail);
async function feedback(t, value) {
  const note = prompt(value === 'up' ? 'Điều gì làm tốt? (tuỳ chọn)' : 'Lần sau nên làm khác thế nào? (tuỳ chọn)') ?? null;
  if (note === null) return;
  try { await api('POST', `/api/tasks/${t.id}/feedback`, { value, note }); } catch (err) { fail(err); }
}
function modal(title, text) {
  const w = window.open('', '_blank', 'noopener');
  if (!w) return alert(text.slice(0, 4000));
  w.document.title = title;
  w.document.body.append(Object.assign(w.document.createElement('pre'), { textContent: text }));
}
async function showDiff(t) { try { const d = await api('GET', `/api/tasks/${t.id}/diff`); modal(`Diff ${t.title}`, `${d.stat}\n\n${d.diff}`); } catch (err) { fail(err); } }
async function showLog(t, i) { try { const d = await api('GET', `/api/tasks/${t.id}/log?step=${i}`); modal(d.title, d.output || '(trống)'); } catch (err) { fail(err); } }

// ---------- Bộ nhớ ----------
function renderMemory() {
  const m = S.memory;
  const box = $('#tab-memory');
  const del = (kind, id) => api('DELETE', `/api/memory/${kind}/${id}`).catch(fail);
  const goalIn = el('input', { placeholder: 'Mục tiêu của bạn' });
  const factIn = el('input', { placeholder: 'Điều agent nên biết' });
  const ruleText = el('input', { placeholder: 'Ghi chú cho luật (tuỳ chọn)' });
  const cls = el('select', {}, ...['local', 'shared', 'outbound', 'destructive'].map((c) => el('option', { value: c }, { local: 'local: code trong nhánh cô lập', shared: 'shared: merge, sửa thẳng thư mục', outbound: 'outbound: push, PR', destructive: 'destructive: huỷ nhánh' }[c])));
  const mode = el('select', {}, el('option', { value: 'ask' }, 'Hỏi trước'), el('option', { value: 'allow' }, 'Cho phép'), el('option', { value: 'block' }, 'Chặn'));
  const repo = el('select', {}, el('option', { value: '' }, 'Mọi repo'), ...S.repos.map((r) => el('option', { value: r.id }, r.name)));
  box.replaceChildren(
    el('h3', {}, 'Mục tiêu (chỉ từ lời bạn)'),
    ...m.goals.map((g) => el('div', { class: 'row' }, el('span', {}, g.text), el('button', { onclick: () => del('goals', g.id) }, 'Xoá'))),
    el('div', { class: 'row' }, goalIn, el('button', { onclick: () => api('POST', '/api/memory/goals', { text: goalIn.value }).catch(fail) }, 'Thêm')),
    el('h3', {}, 'Luật (ngoài model; Chặn > Hỏi > Cho phép; push/PR không bao giờ tự làm)'),
    ...m.rules.map((r) => el('div', { class: 'row' }, el('span', {}, `${r.class} → ${r.mode}${r.repoId ? ` (${repoName(r.repoId)})` : ''}${r.text ? `: ${r.text}` : ''}`), el('button', { onclick: () => del('rules', r.id) }, 'Xoá'))),
    el('div', { class: 'row' }, cls, mode, repo, ruleText, el('button', { onclick: () => api('POST', '/api/memory/rules', { class: cls.value, mode: mode.value, repoId: repo.value || null, text: ruleText.value }).catch(fail) }, 'Thêm')),
    el('h3', {}, 'Ghi chú'),
    ...m.facts.map((f) => el('div', { class: 'row' }, el('span', {}, `${f.status === 'proposed' ? '(giả thuyết) ' : ''}${f.text}`, f.evidence ? el('span', { class: 'muted' }, ` · ${f.evidence}`) : null),
      f.status === 'proposed' ? el('button', { onclick: () => api('POST', `/api/memory/facts/${f.id}/confirm`).catch(fail) }, 'Đúng') : null,
      el('button', { onclick: () => del('facts', f.id) }, 'Xoá'))),
    el('div', { class: 'row' }, factIn, el('button', { onclick: () => api('POST', '/api/memory/facts', { text: factIn.value }).catch(fail) }, 'Thêm')),
    el('p', { class: 'muted' }, 'Giả thuyết (từ 👍/👎) không vào brief của agent và không đổi luật cho tới khi bạn bấm Đúng.'),
  );
}

// ---------- Nhật ký ----------
let journalEvents = [];
async function loadJournal() { const j = await api('GET', '/api/journal'); journalEvents = j.events; if (tab === 'journal') renderJournal(); }
function renderJournal() {
  const fields = ['type', 'taskId', 'action', 'class', 'from', 'state', 'by', 'decision', 'code', 'count', 'origin'];
  $('#tab-journal').replaceChildren(el('p', { class: 'muted' }, 'Chỉ ghi sự kiện, không ghi nội dung (prompt, output, tin nhắn).'),
    el('table', {}, ...journalEvents.slice(-300).reverse().map((e) => el('tr', {}, el('td', {}, e.seq), el('td', {}, e.at.slice(5, 19).replace('T', ' ')), el('td', {}, fields.filter((f) => e[f] !== undefined).map((f) => `${f}=${e[f]}`).join(' '))))));
}

// ---------- Cài đặt ----------
function renderSettings() {
  const box = $('#tab-settings');
  const s = S.settings;
  const repoForm = (r = {}) => {
    const f = { name: el('input', { placeholder: 'tên', value: r.name || '' }), cwd: el('input', { placeholder: '/đường/dẫn/repo', value: r.cwd || '' }), testCmd: el('input', { placeholder: 'lệnh test (vd npm test)', value: r.testCmd || '' }),
      agent: el('select', {}, el('option', { value: 'auto' }, 'agent: tự chọn'), ...S.agents.filter((a) => a.installed).map((a) => el('option', { value: a.id, selected: r.defaultAgent === a.id }, a.label))),
      gh: el('input', { type: 'checkbox', checked: (r.connectors || []).includes('github') }),
      trust: el('select', {}, el('option', { value: '' }, 'tin cậy?'), el('option', { value: 'trusted', selected: r.trust === 'trusted' }, 'tin cậy'), el('option', { value: 'untrusted', selected: r.trust === 'untrusted' }, 'không tin cậy (cần sandbox)')),
      // v5.4: backend thật cho từng vai (agent CLI đã cài, agent API đã kết nối, hoặc mô phỏng khi chọn rõ). Không tự chuyển.
      ciAutofix: el('input', { type: 'checkbox', checked: r.ciAutofix === true }),
      maxTurns: el('input', { type: 'number', min: 1, placeholder: 'lượt API tối đa/bước', value: r.apiMaxTurns || '' }) };
    const backendOpts = (cur) => [el('option', { value: 'auto' }, 'tự chọn (agent CLI đã cài)'), ...S.agents.filter((a) => a.installed).map((a) => el('option', { value: a.id, selected: cur === a.id }, a.label)),
      ...(S.connections || []).map((c) => el('option', { value: `api:${c.id}`, selected: cur === `api:${c.id}` }, `API: ${c.name}`)), el('option', { value: 'mock', selected: cur === 'mock' }, 'mô phỏng (không phải bằng chứng)')];
    const roleSel = {}; const roleModel = {};
    for (const role of ['planner', 'coder', 'reviewer']) { roleSel[role] = el('select', { title: role }, ...backendOpts(r.roles?.[role] || 'auto')); roleModel[role] = el('input', { placeholder: `model ${role} (agent API)`, value: r.models?.[role] || '' }); }
    const save = () => {
      const roles = Object.fromEntries(Object.entries(roleSel).map(([k, v]) => [k, v.value]));
      const models = Object.fromEntries(Object.entries(roleModel).map(([k, v]) => [k, v.value.trim()]).filter(([, v]) => v));
      const body = { name: f.name.value, cwd: f.cwd.value, testCmd: f.testCmd.value, defaultAgent: f.agent.value, trust: f.trust.value || undefined, connectors: f.gh.checked ? ['git', 'github'] : ['git'], roles, models, ciAutofix: f.ciAutofix.checked, ...(f.maxTurns.value ? { apiMaxTurns: Number(f.maxTurns.value) } : {}) };
      (r.id ? api('PUT', `/api/repos/${r.id}`, body) : api('POST', '/api/repos', body)).catch(fail);
    };
    return el('div', {}, el('div', { class: 'row' }, f.name, f.cwd, f.testCmd, f.agent, f.trust, el('label', {}, f.gh, ' GitHub'), el('button', { onclick: save }, r.id ? 'Lưu' : 'Thêm'), r.id ? el('button', { onclick: () => api('DELETE', `/api/repos/${r.id}`).catch(fail) }, 'Xoá') : null),
      el('div', { class: 'row' }, ...['planner', 'coder', 'reviewer'].flatMap((role) => [el('span', { class: 'muted' }, role), roleSel[role], roleModel[role]]), f.maxTurns, el('label', { title: 'Tự sửa lỗi CI trong nhánh riêng và chạy test; merge/PR vẫn chờ bạn' }, f.ciAutofix, ' tự sửa CI')));
  };
  const checkins = el('input', { placeholder: 'vd 09:00, 15:00 (trống = tắt)', value: s.checkins.join(', ') });
  const briefAt = el('input', { placeholder: 'HH:MM (trống = tắt)', value: s.briefAt || '' });
  const defRepo = el('select', {}, el('option', { value: '' }, '(không)'), ...S.repos.map((r) => el('option', { value: r.id, selected: s.defaultRepo === r.id }, r.name)));
  const schedText = el('textarea', { rows: 3, placeholder: 'Mỗi dòng: HH:MM | repo | ask/work/fix/research | mục tiêu' });
  schedText.value = s.schedules.map((j) => `${j.at} | ${repoName(j.repoId)} | ${j.kind} | ${j.objective}`).join('\n');
  const saveSettings = () => {
    const schedules = schedText.value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [at, repo, kind, ...rest] = l.split('|').map((x) => x.trim());
      const old = s.schedules.find((j) => j.at === at && repoName(j.repoId) === repo && j.objective === rest.join('|'));
      return { id: old?.id, at, repoId: S.repos.find((r) => r.name === repo)?.id, kind, objective: rest.join('|') };
    });
    api('PUT', '/api/settings', { checkins: checkins.value.split(',').map((x) => x.trim()).filter(Boolean), briefAt: briefAt.value.trim() || null, defaultRepo: defRepo.value || null, schedules }).catch(fail);
  };
  box.replaceChildren(
    el('h3', {}, 'Repo'), ...S.repos.map(repoForm), repoForm(),
    el('h3', {}, 'Chủ động'),
    el('div', { class: 'row' }, el('span', {}, 'Giờ check-in (chỉ đọc, ra gợi ý)'), checkins),
    el('div', { class: 'row' }, el('span', {}, 'Giờ brief'), briefAt),
    el('div', { class: 'row' }, el('span', {}, 'Repo mặc định'), defRepo),
    el('div', {}, el('span', {}, 'Việc theo lịch (chạy khi bạn vắng: chỉ làm việc đảo ngược được, có hậu quả thì chờ bạn)'), schedText),
    el('div', { class: 'row' }, el('button', { onclick: saveSettings }, 'Lưu'), el('button', { onclick: () => api('POST', '/api/checkin').then((r) => alert(`Check-in xong: ${r.proposed ?? 0} gợi ý mới.`)).catch(fail) }, 'Check-in ngay'), el('button', { onclick: () => api('POST', '/api/brief').catch(fail) }, 'Brief ngay')),
    el('h3', {}, 'Agent'), el('p', { class: 'muted' }, S.agents.map((a) => `${a.installed ? '●' : '○'} ${a.label}`).join('  ·  ')),
    el('h3', {}, 'Bảo mật'),
    el('p', { class: S.security.sandbox.verified ? 'muted' : 'err' }, S.security.sandbox.verified
      ? `Sandbox: hồ sơ strict, cách ly ĐÃ KIỂM (mạng: ${S.security.sandbox.network}). Repo không tin cậy được chạy.`
      : `Sandbox: hồ sơ ${S.security.sandbox.profile}, cách ly CHƯA kiểm${S.security.sandbox.engineActive ? ' (bwrap chạy được nhưng chưa phải bằng chứng cách ly)' : ` (${S.security.sandbox.reason})`}. Repo không tin cậy bị từ chối.`),
    el('p', { class: S.security.loginLimit.on ? 'muted' : 'err' }, S.security.loginLimit.on ? `Chống dò PIN: bật (${S.security.loginLimit.maxFails} lần sai, khoá ${S.security.loginLimit.lockSec} giây)` : 'Chống dò PIN: tắt (đặt OPENDUET_LOGIN_MAX_FAILS và OPENDUET_LOGIN_LOCK_SEC)'),
    el('p', { class: 'muted' }, `Timeout gh khi check-in: ${S.security.connectorTimeoutSec ? `${S.security.connectorTimeoutSec} giây` : 'không đặt (huỷ ở mốc check-in kế tiếp hoặc Dừng tất cả)'}`),
    el('h3', {}, 'Phiên'), el('button', { onclick: () => api('POST', '/api/logout').then(showLogin) }, 'Đăng xuất'),
  );
}

// ---------- WR0 Workroom (lab, chỉ hiện khi server bật OPENDUET_WORKROOM=lab) ----------
// Timeline = sự kiện workflow có kiểu, đã commit (đọc từ luồng của phòng, phát lại theo Last-Event-ID). Ghi chú tạm
// (progress/chat) tách riêng, không bền, không phải quyền. WR1: owner gửi một yêu cầu mẫu offline đã được planner arm; không cấp quyền, không gọi model hay push.
const WRK = { evidence: null, evidenceGeneration: 0, evidenceLoading: false, roomsGeneration: 0, roomsAvailable: false, rooms: [], sel: null, events: [], notes: [], es: null, stopKey: null, connection: 'connecting', replayHead: 0, held: false, sampleBusy: new Set(), sampleAccepted: new Set(), sampleError: new Map(), noteDraft: new Map(), noteBusy: new Set(), noteError: new Map() };
async function refreshEvidence() {
  if (!S?.workroom) return;
  const gen=++WRK.evidenceGeneration;
  WRK.evidenceLoading=true;
  if(tab==='workroom')renderWorkroom();
  const result=await api('GET','/api/workroom/evidence').catch(()=>null);
  if(gen!==WRK.evidenceGeneration) return;
  WRK.evidence=result;
  WRK.evidenceLoading=false;
  if(tab==='workroom') renderWorkroom();
}
async function loadRooms() {
  if (!S?.workroom) return;
  const gen=++WRK.roomsGeneration;
  WRK.roomsAvailable=false;
  if(tab==='workroom') renderWorkroom();
  let result;
  try { void refreshEvidence().catch(()=>{}); result=await api('GET', '/api/workroom/rooms'); }
  catch(err) { if(gen===WRK.roomsGeneration&&tab==='workroom')renderWorkroom(); throw err; }
  if(gen!==WRK.roomsGeneration) return;
  if(!Array.isArray(result?.rooms))return;
  WRK.rooms=result.rooms; WRK.roomsAvailable=es?.readyState===EventSource.OPEN;
  if (!WRK.sel) {
    const initial=WRK.rooms.find(r=>r.pin&&Array.isArray(r.members));
    if(initial)return selectRoom(initial.room);
  }
  if (tab === 'workroom') renderWorkroom();
}
function selectRoom(id) {
  // Reselecting the active room must preserve live notes and its stream.
  if (WRK.sel === id && WRK.es && WRK.es.readyState !== EventSource.CLOSED) return;
  if (WRK.es) WRK.es.close();
  Object.assign(WRK, { sel: id, events: [], notes: [], connection: 'connecting', replayHead: 0, held: false });
  const stream = WRK.es = new EventSource(`/api/workroom/rooms/${encodeURIComponent(id)}/stream?after=0`);
  const renderRoom = () => { if (WRK.es === stream && tab === 'workroom') renderWorkroom(); };
  stream.addEventListener('hello', (e) => { if (WRK.es !== stream) return; WRK.connection = 'live'; WRK.replayHead = JSON.parse(e.data).head; renderRoom(); });
  stream.addEventListener('error', () => { if (WRK.es !== stream) return; WRK.connection = 'reconnecting'; renderRoom(); });
  stream.addEventListener('hold', () => { if (WRK.es !== stream) return; WRK.held = true; renderRoom(); });
  stream.addEventListener('wr', (e) => {
    const rec = JSON.parse(e.data);
    if (WRK.es !== stream || rec.room !== WRK.sel || WRK.events.some((x) => x.seq === rec.seq)) return;
    WRK.events.push(rec); WRK.events.sort((a, b) => a.seq - b.seq);
    if (tab === 'workroom') renderWorkroom();
  });
  stream.addEventListener('note', (e) => { const n = JSON.parse(e.data); if (WRK.es !== stream || n.room !== WRK.sel) return; WRK.notes.push(n); WRK.notes = WRK.notes.slice(-20); if (tab === 'workroom') renderWorkroom(); });
  if (tab === 'workroom') renderWorkroom();
}
const short = (x) => (x ? String(x).slice(0, 10) : '—');
function wrSummary(e) {
  const p = e.payload || {};
  if (e.type === 'room.created') return `${p.title} · ${(p.members || []).map((m) => `${m.principal}:${m.role}`).join(', ')}`;
  if (e.type === 'sample.ready') return 'Planner đã chuẩn bị mẫu WR1 offline theo pin';
  if (e.type === 'sample.requested') return 'Owner yêu cầu chạy mẫu (không cấp quyền)';
  if (e.type === 'public-plan.requested') return 'Owner yêu cầu dàn ý release-note công khai (không cấp quyền)';
  if (e.type === 'public-plan.proposed') return 'Planner: '+(Array.isArray(p.sections)?p.sections.join(' → '):'')+' · '+(p.style||'');
  if (e.type === 'public-draft.submitted') return 'Writer (bản nháp, chưa review): '+(p.text||'');
  if (e.type === 'public-draft.reviewed') return 'Reviewer ghi nhận '+(p.verdict||'')+' · hash '+short(p.sha256)+' · không phải xác minh model';
  if (e.type === 'public-draft.held') return 'Writer HOLD: '+(p.reason||'')+' · không tự thử lại ở đây';
  if (e.type === 'task.assigned') return `${p.contract?.title} → ${p.assignee}`;
  if (e.type === 'artifact.ready') return `${short(e.artifact?.digest)} · ${e.artifact?.length} B · candidate ${short(e.pin?.candidate)}`;
  if (e.type === 'review.dispatched') return `reviewer ${p.reviewer}`;
  if (e.type === 'review.verdict') return `${p.verdict} · ${(p.evidence?.checks || []).map((c) => `${c.name}:${c.ok ? 'ok' : 'FAIL'}`).join(' ')}`;
  if (e.type === 'task.outcome') return `${p.outcome}${p.reasons?.length ? ` (${p.reasons.join(', ')})` : ''}`;
  if (e.type === 'room.stopped') return `STOP · ${p.reason}`;
  return '';
}
// The cards are a projection of committed events only. A reported lane receipt is
// not a production grant, and a VERDICT is not the controller's final decision.
function wrSample(room) {
  const find = (type) => WRK.events.find(e => e.type === type);
  const ready = find('sample.ready'), asked = find('sample.requested'), task = find('task.assigned');
  const artifact = find('artifact.ready'), dispatch = find('review.dispatched'), verdict = find('review.verdict'), outcome = find('task.outcome');
  const stopped = room.stopped || Boolean(find('room.stopped'));
  if (!ready && !room.sample) return el('p', {class:'muted wr-sample-unavailable'}, 'Phòng thường · chưa có mẫu WR1 được chuẩn bị.');
  const caughtUp = WRK.events.length >= WRK.replayHead && WRK.events.every((e,i)=>e.seq===i+1);
  const live = WRK.connection === 'live' && caughtUp && !WRK.held && !room.hold && !room.latched && !(room.quarantined || []).length;
  const canStart = ready && !asked && !room.sample?.requestId && !stopped && !S.paused && live && !WRK.sampleBusy.has(room.room) && !WRK.sampleAccepted.has(room.room);
  const report = artifact?.payload?.sampleReport;
  const state = stopped ? 'STOPPED' : !live ? 'HOLD / đang nối lại' : outcome?.payload.outcome || (artifact ? 'Đang kiểm chứng' : task ? 'Đã giao việc' : asked ? 'Chờ planner' : 'Sẵn sàng');
  const card = (title, detail, isDone) => el('div',{class:`wr-stage${isDone?' done':''}`},el('b',{},title),el('span',{},detail));
  const rows = report ? el('section',{class:'wr-proof','data-wr-report':'true'}, el('h4',{},'Bằng chứng của fixture runner'),
    el('div',{class:'wr-metrics'},el('div',{},el('b',{},`${report.oracleBefore}/18 → ${report.oracleAfter}/18`),el('span',{},'Oracle thực thi độc lập')),el('div',{},el('b',{},`${report.fakeWire} / ${report.externalCalls}`),el('span',{},'Fake wire / model thật')),el('div',{},el('b',{},report.aios),el('span',{},'AIOS (receipt báo cáo)'))),
    el('dl',{},...['receipt','attestation','operation','session','candidate'].flatMap(k=>[el('dt',{},k),el('dd',{title:report[k]},report[k])])),
    el('p',{class:'muted'},'Observer độc lập · fixture operator cấp quyền đọc journal. Không phải kiểm chứng production.')) : null;
  const review = verdict ? el('section',{class:'wr-proof'}, el('h4',{},'Reviewer: '+verdict.payload.verdict),
    el('div',{class:'wr-checks'},...verdict.payload.evidence.checks.map(c=>el('span',{class:c.ok?'wr-check pass':'wr-check fail'},`${c.name}: ${c.ok?'PASS':'FAIL'}`))),
    outcome ? el('p',{'data-wr-outcome':outcome.payload.outcome},'Kết luận OpenDuet: ',el('b',{},outcome.payload.outcome),outcome.payload.reasons.length?' · '+outcome.payload.reasons.join(', '):'') : el('p',{class:'muted'},'Chờ xác minh độc lập của controller.')) : null;
  return el('section',{class:'wr-sample','data-state':state}, el('div',{class:'wr-sample-head'},el('div',{},el('span',{class:'wr-kicker'},'WR1 · NATIVE WORKROOM'),el('h3',{},'Chạy mẫu tích hợp AIOS'),el('p',{class:'muted'},'Một yêu cầu của owner → planner → Timon / AIOS → reviewer. Offline, model giả, 0 USD.')),el('span',{class:`wr-status${outcome?.payload.outcome==='VERIFIED'&&live&&!stopped?' pass':''}`},state)),
    el('div',{class:'wr-sample-actions'},el('button',{class:'wr-run','data-wr-sample':'start',disabled:!canStart,onclick:async()=>{
      if (!canStart || WRK.sampleBusy.has(room.room)) return;
      WRK.sampleBusy.add(room.room); WRK.sampleError.delete(room.room); renderWorkroom();
      try { await api('POST',`/api/workroom/rooms/${room.room}/sample`,{readyId:ready.eventId}); WRK.sampleAccepted.add(room.room); }
      catch(err) { WRK.sampleError.set(room.room,err.message); }
      finally { WRK.sampleBusy.delete(room.room); if(WRK.sel===room.room)renderWorkroom(); }
    }}, asked||room.sample?.requestId||WRK.sampleAccepted.has(room.room)?'Đã gửi yêu cầu':'Chạy mẫu WR1'),
      el('span',{class:'muted'},live?'Event stream đã kết nối':'Đang đồng bộ sự kiện · chưa nhận yêu cầu mới')),
    WRK.sampleError.has(room.room) ? el('p',{class:'err',role:'status'},WRK.sampleError.get(room.room), ' · Có thể kết nối lại để xem event đã commit.') : null,
    el('div',{class:'wr-stages'},card('01 · Planner',task?'Đã giao nhiệm vụ':asked?'Chờ planner nhận':'Chờ owner',!!task),
      card('02 · Timon + AIOS',report?'OBSERVED (fixture report)':task?'Đã giao writer, chờ artifact':'Chưa giao',!!report),
      card('03 · Orchestra',report?'Journal attestation (fixture report)':'Chờ journal',!!report),
      card('04 · Reviewer',outcome?outcome.payload.outcome:dispatch?'Đã dispatch kiểm chứng':'Chờ artifact',outcome?.payload.outcome==='VERIFIED')),
    rows, review, el('p',{class:'muted'},'Một mẫu mỗi phòng. STOP chặn giao việc hoặc công bố thêm; không khẳng định đã huỷ tác vụ ngoài đang chạy.'));
}
function wrEvidence() {
  const r = WRK.evidence, s=r?.snapshot;
  if (!s) return el('div',{class:'wr-head'},el('h3',{},'Bằng chứng công việc thật'),el('p',{class:'muted'},'Chưa có snapshot hợp lệ; không suy ra PASS.'));
  const a=s.handoff,c=s.ci;
  return el('div',{class:'wr-head','data-evidence':'available'},el('h3',{},'Bằng chứng công việc thật · chỉ đọc'),
    el('p',{class:'muted'},'Snapshot do người vận hành nhập; không phải quyền thực thi hay phê duyệt production.'),
    el('p',{},a.task+' · '+a.repo+' · candidate '+a.candidate+' · tree '+a.tree),
    el('p',{},'Bundle SHA-256 '+a.bundleSha256+' · '+a.bundleBytes+' bytes'),
    el('p',{}, s.schema==='workroom.evidence.v2' ?
      'Writer báo '+a.reportedPass+' PASS / '+a.reportedSkip+' skip; kiểm riêng '+a.checkedPass+' PASS / '+a.checkedSkip+' skip / '+a.checkedFail+' FAIL; phạm vi '+a.checkedScope+'.' :
      'Writer báo '+a.reportedPass+' PASS / '+a.reportedSkip+' skip; kiểm riêng '+a.checkedPass+' PASS / '+a.checkedSkip+' skip; FAIL và PHẠM VI UNKNOWN.'),
    el('p',{},'CI '+c.repo+' · '+c.sha+' · run '+c.run),
    el('ul',{},...c.jobs.map(j=>el('li',{},j.name+': '+j.outcome+' · log SHA-256 '+j.logSha256))),
    el('p',{class:'muted'},'Snapshot SHA-256 '+r.snapshotSha256+' · authority NONE'));
}
// Separate read-only proposal; a CI snapshot is not required.
function wrReviewedProposal(){
  const p=WRK.evidence?.reviewedProposal, heading=el('h3',{},'Tài liệu đã review · bản nháp chỉ đọc');
  const status=WRK.evidenceLoading||!WRK.evidence?'unknown':
    p?.status==='MISSING'?'missing':p?.status==='HOLD_INVALID'?'hold':
    p?.status==='REVIEWED_PROPOSAL'&&p.schema==='workroom.reviewed-public-pair.v1'&&p.authority==='NONE'&&p.review?.authentication==='CALLER_ASSERTION_ONLY'&&typeof p.artifact?.text==='string'&&typeof p.artifact.sha256==='string'&&/^[a-f0-9]{64}$/.test(p.artifact.sha256)?'available':'unknown';
  if(status!=='available')return el('section',{class:'wr-head','data-wr-reviewed-doc':status},heading,
    el('p',{class:'muted'},status==='missing'?'Chưa có đủ file do người vận hành nhập. Tải lại để đọc.':status==='hold'?'HOLD · Dữ liệu tài liệu chưa hợp lệ.':'UNKNOWN · Chưa đọc được dữ liệu tài liệu mới.'));
  const d=p.authoredDraft;
  const authored=d?.format==='text/plain'&&d.authentication==='CALLER_ASSERTION_ONLY'&&typeof d.text==='string'&&d.text.length>0&&d.text.length<=280&&typeof d.sha256==='string'&&/^[a-f0-9]{64}$/.test(d.sha256)&&d.sha256===p.source?.noteSha256
    ? el('section',{'data-wr-authored-draft':'available'},el('h4',{},'Nguyên văn writer · bản nháp'),
        el('p',{class:'muted'},'Caller-asserted review; nội dung chưa được xác thực độc lập. Không phải task hoàn thành hay quyền thực thi.'),
        el('pre',{style:'white-space:pre-wrap;overflow-wrap:anywhere'},d.text),
        el('p',{class:'muted'},'Body SHA-256 '+d.sha256)) : null;
  return el('section',{class:'wr-head','data-wr-reviewed-doc':'available'},heading,
    el('p',{class:'muted'},'REVIEWED_PROPOSAL · authority NONE · không phải task hoàn thành hay phê duyệt production.'),
    el('pre',{style:'white-space:pre-wrap;overflow-wrap:anywhere'},p.artifact.text),
    el('p',{class:'muted'},'Artifact SHA-256 '+p.artifact.sha256+' · '+p.review.authentication),
    el('p',{class:'muted'},'Nguồn do người vận hành nhập, chưa xác thực danh tính reviewer. Tải lại để đọc file mới.'),authored);
}
// Owner-only advisory projection of committed plans; no lock, dispatch or execution.
function wrOwnershipPanel(){
  const heading=el('h3',{},'Phân công và file dự kiến');
  const unavailable=()=>el('section',{class:'wr-head','data-wr-ownership':'unknown'},heading,el('p',{class:'muted'},'UNKNOWN · Chưa có danh sách phòng mới.'));
  if(!WRK.roomsAvailable||WRK.held||es?.readyState!==EventSource.OPEN)return unavailable();
  const bad=[], rows=[], groups=new Map();
  const sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/.test(x);
  const fileKey=x=>typeof x==='string'&&/^(?!.*\.\.)(?!\/)[A-Za-z0-9_][A-Za-z0-9_./-]{0,159}$/.test(x)?x.split('/').filter(p=>p&&p!=='.').join('/'):null;
  const pending=['assigned','artifact_ready','review_dispatched','reviewed'];
  const outcomes=['VERIFIED','FIX_REQUIRED','HOLD'];
  for(const r of WRK.rooms){
    const planners=Array.isArray(r?.members)?r.members.filter(m=>m.role==='planner'):[];
    const validTask=t=>t&&typeof t.taskId==='string'&&typeof t.writer==='string'&&Number.isSafeInteger(t.generation)&&t.generation>0&&fileKey(t.plannedFile)&&((t.outcome===null&&pending.includes(t.status))||(t.outcome&&outcomes.includes(t.status)&&t.outcome.outcome===t.status));
    if(!r||r.hold||r.latched||(r.quarantined||[]).length||typeof r.stopped!=='boolean'||!/^repo_[A-Za-z0-9]{1,64}$/.test(r.pin?.repo||'')||!sha(r.pin?.base)||!sha(r.pin?.tree)||!Number.isSafeInteger(r.head?.seq)||r.head.seq<1||planners.length!==1||!Array.isArray(r.tasks)||!r.tasks.every(validTask)){bad.push(r?.room||'?');continue;}
    if(r.stopped)continue;
    for(const t of r.tasks){if(t.outcome!==null)continue;
      const x={room:r.room,goal:r.title,repo:r.pin.repo,base:r.pin.base,tree:r.pin.tree,file:fileKey(t.plannedFile),planner:planners[0].principal,task:t.taskId,generation:t.generation,writer:t.writer,reviewer:t.reviewer,state:t.status};
      rows.push(x);const k=JSON.stringify([x.repo,x.file]);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(x);
    }
  }
  const overlaps=[...groups.values()].filter(a=>a.length>1);
  const item=x=>el('li',{'data-wr-owned-task':x.task},x.goal+' · '+x.room+' · '+x.task+'#'+x.generation+' · điều phối '+x.planner+' · writer '+x.writer+(x.reviewer?' · reviewer '+x.reviewer:'')+' · '+x.state+' · '+x.repo+' / '+x.file+' · base '+short(x.base)+' tree '+short(x.tree));
  return el('section',{class:'wr-head','data-wr-ownership':bad.length?'unknown':'ready'},heading,
    el('p',{class:'muted'},'Việc đã giao nhưng chưa kết luận trong phòng mở. So sánh repo ID và đường dẫn lexical, kể cả khác base; chỉ là cảnh báo, không khóa file hay xác nhận agent đang chạy.'),
    bad.length?el('p',{},'UNKNOWN · Có phòng chưa đọc được: '+bad.join(', ')):null,
    el('ul',{},...rows.map(item)),
    ...overlaps.map(a=>el('p',{'data-wr-overlap':a[0].file},'Trùng file dự kiến: '+a[0].repo+' / '+a[0].file+' · '+a.map(x=>x.room+'/'+x.task+'#'+x.generation).join(', '))),
    !bad.length&&!overlaps.length?el('p',{class:'muted'},'Chưa thấy file giao trùng trong các việc chưa kết luận.'):null);
}
// A role board is only a projection of the current room snapshot. No heartbeat,
// provider receipt, process state or authorization follows from a task state.
function wrPublicRoleBoard(room, available) {
  const roles=['planner','writer','reviewer'], labels=['Planner','Writer','Reviewer'];
  const members=roles.map(role=>room.members.filter(m=>m.role===role));
  const fresh=available&&WRK.connection==='live'&&!WRK.held&&!room.hold&&!room.latched&&!(room.quarantined||[]).length&&
    Number.isSafeInteger(room.head?.seq)&&room.head.seq===WRK.events.at(-1)?.seq&&room.head.seq>=WRK.replayHead&&
    members.every(m=>m.length===1)&&new Set(members.map(m=>m[0]?.principal)).size===3;
  let states=['UNKNOWN','UNKNOWN','UNKNOWN'];
  const p=room.publicPlan, reservation=room.publicReservation;
  const statesByPhase={
    REQUESTED:['CHỜ LƯỢT','CHƯA ĐẾN LƯỢT','CHƯA ĐẾN LƯỢT'],
    PROPOSED:['ĐÃ GHI DÀN Ý','CHỜ LƯỢT','CHƯA ĐẾN LƯỢT'],
    DRAFTED:['ĐÃ GHI DÀN Ý','ĐÃ GHI BẢN NHÁP','CHỜ LƯỢT'],
    REVIEW_CLAIMED:['ĐÃ GHI DÀN Ý','ĐÃ GHI BẢN NHÁP','ĐÃ GHI ACCEPT'],
    REJECTED:['ĐÃ GHI DÀN Ý','ĐÃ GHI BẢN NHÁP','ĐÃ GHI REJECT'],
    HOLD_REVIEW:['ĐÃ GHI DÀN Ý','ĐÃ GHI BẢN NHÁP','HOLD'],
    HOLD_UNKNOWN:['ĐÃ GHI DÀN Ý','HOLD UNKNOWN','CHƯA ĐẾN LƯỢT'],
    HOLD_RATE_LIMITED:['ĐÃ GHI DÀN Ý','HOLD RATE LIMITED','CHƯA ĐẾN LƯỢT'],
    HOLD_REFUSED:['ĐÃ GHI DÀN Ý','HOLD REFUSED','CHƯA ĐẾN LƯỢT']
  };
  if(fresh) {
    if(room.stopped||S.paused)states=['STOP','STOP','STOP'];
    else if(!p)states=['CHƯA YÊU CẦU','CHƯA YÊU CẦU','CHƯA YÊU CẦU'];
    else if(p.authority==='NONE'&&Object.hasOwn(statesByPhase,p.status)&&Object.hasOwn(room,'publicReservation')) {
      states=[...statesByPhase[p.status]];
      if(reservation!==null) {
        const expected={REQUESTED:[0,'public-plan','requestId'],PROPOSED:[1,'public-draft','proposalId'],DRAFTED:[2,'public-review','draftId']}[p.status];
        if(expected&&reservation?.authority==='NONE'&&reservation.status==='RESERVED_OUTCOME_UNKNOWN'&&reservation.kind===expected[1]&&reservation.cause===p[expected[2]])states[expected[0]]='RESERVED · OUTCOME UNKNOWN';
        else states=['UNKNOWN','UNKNOWN','UNKNOWN'];
      }
    }
  }
  return el('section',{class:'wr-role-board','data-wr-role-board':fresh&&!states.includes('UNKNOWN')?'ready':'unknown'},
    el('h3',{},'Ba vai · tài liệu công khai'),
    el('p',{class:'muted'},'Trạng thái từ dữ liệu phòng, không phải trạng thái tiến trình hay bằng chứng model đã chạy. Authority NONE.'),
    el('div',{class:'wr-role-grid'},...roles.map((role,i)=>el('article',{class:'wr-role-card','data-wr-role':role,'data-state':states[i]},el('strong',{},labels[i]),el('small',{class:'muted'},members[i].length===1?members[i][0].principal:'UNKNOWN'),el('span',{class:'wr-role-state'},states[i]),el('small',{class:'muted'},'Model: chưa xác minh')))));
}
function renderWorkroom() {
  const box = $('#tab-workroom');
  if (!S?.workroom) { box.replaceChildren(); return; }
  const activeRoomCard=document.activeElement?.closest('.wr-room');
  const focusedRoom=activeRoomCard&&box.contains(activeRoomCard)?activeRoomCard.dataset.room:null;
  const readable=r=>!!r.pin&&Array.isArray(r.members);
  const room = WRK.rooms.find((r) => r.room === WRK.sel && readable(r));
  // Owner-only room cards project committed summaries, not the raw note text
  // or an estimate of agents actually running. Unresolved does not mean active.
  const available=WRK.roomsAvailable&&es?.readyState===EventSource.OPEN;
  const card = (r) => {
    const held=Boolean(r.hold||r.latched||(r.quarantined||[]).length||!readable(r));
    const valid=available&&!held&&Number.isSafeInteger(r.head?.seq)&&r.head.seq>=0&&Array.isArray(r.tasks);
    const state=!available?'UNKNOWN':held?'HOLD':r.stopped?'STOP':'MỞ';
    const count=valid?`${r.head.seq} sự kiện · ${r.tasks.filter(t=>!t.outcome).length}/${r.tasks.length} việc chưa kết luận`:'Số liệu UNKNOWN';
    return el('button',{class:`wr-room${r.room===WRK.sel?' on':''}`,'data-room':r.room,'aria-pressed':String(r.room===WRK.sel),disabled:!readable(r),onclick:()=>selectRoom(r.room)},
      el('strong',{class:'wr-room-title'},r.title||r.room),
      el('span',{class:'wr-room-state','data-state':state},state),
      el('span',{class:'wr-room-meta'},el('span',{},count)));
  };
  const list = el('div', { class: 'wr-rooms' }, ...WRK.rooms.map(card));
  const head = room ? el('div', { class: 'wr-head' },
    el('h3', {}, room.title), el('p', { class: 'muted' }, `Lab/offline · production HOLD · authority NONE · repo ${room.pin.repo} base ${short(room.pin.base)} tree ${short(room.pin.tree)}`),
    el('p', { class: 'wr-members' }, 'Thành viên: ', room.members.map((m) => `${m.principal} (${m.role})`).join(', ')),
    room.hold ? el('p', { class: 'wr-hold danger' }, `HOLD phòng: seq #${room.hold.seq} có quyết định commit chưa chứng minh được độ bền trong lần boot này; không phát, không ghi tiếp.`) : null,
    (room.quarantined || []).length ? el('p', { class: 'wr-quarantine danger' }, `HOLD: ${room.quarantined.length} sự kiện không chắc đã giữ lại (không phát, không xử lý lại): `, room.quarantined.map((q) => `#${q.seq} ${q.eventId}`).join(', ')) : null,
    room.odTask ? el('p', { class: 'wr-link' }, 'Việc liên kết: ', el('a', { href: '#', onclick: (ev) => { ev.preventDefault(); focusTask(room.odTask.id); } }, room.odTask.title || room.odTask.id), ` · ${room.odTask.state || ''}`) : null,
    room.stopped ? el('p', { class: 'muted' }, 'Phòng đã STOP: không nhận sự kiện mới.') : el('button', { class: 'danger wr-stop', onclick: async () => {
      if (!confirm('STOP phòng này? Mọi sự kiện sau STOP bị từ chối.')) return;
      WRK.stopKey = WRK.stopKey || `stop-${newKey()}`;
      try { await api('POST', `/api/workroom/rooms/${room.room}/stop`, { eventId: WRK.stopKey, reason: 'owner STOP from room panel' }); WRK.stopKey = null; loadRooms(); } catch (err) { fail(err); }
    } }, 'STOP phòng')) : el('p', { class: 'muted' }, 'Chưa có phòng.');
  // A chat-shaped projection of committed workflow facts and live notes.
  // Note text never becomes an instruction, an approval, or an execution result.
  const roles = new Map((room?.members || []).map(m=>[m.principal,m.role]));
  const badge = (principal, role) => el('div',{class:'wr-chat-sender'}, el('b',{},principal), el('span',{class:'wr-chat-role'},role||roles.get(principal)||(principal==='owner'?'owner':'system')));
  const timeline = el('ol', { class: 'wr-timeline wr-chat-list', 'data-room': WRK.sel || '' }, ...WRK.events.map((e) => el('li', {
    class: `wr-ev wr-${e.type.replace('.', '-')} wr-chat-bubble`, 'data-seq': e.seq },
    badge(e.producer,roles.get(e.producer)), el('div',{class:'wr-chat-meta'}, `#${e.seq} · ${e.type}${e.taskId?' · '+e.taskId:''}`),
    el('div', { class: 'wr-sum' }, wrSummary(e)),el('small',{class:'muted'},e.at))));
  const notes = el('div', { class: 'wr-notes wr-chat-notes' },
    el('h4', {}, 'Trao đổi trực tiếp · ghi chú tạm'),
    el('p',{class:'muted'},'Chỉ hiển thị lời trao đổi đang nhận được; không bền, không phải quyền và không tự giao việc.'),
    ...WRK.notes.map((n) => el('article', { class: 'wr-note wr-chat-bubble' },badge(n.from,n.role),el('p',{},n.text),el('small',{class:'muted'},n.at))));
  const current=room?.room;
  const focused=document.activeElement?.id==='wr-note-input'&&document.activeElement?.dataset.room===current;
  const positions=focused?[document.activeElement.selectionStart,document.activeElement.selectionEnd]:null;
  const composer=current&&!room.stopped?el('form',{class:'wr-note-form',onsubmit:async ev=>{
    ev.preventDefault();
    if(WRK.sel!==current||WRK.noteBusy.has(current)||room.stopped)return;
    const message=(WRK.noteDraft.get(current)||'').trim();
    if(!message)return;
    WRK.noteBusy.add(current);WRK.noteError.delete(current);renderWorkroom();
    try{
      await api('POST',`/api/workroom/rooms/${encodeURIComponent(current)}/notes`,{text:message});
      if(WRK.noteDraft.get(current)?.trim()===message) WRK.noteDraft.delete(current);
    }catch(e){WRK.noteError.set(current,'Chưa xác nhận ghi chú. Không tự gửi lại.');}
    finally{WRK.noteBusy.delete(current);if(tab==='workroom'&&WRK.sel===current)renderWorkroom();}
  }},
  el('label',{for:'wr-note-input'},'Ghi chú của mày'),
  el('textarea',{id:'wr-note-input','data-room':current,maxlength:500,rows:2,placeholder:'Trao đổi trong phòng, không phải lệnh thực thi',oninput:ev=>WRK.noteDraft.set(current,ev.target.value)},WRK.noteDraft.get(current)||''),
  el('button',{type:'submit',disabled:WRK.noteBusy.has(current)||WRK.connection!=='live'||WRK.held||S.paused},WRK.noteBusy.has(current)?'Đang gửi…':'Gửi ghi chú'),
  WRK.noteError.has(current)?el('p',{class:'err',role:'status'},WRK.noteError.get(current)):null):null;
  const chat=el('section',{class:'wr-chat-panel'},el('div',{class:'wr-timeline-head'},el('h3',{},'Phòng chat công việc'),el('span',{class:'muted'},`${WRK.events.length} sự kiện · ${WRK.connection==='live'?'SSE đang kết nối':'đang nối lại'}`)),
    el('p',{class:'muted'},'Các mốc có số thứ tự là sự kiện đã commit. Chỉ chúng phản ánh trạng thái công việc.'),
    timeline,notes,composer);
  box.replaceChildren(list, wrOwnershipPanel(), head, room?wrPublicRoleBoard(room,available):null, chat, wrEvidence(), wrReviewedProposal(), room ? wrSample(room) : null);
  if(focused){const input=$('#wr-note-input');input?.focus();if(positions&&input)input.setSelectionRange(...positions);}
  else if(focusedRoom){const card=[...box.querySelectorAll('.wr-room')].find(b=>b.dataset.room===focusedRoom);if(card&&!card.disabled)card.focus({preventScroll:true});}
}

// ---------- Khung ----------
function switchTab(name) {
  tab = name;
  for (const b of document.querySelectorAll('header nav button')) b.classList.toggle('on', b.dataset.tab === name);
  for (const s of document.querySelectorAll('.tab')) s.hidden = s.id !== `tab-${name}`;
  render();
}
document.querySelectorAll('header nav button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('#stop-all').addEventListener('click', async () => {
  try {
    if (S.paused) await api('POST', '/api/resume_all'); else if (confirm('Dừng mọi việc đang chạy và tạm dừng check-in, brief, lịch?')) await api('POST', '/api/stop_all');
  } catch (err) { fail(err); }
});
function render() {
  if (!S) return;
  $('#paused-badge').hidden = !S.paused;
  $('#stop-all').textContent = S.paused ? 'Bật lại' : 'Dừng tất cả';
  renderChat();
  if (tab === 'tasks') renderTasks();
  if (tab === 'memory') renderMemory();
  if (tab === 'journal') loadJournal().catch(() => {});
  if (tab === 'settings' && !document.activeElement?.closest('#tab-settings')) renderSettings();
  $('#nav-workroom').hidden = !S.workroom;
  if (tab === 'workroom') renderWorkroom();
}
let es = null;
function connect() {
  if (es) es.close();
  es = new EventSource('/api/events');
  const upsert = (t) => { const i = S.tasks.findIndex((x) => x.id === t.id); if (i >= 0) S.tasks[i] = t; else S.tasks.push(t); };
  es.addEventListener('task', (e) => { upsert(JSON.parse(e.data)); render(); });
  es.addEventListener('chat', (e) => { S.chat.push(JSON.parse(e.data)); renderChat(); });
  es.addEventListener('memory', (e) => { S.memory = JSON.parse(e.data); render(); });
  es.addEventListener('repos', (e) => { S.repos = JSON.parse(e.data); render(); });
  es.addEventListener('settings', (e) => { S.settings = JSON.parse(e.data); render(); });
  es.addEventListener('icm', (e) => { S.icm = JSON.parse(e.data); render(); });
  es.addEventListener('paused', (e) => { S.paused = JSON.parse(e.data).paused; render(); });
  es.addEventListener('journal', (e) => { journalEvents.push(JSON.parse(e.data)); if (tab === 'journal') renderJournal(); });
  const globalStream=es;
  es.addEventListener('error', () => { if(es!==globalStream)return; ++WRK.roomsGeneration; WRK.roomsAvailable=false; if(tab==='workroom')renderWorkroom(); });
  es.addEventListener('hello', () => load()); // nối lại: tải lại toàn bộ để không lỡ sự kiện
  es.addEventListener('workroom-evidence', () => refreshEvidence().catch(() => {}));
  es.addEventListener('workroom-reservation', () => loadRooms().catch(() => {}));
  es.addEventListener('workroom', () => loadRooms().catch(() => {})); // WR0: chỉ cập nhật tóm tắt phòng; timeline đến từ luồng của phòng
}
async function load() { S = await api('GET', '/api/state'); render(); if (S.workroom) loadRooms().catch(() => {}); }
// v5.3 (P2, phát hiện khi chạy trình duyệt thật): hỏi /api/status trước; chưa đăng nhập thì hiện form, không gọi /api/state
// (tránh lỗi 401 trên console mỗi lần mở trang).
async function start() {
  try {
    const st = await api('GET', '/api/status');
    if (st.code === 'recovery_required') { document.body.textContent = `OpenDuet đang ở chế độ phục hồi: trạng thái "${st.recovery.store}" hỏng. ${st.recovery.next}`; return; }
    if (!st.authenticated) { showLogin(); return; }
  } catch { return; }
  try { await load(); } catch { return; }
  $('#login').hidden = true; $('#app').hidden = false;
  connect();
}
start();
