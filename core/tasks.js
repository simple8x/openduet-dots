'use strict';
// Task (Duet Tasks; Dots "take a project and run with it"): đơn vị công việc người dùng theo dõi.
// Trạng thái: proposed (gợi ý, chưa chạy) | working | needs_you (một câu hỏi kèm đề xuất) | stopped | done.
const crypto = require('crypto');
const { scrubSecrets } = require('../redact');

// v5.4: queued = việc con chờ việc nó phụ thuộc. Kết cục (outcome) tách khỏi trạng thái: done | failed | cancelled | blocked | unknown.
const STATES = ['proposed', 'queued', 'working', 'needs_you', 'stopped', 'done'];
const KINDS = ['work', 'fix', 'ask', 'research', 'goal'];
const OUTCOMES = ['done', 'failed', 'cancelled', 'blocked', 'unknown', 'partial']; // v5.4.5 partial: đã có một phần tác động (vd đã push, chưa có PR)
// v5.4: ci = việc tự sửa lỗi CI khi bạn đã cấp quyền cho repo (ciAutofix). Như schedule: chỉ làm việc đảo ngược được.
const ORIGINS = ['user', 'schedule', 'checkin', 'ci'];

const newId = (p) => `${p}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
const nowIso = () => new Date().toISOString();
const oneLine = (t, max) => { const s = String(t ?? '').replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 3)}...` : s; };

function newTask({ objective, kind = 'work', repoId, baseBranch = null, origin = 'user', state = 'working', parentId = null, proposalKey = null, title = '' }) {
  if (!KINDS.includes(kind)) throw Object.assign(new Error('Loại việc không hợp lệ.'), { status: 400 });
  if (!ORIGINS.includes(origin)) throw Object.assign(new Error('Nguồn việc không hợp lệ.'), { status: 400 });
  const obj = String(objective || '').trim();
  if (!obj) throw Object.assign(new Error('Mục tiêu trống.'), { status: 400 });
  const at = nowIso();
  return {
    id: newId('task'), title: oneLine(title || obj, 72), objective: obj, kind, repoId, baseBranch, origin, state,
    question: null, blocked: null, steps: [], updates: [], answer: '', result: '', evidence: null,
    parentId, proposalKey, createdAt: at, updatedAt: at, finishedAt: null, run: null, outcome: null, spec: null, deps: [], attempts: [],
  };
}

function addUpdate(task, text) {
  task.updates.push({ at: nowIso(), text: oneLine(text, 200) });
  task.updatedAt = nowIso();
}

// Map trạng thái run của engine v4 sang trạng thái task.
function stateOfRun(status) {
  if (['pending_start', 'planning', 'running'].includes(status)) return 'working';
  if (['pending_plan_approval', 'await_merge', 'failed'].includes(status)) return 'needs_you';
  if (status === 'stopped') return 'stopped';
  return 'done'; // done | merged | rejected
}

// Đề xuất chỉ dựa trên sự thật đo được (test có chạy không, review có lỗi không, có phải mô phỏng không),
// không suy từ lời của agent.
// v5.4.1 (bằng chứng bất biến): bằng chứng được niêm phong lúc tạo: id = sha256 của nội dung chuẩn hoá (khoá sắp xếp,
// đúng như sau một vòng JSON nên còn khớp sau khi lưu/đọc lại state). Trong bộ nhớ là đối tượng đóng băng. Câu hỏi merge
// ghi evidenceId; merge/PR chỉ chạy khi bằng chứng hiện tại còn nguyên vẹn VÀ đúng là bằng chứng lúc hỏi.
const canon = (x) => (Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x);
const evidenceHash = (ev) => { const { id, ...rest } = ev; void id; return crypto.createHash('sha256').update(JSON.stringify(canon(JSON.parse(JSON.stringify(rest))))).digest('hex'); };
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };
function sealEvidence(content) {
  const plain = JSON.parse(JSON.stringify(content));
  delete plain.id;
  return deepFreeze({ ...plain, id: evidenceHash(plain) });
}
function evidenceIntact(ev) { return Boolean(ev && typeof ev.id === 'string' && ev.id === evidenceHash(ev)); }

// v5.4 (hợp đồng bằng chứng): bằng chứng chặn merge/PR khi reviewer REJECT, hoặc test/review không gắn với đúng tree hiện
// tại (test chạy trên tree khác tree được review, hay commit gốc đã khác). Trả { code, why } hoặc null.
function evidenceBlock(run) {
  const ev = run.evidence;
  const none = (why) => ({ code: 'no_evidence', why });
  // v5.4.3 (bằng chứng bắt buộc): không có bằng chứng đủ thì KHÔNG có Merge/PR (kể cả bằng chứng cũ trước v5.4).
  if (!ev || !('verdict' in ev)) return none('Chưa có bằng chứng test và review cho nội dung này; cần test và review lại.');
  if (!evidenceIntact(ev)) return { code: 'stale_evidence', why: 'Bằng chứng đã bị sửa sau khi tạo (mã băm không khớp); cần test và review lại.' };
  if (ev.verdict === 'REJECT') return { code: 'review_rejected', why: `Reviewer độc lập trả REJECT${ev.reasons?.length ? ` (${ev.reasons.join('; ')})` : ''}.` };
  // v5.4.1 (audit P1): UNKNOWN (reviewer không kết luận, kết luận không ở dòng cuối, review lỗi, tree đổi) không có Merge/PR.
  if (ev.verdict !== 'ACCEPT') return { code: 'review_unknown', why: `Reviewer độc lập chưa kết luận ACCEPT (UNKNOWN${ev.reasons?.length ? `: ${ev.reasons.join('; ')}` : ''}).` };
  const t = ev.test;
  if (ev.mock || !ev.tested || !t) return none('Chưa có kết quả test thật (repo chưa có lệnh test, hoặc chạy mô phỏng).');
  if (!t.command || t.exit !== 0) return none('Kết quả test không đủ (thiếu lệnh hoặc không thoát 0).');
  if (t.readOnly !== true) return none('Test không chạy trên nguồn chỉ đọc được cưỡng chế (cần sandbox), nên không chứng minh được nguồn đã test.');
  // v5.4.4 (GAP-P1): cấu hình thực thi do harness đo phải có trong bằng chứng (sandbox chạy, hồ sơ, mã băm cấu hình test).
  if (!t.sandbox || t.sandbox.active !== true || !t.sandbox.profile || !t.config) return none('Bằng chứng test thiếu cấu hình thực thi do harness đo (sandbox, hồ sơ, cấu hình test).');
  if (!t.tree || !t.base || !t.commit) return none('Bằng chứng test thiếu cây, commit gốc hoặc commit đã test (test đã làm đổi nguồn, hay không dựng được snapshot).');
  // Legacy evidence omits the actual reviewer dependency snapshot hash. Do
  // not migrate by copying the test hash: only a new real review can measure it.
  if (ev.reviewReadOnly !== true || !ev.reviewConfig) return none('Bằng chứng review thiếu snapshot chỉ đọc hoặc mã băm cấu hình đã review; cần test và review lại.');
  if (ev.reviewConfig !== t.config) return { code: 'stale_evidence', why: 'Snapshot cấu hình/deps đã review khác snapshot đã test.' };
  if (t.tree !== run.reviewedTree || t.base !== (run.baseSha || null)) return { code: 'stale_evidence', why: 'Kết quả test không gắn với đúng nội dung được review (tree hoặc commit gốc khác).' };
  // v5.4.4: bằng chứng review gắn đúng hợp đồng nghiệm thu đã chốt lúc tạo run (run cũ không có hợp đồng: bỏ qua kiểm này).
  if (run.contract && (!contractIntact(run.contract) || ev.contract !== run.contract.hash)) return { code: 'stale_evidence', why: 'Hợp đồng nghiệm thu đã đổi sau khi chốt, hoặc review không chấm theo hợp đồng đó.' };
  if (!ev.commit || ev.commit !== t.commit || (run.reviewedCommit || null) !== ev.commit) return { code: 'stale_evidence', why: 'Commit đã test, commit đã review và commit đã pin không trùng nhau.' };
  return null;
}
// Bằng chứng đủ cho luật TỰ merge: test thật thoát 0 trên đúng tree được review, reviewer ACCEPT, không mô phỏng.
// REJECT, UNKNOWN, mô phỏng hay chỉ "exit 0" của bước review đều KHÔNG đủ.
function autoEvidenceOk(run) {
  const ev = run.evidence;
  return Boolean(ev && !ev.mock && ev.tested && ev.verdict === 'ACCEPT' && run.reviewedTree && ev.reviewTree === run.reviewedTree && ev.test && ev.test.exit === 0 && ev.test.command && !evidenceBlock(run));
}

function mergeQuestion(run, { stale = false } = {}) {
  const ev = run.evidence || {};
  const blocked = stale ? null : evidenceBlock(run);
  if (blocked) {
    return {
      kind: 'merge', text: `Nhánh ${run.branchName}: ${blocked.why}`,
      options: [
        { id: 'revise', label: 'Sửa tiếp', detail: 'Bạn ghi thêm hướng dẫn, agent sửa, test và review lại.' },
        { id: 'retry', label: 'Test và review lại', detail: 'Chạy lại test và review trên đúng nội dung hiện tại.' },
        { id: 'discard', label: 'Huỷ nhánh', detail: 'Xoá nhánh và mọi thay đổi. Không hoàn tác được.' },
      ],
      recommend: blocked.code === 'review_rejected' ? 'revise' : 'retry', why: 'Không merge hay tạo PR khi bằng chứng không đạt.', tree: run.reviewedTree || null, evidenceBlock: blocked.code,
    };
  }
  if (stale) {
    const moved = stale === 'target';
    return {
      kind: 'merge', text: moved ? `Nhánh đích ${run.baseBranch || ''} đã có thay đổi mới sau khi review nhánh ${run.branchName}.` : `Nhánh ${run.branchName} đã đổi sau khi test và review.`,
      options: [
        { id: 'retry', label: 'Test và review lại', detail: 'Agent chạy lại, test và review đúng nội dung và nhánh đích hiện tại rồi hỏi bạn lại.' },
        { id: 'revise', label: 'Sửa tiếp', detail: 'Agent test và review lại đúng nội dung hiện tại.' },
        { id: 'discard', label: 'Huỷ nhánh', detail: 'Xoá nhánh và mọi thay đổi. Không hoàn tác được.' },
      ],
      recommend: 'retry', why: moved ? 'Kết quả merge vào nhánh đích hiện tại chưa được test và review.' : 'Nội dung bạn định merge không còn là nội dung đã được test và review.', tree: null,
    };
  }
  const options = [
    { id: 'merge', label: 'Merge', detail: `Gộp nhánh vào ${run.baseBranch || 'nhánh hiện tại'} trên máy này.` },
    ...(run.baseBranch ? [{ id: 'pr', label: 'Tạo PR', detail: 'Push nhánh lên remote và mở PR. Ra ngoài máy.' }] : []),
    { id: 'revise', label: 'Sửa tiếp', detail: 'Bạn ghi thêm hướng dẫn, agent làm tiếp, test và review lại.' },
    { id: 'discard', label: 'Huỷ nhánh', detail: 'Xoá nhánh và mọi thay đổi. Không hoàn tác được.' },
  ];
  let recommend = null;
  let why;
  if (!run.reviewedTree) { recommend = 'revise'; why = 'Không tính được vân tay nhánh sau review nên không merge được; chạy tiếp để review lại.'; }
  else if (ev.mock) { recommend = 'discard'; why = 'Đây là lần chạy mô phỏng (chưa có agent thật), nhánh không có code thật.'; }
  else if (!ev.reviewOk) { recommend = 'revise'; why = 'Bước review bị lỗi nên chưa có ý kiến review.'; }
  else if (ev.tested) { recommend = 'merge'; why = 'Test xanh và review đã chạy xong trên đúng nội dung này.'; }
  else why = 'Repo chưa có lệnh test nên mình không có bằng chứng code chạy đúng. Bạn xem diff rồi chọn.';
  return { kind: 'merge', text: `Nhánh ${run.branchName} đã xong. Bạn muốn làm gì?`, options, recommend, why, tree: run.reviewedTree || null };
}

function planQuestion(run, gateCode, isolated) {
  const n = run.steps.filter((s) => s.role === 'coder').length;
  const inPlace = !isolated;
  const why = gateCode === 'unattended' ? 'Việc chạy theo lịch: mình đã lập kế hoạch nhưng không tự sửa khi bạn vắng.'
    : gateCode === 'rule_ask' ? 'Theo luật của bạn, loại việc này phải hỏi trước.'
      : inPlace ? 'Repo không có nhánh cô lập nên việc này sẽ sửa thẳng thư mục.' : 'Loại việc này mặc định hỏi trước.';
  return {
    kind: 'plan', text: `Kế hoạch ${n} bước cho "${oneLine(run.title, 60)}". Bắt đầu chứ?`,
    options: [
      { id: 'approve', label: 'Bắt đầu', detail: inPlace ? 'Agent sửa thẳng thư mục repo.' : 'Agent làm trong nhánh cô lập.' },
      { id: 'revise', label: 'Sửa kế hoạch', detail: 'Bạn ghi hướng dẫn, agent lập lại kế hoạch.' },
      { id: 'cancel', label: 'Huỷ', detail: 'Không làm việc này.' },
    ],
    recommend: 'approve', why, tree: null,
  };
}

function failedQuestion(run) {
  const options = [
    { id: 'retry', label: 'Chạy lại', detail: 'Giữ kế hoạch và các bước đã xong, chạy tiếp phần lỗi.' },
    { id: 'revise', label: 'Thêm hướng dẫn', detail: 'Bạn ghi hướng dẫn rồi agent chạy tiếp.' },
    run.worktreePath ? { id: 'discard', label: 'Huỷ nhánh', detail: 'Xoá nhánh và mọi thay đổi.' } : { id: 'close', label: 'Đóng việc', detail: 'Dừng ở đây.' },
  ];
  const noProgress = Boolean(run.noProgress);
  return {
    kind: 'failed', text: `Việc gặp lỗi: ${oneLine(scrubSecrets(run.summary || ''), 160)}`, options,
    recommend: noProgress ? 'revise' : 'retry',
    why: noProgress ? 'Agent sửa lỗi nhưng không thay đổi được file nào; cần bạn thêm hướng dẫn.' : 'Lỗi có thể chỉ tạm thời; chạy lại giữ nguyên phần đã xong.',
    tree: null,
  };
}

function setQuestion(task, q) {
  task.question = { id: newId('q'), at: nowIso(), ...q };
  task.state = 'needs_you';
  task.updatedAt = nowIso();
  return task.question;
}

// Bản gửi ra trình duyệt: bỏ đối tượng run nội bộ, lọc bí mật trong mọi chuỗi do agent sinh ra.
// v5.4.4 (GAP-S1): MỘT trạng thái vòng đời, suy ra từ các trường sẵn có (không lưu riêng, nên không lệch nhau). Chuyển trạng thái
// do harness đo (bằng chứng, sổ hiệu ứng), không do lời agent. Thứ tự kiểm = độ ưu tiên (trạng thái khoá đứng trước).
// v5.4.6: lịch sử tác động của một việc, từ MỌI mục sổ (không chỉ mục cuối): đã push (receipt), đã có PR, đã merge, đã dọn
// nhánh cục bộ. Tiếp tục/huỷ/tổng hợp mục tiêu dựa vào đây để không che tác động đã xảy ra.
function effectHistory(t) {
  const list = Array.isArray(t?.effects) && t.effects.length ? t.effects : (t?.effect ? [t.effect] : []);
  const h = { pushed: null, pr: null, merged: null, discarded: false };
  for (const e of list) {
    if (!e) continue;
    if (e.receipts?.push && !e.receipts.push.carried) h.pushed = e.receipts.push;
    if (e.receipts?.push?.carried && !h.pushed) h.pushed = e.receipts.push;
    if (e.action === 'pr' && e.state === 'CONFIRMED') h.pr = e.receipts?.pr || { url: e.result?.url || null };
    if (e.action === 'merge' && e.state === 'CONFIRMED') h.merged = e.result || { commit: null };
    if (e.action === 'discard' && e.state === 'CONFIRMED') h.discarded = true;
  }
  h.partial = Boolean(h.pushed && !h.pr && !h.merged);
  h.happened = Boolean(h.pushed || h.pr || h.merged);
  return h;
}

const LIFECYCLE = ['QUEUED', 'WORKING', 'PAUSED', 'NEEDS_INPUT', 'VERIFIED', 'AWAITING_APPROVAL', 'DISPATCHED', 'CONFIRMED', 'PARTIAL', 'UNKNOWN', 'CANCEL_REQUESTED', 'CANCELLED', 'FAILED', 'BLOCKED', 'DONE'];
function lifecycleOf(t, { paused = false } = {}) {
  const e = t.effect;
  if (t.cancel === 'CANCEL_REQUESTED') return 'CANCEL_REQUESTED';
  if (e?.state === 'DISPATCHED') return 'DISPATCHED';
  if (e?.state === 'UNKNOWN' || t.outcome === 'unknown') return 'UNKNOWN';
  if (e?.state === 'PARTIAL' || t.outcome === 'partial' || (effectHistory(t).partial && e?.state !== 'CONFIRMED')) return 'PARTIAL'; // đã push, chưa có PR (theo lịch sử receipt): không bao giờ là chưa tác dụng
  if (e?.state === 'CONFIRMED' && t.state === 'done') return 'CONFIRMED';
  if (t.cancel === 'CANCELLED' || t.outcome === 'cancelled') return 'CANCELLED';
  if (t.state === 'done') return t.outcome === 'failed' ? 'FAILED' : 'DONE';
  if (t.outcome === 'failed' || t.run?.status === 'failed') return 'FAILED';
  if (t.state === 'stopped') return t.outcome === 'blocked' || t.blocked?.code ? 'BLOCKED' : 'PAUSED';
  if (paused && ['working', 'queued'].includes(t.state)) return 'PAUSED';
  if (t.run?.status === 'await_merge') {
    if (evidenceBlock(t.run)) return 'NEEDS_INPUT'; // chưa đủ bằng chứng: không phải đã xác minh
    return t.state === 'needs_you' && t.question?.kind === 'merge' ? 'AWAITING_APPROVAL' : 'VERIFIED';
  }
  if (t.state === 'needs_you') return 'NEEDS_INPUT';
  if (['queued', 'proposed'].includes(t.state)) return 'QUEUED';
  return 'WORKING';
}

// v5.4.4 (GAP-A1, hợp đồng nghiệm thu): chốt TRƯỚC khi viết code (lúc tạo run), không đổi trong suốt run. Reviewer chấm
// đúng các tiêu chí này; bằng chứng review gắn mã băm hợp đồng; hợp đồng đổi (hay bị sửa) thì bằng chứng không còn dùng được.
function contractOf(spec) {
  const criteria = (spec?.criteria || []).map((x) => oneLine(x, 300));
  const constraints = (spec?.constraints || []).map((x) => oneLine(x, 300));
  const hash = crypto.createHash('sha256').update(JSON.stringify({ criteria, constraints })).digest('hex');
  return { criteria, constraints, hash };
}
const contractIntact = (c) => Boolean(c) && contractOf(c).hash === c.hash;

const publicEffect = (e) => (e ? { id: e.id, action: e.action, by: e.by, state: e.state, phase: e.phase || null, code: e.code || null, at: e.at, endedAt: e.endedAt || null, reconciledAt: e.reconciledAt || null } : null);
function publicTask(t) {
  const { run, ...rest } = t;
  return {
    ...rest,
    lifecycle: lifecycleOf(t),
    effect: publicEffect(rest.effect),
    effects: (rest.effects || []).map(publicEffect),
    answer: scrubSecrets(rest.answer || ''),
    result: scrubSecrets(rest.result || ''),
    question: rest.question ? { ...rest.question, text: scrubSecrets(rest.question.text), tree: undefined, targetHead: undefined, binding: undefined, hasTree: Boolean(rest.question.tree) } : null,
    branch: run?.branchName || null,
    hasDiff: Boolean(run?.diffPreview),
    diffStat: run?.diffStat || '',
  };
}

// Brief (Duet morning brief): tính cục bộ, không gọi model.
function brief(tasks, { since = null, usage = null } = {}) {
  const needs = tasks.filter((t) => t.state === 'needs_you');
  const working = tasks.filter((t) => t.state === 'working');
  const proposed = tasks.filter((t) => t.state === 'proposed');
  const doneSince = tasks.filter((t) => t.state === 'done' && (!since || (t.finishedAt && t.finishedAt > since)));
  const lines = [];
  lines.push(needs.length ? `${needs.length} việc cần bạn.` : 'Không có việc nào cần bạn.');
  needs.forEach((t, i) => {
    const rec = t.question?.recommend ? t.question.options.find((o) => o.id === t.question.recommend)?.label : null;
    lines.push(`${i + 1}. ${t.title}: ${t.question?.text || ''}${rec ? ` Đề xuất: ${rec}.` : ''}`);
  });
  if (working.length) lines.push(`Đang làm: ${working.map((t) => t.title).join('; ')}.`);
  if (doneSince.length) lines.push(`Đã xong${since ? ' từ lần trước' : ''}: ${doneSince.map((t) => t.title).join('; ')}.`);
  if (proposed.length) lines.push(`${proposed.length} gợi ý mới đang chờ bạn nhận hoặc bỏ.`);
  if (usage && Object.keys(usage.repos || {}).length) lines.push(`Token API hôm nay: ${Object.values(usage.repos).reduce((a, b) => a + b, 0)}.`);
  return lines.join('\n');
}

module.exports = { STATES, OUTCOMES, KINDS, ORIGINS, newId, nowIso, newTask, addUpdate, stateOfRun, mergeQuestion, evidenceBlock, sealEvidence, evidenceIntact, autoEvidenceOk, planQuestion, failedQuestion, setQuestion, publicTask, lifecycleOf, LIFECYCLE, effectHistory, contractOf, contractIntact, brief, oneLine };
