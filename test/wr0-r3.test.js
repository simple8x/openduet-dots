'use strict';
// WR0-R3 findings as adapter-neutral regression (R6 SQLite adapter):
//  F1 one coherent read snapshot: a commit racing a reader never produces a false corrupt; true damage still fails closed
//  F2 ACK advances only the contiguous processed prefix
//  EIO / uncertain COMMIT -> UNKNOWN latched (fail closed), reconciled from the durable DB, nothing published
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../testlib/wr0-db');
const { SKIP, PLAN, assign, setup, raw, child } = D;

test('R3-F1 deterministic barrier: a commit attempted inside a reader\'s snapshot is busy (not corrupt) and the reader stays consistent; true damage still fails closed', { skip: SKIP, timeout: 60000 }, (t) => {
  const { dir, create, open, roomId } = setup(t, 'r3f1');
  const w = create(); w.propose(assign('a'), PLAN); w.store.close();
  // R6.1: the only writer is the owner; any other connection is a test probe that tries to COMMIT inside the snapshot.
  let inner = null;
  const reader = open({ hooks: { in_read: () => { if (inner === null) inner = D.probeWrite(dir); } } }).room(roomId);
  assert.equal(reader.state.head.seq, 2);
  assert.equal(inner, 'store_busy', 'a racing commit could not complete inside the read snapshot');
  assert.equal(reader.latched, null);
  assert.equal(D.probeWrite(dir), 'committed', 'the same probe commits after the snapshot');
  assert.equal(reader.propose(assign('x1'), PLAN).status, 'committed');
  reader.refresh(); assert.equal(reader.state.head.seq, 3);
  reader.store.close();
  raw(dir, (d) => d.prepare('DELETE FROM events WHERE room = ? AND seq = 2').run(roomId));
  assert.throws(() => open().room(roomId), (e) => e.code === 'corrupt');
});

test('R3-F1 (R6.1 one owner) commits interleaved with independent read-only views are seen in order, never as a gap; no second writer exists', { skip: SKIP }, (t) => {
  const { dir, create, open, roomId } = setup(t, 'r3f1b');
  const a = create(); const v = D.view(dir, roomId); t.after(() => v.close());
  assert.throws(() => open(), (e) => e.code === 'store_owned', 'a second instance in this process is refused');
  const c = child(dir, 'try{mk();console.log("opened")}catch(e){console.log(e.code)}'); assert.equal(c.stdout.trim(), 'store_owned', 'and in another process');
  for (let i = 0; i < 20; i++) { a.propose(assign(`i${i}`), PLAN); if (i % 3 === 0) v.refresh(); }
  v.refresh();
  assert.equal(a.state.head.seq, 21); assert.equal(v.state.head.seq, 21); assert.equal(a.state.head.hash, v.state.head.hash);
});

test('R3-EIO: COMMIT IOERR -> outcome UNKNOWN, latched, no ACK/reaction/publication; the durable DB decides on reopen; healthy commits continue', { skip: SKIP }, (t) => {
  const { create, room } = setup(t, 'r3eio');
  create().store.close();
  for (const [mode, tag] of [['ioerr_rolled_back', 'rb'], ['ioerr_after_commit', 'ac']]) {
    const r = room({ faults: { commit: (k, out) => (out.rec && out.rec.taskId === `e${tag}` ? mode : null) } });
    assert.throws(() => r.propose(assign(`e${tag}`), PLAN), (e) => e.code === 'outcome_unknown');
    assert.throws(() => r.ack('wri', 1, 'room-r3eio-000001'), (e) => e.code === 'outcome_unknown');
    r.store.close();
    const re = room();
    const has = re.records.some((x) => x.rec.eventId === `asg-e${tag}-0000`);
    assert.equal(has, mode === 'ioerr_after_commit', `${mode}: the durable DB is authoritative`);
    assert.equal(re.pendingOutbox().length, 0);
    assert.ok(re.propose(assign(`h${tag}`), PLAN).status === 'committed');
    re.store.close();
  }
});

test('R3-EIO: process death inside the transaction -> rolled back; death after the durable commit -> replayed once', { skip: SKIP }, (t) => {
  const { dir, roomId, create, room } = setup(t, 'r3kill');
  create().store.close();
  const k = child(dir, `const st=mk({hooks:{in_tx:(r)=>{if(r.taskId==='c1')process.kill(process.pid,'SIGKILL');}}});st.room(${JSON.stringify(roomId)}).propose(${JSON.stringify(assign('c1'))},{principal:'plan',role:'planner'});`);
  assert.equal(k.signal, 'SIGKILL');
  const r = room(); assert.equal(r.state.head.seq, 1); r.store.close();
  const k2 = child(dir, `const st=mk({hooks:{after_commit:(r)=>{if(r.taskId==='d1')process.kill(process.pid,'SIGKILL');}}});st.room(${JSON.stringify(roomId)}).propose(${JSON.stringify(assign('d1'))},{principal:'plan',role:'planner'});`);
  assert.equal(k2.signal, 'SIGKILL');
  const r2 = room(); assert.equal(r2.record(2).rec.eventId, 'asg-d1-0000'); assert.equal(r2.propose(assign('d1'), PLAN).status, 'duplicate');
});

test('R3-F2 ACK advances only the contiguous processed prefix: ACK 3 while 2 pending, later 2, duplicate/stale lower, mismatch, failed COMMIT', { skip: SKIP }, (t) => {
  const { dir, create, roomId, room } = setup(t, 'r3f2');
  const r = create(); for (const x of ['a', 'b', 'c']) r.propose(assign(x), PLAN);
  const ev = (s) => r.record(s).rec.eventId;
  assert.equal(r.cursor('wri'), 0);
  assert.equal(r.ack('wri', 1, ev(1)).status, 'advanced');
  const a3 = r.ack('wri', 3, ev(3)); assert.equal(a3.status, 'recorded'); assert.equal(a3.seq, 1);
  const v = D.view(dir, roomId); assert.equal(v.cursor('wri'), 1, 'a reconnecting consumer resumes after 1 and so receives 2'); v.close();
  const a2 = r.ack('wri', 2, ev(2)); assert.equal(a2.status, 'advanced'); assert.equal(a2.seq, 3);
  assert.equal(r.ack('wri', 2, ev(2)).status, 'same'); assert.equal(r.ack('wri', 1, ev(1)).status, 'same');
  assert.throws(() => r.ack('wri', 2, ev(3)), (e) => e.code === 'ack_mismatch');
  r.store.close();
  const f = room({ faults: { commit: (k) => (k === 'ack' ? 'ioerr_rolled_back' : null) } });
  assert.throws(() => f.ack('rev', 1, ev(1)), (e) => e.code === 'outcome_unknown');
  assert.throws(() => f.ack('rev', 1, ev(1)), (e) => e.code === 'outcome_unknown', 'a duplicate ACK on the latched store is not a success');
  f.store.close();
  assert.equal(room().cursor('rev'), 0, 'a failed ACK COMMIT never counts');
});
