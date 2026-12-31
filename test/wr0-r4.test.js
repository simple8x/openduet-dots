'use strict';
// WR0-R4 findings as adapter-neutral regression (R6 SQLite adapter): a recovering process can never destroy or reuse
// another writer's committed record (Dot's ABA), nothing is delivered before its durability is proven, STOP/ACK racing
// recovery keep one history. Real child processes.
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../testlib/wr0-db');
const { SKIP, PLAN, OWNER, assign, STOP, setup, raw, child } = D;
const killIn = (dir, roomId, hook, taskId) => child(dir, `const st=mk({hooks:{${hook}:(r)=>{if(r.taskId===${JSON.stringify(taskId)})process.kill(process.pid,'SIGKILL');}}});st.room(${JSON.stringify(roomId)}).propose(${JSON.stringify(assign(taskId))},{principal:'plan',role:'planner'});`);
const delivered = (r) => r.records.map((x) => x.rec.eventId);

test('R4-ABA Dot repro (adapter form): owner dies mid-transaction at seq 2; recovery + a healthy commit + a second recoverer cannot remove or overwrite anything; healthy event survives reopen', { skip: SKIP, timeout: 60000 }, (t) => {
  const { dir, roomId, create, room, open } = setup(t, 'r4aba');
  create().store.close();
  assert.equal(killIn(dir, roomId, 'in_tx', 'x1').signal, 'SIGKILL');
  // A opens (hot journal rolled back by SQLite under its lock and A takes over the dead owner); while A reads, another
  // connection cannot commit (busy until A's snapshot ends); a second recoverer cannot even open while A is alive.
  let bRes = null;
  const A = room({ hooks: { in_read: () => { if (bRes === null) bRes = D.probeWrite(dir); } } });
  assert.equal(bRes, 'store_busy');
  assert.throws(() => open(), (e) => e.code === 'store_owned', 'second recoverer (same process) refused while A lives');
  assert.equal(child(dir, 'try{mk();console.log("opened")}catch(e){console.log(e.code)}').stdout.trim(), 'store_owned', 'second recoverer (child) refused');
  assert.equal(A.propose(assign('h1'), PLAN).status, 'committed');
  assert.equal(A.resolvePending(), null, 'no pending slot exists to resolve');
  A.refresh(); assert.equal(A.latched, null); A.store.close();
  const f = room();
  assert.deepEqual(delivered(f), ['room-r4aba-000001', 'asg-h1-0000'], 'healthy committed event exists after reopen; the killed record never existed');
  assert.equal(f.propose(assign('x1'), PLAN).rec.seq, 3, 'the rolled-back record never became visible; a resend is a new commit (no external effect re-run)');
  assert.equal(raw(dir, (d) => Object.values(d.prepare('PRAGMA integrity_check').get())[0]), 'ok');
});

test('R4-ABA child recovery race: owner killed mid-transaction, then 3 processes race to become owner and commit, 5 rounds: one history, each healthy event once', { skip: SKIP, timeout: 120000 }, async (t) => {
  for (let round = 0; round < 5; round++) {
    const { dir, roomId, create, room } = setup(t, `r4r${round}`);
    create().store.close();
    assert.equal(killIn(dir, roomId, 'in_tx', `d${round}`).signal, 'SIGKILL');
    const procs = ['ha', 'hb', 'hc'].map((x) => child(dir, `let st;for(;;){try{st=mk();break;}catch(e){if(e.code!=='store_owned'&&e.code!=='store_busy')throw e;}}const r=st.room(${JSON.stringify(roomId)});const p=${JSON.stringify(assign('X'))};p.eventId='asg-'+args[0]+'-0000';p.taskId=args[0];for(;;){try{r.propose(p,{principal:'plan',role:'planner'});break;}catch(e){if(e.code!=='store_busy')throw e;}}st.close();`, [`${x}${round}`], { async: true }));
    await Promise.all(procs.map((p) => new Promise((res, rej) => { let e = ''; p.stderr.on('data', (d) => { e += d; }); p.on('close', (c) => (c === 0 ? res() : rej(new Error(e)))); })));
    const f = room();
    assert.equal(f.state.head.seq, 4);
    assert.deepEqual(delivered(f).slice(1).sort(), [`asg-ha${round}-0000`, `asg-hb${round}-0000`, `asg-hc${round}-0000`].sort());
    f.store.close();
  }
});

test('R4-EIO (adapter form): a COMMIT whose durability is unproven is never delivered, ACKed, dispatched or reissued by the latched store; the durable DB decides on reopen', { skip: SKIP }, (t) => {
  const { create, room } = setup(t, 'r4eio');
  const r0 = create(); r0.propose(assign('t1'), PLAN); D.startAs(r0, D.WRI, 'asg-t1-0000');
  const bytes = Buffer.from('diff --git a/a.txt b/a.txt\n'); const digest = D.S.sha256(bytes); r0.putArtifact(digest, bytes); r0.store.close();
  const art = { eventId: 'art-t1-00000', type: 'artifact.ready', taskId: 't1', sessionId: 'w', causalId: 'asg-t1-0000', fence: 0, pin: { ...D.PIN, candidate: D.H40('c'), candidateTree: D.H40('d') }, artifact: { digest, length: bytes.length }, payload: { name: 'p', mediaType: 'text/x-diff' } };
  const r = room({ faults: { commit: (k) => (k === 'artifact.ready' ? 'ioerr_after_commit' : null) } });
  assert.throws(() => r.propose(art, D.WRI), (e) => e.code === 'outcome_unknown');
  assert.equal(r.state.head.seq, 2, 'not published by this store'); assert.equal(r.committedArtifact(digest), null);
  assert.throws(() => r.pendingOutbox(), (e) => e.code === 'outcome_unknown', 'no reaction from a latched store');
  r.store.close();
  const re = room();
  assert.equal(re.state.head.seq, 3, 'durable: committed'); assert.equal(re.pendingOutbox().length, 1, 'its reaction intent is durable with it');
  assert.equal(re.propose(art, D.WRI).status, 'duplicate', 'the resend returns the original committed record');
});

test('R4 STOP and ACK racing a recovering open keep one history; the fence holds after STOP', { skip: SKIP, timeout: 60000 }, (t) => {
  const { dir, roomId, create, room, open } = setup(t, 'r4stop');
  create().store.close();
  assert.equal(killIn(dir, roomId, 'in_tx', 'z1').signal, 'SIGKILL');
  const o = open().room(roomId);
  o.propose(STOP(), OWNER); o.ack('rev', 1, 'room-r4stop-000001'); o.ack('rev', 2, STOP().eventId);
  o.store.close();
  const f = room();
  assert.deepEqual(delivered(f), ['room-r4stop-000001', STOP().eventId]); assert.equal(f.state.stopped, true); assert.equal(f.cursor('rev'), 2);
  assert.throws(() => f.propose(assign('after'), PLAN), (e) => ['stale_fence', 'room_stopped', 'stopped'].includes(e.code));
});
