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

const SLUG = 'acme/tool';
const GH_URL = `https://github.com/${SLUG}.git`;

// gh giả (node): pr create / pr view / pr list, đọc lại head SHA thật từ remote (qua insteadOf của repo). Chế độ qua file ctl:
// ok | fail | wait | wrongbase | wronghead | wrongrepo.
function fakeGh() {
  const dir = tmp('od545-gh-');
  const js = `#!${process.execPath}
const fs = require('fs'), path = require('path'), cp = require('child_process');
const D = ${JSON.stringify(dir)}; const a = process.argv.slice(2);
fs.appendFileSync(path.join(D, 'calls'), a.join(' ') + '\\n');
const mode = fs.readFileSync(path.join(D, 'ctl'), 'utf8').trim();
const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null; };
const store = path.join(D, 'created.json');
const created = fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, 'utf8')) : null;
const oid = (repo, head) => { try { return cp.execFileSync('git', ['ls-remote', 'https://github.com/' + repo + '.git', 'refs/heads/' + head], { encoding: 'utf8' }).trim().split(/\\s+/)[0] || null; } catch { return null; } };
const view = (c) => ({ url: c.url, number: 9, state: 'OPEN', baseRefName: mode === 'wrongbase' ? 'other' : c.base, headRefName: c.head, headRefOid: mode === 'wronghead' ? '0'.repeat(40) : oid(c.repo, c.head), isCrossRepository: false, headRepository: { name: c.repo.split('/')[1] }, headRepositoryOwner: { login: c.repo.split('/')[0] } });
if (a[0] === 'pr' && a[1] === 'list') { const c = created && created.head === opt('--head') && created.repo === opt('--repo') ? [view(created)] : []; process.stdout.write(JSON.stringify(c)); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'view') { if (!created || (created.url !== a[2] && !(a[2] === '9' && created.repo === opt('--repo')))) { console.error('not found'); process.exit(1); } process.stdout.write(JSON.stringify(view(created))); process.exit(0); }
if (a[0] === 'pr' && a[1] === 'create') {
  if (mode === 'wait') { fs.writeFileSync(path.join(D, 'waiting'), '1'); const t0 = Date.now(); while (!fs.existsSync(path.join(D, 'go')) && Date.now() - t0 < 30000) cp.execSync('sleep 0.05'); }
  if (mode === 'fail') { console.error('gh: lỗi mạng giả'); process.exit(1); }
  const repo = mode === 'wrongrepo' ? 'evil/fork' : opt('--repo');
  const c = { url: 'https://github.com/' + repo + '/pull/9', repo, base: opt('--base'), head: opt('--head') };
  fs.writeFileSync(store, JSON.stringify(c)); console.log(c.url); process.exit(0);
}
console.error('lệnh gh không hỗ trợ: ' + a.join(' ')); process.exit(2);
`;
  fs.writeFileSync(path.join(dir, 'gh'), js, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'ctl'), 'ok');
  process.env.PATH = `${dir}:${process.env.PATH.split(':').filter((p) => !/od54[45]-gh-/.test(p)).join(':')}`;
  const f = (n) => path.join(dir, n);
  return {
    dir, mode: (m) => fs.writeFileSync(f('ctl'), m),
    calls: () => (fs.existsSync(f('calls')) ? fs.readFileSync(f('calls'), 'utf8') : ''),
    created: () => (fs.existsSync(f('created.json')) ? JSON.parse(fs.readFileSync(f('created.json'), 'utf8')) : null),
    go: () => fs.writeFileSync(f('go'), '1'), waiting: () => fs.existsSync(f('waiting')),
  };
}
// Remote dạng GitHub: URL https://github.com/acme/tool.git, git chuyển hướng sang bare cục bộ (url.insteadOf, cấu hình repo).
function ghRemote(repo) {
  const bare = tmp('od545-remote-'); git(bare, 'init', '-q', '--bare'); git(repo, 'push', '-q', bare, 'main:refs/heads/main');
  git(repo, 'config', `url.${bare}.insteadOf`, GH_URL);
  git(repo, 'remote', 'add', 'origin', GH_URL);
  return bare;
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
  run.evidence = T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'true', exit: 0, tree: run.reviewedTree, base: run.baseSha, commit: run.reviewedCommit, readOnly: true, sandbox: { active: true, profile: 'engine' }, config: E.testConfigDigest(run) }, reviewTree: run.reviewedTree, commit: run.reviewedCommit });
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

test('v5.4.5 L2 partial: push thật xong, gh lỗi, đối soát thấy đã push nhưng chưa có PR -> PARTIAL giữ receipt push (không NOT_APPLIED); duyệt mới chỉ tạo PR, không push lại', async () => {
  const gh = fakeGh(); gh.mode('fail');
  const w = world(); const bare = ghRemote(w.repo);
  w.worker.askMerge(w.task);
  await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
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
      if (e.state === 'CONFIRMED') {
        assert.notEqual(s.task.outcome, 'unknown', `${tag}: sổ CONFIRMED thì không UNKNOWN`);
        assert.equal(s.task.state, 'done', `${tag}: chiếu lại thành xong`);
        assert.equal(s.task.run.status, action === 'merge' ? 'merged' : 'done', tag);
        assert.equal(T.lifecycleOf(s.task), 'CONFIRMED', tag);
        assert.equal(s.task.effect.projected, true, `${tag}: đã chiếu`);
      } else {
        assert.equal(e.state, 'UNKNOWN', `${tag}: DISPATCHED khi khởi động lại = UNKNOWN`);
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
  assert.ok(/pr create .*--repo acme\/tool/.test(gh.calls()) || /--repo acme\/tool .*pr create/.test(gh.calls()) || gh.calls().split('\n').some((l) => l.startsWith('pr create') && l.includes('--repo acme/tool')), 'gh pr create có --repo theo remote đã duyệt');
});

test('v5.4.5 L6 (RV-6) URL remote không nằm trên dòng lệnh của git push / ls-remote (argv đọc được qua /proc); vẫn push đúng remote đã duyệt', async () => {
  const shimDir = tmp('od545-gitshim-'); const log = path.join(shimDir, 'argv');
  fs.writeFileSync(path.join(shimDir, 'git'), `#!/bin/sh\ncase "$*" in *push*|*ls-remote*) printf '%s\\n' "$*" >> ${JSON.stringify(log)} ;; esac\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  const oldPath = process.env.PATH; process.env.PATH = `${shimDir}:${oldPath}`;
  try {
    const gh = fakeGh(); gh.mode('ok');
    const w = world(); const bare = ghRemote(w.repo);
    w.worker.askMerge(w.task);
    const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(remoteRef(bare, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, 'đã push đúng remote đã duyệt');
    const argv = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    // Bỏ lệnh của chính test (push -q khi dựng remote) và của gh giả (ls-remote https://github.com/... để đọc head SHA).
    const engineCalls = argv.split('\n').filter((l) => /(^| )(push|ls-remote) /.test(l) && !l.includes(' -q ') && !l.startsWith('ls-remote https://github.com/'));
    assert.ok(engineCalls.length >= 2, `có lệnh push/ls-remote của engine (${argv})`);
    for (const l of engineCalls) {
      assert.ok(!l.includes(bare) && !l.includes(GH_URL), `URL remote nằm trên argv: ${l}`);
    }
  } finally { process.env.PATH = oldPath; }
});

test('v5.4.5 L7 remote đổi giữa push và gh (RV-2): gh không chạy; kết quả PARTIAL giữ receipt push (không NOT_APPLIED, không UNKNOWN mơ hồ)', async () => {
  const gh = fakeGh(); gh.mode('ok');
  const w = world(); const bare = ghRemote(w.repo);
  // Một tiến trình khác đổi origin đúng lúc bước "pushed" được ghi bền (sau push, trước gh).
  const other = tmp('od545-other-'); git(other, 'init', '-q', '--bare');
  const realPersist = w.worker.persistApproval;
  w.worker.persistApproval = () => { realPersist(); if (w.task.effect?.phase === 'pushed' && w.task.effect.state === 'DISPATCHED') git(w.repo, 'remote', 'set-url', 'origin', other); };
  w.worker.askMerge(w.task);
  const r = await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  assert.notEqual(r.status, 200);
  assert.equal(remoteRef(bare, `refs/heads/${w.run.branchName}`), w.run.reviewedCommit, 'push đã xảy ra trên remote đã duyệt');
  assert.ok(!/pr create/.test(gh.calls()), 'gh không chạy sau khi remote đổi');
  assert.equal(w.task.effect.state, 'PARTIAL', JSON.stringify({ state: w.task.effect.state, code: w.task.effect.code }));
  assert.equal(w.task.effect.receipts?.push?.sha, w.run.reviewedCommit);
  assert.equal(T.lifecycleOf(w.task), 'PARTIAL');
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
  const gh = fakeGh(); gh.mode('fail');
  const w = world(); ghRemote(w.repo);
  w.worker.askMerge(w.task);
  await w.worker.answer(w.task, { questionId: w.task.question.id, choice: 'pr' });
  gh.mode('ok');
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
    fs.writeFileSync(path.join(gh.dir, 'created.json'), JSON.stringify({ url: `https://github.com/${SLUG}/pull/9`, repo: SLUG, base: 'main', head: w.run.branchName }));
    gh.mode(mode);
    const rec = await w.worker.reconcile(w.task);
    assert.equal(rec.state, 'UNKNOWN', `${mode}: ${JSON.stringify(rec)}`);
    assert.equal(w.task.effect.state, 'UNKNOWN', mode);
    assert.equal(w.task.effect.code, 'pr_identity_mismatch', mode);
    assert.ok(!w.task.question, `${mode}: không mở khoá bằng câu hỏi mới`);
  }
});
