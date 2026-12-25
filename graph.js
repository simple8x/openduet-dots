'use strict';

// L4 (đồ thị) và L6 (quyền, phán quyết) dạng hàm thuần: không đụng đĩa, git hay tiến trình.
const { sha256 } = require('./ledger');

const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
// Vai trò quyết định quyền: chỉ coder được ghi. Không có effect "external": graph không thể tự deploy/publish.
const ROLES = { coder: 'write', analyst: 'read', reviewer: 'read', researcher: 'read' };
const INTERRUPTED = 'Lần thử trước bị ngắt giữa chừng (server dừng hoặc crash), thay đổi của nó đã bỏ.';
const text = (v) => (typeof v === 'string' ? v.trim() : '');

function cleanWrites(list, where) {
  const out = (Array.isArray(list) ? list : []).map(text).filter(Boolean);
  for (const p of out) if (p.startsWith('/') || p.split('/').includes('..') || p.includes('\\')) throw new Error(`${where}: phạm vi ghi không hợp lệ "${p}"`);
  return out.length ? out : ['**'];
}

// source: 'planner' (LLM đề xuất) | 'domain' (gói do chủ máy cài). Planner không được tạo node tool (chạy lệnh trực tiếp).
function normalizeGraph(raw, { source = 'planner', agents = {}, maxNodes = Infinity } = {}) {
  const list = Array.isArray(raw?.nodes) ? raw.nodes : [];
  if (!list.length) throw new Error('graph không có node nào');
  if (list.length > maxNodes) throw new Error(`graph có ${list.length} node, vượt OPENDUET_GRAPH_MAX_NODES=${maxNodes}`);
  const seen = new Set();
  const nodes = list.map((n, i) => {
    const id = text(n?.id);
    const where = `node "${id || i + 1}"`;
    if (!ID.test(id)) throw new Error(`${where}: id chỉ gồm a-z 0-9 _ - (tối đa 40)`);
    if (id.startsWith('fix-')) throw new Error(`${where}: tiền tố fix- dành cho hệ thống`);
    if (seen.has(id)) throw new Error(`${where}: trùng id`);
    seen.add(id);
    const kind = n.kind === undefined ? 'agent' : n.kind;
    if (!['agent', 'gate', 'tool'].includes(kind)) throw new Error(`${where}: kind "${kind}" không được hỗ trợ`);
    if (n.deps !== undefined && !Array.isArray(n.deps)) throw new Error(`${where}: deps phải là mảng`);
    const node = { id, kind, title: (text(n.title) || id).slice(0, 90), deps: [...new Set((n.deps || []).map(String))], prompt: text(n.prompt) };
    if (kind === 'gate') return node;
    if (kind === 'tool') {
      if (source !== 'domain') throw new Error(`${where}: chỉ gói domain được khai báo node tool`);
      if (!text(n.cmd)) throw new Error(`${where}: thiếu cmd`);
      return { ...node, cmd: n.cmd, effect: 'write', writes: cleanWrites(n.writes, where), checks: [] };
    }
    const agent = text(n.agent);
    if (agent && !Object.prototype.hasOwnProperty.call(agents, agent)) throw new Error(`${where}: không có agent chuyên biệt "${agent}"`);
    const role = agent ? agents[agent].role : text(n.role) || 'coder';
    if (!Object.prototype.hasOwnProperty.call(ROLES, role)) throw new Error(`${where}: role "${role}" không hợp lệ (${Object.keys(ROLES).join(', ')})`);
    if (!node.prompt) throw new Error(`${where}: thiếu prompt`);
    const effect = ROLES[role];
    const checks = (Array.isArray(n.checks) ? n.checks : []).filter((c) => text(c?.cmd)).map((c) => ({ name: text(c.name) || c.cmd.slice(0, 60), cmd: c.cmd, source }));
    if (checks.length && effect !== 'write') throw new Error(`${where}: node chỉ đọc không có gì để check`);
    return { ...node, ...(agent && { agent }), role, effect, writes: effect === 'write' ? cleanWrites(n.writes, where) : [], checks };
  });
  for (const n of nodes) for (const d of n.deps) if (!seen.has(d)) throw new Error(`node "${n.id}": phụ thuộc "${d}" không tồn tại`);
  // Kahn: còn node chưa gỡ được nghĩa là có vòng.
  const left = new Map(nodes.map((n) => [n.id, new Set(n.deps)]));
  for (let free; (free = [...left].filter(([, d]) => !d.size).map(([id]) => id)).length;) {
    for (const id of free) left.delete(id);
    for (const d of left.values()) for (const id of free) d.delete(id);
  }
  if (left.size) throw new Error(`graph có vòng phụ thuộc: ${[...left.keys()].join(', ')}`);
  return { nodes };
}

const digestGraph = (graph) => sha256(JSON.stringify(graph));

// Tính trạng thái từ sổ. Node: waiting | running | integrating | done | failed | blocked | await_gate
function fold(events) {
  const s = { nodes: new Map(), graph: null, digest: null, approval: null, head: null, verified: null, review: null, verdict: null, fixes: 0, notes: [] };
  const invalidate = () => { s.verified = s.review = s.verdict = null; };
  for (const { type, data: d, seq } of events) {
    const n = d.node && typeof d.node === 'string' ? s.nodes.get(d.node) : null;
    if (type === 'planned') {
      Object.assign(s, { graph: d.graph, digest: d.digest, approval: null, nodes: new Map(d.graph.nodes.map((x) => [x.id, { ...x, status: 'waiting', attempt: 0, used: 0 }])) });
      invalidate();
    } else if (type === 'approved') s.approval = { ...d, seq };
    else if (type === 'replan') Object.assign(s, { graph: null, digest: null, approval: null, nodes: new Map() });
    else if (type === 'steer') s.notes.push(d.note);
    else if (type === 'worktree') s.head = d.head;
    else if (type === 'human_edit') { s.head = d.head; invalidate(); }
    else if (type === 'node_added') { s.nodes.set(d.spec.id, { ...d.spec, addedBy: d.by, status: 'waiting', attempt: 0, used: 0 }); if (d.by === 'engine') s.fixes++; invalidate(); }
    else if (type === 'started') Object.assign(n, n.status === 'running' && { feedback: INTERRUPTED }, { status: 'running', attempt: d.attempt, used: n.used + 1, base: d.base });
    else if (type === 'finished') {
      n.feedback = d.ok ? '' : d.reason;
      n.unavailable = Boolean(d.unavailable);
      if (d.ok) Object.assign(n, { output: d.output, checked: d.checks, touched: d.touched, commit: d.commit, status: d.commit ? 'integrating' : 'done' });
      else n.status = 'waiting';
    } else if (type === 'conflict') Object.assign(n, { status: 'waiting', feedback: d.reason, commit: null });
    else if (type === 'integrated') { n.status = 'done'; s.head = d.head; invalidate(); }
    else if (type === 'gate') Object.assign(n, { status: d.decision === 'approve' ? 'done' : 'failed', output: d.note || '', feedback: d.decision === 'approve' ? '' : `Người duyệt từ chối: ${d.note || '(không ghi lý do)'}` });
    else if (type === 'budget_reset') {
      s.fixes = 0;
      invalidate(); // người muốn kiểm tra lại: không dùng lại bằng chứng cũ
      if (d.note) s.notes.push(d.note);
      for (const x of s.nodes.values()) if (x.status !== 'done') { x.used = 0; x.unavailable = false; if (x.kind === 'gate') x.status = 'waiting'; }
    } else if (type === 'verified') s.verified = d;
    else if (type === 'reviewed') s.review = d;
    else if (type === 'verdict') s.verdict = d;
  }
  return s;
}

// Thêm trạng thái suy ra từ ngân sách thử lại và phụ thuộc. live = các node đang thật sự chạy trong tiến trình này.
function derive(s, maxAttempts, live = new Set()) {
  for (const n of s.nodes.values()) {
    // "running" trong sổ mà không có ai chạy = lần thử bị ngắt (crash). Worktree của nó đã bỏ nên chạy lại là an toàn với repo.
    if (n.status === 'running' && !live.has(n.id)) Object.assign(n, { status: 'waiting', feedback: INTERRUPTED });
    if (n.status === 'waiting' && n.kind !== 'gate' && (n.used >= maxAttempts || n.unavailable)) n.status = 'failed';
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const n of s.nodes.values()) {
      if (n.status !== 'waiting') continue;
      const deps = n.deps.map((d) => s.nodes.get(d).status);
      if (deps.some((d) => d === 'failed' || d === 'blocked')) { n.status = 'blocked'; changed = true; }
      else if (n.kind === 'gate' && deps.every((d) => d === 'done')) n.status = 'await_gate';
    }
  }
  return s;
}

const ready = (s) => [...s.nodes.values()].filter((n) => n.status === 'waiting' && n.deps.every((d) => s.nodes.get(d).status === 'done'));

// L6: quyền chỉ sinh từ một phê duyệt khớp đúng bản graph hiện tại, cho đúng một lần thử. Node không tự cấp quyền.
function authorize(s, node) {
  if (!s.approval) throw new Error('chưa có phê duyệt cho graph này');
  if (s.approval.digest !== s.digest || digestGraph(s.graph) !== s.digest) throw new Error('phê duyệt không khớp nội dung graph');
  const current = s.nodes.get(node.id);
  if (!current || current.status !== 'waiting') throw new Error(`node "${node.id}" không ở trạng thái được chạy`);
  return { approvalSeq: s.approval.seq, by: s.approval.by, attempt: current.attempt + 1, effect: node.effect, writes: node.writes };
}

function toRegex(glob) {
  const g = glob.endsWith('/') ? `${glob}**` : glob.replace(/^\.\//, '');
  return new RegExp(`^${g.split(/(\*\*\/|\*\*|\*|\?)/).map((p) => ({ '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' }[p] ?? p.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`, 's');
}
// Đường dẫn bắt đầu bằng "/" là file ngoài thư mục Dot được giao: không phạm vi nào khớp.
function outOfScope(files, writes) {
  const rules = writes.map(toRegex);
  return files.filter((f) => f.startsWith('/') || !rules.some((r) => r.test(f)));
}

// Phán quyết chỉ dựa trên bằng chứng engine tự thu. Reviewer (LLM) chỉ có thể hạ, không thể nâng.
function decide(s) {
  const reasons = [];
  const bad = [...s.nodes.values()].filter((n) => n.status !== 'done');
  if (bad.length) return { status: 'BLOCKED', reasons: bad.map((n) => `${n.id}: ${n.status}${n.feedback ? ` — ${n.feedback}` : ''}`) };
  const checks = s.verified && s.verified.head === s.head ? s.verified.checks : null;
  if (!checks) return { status: 'UNKNOWN', reasons: ['chưa kiểm tra ở đúng commit cuối'] };
  if (s.verified.error) return { status: 'UNKNOWN', reasons: [s.verified.error] };
  const failed = checks.filter((c) => c.result === 'fail');
  if (failed.length) return { status: 'BLOCKED', reasons: failed.map((c) => `check lỗi: ${c.name} (mã ${c.code})`) };
  if (s.review?.verdict === 'changes') return { status: 'CONFLICT', reasons: ['reviewer yêu cầu sửa', ...s.review.findings] };
  if (!checks.length) reasons.push('không có lệnh kiểm tra nào được phê duyệt');
  for (const c of checks) if (c.result === 'unavailable') reasons.push(`không chạy được check: ${c.name}`);
  if (!s.review || s.review.verdict !== 'ok') reasons.push('không có kết luận review đọc được');
  return reasons.length ? { status: 'UNKNOWN', reasons } : { status: 'CONFIRMED', reasons: [`${checks.length} check đạt trên ${s.head.slice(0, 12)}`, ...(s.review.independent ? [] : ['reviewer cùng model với coder: review không độc lập'])] };
}

module.exports = { normalizeGraph, digestGraph, fold, derive, ready, authorize, outOfScope, decide, ROLES };
