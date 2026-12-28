'use strict';
// v5.5: định dạng chung giữa controller và broker. Permit và mọi yêu cầu IPC được ký HMAC-SHA256 bằng khoá chung
// (file do script cài đặt tạo: chủ = broker, nhóm = controller, 0640; uid chạy agent không đọc được).
const crypto = require('crypto');

// JSON chuẩn (khoá sắp xếp) để ký / kiểm cùng một chuỗi byte.
function canon(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
}
const mac = (key, v) => crypto.createHmac('sha256', key).update(canon(v)).digest('hex');
function verify(key, v, m) {
  if (typeof m !== 'string' || !/^[0-9a-f]{64}$/.test(m)) return false;
  const a = Buffer.from(mac(key, v), 'hex'); const b = Buffer.from(m, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const ACTIONS = new Set(['merge', 'push_pr', 'pr_only']);
const HEX = /^[0-9a-f]{40,64}$/;
const BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}$/;
const SLUG = /^([A-Za-z0-9.-]+\/)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
// Kiểm hình dạng permit (schema chặt: không có trường lạ, không có argv tự do).
const FIELDS = ['v', 'id', 'effectId', 'action', 'target', 'repo', 'host', 'baseBranch', 'baseSha', 'branch', 'head', 'tree', 'evidenceId', 'epoch', 'exp', 'carriedFrom', 'title', 'body', 'message'];
function shapeError(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'permit không phải object';
  for (const k of Object.keys(p)) if (!FIELDS.includes(k)) return `trường lạ: ${k}`;
  if (p.v !== 1) return 'phiên bản permit';
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(String(p.id || ''))) return 'id';
  if (!/^eff_[0-9a-f]{8,32}$/.test(String(p.effectId || ''))) return 'effectId';
  if (!ACTIONS.has(p.action)) return 'action';
  const t = p.target;
  if (!t || typeof t !== 'object' || Array.isArray(t)) return 'target';
  const tk = Object.keys(t).sort().join(',');
  if (tk !== (t.kind === 'local' ? 'kind,path' : 'kind,url')) return 'target (trường)';
  if (p.action === 'merge' ? t.kind !== 'local' || typeof t.path !== 'string' : !['https', 'file'].includes(t.kind) || typeof t.url !== 'string') return 'target.kind';
  if (!BRANCH.test(String(p.baseBranch || ''))) return 'baseBranch';
  if (!HEX.test(String(p.baseSha || '')) || !HEX.test(String(p.head || '')) || !HEX.test(String(p.tree || ''))) return 'commit/tree';
  if (p.action !== 'merge' && (!BRANCH.test(String(p.branch || '')) || !SLUG.test(String(p.repo || '')))) return 'branch/repo';
  if (p.action !== 'merge' && p.branch === p.baseBranch) return 'head bằng base';
  if (p.action === 'pr_only' && !/^eff_[0-9a-f]{8,32}$/.test(String(p.carriedFrom || ''))) return 'carriedFrom';
  if (!Number.isSafeInteger(p.epoch) || p.epoch < 0) return 'epoch';
  if (!Number.isSafeInteger(p.exp)) return 'exp';
  for (const k of ['title', 'body', 'message', 'evidenceId', 'host']) if (p[k] !== undefined && p[k] !== null && (typeof p[k] !== 'string' || p[k].length > 20000)) return k;
  return null;
}
module.exports = { canon, mac, verify, sha256, shapeError, ACTIONS, HEX };
