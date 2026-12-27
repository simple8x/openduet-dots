'use strict';
// v5.4.4 (GAP-C1, phần làm được trong một tiến trình): broker tác động. MỌI tác động có hậu quả lên Git (merge, PR = push +
// gh, huỷ nhánh) đi qua đây; Worker/coordinator không gọi engine tác động trực tiếp nữa. Broker giữ SỔ HIỆU ỨNG bền:
//   DISPATCHED (ghi bền TRƯỚC khi chạm Git) -> CONFIRMED | NOT_APPLIED | UNKNOWN.
// Bất biến:
//  - Có mục DISPATCHED hay UNKNOWN thì việc bị KHOÁ: không duyệt, không tự merge, không Chạy tiếp, không tác động nào mới,
//    cho tới khi đối soát (reconcile) đo được tác động đã xảy ra (CONFIRMED) hay chắc chắn chưa (NOT_APPLIED).
//  - NOT_APPLIED chỉ khi engine báo chắc chắn chưa có tác dụng (applied === false: kiểm trước tác động, CAS từ chối, remote
//    cho biết ref không đổi). Lỗi không mang cờ đó = UNKNOWN (không bao giờ đoán là lỗi thử lại được).
//  - Khởi động lại khi còn DISPATCHED: UNKNOWN (không chạy lại), cả tự merge lẫn duyệt tay.
// Chưa làm (cần quyết định triển khai, systemd/VPS UNKNOWN): chạy broker ở tiến trình/uid riêng để tiến trình server chính
// không có quyền ghi repo gốc. Ranh giới module ở đây là chỗ cắt khi tách.
const crypto = require('crypto');
const T = require('./tasks');

const LOCKING = new Set(['DISPATCHED', 'UNKNOWN']);
const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

class EffectBroker {
  constructor({ engine, orchestrator, git, persist = () => {}, journal = { append() {} } }) {
    Object.assign(this, { engine, orchestrator, git, persist, journal });
  }

  locked(task) { return Boolean(task?.effect && LOCKING.has(task.effect.state)); }

  bindingOf(task) {
    if (!task?.run || typeof this.engine.effectBinding !== 'function') return null;
    try { return this.engine.effectBinding(task.run); } catch { return null; }
  }

  sameBinding(a, b) { return sameJson(a, b); }

  // Ghi bền. Lỗi ghi lúc mở mục = chưa chạm Git: gỡ mục và báo lỗi (không tác động).
  record(task, entry, patch) {
    Object.assign(entry, patch);
    this.persist();
    this.journal.append({ type: 'effect', taskId: task.id, action: entry.action, by: entry.by, decision: entry.state === 'CONFIRMED' ? 'done' : String(entry.state).toLowerCase(), code: entry.code || null }); // 'done' giữ tương thích journal cũ
  }

  async dispatch(task, action, binding, by) {
    if (this.locked(task)) throw Object.assign(new Error('Tác động trước chưa rõ kết quả; cần đối soát trước.'), { code: 'effect_unknown', applied: false });
    const run = task.run;
    const entry = { id: `eff_${crypto.randomBytes(6).toString('hex')}`, action, by, state: 'DISPATCHED', phase: null, binding: binding || null, at: T.nowIso() };
    const prev = task.effect; const prevList = task.effects;
    task.effect = entry; task.effects = [...(task.effects || []), entry];
    try { this.persist(); } catch (err) {
      task.effect = prev; task.effects = prevList;
      throw Object.assign(new Error(`Không ghi bền được sổ hiệu ứng: ${err.message}`), { code: 'persist_failed', applied: false });
    }
    this.journal.append({ type: 'effect', taskId: task.id, action, by, decision: 'dispatched' });
    try {
      if (action === 'merge') entry.result = { commit: this.engine.mergeRun(run, binding) || null };
      else if (action === 'pr') entry.result = { url: await this.orchestrator.openPr(run, binding, { onPhase: (ph) => { entry.phase = ph; this.persist(); } }) || run.prUrl || null };
      else if (action === 'discard') this.engine.cleanupWorktree(run);
      else throw Object.assign(new Error(`Tác động không hỗ trợ: ${action}`), { applied: false, code: 'bad_action' });
      this.record(task, entry, { state: 'CONFIRMED', endedAt: T.nowIso() });
    } catch (err) {
      const applied = err.applied === false ? false : err.applied === true ? true : 'unknown';
      const state = applied === false ? 'NOT_APPLIED' : applied === true ? 'CONFIRMED' : 'UNKNOWN';
      this.record(task, entry, { state, code: err.code || 'effect_error', error: T.oneLine(err.message, 300), phase: err.phase || entry.phase, endedAt: T.nowIso() });
    }
    return entry;
  }

  // Khởi động lại: mục còn DISPATCHED = có thể đã có tác dụng -> UNKNOWN (bền), không chạy lại.
  recover(task) {
    const e = task.effect;
    if (!e || e.state !== 'DISPATCHED') return false;
    Object.assign(e, { state: 'UNKNOWN', code: 'interrupted', recoveredAt: T.nowIso() });
    return true;
  }

  // Đối soát: đo tác động trên đích ĐÃ DUYỆT (repo gốc / remote đã duyệt / GitHub chỉ đọc). Không bao giờ chạy lại tác động.
  async reconcile(task) {
    const e = task.effect;
    if (!e || !LOCKING.has(e.state)) return { state: e?.state || null, changed: false };
    const run = task.run; const b = e.binding || {};
    let state = 'UNKNOWN'; const facts = {};
    if (e.action === 'merge') {
      const head = b.head || run?.reviewedCommit;
      const baseNow = run?.baseBranch ? this.git.headOf(run.repoCwd, run.baseBranch) : null;
      facts.baseNow = baseNow;
      if (head && baseNow && this.git.isAncestor(run.repoCwd, head, baseNow)) state = 'CONFIRMED';
      else if (head && baseNow) state = 'NOT_APPLIED'; // commit đã duyệt không có trong nhánh đích: merge không nằm ở đó
    } else if (e.action === 'pr') {
      const r = await this.orchestrator.reconcilePr(run, b);
      Object.assign(facts, r);
      if (r.prUrl) { state = 'CONFIRMED'; run.prUrl = r.prUrl; } else if (r.prUrl === '' && r.pushed === false) state = 'NOT_APPLIED';
      else if (r.prUrl === '' && r.pushed === true) { state = 'NOT_APPLIED'; e.phase = 'pushed'; } // đã push, chưa có PR: duyệt lại để tạo PR
    } else if (e.action === 'discard') {
      state = run?.worktreePath && require('fs').existsSync(run.worktreePath) ? 'NOT_APPLIED' : 'CONFIRMED';
    }
    if (state === 'UNKNOWN') return { state, changed: false, facts };
    this.record(task, e, { state, reconciledAt: T.nowIso(), facts });
    return { state, changed: true, facts };
  }
}

module.exports = { EffectBroker, LOCKING };
