'use strict';
// Hồi quy v5.4.5: tái hiện 4 lỗi lifecycle + gap định danh PR của Dot audit 0b0ff5c, bằng git THẬT (repo, bare remote cục bộ
// sau URL dạng GitHub nhờ url.insteadOf, gh giả viết bằng node, không gọi GitHub). Mỗi test đã chạy trên 0b0ff5c và FAIL vì
// đúng nguyên nhân (log trong CHANGES-v5.4.5.md).
//  L1 Đối soát khi dispatch còn sống -> phải bị chặn (fencing), không mở khoá.
//  L2 Đã push nhưng chưa có PR -> PARTIAL giữ receipt push, không bao giờ NOT_APPLIED; chỉ tiếp phần PR sau duyệt mới.
//  L3 Crash tại MỌI điểm ghi bền -> khởi động lại chiếu trạng thái từ receipt cuối, không replay hiệu ứng.
//  L4 Goal cha không báo CANCELLED khi con UNKNOWN / CANCEL_REQUESTED.
//  L5 PR: xác minh repo, base, head SHA của PR trả về; không dựa URL hay exit 0.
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

// v5.4.6: gh giả + remote dùng chung testlib/ghfake (remote file:// thật, không insteadOf). SLUG = repo của remote mới nhất.
const GF = require('../testlib/ghfake');
let SLUG = null; let GH_URL = null;
const fakeGh = () => GF.fakeGh('od545-gh-');
function ghRemote(repo) {
  GH_URL = GF.ghBare(repo, git, { owner: 'acme' });
  SLUG = GF.slugOf(GH_URL);
  git(repo, 'remote', 'add', 'origin', GH_URL);
  return GF.pathOf(GH_URL);
}
const remoteRef = (bare, ref) => { try { return git(bare, 'rev-parse', '--verify', '-q', ref); } catch { return null; } };
const clone = (x) => JSON.parse(JSON.stringify(x));

function world({ engineWrap = (e) => e, tasksIn = null } = {}) {
  const repo = makeRepo();
  const runId = T.newId('run');
  const wt = E.createWorktree(repo, runId);
  fs.writeFileSync(path.join(wt.worktreePath, 'work.js'), 'module.exports = 1;\n');
  const run = { id: runId, repoCwd: repo, ...wt, title: 'việc thử', goal: 'việc thử', agents: { coder: 'codex', reviewer: 'codex' }, agentLabels: {}, models: {}, testCmd: 'true', maxRetries: 0, steps: [], notes: [], status: 'await_merge', useWorktree: true, summary: 'ok' };
  E.pinReviewed(run);
  run.evidence = T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'true', exit: 0, tree: run.reviewedTree, base: run.baseSha, commit: run.reviewedCommit, readOnly: true, sandbox: { active: true, profile: 'engine' }, config: E.testConfigDigest(run) }, reviewReadOnly: true, reviewConfig: E.testConfigDigest(run), reviewTree: run.reviewedTree, commit: run.reviewedCommit });
  const task = Object.assign(T.newTask({ objective: 'việc thử', repoId: 'repo_a', baseBranch: 'main' }), { kind: 'work', state: 'working', repoCwd: repo, repoIdentity: G.identity(repo), grant: { edit: true, by: 'user_command' } });
  task.run = run; run.taskId = task.id;
  const w = { repo, run, task, tasks: new Map([[task.id, task]]), counts: { merge: 0, pr: 0 }, snaps: [] };
  w.make = (tasks) => mkWorker(w, tasks, engineWrap);
  w.worker = w.make(w.tasks);
  return w;
}
function mkWorker(w, tasks, engineWrap) {
  const box = {};
  const orch = new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate: (r) => box.worker && box.worker.sync(r), onStepOutput() {}, onNotify() {} });
  const realPr = orch.openPr.bind(orch);
  orch.openPr = (...args) => { w.counts.pr++; return realPr(...args); };
  const engine = engineWrap({ isGitRepo: () => true, effectBinding: (r) => E.effectBinding(r), testConfigDigest: (r) => E.testConfigDigest(r), worktreeTree: (r) => E.worktreeTree(r), mergeRun: (r, b) => { w.counts.merge++; return E.mergeRun(r, b); }, cleanupWorktree: (r) => E.cleanupWorktree(r) });
  const repoCfg = { id: 'repo_a', name: 'a', cwd: w.repo, trust: 'trusted' };
  // persistApproval = một điểm ghi bền: chụp lại toàn bộ trạng thái (để mô phỏng crash ngay sau lần ghi đó).
  const persist = () => { w.snaps.push(clone([...tasks.values()])); };
  const worker = new Worker({ orchestrator: orch, engine, git: G, getRepo: () => repoCfg, getRules: () => [{ class: 'shared', mode: 'allow' }], getTask: (id) => tasks.get(id), journal: { append() {} }, onChange() {}, trustOk: () => true, persistApproval: persist });
  box.worker = worker;
  return worker;
}
// Khởi động lại từ một bản chụp: task mới (đọc lại từ đĩa), worker mới, gọi recover.
function restart(w, snap) {
  const tasks = new Map(snap.map((t) => [t.id, t]));
  const before = { ...w.counts };
  const worker = w.make(tasks);
  worker.recover([...tasks.values()]);
  return { tasks, worker, task: tasks.get(w.task.id), effectsDuringRecover: (w.counts.merge - before.merge) + (w.counts.pr - before.pr) };
}

test('v5.4.5 L1 đối soát quá sớm: PR đang dispatch (gh chờ ở barrier) -> đối soát bị chặn, sổ vẫn DISPATCHED; PR xong -> CONFIRMED', async () => {
  const gh = fakeGh(); gh.mode('wait');
  const w = world(); ghRemote(w.repo);
  w.worker.askMerge(w.task);
  const pending = w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  for (let i = 0; i < 500 && !gh.waiting(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(gh.waiting(), 'PR đang chạy');
  let rec; let mid; const qBefore = w.task.question?.id || null;
  try {
    rec = await w.worker.reconcile(w.task).catch((e) => ({ error: e.code || e.message }));
    mid = { state: w.task.effect?.state, q: w.task.question };
  } finally { gh.go(); }
  const r = await pending;
  assert.notEqual(rec.state, 'NOT_APPLIED', 'không được kết luận chưa tác dụng khi dispatch còn sống');
  assert.ok(rec.error === 'effect_in_flight' || rec.code === 'effect_in_flight', `đối soát bị chặn (${JSON.stringify(rec)})`);
  assert.equal(mid.state, 'DISPATCHED', 'sổ vẫn DISPATCHED');
  assert.equal(mid.q?.id || null, qBefore, 'không mở khoá bằng câu hỏi mới (câu hỏi đã dùng giữ nguyên)');
  assert.ok(!mid.q || mid.q.consumed, 'câu hỏi đang dùng, không trả lời lại được');
  assert.equal(r.status, 200); assert.equal(w.task.effect.state, 'CONFIRMED');
  assert.equal((gh.calls().match(/pr create/g) || []).length, 1, 'đúng một PR');
});

test('v5.4.5 L1 fencing: kết quả của dispatch cũ không ghi đè sổ khi effect ID đã khác (CAS theo effect ID)', async () => {
  const w = world();
  const b = w.worker.broker;
  assert.equal(typeof b.settle, 'function', 'broker có settle theo CAS');
  w.task.effect = { id: 'eff_new', action: 'merge', state: 'UNKNOWN', at: T.nowIso() };
  const stale = { id: 'eff_old', action: 'merge', state: 'DISPATCHED' };
  const ok = b.settle(w.task, stale, 'DISPATCHED', { state: 'CONFIRMED' });
  assert.equal(ok, false, 'ghi của effect cũ bị từ chối');
  assert.equal(w.task.effect.id, 'eff_new'); assert.equal(w.task.effect.state, 'UNKNOWN');
  const cur = w.task.effect;
  assert.equal(b.settle(w.task, cur, 'DISPATCHED', { state: 'CONFIRMED' }), false, 'trạng thái mong đợi sai: từ chối');
  assert.equal(b.settle(w.task, cur, 'UNKNOWN', { state: 'NOT_APPLIED' }), true);
});

// v5.5.1: broker chết ngay sau receipt push, trước khi gọi gh -> đường duy nhất còn ra PARTIAL (chứng minh chưa tạo PR).
async function pushedNoCreate(w) {
  const dev = require('../core/broker-client').client().dev;
  dev.setFault({ crashAt: 'after_push_receipt' });
  try { await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' }); } finally { dev.setFault({}); dev.restart(); }
}

test('v5.4.5 L2 partial: push thật xong, chưa hề gọi gh, đối soát thấy đã push nhưng chưa có PR -> PARTIAL giữ receipt push (không NOT_APPLIED); duyệt mới chỉ tạo PR, không push lại', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world(); const bare = ghRemote(w.repo);
  w.worker.askMerge(w.task);
  await pushedNoCreate(w);
  assert.equal(remoteRef(bare, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, 'đã push thật');
  assert.equal(w.task.effect.state, 'UNKNOWN');
  gh.mode('ok');
  const rec = await w.worker.reconcile(w.task);
  assert.equal(rec.state, 'PARTIAL', JSON.stringify(rec));
  assert.equal(w.task.effect.state, 'PARTIAL');
  assert.equal(w.task.effect.receipts?.push?.sha, w.run.reviewedCommit, 'giữ receipt push');
  assert.notEqual(T.lifecycleOf(w.task), 'NOT_APPLIED');
  assert.ok(w.task.question && w.task.question.options.some((o) => o.id === 'pr'), 'hỏi duyệt MỚI để tạo PR');
  assert.ok(!w.task.question.options.some((o) => o.id === 'merge'), 'không đề xuất merge khi nhánh đã lên remote cho PR');
  const pushesBefore = (gh.calls().match(/pr create/g) || []).length;
  const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(w.task.effect.state, 'CONFIRMED');
  assert.equal(w.task.effect.receipts?.push?.reused, true, 'dùng lại receipt push, không push lại');
  assert.equal((gh.calls().match(/pr create/g) || []).length, pushesBefore + 1);
});

for (const action of ['merge', 'pr']) {
  test(`v5.4.5 L3 crash tại MỌI điểm ghi bền (${action}): khởi động lại chiếu trạng thái từ receipt cuối, không replay; sổ CONFIRMED thì việc không bao giờ thành stopped/unknown`, async () => {
    const gh = fakeGh(); gh.mode('ok');
    const w = world(); if (action === 'pr') ghRemote(w.repo);
    w.worker.askMerge(w.task);
    const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: action });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    w.snaps.push(clone([...w.tasks.values()])); // bản ghi cuối (lưu trạng thái định kỳ)
    assert.ok(w.snaps.length >= 3, `có nhiều điểm ghi bền (${w.snaps.length})`);
    for (let k = 0; k < w.snaps.length; k++) {
      const s = restart(w, clone(w.snaps[k]));
      const e = s.task.effect; const tag = `${action} crash sau lần ghi ${k + 1}/${w.snaps.length} (sổ: ${e?.state || 'không'})`;
      assert.equal(s.effectsDuringRecover, 0, `${tag}: khởi động lại không chạy tác động`);
      if (!e) { assert.ok(s.task.state !== 'done', tag); continue; }
      if (e.state === 'REFUSED') {
        // v5.4.6: crash ngay sau lần ghi "đã dùng + ý định APPROVED" (chưa từng DISPATCHED): không thể đã có tác động;
        // lần duyệt không dùng lại, hỏi lại bằng câu hỏi MỚI.
        assert.equal(e.code, 'interrupted_before_dispatch', tag);
        // Câu hỏi cũ không bao giờ dùng lại: có worktree -> câu hỏi MỚI; không còn worktree (trong bản mô phỏng tác động đã chạy
        // xong sau bản chụp và dọn nhánh) -> dừng, nêu lý do.
        if (s.task.run.worktreePath && fs.existsSync(s.task.run.worktreePath)) assert.ok(s.task.question && !s.task.question.consumed && s.task.question.id !== e.questionId, `${tag}: câu hỏi mới`);
        else assert.ok(!s.task.question && s.task.state === 'stopped' && s.task.blocked?.code, `${tag}: dừng, không dùng lại câu hỏi cũ`);
        const s2r = restart(w, clone([...s.tasks.values()]));
        assert.equal(s2r.effectsDuringRecover, 0); assert.equal(s2r.task.state, s.task.state, tag);
        continue;
      }
      if (e.state === 'CONFIRMED') {
        assert.notEqual(s.task.outcome, 'unknown', `${tag}: sổ CONFIRMED thì không UNKNOWN`);
        assert.equal(s.task.state, 'done', `${tag}: chiếu lại thành xong`);
        assert.equal(s.task.run.status, action === 'merge' ? 'merged' : 'done', tag);
        assert.equal(T.lifecycleOf(s.task), 'CONFIRMED', tag);
        assert.equal(s.task.effect.projected, true, `${tag}: đã chiếu`);
      } else {
        // v5.5: sổ controller DISPATCHED/UNKNOWN khi khởi động lại (không suy từ PID); Đối soát hỏi sổ của broker.
        assert.ok(['UNKNOWN', 'DISPATCHED'].includes(e.state), `${tag}: khoá (DISPATCHED/UNKNOWN), không phải ${e.state}`);
        const rec = await s.worker.reconcile(s.task);
        assert.equal(rec.state, 'CONFIRMED', `${tag}: đối soát đo được tác động thật`);
        assert.equal(s.task.state, 'done', tag);
      }
      // Khởi động lại lần nữa từ trạng thái sau khi chiếu: ổn định (idempotent), không replay.
      const s2 = restart(w, clone([...s.tasks.values()]));
      assert.equal(s2.effectsDuringRecover, 0); assert.equal(s2.task.state, s.task.state, `${tag}: chiếu lại ổn định`);
    }
  });
}

test('v5.4.5 L4 goal cha: dừng mục tiêu khi việc con UNKNOWN -> con CANCEL_REQUESTED, cha KHÔNG báo cancelled (tổng hợp theo trạng thái effect thật)', () => {
  const w = world();
  const parent = Object.assign(T.newTask({ objective: 'mục tiêu', repoId: 'repo_a' }), { kind: 'goal', state: 'working', grant: { edit: true, by: 'user_command' }, children: [w.task.id] });
  w.task.parentId = parent.id; w.tasks.set(parent.id, parent);
  const goals = new Goals({ getTasks: () => [...w.tasks.values()], getTask: (id) => w.tasks.get(id), worker: w.worker, onChange() {}, journal: { append() {} } });
  w.task.effect = { id: 'eff_u', action: 'merge', by: 'user', state: 'UNKNOWN', at: T.nowIso() };
  Object.assign(w.task, { state: 'stopped', outcome: 'unknown', blocked: { code: 'effect_unknown' }, question: null });
  goals.stop(parent);
  assert.equal(w.task.cancel, 'CANCEL_REQUESTED');
  assert.notEqual(parent.outcome, 'cancelled', `cha không báo đã huỷ khi con chưa rõ (${parent.state}/${parent.outcome})`);
  assert.ok(['CANCEL_REQUESTED', 'UNKNOWN'].includes(T.lifecycleOf(parent)), T.lifecycleOf(parent));
  assert.equal(parent.cancel, 'CANCEL_REQUESTED', 'cha ở trạng thái đã yêu cầu huỷ, chờ kết quả thật của con');
  // Con đối soát xong (chưa tác dụng) -> con CANCELLED -> cha mới được CANCELLED.
  w.task.effect.state = 'NOT_APPLIED'; Object.assign(w.task, { cancel: 'CANCELLED', outcome: 'cancelled', state: 'done' });
  goals.aggregate(parent, [w.task]);
  assert.equal(parent.outcome, 'cancelled');
});

test('v5.4.5 L4 goal cha: con đã CONFIRMED trước khi dừng -> cha không che tác động đã xảy ra', () => {
  const w = world();
  const parent = Object.assign(T.newTask({ objective: 'mục tiêu', repoId: 'repo_a' }), { kind: 'goal', state: 'working', closed: true, children: [w.task.id] });
  const goals = new Goals({ getTasks: () => [w.task, parent], getTask: (id) => (id === parent.id ? parent : w.task), worker: w.worker, onChange() {}, journal: { append() {} } });
  w.task.effect = { id: 'eff_c', action: 'merge', state: 'CONFIRMED' }; Object.assign(w.task, { state: 'done', outcome: 'done', cancel: 'CANCEL_TOO_LATE' });
  goals.aggregate(parent, [w.task]);
  assert.ok(/tác động|đã merge|đã xảy ra/i.test(parent.result || ''), `kết quả cha nêu tác động đã xảy ra: ${parent.result}`);
  assert.notEqual(T.lifecycleOf(parent), 'CANCELLED');
});

test('v5.4.5 L5 định danh PR: gh dùng --repo theo remote đã duyệt; PR trả về sai base / sai head SHA / sai repo -> không CONFIRMED (UNKNOWN, mã rõ); đúng -> receipt đủ repo, số PR, base, head SHA', async () => {
  for (const [mode, code] of [['wrongbase', 'pr_identity_mismatch'], ['wronghead', 'pr_identity_mismatch'], ['wrongrepo', 'pr_identity_mismatch']]) {
    const gh = fakeGh(); gh.mode(mode);
    const w = world(); ghRemote(w.repo);
    w.worker.askMerge(w.task);
    const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
    assert.notEqual(r.status, 200, `${mode}: không chấp nhận PR sai định danh`);
    assert.equal(w.task.effect.state, 'UNKNOWN', mode);
    assert.equal(w.task.effect.code, code, mode);
  }
  const gh = fakeGh(); gh.mode('ok');
  const w = world(); ghRemote(w.repo);
  w.worker.askMerge(w.task);
  const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const pr = w.task.effect.receipts?.pr;
  assert.ok(pr, 'có receipt PR');
  assert.equal(pr.repo, SLUG); assert.equal(pr.base, 'main'); assert.equal(pr.headSha, w.run.reviewedCommit); assert.equal(pr.number, 9);
  assert.ok(gh.creates().some((c) => c.startsWith(`pr create --repo ${SLUG} `)), 'gh pr create có --repo theo remote đã duyệt');
});

test('v5.4.5 L6 (RV-6) URL remote không nằm trên dòng lệnh của git push / ls-remote (argv đọc được qua /proc); vẫn push đúng remote đã duyệt', async () => {
  const shimDir = tmp('od545-gitshim-'); const log = path.join(shimDir, 'argv');
  fs.writeFileSync(path.join(shimDir, 'git'), `#!/bin/sh\ncase "$*" in *push*|*ls-remote*) printf '%s\\n' "$*" >> ${JSON.stringify(log)} ;; esac\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  // v5.5: git của push/ls-remote chạy TRONG BROKER (binary tuyệt đối): ghi argv bằng git giả cấu hình cho broker dev (mode test).
  const dev = require('../core/broker-client').client().dev;
  dev.reconfigure({ bin: { git: path.join(shimDir, 'git') } });
  try {
    const gh = fakeGh(); gh.mode('ok');
    const w = world(); const bare = ghRemote(w.repo);
    w.worker.askMerge(w.task);
    const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(remoteRef(bare, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, 'đã push đúng remote đã duyệt');
    const argv = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    // Bỏ lệnh của chính test (push -q khi dựng remote) và của gh giả (ls-remote https://github.com/... để đọc head SHA).
    // Lệnh của broker (cờ ngữ cảnh sạch đứng đầu); bỏ lệnh của chính test và của gh giả (đọc head SHA từ bare).
    const engineCalls = argv.split('\n').filter((l) => l.startsWith('-c core.hooksPath=/dev/null') && /(^| )(push|ls-remote) /.test(l));
    assert.ok(engineCalls.length >= 2, `có lệnh push/ls-remote của engine (${argv})`);
    for (const l of engineCalls) {
      assert.ok(!l.includes(bare) && !l.includes(GH_URL), `URL remote nằm trên argv: ${l}`);
    }
  } finally { dev.resetConfig(); }
});

test('v5.4.5/v5.4.6 L7 remote đổi giữa push và gh (RV-2): tác động chạy trong ngữ cảnh broker đã ghim -> push chỉ tới A, PR trên repo đã duyệt, ref của B không bao giờ đổi', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world(); const bare = ghRemote(w.repo); const approvedSlug = SLUG;
  // Một tiến trình khác đổi origin đúng lúc bước "pushed" được ghi bền (sau push, trước gh).
  const otherUrl = GF.ghBare(w.repo, git, { owner: 'evil' }); const other = GF.pathOf(otherUrl);
  const realPersist = w.worker.persistApproval;
  w.worker.persistApproval = () => { realPersist(); if (w.task.effect?.phase === 'pushed' && w.task.effect.state === 'DISPATCHED') git(w.repo, 'remote', 'set-url', 'origin', otherUrl); };
  w.worker.askMerge(w.task);
  const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(remoteRef(bare, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, 'push trên remote đã duyệt');
  assert.equal(remoteRef(other, `refs/heads/${w.run.branchName}`), null, 'ref của remote không duyệt không đổi');
  assert.ok(gh.creates().every((c) => c.startsWith(`pr create --repo ${approvedSlug} `)), 'gh ghim repo đã duyệt');
  assert.equal(w.task.effect.receipts?.pr?.repo, approvedSlug);
});

test('v5.4.5 L4c goal cha đã dừng: một con đã merge (CONFIRMED), một con đã huỷ -> cha không CANCELLED, nêu tác động đã xảy ra', () => {
  const w = world();
  const other = Object.assign(T.newTask({ objective: 'việc 2', repoId: 'repo_a' }), { kind: 'work', state: 'done', outcome: 'cancelled', cancel: 'CANCELLED' });
  const parent = Object.assign(T.newTask({ objective: 'mục tiêu', repoId: 'repo_a' }), { kind: 'goal', state: 'working', closed: true, children: [w.task.id, other.id] });
  const all = [w.task, other, parent];
  const goals = new Goals({ getTasks: () => all, getTask: (id) => all.find((t) => t.id === id), worker: w.worker, onChange() {}, journal: { append() {} } });
  w.task.effect = { id: 'eff_c', action: 'merge', state: 'CONFIRMED' }; Object.assign(w.task, { state: 'done', outcome: 'done', cancel: 'CANCEL_TOO_LATE' });
  goals.aggregate(parent, [w.task, other]);
  assert.notEqual(parent.outcome, 'cancelled', `cha: ${parent.outcome}`);
  assert.notEqual(T.lifecycleOf(parent), 'CANCELLED');
  assert.ok(/đã merge/.test(parent.result || ''), parent.result);
});

test('v5.4.5 L8 PARTIAL: lớp effect() tự từ chối merge (không chỉ dựa vào câu hỏi): partial_effect, không chạm Git', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world(); ghRemote(w.repo);
  w.worker.askMerge(w.task);
  await pushedNoCreate(w);
  assert.equal((await w.worker.reconcile(w.task)).state, 'PARTIAL');
  const q = w.task.question; const before = git(w.repo, 'rev-parse', 'main');
  const r = await w.worker.effect(w.task, 'merge', { tree: q.tree, targetHead: q.targetHead || git(w.repo, 'rev-parse', 'main'), evidenceId: q.evidenceId, binding: q.binding }, 'user');
  assert.equal(r.status, 409); assert.equal(r.body.code, 'partial_effect');
  assert.equal(w.counts.merge, 0); assert.equal(git(w.repo, 'rev-parse', 'main'), before);
  assert.equal(w.task.effect.state, 'PARTIAL');
});

test('v5.4.5 L9 đối soát PR chỉ nhận PR đúng định danh: có PR từ nhánh này nhưng head SHA / nhánh đích sai -> giữ UNKNOWN (pr_identity_mismatch), không CONFIRMED, không hỏi lại', async () => {
  for (const mode of ['wronghead', 'wrongbase']) {
    const gh = fakeGh(); gh.mode('fail');
    const w = world(); ghRemote(w.repo);
    w.worker.askMerge(w.task);
    await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
    assert.equal(w.task.effect.state, 'UNKNOWN', mode);
    // Trên GitHub có một PR từ nhánh này, nhưng không đúng định danh đã duyệt.
    gh.seed({ repo: SLUG, base: 'main', head: w.run.branchName });
    gh.mode(mode);
    const rec = await w.worker.reconcile(w.task);
    assert.equal(rec.state, 'UNKNOWN', `${mode}: ${JSON.stringify(rec)}`);
    assert.equal(w.task.effect.state, 'UNKNOWN', mode);
    assert.equal(w.task.effect.code, 'pr_identity_mismatch', mode);
    assert.ok(!w.task.question, `${mode}: không mở khoá bằng câu hỏi mới`);
  }
});
