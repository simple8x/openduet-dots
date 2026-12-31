#!/usr/bin/env node
'use strict';
// WR0 deterministic FIXTURE runner (lab only). Not a model, not a provider, no network beyond 127.0.0.1, no cost.
// Roles: writer (turns an assigned fixture-patch contract into an exact git diff artifact) and reviewer (independently
// re-derives and verifies that artifact from the pinned base). Events are data: the runner only ever reads the typed
// contract fields; it never runs a command named in an event.
//
// Consumer discipline (R6.1, Temporal-style replay; at-least-once in, one semantic effect out):
//   - On every (re)connect the runner first takes the server's committed snapshot through its head, verifies it (seq
//     continuity, prev-hash chain from genesis, head hash) and replays it into a fresh projection BEFORE considering any
//     effect; the stream then resumes after that head. A STOP anywhere in the snapshot means zero new effects, whatever
//     order or delay later frames arrive with. Local state is never trusted as authority, never skipped past.
//   - An effect has a stable operation id (= its deterministic event id). It may run only after the server COMMITS a
//     FRESH one-shot start for its cause (POST .../starts {cause, nonce, fence} -> 201 'started'), checked atomically
//     with STOP, fence and the current lease. Nothing in local state is a reusable grant: op=admitting is fsynced before
//     the request (it only records that a request may have been sent), op=started after the fresh 201 and before the
//     model step, op=computed (exact proposal + bytes) after it; then publish (the server checks the publication against
//     the start). On replay: committed in the log -> skip; computed -> re-publish the SAME bytes (idempotent);
//     admitting -> UNKNOWN, HOLD, never re-requested (the start may have been committed and its answer lost);
//     started -> UNKNOWN, HOLD. A refused start (start_exists: already started once, by anyone) -> UNKNOWN, HOLD.
//     A cloned or rolled-back state therefore never runs an effect twice. An ACK or an absent artifact is never taken
//     as proof of no effect.
//   - Local state is written tmp + fsync + rename + fsync(parent dir); any failure stops the runner (fail closed).
//   - ACK after the record is processed (idempotent on the server, receipt committed before success).
//
// argv: --role writer|reviewer --port N --room ID --token-file F --state F --repo DIR --log F [--exit-on outcome|stopped]
// test-only env: WR_AGENT_CRASH=after_admit:<type>|after_started:<type>|after_effect:<type>|before_ack:<type>  WR_AGENT_FORGE=wrong_digest|missing_proof|wrong_tree
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, execFile } = require('child_process');
const { request, StreamClient, sha256 } = require('../core/workroom-client');
const { canonical } = require('../core/workroom-store'); // pure helpers only (node:sqlite is loaded lazily, never here)
const { applyContract } = require('../core/workroom-verifier');

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
for (const k of ['role', 'port', 'room', 'token-file', 'state', 'repo', 'log']) if (!args[k]) { console.error(`missing --${k}`); process.exit(2); }
if (!['writer', 'reviewer'].includes(args.role)) { console.error('role must be writer|reviewer'); process.exit(2); }
const adapter = args.adapter || null;
if (adapter && (adapter !== 'wr3-public-fixture' || args.role !== 'writer')) { console.error('unsupported writer adapter'); process.exit(2); }
const delay = process.env.WR_AGENT_FIXTURE_DELAY_MS || '0';
if (!/^(0|[1-9][0-9]{0,3})$/.test(delay) || Number(delay) > 2000) { console.error('invalid fixture delay'); process.exit(2); }
const port = Number(args.port);
const token = fs.readFileSync(args['token-file'], 'utf8').trim();
const auth = { authorization: `Workroom ${token}` };
const crash = /^(after_effect|before_ack|after_started|after_admit|after_adapter|after_compute):([a-z.]+)$/.exec(process.env.WR_AGENT_CRASH || '');
const ZERO = '0'.repeat(64);
const forge = process.env.WR_AGENT_FORGE || null;
const FIXED = { GIT_AUTHOR_NAME: 'wr0-fixture', GIT_AUTHOR_EMAIL: 'wr0@fixture.invalid', GIT_COMMITTER_NAME: 'wr0-fixture', GIT_COMMITTER_EMAIL: 'wr0@fixture.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

function loadState() {
  try { return JSON.parse(fs.readFileSync(args.state, 'utf8')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  return { session: `${args.role}-${crypto.randomBytes(6).toString('hex')}`, ops: {} };
}
const freshProjection = (me) => ({ me, fence: 0, stopped: false, tasks: {}, snapshotStopped: false });
function saveState(st) {
  const tmp = `${args.state}.tmp-${process.pid}`; const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify({ session: st.session, ops: st.ops })); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, args.state);
  const dfd = fs.openSync(path.dirname(path.resolve(args.state)), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } // a rename is durable only after its directory is synced
}
const log = (o) => fs.appendFileSync(args.log, `${JSON.stringify({ role: args.role, pid: process.pid, t: Date.now(), ...o })}\n`);

function git(cwd, a, extraEnv = {}, input) { return execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd, input, encoding: input === undefined ? 'utf8' : undefined, env: { PATH: process.env.PATH, HOME: os.tmpdir(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...FIXED, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] }); }
function checkoutBase(pin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wr0-${args.role}-`));
  git(os.tmpdir(), ['clone', '-q', '--no-checkout', '--no-local', args.repo, dir]);
  git(dir, ['checkout', '-q', '--detach', pin.base]);
  if (git(dir, ['rev-parse', 'HEAD^{tree}']).trim() !== pin.tree) throw new Error('base tree differs from pin');
  return dir;
}
function fileIn(dir, rel) {
  const f = path.resolve(dir, rel);
  if (!f.startsWith(dir + path.sep)) throw new Error('contract file escapes the checkout');
  const st = fs.lstatSync(f); if (!st.isFile()) throw new Error('contract file is not a regular file');
  return f;
}
function commitTree(dir, title) { git(dir, ['add', '-A']); git(dir, ['commit', '-q', '-m', `wr0: ${title}`]); return { candidate: git(dir, ['rev-parse', 'HEAD']).trim(), candidateTree: git(dir, ['rev-parse', 'HEAD^{tree}']).trim() }; }

async function post(pathname, body) { return request({ port, method: 'POST', path: `/api/workroom/rooms/${args.room}${pathname}`, body, headers: auth }); }
const dieSoon = (at, seq) => { log({ kind: 'crash', at, seq }); process.kill(process.pid, 'SIGKILL'); };
// One-shot server start (see header). Returns 'go' | 'hold' | 'stopped' | 'gone'. Called only when no op record exists.
async function admitOp(st, rec, opId) {
  const op = st.ops[opId] = { state: 'admitting', seq: rec.seq }; saveState(st); // from here on a replay can only HOLD
  const r = await post('/starts', { cause: rec.eventId, nonce: crypto.randomBytes(16).toString('hex'), fence: st.projection.fence });
  log({ kind: 'admit', seq: rec.seq, opId, status: r.status, result: r.json?.status, code: r.json?.code });
  if (r.status === 201 && r.json?.status === 'started') {
    if (crash && crash[1] === 'after_admit' && crash[2] === rec.type) dieSoon('after_admit', rec.seq);
    op.state = 'started'; saveState(st); return 'go';
  }
  const code = r.json?.code;
  if (code === 'room_stopped' || code === 'stale_fence' || code === 'paused') { op.state = 'refused'; saveState(st); return 'stopped'; }
  if (code === 'task_state') { op.state = 'refused'; saveState(st); return 'gone'; } // no longer this principal's lease
  if (code === 'start_exists') { op.state = 'held'; saveState(st); return 'hold'; }
  throw Object.assign(new Error(`start refused: ${r.status} ${code}`), { code: 'ECONNRESET' }); // op stays 'admitting': HOLD on replay
}


// Writer: returns { proposal, artifact: Buffer } (the computed effect), or null if the contract is unsatisfiable.
const PUBLIC_BEFORE = 'print(int(input()) * 2)\n';
const PUBLIC_AFTER = 'print(int(input()) * 3)\n';
const PUBLIC_CONTRACT = { kind: 'fixture-patch', title: 'WR2 actual public free inference fixture', file: 'candidate.py', find: PUBLIC_BEFORE, replace: PUBLIC_AFTER, expect: PUBLIC_AFTER };
// Verify the exact public fixture before requesting admission. An event never chooses an executable, args, provider or path.
function acceptsPublic(rec) {
  if (canonical(rec.payload.contract) !== canonical(PUBLIC_CONTRACT)) return false;
  try {
    return git(args.repo, ['rev-parse', rec.pin.base + '^{tree}']).trim() === rec.pin.tree &&
      git(args.repo, ['show', rec.pin.base + ':candidate.py']) === PUBLIC_BEFORE;
  } catch { return false; }
}
async function fixtureCompute(rec) {
  const causeHash = sha256(Buffer.from(`${canonical(rec)}\n`));
  const response = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [path.join(__dirname, 'workroom-wr3-fixture.js'), causeHash, delay], {
      cwd: __dirname, env: {}, encoding: 'utf8', timeout: 5000, maxBuffer: 4096, killSignal: 'SIGKILL', windowsHide: true
    }, (error, stdout) => error ? reject(new Error('offline adapter failed')) : resolve(stdout));
    log({ kind: 'adapter_start', eventId: rec.eventId, childPid: child.pid, causeHash, providerCalls: 0 });
  });
  const result = JSON.parse(response);
  if (canonical(Object.keys(result).sort()) !== canonical(['artifactBase64','artifactSha256','causeHash','costUsd','providerCalls','schema'].sort()) ||
      result.schema !== 'wr3-public-fixture-v1' || result.causeHash !== causeHash || result.costUsd !== 0 || result.providerCalls !== 0 ||
      typeof result.artifactBase64 !== 'string' || typeof result.artifactSha256 !== 'string') throw new Error('offline adapter result mismatch');
  const bytes = Buffer.from(result.artifactBase64, 'base64');
  if (bytes.toString('base64') !== result.artifactBase64 || sha256(bytes) !== result.artifactSha256 || !bytes.equals(Buffer.from(PUBLIC_AFTER))) throw new Error('offline adapter artifact mismatch');
  log({ kind: 'adapter_result', eventId: rec.eventId, causeHash, artifactSha256: result.artifactSha256, providerCalls: 0, costUsd: 0 });
  return bytes.toString('utf8');
}
function writerCompute(rec, st, replacement = null) {
  const c = replacement === null ? rec.payload.contract : { ...rec.payload.contract, replace: replacement }; const dir = checkoutBase(rec.pin);
  try {
    const f = fileIn(dir, c.file); const text = fs.readFileSync(f, 'utf8');
    if (!text.includes(c.find)) { log({ kind: 'contract_unsatisfiable', eventId: rec.eventId }); return null; }
    fs.writeFileSync(f, applyContract(text, c)); // literal replacement (no `$&` patterns), same as the verifier
    const cand = commitTree(dir, c.title);
    const patch = Buffer.from(git(dir, ['diff', '--binary', '--full-index', rec.pin.base, 'HEAD']));
    const digest = sha256(patch);
    const proposal = { eventId: opIdFor(rec), type: 'artifact.ready', taskId: rec.taskId, sessionId: st.session, causalId: rec.eventId, fence: st.projection.fence, pin: { ...rec.pin, ...cand }, artifact: { digest, length: patch.length }, payload: { name: 'patch.diff', mediaType: 'text/x-diff' } };
    return { proposal, artifact: patch };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
async function publish(op) {
  if (op.artifact) {
    const bytes = Buffer.from(op.artifact, 'base64');
    const up = await request({ port, method: 'PUT', path: `/api/workroom/rooms/${args.room}/artifacts/${op.proposal.artifact.digest}`, body: bytes, headers: { ...auth, 'content-type': 'application/octet-stream' } });
    if (![200, 201].includes(up.status)) { log({ kind: 'upload_refused', status: up.status, code: up.json?.code }); return { refused: up.json?.code }; }
  }
  const r = await post('/events', op.proposal);
  log({ kind: 'publish', type: op.proposal.type, verdict: op.proposal.payload.verdict, status: r.status, result: r.json?.status, code: r.json?.code, seq: r.json?.receipt?.seq, checks: op.proposal.payload.evidence?.checks?.map((c) => `${c.name}:${c.ok}`) });
  return r.json;
}
// Reviewer: inputs are fetched BEFORE the op is marked started (fetching is not the model step).
async function reviewerInputs(rec, st) {
  const t = st.projection.tasks[rec.taskId];
  if (!t || !t.artifact) { log({ kind: 'no_artifact_known', eventId: rec.eventId }); return null; }
  const got = await request({ port, method: 'GET', path: `/api/workroom/rooms/${args.room}/artifacts/${t.artifact.digest}`, headers: auth });
  return { t, got };
}
function reviewerCompute(rec, st, { t, got }) {
  const bytes = got.status === 200 ? got.buf : Buffer.alloc(0);
  const checks = []; const actual = sha256(bytes);
  checks.push({ name: 'digest', ok: got.status === 200 && actual === t.artifact.digest && bytes.length === t.artifact.length });
  const dir = checkoutBase(rec.pin); let tree = t.artifactPin.candidateTree;
  try {
    let applied = false;
    try { git(dir, ['apply', '--index', '--whitespace=nowarn', '-'], {}, bytes); applied = bytes.length > 0; } catch { applied = false; }
    checks.push({ name: 'apply', ok: applied });
    let expectOk = false;
    if (applied) { const f = fileIn(dir, t.contract.file); expectOk = fs.readFileSync(f, 'utf8').includes(t.contract.expect); const c = commitTree(dir, t.contract.title); tree = c.candidateTree; checks.push({ name: 'tree', ok: c.candidate === t.artifactPin.candidate && c.candidateTree === t.artifactPin.candidateTree }); }
    checks.push({ name: 'expect', ok: expectOk });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const evidence = { artifactDigest: got.status === 200 ? actual : t.artifact.digest, artifactLength: bytes.length, candidateTree: tree, checks };
  if (forge === 'wrong_digest') evidence.artifactDigest = sha256('forged');
  if (forge === 'missing_proof') evidence.checks = evidence.checks.filter((c) => c.name !== 'apply');
  if (forge === 'wrong_tree') evidence.candidateTree = '0'.repeat(40);
  const verdict = evidence.checks.every((c) => c.ok) ? 'PASS' : 'FAIL';
  const proposal = { eventId: opIdFor(rec), type: 'review.verdict', taskId: rec.taskId, sessionId: st.session, causalId: rec.eventId, fence: st.projection.fence, pin: rec.pin, artifact: null, payload: { verdict, evidence } };
  return { proposal, artifact: null };
}
// Stable operation id of the effect caused by `rec` (its deterministic event id).
function opIdFor(rec) { return `${args.role === 'writer' ? 'art' : 'rev'}-${sha256(rec.eventId).slice(0, 40)}`; }

function project(st, rec) {
  const p = st.projection;
  if (rec.type === 'room.stopped') { p.stopped = true; p.fence += 1; }
  if (rec.type === 'task.assigned') p.tasks[rec.taskId] = { contract: rec.payload.contract, assignee: rec.payload.assignee, assignEventId: rec.eventId, artifact: null, artifactPin: null, outcome: null };
  const t = p.tasks[rec.taskId];
  if (t && rec.type === 'artifact.ready') Object.assign(t, { artifact: rec.artifact, artifactPin: rec.pin });
  if (t && rec.type === 'task.outcome') t.outcome = rec.payload.outcome;
}

async function main() {
  const st = loadState();
  const me = (await request({ port, method: 'GET', path: `/api/workroom/rooms/${args.room}`, headers: auth })).json?.you;
  if (!me || me.role !== args.role) { console.error(`token is not a ${args.role} of this room`); process.exit(3); }
  st.projection = freshProjection(me.principal);
  const effectType = args.role === 'writer' ? 'artifact.ready' : 'review.verdict';
  let done = new Set(); // causal ids whose effect by me is committed in the log (authoritative)
  const queue = []; let busy = false; let client; let disconnected = false;
  const handle = async (rec, meta) => {
    log({ kind: 'received', seq: rec.seq, type: rec.type, eventId: rec.eventId, commitAt: Date.parse(rec.at), receivedAt: meta.receivedAt });
    if (rec.producer === me.principal && rec.type === effectType) done.add(rec.causalId);
    const wasStopped = st.projection.stopped;
    project(st, rec);
    const mine = args.role === 'writer' ? rec.type === 'task.assigned' && rec.payload.assignee === st.projection.me : rec.type === 'review.dispatched' && rec.payload.reviewer === st.projection.me;
    // Safe boundary: a STOP already committed (anywhere in the verified snapshot, in the projection, or waiting in the
    // local queue) wins over any effect. The server claim re-checks STOP/fence atomically in any case.
    if (mine && (wasStopped || st.projection.stopped || st.projection.snapshotStopped || queue.some(([q]) => q.type === 'room.stopped'))) log({ kind: 'skip_stopped', seq: rec.seq });
    else if (mine && done.has(rec.eventId)) log({ kind: 'skip_done', seq: rec.seq, eventId: rec.eventId });
    else if (mine && adapter && !acceptsPublic(rec)) log({ kind: 'adapter_refused', eventId: rec.eventId, seq: rec.seq });
    else if (mine) {
      const opId = opIdFor(rec); const op = st.ops[opId];
      try {
        if (op && op.state === 'computed') { log({ kind: 'republish', seq: rec.seq, opId }); await publish(op); }
        else if (op && ['admitting', 'started', 'held'].includes(op.state)) log({ kind: 'effect_unknown', seq: rec.seq, opId, why: op.state }); // never re-requested, never re-invoked: HOLD
        else if (op) log({ kind: 'skip_op', seq: rec.seq, state: op.state }); // refused / unsatisfiable: nothing to do
        else {
          const inputs = args.role === 'reviewer' ? await reviewerInputs(rec, st) : null; // reading is not the model step
          const c = (args.role === 'writer' || inputs) ? await admitOp(st, rec, opId) : 'gone';
          if (c === 'stopped') log({ kind: 'skip_stopped', seq: rec.seq, by: 'start' });
          else if (c === 'gone') log({ kind: 'skip_not_lease', seq: rec.seq });
          else if (c === 'hold') log({ kind: 'effect_unknown', seq: rec.seq, opId, why: 'start_exists' });
          else {
            {
              log({ kind: 'effect_start', seq: rec.seq, type: rec.type, opId });
              if (crash && crash[1] === 'after_started' && crash[2] === rec.type) dieSoon('after_started', rec.seq);
              const replacement = adapter ? await fixtureCompute(rec) : null;
              if (crash && crash[1] === 'after_adapter' && crash[2] === rec.type) dieSoon('after_adapter', rec.seq);
              const out = args.role === 'writer' ? writerCompute(rec, st, replacement) : reviewerCompute(rec, st, inputs);
              const cur = st.ops[opId] = out ? { ...st.ops[opId], state: 'computed', proposal: out.proposal, artifact: out.artifact ? out.artifact.toString('base64') : null } : { ...st.ops[opId], state: 'unsatisfiable' };
              saveState(st);
              if (crash && crash[1] === 'after_compute' && crash[2] === rec.type) dieSoon('after_compute', rec.seq);
              if (disconnected) throw Object.assign(new Error('interrupted'), { interrupted: true });
              if (cur.state === 'computed' && !queue.some(([q]) => q.type === 'room.stopped')) await publish(cur);
            }
          }
        }
      } catch (err) {
        // Server went away while fetching or publishing: the computed op (if any) is durable; reconnect replays and
        // re-publishes the same bytes. Nothing is ACKed for this record.
        if (!err.interrupted && !/ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|EPIPE/.test(String(err.code || err.message))) throw err;
        log({ kind: 'effect_interrupted', seq: rec.seq, code: err.code || 'conn' });
        throw Object.assign(new Error('interrupted'), { interrupted: true });
      }
      if (crash && crash[1] === 'after_effect' && crash[2] === rec.type) dieSoon('after_effect', rec.seq);
    }
    if (crash && crash[1] === 'before_ack' && crash[2] === rec.type) dieSoon('before_ack', rec.seq);
    let a;
    try { a = await post('/ack', { seq: rec.seq, eventId: rec.eventId }); } catch (err) { log({ kind: 'ack_lost', seq: rec.seq }); throw Object.assign(new Error('interrupted'), { interrupted: true }); }
    log({ kind: 'ack', seq: rec.seq, status: a.status, code: a.json?.code, ackedAt: Date.now() });
    if ((args['exit-on'] === 'outcome' && rec.type === 'task.outcome') || (args['exit-on'] === 'stopped' && rec.type === 'room.stopped')) { client.close(); process.exit(0); }
  };
  const pump = async () => {
    if (busy) return; busy = true;
    try { while (!disconnected && queue.length) { const [r, m] = queue.shift(); await handle(r, m); } }
    catch (err) { if (!err.interrupted) throw err; queue.length = 0; client.close(); } // reconnect replays the whole committed log
    finally { busy = false; }
  };
  const connect = async () => {
    // Rebuild from the committed log every time: fresh projection; the committed snapshot through its head is verified
    // (seq continuity, prev chain from genesis, head hash) and replayed BEFORE any effect is considered; the stream then
    // resumes after that head (frames that arrive late or out of order cannot hide a STOP already in the snapshot).
    if (busy) throw new Error('reconnect before old pump drained');
    queue.length = 0;
    st.projection = freshProjection(me.principal);
    const snap = await request({ port, method: 'GET', path: `/api/workroom/rooms/${args.room}/events?after=0`, headers: auth });
    if (snap.status !== 200) throw Object.assign(new Error(`snapshot ${snap.status}`), { code: 'ECONNRESET' });
    const events = snap.json.events || []; let prev = ZERO;
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      if (e.seq !== i + 1 || e.prev !== prev) { log({ kind: 'fatal', error: 'snapshot chain broken', seq: e.seq }); process.exit(5); }
      prev = sha256(Buffer.from(`${canonical(e)}\n`));
    }
    const head = snap.json.head || { seq: 0, hash: ZERO };
    if ((snap.json.held || []).length || head.seq !== events.length || head.hash !== prev) { log({ kind: 'fatal', error: 'snapshot head mismatch' }); process.exit(5); }
    done = new Set(events.filter((e) => e.producer === me.principal && e.type === effectType).map((e) => e.causalId));
    st.projection.snapshotStopped = events.some((e) => e.type === 'room.stopped');
    log({ kind: 'snapshot', head: head.seq, stopped: st.projection.snapshotStopped });
    for (const e of events) queue.push([e, { receivedAt: Date.now(), replay: true }]);
    disconnected = false;
    client = new StreamClient({ port, room: args.room, auth, lastEventId: head.seq, lastHash: head.hash }).start();
    client.on('hello', (h) => log({ kind: 'hello', from: h.from, head: h.head }));
    client.on('record', (r, m) => { if (disconnected) return; queue.push([r, m]); pump().catch((e) => { log({ kind: 'fatal', error: String(e.message) }); process.exit(1); }); });
    pump().catch((e) => { log({ kind: 'fatal', error: String(e.message) }); process.exit(1); });
    client.on('hold', () => { log({ kind: 'fatal', error: 'held stream record' }); process.exit(5); });
    client.on('note', (n) => log({ kind: 'note', from: n.from, authority: n.authority }));
    client.on('refused', (r) => { log({ kind: 'refused', status: r.status, body: r.body.slice(0, 200) }); process.exit(4); });
    client.on('close', (why) => {
      disconnected = true; queue.length = 0;
      log({ kind: 'disconnected', why });
      if (why === 'chain_error' || why === 'server_error') process.exit(5);
      // Fixture reconnect: wait until the server socket accepts again (100 ms connect backoff, fixture value, not a
      // product default), then resume from the persisted cursor. Room state is never polled.
      const retry = () => { if (busy) return setTimeout(retry, 100); const s = require('net').connect(port, '127.0.0.1'); s.on('connect', () => { s.destroy(); connect().catch(() => setTimeout(retry, 100)); }); s.on('error', () => setTimeout(retry, 100)); };
      retry();
    });
  };
  await connect();
}
main().catch((e) => { console.error(e); process.exit(1); });
