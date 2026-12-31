'use strict';
// WR0 store acceptance (R6 SQLite adapter, adapter-neutral invariants): W04 durable dedupe, W05 crash inside/after
// the transaction, W06 damaged durable state fails closed, W07/W10 COMMIT failure latches (UNKNOWN), one store owner,
// caps without partial records. Real child processes; no model/network.
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../testlib/wr0-db');
const { SKIP, PLAN, OWNER, assign, setup, raw, child } = D;
const opts = (o = {}) => ({ skip: SKIP, timeout: 60000, ...o });

test('W05 crash inside the transaction leaves nothing (rolled back on next open); crash after COMMIT is durable and replayable', opts(), (t) => {
  const { dir, roomId, create, room } = setup(t, 'w05');
  create().store.close();
  const r1 = child(dir, `const st=mk({hooks:{in_tx:(r)=>{if(r.taskId==='c1')process.kill(process.pid,'SIGKILL');}}});st.room(${JSON.stringify(roomId)}).propose(${JSON.stringify(assign('c1'))},{principal:'plan',role:'planner'});`);
  assert.equal(r1.signal, 'SIGKILL', r1.stderr);
  const a = room(); assert.equal(a.state.head.seq, 1, 'killed inside the transaction: nothing committed');
  assert.equal(raw(dir, (d) => Object.values(d.prepare('PRAGMA integrity_check').get())[0]), 'ok');
  a.store.close();
  const r2 = child(dir, `const st=mk({hooks:{after_commit:(r)=>{if(r.taskId==='c2')process.kill(process.pid,'SIGKILL');}}});st.room(${JSON.stringify(roomId)}).propose(${JSON.stringify(assign('c2'))},{principal:'plan',role:'planner'});`);
  assert.equal(r2.signal, 'SIGKILL');
  const b = room(); assert.equal(b.state.head.seq, 2); assert.equal(b.record(2).rec.eventId, 'asg-c2-0000');
  assert.equal(b.propose(assign('c2'), PLAN).status, 'duplicate', 'identical retry returns the original committed record');
});

test('W06 damaged durable state fails closed: gap, altered bytes, column/record disagreement, forged valid-chain invalid transition, receipt conflict', opts(), (t) => {
  const cases = {
    gap: (d, id) => d.prepare('DELETE FROM events WHERE room = ? AND seq = 2').run(id),
    bytes: (d, id) => d.prepare("UPDATE events SET bytes = CAST(replace(CAST(bytes AS TEXT), '\"t\"', '\"T\"') AS BLOB) WHERE room = ? AND seq = 2").run(id),
    hash: (d, id) => d.prepare("UPDATE events SET hash = ? WHERE room = ? AND seq = 3").run('0'.repeat(64), id),
    columns: (d, id) => d.prepare("UPDATE events SET producer = 'wri' WHERE room = ? AND seq = 2").run(id),
    receipt: (d, id) => d.prepare("INSERT INTO receipts(room, principal, seq, event_id) VALUES (?, 'wri', 2, 'asg-zz-0000')").run(id),
  };
  for (const [name, damage] of Object.entries(cases)) {
    const { dir, roomId, create, room } = setup(t, `w06${name.slice(0, 3)}`);
    const r = create(); r.propose(assign('a'), PLAN); r.propose(assign('b'), PLAN); r.store.close();
    raw(dir, (d) => damage(d, roomId));
    assert.throws(() => { const x = room(); x.cursor('wri'); }, (e) => e.code === 'corrupt', name);
  }
  // A forged record with a valid hash chain that is not a legal transition (a writer "assigning") is refused too.
  const { dir, roomId, create, room } = setup(t, 'w06inv');
  const r = create(); r.propose(assign('a'), PLAN);
  const prev = r.record(2); const rec = { ...prev.rec, seq: 3, prev: prev.hash, eventId: 'forged-assign-0001', producer: 'wri', role: 'planner', taskId: 'z' };
  r.store.close();
  const bytes = Buffer.from(`${D.S.canonical(rec)}\n`);
  raw(dir, (d) => d.prepare('INSERT INTO events(room, seq, event_id, type, prev, hash, producer, proposal_digest, fence, bytes) VALUES (?,?,?,?,?,?,?,?,?,?)').run(roomId, 3, rec.eventId, rec.type, rec.prev, D.S.sha256(bytes), rec.producer, rec.proposalDigest, rec.fence, bytes));
  assert.throws(() => room(), (e) => e.code === 'corrupt');
});

test('W07/W10 COMMIT failure: rolled back -> UNKNOWN, latched, nothing published, never retried; failure after a durable COMMIT -> latched, reopen shows it committed', opts(), (t) => {
  const { create, room } = setup(t, 'w07');
  create().store.close();
  let mode = 'ioerr_rolled_back';
  const r = room({ faults: { commit: (kind) => (kind === 'task.assigned' ? mode : null) } });
  assert.throws(() => r.propose(assign('a'), PLAN), (e) => e.code === 'outcome_unknown');
  assert.equal(r.store.latched, 'unknown');
  assert.throws(() => r.propose(assign('b'), PLAN), (e) => e.code === 'outcome_unknown', 'no retry while latched');
  assert.throws(() => r.ack('wri', 1, 'room-w07-000001'), (e) => e.code === 'outcome_unknown');
  assert.equal(r.state.head.seq, 1, 'nothing applied in memory');
  r.store.close();
  const re = room(); assert.equal(re.state.head.seq, 1, 'authoritative durable state: not committed'); re.store.close();
  mode = 'ioerr_after_commit';
  const r2 = room({ faults: { commit: (kind) => (kind === 'task.assigned' ? mode : null) } });
  assert.throws(() => r2.propose(assign('a'), PLAN), (e) => e.code === 'outcome_unknown');
  assert.equal(r2.state.head.seq, 1, 'not published by the latched store'); r2.store.close();
  const re2 = room(); assert.equal(re2.state.head.seq, 2, 'reopen reconciles from the durable DB: committed');
  const dup = re2.propose(assign('a'), PLAN); assert.equal(dup.status, 'duplicate'); assert.equal(dup.rec.seq, 2);
});

test('W10 one store owner: a second live process cannot open the store; after the owner dies or closes, exactly one new owner', opts(), (t) => {
  const { dir, roomId, create } = setup(t, 'w10');
  const own = create();
  const r = child(dir, `try{mk();process.stdout.write('opened')}catch(e){process.stdout.write(e.code)}`);
  assert.equal(r.stdout, 'store_owned', r.stderr);
  own.store.close();
  const procs = [0, 1, 2].map((i) => child(dir, `const fs=require('fs');let st;for(;;){try{st=mk();break;}catch(e){if(e.code!=='store_owned'&&e.code!=='store_busy')throw e;}}const r=st.room(${JSON.stringify(roomId)});const p=${JSON.stringify(assign('X'))};p.eventId='asg-own'+args[0]+'-0000';p.taskId='own'+args[0];r.propose(p,{principal:'plan',role:'planner'});st.close();`, [String(i)], { async: true }));
  return Promise.all(procs.map((p) => new Promise((res, rej) => { let e = ''; p.stderr.on('data', (d) => { e += d; }); p.on('close', (c) => (c === 0 ? res() : rej(new Error(e)))); }))).then(() => {
    const f = D.setup; void f;
    const st = new D.S.WorkroomStore(dir, { limits: D.LIMITS }); t.after(() => st.close());
    const room = st.room(roomId);
    assert.equal(room.state.head.seq, 4);
    assert.deepEqual(room.records.slice(1).map((x) => x.rec.eventId).sort(), ['asg-own0-0000', 'asg-own1-0000', 'asg-own2-0000']);
  });
});

test('W04 durable dedupe: same id + same bytes is a duplicate across reopen; same id + different bytes or producer is refused', opts(), (t) => {
  const { create, room } = setup(t, 'w04');
  const r = create(); r.propose(assign('a'), PLAN); r.store.close();
  const re = room();
  assert.equal(re.propose(assign('a'), PLAN).status, 'duplicate');
  assert.throws(() => re.propose({ ...assign('a'), sessionId: 'x' }, PLAN), (e) => e.code === 'event_id_conflict');
  assert.throws(() => re.propose(assign('a'), { principal: 'wri', role: 'planner' }), (e) => e.code === 'event_id_conflict');
});

test('caps: DB size cap, event and artifact caps refuse without a partial record (no event, no outbox, no artifact)', opts(), (t) => {
  const { dir, create, room } = setup(t, 'cap');
  create().store.close();
  const counts = () => raw(dir, (d) => ['events', 'outbox', 'artifacts', 'receipts'].map((x) => d.prepare(`SELECT count(*) AS c FROM ${x}`).get().c).join());
  const before = counts();
  const pages = raw(dir, (d) => d.prepare('PRAGMA page_count').get().page_count);
  const r = room({ limits: { ...D.LIMITS, maxDbBytes: 4096 * (pages + 40) } }); // fixture: a tiny DB size cap just above the current size
  let full = null;
  for (let i = 0; i < 400 && !full; i++) { try { r.putArtifact(D.S.sha256(Buffer.alloc(60000, i)), Buffer.alloc(60000, i)); } catch (e) { full = e; } }
  assert.equal(full && full.code, 'store_full', String(full));
  assert.equal(r.store.latched, null, 'a full DB refuses the write; it is not an unknown outcome');
  r.store.close();
  const after = counts();
  const re = room();
  assert.throws(() => re.propose({ ...assign('big'), payload: { assignee: 'wri', contract: { kind: 'fixture-patch', title: 't', file: 'a.txt', find: 'x'.repeat(20000), replace: 'b', expect: 'b' } } }, PLAN), (e) => ['event_too_large', 'schema'].includes(e.code));
  assert.throws(() => re.putArtifact(D.S.sha256(Buffer.alloc(70000)), Buffer.alloc(70000)), (e) => e.code === 'artifact_too_large');
  assert.equal(counts(), after, 'refused writes leave no partial row'); void before;
  // a cap below the current DB size is refused at open (SQLite would silently keep the larger size): fail closed
  re.store.close();
  assert.throws(() => room({ limits: { ...D.LIMITS, maxDbBytes: 4096 } }), (e) => e.code === 'platform_hold');
});
