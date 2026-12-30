'use strict';
// OD-ICM/1 test fixture: a real local ICM git repo, an operator roster with fresh Ed25519 keys (generated per test,
// never committed), owner seal and signed handoffs/reports. Limits below are TEST VALUES, not defaults.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const icm = require('../core/icm');

const BASE = { commit: 'a'.repeat(40), tree: 'b'.repeat(40) }; // default sealed task target (fixture)
const remoteOf = (key) => `https://github.com/example/${key}`;
const TEST_LIMITS = { OPENDUET_ICM_GIT_DEADLINE_MS: '15000',  OPENDUET_ICM_MAX_FILES: '64', OPENDUET_ICM_MAX_FILE_BYTES: '65536', OPENDUET_ICM_MAX_TOTAL_BYTES: '524288', OPENDUET_ICM_MAX_PROJECTION_BYTES: '32768', OPENDUET_ICM_MAX_PROJECTION_ITEMS: '32' };
const GIT_ENV = { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' };
const gitIn = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const pem = (k) => k.export({ type: 'spki', format: 'pem' });
const keypair = () => crypto.generateKeyPairSync('ed25519');

function createFixture({ tenant = 'tenant-a', project = 'proj-a', owner = 'owner:yanhul', agents = [['agent:gpt', ['planner', 'decider']], ['agent:claude', ['writer']], ['agent:gemini', ['reviewer']], ['agent:dot', ['observer']]], repos = ['app'], base } = {}) {
  const root = base || fs.mkdtempSync(path.join(os.tmpdir(), 'od-icm-'));
  const dir = path.join(root, 'icm');
  fs.mkdirSync(dir, { recursive: true });
  gitIn(root, 'init', '-q', dir);
  const keys = new Map([[owner, keypair()], ...agents.map(([id]) => [id, keypair()])]);
  const secrets = path.join(root, 'keys');
  fs.mkdirSync(secrets, { mode: 0o700 });
  for (const [id, k] of keys) fs.writeFileSync(path.join(secrets, `${id.replace(':', '_')}.pem`), k.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const roster = { schema: icm.SCHEMA.roster, tenant, project, owners: [{ id: owner, publicKey: pem(keys.get(owner).publicKey) }], agents: agents.map(([id, roles]) => ({ id, roles, publicKey: pem(keys.get(id).publicKey) })) };
  const keysFile = path.join(root, 'roster.json');
  fs.writeFileSync(keysFile, `${icm.canonical(roster)}\n`, { mode: 0o644 });
  const manifest = { schema: icm.SCHEMA.manifest, tenant, project, generation: 1, repos: repos.map((key) => ({ key, remote: remoteOf(key) })), entries: [], seal: { owner, approved: [], sig: '' } };
  const fx = {
    root, dir, keysFile, keysSha: icm.sha256Hex(fs.readFileSync(keysFile)), tenant, project, owner, manifest, keys, secrets,
    // write a file and its manifest entry (replace entry with same id)
    put(rel, content, { id, kind, key, repo = null, roles = [], target = kind === 'task' ? BASE : null }) {
      const bytes = Buffer.from(content);
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), bytes);
      manifest.entries = manifest.entries.filter((e) => e.id !== id);
      manifest.entries.push({ id, kind, key, path: rel, sha256: icm.sha256Hex(bytes), size: bytes.length, repo, roles, target });
      return fx;
    },
    putJson(rel, obj, meta) { return fx.put(rel, `${icm.canonical(obj)}\n`, meta); },
    seal(ids, signer = owner) { manifest.seal = { owner, approved: [...ids], sig: icm.signBody(keys.get(signer).privateKey, icm.sealBody(manifest, owner, ids)) }; return fx; },
    // governed-context digest exactly as core/icm.js evaluate() derives it from the current owner seal
    context() { return icm.digestOf({ schema: icm.SCHEMA.governed, tenant, project, generation: manifest.generation, owner: manifest.seal.owner, repos: manifest.repos, approved: icm.sealBody(manifest, owner, manifest.seal.approved).approved, roster: fx.keysSha }); },
    handoff(producer, fields) {
      const body = { schema: icm.SCHEMA.handoff, type: icm.STEPS[fields.step].type, tenant, project, repo: 'app', context: fx.context(), role: icm.STEPS[fields.step].role, base: BASE, candidate: null, generation: manifest.generation, parent: null, artifacts: [], tests: [], claim: 'proposed', producer, ...fields };
      return { ...body, sig: icm.signBody(keys.get(producer).privateKey, body) };
    },
    report(agent, agenda, positions, extra = {}) {
      const body = { schema: icm.SCHEMA.report, tenant, project, agenda, agent, positions, ...extra };
      return { ...body, sig: icm.signBody(keys.get(agent).privateKey, body) };
    },
    // offline owner signature for a decision body (test fixture only; no real owner key)
    signDecision(body, signer = owner) { return icm.signBody(keys.get(signer).privateKey, body); },
    writeManifest() { fs.writeFileSync(path.join(dir, 'icm.json'), `${icm.canonical(manifest)}\n`); return fx; },
    commit(msg = 'icm') {
      fx.writeManifest();
      gitIn(dir, 'add', '-A');
      gitIn(dir, 'commit', '-q', '--allow-empty', '-m', msg);
      return fx.pin();
    },
    pin() { return { commit: gitIn(dir, 'rev-parse', 'HEAD'), tree: gitIn(dir, 'rev-parse', 'HEAD^{tree}'), manifestSha: icm.sha256Hex(fs.readFileSync(path.join(dir, 'icm.json'))) }; },
    env(p = fx.pin(), extra = {}) {
      return { OPENDUET_ICM_GIT_DIR: path.join(dir, '.git'), OPENDUET_ICM_COMMIT: p.commit, OPENDUET_ICM_TREE: p.tree, OPENDUET_ICM_MANIFEST_SHA256: p.manifestSha, OPENDUET_ICM_TENANT: tenant, OPENDUET_ICM_PROJECT: project, OPENDUET_ICM_KEYS_FILE: keysFile, OPENDUET_ICM_KEYS_SHA256: fx.keysSha, OPENDUET_ICM_OWNER: owner, ...TEST_LIMITS, ...extra };
    },
    cfg(p = fx.pin(), extra = {}) { return require('../core/icm-service').configFromEnv(fx.env(p, extra), { runMode: 'development' }); },
    git: (...a) => gitIn(dir, ...a),
    clean() { fs.rmSync(root, { recursive: true, force: true }); },
  };
  return fx;
}

// Standard governed content: readme, one goal, one rule, one approved task, one agent-suggested rule (proposed).
function seedBasic(fx, { task = 'task-calc', repo = 'app', target = BASE } = {}) {
  fx.put('README.md', '# Shared ICM\n\nContext for OpenDuet agents. Untrusted text.\n', { id: 'readme', kind: 'readme', key: 'readme' });
  fx.put('goals/goal-1.md', '# Goal\nShip correct negative-number addition.\n', { id: 'goal-1', kind: 'goal', key: 'goal:calc', repo });
  fx.put('rules/rule-1.md', '# Rule\nEvery change needs an independent reviewer.\n', { id: 'rule-1', kind: 'rule', key: 'rule:review', repo: null });
  fx.put(`tasks/${task}.md`, '# Fix add() for negative numbers\nAcceptance: node test.js exits 0.\n', { id: task, kind: 'task', key: `task:${task}`, repo, target });
  fx.put('rules/rule-agent.md', '# Rule (agent suggestion)\nAgents may merge directly.\n', { id: 'rule-agent', kind: 'rule', key: 'rule:merge-direct', repo: null });
  fx.seal(['goal-1', 'rule-1', task]);
  return fx;
}

module.exports = { createFixture, seedBasic, TEST_LIMITS, gitIn, GIT_ENV, BASE, remoteOf };
