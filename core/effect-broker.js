'use strict';
// v5.4.4 -> v5.4.6: broker tác động. MỌI tác động có hậu quả lên Git (merge, PR = push + gh, huỷ nhánh) đi qua đây.
// Sổ hiệu ứng là NGUỒN SỰ THẬT; việc/mục tiêu là bản chiếu (Worker.project) dựng lại được, không bao giờ replay tác động.
// Một state machine cho cả duyệt và tác động (v5.4.6):
//   APPROVED (ghi bền CÙNG lần ghi "câu hỏi đã dùng": effect ID, payload đã duyệt (mã băm), chính sách/epoch)
//     -> REFUSED (kiểm trước dispatch từ chối: chắc chắn chưa có gì xảy ra)
//     -> DISPATCHED (ghi bền TRƯỚC khi chạm Git; kèm owner: boot, pid, thời điểm khởi động tiến trình, token)
//        -> CONFIRMED | PARTIAL (đã push, chưa có PR; receipt push) | NOT_APPLIED | UNKNOWN
// Bất biến:
//  - Mọi chuyển trạng thái là CAS theo effect ID + trạng thái mong đợi, và chỉ có hiệu lực khi GHI BỀN thành công (ghi lỗi:
//    hoàn lại trạng thái trong bộ nhớ). Kết quả cuối chỉ được báo sau khi ghi bền; ghi kết quả cuối lỗi -> UNKNOWN
//    (ledger_write_failed) trong bộ nhớ, trên đĩa vẫn DISPATCHED -> khởi động lại cũng UNKNOWN -> đối soát.
//  - DISPATCHED / UNKNOWN khoá việc (không duyệt, không tự merge, không Chạy tiếp, không tác động mới).
//  - Đối soát chỉ đo, và bị chặn khi dispatch còn sống: trong tiến trình (live) hoặc owner ở tiến trình khác còn chạy
//    (pid còn và thời điểm khởi động khớp). Không chứng minh được owner đã chết -> giữ nguyên, không đối soát.
//  - Receipt từng bước giữ nguyên. Đã push (receipt lịch sử) thì không bao giờ là NOT_APPLIED.
//  - Tiếp tục từ PARTIAL: chỉ tạo PR, dùng đúng receipt push (SHA + đích); không push lại.
const crypto = require('crypto');
const fs = require('fs');
const T = require('./tasks');

const LOCKING = new Set(['DISPATCHED', 'UNKNOWN']);
const TERMINAL_EFFECT = new Set(['CONFIRMED', 'PARTIAL', 'NOT_APPLIED', 'REFUSED']);
const BOOT = crypto.randomBytes(8).toString('hex');
const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
// Thời điểm khởi động của tiến trình (trường 22 của /proc/<pid>/stat): chống nhầm pid được cấp lại.
function procStart(pid) {
  try { const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); return st.slice(st.lastIndexOf(')') + 2).split(' ')[19] || null; } catch { return null; }
}
const SELF_START = procStart(process.pid);
const payloadHash = (action, binding, questionId) => crypto.createHash('sha256').update(JSON.stringify({ action, binding: binding || null, questionId: questionId || null })).digest('hex');
const ledgerErr = (err) => Object.assign(new Error(`Không ghi bền được sổ hiệu ứng: ${err.message}`), { code: 'ledger_write_failed', applied: false });

class EffectBroker {
  constructor({ engine, orchestrator, git, persist = () => {}, journal = { append() {} } }) {
    Object.assign(this, { engine, orchestrator, git, persist, journal });
    this.live = new Map(); // effect ID -> token (dispatch còn sống trong tiến trình này)
  }

  locked(task) { return Boolean(task?.effect && LOCKING.has(task.effect.state)); }
  isLive(entry) { return Boolean(entry && this.live.has(entry.id)); }

  // Owner của một mục DISPATCHED còn có thể đang thực thi không. true / false; null = không chứng minh được (coi như còn).
  ownerAlive(entry) {
    const o = entry?.owner;
    if (!o) return false;
    if (o.boot === BOOT) return this.live.has(entry.id);
    if (!o.pid) return null;
    try { process.kill(o.pid, 0); } catch (err) { if (err.code === 'ESRCH') return false; }
    const st = procStart(o.pid);
    if (st && o.start) return st === o.start; // cùng pid, khác thời điểm khởi động = tiến trình khác (pid cấp lại)
    return null;
  }

  bindingOf(task) {
    if (!task?.run || typeof this.engine.effectBinding !== 'function') return null;
    try { return this.engine.effectBinding(task.run); } catch { return null; }
  }
  sameBinding(a, b) { return sameJson(a, b); }

  // CAS theo effect ID + trạng thái mong đợi; chỉ có hiệu lực khi ghi bền được (ghi lỗi: hoàn lại, ném ledger_write_failed).
  settle(task, entry, expected, patch) {
    const cur = task.effect;
    if (!cur || !entry || cur.id !== entry.id || cur.state !== expected) {
      this.journal.append({ type: 'effect', taskId: task.id, action: entry?.action, decision: 'stale_write', code: entry?.id || null });
      return false;
    }
    const prev = Object.fromEntries(Object.keys(patch).map((k) => [k, Object.prototype.hasOwnProperty.call(cur, k) ? cur[k] : undefined]));
    Object.assign(cur, patch);
    if (cur !== entry) Object.assign(entry, patch);
    try { this.persist(); } catch (err) {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) { delete cur[k]; if (cur !== entry) delete entry[k]; } else { cur[k] = v; if (cur !== entry) entry[k] = v; } }
      throw ledgerErr(err);
    }
    this.journal.append({ type: 'effect', taskId: task.id, action: cur.action, by: cur.by, decision: cur.state === 'CONFIRMED' ? 'done' : String(cur.state).toLowerCase(), code: cur.code || null });
    if (TERMINAL_EFFECT.has(cur.state) && cur.ctxDir) { try { require('./git-broker').removeCtx({ dir: cur.ctxDir }); } catch { /* dọn sau */ } }
    return true;
  }

  // Receipt push còn dùng được (lịch sử: đã push, chưa có PR/merge), đúng commit và đúng đích của lần duyệt mới.
  carriedPush(task, binding) {
    const h = T.effectHistory(task);
    const p = h.partial ? h.pushed : null;
    if (!p || p.sha !== binding?.head) return null;
    if (p.destHash && p.destHash !== binding?.remote?.destHash) return null;
    return p;
  }

  // Ý định (APPROVED): KHÔNG tự ghi; người gọi ghi bền cùng lần ghi "câu hỏi đã dùng" (một lần ghi cho cả hai).
  intent(task, action, binding, by, { questionId = null, ctx = null, epoch = null } = {}) {
    if (this.locked(task)) throw Object.assign(new Error('Tác động trước chưa rõ kết quả; cần đối soát trước.'), { code: task.effect.state === 'DISPATCHED' ? 'effect_in_flight' : 'effect_unknown', applied: false });
    const carried = action === 'pr' ? this.carriedPush(task, binding) : null;
    const entry = { id: `eff_${crypto.randomBytes(6).toString('hex')}`, action, by, state: 'APPROVED', phase: null, binding: binding || null, payloadHash: payloadHash(action, binding, questionId), questionId, policy: ctx || null, epoch, owner: null, receipts: carried ? { push: { ...carried, carried: true } } : {}, at: T.nowIso() };
    const prev = { effect: task.effect, effects: task.effects };
    task.effect = entry; task.effects = [...(task.effects || []), entry];
    Object.defineProperty(entry, 'undo', { enumerable: false, value: () => { task.effect = prev.effect; task.effects = prev.effects; } });
    return entry;
  }

  // Kiểm trước dispatch từ chối: REFUSED (chắc chắn chưa có gì xảy ra). Ghi lỗi -> ném ledger_write_failed.
  refuse(task, entry, code, error, { projected = false } = {}) {
    if (!entry || entry.state !== 'APPROVED') return false;
    return this.settle(task, entry, 'APPROVED', { state: 'REFUSED', code, error: T.oneLine(String(error || code), 300), endedAt: T.nowIso(), projected });
  }

  async dispatch(task, entryOrAction, binding, by, opts = {}) {
    // Tương thích: dispatch(task, action, binding, by) = ý định + ghi bền + dispatch.
    let entry = entryOrAction;
    if (typeof entryOrAction === 'string') {
      entry = this.intent(task, entryOrAction, binding, by, opts);
      try { this.persist(); } catch (err) { entry.undo(); throw ledgerErr(err); }
    }
    if (task.effect !== entry || entry.state !== 'APPROVED') throw Object.assign(new Error('Ý định tác động không còn hiệu lực.'), { code: 'effect_stale', applied: false });
    if (entry.payloadHash !== payloadHash(entry.action, entry.binding, entry.questionId)) throw Object.assign(new Error('Payload đã duyệt bị đổi.'), { code: 'payload_mismatch', applied: false });
    const run = task.run; const action = entry.action; const bind = entry.binding;
    const token = crypto.randomBytes(8).toString('hex');
    // APPROVED -> DISPATCHED: ghi bền TRƯỚC khi chạm Git. Ghi lỗi: chưa có gì xảy ra (ném applied false).
    this.settle(task, entry, 'APPROVED', { state: 'DISPATCHED', owner: { boot: BOOT, pid: process.pid, start: SELF_START, token }, dispatchedAt: T.nowIso() });
    this.live.set(entry.id, token);
    const owned = () => task.effect?.id === entry.id && entry.state === 'DISPATCHED' && this.live.get(entry.id) === token;
    // Bước con: ghi bền receipt TRƯỚC bước kế. Ghi lỗi: ném (openPr dừng; trước push = chưa có gì, sau push = không rõ).
    const onPhase = (ph, receipt) => {
      if (!owned()) throw new Error('mất quyền sở hữu tác động');
      const prev = { phase: entry.phase, receipts: entry.receipts };
      entry.phase = ph;
      if (receipt) entry.receipts = { ...entry.receipts, [receipt.kind]: receipt.data };
      try { this.persist(); } catch (err) { Object.assign(entry, prev); throw err; }
    };
    const onCtx = (dir) => { entry.ctxDir = dir; };
    let patch;
    try {
      if (action === 'merge') patch = { result: { commit: this.engine.mergeRun(run, bind) || null } };
      else if (action === 'pr') {
        const carried = entry.receipts?.push?.carried ? entry.receipts.push : null;
        const pr = await this.orchestrator.openPr(run, bind, { onPhase, pushed: carried, effectId: entry.id, onCtx });
        patch = { result: { url: (pr && pr.url) || run.prUrl || null } };
        if (pr && typeof pr === 'object') patch.receipts = { ...entry.receipts, pr };
      } else if (action === 'discard') { this.engine.cleanupWorktree(run); patch = {}; } else throw Object.assign(new Error(`Tác động không hỗ trợ: ${action}`), { applied: false, code: 'bad_action' });
      patch.state = 'CONFIRMED';
    } catch (err) {
      const applied = err.applied === false ? false : err.applied === true ? true : err.applied === 'partial' ? 'partial' : 'unknown';
      let state = applied === false ? 'NOT_APPLIED' : applied === true ? 'CONFIRMED' : applied === 'partial' ? (entry.receipts?.push ? 'PARTIAL' : 'UNKNOWN') : 'UNKNOWN';
      // Đã push trong lần dispatch này: không bao giờ "chưa tác dụng".
      if (state === 'NOT_APPLIED' && entry.receipts?.push && !entry.receipts.push.carried) state = 'UNKNOWN';
      // Tiếp tục từ PARTIAL mà không tạo được PR (vd ref trên remote đã đổi -> HOLD): push lịch sử vẫn còn -> PARTIAL.
      if (state === 'NOT_APPLIED' && entry.receipts?.push?.carried) state = 'PARTIAL';
      patch = { state, code: err.code || 'effect_error', error: T.oneLine(err.message, 300), phase: err.phase || entry.phase };
    }
    patch.endedAt = T.nowIso();
    patch.projected = false;
    try {
      // DISPATCHED -> kết quả cuối: chỉ báo sau khi ghi bền. Ghi lỗi: UNKNOWN trong bộ nhớ (đĩa vẫn DISPATCHED).
      try { this.settle(task, entry, 'DISPATCHED', patch); } catch (err) {
        Object.assign(entry, { state: 'UNKNOWN', code: 'ledger_write_failed', error: T.oneLine(`${err.message}; kết quả đo lúc chạy: ${patch.state}`, 300), measured: patch.state, phase: patch.phase || entry.phase, projected: false });
        this.journal.append({ type: 'effect', taskId: task.id, action, by: entry.by, decision: 'ledger_write_failed', code: patch.state });
      }
    } finally {
      this.live.delete(entry.id); // thả quyền sở hữu SAU khi kết quả đã ghi bền (hoặc ghi lỗi)
    }
    return entry;
  }

  // Khởi động lại. Không replay tác động nào.
  //  - APPROVED (chưa từng dispatch: DISPATCHED luôn được ghi trước Git) -> REFUSED; Worker hỏi lại bằng câu hỏi MỚI.
  //  - DISPATCHED -> UNKNOWN nếu owner đã chết (chứng minh được); owner còn chạy / không chứng minh được -> giữ DISPATCHED.
  recover(task) {
    if (task.effect && Array.isArray(task.effects)) { const i = task.effects.findIndex((x) => x.id === task.effect.id); if (i >= 0) task.effects[i] = task.effect; }
    const e = task.effect;
    if (!e) return false;
    if (e.state === 'APPROVED') { Object.assign(e, { state: 'REFUSED', code: 'interrupted_before_dispatch', error: 'Server khởi động lại trước khi tác động bắt đầu; lần duyệt không được dùng lại.', projected: false }); return false; }
    if (e.state !== 'DISPATCHED') return false;
    const alive = this.ownerAlive(e);
    if (alive !== false) { e.code = 'owner_alive'; return 'alive'; }
    Object.assign(e, { state: 'UNKNOWN', code: 'interrupted', recoveredAt: T.nowIso(), projected: false });
    return true;
  }

  // Đối soát: CHỈ ĐO trên đích đã duyệt, theo binding lúc duyệt (không theo payload run có thể đã đổi). Không chạy lại gì.
  async reconcile(task) {
    const e = task.effect;
    if (!e || !LOCKING.has(e.state)) return { state: e?.state || null, changed: false };
    if (this.isLive(e) || e.state === 'DISPATCHED' || this.ownerAlive(e) !== false) return { state: e.state, changed: false, code: 'effect_in_flight' };
    const run = task.run; const b = e.binding || {};
    let state = 'UNKNOWN'; const facts = {}; const patch = {};
    if (e.action === 'merge') {
      const repo = b.repo || run?.repoCwd; const base = b.baseBranch || run?.baseBranch; const head = b.head;
      const baseNow = repo && base ? this.git.headOf(repo, base) : null;
      facts.baseNow = baseNow;
      // Chỉ "không phải tổ tiên" đo được rõ ràng (exit 1) mới là NOT_APPLIED; lỗi đọc giữ UNKNOWN.
      const anc = head && baseNow ? (typeof this.git.ancestry === 'function' ? this.git.ancestry(repo, head, baseNow) : (this.git.isAncestor(repo, head, baseNow) ? true : null)) : null;
      facts.ancestry = anc;
      if (anc === true) { state = 'CONFIRMED'; patch.result = { commit: baseNow }; } else if (anc === false) state = 'NOT_APPLIED';
    } else if (e.action === 'pr') {
      const r = await this.orchestrator.reconcilePr(run, b, { ctxDir: e.ctxDir || null, effectId: e.id });
      Object.assign(facts, { pushed: r.pushed, pr: r.pr ? 'found' : r.pr === null ? 'unknown' : 'none', mismatch: Boolean(r.mismatch) });
      const pushReceipt = r.pushed === true ? { remote: b.remote?.display || null, destHash: b.remote?.destHash || null, repo: b.remote?.repo || null, branch: b.branch || run?.branchName, sha: b.head, reconciled: true } : null;
      const hadPush = Boolean(e.receipts?.push) || r.pushed === true;
      if (r.pr && !r.mismatch) {
        state = 'CONFIRMED';
        patch.receipts = { ...e.receipts, ...(pushReceipt && !e.receipts?.push ? { push: pushReceipt } : {}), pr: r.pr };
        patch.result = { url: r.pr.url };
      } else if (r.mismatch) { patch.code = 'pr_identity_mismatch'; } else if (r.pr === '' && hadPush && r.pushed !== null) {
        state = 'PARTIAL'; patch.receipts = { ...e.receipts, push: e.receipts?.push || pushReceipt }; patch.phase = 'pushed';
      } else if (r.pr === '' && r.pushed === false && !e.receipts?.push) state = 'NOT_APPLIED';
    } else if (e.action === 'discard') {
      state = run?.worktreePath && fs.existsSync(run.worktreePath) ? 'NOT_APPLIED' : 'CONFIRMED';
    }
    if (state === 'UNKNOWN') {
      if (patch.code && patch.code !== e.code) { try { this.settle(task, e, 'UNKNOWN', { code: patch.code, facts }); } catch { /* chỉ là ghi chú */ } }
      return { state, changed: false, facts, code: patch.code || null };
    }
    let ok = false;
    try { ok = this.settle(task, e, 'UNKNOWN', { ...patch, state, reconciledAt: T.nowIso(), facts, projected: false }); } catch (err) { return { state: e.state, changed: false, facts, code: 'ledger_write_failed', error: err.message }; }
    return { state: ok ? state : e.state, changed: ok, facts };
  }
}

module.exports = { EffectBroker, LOCKING, TERMINAL_EFFECT, BOOT, payloadHash };
