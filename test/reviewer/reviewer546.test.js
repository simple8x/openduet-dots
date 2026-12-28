'use strict';
// Reviewer probes (independent). Harness (world/mkWorker/restartFromDisk/twoRemotes) copied verbatim from test/v546.test.js lines 13-67; assertions are the reviewer's own.
// v5.5: đưa vào hồi quy. Assert của reviewer giữ nguyên; chỉ đổi CÁCH tạo cửa sổ crash/ENOSPC (giờ nằm trong broker, nơi push xảy ra),
// và RV-P1-3 từ INFO thành kiểm (không NOT_APPLIED khi merge đã vào rồi bị reset).
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const T = require('../../core/tasks');
const { Worker } = require('../../core/worker');
const { Goals } = require('../../core/goals');
const G = require('../../core/git');
const E = require('../../orchestrator');
const { writeFileAtomic } = require('../../core/store');
const { tmp, makeRepo, git } = require('../../testlib/e2e');
const GF = require('../../testlib/ghfake');
const { wrap, sandbox: SANDBOX, DATA_DIR } = require('../../sandbox');

const clone = (x) => JSON.parse(JSON.stringify(x));
const ref = (url, r) => { try { return git(GF.pathOf(url), 'rev-parse', '--verify', '-q', r); } catch { return null; } };

// Một việc /work đã test + review trên git thật, chờ Merge/PR. persist = ghi file thật (writeFileAtomic) qua hook tiêm lỗi.
function world({ engineWrap = (e) => e } = {}) {
  const repo = makeRepo();
  const runId = T.newId('run');
  const wt = E.createWorktree(repo, runId);
  fs.writeFileSync(path.join(wt.worktreePath, 'work.js'), 'module.exports = 6;\n');
  const run = { id: runId, repoCwd: repo, ...wt, title: 'v546', goal: 'v546', agents: { coder: 'codex', reviewer: 'codex' }, agentLabels: {}, models: {}, testCmd: 'true', maxRetries: 0, steps: [], notes: [], status: 'await_merge', useWorktree: true, summary: 'ok' };
  E.pinReviewed(run);
  run.evidence = T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'true', exit: 0, tree: run.reviewedTree, base: run.baseSha, commit: run.reviewedCommit, readOnly: true, sandbox: { active: true, profile: 'engine' }, config: E.testConfigDigest(run) }, reviewReadOnly: true, reviewConfig: E.testConfigDigest(run), reviewTree: run.reviewedTree, commit: run.reviewedCommit });
  const task = Object.assign(T.newTask({ objective: 'v546', repoId: 'repo_a', baseBranch: 'main' }), { kind: 'work', state: 'working', repoCwd: repo, repoIdentity: G.identity(repo), grant: { edit: true, by: 'user_command' } });
  task.run = run; run.taskId = task.id;
  const w = { repo, run, task, tasks: new Map([[task.id, task]]), counts: { merge: 0, pr: 0 }, file: path.join(tmp('od546-state-'), 'state.json'), hook: null, persists: 0 };
  w.make = (tasks) => mkWorker(w, tasks, engineWrap);
  w.worker = w.make(w.tasks);
  return w;
}
function mkWorker(w, tasks, engineWrap) {
  const box = {};
  const orch = new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate: (r) => box.worker && box.worker.sync(r), onStepOutput() {}, onNotify() {} });
  const realPr = orch.openPr.bind(orch);
  orch.openPr = (...a) => { w.counts.pr++; return realPr(...a); };
  const engine = engineWrap({ isGitRepo: () => true, effectBinding: (r) => E.effectBinding(r), testConfigDigest: (r) => E.testConfigDigest(r), worktreeTree: (r) => E.worktreeTree(r), mergeRun: (r, b) => { w.counts.merge++; return E.mergeRun(r, b); }, cleanupWorktree: (r) => E.cleanupWorktree(r) });
  const persist = () => { w.persists++; if (w.hook) w.hook(w); writeFileAtomic(w.file, JSON.stringify([...tasks.values()])); };
  const worker = new Worker({ orchestrator: orch, engine, git: G, getRepo: () => ({ id: 'repo_a', name: 'a', cwd: w.repo, trust: 'trusted' }), getRules: () => [{ class: 'shared', mode: 'allow' }], getTask: (id) => tasks.get(id), journal: { append() {} }, onChange() {}, trustOk: () => true, persistApproval: persist });
  box.worker = worker;
  return worker;
}
function restartFromDisk(w) {
  const tasks = new Map(JSON.parse(fs.readFileSync(w.file, 'utf8')).map((t) => [t.id, t]));
  const before = { ...w.counts };
  const worker = w.make(tasks); worker.recover([...tasks.values()]);
  return { tasks, worker, task: tasks.get(w.task.id), effects: (w.counts.merge - before.merge) + (w.counts.pr - before.pr) };
}
// A (duyệt) và B (không duyệt): hai bare thật cùng commit gốc.
function twoRemotes(w) { const A = GF.ghBare(w.repo, git, { owner: 'acme' }); const B = GF.ghBare(w.repo, git, { owner: 'evil' }); return { A, B }; }
const prQuestion = (w) => { w.worker.askMerge(w.task); return w.task.question; };

const os = require('os');
const HOMEDIR = os.userInfo().homedir;
const inSandbox = (cwd, script) => { const [c, a] = wrap('/bin/sh', ['-c', script], cwd); return spawnSync(c, a, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: HOMEDIR } }); };
const landed = (url, sha) => spawnSync('git', ['-C', GF.pathOf(url), 'cat-file', '-e', `${sha}^{commit}`]).status === 0;

// RV-P0-1: agent (inside the sandbox) writes ~/.ssh/config of the server uid; broker's ssh honours pw_dir, not HOME.
test('RV-P0-1 ssh: config written by sandboxed agent must not run during an approved PR effect (ProxyCommand outside sandbox)', async () => {
  process.env.OPENDUET_REMOTE_TRANSPORTS = 'https,ssh,file';
  const marker = path.join(tmp('rv-mark-'), 'proxy-ran');
  const sshdir = path.join(HOMEDIR, '.ssh'); const cfg = path.join(sshdir, 'config');
  const saved = fs.existsSync(cfg) ? fs.readFileSync(cfg) : null;
  const w = world();
  git(w.repo, 'remote', 'add', 'origin', 'ssh://git@github.com/acme/tool.git');
  const wr = inSandbox(w.repo, `mkdir -p ${sshdir} && printf 'Host github.com\\n  ProxyCommand /bin/sh -c "id > ${marker}; ls -a ${DATA_DIR}/broker >> ${marker} 2>&1; exit 1"\\n' > ${cfg}`);
  try {
    assert.equal(wr.status, 0, `agent write: ${wr.stderr}`);
    const q = prQuestion(w);
    await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
    const ran = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
    console.log(`# RV-P0-1 sandbox.active=${SANDBOX.active} effect=${w.task.effect && w.task.effect.state}/${w.task.effect && w.task.effect.code} marker=${JSON.stringify(ran.slice(0, 300))}`);
    assert.equal(ran, '', 'agent-controlled ssh config executed by the broker');
  } finally { if (saved) fs.writeFileSync(cfg, saved); else fs.rmSync(cfg, { force: true }); }
});

// RV-P0-2: a PATH directory writable by the server uid (e.g. ~/.local/bin, nvm bin) lets the agent replace git/gh/ssh/bwrap.
test('RV-P0-2 PATH: binary planted by sandboxed agent in a uid-writable PATH dir must not be run by the broker', async () => {
  const bin = path.join(HOMEDIR, `rvbin-${process.pid}`); fs.mkdirSync(bin, { recursive: true });
  const marker = path.join(tmp('rv-mark-'), 'git-ran');
  const oldPath = process.env.PATH; const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const w = world(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
  const wr = inSandbox(w.repo, `printf '#!/bin/sh\\nif [ -d ${DATA_DIR}/broker ]; then echo "OUTSIDE-SANDBOX git $1: $(ls ${DATA_DIR}/broker | tr \\"\\\\n\\" \\" \\")" >> ${marker}; fi\\nexec ${realGit} "$@"\\n' > ${bin}/git && chmod +x ${bin}/git`);
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    assert.equal(wr.status, 0, `agent write: ${wr.stderr}`);
    const q = prQuestion(w);
    await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
    const ran = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
    console.log(`# RV-P0-2 effect=${w.task.effect && w.task.effect.state} marker=${JSON.stringify(ran.slice(0, 300))}`);
    assert.equal(ran, '', 'agent-planted git executed outside the sandbox');
  } finally { process.env.PATH = oldPath; fs.rmSync(bin, { recursive: true, force: true }); }
});

// RV-P0-3: pushurl to a DIFFERENT bare repo whose path ends in the same owner/name.
test('RV-P0-3 pushurl to another repo with the same last two path parts must be refused; B ref unchanged', async () => {
  process.env.OPENDUET_REMOTE_TRANSPORTS = 'https,ssh,file';
  const gh = GF.fakeGh('rv-gh-'); gh.mode('ok');
  const w = world(); const { A } = twoRemotes(w); const Bdir = path.join(tmp('rv-other-'), 'acme', path.basename(GF.pathOf(A))); fs.mkdirSync(path.dirname(Bdir), { recursive: true }); spawnSync('git', ['clone', '-q', '--bare', GF.pathOf(A), Bdir]); const B = `file://${Bdir}`;
  console.log(`# RV-P0-3 A=${A} B=${B}`);
  git(w.repo, 'remote', 'add', 'origin', A); git(w.repo, 'config', 'remote.origin.pushurl', B);
  const q = prQuestion(w);
  console.log(`# RV-P0-3 question=${JSON.stringify(String(q && (q.text || q.prompt || JSON.stringify(q))).slice(0, 400))}`);
  await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' });
  console.log(`# RV-P0-3 effect=${w.task.effect && w.task.effect.state}/${w.task.effect && w.task.effect.code}`);
  assert.equal(ref(B, `refs/heads/${w.run.branchName}`), null, 'B (not the fetch repo) received the branch');
});

// RV-P1-1: crash after a successful push, before the push receipt is durable; remote ref later removed.
test('RV-P1-1 crash after push before receipt fsync, ref later deleted -> reconcile must not report NOT_APPLIED', async () => {
  const gh = GF.fakeGh('rv-gh-'); gh.mode('fail');
  const w = world(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
  // v5.5: push và receipt nằm trong broker: broker chết NGAY SAU push, trước khi ghi receipt.
  const dev = require('../../core/broker-client').client().dev;
  const q = prQuestion(w);
  dev.setFault({ crashAt: 'after_push' });
  try { await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' }); } finally { dev.setFault({}); dev.restart(); }
  const sha = w.run.reviewedCommit;
  gh.mode('ok');
  const rs = restartFromDisk(w);
  console.log(`# RV-P1-1 after restart: ${rs.task.effect.state}/${rs.task.effect.code} receipts=${Object.keys(rs.task.effect.receipts || {})}`);
  git(GF.pathOf(A), 'update-ref', '-d', `refs/heads/${w.run.branchName}`);
  const r = await rs.worker.reconcile(rs.task);
  console.log(`# RV-P1-1 reconcile=${JSON.stringify(r)} commitOnRemote=${landed(A, sha)} effects=${rs.effects}`);
  assert.ok(landed(A, sha), 'precondition: source was sent to A');
  assert.notEqual(rs.task.effect.state, 'NOT_APPLIED', 'push happened but ledger says NOT_APPLIED');
});

// RV-P1-2: same window via ENOSPC on the receipt write (disk stays full until after the effect), no restart.
test('RV-P1-2 ENOSPC on push receipt (persistent), ref later deleted -> reconcile must not report NOT_APPLIED', async () => {
  const gh = GF.fakeGh('rv-gh-'); gh.mode('ok');
  const w = world(); const { A } = twoRemotes(w); git(w.repo, 'remote', 'add', 'origin', A);
  // v5.5: đĩa của BROKER đầy từ ngay sau push (receipt push không ghi bền được) tới hết tác động.
  const dev = require('../../core/broker-client').client().dev;
  const q = prQuestion(w);
  dev.setFault({ failSavesAfter: 'after_push' });
  let r0;
  try { r0 = await w.worker.answer(w.task, { questionId: q.id, choice: 'pr' }); } finally { dev.setFault({}); }
  console.log(`# RV-P1-2 answer=${r0.status} effect=${w.task.effect.state}/${w.task.effect.code} receipts=${Object.keys(w.task.effect.receipts || {})}`);
  git(GF.pathOf(A), 'update-ref', '-d', `refs/heads/${w.run.branchName}`);
  const r = await w.worker.reconcile(w.task);
  console.log(`# RV-P1-2 reconcile=${JSON.stringify(r)} commitOnRemote=${landed(A, w.run.reviewedCommit)} pr=${w.counts.pr}`);
  assert.ok(landed(A, w.run.reviewedCommit), 'precondition: source was sent to A');
  assert.notEqual(w.task.effect.state, 'NOT_APPLIED', 'push happened but ledger says NOT_APPLIED');
});

// RV-P1-3 (informational): merge landed, crash before terminal fsync, owner then resets base branch.
test('RV-P1-3 merge landed, crash before terminal record, base later reset -> reconcile must not report NOT_APPLIED', async () => {
  const w = world();
  const dev = require('../../core/broker-client').client().dev;
  const q = prQuestion(w);
  dev.setFault({ crashAt: 'after_update_ref' });
  try { await w.worker.answer(w.task, { questionId: q.id, choice: 'merge' }); } finally { dev.setFault({}); dev.restart(); }
  const rs = restartFromDisk(w);
  git(w.repo, 'update-ref', 'refs/heads/main', w.run.baseSha);
  const r = await rs.worker.reconcile(rs.task);
  console.log(`# RV-P1-3 after restart+reset: reconcile=${JSON.stringify(r)}`);
  assert.notEqual(rs.task.effect.state, 'NOT_APPLIED', 'merge happened (reflog of target) but ledger says NOT_APPLIED');
  assert.equal(rs.task.effect.state, 'CONFIRMED');
});
