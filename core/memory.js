'use strict';
// Memory (Duet memory; Dots learn from feedback): có kiểu và có nguồn.
//  - goals, rules: chỉ từ lời của bạn (source 'user'); không có đường nào để agent hay check-in tạo.
//  - facts: source 'user' (bạn nói) hoặc 'inferred' (suy từ phản ứng/hành vi, kèm bằng chứng). Fact suy luận là giả thuyết:
//    không vào brief của worker, không đổi Gate, cho tới khi bạn xác nhận.
// Bộ nhớ là ghi chép, không phải quyền: Gate đọc rules, không đọc facts.
const crypto = require('crypto');
const { validateRule } = require('./gate');

const id = (p) => `${p}_${crypto.randomBytes(5).toString('hex')}`;
const clean = (t, max = 500) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

class Memory {
  constructor(data = {}) {
    // v5.3.3 (F3): policyRev chỉ tăng (lưu cùng memory.json), mỗi lần đổi luật +1; dùng trong dấu bối cảnh của lần duyệt.
    this.data = { goals: data.goals || [], rules: data.rules || [], facts: data.facts || [], policyRev: Number.isSafeInteger(data.policyRev) && data.policyRev > 0 ? data.policyRev : 0 };
  }

  addGoal(text, source) {
    if (source !== 'user') throw Object.assign(new Error('Mục tiêu chỉ đến từ lời của bạn.'), { status: 403 });
    const t = clean(text);
    if (!t) throw Object.assign(new Error('Mục tiêu trống.'), { status: 400 });
    const g = { id: id('goal'), text: t, source, at: new Date().toISOString() };
    this.data.goals.push(g);
    return g;
  }

  addRule(rule, source, text = '') {
    if (source !== 'user') throw Object.assign(new Error('Luật chỉ đến từ lời của bạn.'), { status: 403 });
    const r = { id: id('rule'), ...validateRule(rule), text: clean(text, 200), source, at: new Date().toISOString() };
    this.data.rules.push(r);
    this.data.policyRev++;
    return r;
  }

  addFact(text, source, evidence = '') {
    if (!['user', 'inferred'].includes(source)) throw Object.assign(new Error('source phải là user hoặc inferred.'), { status: 400 });
    const t = clean(text);
    if (!t) throw Object.assign(new Error('Ghi chú trống.'), { status: 400 });
    const f = { id: id('fact'), text: t, source, status: source === 'user' ? 'confirmed' : 'proposed', evidence: clean(evidence, 200), at: new Date().toISOString() };
    this.data.facts.push(f);
    return f;
  }

  confirmFact(factId) {
    const f = this.data.facts.find((x) => x.id === factId);
    if (!f) throw Object.assign(new Error('Không có ghi chú này.'), { status: 404 });
    f.status = 'confirmed';
    return f;
  }

  remove(kind, itemId) {
    if (!['goals', 'rules', 'facts'].includes(kind)) throw Object.assign(new Error('Loại không hợp lệ.'), { status: 400 });
    const before = this.data[kind].length;
    this.data[kind] = this.data[kind].filter((x) => x.id !== itemId);
    if (this.data[kind].length === before) throw Object.assign(new Error('Không có mục này.'), { status: 404 });
    if (kind === 'rules') this.data.policyRev++;
  }

  rules() { return this.data.rules; }
  policyRev() { return this.data.policyRev; }

  // Phần bộ nhớ đưa vào brief của worker: chỉ thứ bạn nói hoặc đã xác nhận.
  brief(repoId) {
    const lines = [];
    for (const g of this.data.goals) lines.push(`- Mục tiêu: ${g.text}`);
    for (const f of this.data.facts) if (f.status === 'confirmed') lines.push(`- ${f.text}`);
    for (const r of this.data.rules) if (!r.repoId || r.repoId === repoId) if (r.text) lines.push(`- Luật: ${r.text}`);
    return lines.join('\n');
  }

  toJSON() { return this.data; }
}

module.exports = { Memory };
