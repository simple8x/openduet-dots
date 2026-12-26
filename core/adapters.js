'use strict';
// v5.4: hợp đồng adapter thực thi + định tuyến theo khả năng. Tái dùng engine hiện có (agent CLI qua sandbox, agent API qua
// tiến trình server); chỉ chuẩn hoá MÔ TẢ để sau nối backend khác (vd Timon/Codex/Claude) mà không đổi Gate.
// Hợp đồng một backend: { id, kind: cli|api|mock, capabilities: [plan, write, review, read], network: sandbox|server|none }.
// Không có "tự chuyển": vai trò trỏ tới backend không có hoặc thiếu khả năng -> lỗi rõ, việc bị chặn.
const ROLE_NEEDS = { planner: 'plan', coder: 'write', reviewer: 'review' };
const CLI = ['claude', 'codex', 'opencode', 'gemini'];

function describe(id, { installed = () => false, getConnection = () => null } = {}) {
  if (id === 'mock') return { id, kind: 'mock', capabilities: ['plan', 'write', 'review', 'read'], network: 'none', available: true, evidence: false };
  if (CLI.includes(id)) return { id, kind: 'cli', capabilities: ['plan', 'write', 'review', 'read'], network: 'sandbox', available: installed(id), evidence: true };
  if (String(id).startsWith('api:')) { const c = getConnection(String(id).slice(4)); return { id, kind: 'api', label: c ? c.name : null, capabilities: ['plan', 'write', 'review', 'read'], network: 'server', available: Boolean(c), evidence: true }; }
  return { id: String(id), kind: 'unknown', capabilities: [], network: 'none', available: false, evidence: false };
}

// repo: { roles, defaultAgent }. Trả { ok, routes: { role: { backend, capability } }, problems: [..], sameReviewer }.
function route(repo, deps = {}) {
  const routes = {}; const problems = [];
  for (const [role, cap] of Object.entries(ROLE_NEEDS)) {
    const wanted = repo.roles?.[role] && repo.roles[role] !== 'auto' ? repo.roles[role] : (repo.defaultAgent || 'auto');
    let id = wanted;
    if (wanted === 'auto') id = CLI.find((x) => (deps.installed || (() => false))(x)) || null;
    if (!id) { problems.push(`${role}: không có agent nào cài và bạn chưa chọn backend (không tự chạy mô phỏng)`); continue; }
    const b = describe(id, deps);
    if (!b.available) problems.push(`${role}: backend "${id}" không có (chưa cài hoặc key đã xoá); không tự chuyển backend khác`);
    else if (!b.capabilities.includes(cap)) problems.push(`${role}: backend "${id}" không có khả năng ${cap}`);
    routes[role] = { backend: id, capability: cap, kind: b.kind };
  }
  const sameReviewer = Boolean(routes.reviewer && routes.coder && routes.reviewer.backend === routes.coder.backend);
  return { ok: problems.length === 0, routes, problems, sameReviewer };
}

module.exports = { describe, route, ROLE_NEEDS, CLI };
