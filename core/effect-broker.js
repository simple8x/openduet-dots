'use strict';
// v5.4.4/v5.4.5: broker tác động. MỌI tác động có hậu quả lên Git (merge, PR = push + gh, huỷ nhánh) đi qua đây; Worker không
// gọi engine tác động trực tiếp. Broker giữ SỔ HIỆU ỨNG bền và receipt từng bước:
//   DISPATCHED (ghi bền TRƯỚC khi chạm Git) -> CONFIRMED | PARTIAL | NOT_APPLIED | UNKNOWN.
// Bất biến:
//  - Có DISPATCHED hay UNKNOWN: việc bị KHOÁ (không duyệt, không tự merge, không Chạy tiếp, không tác động mới).
//  - Đối soát (reconcile) chỉ khi KHÔNG còn dispatch sống của effect đó (fencing: sổ "đang chạy" trong tiến trình theo effect
//    ID + token sở hữu; DISPATCHED chỉ thành UNKNOWN khi khởi động lại). Đối soát chỉ đo, không chạy lại tác động.
//  - Mọi ghi kết quả là CAS theo effect ID + trạng thái mong đợi: kết quả của dispatch cũ không ghi đè sổ mới.
//  - Receipt từng bước con được giữ nguyên. Đã có tác dụng một phần (vd đã push, chưa có PR) thì là PARTIAL, KHÔNG BAO GIỜ
//    NOT_APPLIED. NOT_APPLIED chỉ khi engine báo chắc chắn chưa có tác dụng (applied === false) hoặc đối soát đo được không có
//    tác dụng nào VÀ không có receipt bước nào.
//  - Khởi động lại: DISPATCHED -> UNKNOWN; kết quả cuối đã ghi mà chưa chiếu lên việc -> Worker chiếu lại (không replay).
// Chưa làm (cần quyết định triển khai, systemd/VPS UNKNOWN): chạy broker ở tiến trình/uid riêng.
const crypto = require('crypto');
const T = require('./tasks');

const LOCKING = new Set(['DISPATCHED', 'UNKNOWN']);
const TERMINAL_EFFECT = new Set(['CONFIRMED', 'PARTIAL', 'NOT_APPLIED']);
const BOOT = crypto.randomBytes(8).toString('hex'); // định danh lần chạy tiến trình
const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

class EffectBroker {
  constructor({ engine, orchestrator, git, persist = () => {}, journal = { append() {} } }) {
    Object.assign(this, { engine, orchestrator, git, persist, journal });
    this.live = new Map(); // effect ID -> token sở hữu (dispatch đang sống trong tiến trình này)
  }

  locked(task) { return Boolean(task?.effect && LOCKING.has(task.effect.state)); }
  isLive(entry) { return Boolean(entry && this.live.has(entry.id)); }

  bindingOf(task) {
    if (!task?.run || typeof this.engine.effectBinding !== 'function') return null;
    try { return this.engine.effectBinding(task.run); } catch { return null; }
  }

  sameBinding(a, b) { return sameJson(a, b); }

  // CAS theo effect ID: chỉ ghi khi mục hiện hành của việc đúng là entry (cùng ID) và đang ở trạng thái mong đợi.
  // Trả true nếu đã ghi (và ghi bền), false nếu từ chối (ghi cũ, trạng thái đã đổi).
  settle(task, entry, expected, patch) {
    const cur = task.effect;
    if (!cur || !entry || cur.id !== entry.id || cur.state !== expected) {
      this.journal.append({ type: 'effect', taskId: task.id, action: entry?.action, decision: 'stale_write', code: entry?.id || null });
      return false;
    }
    Object.assign(cur, patch);
    if (cur !== entry) Object.assign(entry, patch);
    this.persist();
    this.journal.append({ type: 'effect', taskId: task.id, action: cur.action, by: cur.by, decision: cur.state === 'CONFIRMED' ? 'done' : String(cur.state).toLowerCase(), code: cur.code || null }); // 'done': tương thích journal cũ
    return true;
  }

  // Receipt push còn dùng được cho lần tạo PR tiếp theo (PARTIAL trước đó, cùng commit và cùng remote đã duyệt).
  carriedPush(task, binding) {
    const prev = task.effect;
    if (!prev || prev.state !== 'PARTIAL' || prev.action !== 'pr' || !prev.receipts?.push) return null;
    if (prev.receipts.push.sha !== binding?.head || !sameJson(prev.binding?.remote, binding?.remote)) return null;
    return prev.receipts.push;
  }

  async dispatch(task, action, binding, by, { questionId = null } = {}) {
    if (this.locked(task)) throw Object.assign(new Error('Tác động trước chưa rõ kết quả; cần đối soát trước.'), { code: task.effect.state === 'DISPATCHED' ? 'effect_in_flight' : 'effect_unknown', applied: false });
    const run = task.run;
    const token = crypto.randomBytes(8).toString('hex');
    const carried = action === 'pr' ? this.carriedPush(task, binding) : null;
    const entry = { id: `eff_${crypto.randomBytes(6).toString('hex')}`, action, by, state: 'DISPATCHED', phase: null, binding: binding || null, questionId, owner: { boot: BOOT, token }, receipts: carried ? { push: { ...carried, carried: true } } : {}, at: T.nowIso() };
    const prev = task.effect; const prevList = task.effects;
    task.effect = entry; task.effects = [...(task.effects || []), entry];
    this.live.set(entry.id, token);
    try { this.persist(); } catch (err) {
      this.live.delete(entry.id);
      task.effect = prev; task.effects = prevList;
      throw Object.assign(new Error(`Không ghi bền được sổ hiệu ứng: ${err.message}`), { code: 'persist_failed', applied: false });
    }
    this.journal.append({ type: 'effect', taskId: task.id, action, by, decision: 'dispatched' });
    // Bước con xong: ghi receipt + phase bền TRƯỚC bước kế (chỉ khi entry vẫn là mục hiện hành, còn DISPATCHED, còn sở hữu).
    const onPhase = (ph, receipt) => {
      if (task.effect?.id !== entry.id || entry.state !== 'DISPATCHED' || this.live.get(entry.id) !== token) return;
      entry.phase = ph;
      if (receipt) entry.receipts = { ...entry.receipts, [receipt.kind]: receipt.data };
      this.persist();
    };
    let patch;
    try {
      if (action === 'merge') patch = { result: { commit: this.engine.mergeRun(run, binding) || null } };
      else if (action === 'pr') {
        const pr = await this.orchestrator.openPr(run, binding, { onPhase, pushed: carried });
        patch = { result: { url: (pr && pr.url) || run.prUrl || null } };
        if (pr && typeof pr === 'object') patch.receipts = { ...entry.receipts, pr };
      } else if (action === 'discard') { this.engine.cleanupWorktree(run); patch = {}; } else throw Object.assign(new Error(`Tác động không hỗ trợ: ${action}`), { applied: false, code: 'bad_action' });
      patch.state = 'CONFIRMED';
    } catch (err) {
      const applied = err.applied === false ? false : err.applied === true ? true : err.applied === 'partial' ? 'partial' : 'unknown';
      let state = applied === false ? 'NOT_APPLIED' : applied === true ? 'CONFIRMED' : applied === 'partial' ? (entry.receipts?.push ? 'PARTIAL' : 'UNKNOWN') : 'UNKNOWN';
      // Đã push trong lần dispatch này (receipt bước): không bao giờ là "chưa tác dụng".
      if (state === 'NOT_APPLIED' && entry.receipts?.push && !entry.receipts.push.carried) state = 'UNKNOWN';
      // Lần tạo PR tiếp từ PARTIAL mà không tạo được PR: vẫn là PARTIAL (push đã có từ trước), không NOT_APPLIED.
      if (state === 'NOT_APPLIED' && entry.receipts?.push?.carried) state = 'PARTIAL';
      patch = { state, code: err.code || 'effect_error', error: T.oneLine(err.message, 300), phase: err.phase || entry.phase };
    }
    patch.endedAt = T.nowIso();
    patch.projected = false; // Worker chiếu kết quả rồi đánh dấu projected (khởi động lại giữa hai bước: chiếu lại, không replay)
    let ok = false;
    try { ok = this.settle(task, entry, 'DISPATCHED', patch); } finally {
      this.live.delete(entry.id); // thả quyền sở hữu SAU khi kết quả đã ghi bền (hoặc ghi lỗi: sổ trên đĩa còn DISPATCHED -> UNKNOWN khi khởi động lại)
    }
    if (!ok) Object.assign(entry, patch); // sổ đã bị thay (không xảy ra khi fencing đúng): giữ kết quả trên entry để báo người gọi
    return entry;
  }

  // Khởi động lại: mục còn DISPATCHED = có thể đã có tác dụng -> UNKNOWN (bền), không chạy lại. Không có dispatch nào sống.
  recover(task) {
    const e = task.effect;
    if (!e || e.state !== 'DISPATCHED') return false;
    Object.assign(e, { state: 'UNKNOWN', code: 'interrupted', recoveredAt: T.nowIso(), projected: false });
    return true;
  }

  // Đối soát: đo tác động trên đích ĐÃ DUYỆT (repo gốc / remote đã duyệt / GitHub chỉ đọc). Không bao giờ chạy lại tác động.
  async reconcile(task) {
    const e = task.effect;
    if (!e || !LOCKING.has(e.state)) return { state: e?.state || null, changed: false };
    // Fencing: còn dispatch sống, hay còn DISPATCHED trong chính lần chạy này -> không đối soát, không mở khoá.
    if (this.isLive(e) || e.state === 'DISPATCHED') return { state: e.state, changed: false, code: 'effect_in_flight' };
    const run = task.run; const b = e.binding || {};
    let state = 'UNKNOWN'; const facts = {}; const patch = {};
    if (e.action === 'merge') {
      const head = b.head || run?.reviewedCommit;
      const baseNow = run?.baseBranch ? this.git.headOf(run.repoCwd, run.baseBranch) : null;
      facts.baseNow = baseNow;
      // RV-3: chỉ "không phải tổ tiên" đo được rõ ràng (exit 1) mới là NOT_APPLIED; lỗi đọc giữ UNKNOWN.
      const anc = head && baseNow ? (typeof this.git.ancestry === 'function' ? this.git.ancestry(run.repoCwd, head, baseNow) : (this.git.isAncestor(run.repoCwd, head, baseNow) ? true : null)) : null;
      facts.ancestry = anc;
      if (anc === true) { state = 'CONFIRMED'; patch.result = { commit: baseNow }; } else if (anc === false) state = 'NOT_APPLIED';
    } else if (e.action === 'pr') {
      const r = await this.orchestrator.reconcilePr(run, b);
      Object.assign(facts, { pushed: r.pushed, pr: r.pr ? 'found' : r.pr === null ? 'unknown' : 'none', mismatch: Boolean(r.mismatch) });
      const pushReceipt = r.pushed === true ? { url: b.remote?.display || null, branch: run.branchName, sha: b.head, reconciled: true } : null;
      const hadPush = Boolean(e.receipts?.push) || r.pushed === true;
      if (r.pr && !r.mismatch) {
        state = 'CONFIRMED';
        patch.receipts = { ...e.receipts, ...(pushReceipt && !e.receipts?.push ? { push: pushReceipt } : {}), pr: r.pr };
        run.prUrl = r.pr.url;
      } else if (r.mismatch) { patch.code = 'pr_identity_mismatch'; } else if (r.pr === '' && hadPush && r.pushed !== null) { // remote đã duyệt đo được lúc này
        state = 'PARTIAL'; patch.receipts = { ...e.receipts, push: e.receipts?.push || pushReceipt }; patch.phase = 'pushed';
      } else if (r.pr === '' && r.pushed === false && !e.receipts?.push) state = 'NOT_APPLIED';
    } else if (e.action === 'discard') {
      state = run?.worktreePath && require('fs').existsSync(run.worktreePath) ? 'NOT_APPLIED' : 'CONFIRMED';
    }
    if (state === 'UNKNOWN') {
      if (patch.code && patch.code !== e.code) this.settle(task, e, 'UNKNOWN', { code: patch.code, facts });
      return { state, changed: false, facts, code: patch.code || null };
    }
    const ok = this.settle(task, e, 'UNKNOWN', { ...patch, state, reconciledAt: T.nowIso(), facts, projected: false });
    return { state: ok ? state : e.state, changed: ok, facts };
  }
}

module.exports = { EffectBroker, LOCKING, TERMINAL_EFFECT, BOOT };
