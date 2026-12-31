'use strict';
// WR0-R5 acceptance A1-A4 + the all-or-nothing fault table, adapter form (R6 SQLite). Universal rule: no record (room,
// event, reaction intent, STOP, ACK receipt/cursor, artifact) is used, counted, delivered or reported as success unless
// its COMMIT returned; a failed or uncertain COMMIT is never turned into success; nothing later depends on it.
// Fault harness at the adapter boundary: synthetic IOERR at COMMIT (rolled back / after a durable commit) and real
// process SIGKILL inside the transaction for every write kind. Not power loss, not VFS fault injection (see report).
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../testlib/wr0-db');
const { SKIP, PLAN, OWNER, WRI, assign, STOP, setup, raw, child, roomEv } = D;
const ART = (digest, length) => ({ eventId: 'art-t1-00000', type: 'artifact.ready', taskId: 't1', sessionId: 'w', causalId: 'asg-t1-0000', fence: 0, pin: { ...D.PIN, candidate: D.H40('c'), candidateTree: D.H40('d') }, artifact: { digest, length }, payload: { name: 'p', mediaType: 'text/x-diff' } });

test('A1 ACK durability: a receipt whose COMMIT failed is never counted, a duplicate ACK on the latched store is not a success, reopen decides', { skip: SKIP }, (t) => {
  const { dir, create, open, roomId, room } = setup(t, 'a1');
  create().store.close();
  const A = room({ faults: { commit: (k) => (k === 'ack' ? 'ioerr_rolled_back' : null) } });
  const other = D.view(dir, roomId);
  assert.throws(() => A.ack('rev', 1, 'room-a1-000001'), (e) => e.code === 'outcome_unknown');
  assert.equal(other.cursor('rev'), 0, 'an independent read-only connection never counts it');
  assert.throws(() => A.ack('rev', 1, 'room-a1-000001'), (e) => e.code === 'outcome_unknown', 'duplicate is not a success');
  assert.throws(() => open(), (e) => e.code === 'store_owned', 'the latched store cannot be bypassed by a second instance while it is open');
  A.store.close(); other.close();
  const B = room(); assert.equal(B.cursor('rev'), 0);
  assert.equal(B.ack('rev', 1, 'room-a1-000001').status, 'advanced'); B.store.close();
  const C = room({ faults: { commit: (k) => (k === 'ack' ? 'ioerr_after_commit' : null) } }); C.propose(assign('q'), PLAN);
  assert.throws(() => C.ack('rev', 2, 'asg-q-0000'), (e) => e.code === 'outcome_unknown'); C.store.close();
  const E = room(); assert.equal(E.cursor('rev'), 2, 'durable after an uncertain response'); assert.equal(E.ack('rev', 2, 'asg-q-0000').status, 'same', 'read back from the durable DB');
});

test('A2 room creation: the room row and its first event commit together or not at all; nobody reports a room that does not exist', { skip: SKIP }, (t) => {
  const { roomId, open } = setup(t, 'a2');
  const s1 = open({ faults: { commit: (k) => (k === 'room.created' ? 'ioerr_rolled_back' : null) } });
  assert.throws(() => s1.room(roomId).propose(roomEv('a2'), OWNER), (e) => e.code === 'outcome_unknown'); s1.close();
  const s2 = open(); assert.deepEqual(s2.roomIds(), []); assert.equal(s2.exists(roomId), false);
  assert.equal(s2.room(roomId).propose(roomEv('a2'), OWNER).status, 'committed'); assert.deepEqual(s2.roomIds(), [roomId]);
});

test('A3 artifact durability: bytes whose COMMIT failed are never referenced; the reference commits only with committed bytes', { skip: SKIP }, (t) => {
  const { create, room } = setup(t, 'a3');
  const r = create(); r.propose(assign('t1'), PLAN); D.startAs(r, WRI, 'asg-t1-0000'); r.store.close();
  const bytes = Buffer.from('diff --git a/a.txt b/a.txt\n'); const digest = D.S.sha256(bytes);
  const A = room({ faults: { commit: (k) => (k === 'artifact' ? 'ioerr_rolled_back' : null) } });
  assert.throws(() => A.putArtifact(digest, bytes), (e) => e.code === 'outcome_unknown'); A.store.close();
  const B = room();
  assert.throws(() => B.propose(ART(digest, bytes.length), WRI), (e) => e.code === 'artifact_missing');
  assert.equal(B.putArtifact(digest, bytes), 'created'); assert.equal(B.propose(ART(digest, bytes.length), WRI).status, 'committed'); B.store.close();
  assert.deepEqual(room().readArtifact(digest, bytes.length), bytes);
});

test('A4 a failed COMMIT leaves nothing a later commit depends on: the next commit takes the same seq, the chain stays contiguous', { skip: SKIP }, (t) => {
  const { create, room } = setup(t, 'a4');
  create().store.close();
  const A = room({ faults: { commit: (k, out) => (out.rec && out.rec.taskId === 'e1' ? 'ioerr_rolled_back' : null) } });
  assert.throws(() => A.propose(assign('e1'), PLAN), (e) => e.code === 'outcome_unknown'); A.store.close();
  const B = room(); assert.equal(B.propose(assign('h1'), PLAN).rec.seq, 2); B.store.close();
  const C = room(); assert.deepEqual(C.records.map((x) => x.seq), [1, 2]); assert.ok(!C.records.some((x) => x.rec.eventId === 'asg-e1-0000'));
});

test('fault table: SIGKILL inside the transaction of every write kind (room+first event, append, STOP, artifact, ACK) -> all or nothing after reopen', { skip: SKIP, timeout: 120000 }, (t) => {
  const bytes = Buffer.from('diff --git a/a.txt b/a.txt\n'); const digest = D.S.sha256(bytes);
  const kinds = {
    room: { prep: () => {}, act: `r.propose(${JSON.stringify(roomEv('ft'))},{principal:'owner',role:'owner'})`, hook: "x.type==='room.created'", check: (s, id) => assert.deepEqual(s.roomIds(), [], `room: ${id}`) },
    append: { prep: (r) => r.propose(roomEv('ft'), OWNER), act: `r.propose(${JSON.stringify(assign('k1'))},{principal:'plan',role:'planner'})`, hook: "x.taskId==='k1'", check: (s, id) => assert.equal(s.room(id).state.head.seq, 1) },
    stop: { prep: (r) => r.propose(roomEv('ft'), OWNER), act: `r.propose(${JSON.stringify(STOP())},{principal:'owner',role:'owner'})`, hook: "x.type==='room.stopped'", check: (s, id) => assert.equal(s.room(id).state.stopped, false) },
    artifact: { prep: (r) => r.propose(roomEv('ft'), OWNER), act: `r.putArtifact(${JSON.stringify(digest)},Buffer.from(${JSON.stringify(bytes.toString('base64'))},'base64'))`, hook: "x.type==='artifact'", check: (s, id) => assert.throws(() => s.room(id).readArtifact(digest), (e) => e.code === 'artifact_missing') },
    ack: { prep: (r) => r.propose(roomEv('ft'), OWNER), act: "r.ack('rev',1,'room-ft-000001')", hook: "x.type==='ack'", check: (s, id) => assert.equal(s.room(id).cursor('rev'), 0) },
  };
  for (const [name, k] of Object.entries(kinds)) {
    const { dir, roomId, open } = setup(t, 'ft');
    const s0 = open(); k.prep(s0.room(roomId)); s0.close();
    const c = child(dir, `const st=mk({hooks:{in_tx:(x)=>{if(${k.hook})process.kill(process.pid,'SIGKILL');}}});const r=st.room(${JSON.stringify(roomId)});${k.act};`);
    assert.equal(c.signal, 'SIGKILL', `${name}: ${c.stderr}`);
    assert.equal(raw(dir, (d) => Object.values(d.prepare('PRAGMA integrity_check').get())[0]), 'ok', name);
    const s = open(); k.check(s, roomId); s.close();
    // and the same write then commits exactly once
    const s2 = open(); const r = s2.room(roomId);
    if (name === 'room') r.propose(roomEv('ft'), OWNER); else if (name === 'append') r.propose(assign('k1'), PLAN); else if (name === 'stop') r.propose(STOP(), OWNER); else if (name === 'artifact') r.putArtifact(digest, bytes); else r.ack('rev', 1, 'room-ft-000001');
    s2.close();
  }
});
