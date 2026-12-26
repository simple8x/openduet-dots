'use strict';
// v5.4 (Dots "take a project and run with it"): mục tiêu nhiều việc con, có phụ thuộc, tiếp tục bền qua khởi động lại.
// - Việc cha (kind goal) không tự chạy code; việc con là việc thường, đi qua Worker và Gate như mọi việc.
// - Việc con chờ phụ thuộc ở trạng thái queued. Phụ thuộc chỉ thoả khi việc kia có kết cục done (không phải failed,
//   cancelled, blocked hay unknown). Việc con đang chờ bạn duyệt KHÔNG chặn việc con độc lập khác.
// - Ngân sách (số lần chạy tối đa của cả mục tiêu) chỉ khi bạn ghi rõ; không có số mặc định.
// - Khởi động lại: việc queued được đánh giá lại; việc đang chạy đã được Worker.recover dừng (không tự chạy lại) và
//   việc có kết quả không xác định (unknown) không bao giờ được coi là xong.
const T = require('./tasks');
const TS = require('./taskspec');

const TERMINAL = (t) => t.state === 'done' || (t.state === 'stopped' && Boolean(t.outcome));

class Goals {
  constructor({ getTasks, getTask, worker, onChange, journal }) {
    Object.assign(this, { getTasks, getTask, worker, onChange, journal });
    this.ticking = false;
  }

  // parent: việc cha đã tạo (kind goal). children: [{ text, deps: [chỉ số] }]. make(child) tạo một việc con (đã lưu).
  plan(parent, children, make) {
    const ids = [];
    children.forEach((c, i) => {
      const cls = TS.classify(c.text);
      const intent = ['read', 'research', 'watch'].includes(cls.intent) ? cls.intent : 'work';
      const kind = TS.KIND_OF[intent] || 'work';
      const child = make({ objective: c.text, kind, parentId: parent.id, state: 'queued', title: `${i + 1}. ${c.text}` });
      child.spec = TS.buildSpec({ text: c.text, intent, repoId: parent.repoId });
      child.spec.constraints = [...new Set([...(parent.spec?.constraints || []), ...child.spec.constraints])];
      child.deps = c.deps.map((n) => ids[n]).filter(Boolean);
      ids.push(child.id);
    });
    parent.children = ids;
    T.addUpdate(parent, `Chia thành ${ids.length} việc con${children.some((c) => c.deps.length) ? ' (có phụ thuộc)' : ''}.`);
    this.journal?.append({ type: 'goal', taskId: parent.id, decision: 'planned', code: String(ids.length) });
    return ids;
  }

  childrenOf(parent) { return (parent.children || []).map((id) => this.getTask(id)).filter(Boolean); }

  budgetLeft(parent) {
    if (!parent.budget || !Number.isInteger(parent.budget.maxRuns)) return Infinity;
    const used = this.childrenOf(parent).reduce((n, c) => n + (c.attempts?.length || 0), 0);
    return parent.budget.maxRuns - used;
  }

  // Đánh giá lại mọi mục tiêu: khởi chạy việc con đã đủ điều kiện, chặn việc con có phụ thuộc thất bại, tổng hợp việc cha.
  tick() {
    if (this.ticking) return; // onChange của việc con gọi lại tick: không lồng nhau
    this.ticking = true;
    try {
      for (const parent of this.getTasks().filter((t) => t.kind === 'goal' && !TERMINAL(t))) this.step(parent);
    } finally { this.ticking = false; }
  }

  step(parent) {
    if (this.worker.isPaused()) return;
    const kids = this.childrenOf(parent);
    for (const c of kids.filter((k) => k.state === 'queued')) {
      const deps = c.deps.map((id) => this.getTask(id));
      const bad = deps.find((d) => !d || (TERMINAL(d) && d.outcome !== 'done'));
      if (bad) {
        Object.assign(c, { state: 'stopped', outcome: 'blocked', blocked: { code: 'dependency_not_done', reason: `Việc phụ thuộc "${bad ? bad.title : '(đã mất)'}" không xong (${bad?.outcome || 'mất'}).` } });
        T.addUpdate(c, `Dừng: ${c.blocked.reason}`);
        this.onChange(c);
        continue;
      }
      if (!deps.every((d) => d.state === 'done' && d.outcome === 'done')) continue;
      if (this.budgetLeft(parent) <= 0) {
        Object.assign(c, { state: 'stopped', outcome: 'blocked', blocked: { code: 'budget_exhausted', reason: 'Hết ngân sách số lần chạy bạn đặt cho mục tiêu.' } });
        T.addUpdate(c, `Dừng: ${c.blocked.reason}`);
        this.onChange(c);
        continue;
      }
      c.state = 'working';
      this.worker.start(c);
    }
    this.aggregate(parent, kids);
  }

  aggregate(parent, kids) {
    const before = `${parent.state}/${parent.outcome}`;
    const waiting = kids.filter((k) => k.state === 'needs_you');
    if (kids.length && kids.every(TERMINAL)) {
      const outs = kids.map((k) => k.outcome || 'unknown');
      const outcome = outs.every((o) => o === 'done') ? 'done' : outs.includes('unknown') ? 'unknown' : outs.includes('failed') ? 'failed' : outs.includes('blocked') ? 'blocked' : 'cancelled';
      parent.outcome = outcome;
      parent.state = outcome === 'done' ? 'done' : 'stopped';
      parent.blocked = outcome === 'done' ? null : { code: `goal_${outcome}`, reason: `Mục tiêu chưa xong: ${outs.filter((o) => o !== 'done').length}/${kids.length} việc con không xong (${[...new Set(outs.filter((o) => o !== 'done'))].join(', ')}).` };
      parent.finishedAt = parent.finishedAt || T.nowIso();
      parent.result = outcome === 'done' ? `Xong ${kids.length}/${kids.length} việc con.` : parent.blocked.reason;
    } else {
      parent.state = 'working';
      parent.outcome = null;
      parent.waitingOn = waiting.map((k) => k.id);
    }
    if (`${parent.state}/${parent.outcome}` !== before) {
      T.addUpdate(parent, parent.state === 'working' ? (waiting.length ? `${waiting.length} việc con chờ bạn; việc độc lập khác vẫn chạy.` : 'Đang làm các việc con.') : parent.result);
      this.journal?.append({ type: 'goal', taskId: parent.id, decision: parent.outcome || 'working' });
      this.onChange(parent);
    }
  }
}

module.exports = { Goals, TERMINAL };
