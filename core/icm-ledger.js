'use strict';
// OD-ICM/1: local append-only ledger (server data dir, never the shared snapshot, never pushed).
//  - handoffs/<digest>.json   content-addressed copy of every verified handoff seen (same digest = same bytes)
//  - imports/<commit>.json    import receipt per pinned snapshot
//  - records/<task>/<seq>.json owner records (accept/reject), hash-chained (prev = sha256 of previous record
//                              bytes). Append is compare-and-swap: seq N+1 is created with link() (atomic,
//                              fails if it exists), so two writers for the same seq cannot both win, across
//                              processes too. No overwrite, no delete, no last-write-wins.
// An owner record is a decision ABOUT context; it is not an approval of any effect, grant, cost or run.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { IcmError, SCHEMA, canonical, parseCanonical, sha256Hex } = require('./icm');

const fail = (code, msg, status) => { throw new IcmError(code, msg, status); };
const SEQ = (n) => String(n).padStart(6, '0');
const TASK = /^[a-z][a-z0-9-]{0,63}$/;
// Hard protocol safety ceiling (not a production tuning default). Persisted metadata is bounded on both write and read.
const MAX_ENTRY_BYTES = 16 * 1024 * 1024;

// Only a genuinely absent directory is empty. Never follow symlinks or turn I/O/corruption into an empty ledger.
function listDir(dir, code = 'ledger_broken') {
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) fail(code, 'ledger container is not a real directory');
    return fs.readdirSync(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    if (err instanceof IcmError) throw err;
    fail(code, 'ledger directory is not readable');
  }
}

function fsyncDir(dir) { if (process.platform !== 'linux') return; const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
// Create `file` with exactly `bytes`, atomically, only if absent. -> 'created' | 'same' | 'different'
function createOnce(file, bytes) {
  if (bytes.length > MAX_ENTRY_BYTES) fail('ledger_broken', 'ledger entry exceeds safety ceiling');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.linkSync(tmp, file); fsyncDir(path.dirname(file)); return 'created'; } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    return readFile(file).equals(bytes) ? 'same' : 'different';
  } finally { fs.rmSync(tmp, { force: true }); }
}
function readFile(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (err) { if (err.code === 'ENOENT') throw err; fail('ledger_broken', 'ledger entry cannot be opened safely'); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < 1 || st.size > MAX_ENTRY_BYTES) fail('ledger_broken', 'ledger entry type or size');
    const bytes = Buffer.alloc(st.size);
    let off = 0;
    while (off < bytes.length) { const n = fs.readSync(fd, bytes, off, bytes.length - off, off); if (!n) fail('ledger_broken', 'ledger entry shortened'); off += n; }
    const extra = Buffer.alloc(1);
    const after = fs.fstatSync(fd);
    if (fs.readSync(fd, extra, 0, 1, off) || after.size !== st.size || after.mtimeMs !== st.mtimeMs || after.ctimeMs !== st.ctimeMs) fail('ledger_broken', 'ledger entry changed while reading');
    return bytes;
  } finally { fs.closeSync(fd); }
}

class Ledger {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) fail('ledger_broken', 'ledger dir must be a real directory');
  }

  // -> { created, same, collisions: [digest] }
  recordHandoffs(handoffs) {
    const out = { created: 0, same: 0, collisions: [] };
    for (const h of handoffs) {
      const r = createOnce(path.join(this.dir, 'handoffs', `${h.digest}.json`), Buffer.from(`${canonical(h.body)}\n`));
      if (r === 'created') out.created++; else if (r === 'same') out.same++; else out.collisions.push(h.digest);
    }
    return out;
  }

  // Immutable generation identity: one governed context per generation, and generations never go backwards.
  // A reseal with the same generation but different governed content, or an older generation, is HOLD (no silent rollback).
  // Durable generation watermark shared by every service instance/process on this data dir: the highest recorded
  // generation and its governed context. Read on EVERY use, never cached, so a newer generation recorded by any
  // instance invalidates all older ones immediately (fail closed: unreadable/corrupt head -> error, not "no head").
  head(pin) {
    const dir = path.join(this.dir, 'generations');
    const names = listDir(dir, 'generation_ledger_broken');
    const gens = names.filter((n) => /^\d{6,}\.json$/.test(n)).map((n) => Number(n.slice(0, -5))).sort((a, b) => b - a);
    if (!gens.length) return null;
    const g = gens[0];
    const b = parseCanonical(readFile(path.join(dir, `${String(g).padStart(6, '0')}.json`)), `generation ${g}`);
    if (b.schema !== 'od-icm-generation-v1' || b.generation !== g || b.tenant !== pin.tenant || b.project !== pin.project) fail('generation_ledger_broken', 'generation watermark record does not match');
    return { generation: g, context: b.context };
  }

  // Fails closed unless (generation, context) IS the current watermark.
  assertHead(pin, generation, context) {
    const h = this.head(pin);
    if (!h || h.generation !== generation || h.context !== context) fail('generation_superseded', `ICM generation ${generation} is no longer the live generation${h ? ` (live: ${h.generation})` : ''}`);
  }

  recordGeneration({ pin, generation, context, snapshot }) {
    const dir = path.join(this.dir, 'generations');
    const h0 = this.head(pin);
    if (h0 && h0.generation > generation) fail('generation_rollback', `snapshot generation ${generation} is older than an imported generation`);
    const body = { schema: 'od-icm-generation-v1', tenant: pin.tenant, project: pin.project, generation, context };
    const r = createOnce(path.join(dir, `${String(generation).padStart(6, '0')}.json`), Buffer.from(`${canonical(body)}\n`));
    if (r === 'different') fail('generation_rebound', `generation ${generation} was already sealed with different governed content; the owner must issue a new generation`);
    this.assertHead(pin, generation, context); // a concurrent newer import wins; this one fails closed
    return { ...body, snapshot, recorded: r };
  }

  recordImport(receipt) {
    const r = createOnce(path.join(this.dir, 'imports', `${receipt.snapshot.commit}.json`), Buffer.from(`${canonical(receipt)}\n`));
    if (r === 'different') fail('import_replay_mismatch', 'same commit imported earlier with a different result');
    return r;
  }

  // Validated chain of owner records for one task (oldest first). Broken chain -> HOLD for the task.
  records(task, pin) {
    if (!TASK.test(task)) fail('wrong_task', 'task id', 400);
    const dir = path.join(this.dir, 'records', task);
    // Check both levels, including the records container: a child lookup must never follow a symlink.
    listDir(path.join(this.dir, 'records'), 'owner_ledger_broken');
    let names = listDir(dir, 'owner_ledger_broken');
    names = names.filter((n) => !n.includes('.tmp-')).sort();
    const out = []; let prev = null;
    names.forEach((n, i) => {
      if (n !== `${SEQ(i + 1)}.json`) fail('owner_ledger_broken', `record sequence gap at ${n}`);
      const bytes = readFile(path.join(dir, n));
      const r = parseCanonical(bytes, `record ${task}/${n}`);
      if (r.schema !== SCHEMA.record || r.task !== task || r.seq !== i + 1 || r.prev !== prev || r.tenant !== pin.tenant || r.project !== pin.project) fail('owner_ledger_broken', `record ${task}/${n} does not chain`);
      prev = sha256Hex(bytes);
      out.push({ ...r, digest: prev });
    });
    return out;
  }

  // CAS append. expectSeq = number of records the owner saw. Lost ACK (same request retried after it landed)
  // returns the landed record with idempotent: true; anything else that lost the race is a conflict.
  append({ task, expectSeq, handoff, decision, owner, snapshot, context, taskSha256, ownerSig = null, pin, at, generation }) {
    if (!Number.isSafeInteger(expectSeq) || expectSeq < 0) fail('cas_invalid', 'expectSeq must be a non-negative integer', 400);
    this.assertHead(pin, generation, context);
    const existing = this.records(task, pin);
    const same = (r) => r.handoff === handoff && r.decision === decision && r.owner === owner && r.context === context && (r.ownerSig || null) === ownerSig;
    if (expectSeq < existing.length) {
      const landed = existing[expectSeq];
      if (same(landed)) return { record: landed, idempotent: true };
      fail('cas_conflict', `owner ledger moved: seq ${existing.length}, you saw ${expectSeq}`);
    }
    if (expectSeq > existing.length) fail('cas_conflict', `owner ledger is at seq ${existing.length}, not ${expectSeq}`);
    const rec = { schema: SCHEMA.record, tenant: pin.tenant, project: pin.project, task, seq: expectSeq + 1, prev: existing.length ? existing[existing.length - 1].digest : null, handoff, decision, owner, context, taskSha256, ownerSig, authn: ownerSig ? 'OWNER_ED25519' : 'OPENDUET_PIN_SESSION_UNSIGNED', snapshot, evidence: 'UNVERIFIED_AGENT_CLAIMS', authority: 'NONE', at };
    const bytes = Buffer.from(`${canonical(rec)}\n`);
    const r = createOnce(path.join(this.dir, 'records', task, `${SEQ(rec.seq)}.json`), bytes);
    // Raced with a newer generation: the record is bound to the old context (never counts there); report failure.
    this.assertHead(pin, generation, context);
    if (r === 'created' || r === 'same') return { record: { ...rec, digest: sha256Hex(bytes) }, idempotent: r === 'same' };
    // Lost the race to another writer for the same seq: idempotent only if it wrote the same decision.
    const landed = this.records(task, pin)[expectSeq];
    if (landed && same(landed)) return { record: landed, idempotent: true };
    return fail('cas_conflict', 'another owner record landed first for this seq');
  }

  // One immutable binding per OpenDuet task (explicit owner opt-in). Rebinding the same task differently is HOLD.
  bind({ pin, odTask, repoId, icmRepo, icmTask, context, taskSha256, snapshot }) {
    if (!/^task_[A-Za-z0-9]+$/.test(odTask)) fail('od_task_invalid', 'OpenDuet task id', 400);
    const body = { schema: 'od-icm-binding-v1', tenant: pin.tenant, project: pin.project, odTask, repoId, icmRepo, icmTask, context, taskSha256, snapshot, authority: 'NONE' };
    const r = createOnce(path.join(this.dir, 'bindings', `${odTask}.json`), Buffer.from(`${canonical(body)}\n`));
    if (r === 'different') fail('binding_conflict', 'this OpenDuet task is already bound to other ICM context');
    return { ...body, idempotent: r === 'same' };
  }

  binding(odTask, pin) {
    if (!/^task_[A-Za-z0-9]+$/.test(String(odTask))) return null;
    let bytes;
    try { bytes = readFile(path.join(this.dir, 'bindings', `${odTask}.json`)); } catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    const b = parseCanonical(bytes, `binding ${odTask}`);
    if (b.schema !== 'od-icm-binding-v1' || b.odTask !== odTask || b.tenant !== pin.tenant || b.project !== pin.project) fail('binding_broken', 'binding does not match');
    return b;
  }

  allRecordTasks() {
    const root = path.join(this.dir, 'records');
    const tasks = listDir(root, 'owner_ledger_broken');
    for (const task of tasks) {
      if (!TASK.test(task)) fail('owner_ledger_broken', 'invalid owner record task directory');
      listDir(path.join(root, task), 'owner_ledger_broken');
    }
    return tasks.sort();
  }

  // Local Git-ready bundle of owner records (files + manifest entries to add). Nothing is committed or pushed.
  exportBundle({ pin, snapshot }) {
    return materializeExport({dir:this.dir,pin,snapshot,records:this.allRecordTasks().flatMap(task=>this.records(task,pin))});
  }
}

// Purely derived output. No authority is ever read back from exported files.
function materializeExport({dir,pin,snapshot,records}) {
    const files = [];
    for (const r of records) {
      const task=r.task;
      const { digest: _d, ...rec } = r;
      const bytes = Buffer.from(`${canonical(rec)}
`);
      const name = `records/${task}-${SEQ(r.seq)}.json`;
      files.push({ path: name, bytes, entry: { id: `rec-${task}-${SEQ(r.seq)}`.slice(0, 64), kind: 'record', key: `record:${task}:${r.seq}`, path: name, sha256: sha256Hex(bytes), size: bytes.length, repo: null, roles: [] } });
    }
    const index = { schema: SCHEMA.export, tenant: pin.tenant, project: pin.project, snapshot, pushed: false, authority: 'NONE', note: 'Owner reviews, adds entries to icm.json and commits manually. Owner records here are context, not authority.', files: files.map((f) => ({ path: f.path, sha256: f.entry.sha256, size: f.entry.size })), entries: files.map((f) => f.entry) };
    const indexBytes = Buffer.from(`${canonical(index)}
`);
    const id = sha256Hex(indexBytes).slice(0, 16);
    const out = path.join(dir, 'export', `bundle-${id}`);
    for (const f of files) if (createOnce(path.join(out, f.path), f.bytes) === 'different') fail('export_mismatch', 'export differs from earlier bundle with same id');
    if (createOnce(path.join(out, 'EXPORT.json'), indexBytes) === 'different') fail('export_mismatch','export index differs');
    return { id: `bundle-${id}`, dir:out, files:index.files, entries:index.entries.length };
}

module.exports = { Ledger, createOnce, materializeExport };
