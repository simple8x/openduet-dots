'use strict';
// v5.4 (Dots "take a project and run with it"): mục tiêu nhiều việc con, có phụ thuộc, tiếp tục bền qua khởi động lại.
// - Việc cha (kind goal) không tự chạy code; việc con là việc thường, đi qua Worker và Gate như mọi việc.
// - Việc con chờ phụ thuộc ở trạng thái queued. Phụ thuộc chỉ thoả khi việc kia có kết cục done (không phải failed,
//   cancelled, blocked hay unknown). Việc con đang chờ bạn duyệt KHÔNG chặn việc con độc lập khác.
// - Ngân sách (số lần chạy tối đa của cả mục tiêu) chỉ khi bạn ghi rõ; không có số mặc định.
// - Khởi động lại: việc queued được đánh giá lại; việc đang chạy đã được Worker.recover dừng (không tự chạy lại) và
//   việc có kết quả không xác định (unknown) không bao giờ được coi là xong.
// v5.4.1 (audit P0/P1):
// - Mọi đường khởi chạy agent của việc con (start, Chạy tiếp, retry, sửa tiếp, duyệt kế hoạch) đi qua gate(): phụ thuộc,
//   ngân sách và việc cha đã dừng được kiểm ở Worker, không chỉ ở tick(). Gọi Resume trực tiếp không lách được.
// - Phụ thuộc là chuyển giao artifact, không chỉ trạng thái: việc sửa code chỉ thoả khi có commit (merge hoặc nhánh PR) đã
//   nằm trong nhánh gốc hiện tại (git merge-base --is-ancestor). PR chưa vào nhánh gốc: việc sau chờ (queued). Xong mà
//   không có artifact: chặn. Việc chỉ đọc (ask/research) thoả khi kết cục done.
const T = require('./tasks');
const TS = require('./taskspec');

const TERMINAL = (t) => t.state === 'done' || (t.state === 'stopped' && Boolean(t.outcome));
// v5.4.5: việc con có tác động chưa có kết quả cuối (đang chạy, không rõ, hoặc đã yêu cầu huỷ mà chưa biết kết quả).
const EFFECT_PENDING = (t) => t.cancel === 'CANCEL_REQUESTED' || Boolean(t.effectInFlight) || Boolean(t.effect && ['DISPATCHED', 'UNKNOWN'].includes(t.effect.state));
// Việc con đã có tác động thật (merge/PR đã xác nhận, hoặc đã push một phần).
// v5.4.6: theo LỊCH SỬ receipt của mọi mục sổ (đã push / PR / merge), không chỉ mục cuối (vd huỷ nhánh cục bộ sau khi đã push).
const EFFECT_HAPPENED = (t) => T.effectHistory(t).happened || Boolean(t.effect && ['CONFIRMED', 'PARTIAL'].includes(t.effect.state) && t.effect.action !== 'discard') || t.outcome === 'partial';
// Mục tiêu đã đóng nhưng kết quả chưa cuối (còn việc con chờ kết quả tác động): vẫn phải tính lại khi việc con xong.
const NEEDS_FINAL = (p) => p.closed && (p.state === 'working' || p.cancel === 'CANCEL_REQUESTED' || p.outcome === 'unknown');

class Goals {
  constructor({ getTasks, getTask, worker, onChange, journal, git = null }) {
    Object.assign(this, { getTasks, getTask, worker, onChange, journal, git });
    this.ticking = false;
  }

  // parent: việc cha đã tạo (kind goal). children: [{ text, deps: [chỉ số] }]. make(child) tạo một việc con (đã lưu).
  plan(parent, children, make) {
    const ids = [];
    children.forEach((c, i) => {
      // v5.4.2: việc con chỉ sửa code khi việc cha là mục tiêu sửa (bạn gõ /work kèm danh sách) và dòng đó không tự
      // khai báo chỉ đọc (?…, /ask, /research). Mục tiêu /goal: mọi việc con chỉ đọc. Không đoán từ lời.
      const cls = TS.classify(c.text);
      const intent = cls.explicit ? (cls.edit ? (cls.intent === 'fix' ? 'fix' : 'work') : (cls.intent === 'research' ? 'research' : 'read')) : (parent.goalEdit === true ? 'work' : 'read');
      const kind = TS.KIND_OF[intent] || 'ask';
      const child = make({ objective: cls.explicit ? cls.text : c.text, kind, parentId: parent.id, state: 'queued', title: `${i + 1}. ${c.text}` });
      child.spec = TS.buildSpec({ text: c.text, intent, repoId: parent.repoId, edit: kind === 'work' || kind === 'fix' });
      // Quyền sửa của việc con: chỉ kế thừa từ quyền của việc cha (lệnh /work của bạn) hoặc lệnh rõ trên chính dòng đó.
      // v5.4.3 (quyền trần): quyền của việc con chỉ từ quyền thật của việc cha; dòng /work dưới mục tiêu chỉ đọc không có quyền
      // (Worker chặn authority_ceiling khi chạy: fail closed, bạn thấy lý do).
      if (kind === 'work' || kind === 'fix') child.grant = parent.grant?.edit === true && parent.denyWrite !== true ? { ...parent.grant, via: parent.id } : null;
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
      for (const parent of this.getTasks().filter((t) => t.kind === 'goal' && !t.closed && (!TERMINAL(t) || this.childrenOf(t).some((c) => !TERMINAL(c))))) this.step(parent);
      // v5.4.5 (RV-5): mục tiêu đã dừng không khởi chạy gì nữa, nhưng vẫn tổng hợp lại khi việc con có kết quả tác động cuối.
      for (const parent of this.getTasks().filter((t) => t.kind === 'goal' && NEEDS_FINAL(t))) this.aggregate(parent, this.childrenOf(parent));
    } finally { this.ticking = false; }
  }

  // Phụ thuộc d của việc c: null nếu thoả; { wait|block, code, reason } nếu chưa.
  depState(d) {
    if (!d) return { block: true, code: 'dependency_not_done', reason: 'Việc phụ thuộc đã mất.' };
    if (TERMINAL(d) && d.outcome !== 'done') return { block: true, code: 'dependency_not_done', reason: `Việc phụ thuộc "${d.title}" không xong (${d.outcome}).` };
    if (!(d.state === 'done' && d.outcome === 'done')) return { wait: true, code: 'dependency_pending', reason: `Chờ việc "${d.title}".` };
    if (d.kind === 'ask' || d.kind === 'research') return null; // chỉ đọc: không có thay đổi code để chuyển giao
    const a = d.artifact;
    if (!a || !a.sha || !['merge', 'pr'].includes(a.kind)) return { block: true, code: 'dependency_artifact_missing', reason: `Việc "${d.title}" xong nhưng không có commit nào để việc sau dựa vào (không merge, không PR).` };
    const repo = this.worker.getRepo(d.repoId);
    const base = a.baseBranch || d.baseBranch;
    const head = repo && base && this.git ? this.git.headOf(repo.cwd, base) : null;
    if (!head || !this.git.isAncestor(repo.cwd, a.sha, head)) return { wait: true, code: 'dependency_artifact_pending', reason: `Thay đổi của "${d.title}" (${a.kind === 'pr' ? 'PR' : 'merge'} ${String(a.sha).slice(0, 12)}) chưa có trong nhánh ${base || '?'}; chờ nó vào nhánh gốc.` };
    return null;
  }

  // Cổng chung cho mọi lần khởi chạy agent của việc con. phase: start | resume | approve. null = được chạy.
  gate(task, phase) {
    const parent = task.parentId ? this.getTask(task.parentId) : null;
    if (!parent || parent.kind !== 'goal') return null;
    if (parent.closed) return { code: 'goal_closed', reason: 'Mục tiêu đã dừng hoặc đã đóng; không chạy việc con nào nữa.' };
    for (const id of task.deps || []) { const st = this.depState(this.getTask(id)); if (st) return st; }
    if (phase !== 'approve' && this.budgetLeft(parent) <= 0) return { block: true, code: 'budget_exhausted', reason: 'Hết ngân sách số lần chạy bạn đặt cho mục tiêu.' };
    return null;
  }

  // Dừng mục tiêu: việc con đang chờ bị huỷ, việc đang chạy được dừng; sau đó không việc con nào khởi chạy được.
  stop(parent) {
    parent.closed = true;
    for (const c of this.childrenOf(parent)) {
      // v5.4.4: tác động (merge/PR) đang chạy hay chưa rõ kết quả: chỉ YÊU CẦU huỷ (CANCEL_REQUESTED). Kết quả cuối theo sổ
      // hiệu ứng: chưa xảy ra -> CANCELLED; đã xảy ra -> giữ kết quả thật; không rõ -> UNKNOWN chờ đối soát.
      if (EFFECT_PENDING(c)) {
        c.cancel = 'CANCEL_REQUESTED';
        T.addUpdate(c, 'Mục tiêu đã dừng: đã yêu cầu huỷ; tác động đang chạy, chờ kết quả thật trước khi báo.');
        this.onChange(c);
        continue;
      }
      if (TERMINAL(c)) continue;
      // v5.4.5: đã push (PARTIAL), đang chờ duyệt tạo PR: dừng không làm tiếp, nhưng giữ sự thật là đã có tác động.
      if (T.effectHistory(c).partial) {
        Object.assign(c, { state: 'done', outcome: 'partial', cancel: 'CANCEL_TOO_LATE', question: null, finishedAt: c.finishedAt || T.nowIso(), result: 'Đã push nhánh lên remote trước khi mục tiêu dừng; không tạo PR.' });
        T.addUpdate(c, c.result);
        this.onChange(c);
        continue;
      }
      if (c.autoPending) c.autoPending = false; // tự merge chưa dispatch: huỷ được ngay
      if (c.state === 'working') this.worker.stop(c);
      Object.assign(c, { state: c.state === 'working' ? c.state : 'done', outcome: 'cancelled', cancel: 'CANCELLED', question: null, finishedAt: c.finishedAt || T.nowIso() });
      if (c.state === 'working') c.state = 'stopped';
      T.addUpdate(c, 'Mục tiêu đã dừng: huỷ việc con này.');
      this.onChange(c);
    }
    this.journal?.append({ type: 'goal', taskId: parent.id, decision: 'stopped' });
    this.aggregate(parent, this.childrenOf(parent));
  }

  step(parent) {
    if (this.worker.isPaused() || parent.closed) return;
    const kids = this.childrenOf(parent);
    for (const c of kids.filter((k) => k.state === 'queued')) {
      const g = this.gate(c, 'start');
      if (g && g.wait) {
        if (c.waiting?.code !== g.code) { c.waiting = { code: g.code, reason: g.reason }; this.onChange(c); }
        continue;
      }
      if (g) {
        Object.assign(c, { state: 'stopped', outcome: 'blocked', waiting: null, blocked: { code: g.code, reason: g.reason } });
        T.addUpdate(c, `Dừng: ${g.reason}`);
        this.onChange(c);
        continue;
      }
      c.waiting = null;
      c.state = 'working';
      this.worker.start(c);
    }
    this.aggregate(parent, kids);
  }

  // v5.4.5 (RV-4/RV-5): tổng hợp theo trạng thái TÁC ĐỘNG thật của việc con, không chỉ theo cờ đã đóng:
  // - còn việc con chờ kết quả tác động (CANCEL_REQUESTED, DISPATCHED, UNKNOWN): cha KHÔNG CANCELLED; cha CANCEL_REQUESTED
  //   (khi đã dừng), kết cục unknown nếu có con không rõ, còn không thì đang chờ;
  // - mục tiêu đã dừng mà có con đã có tác động (CONFIRMED / PARTIAL): cha không báo "đã huỷ" che tác động đó;
  // - mục tiêu đã dừng vẫn được tính lại khi con xong (tick gọi lại), không kẹt "working".
  aggregate(parent, kids) {
    const before = `${parent.state}/${parent.outcome}/${parent.cancel || ''}`;
    const waiting = kids.filter((k) => k.state === 'needs_you');
    const pending = kids.filter(EFFECT_PENDING);
    const unknownKids = kids.filter((k) => k.outcome === 'unknown' || k.effect?.state === 'UNKNOWN');
    if (parent.closed && pending.length) {
      parent.cancel = 'CANCEL_REQUESTED';
      parent.outcome = unknownKids.length ? 'unknown' : null;
      parent.state = unknownKids.length ? 'stopped' : 'working';
      parent.blocked = { code: 'goal_cancel_pending', reason: `Mục tiêu đã dừng; ${pending.length} việc con có tác động chưa rõ kết quả cuối (${unknownKids.length ? 'cần đối soát' : 'đang chạy'}). Chưa báo đã huỷ.` };
      parent.finishedAt = null;
      parent.result = parent.blocked.reason;
      parent.waitingOn = waiting.map((k) => k.id);
    } else if (kids.length && kids.every(TERMINAL)) {
      const outs = kids.map((k) => k.outcome || 'unknown');
      const happened = kids.filter(EFFECT_HAPPENED);
      let outcome = outs.every((o) => o === 'done') ? 'done' : outs.includes('unknown') ? 'unknown' : outs.includes('failed') ? 'failed' : outs.includes('blocked') ? 'blocked' : outs.includes('partial') ? 'partial' : 'cancelled';
      if (parent.closed && !['done', 'unknown'].includes(outcome)) outcome = happened.length ? 'partial' : 'cancelled';
      parent.outcome = outcome;
      if (parent.closed) parent.cancel = happened.length ? 'CANCEL_TOO_LATE' : (outcome === 'done' ? 'CANCEL_TOO_LATE' : 'CANCELLED');
      parent.state = outcome === 'done' ? 'done' : 'stopped';
      const effects = happened.map((k) => { const h = T.effectHistory(k); return `"${k.title || k.objective || k.id}" (${h.merged ? 'đã merge' : h.pr ? 'đã tạo PR' : h.pushed ? `đã push, chưa có PR${h.discarded ? ', đã dọn nhánh cục bộ' : ''}` : 'đã thực hiện'})`; });
      const stoppedNote = !happened.length ? '' : parent.closed ? ` Mục tiêu đã dừng, nhưng ${happened.length} việc con đã có tác động trước khi dừng: ${effects.join(', ')}.` : ` Tác động đã có: ${effects.join(', ')}.`;
      parent.blocked = outcome === 'done' ? null : { code: `goal_${outcome}`, reason: `Mục tiêu chưa xong: ${outs.filter((o) => o !== 'done').length}/${kids.length} việc con không xong (${[...new Set(outs.filter((o) => o !== 'done'))].join(', ')}).${stoppedNote}` };
      parent.finishedAt = parent.finishedAt || T.nowIso();
      parent.result = outcome === 'done' ? `Xong ${kids.length}/${kids.length} việc con.${stoppedNote}` : parent.blocked.reason;
    } else {
      parent.state = 'working';
      parent.outcome = null;
      parent.blocked = null; parent.finishedAt = null;
      parent.waitingOn = waiting.map((k) => k.id);
    }
    if (`${parent.state}/${parent.outcome}/${parent.cancel || ''}` !== before) {
      T.addUpdate(parent, parent.state === 'working' && !parent.closed ? (waiting.length ? `${waiting.length} việc con chờ bạn; việc độc lập khác vẫn chạy.` : 'Đang làm các việc con.') : parent.result);
      this.journal?.append({ type: 'goal', taskId: parent.id, decision: parent.outcome || (parent.cancel === 'CANCEL_REQUESTED' ? 'cancel_requested' : 'working') });
      this.onChange(parent);
    }
  }
}

module.exports = { Goals, TERMINAL, EFFECT_PENDING, EFFECT_HAPPENED };
