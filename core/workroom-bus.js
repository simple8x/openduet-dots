'use strict';
// WR0 (lab/offline staging, production HOLD): Workroom HTTP + stream bus on top of core/workroom-store.js.
//
// - One event-stream owner per room: the store's log. The bus never keeps a second queue of authority: every frame it
//   sends is read back from the committed log (replay and live are the same code path), so "register, then replay up
//   to the watermark, then live" has no race: a subscriber's `sent` cursor only ever advances over committed records.
// - Producer receipt (seq + hash, after COMMIT) is separate from consumer ACK (per subscriber, per room, a committed row).
// - Notification is at-least-once; the semantic handoff is exactly-once by event id (durable dedupe for the life of
//   the room, not a time window); no effect is ever re-executed on replay. Wakeups are coalesced, events never dropped.
// - Controller reactions (review dispatch, outcome) are room records with deterministic event ids: a crash between
//   commit and reaction is reconciled on reopen, and a repeated reaction is a duplicate, never a second dispatch.
// - Ephemeral notes (progress/chat) are a separate, non-durable frame type with no id: never folded, never ACKed,
//   never authority.
// - Nothing here launches agents, pushes, grants, spends or calls a provider. Events are data.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const S = require('./workroom-store');
const { verifyFixturePatch } = require('./workroom-verifier');
const { scrubSecrets } = require('../redact');
const RG = require('./workroom-read-grants');

const CAPS = {
  maxEventBytes: 'OPENDUET_WORKROOM_MAX_EVENT_BYTES',
  maxArtifactBytes: 'OPENDUET_WORKROOM_MAX_ARTIFACT_BYTES',
  maxStreamBufferBytes: 'OPENDUET_WORKROOM_MAX_STREAM_BUFFER_BYTES',
  maxSubscribers: 'OPENDUET_WORKROOM_MAX_SUBSCRIBERS',
  maxDbBytes: 'OPENDUET_WORKROOM_MAX_DB_BYTES',
  busyTimeoutMs: 'OPENDUET_WORKROOM_BUSY_TIMEOUT_MS',
};
// Unset = disabled (no route, no file, no state key). Lab only; production is refused (HOLD). Every cap is an operator
// choice with no default in code (PROPOSED; the tests use labelled fixture values).
function configFromEnv(env, { runMode }) {
  const v = env.OPENDUET_WORKROOM;
  if (v === undefined || v === '') return null;
  if (v !== 'lab') throw new Error('OPENDUET_WORKROOM chỉ nhận "lab" (WR0 offline staging).');
  if (runMode !== 'development') throw new Error('WR0 Workroom chỉ chạy ở OPENDUET_ENV=development (lab). Production: HOLD.');
  const limits = {};
  const missing = [];
  for (const [k, name] of Object.entries(CAPS)) { const raw = env[name]; if (!/^[1-9][0-9]{0,9}$/.test(String(raw || ''))) missing.push(name); else limits[k] = Number(raw); }
  if (missing.length) throw new Error(`OPENDUET_WORKROOM=lab cần đặt (giá trị do chủ hệ thống chọn, không có mặc định): ${missing.join(', ')}`);
  let crash = null;
  const c = env.OPENDUET_WORKROOM_TEST_CRASH; // test-only fault injection (lab + development only)
  if (c) { const m = /^(in_tx|after_commit):([a-z.]+)$/.exec(c); if (!m) throw new Error('OPENDUET_WORKROOM_TEST_CRASH sai định dạng'); crash = { phase: m[1], type: m[2] }; }
  // test-only (lab + development): park a write transaction synchronously inside BEGIN IMMEDIATE (simulates a slow
  // fsync / lock wait in this event loop) to measure what else that blocks (F4).
  let park = null;
  const pk = env.OPENDUET_WORKROOM_TEST_PARK;
  if (pk) { const m = /^in_tx:([a-z.]+):([1-9][0-9]{0,3})$/.exec(pk); if (!m) throw new Error('OPENDUET_WORKROOM_TEST_PARK sai định dạng'); park = { type: m[1], ms: Number(m[2]) }; }
  return { limits, crash, park, read: RG.readConfigFromEnv(env) };
}

const TOKEN = /^wrt_(wr-[0-9a-f]{20})_([0-9a-f]{64})$/;
const NOTE_MAX = 280;

function readRaw(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let done = false;
    const end = (err, v) => { if (done) return; done = true; err ? reject(err) : resolve(v); };
    const len = req.headers['content-length'];
    if (len !== undefined && Number(len) > cap) { req.resume(); return end(Object.assign(new S.WorkroomError('too_large', `body over cap ${cap}`, 413), { close: true })); }
    req.on('data', (c) => { size += c.length; if (size > cap) { chunks.length = 0; req.pause(); end(Object.assign(new S.WorkroomError('too_large', `body over cap ${cap}`, 413), { close: true })); } else chunks.push(c); });
    req.on('end', () => end(null, Buffer.concat(chunks)));
    req.on('error', (e) => end(e));
    req.on('close', () => { if (!req.complete) end(Object.assign(new S.WorkroomError('aborted', 'connection closed mid-body', 400), { close: true })); });
  });
}
async function readJson(req, cap) {
  const raw = await readRaw(req, cap);
  let v; try { v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)); } catch { throw new S.WorkroomError('malformed', 'body is not UTF-8 JSON', 400); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new S.WorkroomError('malformed', 'JSON object required', 400);
  return v;
}
const sendJson = (res, status, body, extra = {}) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }); res.end(JSON.stringify(body)); };
const failBody = (err) => ({ error: String(err.message || err.code).slice(0, 300), code: err.code, authority: 'NONE' });

class WorkroomBus {
  // deps: { dataDir, cfg, getRepo, getTask, commitTree, isPaused, isOwner(req), onCommit(rec), log }
  constructor(deps) {
    this.d = deps; this.cfg = deps.cfg;
    const crash = this.cfg.crash; const park = this.cfg.park;
    const hooks = crash ? { [crash.phase]: (rec) => { if (rec.type === crash.type) process.kill(process.pid, 'SIGKILL'); } } : {};
    if (park) { const prev = hooks.in_tx; hooks.in_tx = (rec) => { if (prev) prev(rec); if (rec.type === park.type) { deps.log?.('[workroom] test park', park.type, park.ms); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, park.ms); } }; }
    this.store = new S.WorkroomStore(path.join(deps.dataDir, 'workroom'), { limits: this.cfg.limits, hooks });
    // This watcher only invalidates display data. It never submits a journal event,
    // calls a provider, grants authority or starts a job. Reconnect reloads the file.
    this.evidenceWatcher = deps.onEvidenceChanged ? fs.watch(deps.dataDir, {persistent:false}, (_type,name) => {
      if (name === 'workroom-evidence.json' || name === null) deps.onEvidenceChanged();
    }) : null;
    this.evidenceWatcher?.on('error', () => { this.evidenceWatcher?.close(); this.evidenceWatcher=null; deps.onEvidenceChanged(); });
    // WR-ROOM-READ: separate grants DB; disabled (fail closed) unless provisioned and owner limits are set.
    this.readGrants = new RG.ReadGrants(deps.dataDir, this.cfg.read || { enabled: false, reason: 'read_grants_unconfigured' });
    this.subs = new Map(); // room -> Set(sub)
    this.metrics = { committed: 0, duplicates: 0, rejected: 0, delivered: 0, acks: 0, backpressureDisconnects: 0, subscribersOpen: 0, notes: 0 };
    // The global pause marker is durable before any room STOP. Repair an interrupted sweep
    // or a STOP while WR was disabled BEFORE startup outbox recovery and listener admission.
    const gen = this.d.epoch();
    this.sealGlobalStop(gen,Boolean(this.d.startupPaused));
    // Open-time reconcile: finish committed reaction intents only while not globally paused.
    if (!this.d.startupPaused) for (const id of this.store.roomIds()) { try { this.reconcile(this.store.room(id)); } catch (err) { deps.log?.('[workroom] room fail-closed on open', id, err.code); } }
  }

  // Controller owns the lab store. A global STOP is terminal for all existing rooms.
  // The generation marker commits last: a crash or EIO between rooms leaves the
  // durable pause marker and an unfinished sweep; restart/resume rechecks every room.
  sealGlobalStop(gen, force = false) {
    if (!Number.isSafeInteger(gen) || gen < 0) throw new S.WorkroomError('stale_global_fence','invalid global STOP generation',503);
    const prev = this.store.globalStopGen();
    if (gen < prev) throw new S.WorkroomError('stale_global_fence','controller STOP generation behind durable Workroom fence',503);
    if (gen === prev && !force) return {local_fence:'CONFIRMED', external_agent_cancel:'NOT_CONFIRMED', generation:gen, newly_stopped:0};
    let count = 0;
    for (const id of this.store.roomIds()) {
      const room = this.store.room(id); room.refresh();
      if (room.state.stopped) continue;
      const r = room.propose({eventId:'wr-global-stop-'+crypto.randomBytes(16).toString('hex'),type:'room.stopped',taskId:null,sessionId:null,causalId:null,fence:room.state.fence,pin:{...room.state.pin,candidate:null,candidateTree:null},artifact:null,payload:{reason:'Global STOP'}},{principal:'owner',role:'owner'});
      if (r.status !== 'committed' || !room.state.stopped) throw new S.WorkroomError('outcome_unknown','global STOP room closure not confirmed',503);
      count++; this.metrics.committed++; this.d.onCommit?.(r.rec); this.notify(id);
    }
    this.store.publishGlobalStopGen(gen);
    return {local_fence:'CONFIRMED',external_agent_cancel:'NOT_CONFIRMED',generation:gen,newly_stopped:count};
  }

  // ---------- auth: owner session, or a per-room participant token bound server-side to {principal, role} ----------
  actor(req, roomId) {
    const h = String(req.headers.authorization || '');
    // A read grant is never a member or owner credential: refused on every route but its one status route.
    if (/^Workroom\s+wrr_/.test(h)) throw new S.WorkroomError('wrong_scope', 'read grant: only GET .../public-document/status', 403);
    if (h.startsWith('Workroom ')) {
      const m = TOKEN.exec(h.slice(9).trim());
      if (!m) throw new S.WorkroomError('unauthenticated', 'bad workroom token', 401);
      if (!roomId || m[1] !== roomId) throw new S.WorkroomError('wrong_room', 'token is not valid for this room', 403);
      const room = this.store.room(roomId);
      const digest = Buffer.from(S.sha256(h.slice(9).trim()), 'hex');
      for (const [principal, mem] of Object.entries(room.state.members)) {
        if (crypto.timingSafeEqual(digest, Buffer.from(mem.tokenSha256, 'hex'))) return { principal, role: mem.role, owner: false };
      }
      throw new S.WorkroomError('unauthenticated', 'unknown workroom token', 401);
    }
    if (this.d.isOwner(req)) return { principal: 'owner', role: 'owner', owner: true };
    throw new S.WorkroomError('unauthenticated', 'Chưa xác thực.', 401);
  }

  publicInfo() { return { enabled: true, mode: 'lab', production: 'HOLD', authority: 'NONE', labIsolation: 'legacy effects refused in this process (workroom_lab_isolated)', limits: this.cfg.limits, storage: this.store.runtime() }; }
  routes() { return ['POST /api/workroom/rooms', 'POST /api/workroom/rooms/:room/{events,ack,stop,notes,starts,sample,public-plan,public-starts}', 'PUT /api/workroom/rooms/:room/artifacts/:digest']; }

  summary(room, includePlannedFile = false) {
    const st = room.state; const od = st.odTaskId ? this.d.getTask(st.odTaskId) : null;
    return {
      room: room.id, title: st.title, created: st.created, pin: st.pin, fence: st.fence, stopped: st.stopped, head: st.head, latched: room.latched, quarantined: room.quarantine(), hold: room.roomHold(),
      members: Object.entries(st.members).map(([principal, m]) => ({ principal, role: m.role })),
      odTask: st.odTaskId ? { id: st.odTaskId, title: od?.title || null, state: od?.state || null, repoId: od?.repoId || null } : null,
      tasks: Object.values(st.tasks).map((t) => ({ taskId: t.taskId, generation: t.generation, status: t.status, writer: t.writer, reviewer: t.reviewer, title: t.contract.title, artifact: t.artifact, outcome: t.outcome, ...(includePlannedFile ? { plannedFile: t.contract.file } : {}) })),
      counts: st.counts, ...(st.publicPlan ? {publicPlan: st.publicPlan, publicReservation: this.publicReservation(room)} : {}), ...(st.sample ? { sample: { ...st.sample, kind: 'wr1-offline' } } : {}),
    };
  }

  // A current retained reservation without a result is not an ordinary queue.
  // This is observation only, not proof that a provider call took place.
  publicReservation(room) {
    const p=room.state.publicPlan;
    const field={REQUESTED:'requestId',PROPOSED:'proposalId',DRAFTED:'draftId'}[p?.status];
    if (!field) return null;
    const cause=p[field], start=room.startOf(cause);
    return start ? {cause,kind:start.kind,status:'RESERVED_OUTCOME_UNKNOWN',authority:'NONE'} : null;
  }

  // ---------- commit path ----------
  commit(room, proposal, actor) {
    if (this.d.isPaused()) throw new S.WorkroomError('paused', 'Đang dừng tất cả: không nhận sự kiện mới.', 409);
    if (proposal && proposal.payload !== undefined) {
      const text = S.canonical(proposal.payload ?? null);
      if (scrubSecrets(text) !== text) throw new S.WorkroomError('secret_in_event', 'payload looks like it carries a secret', 400);
    }
    const r = room.propose(proposal, actor);
    if (r.status === 'duplicate') { this.metrics.duplicates++; return r; }
    this.metrics.committed++;
    this.d.onCommit?.(r.rec);
    this.notify(room.id); // post-COMMIT wake (hint only: subscribers drain the committed log)
    this.react(room);
    return r;
  }
  // Deterministic controller reactions (room records only, no external effect). The intent was written in the SAME
  // transaction as its cause (outbox); the reaction commit completes it in its own transaction.
  react(room) {
    for (const it of room.pendingOutbox()) {
      try {
        const cause = room.state.eventIds[it.eventId]; const rec = cause && room.record(cause.seq).rec;
        if (!rec) continue;
        if (it.kind === 'review.dispatched') this.dispatch(room, rec.taskId);
        if (it.kind === 'task.outcome') this.outcome(room, rec.taskId);
      } catch (err) { if (!err.workroom || err.code === 'outcome_unknown') throw err; this.d.log?.('[workroom] reaction refused', room.id, it.kind, err.code); }
    }
  }
  ctlId(kind, eventId) { return `ctl-${kind}-${S.sha256(`${kind}:${eventId}`).slice(0, 40)}`; }
  dispatch(room, taskId) {
    const t = room.state.tasks[taskId]; if (!t || t.status !== 'artifact_ready' || room.state.stopped) return;
    const reviewer = Object.entries(room.state.members).find(([, m]) => m.role === 'reviewer')?.[0];
    const p = { eventId: this.ctlId('dispatch', t.artifactEventId), type: 'review.dispatched', taskId, sessionId: null, causalId: t.artifactEventId, fence: room.state.fence, pin: t.artifactPin, artifact: null, payload: { reviewer } };
    const r = room.propose(p, { principal: 'controller', role: 'controller' });
    if (r.status === 'committed') { this.metrics.committed++; this.d.onCommit?.(r.rec); this.notify(room.id); }
  }
  // VERIFIED needs BOTH: a consistent verdict from the dispatched reviewer (not the writer) AND the controller's own
  // independent deterministic verification of the immutable bytes against the exact base + fixture contract. A
  // reviewer's check booleans alone never verify anything (they are a claim: REVIEW_CLAIMED, recorded as HOLD).
  outcome(room, taskId) {
    const t = room.state.tasks[taskId]; if (!t || t.status !== 'reviewed' || room.state.stopped) return;
    const v = t.verdict; const ev = v.evidence; const reasons = [];
    if (v.by === t.writer) reasons.push('self_review');
    if (ev.artifactDigest !== t.artifact.digest) reasons.push('digest_mismatch');
    if (ev.artifactLength !== t.artifact.length) reasons.push('length_mismatch');
    if (ev.candidateTree !== t.artifactPin.candidateTree) reasons.push('candidate_tree_mismatch');
    if (v.pin.candidate !== t.artifactPin.candidate || v.pin.candidateTree !== t.artifactPin.candidateTree) reasons.push('pin_mismatch');
    const names = new Set(ev.checks.map((c) => c.name));
    if (S.REQUIRED_CHECKS.some((n) => !names.has(n))) reasons.push('missing_proof');
    let bytes = null;
    try { bytes = room.readArtifact(t.artifact.digest, t.artifact.length); } catch { reasons.push('artifact_bytes_altered'); }
    const repo = this.d.getRepo(room.state.pin.repo);
    const indep = bytes ? verifyFixturePatch({ repoCwd: repo?.cwd || null, pin: t.artifactPin, contract: t.contract, title: t.contract.title, bytes }) : { ok: false, reasons: [] };
    this.metrics.verifications = (this.metrics.verifications || 0) + 1;
    const claimPass = v.verdict === 'PASS' && ev.checks.length > 0 && ev.checks.every((c) => c.ok);
    let outcome;
    if (reasons.length) { outcome = 'HOLD'; if (bytes && !indep.ok) reasons.push('independent_verification_failed', ...indep.reasons); }
    else if (claimPass && indep.ok) outcome = 'VERIFIED';
    else if (v.verdict === 'FAIL' && !indep.ok) { outcome = 'FIX_REQUIRED'; reasons.push(...indep.reasons); }
    else if (claimPass && !indep.ok) { outcome = 'HOLD'; reasons.push('review_claimed_only', 'independent_verification_failed', ...indep.reasons); }
    else { outcome = 'HOLD'; reasons.push(v.verdict === 'FAIL' && indep.ok ? 'review_disagrees_with_independent' : 'inconsistent_verdict'); }
    const p = { eventId: this.ctlId('outcome', t.verdictEventId), type: 'task.outcome', taskId, sessionId: null, causalId: t.verdictEventId, fence: room.state.fence, pin: t.artifactPin, artifact: null, payload: { outcome, reasons: [...new Set(reasons)].slice(0, 16) } };
    const r = room.propose(p, { principal: 'controller', role: 'controller' });
    if (r.status === 'committed') { this.metrics.committed++; this.d.onCommit?.(r.rec); this.notify(room.id); }
  }
  // After a crash between a commit and its reaction: finish open intents from the durable outbox (no effect re-run).
  reconcile(room) {
    if (room.state.stopped) return;
    this.react(room);
    this.notify(room.id);
  }

  // ---------- stream ----------
  notify(roomId) {
    for (const sub of this.subs.get(roomId) || []) {
      if (sub.scheduled) continue; // coalesce wakeups; the drain reads every committed record, nothing is dropped
      sub.scheduled = true; setImmediate(() => { sub.scheduled = false; this.drain(sub); });
    }
  }
  // Flow control: while the socket accepts, write committed records in order. When the socket pushes back, wait for
  // 'drain'. A consumer whose unflushed bytes plus committed-but-unsent backlog exceed the cap is disconnected (it
  // reconnects and replays from its cursor): memory per subscriber is bounded, nothing durable is ever dropped.
  drain(sub) {
    if (sub.closed) return;
    let room;
    try { room = this.store.room(sub.roomId); room.refresh(); } catch (err) { return this.closeSub(sub, `event: error\ndata: ${JSON.stringify({ code: err.code })}\n\n`); }
    const cap = this.cfg.limits.maxStreamBufferBytes;
    if (sub.waiting) {
      let pending = sub.res.writableLength;
      for (let seq = sub.sent + 1; seq <= room.state.head.seq && pending <= cap; seq++) pending += room.record(seq).bytes ? room.record(seq).bytes.length : 64;
      if (pending > cap) { this.metrics.backpressureDisconnects++; this.closeSub(sub, null, true); }
      return;
    }
    while (sub.sent < room.state.head.seq) {
      if (sub.res.writableLength > cap) { this.metrics.backpressureDisconnects++; return this.closeSub(sub, null, true); }
      const r = room.record(sub.sent + 1);
      const ok = r.hold ? sub.res.write(`id: ${r.seq}\nevent: hold\ndata: ${JSON.stringify({ seq: r.seq, hold: true, eventId: r.eventId, authority: 'NONE' })}\n\n`)
        : sub.res.write(`id: ${r.seq}\nevent: wr\ndata: ${r.bytes.toString('utf8').trimEnd()}\n\n`);
      sub.sent = r.seq; this.metrics.delivered++;
      if (!ok) { sub.waiting = true; sub.res.once('drain', () => { sub.waiting = false; this.drain(sub); }); return; }
    }
  }
  closeSub(sub, frame, destroy = false) {
    if (sub.closed) return;
    sub.closed = true; clearInterval(sub.ping);
    const set = this.subs.get(sub.roomId); if (set) { set.delete(sub); if (!set.size) { this.subs.delete(sub.roomId); } }
    this.metrics.subscribersOpen = [...this.subs.values()].reduce((n, s) => n + s.size, 0);
    try { if (destroy) sub.res.destroy(); else { if (frame) sub.res.write(frame); sub.res.end(); } } catch { /* */ }
  }
  stream(req, res, room, actor, q) {
    const set = this.subs.get(room.id) || new Set();
    if (set.size >= this.cfg.limits.maxSubscribers) throw new S.WorkroomError('too_many_subscribers', 'subscriber cap reached', 429);
    room.refresh();
    const raw = req.headers['last-event-id'] ?? q.get('after');
    let from;
    if (raw !== undefined && raw !== null && raw !== '') {
      if (!/^(0|[1-9][0-9]{0,8})$/.test(String(raw))) throw new S.WorkroomError('cursor_invalid', 'Last-Event-ID must be a committed seq', 400);
      from = Number(raw);
    } else from = room.cursor(actor.principal);
    if (from > room.state.head.seq) throw new S.WorkroomError('cursor_future', `cursor ${from} is ahead of the committed head ${room.state.head.seq}: fail closed`, 409);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`event: hello\ndata: ${JSON.stringify({ room: room.id, principal: actor.principal, role: actor.role, from, head: room.state.head.seq, authority: 'NONE' })}\n\n`);
    // Register first, then replay through the same drain as live: the cursor only advances over committed records.
    const sub = { roomId: room.id, principal: actor.principal, res, sent: from, scheduled: false, waiting: false, closed: false };
    set.add(sub); this.subs.set(room.id, set);
    this.metrics.subscribersOpen = [...this.subs.values()].reduce((n, s) => n + s.size, 0);
    // One store owner (this process): every COMMIT goes through commit()/react() here, which wake subscribers after
    // COMMIT returned. No file watch, no polling; a wake is only a hint, the drain reads the committed log.
    sub.ping = setInterval(() => { if (sub.waiting) return this.drain(sub); try { res.write(': ping\n\n'); } catch { this.closeSub(sub); } }, 25000); // existing SSE keepalive period
    req.on('close', () => this.closeSub(sub));
    this.drain(sub);
  }
  note(room, actor, body) {
    if (this.d.isPaused()) throw new S.WorkroomError('paused','Đang dừng tất cả.',409);
    const keys = Object.keys(body);
    if (keys.length !== 1 || keys[0] !== 'text' || typeof body.text !== 'string' || !body.text.length || body.text.length > NOTE_MAX) throw new S.WorkroomError('schema', 'note: {text} only', 400);
    if (scrubSecrets(body.text) !== body.text) throw new S.WorkroomError('secret_in_event', 'note looks like it carries a secret', 400);
    if (room.state.stopped) throw new S.WorkroomError('room_stopped', 'room is stopped', 409);
    const frame = `event: note\ndata: ${JSON.stringify({ room: room.id, from: actor.principal, role: actor.role, text: body.text, at: new Date().toISOString(), ephemeral: true, authority: 'NONE' })}\n\n`;
    for (const sub of this.subs.get(room.id) || []) { if (!sub.closed && sub.res.writableLength <= this.cfg.limits.maxStreamBufferBytes) { try { sub.res.write(frame); } catch { /* */ } } }
    this.metrics.notes++;
    return { ok: true, ephemeral: true, durable: false };
  }

  // ---------- owner: create / stop ----------
  createRoom(body) {
    const keys = ['eventId', 'title', 'odTaskId', 'pin', 'members'];
    if (Object.keys(body).sort().join() !== [...keys].sort().join()) throw new S.WorkroomError('schema', `body keys must be exactly ${keys.join(',')}`, 400);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(String(body.eventId))) throw new S.WorkroomError('schema', 'eventId', 400);
    const pin = body.pin;
    if (!pin || typeof pin !== 'object' || Object.keys(pin).sort().join() !== 'base,repo,tree') throw new S.WorkroomError('schema', 'pin must be {repo, base, tree}', 400);
    const repo = this.d.getRepo(String(pin.repo));
    if (!repo) throw new S.WorkroomError('pin_repo_unknown', 'pin.repo is not a registered repo', 400);
    const ct = this.d.commitTree(repo.cwd, pin.base);
    if (!ct || ct.tree !== pin.tree) throw new S.WorkroomError('pin_mismatch', 'pin.base/tree is not an exact commit+tree of the repo', 400);
    if (body.odTaskId !== null) { const t = this.d.getTask(String(body.odTaskId)); if (!t || t.repoId !== pin.repo) throw new S.WorkroomError('task_link_mismatch', 'odTaskId must be an existing task of pin.repo', 400); }
    if (!Array.isArray(body.members)) throw new S.WorkroomError('schema', 'members', 400);
    const id = S.roomIdFor(body.eventId);
    if (this.store.exists(id)) {
      const room = this.store.room(id); const st = room.state;
      const same = st.title === body.title && st.odTaskId === body.odTaskId && st.pin.repo === pin.repo && st.pin.base === pin.base && st.pin.tree === pin.tree
        && body.members.every((m) => m && st.members[m.principal]?.role === m.role) && body.members.length === Object.keys(st.members).length;
      if (!same) throw new S.WorkroomError('event_id_conflict', 'same event id, different room request', 409);
      this.metrics.duplicates++;
      return { status: 'duplicate', room: this.summary(room), tokens: null, note: 'tokens are shown once at creation; re-issue is HOLD in WR0' };
    }
    const tokens = {};
    const members = body.members.map((m) => {
      if (!m || typeof m !== 'object' || Object.keys(m).sort().join() !== 'principal,role') throw new S.WorkroomError('schema', 'member must be {principal, role}', 400);
      const tok = `wrt_${id}_${crypto.randomBytes(32).toString('hex')}`; tokens[m.principal] = tok;
      return { principal: m.principal, role: m.role, tokenSha256: S.sha256(tok) };
    });
    const room = this.store.room(id); // verified (empty) view of the not-yet-created room
    const proposal = { eventId: body.eventId, type: 'room.created', taskId: null, sessionId: null, causalId: null, fence: 0, pin: { ...pin, candidate: null, candidateTree: null }, artifact: null, payload: { title: body.title, odTaskId: body.odTaskId, members } };
    const r = this.commit(room, proposal, { principal: 'owner', role: 'owner' });
    return { status: r.status, room: this.summary(room), tokens, receipt: { seq: r.rec.seq, hash: S.sha256(r.bytes) } };
  }

  // ---------- HTTP entry: returns true if handled ----------
  async handle(req, res, pathname, q) {
    if (!pathname.startsWith('/api/workroom/')) return false;
    try {
      if (pathname === '/api/workroom/evidence') {
        if (!this.actor(req, null).owner || req.method !== 'GET') throw new S.WorkroomError('forbidden_role', 'owner GET only', 403);
        // An explicit owner-only room document read never falls back to the global preview.
        if(q.has('room')||q.has('document')||q.has('revision')){
          const {readRoomDocument}=await import('./workroom-room-document.mjs');
          const names=['room','document','revision'];
          const exactQuery=[...q.keys()].length===3&&names.every(k=>q.getAll(k).length===1);
          const roomId=q.get('room'),revision=q.get('revision');
          const request=exactQuery?{room:roomId,document:q.get('document'),revision:/^[1-9][0-9]{0,6}$/.test(revision)?Number(revision):null}:null;
          let summary=null;
          if(request&&/^wr-[0-9a-f]{20}$/.test(roomId)&&this.store.exists(roomId)){
            try{const room=this.store.room(roomId);room.refresh();summary=this.summary(room);}catch{/* unavailable, no fallback */}
          }
          sendJson(res,200,readRoomDocument(this.d.dataDir,request,summary));return true;
        }
        const {readReviewedPairDirectory}=await import('./workroom-reviewed-pair.mjs');
        const evidence=require('./workroom-evidence').readSnapshot(this.d.dataDir);
        sendJson(res,200,{...evidence,reviewedProposal:readReviewedPairDirectory(this.d.dataDir)}); return true;
      }
      const rg = /^\/api\/workroom\/rooms\/(wr-[0-9a-f]{20})\/(public-document\/status|read-grants|read-grants\/([a-z0-9-]{4,40})\/revoke)$/.exec(pathname);
      if (rg) { await this.readRoute(req, res, rg[1], rg[2], rg[3]); return true; }
      if (pathname === '/api/workroom/metrics') {
        if (!this.actor(req, null).owner || req.method !== 'GET') throw new S.WorkroomError('forbidden_role', 'owner GET only', 403);
        sendJson(res, 200, { authority: 'NONE', metrics: this.metrics }); return true;
      }
      if (pathname === '/api/workroom/rooms') {
        const a = this.actor(req, null);
        if (!a.owner) throw new S.WorkroomError('forbidden_role', 'owner only', 403);
        if (req.method === 'GET') { sendJson(res, 200, { authority: 'NONE', rooms: this.store.roomIds().map((id) => { try { return this.summary(this.store.room(id), true); } catch (err) { return { room: id, latched: err.code }; } }) }); return true; }
        if (req.method === 'POST') { const gen = this.d.epoch(); const body = await readJson(req, this.cfg.limits.maxEventBytes); if (gen !== this.d.epoch() || this.d.isPaused()) throw new S.WorkroomError('paused','STOP crossed room creation.',409); const out = this.createRoom(body); sendJson(res, out.status === 'committed' ? 201 : 200, out); return true; }
        throw new S.WorkroomError('method', 'Sai phương thức.', 405);
      }
      const m = /^\/api\/workroom\/rooms\/(wr-[0-9a-f]{20})(?:\/(events|stream|ack|stop|notes|starts|sample|public-plan|public-starts|artifacts\/([0-9a-f]{64})))?$/.exec(pathname);
      if (!m) throw new S.WorkroomError('not_found', 'Không có API này.', 404);
      const roomId = m[1]; const sub = m[2] || '';
      if (!this.store.exists(roomId)) { this.actor(req, roomId); throw new S.WorkroomError('no_room', 'Không có phòng này.', 404); }
      const room = this.store.room(roomId);
      const a = this.actor(req, roomId);
      if (req.method === 'GET' && sub === '') { room.refresh(); sendJson(res, 200, { authority: 'NONE', paused: Boolean(this.d.isPaused()), room: this.summary(room), you: { principal: a.principal, role: a.role, cursor: room.cursor(a.principal) } }); return true; }
      if (req.method === 'GET' && sub === 'events') {
        room.refresh();
        const after = Math.max(0, Math.trunc(Number(q.get('after'))) || 0);
        if (after > room.state.head.seq) throw new S.WorkroomError('cursor_future', 'after is ahead of head', 409);
        sendJson(res, 200, { authority: 'NONE', head: room.state.head, events: room.records.slice(after).filter((r) => !r.hold).map((r) => r.rec), held: room.records.slice(after).filter((r) => r.hold).map((r) => ({ seq: r.seq, eventId: r.eventId })) }); return true;
      }
      if (req.method === 'GET' && sub === 'stream') { this.stream(req, res, room, a, q); return true; }
      if (req.method === 'GET' && m[3]) { room.refresh(); const ca = room.committedArtifact(m[3]); if (!ca) throw new S.WorkroomError('artifact_not_committed', 'no committed artifact.ready references this digest', 404); const bytes = room.readArtifact(m[3], ca.length); res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length, 'Cache-Control': 'no-store', 'X-Workroom-Sha256': m[3] }); res.end(bytes); return true; }
      if (req.method === 'PUT' && m[3]) {
        if (a.role !== 'writer') throw new S.WorkroomError('forbidden_role', 'only the room writer uploads artifacts', 403);
        if (this.d.isPaused()) throw new S.WorkroomError('paused', 'Đang dừng tất cả.', 409);
        if (room.state.stopped) throw new S.WorkroomError('room_stopped', 'room is stopped', 409);
        const bytes = await readRaw(req, this.cfg.limits.maxArtifactBytes);
        // re-check after the await: a Stop all that landed while the body streamed refuses the upload; a room STOP is
        // re-checked atomically inside the artifact's write transaction.
        if (this.d.isPaused()) throw new S.WorkroomError('paused', 'Đang dừng tất cả.', 409);
        const st = room.putArtifact(m[3], bytes);
        sendJson(res, st === 'created' ? 201 : 200, { status: st, digest: m[3], length: bytes.length }); return true;
      }
      if (req.method !== 'POST') throw new S.WorkroomError('method', 'Sai phương thức.', 405);
      const body = await readJson(req, this.cfg.limits.maxEventBytes);
      if (sub === 'events') {
        if (a.owner) throw new S.WorkroomError('forbidden_role', 'the owner does not post agent events', 403);
        const r = this.commit(room, body, { principal: a.principal, role: a.role });
        sendJson(res, r.status === 'committed' ? 201 : 200, { status: r.status, receipt: { seq: r.rec.seq, hash: S.sha256(r.bytes), eventId: r.rec.eventId }, authority: 'NONE' }); return true;
      }
      if (sub === 'public-plan') {
        if (!a.owner) throw new S.WorkroomError('forbidden_role','only owner requests a public plan',403);
        if (!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join()!=='eventId,facts') throw new S.WorkroomError('schema','public plan: {eventId,facts}',400);
        room.refresh();
        const r=this.commit(room,{eventId:body.eventId,type:'public-plan.requested',taskId:null,sessionId:null,causalId:null,fence:room.state.fence,pin:{...room.state.pin,candidate:null,candidateTree:null},artifact:null,payload:{kind:'public-release-summary',facts:body.facts}},a);
        sendJson(res,r.status==='committed'?201:200,{status:r.status,receipt:{eventId:r.rec.eventId,seq:r.rec.seq,hash:S.sha256(r.bytes)},authority:'NONE'});return true;
      }
      if (sub === 'sample') {
        if (!a.owner) throw new S.WorkroomError('forbidden_role', 'only the owner starts a sample', 403);
        if (Object.keys(body).join() !== 'readyId' || typeof body.readyId !== 'string') throw new S.WorkroomError('schema', 'sample: {readyId}', 400);
        room.refresh(); const sample = room.state.sample;
        if (!sample || sample.readyId !== body.readyId) throw new S.WorkroomError('sample_state', 'sample is not armed', 409);
        const ready = room.record(room.state.eventIds[sample.readyId].seq).rec;
        const r = this.commit(room, { eventId: this.ctlId('sample', sample.readyId), type: 'sample.requested', taskId: null, sessionId: null, causalId: sample.readyId, fence: ready.fence, pin: ready.pin, artifact: null, payload: { kind: 'wr1-offline' } }, { principal: 'owner', role: 'owner' });
        sendJson(res, r.status === 'committed' ? 201 : 200, { status: r.status, receipt: { seq: r.rec.seq, hash: S.sha256(r.bytes), eventId: r.rec.eventId }, authority: 'NONE' }); return true;
      }
      if (sub === 'ack') {
        if (Object.keys(body).sort().join() !== 'eventId,seq') throw new S.WorkroomError('schema', 'ack: {seq, eventId}', 400);
        const r = room.ack(a.principal, body.seq, body.eventId); this.metrics.acks++;
        sendJson(res, 200, { ...r, principal: a.principal }); return true;
      }
      if (sub === 'stop') {
        if (!a.owner) throw new S.WorkroomError('forbidden_role', 'only the owner stops a room', 403);
        if (Object.keys(body).sort().join() !== 'eventId,reason') throw new S.WorkroomError('schema', 'stop: {eventId, reason}', 400);
        const r = room.propose({ eventId: body.eventId, type: 'room.stopped', taskId: null, sessionId: null, causalId: null, fence: room.state.fence, pin: { ...room.state.pin, candidate: null, candidateTree: null }, artifact: null, payload: { reason: body.reason } }, { principal: 'owner', role: 'owner' });
        if (r.status === 'committed') { this.metrics.committed++; this.d.onCommit?.(r.rec); this.notify(room.id); }
        sendJson(res, r.status === 'committed' ? 201 : 200, { status: r.status, receipt: { seq: r.rec.seq, hash: S.sha256(r.bytes) }, fence: room.state.fence }); return true;
      }
      if (sub === 'notes') { sendJson(res, 202, this.note(room, a, body)); return true; }
      if (sub === 'public-starts') {
        if (!['planner','writer','reviewer'].includes(a.role)) throw new S.WorkroomError('forbidden_role','only a room participant reserves a public step',403);
        if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).sort().join() !== 'cause,fence,nonce')
          throw new S.WorkroomError('schema','public-starts: {cause, nonce, fence}',400);
        if (this.d.isPaused()) throw new S.WorkroomError('paused','Đang dừng tất cả.',409);
        const r=room.reservePublicStep({principal:a.principal,role:a.role},body);
        // Read-only display invalidation after durable admission, not an event or
        // evidence that a model has started. No notification can admit a retry.
        this.d.onPublicReservation?.(room.id);
        sendJson(res,201,r); return true;
      }
      if (sub === 'starts') {
        // Fixture-only one-shot operation start (zero authority): only a fresh 201 admits execution; atomic with
        // STOP/fence/lease in the store (see Room.start). An existing start is 409 start_exists (read-only).
        if (!['writer', 'reviewer'].includes(a.role)) throw new S.WorkroomError('forbidden_role', 'only the room writer or reviewer starts an operation', 403);
        if (Object.keys(body).sort().join() !== 'cause,fence,nonce') throw new S.WorkroomError('schema', 'starts: {cause, nonce, fence}', 400);
        if (this.d.isPaused()) throw new S.WorkroomError('paused', 'Đang dừng tất cả.', 409);
        const r = room.start({ principal: a.principal, role: a.role }, body);
        sendJson(res, 201, { ...r, authority: 'NONE' }); return true;
      }
      throw new S.WorkroomError('not_found', 'Không có API này.', 404);
    } catch (err) {
      if (!err.workroom) throw err;
      this.metrics.rejected++;
      if (res.headersSent) { res.destroy(); return true; }
      sendJson(res, err.status || 409, failBody(err), err.close ? { Connection: 'close' } : {});
      if (err.close) res.on('finish', () => req.destroy());
      return true;
    }
  }
  // ---------- WR-ROOM-READ: read grants (owner mint/revoke) and the single read-only status route ----------
  async readRoute(req, res, roomId, sub, grantId) {
    if (sub === 'public-document/status') {
      if (req.method !== 'GET') throw new S.WorkroomError('method', 'GET only', 405);
      const h = String(req.headers.authorization || '');
      const m = /^Workroom\s+(wrr_\S+)$/.exec(h);
      if (!m) throw new S.WorkroomError('wrong_scope', 'this route accepts only a room read grant', 403);
      const grant = this.readGrants.check(m[1], roomId);
      if (!this.store.exists(roomId)) throw new S.WorkroomError('unauthenticated', 'unknown read token', 401);
      sendJson(res, 200, this.publicDocumentStatus(roomId, grant)); return;
    }
    const a = this.actor(req, roomId);
    if (!a.owner) throw new S.WorkroomError('forbidden_role', 'only the owner manages read grants', 403);
    if (req.method !== 'POST') throw new S.WorkroomError('method', 'POST only', 405);
    const body = await readJson(req, this.cfg.limits.maxEventBytes);
    if (grantId) { // revoke: always allowed (it only removes authority), also while paused or stopped
      if (Object.keys(body).length) throw new S.WorkroomError('schema', 'revoke: {}', 400);
      sendJson(res, 200, { ...this.readGrants.revoke(roomId, grantId), authority: 'NONE' }); return;
    }
    if (Object.keys(body).sort().join() !== 'expiresInSec,grantId') throw new S.WorkroomError('schema', 'read grant: {grantId, expiresInSec}', 400);
    if (this.d.isPaused()) throw new S.WorkroomError('paused', 'Đang dừng tất cả.', 409);
    if (!this.store.exists(roomId)) throw new S.WorkroomError('no_room', 'Không có phòng này.', 404);
    const room = this.store.room(roomId); room.refresh();
    if (room.state.stopped) throw new S.WorkroomError('room_stopped', 'no new read grant after STOP', 409);
    sendJson(res, 201, { ...this.readGrants.mint(roomId, body), authority: 'NONE', note: 'shown once; stored only as sha256' });
  }
  // Minimal metadata only: no principals, facts, outline, draft text or hash, events, artifacts, cursors or tokens.
  publicDocumentStatus(roomId, grant) {
    const version = { store: S.SCHEMA_ID, event: S.SCHEMA, readGrants: RG.SCHEMA_ID, build: { declaredCommit: this.cfg.read?.buildCommit ?? null, attested: false } };
    const base = { authority: 'NONE', scope: 'public-document-status', room: roomId, version, grantExpiresAt: grant.expiresAt };
    let st;
    // Any store/room failure (corrupt, latched, held, busy) is UNKNOWN: identity and version only, never stale status.
    try { const room = this.store.room(roomId); room.refresh(); st = room.state; if (room.latched || room.quarantine().length || room.roomHold()) throw new Error('held'); }
    catch { return { ...base, state: 'UNKNOWN' }; }
    const roles = Object.values(st.members).map((x) => x.role).sort();
    const rolesDistinct = Object.keys(st.members).length === 3 && roles.join() === 'planner,reviewer,writer';
    if (!rolesDistinct) return { ...base, state: 'UNKNOWN' };
    return { ...base, state: 'OK', revision: st.head.seq, stopped: st.stopped, paused: Boolean(this.d.isPaused()), roles, rolesDistinct, publicDocument: { status: st.publicPlan ? st.publicPlan.status : 'NONE' } };
  }
  close() { this.readGrants?.close(); this.evidenceWatcher?.close(); for (const set of this.subs.values()) for (const sub of [...set]) this.closeSub(sub); this.store.close(); }
}

module.exports = { WorkroomBus, configFromEnv, CAPS };
