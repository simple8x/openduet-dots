'use strict';
// WR0-R6.1: Dot's R6 review findings as red->green regressions.
//  F1 one store owner = one store INSTANCE: no second instance (same pid or child) while the owner lives; owner token
//     fenced in every mutating transaction; close() releases only its own row; a latched store cannot be bypassed.
//  F2 (R6.2) one-shot SERVER start before an agent effect (room + cause + fence + lease, atomic with STOP): only a fresh
//     commit admits; any existing start is read-only; ambiguity (lost response, cloned/rolled-back state, another
//     consumer) -> UNKNOWN HOLD, never a second model step; publication must match its start.
//  F3 the agent verifies the committed snapshot through its head before considering any effect: a STOP already in the
//     snapshot means zero new starts, even when later frames arrive late/out of order; uploads re-check after the body.
//  F4 a Workroom commit parked in the shared event loop delays /api/stop_all, so a lab process never hosts legacy
//     effect control (workroom_lab_isolated).
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const D = require('../testlib/wr0-db');
const W = require('../testlib/workroom');
const { OPT } = require('../testlib/e2e');
const { SKIP, PLAN, OWNER, assign, setup, raw, child, roomEv } = D;
const LOPT = { ...OPT, skip: OPT.skip || W.LAB_SKIP, timeout: 120000 };
const ev = (s, room, token, body) => W.api(s, token, 'POST', `/api/workroom/rooms/${room}/events`, body);
const start = (s, room, token, body) => W.api(s, token, 'POST', `/api/workroom/rooms/${room}/starts`, body);
const STOPX = () => D.STOP();
const nonce = (c) => c.repeat(32);
const count = (h, kind) => h.log().filter((l) => l.kind === kind).length;

// ---------------- F1 ----------------
test('F1 Dot repro: same process opens A and B; B.close cannot free A\'s ownership; a child cannot take over while A lives; A keeps committing alone', { skip: SKIP, timeout: 60000 }, (t) => {
  const { dir, roomId, open } = setup(t, 'f1own');
  const a = open(); const ar = a.room(roomId); ar.propose(roomEv('f1own'), OWNER);
  let b = null; try { b = open(); } catch (e) { assert.equal(e.code, 'store_owned', 'second same-process instance refused'); }
  if (b) b.close(); // on the R6 candidate this deleted A's owner row by pid/start
  const c = child(dir, 'try{const st=mk();console.log("owner:"+process.pid);st.close();}catch(e){console.log(e.code)}');
  assert.equal(c.stdout.trim(), 'store_owned', 'a child cannot become owner while A lives');
  assert.equal(raw(dir, (d) => d.prepare('SELECT token FROM owner WHERE id = 1').get().token), a.token, 'A still owns the DB');
  assert.equal(ar.propose(assign('after-takeover'), PLAN).status, 'committed', 'A is the only writer');
  a.close();
  const c2 = child(dir, 'const st=mk();console.log("ok:"+st.epoch);st.close();');
  assert.match(c2.stdout.trim(), /^ok:\d+$/, 'after A closes exactly one new owner can open');
});

test('F1 owner fence: a stale instance whose owner row was taken is refused and latched on its next write; its close never deletes the new owner\'s row', { skip: SKIP }, (t) => {
  const { dir, roomId, create } = setup(t, 'f1fence');
  const r = create();
  raw(dir, (d) => d.prepare("UPDATE owner SET token = 'ffffffffffffffffffffffffffffffff', epoch = epoch + 1 WHERE id = 1").run()); // simulated takeover
  assert.throws(() => r.propose(assign('stale'), PLAN), (e) => e.code === 'owner_lost');
  assert.throws(() => r.ack('wri', 1, 'room-f1fence-000001'), (e) => e.code === 'outcome_unknown', 'latched: no further write, no ACK');
  assert.equal(raw(dir, (d) => d.prepare("SELECT count(*) AS n FROM events WHERE event_id = 'asg-stale-0000'").get().n), 0, 'nothing written by the stale writer');
  r.store.close();
  assert.equal(raw(dir, (d) => d.prepare('SELECT token FROM owner WHERE id = 1').get().token), 'f'.repeat(32), 'close() is a CAS on its own token');
});

test('F1 same PID: a second instance is refused until the first closes; takeover of a dead owner bumps the epoch; a latched store cannot be bypassed while open', { skip: SKIP, timeout: 60000 }, (t) => {
  const { dir, roomId, create, open, room } = setup(t, 'f1pid');
  const a = create(); const e1 = a.store.epoch;
  assert.throws(() => open(), (e) => e.code === 'store_owned');
  a.store.close();
  const b = room(); assert.equal(b.store.epoch, e1 + 1);
  b.store.close();
  const k = child(dir, `const st=mk();process.kill(process.pid,'SIGKILL');`); assert.equal(k.signal, 'SIGKILL'); // dead owner row left behind
  const c = room(); assert.ok(c.store.epoch >= e1 + 3, 'dead child owner taken over (epoch bumped)');
  const L = c.store; L.latched = 'unknown'; // as after an uncertain COMMIT
  assert.throws(() => open(), (e) => e.code === 'store_owned', 'latched store still owns the DB: no same-process bypass');
  assert.throws(() => c.propose(assign('x'), PLAN), (e) => e.code === 'outcome_unknown');
  L.close();
  const d2 = room(); assert.equal(d2.state.head.seq, 1, 'reopen reconciles from the durable DB');
});

// ---------------- F2 (R6.2: one-shot start, never a reusable grant) ----------------
test('F2 store: only a fresh start admits; same nonce + wrong fence, after STOP, or again -> refused; superseded lease refused; publication must match the start', { skip: SKIP }, (t) => {
  const { create } = setup(t, 'f2st');
  const r = create(); r.propose(assign('t1'), PLAN);
  const WRI = D.WRI; const N = nonce('a');
  assert.equal(r.start(WRI, { cause: 'asg-t1-0000', nonce: N, fence: 0 }).status, 'started');
  assert.throws(() => r.start(WRI, { cause: 'asg-t1-0000', nonce: N, fence: 999 }), (e) => e.code === 'stale_fence', 'same id, different fence: refused');
  assert.throws(() => r.start(WRI, { cause: 'asg-t1-0000', nonce: N, fence: 0 }), (e) => e.code === 'start_exists', 'identical retry is read-only, never admission');
  assert.throws(() => r.start(WRI, { cause: 'asg-t1-0000', nonce: nonce('b'), fence: 0 }), (e) => e.code === 'start_exists');
  assert.deepEqual(r.startOf('asg-t1-0000'), { kind: 'artifact', principal: 'wri', fence: 0, head: 2 }, 'inspection is read-only');
  r.propose(assign('t2'), PLAN);
  const bytes = Buffer.from('diff --git a/z b/z\n'); const digest = D.S.sha256(bytes); r.putArtifact(digest, bytes);
  const art = (task) => ({ eventId: `art-${task}-00000`, type: 'artifact.ready', taskId: task, sessionId: 'w', causalId: `asg-${task}-0000`, fence: 0, pin: { ...D.PIN, candidate: D.H40('c'), candidateTree: D.H40('d') }, artifact: { digest, length: bytes.length }, payload: { name: 'p', mediaType: 'text/x-diff' } });
  assert.throws(() => r.propose(art('t2'), WRI), (e) => e.code === 'no_start', 'no publication without its start');
  assert.equal(r.propose(art('t1'), WRI).status, 'committed', 'publication matching its start');
  assert.equal(r.propose(art('t1'), WRI).status, 'duplicate', 'durable computed replay stays idempotent');
  assert.throws(() => r.start(WRI, { cause: 'asg-t1-0000', nonce: nonce('c'), fence: 0 }), (e) => e.code === 'task_state', 'superseded lease (artifact already published)');
  r.propose(STOPX(), OWNER);
  assert.throws(() => r.start(WRI, { cause: 'asg-t2-0000', nonce: N, fence: 0 }), (e) => e.code === 'room_stopped', 'STOP wins, any nonce');
  assert.throws(() => r.start(WRI, { cause: 'asg-t2-0000', nonce: N, fence: 1 }), (e) => e.code === 'room_stopped');
});

test('F2 HTTP: identical-nonce concurrent starts -> exactly one 201, the other start_exists; wrong role/lease refused', LOPT, async () => {
  const s = await W.labServer();
  const { room, tokens, pin } = await W.setupRoom(s);
  const a = await ev(s, room, tokens.plan, W.assignProposal(pin, 'c1')); const cause = a.json.receipt.eventId;
  assert.equal((await start(s, room, tokens.rev, { cause, nonce: nonce('a'), fence: 0 })).json.code, 'task_state');
  assert.equal((await start(s, room, tokens.plan, { cause, nonce: nonce('a'), fence: 0 })).status, 403);
  const rs = await Promise.all([1, 2, 3, 4].map(() => start(s, room, tokens.wri, { cause, nonce: nonce('a'), fence: 0 })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409, 409, 409]);
  assert.ok(rs.filter((r) => r.status === 409).every((r) => r.json.code === 'start_exists'));
});

test('F2 Dot repro: crash after the start was committed (response lost to the runner), state cloned byte-identical to A and B, both started together -> zero effects (HOLD)', LOPT, async () => {
  const s = await W.labServer();
  const { repo, room, tokens, pin } = await W.setupRoom(s);
  const w = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none', env: { WR_AGENT_CRASH: 'after_admit:task.assigned' } });
  assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, 'cl'))).status, 201);
  assert.equal((await w.done).sig, 'SIGKILL');
  const saved = fs.readFileSync(w.stateFile); assert.match(saved.toString(), /"admitting"/);
  const clones = ['A', 'B'].map(() => { const f = `${W.tmp('wr0-clone-')}/state.json`; fs.writeFileSync(f, saved); return W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none', stateFile: f, env: { WR_AGENT_CRASH: 'after_started:task.assigned' } }); });
  await W.until(() => clones.every((c) => count(c, 'effect_unknown') === 1), 'both HOLD', 30000);
  await W.sleep(300); for (const c of clones) { c.proc.kill('SIGKILL'); await c.done; }
  assert.deepEqual(clones.map((c) => count(c, 'effect_start')), [0, 0]);
  assert.ok(clones.every((c) => c.log().every((l) => l.kind !== 'admit')), 'an admitting record is never re-requested');
  assert.equal(count(w, 'effect_start'), 0); assert.equal((await W.roomState(s, room)).counts['artifact.ready'] || 0, 0);
});

test('F2 crash after start / lost or rolled-back state / dual consumers: never a second effect', LOPT, async () => {
  const s = await W.labServer();
  // (a) crash after the durable start, local state then lost or rolled back to empty -> fresh admit -> start_exists -> HOLD
  for (const mode of ['lost', 'rolled_back']) {
    const { repo, room, tokens, pin } = await W.setupRoom(s);
    const w = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none', env: { WR_AGENT_CRASH: 'after_started:task.assigned' } });
    assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, `r${mode.length}`))).status, 201);
    assert.equal((await w.done).sig, 'SIGKILL');
    if (mode === 'lost') fs.rmSync(w.stateFile); else fs.writeFileSync(w.stateFile, JSON.stringify({ session: 'old', ops: {} }));
    w.restart({ WR_AGENT_CRASH: '' });
    await W.until(() => w.log().some((l) => l.kind === 'effect_unknown' && l.why === 'start_exists'), `HOLD (${mode})`, 30000);
    await W.sleep(300); w.proc.kill('SIGKILL'); await w.done;
    assert.equal(count(w, 'effect_start'), 1, `${mode}: one model step in total`);
    assert.equal((await W.roomState(s, room)).counts['artifact.ready'] || 0, 0);
  }
  // (b) crash after the durable start with intact state -> UNKNOWN HOLD (no automatic retry)
  { const { repo, room, tokens, pin } = await W.setupRoom(s);
    const w = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none', env: { WR_AGENT_CRASH: 'after_started:task.assigned' } });
    assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, 'ii'))).status, 201); await w.done;
    w.restart({ WR_AGENT_CRASH: '' }); await W.until(() => count(w, 'effect_unknown') === 1, 'HOLD', 30000);
    await W.sleep(300); w.proc.kill('SIGKILL'); await w.done; assert.equal(count(w, 'effect_start'), 1); }
  // (c) two consumers of one writer role with their own state: exactly one effect, the other HOLDs
  { const { repo, room, tokens, pin } = await W.setupRoom(s);
    const w1 = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none' });
    const w2 = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none' });
    await W.sleep(300);
    assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, 'dual'))).status, 201);
    await W.until(async () => ((await W.roomState(s, room)).counts['artifact.ready'] || 0) === 1 && [w1, w2].some((w) => count(w, 'effect_unknown') === 1), 'one effect, one HOLD', 30000);
    await W.sleep(300); for (const w of [w1, w2]) { w.proc.kill('SIGKILL'); await w.done; }
    assert.equal(count(w1, 'effect_start') + count(w2, 'effect_start'), 1); }
});

test('F2 superseded lease: after FIX_REQUIRED and a new assignment, the old assignment can never be started', LOPT, async () => {
  const s = await W.labServer();
  const { repo, room, tokens, pin } = await W.setupRoom(s);
  const writer = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none' });
  const reviewer = W.agent(s, { room, role: 'reviewer', token: tokens.rev, repoCwd: repo.cwd, exitOn: 'none' });
  const bad = W.assignProposal(pin, 'fx', { payload: { assignee: 'wri', contract: { ...W.CONTRACT, expect: 'text that is never present' } } });
  const a1 = await ev(s, room, tokens.plan, bad); assert.equal(a1.status, 201);
  await W.until(async () => (await W.roomState(s, room)).tasks[0]?.outcome?.outcome === 'FIX_REQUIRED', 'FIX_REQUIRED', 60000);
  const a2 = await ev(s, room, tokens.plan, W.assignProposal(pin, 'fx')); assert.equal(a2.status, 201);
  await W.until(async () => (await W.roomState(s, room)).tasks[0]?.outcome?.outcome === 'VERIFIED', 'VERIFIED after reassignment', 60000);
  for (const h of [writer, reviewer]) { h.proc.kill('SIGKILL'); await h.done; }
  assert.equal((await start(s, room, tokens.wri, { cause: a1.json.receipt.eventId, nonce: nonce('d'), fence: 0 })).json.code, 'task_state');
  assert.equal(count(writer, 'effect_start'), 2, 'one start per lease');
});

// ---------------- F3 ----------------
// Adversarial transport: a server whose snapshot already holds STOP (head 3) but whose stream delivers seq 1 and 2 at
// once and seq 3 only after 500 ms, ignoring Last-Event-ID (legitimate segmentation, or worse).
test('F3 Dot repro: STOP already in the verified snapshot -> zero effect starts even when seq 3 arrives late', LOPT, async () => {
  const s = await W.labServer();
  const { repo, room, tokens, pin } = await W.setupRoom(s);
  assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, 's1'))).status, 201);
  assert.equal((await W.api(s, null, 'POST', `/api/workroom/rooms/${room}/stop`, { eventId: W.eid('stop'), reason: 'owner STOP' })).status, 201);
  const snap = (await W.api(s, tokens.wri, 'GET', `/api/workroom/rooms/${room}/events?after=0`)).json; assert.equal(snap.head.seq, 3);
  const you = (await W.api(s, tokens.wri, 'GET', `/api/workroom/rooms/${room}`)).json;
  const raws = (await W.roomEvents(s, room));
  const frames = raws.map((r) => `id: ${r.seq}\nevent: wr\ndata: ${require('../core/workroom-store').canonical(r)}\n\n`);
  const hits = { claims: 0, acks: 0 };
  const fake = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.endsWith('/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`event: hello\ndata: ${JSON.stringify({ room, from: 0, head: 3 })}\n\n`); res.write(frames[0]); res.write(frames[1]);
      setTimeout(() => { try { res.write(frames[2]); } catch { /* */ } }, 500); return;
    }
    let body = ''; req.on('data', (d) => { body += d; }); req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (u.pathname.endsWith('/starts')) { hits.claims++; res.writeHead(409); return res.end(JSON.stringify({ code: 'room_stopped' })); }
      if (u.pathname.endsWith('/ack')) { hits.acks++; return res.end(JSON.stringify({ status: 'advanced' })); }
      if (u.pathname.endsWith('/events')) return res.end(JSON.stringify(snap));
      return res.end(JSON.stringify(you));
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const w = W.agent({ dir: s.dir, port: fake.address().port }, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none', env: { WR_AGENT_CRASH: 'after_started:task.assigned' } });
  await W.sleep(1500); w.proc.kill('SIGKILL'); await w.done; fake.close();
  assert.equal(count(w, 'effect_start'), 0, 'no effect for an already stopped room');
  assert.equal(hits.claims, 0, 'never even asked for a start');
  assert.ok(w.log().some((l) => l.kind === 'snapshot' && l.stopped === true));
});

test('F3 uploads: a room STOP or Stop all that lands while the artifact body streams refuses the upload', LOPT, async () => {
  for (const kind of ['room', 'all']) {
    const s = await W.labServer();
    const { room, tokens, pin } = await W.setupRoom(s);
    assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, 'u1'))).status, 201);
    const bytes = Buffer.from('diff --git a/x b/x\n'); const digest = W.sha256(bytes);
    const out = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', path: `/api/workroom/rooms/${room}/artifacts/${digest}`, headers: { authorization: `Workroom ${tokens.wri}`, 'content-type': 'application/octet-stream', 'content-length': bytes.length } }, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) })); });
      req.on('error', reject);
      req.write(bytes.subarray(0, 5));
      (async () => {
        if (kind === 'room') assert.equal((await W.api(s, null, 'POST', `/api/workroom/rooms/${room}/stop`, { eventId: W.eid('stop'), reason: 'owner STOP' })).status, 201);
        else assert.equal((await s.req('POST', '/api/stop_all', {})).status, 200);
        req.end(bytes.subarray(5));
      })().catch(reject);
    });
    assert.equal(out.json.code, kind === 'room' ? 'room_stopped' : 'paused', JSON.stringify(out.json));
  }
});

// ---------------- F4 ----------------
test('F4 a Workroom commit parked in the shared event loop delays legacy Stop all, so the lab process refuses every legacy effect (workroom_lab_isolated)', LOPT, async (t) => {
  const s = await W.labServer({ env: { OPENDUET_WORKROOM_TEST_PARK: 'in_tx:task.assigned:1500' } });
  const { room, tokens, pin } = await W.setupRoom(s);
  const g0 = (await s.state()).stopGen ?? null;
  const t0 = Date.now();
  const parked = ev(s, room, tokens.plan, W.assignProposal(pin, 'p1')).then((r) => ({ r, at: Date.now() - t0 }));
  await W.sleep(150);
  const stop = s.req('POST', '/api/stop_all', {}).then((r) => ({ r, at: Date.now() - t0 }));
  const [p, st] = await Promise.all([parked, stop]);
  t.diagnostic(`F4 raw: parked commit answered at ${p.at} ms, stop_all answered at ${st.at} ms (park 1500 ms, stop sent at ~150 ms)`);
  assert.equal(p.r.status, 201); assert.equal(st.r.status, 200);
  assert.ok(st.at >= 1400, 'measured: Stop all cannot run while a Workroom transaction blocks the shared event loop');
  // hence: no legacy effect can exist in a lab process
  const repo = W.fixtureRepo(); await s.repo({ cwd: repo.cwd, name: 'f4' });
  assert.equal((await s.req('POST', '/api/resume_all', {})).status, 200);
  const said = await s.say('@f4 ?xin chào'); assert.ok(said.status < 300, `legacy chat/task creation unchanged: ${said.status} ${said.text}`);
  await W.until(async () => (await s.state()).tasks.some((x) => x.blocked?.code === 'workroom_lab_isolated'), 'legacy run refused: workroom_lab_isolated', 10000);
  const state = await s.state();
  assert.ok(state.tasks.every((x) => !x.run || !['pending_start', 'planning', 'running'].includes(x.run.status)), 'no legacy run in a lab process');
  assert.equal((await s.req('POST', '/api/checkin', {})).json.code, 'workroom_lab_isolated');
  const task = state.tasks[0];
  assert.equal((await s.req('POST', `/api/tasks/${task.id}/resume`, {})).json.code, 'workroom_lab_isolated');
  assert.match(state.workroom.labIsolation, /workroom_lab_isolated/);
  if (g0 !== null) assert.ok(((await s.state()).stopGen ?? 0) > g0, 'Stop all generation recorded (after the parked commit released the loop)');
});

test('F4 entering lab requires no existing active or unresolved legacy effect: an effect in flight left by a non-lab process refuses lab start', LOPT, async () => {
  const { boot } = require('../testlib/e2e');
  const s1 = await boot({});
  const repo = W.fixtureRepo(); await s1.repo({ cwd: repo.cwd, name: 'f4e' });
  assert.ok((await s1.say('?xin chào')).status < 300);
  await W.until(async () => (await s1.state()).tasks.length === 1, 'task', 10000);
  await s1.kill();
  const f = require('path').join(s1.dir, 'data', 'state.json');
  const st = JSON.parse(fs.readFileSync(f, 'utf8')); st.tasks[0].effectInFlight = true; fs.writeFileSync(f, JSON.stringify(st));
  const s2 = await W.labServer({ dir: s1.dir, expectExit: true });
  assert.match(s2.log, /workroom_lab_isolated: legacy runs\/effects still open or unresolved/);
  st.tasks[0].effectInFlight = false; fs.writeFileSync(f, JSON.stringify(st));
  const s3 = await W.labServer({ dir: s1.dir, noProvision: true });
  assert.equal((await s3.state()).workroom.production, 'HOLD', 'with nothing open the lab starts');
  assert.equal((await s3.req('POST', '/api/watch/poll', {})).json.code, 'workroom_lab_isolated');
  const task = (await s3.state()).tasks[0];
  assert.equal((await s3.req('POST', `/api/tasks/${task.id}/reconcile`, {})).json.code, 'workroom_lab_isolated');
});

test('F4 (R6.2) a lab process makes no provider request: a stored connection to a synthetic loopback model endpoint is never contacted (counter 0), new/changed keys refused', LOPT, async () => {
  const { boot } = require('../testlib/e2e');
  let hits = 0;
  const model = http.createServer((req, res) => { hits++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'fixture-model' }] })); });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${model.address().port}/v1`;
  const s1 = await boot({});
  const c = await s1.req('POST', '/api/connections', { provider: 'ollama', name: 'loop', baseUrl: base }); assert.equal(c.status, 201, c.text);
  assert.deepEqual((await s1.req('GET', `/api/connections/${c.json.id}/models`)).json.models, ['fixture-model'], 'control: outside lab the endpoint is reachable');
  const before = hits; assert.ok(before >= 1);
  await s1.kill();
  const s2 = await W.labServer({ dir: s1.dir });
  assert.equal((await s2.req('GET', `/api/connections/${c.json.id}/models`)).json.code, 'workroom_lab_isolated');
  assert.equal((await s2.req('POST', '/api/connections', { provider: 'ollama', name: 'x', baseUrl: base })).json.code, 'workroom_lab_isolated');
  assert.equal((await s2.req('PATCH', `/api/connections/${c.json.id}`, { key: 'k' })).json.code, 'workroom_lab_isolated');
  model.close();
  assert.equal(hits - before, 0, 'zero requests to the provider endpoint from the lab process');
});

test('F4 (R6.2) a lab process refuses to boot with an active effect broker, AIOS or ICM configuration (checked before any effect path initialises)', LOPT, async () => {
  for (const [k, v] of [['OPENDUET_BROKER_INSECURE_DEV', '1'], ['OPENDUET_BROKER_SOCKET', '/tmp/none.sock'], ['OPENDUET_AIOS_CONTROL_PIN_FILE', '/tmp/none-pin.json'], ['OPENDUET_ICM_GIT_DIR', '/tmp/none-icm']]) {
    const s = await W.labServer({ expectExit: true, env: { [k]: v } });
    assert.match(s.log, new RegExp(`workroom_lab_isolated: a Workroom lab process is offline; refused configuration: .*${k}`), `${k}: ${s.log.slice(-300)}`);
  }
});
