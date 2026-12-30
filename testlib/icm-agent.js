#!/usr/bin/env node
'use strict';
// OD-ICM/1 independent LOCAL FAKE agent (test only; never a live model or API). Each run is a fresh process with
// no memory: it clones the shared ICM repo, reads ONLY the verified, role-scoped projection, does its one step
// against a local target repo and appends a signed handoff to the shared ICM repo. argv[2]: JSON config file.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const icm = require('../core/icm');
const { loadPinned, configFromEnv } = require('../core/icm-service');

const cfgIn = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const ENV = { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' };
const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', `user.name=${cfgIn.agent}`, '-c', 'user.email=agent@invalid', '-c', 'commit.gpgsign=false', ...a], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const run = (cwd, file, args) => { try { return { exit: 0, out: execFileSync(file, args, { cwd, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString() }; } catch (e) { return { exit: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` }; } };

const work = fs.mkdtempSync(path.join(cfgIn.work, `${cfgIn.role}-`));
const icmDir = path.join(work, 'icm');
execFileSync('git', ['clone', '-q', cfgIn.shared, icmDir], { env: ENV });
const pin = { commit: git(icmDir, 'rev-parse', 'HEAD'), tree: git(icmDir, 'rev-parse', 'HEAD^{tree}'), manifestSha: sha(fs.readFileSync(path.join(icmDir, 'icm.json'))) };
const cfg = configFromEnv({ ...cfgIn.env, OPENDUET_ICM_GIT_DIR: path.join(icmDir, '.git'), OPENDUET_ICM_COMMIT: pin.commit, OPENDUET_ICM_TREE: pin.tree, OPENDUET_ICM_MANIFEST_SHA256: pin.manifestSha }, { runMode: 'development' });
const { snap } = loadPinned(cfg);
const ctx = icm.project(snap, { repo: cfgIn.repo, task: cfgIn.task, role: cfgIn.role, limits: cfg.limits });
const lc0 = icm.lifecycle(snap, cfgIn.task);
const chain = lc0.chain;
const last = chain[chain.length - 1] || null;
const key = crypto.createPrivateKey(fs.readFileSync(cfgIn.keyFile));
const artifacts = [{ name: 'context', sha256: ctx.digest, size: ctx.bytes }];
let fields;
const app = path.join(work, 'app');
execFileSync('git', ['clone', '-q', cfgIn.target, app], { env: ENV });
if (cfgIn.role === 'planner') {
  if (last) throw new Error('plan exists');
  const plan = Buffer.from(`# Plan for ${cfgIn.task}\nChange add() in calc.js; run node test.js.\n`);
  artifacts.push({ name: 'plan', sha256: sha(plan), size: plan.length });
  git(app, 'checkout', '-q', lc0.target.commit); // exact base sealed in the task, not whatever HEAD is
  if (git(app, 'rev-parse', 'HEAD^{tree}') !== lc0.target.tree) throw new Error('sealed target tree mismatch');
  fields = { step: 'plan', base: lc0.target, candidate: null, claim: 'proposed' };
} else if (cfgIn.role === 'writer') {
  if (!last || last.step !== 'plan') throw new Error('no plan in shared context');
  git(app, 'checkout', '-q', last.base.commit);
  if (git(app, 'rev-parse', 'HEAD^{tree}') !== last.base.tree) throw new Error('base tree mismatch');
  fs.writeFileSync(path.join(app, 'calc.js'), 'module.exports.add = (a, b) => a + b;\n');
  const t = run(app, process.execPath, ['test.js']);
  git(app, 'commit', '-q', '-am', `fix ${cfgIn.task}`);
  git(app, 'push', '-q', 'origin', `HEAD:refs/heads/cand/${cfgIn.task}`);
  const diff = Buffer.from(git(app, 'diff', last.base.commit, 'HEAD'));
  artifacts.push({ name: 'diff', sha256: sha(diff), size: diff.length });
  fields = { step: 'candidate', parent: last.digest, base: last.base, candidate: { commit: git(app, 'rev-parse', 'HEAD'), tree: git(app, 'rev-parse', 'HEAD^{tree}') }, tests: [{ name: 'node-test', exit: t.exit, logSha256: sha(t.out) }], claim: 'proposed' };
} else if (cfgIn.role === 'reviewer') {
  if (!last || last.step !== 'candidate') throw new Error('no candidate in shared context');
  git(app, 'fetch', '-q', 'origin', `cand/${cfgIn.task}`);
  git(app, 'checkout', '-q', last.candidate.commit);
  const treeOk = git(app, 'rev-parse', 'HEAD^{tree}') === last.candidate.tree;
  const t = run(app, process.execPath, ['test.js']); // independent re-run, not the writer's claim
  fields = { step: 'review', parent: last.digest, base: last.base, candidate: last.candidate, tests: [{ name: 'node-test-independent', exit: t.exit, logSha256: sha(t.out) }], claim: treeOk && t.exit === 0 ? 'pass' : 'fail' };
} else if (cfgIn.role === 'decider') {
  if (!last || last.step !== 'review') throw new Error('no review in shared context');
  fields = { step: 'decision', parent: last.digest, base: last.base, candidate: last.candidate, claim: last.claim === 'pass' ? 'accept' : 'reject' };
} else throw new Error('role');
const body = { schema: icm.SCHEMA.handoff, type: icm.STEPS[fields.step].type, tenant: cfg.tenant, project: cfg.project, task: cfgIn.task, repo: cfgIn.repo, context: snap.context, producer: cfgIn.agent, role: cfgIn.role, generation: snap.generation, parent: null, artifacts, tests: [], ...fields };
const h = { ...body, sig: icm.signBody(key, body) };
const rel = `handoffs/h-${cfgIn.task}-${fields.step}.json`;
const bytes = Buffer.from(`${icm.canonical(h)}\n`);
fs.mkdirSync(path.join(icmDir, 'handoffs'), { recursive: true });
fs.writeFileSync(path.join(icmDir, rel), bytes);
const manifest = JSON.parse(fs.readFileSync(path.join(icmDir, 'icm.json'), 'utf8'));
manifest.entries.push({ id: `h-${cfgIn.task}-${fields.step}`, kind: 'handoff', key: `handoff:${cfgIn.task}:${fields.step}`, path: rel, sha256: sha(bytes), size: bytes.length, repo: cfgIn.repo, roles: [], target: null });
fs.writeFileSync(path.join(icmDir, 'icm.json'), `${icm.canonical(manifest)}\n`);
git(icmDir, 'add', '-A');
git(icmDir, 'commit', '-q', '-m', `${cfgIn.agent} ${fields.step} ${cfgIn.task}`);
git(icmDir, 'push', '-q', 'origin', 'HEAD:main');
process.stdout.write(`${JSON.stringify({ digest: icm.digestOf(body), step: fields.step, claim: fields.claim, contextDigest: ctx.digest, contextItems: ctx.items.map((i) => i.id), pid: process.pid })}\n`);
