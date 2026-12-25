'use strict';

// Gói domain là dữ liệu (domains/<id>/domain.json), không phải code nạp vào lõi: hợp đồng, agent chuyên biệt,
// workflow, validator. Lõi không biết gì về KiCad hay domain nào khác. Chủ máy cài gói nên lệnh trong gói được tin.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { normalizeGraph, ROLES } = require('./graph');

const DIR = path.join(__dirname, 'domains');

function loadDomain(id, dir = DIR) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error(`Tên domain không hợp lệ: ${id}`);
  const root = path.join(dir, id);
  let d;
  try { d = JSON.parse(fs.readFileSync(path.join(root, 'domain.json'), 'utf8')); } catch (err) {
    throw new Error(err.code === 'ENOENT' ? `Không có domain "${id}". Đang có: ${listDomains(dir).map((x) => x.id).join(', ') || '(trống)'}` : `domains/${id}/domain.json lỗi: ${err.message}`);
  }
  const agents = d.agents || {};
  for (const [name, a] of Object.entries(agents)) if (!Object.prototype.hasOwnProperty.call(ROLES, a?.role)) throw new Error(`domain ${id}: agent "${name}" có role không hợp lệ`);
  const acceptance = (d.acceptance || []).map((c) => {
    if (!c?.cmd) throw new Error(`domain ${id}: acceptance thiếu cmd`);
    return { name: c.name || c.cmd.slice(0, 60), cmd: c.cmd, source: 'domain' };
  });
  return { id, root, label: d.label || id, contract: d.contract || '', requires: d.requires || [], agents, acceptance, graph: d.nodes ? normalizeGraph(d, { source: 'domain', agents }) : null };
}

function listDomains(dir = DIR) {
  let ids = [];
  try { ids = fs.readdirSync(dir).filter((n) => fs.existsSync(path.join(dir, n, 'domain.json'))); } catch (_) {}
  return ids.map((id) => ({ id }));
}

// Thiếu công cụ thì báo trước khi tốn token, không để tới cuối mới ra UNKNOWN.
function missingTools(domain) {
  return domain.requires.filter((cmd) => { try { execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' }); return false; } catch { return true; } });
}

module.exports = { loadDomain, listDomains, missingTools };
