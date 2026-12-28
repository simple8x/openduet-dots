'use strict';
// Hồi quy v5.4.4: tái hiện 5 probe của Dot audit 54cee33 bằng git THẬT (repo + bare remote cục bộ, gh giả, không gọi GitHub).
// Mỗi test đã chạy trên 54cee33 và FAIL vì đúng nguyên nhân (log trong CHANGES-v5.4.4.md).
//  P1 PR sai remote: duyệt với origin A, đổi origin sang B cùng base SHA -> không được push sang B (cũng không sang A).
//  P2 UNKNOWN chạy lại được: (a) tự merge gặp kết quả không rõ -> không hỏi Merge/PR mới; (b) Chạy tiếp không xoá UNKNOWN.
//  P3 Partial effect: push thật xong, gh lỗi -> không phải "lỗi thử lại được"; ghi nhận đã push, UNKNOWN tới khi đối soát.
//  P4 Dừng mục tiêu khi PR đang chạy -> CANCEL_REQUESTED, không CANCELLED; kết quả cuối theo tác động thật.
//  P5 (sổ hiệu ứng bền cho tự merge): crash giữa lúc tự merge -> khởi động lại không hỏi Merge lại, UNKNOWN tới khi đối soát.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const T = require('../core/tasks');
const { Worker } = require('../core/worker');
const { Goals } = require('../core/goals');
const G = require('../core/git');
const E = require('../orchestrator');
const { tmp, makeRepo, git } = require('../testlib/e2e');

// v5.4.5: gh giả và remote dùng chung testlib/ghfake.js. gh giả trả JSON cho pr view/list như gh thật; remote là URL dạng
// GitHub chuyển hướng sang bare cục bộ (url.insteadOf), vì PR giờ cần repo GitHub đích suy từ URL remote đã duyệt (trước đây
// remote là đường dẫn cục bộ: các test PR "không push" pass vì lý do khác, nay đo đúng đường push thật).
const GF = require('../testlib/ghfake');
const fakeGh = () => GF.fakeGh('od544-gh-');
const bare = (base) => GF.ghBare(base, git);
const remoteRef = (remote, ref) => { try { return git(GF.pathOf(remote), 'rev-parse', '--verify', '-q', ref); } catch { return null; } };

// Một việc /work đã test + review trên git thật, đang chờ bạn quyết Merge/PR.
function world({ engineWrap = (e) => e, rules = [{ class: 'shared', mode: 'allow' }], autoRule = false } = {}) {
  const repo = makeRepo();
  const runId = T.newId('run');
  const wt = E.createWorktree(repo, runId);
  fs.writeFileSync(path.join(wt.worktreePath, 'work.js'), 'module.exports = 1;\n');
  const run = { id: runId, repoCwd: repo, ...wt, title: 'việc thử', goal: 'việc thử', agents: { coder: 'codex', reviewer: 'codex' }, agentLabels: {}, models: {}, testCmd: 'true', maxRetries: 0, steps: [], notes: [], status: 'await_merge', useWorktree: true, summary: 'ok' };
  E.pinReviewed(run);
  run.evidence = T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'true', exit: 0, tree: run.reviewedTree, base: run.baseSha, commit: run.reviewedCommit, readOnly: true, sandbox: { active: true, profile: 'engine' }, config: E.testConfigDigest(run) }, reviewReadOnly: true, reviewConfig: E.testConfigDigest(run), reviewTree: run.reviewedTree, commit: run.reviewedCommit });
  const tasks = new Map();
  const repoCfg = { id: 'repo_a', name: 'a', cwd: repo, trust: 'trusted' };
  const task = Object.assign(T.newTask({ objective: 'việc thử', repoId: 'repo_a', baseBranch: 'main' }), { kind: 'work', state: 'working', repoCwd: repo, repoIdentity: G.identity(repo), grant: { edit: true, by: 'user_command' } });
  task.run = run; tasks.set(task.id, task);
  run.taskId = task.id;
  const box = {};
  const orch = new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate: (r) => box.worker && box.worker.sync(r), onStepOutput() {}, onNotify() {} });
  const counts = { merge: 0 };
  const engine = engineWrap({ isGitRepo: () => true, effectBinding: (r) => E.effectBinding(r), testConfigDigest: (r) => E.testConfigDigest(r), worktreeTree: (r) => E.worktreeTree(r), mergeRun: (r, b) => { counts.merge++; return E.mergeRun(r, b); }, cleanupWorktree: (r) => E.cleanupWorktree(r) });
  const store = { flushes: 0, snapshot: null };
  const persist = () => { store.flushes++; store.snapshot = JSON.parse(JSON.stringify([...tasks.values()])); };
  const allRules = autoRule ? [...rules, { class: 'shared', mode: 'allow', auto: true }] : rules;
  const worker = new Worker({ orchestrator: orch, engine, git: G, getRepo: () => repoCfg, getRules: () => allRules, getTask: (id) => tasks.get(id), journal: { append() {} }, onChange() {}, trustOk: () => true, persistApproval: persist });
  box.worker = worker;
  return { repo, run, task, tasks, worker, orch, counts, store, repoCfg };
}

test('v5.4.4 P1 (PR sai remote): duyệt PR với origin A, đổi origin sang B cùng commit gốc -> không push sang B, không push sang A, duyệt cũ hết hiệu lực', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world();
  const A = bare(w.repo); const B = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  const q = w.task.question;
  assert.ok(q.options.some((o) => o.id === 'pr'), 'có lựa chọn PR');
  git(w.repo, 'remote', 'set-url', 'origin', B); // cùng commit gốc trên B
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.notEqual(r.status, 200, `không được dùng duyệt cũ sau khi đổi remote (${r.body.code})`);
  assert.equal(remoteRef(B, `refs/heads/${w.run.branchName}`), null, 'không push gì sang B');
  assert.equal(remoteRef(A, `refs/heads/${w.run.branchName}`), null, 'không push gì sang A');
  assert.ok(!/pr create/.test(gh.calls()), 'không gọi gh pr create');
  // Đổi lại về A: phải hỏi lại (duyệt mới), không tự dùng duyệt cũ.
  if (w.task.question) assert.notEqual(w.task.question.id, q.id, 'câu hỏi mới');
});

test('v5.4.4 P1 (biên dispatch): remote đổi giữa lúc duyệt và lúc push -> engine từ chối trước khi push (gắn URL đã duyệt, không dùng tên origin)', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world();
  const A = bare(w.repo); const B = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  const binding = E.effectBinding ? E.effectBinding(w.run) : null;
  assert.ok(binding && binding.remote && binding.remote.display === A && binding.remote.destHash && binding.remote.repo === GF.slugOf(A), 'binding gắn đích push duy nhất của remote lúc duyệt (mã băm + dạng che) và repo GitHub đích');
  git(w.repo, 'remote', 'set-url', 'origin', B);
  await assert.rejects(() => w.orch.openPr(w.run, binding), (e) => e.code === 'stale_target' && e.applied === false);
  assert.equal(remoteRef(B, `refs/heads/${w.run.branchName}`), null);
  assert.equal(remoteRef(A, `refs/heads/${w.run.branchName}`), null);
});

test('v5.4.4 P2a + P5 (UNKNOWN khoá chạy lại, sổ bền cho tự merge): merge thật đã xảy ra nhưng kết quả mất -> UNKNOWN, không hỏi Merge/PR mới, không merge lần 2; đối soát đo repo thật -> CONFIRMED', async () => {
  const w = world({ autoRule: true, engineWrap: (e) => ({ ...e, mergeRun: async (r, b) => { await e.mergeRun(r, b); throw new Error('mất kết nối sau khi merge'); } }) });
  w.worker.onReviewed(w.task);
  for (let i = 0; i < 100 && w.task.autoPending; i++) await new Promise((r) => setTimeout(r, 10));
  for (let i = 0; i < 100 && !(w.task.effect && w.task.effect.state !== 'DISPATCHED'); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(w.counts.merge, 1, 'đã thử merge một lần');
  assert.ok(git(w.repo, 'merge-base', '--is-ancestor', w.run.reviewedCommit, 'main') === '', 'merge thật đã vào main');
  assert.equal(w.task.effect?.state, 'UNKNOWN', 'kết quả không rõ: UNKNOWN, không phải lỗi thử lại được');
  assert.ok(!w.task.question || !w.task.question.options.some((o) => ['merge', 'pr'].includes(o.id)), 'không hỏi Merge/PR mới');
  assert.equal(w.task.outcome, 'unknown');
  assert.ok(w.store.flushes >= 1 && w.store.snapshot.find((t) => t.id === w.task.id)?.effect, 'sổ hiệu ứng đã ghi bền TRƯỚC khi merge');
  // Không có đường nào chạy lại: Chạy tiếp, trả lời, tự merge lại.
  assert.throws(() => w.worker.resume(w.task), (e) => e.code === 'effect_unknown');
  w.worker.onReviewed(w.task); await new Promise((r) => setTimeout(r, 50));
  assert.equal(w.counts.merge, 1, 'không merge lần 2');
  // Đối soát: đo repo thật.
  const rec = await w.worker.reconcile(w.task);
  assert.equal(rec.state, 'CONFIRMED', JSON.stringify(rec));
  assert.equal(w.task.effect.state, 'CONFIRMED');
  assert.equal(w.task.artifact?.kind, 'merge');
});

test('v5.4.4 P2b (Chạy tiếp không xoá UNKNOWN): merge thủ công kết quả không rõ -> Chạy tiếp bị từ chối, outcome vẫn UNKNOWN, không câu hỏi mới', async () => {
  const w = world({ engineWrap: (e) => ({ ...e, mergeRun: () => { throw Object.assign(new Error('không xác nhận'), { code: 'merge_unknown' }); } }) });
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  assert.equal(r.status, 409);
  assert.equal(w.task.effect?.state, 'UNKNOWN');
  assert.throws(() => w.worker.resume(w.task), (e) => e.code === 'effect_unknown', 'Chạy tiếp không được xoá UNKNOWN');
  assert.equal(w.task.outcome, 'unknown');
  assert.equal(w.task.question, null);
  const r2 = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  assert.notEqual(r2.status, 200);
});

test('v5.4.4 P3 (partial effect): push thật thành công, gh lỗi -> không phải effect_failed hỏi lại; ghi nhận đã push, UNKNOWN; đối soát thấy PR -> CONFIRMED', async () => {
  const gh = fakeGh(); gh.mode('fail');
  const w = world();
  const A = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  assert.equal(remoteRef(A, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, `push thật đã xảy ra: ${JSON.stringify(r.body)} ${JSON.stringify(w.task.effect)}`);
  assert.notEqual(r.status, 200);
  assert.notEqual(r.body.code, 'effect_failed', 'không coi là lỗi thử lại được');
  assert.equal(w.task.effect?.state, 'UNKNOWN', 'đã push, PR chưa rõ: UNKNOWN');
  // v5.5: receipt push do broker ghi (sổ của broker) và trả về controller.
  assert.equal(w.task.effect?.receipts?.push?.sha, w.run.reviewedCommit, 'ghi nhận bước push đã xảy ra');
  assert.ok(!w.task.question || !w.task.question.options.some((o) => o.id === 'pr'), 'không hỏi PR lại');
  // Đối soát: gh (giả) cho biết PR đã tồn tại -> CONFIRMED (không tạo PR lần 2).
  gh.seed({ repo: GF.slugOf(A), base: 'main', head: w.run.branchName });
  const creates = (gh.calls().match(/pr create/g) || []).length;
  const rec = await w.worker.reconcile(w.task);
  assert.equal(rec.state, 'CONFIRMED', JSON.stringify(rec));
  assert.equal((gh.calls().match(/pr create/g) || []).length, creates, 'đối soát không tạo PR');
});

test('v5.4.4 P4 (dừng mục tiêu khi PR đang chạy): CANCEL_REQUESTED, không báo CANCELLED trước khi biết kết quả; PR xong -> kết quả theo tác động thật', async () => {
  const gh = fakeGh(); gh.mode('wait');
  const w = world();
  const A = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  const parent = Object.assign(T.newTask({ objective: 'mục tiêu', repoId: 'repo_a' }), { kind: 'goal', state: 'working', grant: { edit: true, by: 'user_command' }, children: [w.task.id] });
  w.task.parentId = parent.id; w.tasks.set(parent.id, parent);
  const goals = new Goals({ getTasks: () => [...w.tasks.values()], getTask: (id) => w.tasks.get(id), worker: w.worker, onChange() {}, journal: { append() {} } });
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const pending = w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  for (let i = 0; i < 400 && !gh.waiting(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(gh.waiting(), 'PR đang chạy (gh đang chờ)');
  let early;
  try {
    goals.stop(parent);
    early = { outcome: w.task.outcome, cancel: w.task.cancel };
  } finally { gh.go(); }
  const r = await pending;
  assert.notEqual(early.outcome, 'cancelled', 'chưa biết kết quả thì không báo đã huỷ');
  assert.equal(early.cancel, 'CANCEL_REQUESTED');
  assert.equal(r.status, 200, 'PR thật đã hoàn thành');
  assert.equal(w.task.effect?.state, 'CONFIRMED');
  assert.notEqual(w.task.outcome, 'cancelled', 'tác động đã xảy ra: không báo đã huỷ');
  assert.ok(['done', 'stopped'].includes(w.task.state));
});

test('v5.4.4 P5 (sổ bền, khởi động lại): crash khi hiệu ứng đang DISPATCHED (tự merge, không có câu hỏi) -> khởi động lại: UNKNOWN, không hỏi Merge, không tự merge', () => {
  const w = world();
  w.task.effect = { id: 'eff_1', action: 'merge', by: 'agent', state: 'DISPATCHED', at: T.nowIso() };
  w.task.autoPending = false; w.task.question = null;
  w.worker.recover([w.task]);
  // v5.5: khoá (DISPATCHED, chờ hỏi sổ broker), không suy từ PID controller.
  assert.ok(['DISPATCHED', 'UNKNOWN'].includes(w.task.effect.state)); assert.ok(w.worker.broker.locked(w.task));
  assert.equal(w.task.question, null, 'không hỏi Merge lại');
  assert.equal(w.task.outcome, 'unknown');
  assert.throws(() => w.worker.resume(w.task), (e) => e.code === 'effect_unknown');
});

test('v5.4.4 CAS ref nguyên tử (v5.5: trong broker): nhánh đích lệch commit gốc thì broker không đổi ref, không đổi worktree; đúng commit gốc thì merge 2 cha', async () => {
  const w = world();
  const before = git(w.repo, 'rev-parse', 'main');
  // Nhánh đích đi tiếp sau khi test (mô phỏng người khác commit): broker phải từ chối (NOT_APPLIED, applied=false).
  fs.writeFileSync(path.join(w.repo, 'b.txt'), 'b\n'); git(w.repo, 'add', '-A'); git(w.repo, 'commit', '-qm', 'khác');
  const moved = git(w.repo, 'rev-parse', 'main');
  await assert.rejects(() => E.mergeRun(w.run, E.effectBinding(w.run)), (e) => ['stale_base', 'cas_failed'].includes(e.code) && e.applied === false);
  assert.equal(git(w.repo, 'rev-parse', 'main'), moved, 'ref không đổi');
  assert.equal(git(w.repo, 'status', '--porcelain'), '', 'worktree không đổi');
  // Đưa main về commit gốc đã test: merge thành công, commit merge có cha 1 = commit gốc, cha 2 = commit đã pin.
  git(w.repo, 'reset', '-q', '--hard', before);
  const m = await E.mergeRun(w.run, E.effectBinding(w.run));
  assert.equal(git(w.repo, 'rev-parse', 'main'), m);
  assert.equal(git(w.repo, 'rev-parse', `${m}^1`), before);
  assert.equal(git(w.repo, 'rev-parse', `${m}^2`), w.run.reviewedCommit);
  assert.equal(git(w.repo, 'status', '--porcelain'), '', 'worktree đồng bộ với commit merge');
  assert.ok(fs.existsSync(path.join(w.repo, 'work.js')), 'file của run có trong repo gốc');
});

// ---------- 6 gap trong ARCHITECTURE-MAP-v5.4.3.md ----------
test('v5.4.4 GAP-S1 vòng đời: một trạng thái duy nhất suy ra từ sự thật đo được (không từ lời agent)', () => {
  const ev = T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 't', exit: 0, tree: 'TR', base: 'B', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TR', commit: 'C' });
  const run = (o = {}) => ({ status: 'await_merge', evidence: ev, reviewedTree: 'TR', reviewedCommit: 'C', baseSha: 'B', branchName: 'b', baseBranch: 'main', ...o });
  const cases = [
    [{ state: 'queued' }, 'QUEUED'],
    [{ state: 'working', run: { status: 'running' } }, 'WORKING'],
    [{ state: 'working' }, 'PAUSED', { paused: true }],
    [{ state: 'stopped' }, 'PAUSED'],
    [{ state: 'stopped', outcome: 'blocked', blocked: { code: 'authority_ceiling' } }, 'BLOCKED'],
    [{ state: 'working', run: run() }, 'VERIFIED'],
    [{ state: 'needs_you', question: { kind: 'merge' }, run: run() }, 'AWAITING_APPROVAL'],
    [{ state: 'needs_you', question: { kind: 'merge' }, run: run({ evidence: { tested: true, reviewOk: true } }) }, 'NEEDS_INPUT'], // agent nói xong nhưng thiếu bằng chứng
    [{ state: 'needs_you', question: { kind: 'merge' }, run: run(), effect: { state: 'DISPATCHED' } }, 'DISPATCHED'],
    [{ state: 'done', run: run({ status: 'merged' }), effect: { state: 'CONFIRMED' } }, 'CONFIRMED'],
    [{ state: 'stopped', outcome: 'unknown', effect: { state: 'UNKNOWN' } }, 'UNKNOWN'],
    [{ state: 'needs_you', cancel: 'CANCEL_REQUESTED', effect: { state: 'DISPATCHED' } }, 'CANCEL_REQUESTED'],
    [{ state: 'done', outcome: 'cancelled', cancel: 'CANCELLED' }, 'CANCELLED'],
    [{ state: 'needs_you', run: run({ status: 'failed' }) }, 'FAILED'],
    [{ state: 'done', outcome: 'done' }, 'DONE'],
  ];
  for (const [t, want, opt] of cases) assert.equal(T.lifecycleOf(t, opt), want, JSON.stringify(t));
  for (const [, want] of cases) assert.ok(T.LIFECYCLE.includes(want));
  assert.equal(T.publicTask({ id: 'x', state: 'stopped', outcome: 'unknown', effect: { id: 'e', state: 'UNKNOWN', binding: { remote: { display: 'secret' } } } }).effect.binding, undefined, 'API không lộ binding (URL remote)');
});

test('v5.4.4 GAP-A1 hợp đồng nghiệm thu: chốt trước khi code; review chấm từng tiêu chí; hợp đồng đổi sau đó thì không merge', () => {
  const c = T.contractOf({ criteria: ['API trả 200 cho /health', 'Không đổi schema DB'], constraints: ['Không thêm dependency'] });
  assert.equal(c.criteria.length, 2); assert.ok(T.contractIntact(c));
  const ev = (o = {}) => T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 't', exit: 0, tree: 'TR', base: 'B', commit: 'C', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'TR', commit: 'C', contract: c.hash, ...o });
  const run = (o = {}) => ({ evidence: ev(), reviewedTree: 'TR', reviewedCommit: 'C', baseSha: 'B', branchName: 'b', baseBranch: 'main', contract: c, ...o });
  assert.equal(T.evidenceBlock(run()), null);
  assert.equal(T.evidenceBlock(run({ evidence: ev({ contract: null }) }))?.code, 'stale_evidence', 'review không gắn hợp đồng');
  assert.equal(T.evidenceBlock(run({ contract: { ...c, criteria: ['tiêu chí khác'] } }))?.code, 'stale_evidence', 'hợp đồng bị sửa sau khi chốt');
  const c2 = T.contractOf({ criteria: ['tiêu chí khác'] });
  assert.equal(T.evidenceBlock(run({ contract: c2 }))?.code, 'stale_evidence', 'hợp đồng mới khác hợp đồng đã chấm');
  // Chấm từng tiêu chí: ACCEPT chỉ khi đủ n tiêu chí PASS, mỗi tiêu chí đúng một dòng.
  const P = (t) => E.parseVerdict(t, 2).verdict;
  assert.equal(P('ok\nVERDICT: ACCEPT'), 'UNKNOWN', 'không chấm tiêu chí');
  assert.equal(P('TIÊU CHÍ 1: PASS\nTIÊU CHÍ 2: PASS\nVERDICT: ACCEPT'), 'ACCEPT');
  assert.equal(P('TIÊU CHÍ 1: PASS\nTIÊU CHÍ 2: FAIL\nVERDICT: ACCEPT'), 'UNKNOWN', 'một tiêu chí FAIL');
  assert.equal(P('TIÊU CHÍ 1: PASS\nTIÊU CHÍ 1: PASS\nVERDICT: ACCEPT'), 'UNKNOWN', 'chấm trùng');
  assert.equal(P('TIÊU CHÍ 1: PASS\nTIÊU CHÍ 2: UNKNOWN\nVERDICT: ACCEPT'), 'UNKNOWN');
  assert.equal(P('TIÊU CHÍ 1: FAIL\nVERDICT: REJECT'), 'REJECT');
  assert.equal(E.parseVerdict('ok\nVERDICT: ACCEPT', 0).verdict, 'ACCEPT', 'không có tiêu chí do bạn viết: như cũ');
  // Tiêu chí do bạn viết vào hợp đồng; hai tiêu chí mặc định (harness đo) không bắt reviewer chấm.
  const TS = require('../core/taskspec');
  const spec = TS.buildSpec({ text: '/work sửa lỗi login. Tiêu chí: đăng nhập sai 3 lần thì khoá 5 phút.', intent: 'work', repoId: 'r' });
  assert.equal(T.contractOf(spec).criteria.length, spec.criteria.length);
  assert.ok(spec.acceptance.length > spec.criteria.length);
});

test('v5.4.4 GAP-P1 cấu hình thực thi vào bằng chứng: đổi lệnh test sau khi test -> không merge (stale_evidence), không chạm git', async () => {
  const w = world();
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const before = git(w.repo, 'rev-parse', 'main');
  w.run.testCmd = 'npm test -- --changed'; // cấu hình test đổi sau khi đã test
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  assert.notEqual(r.status, 200);
  assert.ok(['stale_evidence', 'approval_invalidated'].includes(r.body.code), r.body.code);
  assert.equal(git(w.repo, 'rev-parse', 'main'), before, 'không merge');
  assert.equal(w.counts.merge, 0);
});

test('v5.4.4 GAP-B2 reviewer chỉ đọc: reviewer chạy trên snapshot của commit đã pin, ghi vào đó lỗi; worktree không bị đổi', require('../testlib/e2e').OPT, async () => {
  const { boot, worktreeOf } = require('../testlib/e2e');
  const s = await boot(); const repo = makeRepo();
  try {
    await s.repo({ cwd: repo });
    const t = await s.wait((await s.say('/work REVIEWWRITE Việc review chỉ đọc')).json.taskId, ['needs_you', 'done', 'stopped']);
    let out = '';
    for (let i = 0; i < (t.steps || []).length; i++) { const l = (await s.req('GET', `/api/tasks/${t.id}/log?step=${i}`)).json; if (/RVW:/.test(l?.output || '')) out = l.output; }
    const m = /RVW:(\S+) CWD:(\S+)/.exec(out);
    assert.ok(m, `reviewer đã chạy (${t.state})`);
    assert.ok(['EROFS', 'EACCES'].includes(m[1]), `reviewer không ghi được thư mục đang review (${m[1]})`);
    const wt = worktreeOf(repo);
    assert.ok(wt && !fs.existsSync(path.join(wt, 'rv.txt')), 'worktree không có file reviewer ghi');
    assert.ok(!m[2].startsWith(wt) && !m[2].startsWith(fs.realpathSync(wt)), `reviewer không chạy trong worktree của writer (${m[2]})`);
    if ((await s.state()).security?.sandbox?.verified) assert.equal(m[1], 'EROFS', 'có sandbox: chỉ đọc do mount cưỡng chế');
  } finally { await s.kill(); }
});

test('v5.4.4 đối soát hai chiều: merge KHÔNG xảy ra (lỗi không rõ trước khi chạm ref) -> NOT_APPLIED, mở khoá bằng câu hỏi MỚI; không tự merge', async () => {
  const w = world({ engineWrap: (e) => ({ ...e, mergeRun: () => { throw new Error('tiến trình chết trước khi đổi ref'); } }) });
  w.worker.askMerge(w.task);
  const q = w.task.question;
  const r = await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' });
  assert.equal(r.status, 409); assert.equal(w.task.effect.state, 'UNKNOWN', 'lỗi không mang applied=false: UNKNOWN, không đoán');
  const before = git(w.repo, 'rev-parse', 'main');
  const rec = await w.worker.reconcile(w.task);
  assert.equal(rec.state, 'NOT_APPLIED');
  assert.equal(git(w.repo, 'rev-parse', 'main'), before, 'đối soát không merge');
  assert.ok(w.task.question && w.task.question.id !== q.id && w.task.question.options.some((o) => o.id === 'merge'), 'hỏi lại bằng câu hỏi mới (duyệt mới)');
  assert.equal(w.task.outcome, null);
});

test('v5.4.4 đối soát PR: chưa push, chưa có PR -> NOT_APPLIED; đối soát không push, không tạo PR', async () => {
  const gh = fakeGh(); gh.mode('ok'); try { fs.unlinkSync(path.join(gh.dir, 'created')); } catch { /* chưa có */ }
  const w = world();
  const A = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  w.task.effect = { id: 'eff_0000000000aa', permitId: 'p'.repeat(24), action: 'pr', by: 'user', state: 'UNKNOWN', binding: E.effectBinding(w.run), at: T.nowIso() };
  Object.assign(w.task, { state: 'stopped', outcome: 'unknown', blocked: { code: 'effect_unknown' }, question: null });
  const calls0 = gh.calls();
  const rec = await w.worker.reconcile(w.task);
  assert.equal(rec.state, 'NOT_APPLIED', JSON.stringify(rec));
  assert.equal(remoteRef(A, `refs/heads/${w.run.branchName}`), null, 'đối soát không push');
  assert.ok(!/pr create/.test(gh.calls().slice(calls0.length)), 'đối soát không tạo PR');
});

test('v5.4.4 sổ hiệu ứng ghi bền TRƯỚC khi chạm Git: lúc engine merge chạy, bản đã ghi xuống đĩa đã có DISPATCHED; ghi lỗi thì không chạm Git', async () => {
  let atCall = null;
  const w = world({ engineWrap: (e) => ({ ...e, mergeRun: (r, b) => { atCall = w2.store.snapshot && w2.store.snapshot.find((t) => t.id === w2.task.id)?.effect; return e.mergeRun(r, b); } }) });
  const w2 = w;
  w.worker.askMerge(w.task);
  const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'merge' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(atCall?.state, 'DISPATCHED', 'bản ghi bền lúc chạm Git đã có DISPATCHED');
  // Ghi bền lỗi (vd đĩa đầy) ở lúc mở sổ: không chạm Git, không khoá việc.
  const b = world();
  b.worker.askMerge(b.task);
  const before = git(b.repo, 'rev-parse', 'main');
  let n = 0; b.worker.persistApproval = () => { n++; if (n >= 2) throw new Error('disk full'); };
  const rb = await b.worker.answer(b.task, { questionId: b.task.question.id, choice: 'merge' }).catch((e) => ({ status: 500, body: { error: e.message } }));
  assert.notEqual(rb.status, 200);
  assert.equal(git(b.repo, 'rev-parse', 'main'), before, 'không merge khi chưa ghi bền được sổ');
  assert.equal(b.counts.merge, 0);
});

// ---------- Từng lớp khoá/bind tự đứng được (mỗi hàm tự giữ bất biến, không dựa vào lớp khác) ----------
test('v5.4.4 lớp khoá UNKNOWN: askMerge, resumeRun, effect mỗi chỗ tự từ chối khi sổ đang UNKNOWN', async () => {
  const w = world();
  w.task.effect = { id: 'eff_u', action: 'merge', by: 'user', state: 'UNKNOWN', binding: E.effectBinding(w.run), at: T.nowIso() };
  Object.assign(w.task, { state: 'stopped', outcome: 'unknown', question: null });
  w.worker.askMerge(w.task);
  assert.equal(w.task.question, null, 'askMerge không hỏi Merge/PR khi UNKNOWN');
  assert.throws(() => w.worker.resumeRun(w.task, ''), (e) => e.code === 'effect_unknown', 'resumeRun tự khoá');
  const r = await w.worker.effect(w.task, 'merge', { tree: w.run.reviewedTree, targetHead: w.run.baseSha, evidenceId: w.run.evidence.id, binding: E.effectBinding(w.run) }, 'user');
  assert.equal(r.body.code, 'effect_unknown'); assert.equal(w.counts.merge, 0);
});

test('v5.4.4 lớp bind remote: dấu bối cảnh duyệt đổi khi remote đổi; effect từ chối binding cũ TRƯỚC khi mở sổ (không dispatch)', async () => {
  const w = world();
  const A = bare(w.repo); const B = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  const ctxA = w.worker.approvalContext(w.task).target; const bindA = E.effectBinding(w.run);
  git(w.repo, 'remote', 'set-url', 'origin', B);
  assert.notEqual(w.worker.approvalContext(w.task).target, ctxA, 'đổi remote -> dấu đích đổi -> duyệt cũ hết hiệu lực');
  const r = await w.worker.effect(w.task, 'pr', { tree: w.run.reviewedTree, targetHead: w.run.baseSha, evidenceId: w.run.evidence.id, binding: bindA }, 'user');
  assert.equal(r.body.code, 'stale_target');
  assert.equal(w.task.effect, undefined, 'bị từ chối trước khi mở sổ: không có dispatch');
  assert.equal(remoteRef(B, `refs/heads/${w.run.branchName}`), null);
});

test('v5.4.4 bước PR ghi bền (v5.5: sổ của broker): khi gh đang chạy (sau push), sổ broker đã ghi DISPATCHED + receipt push; sổ controller DISPATCHED kèm permitId', async () => {
  const gh = fakeGh(); gh.mode('wait'); try { fs.unlinkSync(path.join(gh.dir, 'go')); } catch { /* chưa có */ } try { fs.unlinkSync(path.join(gh.dir, 'waiting')); } catch { /* chưa có */ }
  const w = world();
  const A = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  w.worker.askMerge(w.task);
  const pending = w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  for (let i = 0; i < 400 && !gh.waiting(); i++) await new Promise((r) => setTimeout(r, 10));
  let persisted; let broker;
  try {
    persisted = w.store.snapshot.find((t) => t.id === w.task.id)?.effect;
    broker = (await require('../core/broker-client').client().status(persisted.id)).entry;
  } finally { gh.go(); }
  await pending;
  assert.equal(persisted?.state, 'DISPATCHED'); assert.ok(persisted?.permitId, 'permitId ghi bền trước khi gửi');
  assert.equal(broker?.state, 'DISPATCHED'); assert.equal(broker?.phase, 'pr');
  assert.equal(broker?.receipts?.push?.sha, w.run.reviewedCommit, 'crash lúc này: khởi động lại biết đã push');
});

test('v5.4.4 huỷ khi chưa rõ: Dừng mục tiêu lúc UNKNOWN -> CANCEL_REQUESTED; đối soát thấy chưa xảy ra -> CANCELLED (không hỏi duyệt lại)', async () => {
  const gh = fakeGh(); gh.mode('ok'); try { fs.unlinkSync(path.join(gh.dir, 'created')); } catch { /* chưa có */ }
  const w = world();
  const A = bare(w.repo);
  git(w.repo, 'remote', 'add', 'origin', A);
  const parent = Object.assign(T.newTask({ objective: 'mục tiêu', repoId: 'repo_a' }), { kind: 'goal', state: 'working', grant: { edit: true, by: 'user_command' }, children: [w.task.id] });
  w.task.parentId = parent.id; w.tasks.set(parent.id, parent);
  const goals = new Goals({ getTasks: () => [...w.tasks.values()], getTask: (id) => w.tasks.get(id), worker: w.worker, onChange() {}, journal: { append() {} } });
  w.task.effect = { id: 'eff_0000000000cc', permitId: 'q'.repeat(24), action: 'pr', by: 'user', state: 'UNKNOWN', binding: E.effectBinding(w.run), at: T.nowIso() };
  Object.assign(w.task, { state: 'stopped', outcome: 'unknown', blocked: { code: 'effect_unknown' }, question: null });
  goals.stop(parent);
  assert.equal(w.task.cancel, 'CANCEL_REQUESTED'); assert.notEqual(w.task.outcome, 'cancelled');
  const rec = await w.worker.reconcile(w.task);
  assert.equal(rec.state, 'NOT_APPLIED');
  assert.equal(w.task.cancel, 'CANCELLED'); assert.equal(w.task.outcome, 'cancelled'); assert.equal(w.task.state, 'done');
  assert.equal(w.task.question, null, 'không hỏi duyệt lại việc đã huỷ');
});
