'use strict';
// Reviewer harness (independent of the writer's test/v544.test.js), từ phiên reviewer riêng (REJECT 0b0ff5c). Code under test is chosen by ROOT
// (a plain `git archive` of 54cee33 or 0b0ff5c). Real git: repo + local bare remotes. Fake gh only
// (never calls GitHub). Everything persisted goes to a real JSON file on disk.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(process.env.ROOT || path.join(__dirname, '..', '..'));
if (!ROOT || !fs.existsSync(path.join(ROOT, 'orchestrator.js'))) throw new Error('set ROOT to a source tree');
const req = (p) => require(path.join(ROOT, p));
const T = req('core/tasks');
const { Worker } = req('core/worker');
const { Goals } = req('core/goals');
const G = req('core/git');
const E = req('orchestrator');
const { tmp, makeRepo, git } = req('testlib/e2e');
const IS_NEW = typeof E.effectBinding === 'function';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(10); } return false; }

// v5.4.5 (đưa vào regression của repo): gh giả và remote dùng chung testlib/ghfake.js. gh giả trả JSON cho pr view/list như
// gh thật (bản gốc của reviewer chỉ in URL); remote là URL dạng GitHub chuyển hướng sang bare cục bộ (url.insteadOf), vì PR giờ
// cần repo GitHub đích suy từ URL remote đã duyệt. remoteRef nhận URL đó và đọc bare thật. Mọi assert giữ nguyên ý nghĩa.
const GF = req('testlib/ghfake');
const fakeGh = () => GF.fakeGh('rv-gh-');
const bare = (base) => GF.ghBare(base, git);
const remoteRef = (remote, ref) => { try { return git(GF.pathOf(remote), 'rev-parse', '--verify', '-q', ref); } catch { return null; } };
const isAnc = (repo, a, b) => { try { git(repo, 'merge-base', '--is-ancestor', a, b); return true; } catch { return false; } };

function sealedEvidence(run) {
  return T.sealEvidence({
    tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [],
    test: { command: run.testCmd, exit: 0, tree: run.reviewedTree, base: run.baseSha, commit: run.reviewedCommit, readOnly: true, sandbox: { active: true, profile: 'engine', failClosed: false }, config: IS_NEW ? E.testConfigDigest(run) : undefined },
    reviewReadOnly: true, reviewConfig: IS_NEW ? E.testConfigDigest(run) : undefined,
    reviewTree: run.reviewedTree, commit: run.reviewedCommit, base: run.baseSha, reviewer: 'codex', writer: 'codex',
  });
}

// One /work task, tested + reviewed on real git, waiting for Merge/PR. state file = real disk file.
function world({ auto = false, engineWrap = (e) => e, persistHook = null, stateFile = null, existing = null } = {}) {
  const box = {};
  let repo; let task; const tasks = new Map();
  if (existing) {
    for (const t of existing.tasks) tasks.set(t.id, t);
    task = tasks.get(existing.taskId); repo = task.repoCwd;
  } else {
    repo = makeRepo();
    const runId = T.newId('run');
    const wt = E.createWorktree(repo, runId);
    fs.writeFileSync(path.join(wt.worktreePath, 'feature.js'), 'module.exports = 42;\n');
    const run = { id: runId, repoCwd: repo, ...wt, title: 'rv', goal: 'rv', agents: { coder: 'codex', reviewer: 'codex' }, agentLabels: {}, models: {}, testCmd: 'true', maxRetries: 0, steps: [], notes: [], status: 'await_merge', useWorktree: true, summary: 'ok' };
    E.pinReviewed(run);
    run.evidence = sealedEvidence(run);
    task = Object.assign(T.newTask({ objective: 'rv', repoId: 'repo_a', baseBranch: 'main' }), { kind: 'work', state: 'working', repoCwd: repo, repoIdentity: G.identity(repo), grant: { edit: true, by: 'user_command' } });
    task.run = run; run.taskId = task.id; tasks.set(task.id, task);
  }
  const file = stateFile || path.join(tmp('rv-state-'), 'state.json');
  const store = { file, flushes: 0 };
  const persist = () => {
    store.flushes++;
    fs.writeFileSync(file + '.tmp', JSON.stringify([...tasks.values()]));
    fs.renameSync(file + '.tmp', file);
    if (persistHook) persistHook({ task, tasks, repo, store });
  };
  const repoCfg = { id: 'repo_a', name: 'a', cwd: repo, trust: 'trusted', testCmd: 'true' };
  const orch = new E.Orchestrator({ agents: [{ id: 'codex', installed: true }], getConnection: () => null, readMemory: () => '', appendMemory() {}, onRunUpdate: (r) => box.worker && box.worker.sync(r), onStepOutput() {}, onNotify() {} });
  const counts = { merge: 0, pr: 0 };
  const base = { isGitRepo: () => true, worktreeTree: (r) => E.worktreeTree(r), mergeRun: (r, b) => { counts.merge++; return E.mergeRun(r, b); }, cleanupWorktree: (r) => E.cleanupWorktree(r) };
  if (IS_NEW) Object.assign(base, { effectBinding: (r) => E.effectBinding(r), testConfigDigest: (r) => E.testConfigDigest(r) });
  const engine = engineWrap(base);
  const rules = auto ? [{ class: 'shared', mode: 'allow' }, { class: 'shared', mode: 'allow', auto: true }] : [{ class: 'shared', mode: 'allow' }];
  const worker = new Worker({ orchestrator: orch, engine, git: G, getRepo: () => repoCfg, getRules: () => rules, getTask: (id) => tasks.get(id), journal: { append() {} }, onChange() {}, trustOk: () => true, persistApproval: persist });
  box.worker = worker;
  const goals = new Goals({ getTasks: () => [...tasks.values()], getTask: (id) => tasks.get(id), worker, onChange() {}, journal: { append() {} } });
  return { repo, run: task.run, task, tasks, worker, orch, engine, counts, store, goals, persist, repoCfg };
}
const load = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const mergeOpts = (t) => (t.question ? t.question.options.map((o) => o.id).filter((id) => ['merge', 'pr'].includes(id)) : []);

module.exports = { ROOT, IS_NEW, T, Worker, Goals, G, E, tmp, makeRepo, git, fakeGh, bare, remoteRef, isAnc, world, load, mergeOpts, sleep, until, sealedEvidence };
