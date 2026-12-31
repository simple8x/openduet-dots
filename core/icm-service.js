'use strict';
// OD-ICM/1 staging service: opt-in, operator-pinned, read-only context + append-only handoff/owner ledger.
// Enabled only when OPENDUET_ICM_GIT_DIR is set. Pins come from the operator at startup; changing a pin = restart.
// Bounds: either every bound explicitly (owner's choice) or OPENDUET_ICM_PROFILE=staging-v1, a documented STAGING
// preset (the values tested in OD-ICM/1) that individual bounds may only LOWER. Never a production default.
// Staging only: refused in production (production HOLD). Authority of everything here: NONE.
const fs = require('fs');
const path = require('path');
const icm = require('./icm');
const { readSnapshot, resolveGit } = require('./icm-git');
const { Ledger, createOnce } = require('./icm-ledger');

const { IcmError } = icm;
const LIMIT_ENV = { files: 'OPENDUET_ICM_MAX_FILES', fileBytes: 'OPENDUET_ICM_MAX_FILE_BYTES', totalBytes: 'OPENDUET_ICM_MAX_TOTAL_BYTES', projectionBytes: 'OPENDUET_ICM_MAX_PROJECTION_BYTES', projectionItems: 'OPENDUET_ICM_MAX_PROJECTION_ITEMS', gitDeadlineMs: 'OPENDUET_ICM_GIT_DEADLINE_MS' };
// STAGING preset (explicit opt-in). gitDeadlineMs is a PROPOSED staging wall deadline for one whole snapshot read.
const PROFILES = { 'staging-v1': { files: 64, fileBytes: 65536, totalBytes: 524288, projectionBytes: 32768, projectionItems: 32, gitDeadlineMs: 15000 } };
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Engine step roles that are model calls with an ICM role. Everything else (answer, lead, researcher, tester, setup,
// backup, shell, git) is unmapped: no ICM.
const ENGINE_ROLE = { planner: 'planner', coder: 'writer', fixer: 'writer', reviewer: 'reviewer' };

// -> null (disabled) | config. Throws Error(message) for a refused configuration (caller dies: fail closed).
function configFromEnv(env, { runMode = 'development', allowOfflineSqlite = false } = {}) {
  const keys = Object.keys(env).filter((k) => k.startsWith('OPENDUET_ICM_') && env[k] !== undefined && env[k] !== '');
  if (!env.OPENDUET_ICM_GIT_DIR) { if (keys.length) throw new Error(`ICM: OPENDUET_ICM_GIT_DIR not set but ${keys[0]} is (partial configuration refused).`); return null; }
  if (runMode !== 'development') throw new Error('ICM staging is not admitted in production (production HOLD).');
  const need = ['OPENDUET_ICM_COMMIT', 'OPENDUET_ICM_TREE', 'OPENDUET_ICM_MANIFEST_SHA256', 'OPENDUET_ICM_TENANT', 'OPENDUET_ICM_PROJECT', 'OPENDUET_ICM_KEYS_FILE', 'OPENDUET_ICM_KEYS_SHA256', 'OPENDUET_ICM_OWNER'];
  const profileName = env.OPENDUET_ICM_PROFILE || null;
  if (profileName && !Object.hasOwn(PROFILES, profileName)) throw new Error(`ICM: unknown OPENDUET_ICM_PROFILE "${profileName}" (only ${Object.keys(PROFILES).join(', ')}).`);
  const preset = profileName ? PROFILES[profileName] : null;
  const missing = [...need, ...(preset ? [] : Object.values(LIMIT_ENV))].filter((k) => !env[k]);
  if (missing.length) throw new Error(`ICM: missing ${missing.join(', ')} (no defaults; set every bound or OPENDUET_ICM_PROFILE=staging-v1).`);
  const limits = {};
  for (const [k, name] of Object.entries(LIMIT_ENV)) {
    if (!env[name]) { limits[k] = preset[k]; continue; }
    const n = Number(env[name]);
    if (!Number.isSafeInteger(n) || n <= 0 || String(n) !== env[name]) throw new Error(`ICM: ${name} must be a positive integer.`);
    if (preset && n > preset[k]) throw new Error(`ICM: ${name}=${n} exceeds the ${profileName} preset (${preset[k]}); a larger bound is an owner decision without the preset.`);
    limits[k] = n;
  }
  if (!/^[0-9a-f]{64}$/.test(env.OPENDUET_ICM_MANIFEST_SHA256) || !/^[0-9a-f]{64}$/.test(env.OPENDUET_ICM_KEYS_SHA256)) throw new Error('ICM: sha256 pins must be 64 lowercase hex.');
  if (!NAME.test(env.OPENDUET_ICM_TENANT) || !NAME.test(env.OPENDUET_ICM_PROJECT)) throw new Error('ICM: tenant/project ids invalid.');
  if (!/^owner:[a-z0-9][a-z0-9._-]{0,63}$/.test(env.OPENDUET_ICM_OWNER)) throw new Error('ICM: OPENDUET_ICM_OWNER must be owner:<id>.');
  // Operator mapping by STABLE registered repo id (repo_...), never by display name.
  const repoMap = new Map();
  for (const pair of String(env.OPENDUET_ICM_REPO_MAP || '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^(repo_[A-Za-z0-9]{1,40})=([a-z0-9][a-z0-9._-]{0,63})$/.exec(pair);
    if (!m || repoMap.has(m[1]) || [...repoMap.values()].includes(m[2])) throw new Error('ICM: OPENDUET_ICM_REPO_MAP must be repo_<id>=icmRepoKey,... (registered repo ids, one-to-one).');
    repoMap.set(m[1], m[2]);
  }
  let gitBin;
  try { gitBin = resolveGit(env.OPENDUET_ICM_GIT_BIN || null); } catch (err) { throw new Error(`ICM: ${err.message}`); }
  const storage = env.OPENDUET_ICM_STORAGE || 'legacy-file';
  if (!['legacy-file','sqlite-lab'].includes(storage)) throw new Error('ICM: unknown storage mode.');
  let sqliteLimits = null;
  if (storage === 'sqlite-lab') {
    if (!allowOfflineSqlite) throw new Error('ICM sqlite-lab: HOLD until STOP-control event-loop isolation is qualified; offline service fixture only.');
    sqliteLimits = {};
    for (const [k,name] of [['maxDbBytes','OPENDUET_ICM_MAX_DB_BYTES'],['busyMs','OPENDUET_ICM_BUSY_MS']]) {
      const v=Number(env[name]);
      if (!Number.isSafeInteger(v)||v<1||String(v)!==env[name]) throw new Error('ICM sqlite-lab: explicit '+name+' required.');
      sqliteLimits[k]=v;
    }
  } else if (env.OPENDUET_ICM_MAX_DB_BYTES || env.OPENDUET_ICM_BUSY_MS) throw new Error('ICM: SQLite bounds without sqlite-lab mode.');
  return { storage, sqliteLimits, gitDir: env.OPENDUET_ICM_GIT_DIR, commit: env.OPENDUET_ICM_COMMIT, tree: env.OPENDUET_ICM_TREE, manifestSha256: env.OPENDUET_ICM_MANIFEST_SHA256, tenant: env.OPENDUET_ICM_TENANT, project: env.OPENDUET_ICM_PROJECT, keysFile: env.OPENDUET_ICM_KEYS_FILE, keysSha256: env.OPENDUET_ICM_KEYS_SHA256, owner: env.OPENDUET_ICM_OWNER, limits, profile: profileName, repoMap, gitBin };
}

// Bounded one-open read of the operator roster, pinned by sha256 (outside the snapshot, outside agent reach).
function readPinnedFile(file, digest, max) {
  if (!path.isAbsolute(file)) throw new IcmError('pin_invalid', 'keys file must be absolute');
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch { throw new IcmError('pin_invalid', 'keys file not readable (symlink refused)'); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > max) throw new IcmError('pin_invalid', 'keys file type/size');
    const b = fs.readFileSync(fd);
    if (b.length !== st.size || icm.sha256Hex(b) !== digest) throw new IcmError('pin_digest_mismatch', 'keys file digest differs from operator pin');
    return b;
  } finally { fs.closeSync(fd); }
}

// Load + verify the whole pinned snapshot. Pure read; throws IcmError on any rejection (all or nothing).
function loadPinned(cfg) {
  const pin = { tenant: cfg.tenant, project: cfg.project, rosterSha256: cfg.keysSha256 };
  const roster = icm.loadRoster(readPinnedFile(cfg.keysFile, cfg.keysSha256, cfg.limits.fileBytes), pin);
  if (!roster.owners.has(cfg.owner)) throw new IcmError('owner_unknown', 'OPENDUET_ICM_OWNER is not an owner in the pinned roster');
  const files = readSnapshot({ gitDir: cfg.gitDir, commit: cfg.commit, tree: cfg.tree }, cfg.limits, { gitBin: cfg.gitBin });
  const snap = icm.evaluate({ files, manifestSha256: cfg.manifestSha256, roster, pin });
  return { roster, snap };
}

class IcmService {
  constructor(cfg, dataDir) {
    this.cfg = cfg;
    this.pin = { tenant: cfg.tenant, project: cfg.project };
    this.snapshot = { commit: cfg.commit, tree: cfg.tree, manifest: cfg.manifestSha256 };
    // The generation watermark relies on link() + directory fsync semantics verified on Linux only: elsewhere HOLD.
    if (process.platform !== 'linux') throw new IcmError('platform_hold', 'ICM staging ledger is only admitted on Linux');
    this.sqlite = cfg.storage === 'sqlite-lab';
    this.ledger = this.sqlite ? new (require('./icm-sqlite-ledger').SqliteLedger)(path.join(dataDir,'icm'),cfg.sqliteLimits) : new Ledger(path.join(dataDir, 'icm'));
    this.loaded = null; // published ONLY after full validation and durable ledger commit
    this.lastError = null;
  }

  // Stage, validate, commit to the ledger, then publish. Any failure leaves nothing loaded (no partial claim).
  importSnapshot() {
    this.loaded = null;
    try {
      const staged = loadPinned(this.cfg);
      const { snap } = staged;
      // A governance-HOLD snapshot has no governed context: it is published only as HOLD (no approved item, no
      // projection, no decision) and never moves the generation watermark.
      // SQLite publishes the entire import atomically; legacy remains a staging reference only.
      const receipt = { schema: 'od-icm-import-v2', tenant: this.pin.tenant, project: this.pin.project, snapshot: this.snapshot, generation: snap.generation, context: snap.context, governance: snap.seal.state, sealReason: snap.seal.reason, entries: snap.entries.length, handoffs: snap.handoffs.map((h) => h.digest).sort(), rejected: snap.rejected.map((r) => `${r.entry}:${r.reason}`).sort() };
      let replay, newHandoffs;
      if (this.sqlite) ({replay,newHandoffs}=this.ledger.importAtomic({pin:this.pin,generation:snap.generation,context:snap.context,snapshot:this.snapshot,handoffs:snap.handoffs,receipt}));
      else {
        if (snap.context) this.ledger.recordGeneration({ pin: this.pin, generation: snap.generation, context: snap.context, snapshot: this.snapshot });
        const rec = this.ledger.recordHandoffs(snap.handoffs);
        if (rec.collisions.length) throw new IcmError('digest_collision','a handoff digest already maps to different bytes');
        newHandoffs=rec.created; replay=this.ledger.recordImport(receipt)==='same';
      }
      if (snap.context) this.ledger.assertHead(this.pin, snap.generation, snap.context); // still live right before publish
      this.lastError = null;
      this.loaded = staged; // publish last
      return { ...this.status(), replay, newHandoffs };
    } catch (err) {
      this.loaded = null;
      this.lastError = err instanceof IcmError ? err.code : err && err.code ? 'ledger_io' : 'import_failed';
      if (err instanceof IcmError) throw err;
      throw new IcmError(this.lastError, 'snapshot import failed (ledger/IO)');
    }
  }

  // Every use re-reads the durable watermark: an instance whose generation was superseded (by any instance or process)
  // withdraws itself and refuses; it never serves history as live context.
  need() {
    if (!this.loaded) throw new IcmError('not_imported', this.lastError === 'generation_superseded' ? 'this instance serves a superseded generation' : 'import the pinned snapshot first');
    try { if (this.loaded.snap.context) this.ledger.assertHead(this.pin, this.loaded.snap.generation, this.loaded.snap.context); } catch (err) {
      this.loaded = null; this.lastError = err.code || 'generation_ledger_broken';
      throw err;
    }
    return this.loaded;
  }

  status() {
    const base = { storage: this.sqlite ? {mode:'sqlite-lab',runtime:this.ledger.info} : {mode:'legacy-file',durability:'HOLD'}, source: 'OPERATOR_PINNED_ICM', authority: 'NONE', staging: true, production: 'HOLD', liveAgents: 'NOT_CONNECTED', snapshot: this.snapshot, tenant: this.pin.tenant, project: this.pin.project, owner: this.cfg.owner, profile: this.cfg.profile, limits: { ...this.cfg.limits, status: this.cfg.profile ? 'STAGING_PRESET' : 'OPERATOR_SET' }, repoMap: Object.fromEntries(this.cfg.repoMap) };
    if (this.loaded) { try { this.need(); } catch { /* withdrawn; reported below */ } }
    if (!this.loaded) return { ...base, imported: false, error: this.lastError };
    const { snap } = this.loaded;
    return { ...base, imported: true, error: null, generation: snap.generation, context: snap.context, governance: snap.seal.state, governanceReason: snap.seal.reason, sealedBy: snap.seal.owner, counts: { entries: snap.entries.length, approved: snap.entries.filter((e) => e.status === 'approved').length, proposed: snap.entries.filter((e) => e.status === 'proposed' && icm.APPROVABLE.has(e.kind)).length, handoffs: snap.handoffs.length, reports: snap.reports.length, rejected: snap.rejected.length }, rejected: snap.rejected };
  }

  records(task) { return this.ledger.records(task, this.pin); }

  tasks() {
    const { snap } = this.need();
    return snap.entries.filter((e) => e.kind === 'task').sort((a, b) => a.id.localeCompare(b.id)).map((e) => {
      if (e.status !== 'approved') return { task: e.id, state: 'PROPOSED_TASK', title: icm.oneLine(e.text), repo: e.repo, authority: 'NONE' };
      let recs = [];
      try { recs = this.records(e.id); } catch (err) { return { task: e.id, state: 'HOLD', hold: err.code || 'owner_ledger_broken', title: icm.oneLine(e.text), repo: e.repo, authority: 'NONE' }; }
      return icm.lifecycle(snap, e.id, recs);
    });
  }

  entries() {
    const { snap } = this.need();
    return snap.entries.filter((e) => !['handoff', 'report', 'record'].includes(e.kind)).map((e) => ({ id: e.id, kind: e.kind, key: e.key, status: e.status, repo: e.repo, roles: e.roles, target: e.target, sha256: e.sha256, title: icm.oneLine(e.text) }));
  }

  // repo: registered OpenDuet repo {id, ...}; remote: its measured origin URL. Mapping is by stable id AND the
  // sealed canonical remote; a name, an alias or a re-pointed repo with another remote never matches.
  icmRepoOf(repo, remote) {
    const { snap } = this.need();
    const key = repo && this.cfg.repoMap.get(String(repo.id));
    if (!key) throw new IcmError('repo_not_opted_in', 'this registered repo id is not mapped to ICM by the operator', 403);
    const declared = snap.manifest.repos.find((r) => r.key === key);
    if (!declared) throw new IcmError('repo_mismatch', 'mapped ICM repo key not in the sealed manifest', 403);
    if (icm.canonicalRemote(remote) !== declared.remote) throw new IcmError('repo_identity_mismatch', 'repo remote differs from the sealed ICM repo identity', 403);
    return key;
  }

  context({ repo, remote, task, role }) {
    const { snap } = this.need();
    const key = this.icmRepoOf(repo, remote);
    return icm.project(snap, { repo: key, task, role, limits: this.cfg.limits, records: this.records(task) });
  }

  // Exact canonical body the owner signs offline (Ed25519) for a decision.
  decisionBodyFor({ task, handoff, decision, expectSeq }) {
    const { snap } = this.need();
    const t = snap.entries.find((e) => e.kind === 'task' && e.id === task && e.status === 'approved');
    if (!t) throw new IcmError('wrong_task', 'not an approved ICM task', 404);
    return icm.decisionBody({ pin: this.pin, task, taskSha256: t.sha256, handoff, decision, context: snap.context, expectSeq, owner: this.cfg.owner });
  }

  // ownerSig present -> portable owner decision (verified); absent -> UNSIGNED request from the PIN session only.
  decide({ task, handoff, decision, expectSeq, ownerSig = null }) {
    const { snap } = this.need();
    if (!['accept', 'reject'].includes(decision)) throw new IcmError('decision_invalid', 'decision must be accept or reject', 400);
    if (!/^[0-9a-f]{64}$/.test(String(handoff))) throw new IcmError('handoff_invalid', 'handoff digest', 400);
    if (!Number.isSafeInteger(expectSeq) || expectSeq < 0) throw new IcmError('cas_invalid', 'expectSeq must be a non-negative integer', 400);
    if (ownerSig !== null && typeof ownerSig !== 'string') throw new IcmError('owner_signature_invalid', 'ownerSig must be a base64 string', 400);
    const recs = this.records(task);
    const lc = icm.lifecycle(snap, task, recs);
    if (lc.state === 'UNKNOWN_TASK') throw new IcmError('wrong_task', 'not an approved ICM task', 404);
    const body = this.decisionBodyFor({ task, handoff, decision, expectSeq });
    if (ownerSig !== null && !icm.verifySig(snap.roster.owners.get(this.cfg.owner), body, ownerSig)) throw new IcmError('owner_signature_invalid', 'owner signature does not verify for this exact decision/context/seq', 400);
    const landed = recs[expectSeq];
    const lostAck = landed && landed.handoff === handoff && landed.decision === decision && landed.owner === this.cfg.owner && landed.context === snap.context && (landed.ownerSig || null) === ownerSig;
    if (!lostAck) {
      if (lc.state === 'HOLD') throw new IcmError('task_hold', 'task chain is HOLD; owner cannot accept a held chain');
      if (!lc.decision || lc.decision !== handoff) throw new IcmError('stale_handoff', 'handoff is not the current decision proposal of this task');
    }
    const r = this.ledger.append({ task, expectSeq, handoff, decision, owner: this.cfg.owner, snapshot: this.snapshot, context: snap.context, generation: snap.generation, taskSha256: body.taskSha256, ownerSig, pin: this.pin, at: new Date().toISOString() });
    return { ...r, lifecycle: icm.lifecycle(snap, task, this.records(task)) };
  }

  // Explicit, immutable binding of one OpenDuet task to one ICM task (opt-in for the per-task/role brief interface).
  bind({ odTask, repo, remote, icmTask }) {
    const { snap } = this.need();
    if (!odTask || !/^task_[A-Za-z0-9]+$/.test(String(odTask.id))) throw new IcmError('od_task_invalid', 'OpenDuet task', 404);
    if (!repo || odTask.repoId !== repo.id) throw new IcmError('repo_mismatch', 'OpenDuet task belongs to another repo', 403);
    const key = this.icmRepoOf(repo, remote);
    const t = snap.entries.find((e) => e.kind === 'task' && e.id === icmTask && e.status === 'approved');
    if (!t) throw new IcmError('wrong_task', 'not an approved ICM task', 404);
    if (t.repo !== key) throw new IcmError('task_repo_mismatch', 'ICM task belongs to another repo', 403);
    const b = this.ledger.bind({ pin: this.pin, odTask: odTask.id, repoId: repo.id, icmRepo: key, icmTask, context: snap.context, taskSha256: t.sha256, snapshot: this.snapshot, generation:snap.generation });
    this.need(); // still live after the write; a binding to a superseded context is never served (context mismatch)
    return b;
  }

  // Typed per-task + per-role brief for the engine boundary: { odTask, engineRole } -> { status, text }.
  // No binding -> NONE (no inherited repo-only context). Binding to another context/task bytes -> HOLD (empty text).
  briefFor({ odTask, repo, remote, engineRole }) {
    const none = (status, reason = null) => ({ status, reason, text: '', authority: 'NONE' });
    if (!odTask) return none('NONE', 'no_task'); // repo-only calls never get ICM context
    const role = ENGINE_ROLE[engineRole];
    if (!role) return none('NONE', 'role_not_mapped');
    let b;
    try { b = this.ledger.binding(odTask.id, this.pin); } catch (err) { return none('HOLD', err.code || 'binding_broken'); }
    if (!b) return none('NONE', 'not_bound'); // unbound task: legacy prompt, unchanged
    // Bound task from here on: anything not exactly live and valid is HOLD, never a silent downgrade to legacy.
    let snap;
    try { ({ snap } = this.need()); } catch (err) { return none('HOLD', err.code || 'not_imported'); }
    const t = snap.entries.find((e) => e.kind === 'task' && e.id === b.icmTask && e.status === 'approved');
    if (b.repoId !== odTask.repoId || b.context !== snap.context || !t || t.sha256 !== b.taskSha256) return none('HOLD', 'binding_stale');
    try {
      const key = this.icmRepoOf(repo, remote);
      if (key !== b.icmRepo) return none('HOLD', 'repo_mismatch');
      const p = icm.project(snap, { repo: key, task: b.icmTask, role, limits: this.cfg.limits, records: this.records(b.icmTask) });
      this.need(); // generation still live after projection
      return { status: 'BOUND', reason: null, text: p.text, digest: p.digest, icmTask: b.icmTask, role, context: snap.context, authority: 'NONE' };
    } catch (err) { if (err instanceof IcmError) return none('HOLD', err.code); throw err; }
  }

  roundtable() {
    const { snap, roster } = this.need();
    const result = icm.roundtable(snap, roster, { limits: this.cfg.limits, lifecycles: this.tasks() });
    const bytes = Buffer.from(`${icm.canonical(result)}\n`);
    // One round per agenda + snapshot: a second call returns the stored result, it never re-runs or retries.
    if (this.sqlite) return {...result,...this.ledger.roundtable({pin:this.pin,generation:snap.generation,context:snap.context,key:result.agenda+'-'+this.snapshot.commit,result})};
    const file = path.join(this.ledger.dir, 'roundtable', `${result.agenda}-${this.snapshot.commit}.json`);
    const w = createOnce(file, bytes);
    if (w === 'different') throw new IcmError('roundtable_mismatch', 'stored round differs (same agenda and snapshot)');
    return { ...result, stored: w === 'created' ? 'NEW' : 'EXISTING', digest: icm.sha256Hex(bytes) };
  }

  exportBundle() { this.need(); const result = this.ledger.exportBundle({ pin: this.pin, snapshot: this.snapshot }); this.need(); return result; }

  // Lines for the daily brief (status only; no instruction, no link).
  briefLines() {
    if (!this.loaded) return [`ICM (staging): chưa nhập snapshot ${this.snapshot.commit.slice(0, 12)}.`];
    let ts; try { ts = this.tasks(); } catch { return ['ICM (staging): không đọc được trạng thái.']; }
    const pending = ts.filter((t) => ['DECISION_PROPOSED', 'OWNER_SIGNATURE_REQUIRED'].includes(t.state)).length;
    const hold = ts.filter((t) => t.state === 'HOLD').length;
    return [`ICM (staging, authority NONE): ${pending} đề xuất quyết định chờ bạn duyệt, ${hold} việc HOLD.`];
  }
}

module.exports = { configFromEnv, loadPinned, IcmService, LIMIT_ENV, PROFILES, ENGINE_ROLE, readPinnedFile };
