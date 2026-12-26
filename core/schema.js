'use strict';
// v5.3 (P1 recovery): kiểm schema từng file trạng thái quan trọng. Mỗi hàm trả mảng lỗi (rỗng = hợp lệ).
// Chỉ kiểm kiểu và trường bắt buộc mà code đọc tới; trường thêm được giữ nguyên (tương thích về sau).
const { STATES, KINDS, ORIGINS } = require('./tasks');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string';
const nonEmpty = (v) => isStr(v) && v.trim().length > 0;
const optional = (v, test) => v === undefined || v === null || test(v);

function each(errs, arr, where, check) {
  if (!Array.isArray(arr)) { errs.push(`${where} phải là mảng`); return; }
  arr.forEach((x, i) => { if (!isObj(x)) errs.push(`${where}[${i}] phải là object`); else check(x, `${where}[${i}]`); });
}

function config(v) {
  const e = [];
  if (!isObj(v)) return ['config phải là object'];
  if (!nonEmpty(v.pin) || !/^[0-9]+$/.test(v.pin)) e.push('pin phải là chuỗi chữ số, không rỗng');
  if (!nonEmpty(v.sessionSecret) || !/^[0-9a-f]+$/i.test(v.sessionSecret)) e.push('sessionSecret phải là chuỗi hex, không rỗng');
  return e;
}

function apiKeys(v) {
  const e = [];
  if (!Array.isArray(v)) return ['api-keys phải là mảng'];
  each(e, v, 'api-keys', (c, w) => {
    if (!nonEmpty(c.id)) e.push(`${w}.id thiếu`);
    if (!nonEmpty(c.provider)) e.push(`${w}.provider thiếu`);
    if (!isStr(c.key)) e.push(`${w}.key phải là chuỗi`);
    if (!nonEmpty(c.baseUrl)) e.push(`${w}.baseUrl thiếu`);
    if (!optional(c.name, isStr)) e.push(`${w}.name phải là chuỗi`);
  });
  return e;
}

function state(v) {
  const e = [];
  if (!isObj(v)) return ['state phải là object'];
  if (!optional(v.version, Number.isInteger)) e.push('version phải là số nguyên');
  each(e, v.tasks ?? [], 'tasks', (t, w) => {
    if (!nonEmpty(t.id)) e.push(`${w}.id thiếu`);
    if (!STATES.includes(t.state)) e.push(`${w}.state không hợp lệ`);
    if (!KINDS.includes(t.kind)) e.push(`${w}.kind không hợp lệ`);
    if (!optional(t.origin, (o) => ORIGINS.includes(o))) e.push(`${w}.origin không hợp lệ`);
    if (!isStr(t.objective)) e.push(`${w}.objective phải là chuỗi`);
    if (!Array.isArray(t.steps)) e.push(`${w}.steps phải là mảng`);
    if (!Array.isArray(t.updates)) e.push(`${w}.updates phải là mảng`);
    if (!isStr(t.createdAt)) e.push(`${w}.createdAt phải là chuỗi`);
  });
  each(e, v.repos ?? [], 'repos', (r, w) => {
    if (!nonEmpty(r.id)) e.push(`${w}.id thiếu`);
    if (!nonEmpty(r.cwd)) e.push(`${w}.cwd thiếu`);
    if (!optional(r.trust, (x) => ['trusted', 'untrusted'].includes(x))) e.push(`${w}.trust không hợp lệ`);
  });
  each(e, v.chat ?? [], 'chat', () => {});
  if (!optional(v.settings, isObj)) e.push('settings phải là object');
  if (!optional(v.paused, (x) => typeof x === 'boolean')) e.push('paused phải là boolean');
  if (!optional(v.stopGen, Number.isInteger)) e.push('stopGen phải là số nguyên');
  if (!optional(v.approvalRevision, (x) => Number.isSafeInteger(x) && x >= 0)) e.push('approvalRevision phải là số nguyên không âm');
  if (!optional(v.idem, isObj)) e.push('idem phải là object');
  if (!optional(v.dismissed, isObj)) e.push('dismissed phải là object');
  if (!optional(v.usage, isObj)) e.push('usage phải là object hoặc null');
  return e;
}

function memory(v) {
  const e = [];
  if (!isObj(v)) return ['memory phải là object'];
  for (const k of ['goals', 'rules', 'facts']) {
    if (v[k] === undefined) continue;
    each(e, v[k], k, (x, w) => {
      if (!nonEmpty(x.id)) e.push(`${w}.id thiếu`);
      if (!isStr(x.source)) e.push(`${w}.source phải là chuỗi`);
      if (!optional(x.text, isStr)) e.push(`${w}.text phải là chuỗi`);
    });
  }
  return e;
}

module.exports = { config, apiKeys, state, memory };
