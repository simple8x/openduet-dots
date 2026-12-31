'use strict';
// WR0-R6 over the ACTUAL server: storage runtime gate recorded from the same loaded connection; concurrent HTTP
// producers + SSE readers + ACKers (one store owner); agent projection rebuilt from the committed log after its local
// state is lost (no lost task, no second model step); an op started but never computed stays UNKNOWN (HOLD, no auto
// retry). No model/provider/network.
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const W = require('../testlib/workroom');
const { OPT } = require('../testlib/e2e');
const LOPT = { ...OPT, skip: OPT.skip || W.LAB_SKIP, timeout: 120000 };
const ev = (s, room, token, body) => W.api(s, token, 'POST', `/api/workroom/rooms/${room}/events`, body);

test('R6 runtime gate: node:sqlite version + source id from the loaded connection, required PRAGMAs observed, local filesystem recorded', LOPT, async (t) => {
  const s = await W.labServer();
  const info = (await s.state()).workroom;
  t.diagnostic(`R6 storage runtime: ${JSON.stringify(info.storage)}`);
  assert.equal(info.production, 'HOLD');
  assert.match(info.storage.sqlite, /^3\.\d+\.\d+$/); assert.match(info.storage.sourceId, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [0-9a-f]{40,}/);
  assert.deepEqual({ j: info.storage.pragmas.journal_mode, s: info.storage.pragmas.synchronous, f: info.storage.pragmas.foreign_keys, b: info.storage.pragmas.busy_timeout }, { j: 'delete', s: 3, f: 1, b: 1000 });
  assert.ok(!/^(nfs|cifs|smb)/.test(info.storage.fs.type));
});

test('R6 HTTP stress: 2 concurrent producers + 2 SSE readers from 0 + an ACKer, 3 rounds: contiguous, every event once, ACK prefix complete', LOPT, async (t) => {
  const s = await W.labServer(); const raw = [];
  for (let round = 0; round < 3; round++) {
    const { room, tokens, pin } = await W.setupRoom(s, { title: `stress ${round}` });
    const readers = [W.collect(s, room, { token: tokens.rev, lastEventId: 0 }), W.collect(s, room, { token: tokens.wri, lastEventId: 0 })];
    const N = 25;
    const prod = (pfx) => (async () => { for (let i = 0; i < N; i++) { const r = await ev(s, room, tokens.plan, W.assignProposal(pin, `${pfx}${i}`)); assert.equal(r.status, 201); } })();
    let acked = 0; let stop = false;
    const acker = (async () => { while (!stop || acked < 1 + 2 * N) { const recs = readers[0].records; while (acked < recs.length) { const r = recs[acked]; const a = await W.api(s, tokens.rev, 'POST', `/api/workroom/rooms/${room}/ack`, { seq: r.seq, eventId: r.eventId }); assert.ok(a.status === 200, JSON.stringify(a.json)); acked++; } await W.sleep(2); } })();
    await Promise.all([prod('pa'), prod('pb')]); stop = true;
    for (const r of readers) { await W.until(() => r.records.length === 1 + 2 * N, 'reader complete'); assert.deepEqual(r.records.map((x) => x.seq), Array.from({ length: 1 + 2 * N }, (_, i) => i + 1)); assert.equal(new Set(r.records.map((x) => x.eventId)).size, 1 + 2 * N); r.client.close(); }
    await acker;
    const you = (await W.api(s, tokens.rev, 'GET', `/api/workroom/rooms/${room}`)).json.you;
    assert.equal(you.cursor, 1 + 2 * N);
    raw.push({ round, events: 1 + 2 * N, acked, cursor: you.cursor });
  }
  t.diagnostic(`R6 stress raw: ${JSON.stringify(raw)}`);
});

test('R6 agent: local state lost after the effect -> projection rebuilt from the committed log, no second model step, no lost task, review dispatched once', LOPT, async () => {
  const s = await W.labServer();
  const { repo, room, tokens, pin } = await W.setupRoom(s);
  const writer = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none' });
  const reviewer = W.agent(s, { room, role: 'reviewer', token: tokens.rev, repoCwd: repo.cwd });
  assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, 'r1'))).status, 201);
  await W.until(async () => (await W.roomState(s, room)).tasks[0]?.outcome?.outcome, 'outcome', 60000);
  writer.proc.kill('SIGKILL'); await writer.done;
  fs.writeFileSync(writer.stateFile, JSON.stringify({ session: 'lost', ops: {} })); // the local state never reached the disk
  writer.restart();
  await W.until(() => writer.log().filter((l) => l.kind === 'skip_done').length >= 1, 'writer rebuilt and skipped its committed effect', 30000);
  writer.proc.kill('SIGKILL'); await writer.done;
  const st = await W.roomState(s, room);
  assert.equal(st.counts['artifact.ready'], 1); assert.equal(st.counts['review.dispatched'], 1); assert.equal(st.counts['task.outcome'], 1);
  assert.equal(writer.log().filter((l) => l.kind === 'effect_start').length, 1, 'model step ran once across the restart');
  const hellos = writer.log().filter((l) => l.kind === 'hello'); const snaps = writer.log().filter((l) => l.kind === 'snapshot');
  assert.ok(hellos.length >= 2 && snaps.length === hellos.length && hellos.every((h, i) => h.from === snaps[i].head), 'every connect verifies and replays the committed snapshot from seq 1, then streams after its head (never resumes past lost local state)');
});

test('R6 agent: op started but never computed (crash in the model step) -> UNKNOWN, HOLD, never re-invoked automatically', LOPT, async () => {
  const s = await W.labServer();
  const { repo, room, tokens, pin } = await W.setupRoom(s);
  const writer = W.agent(s, { room, role: 'writer', token: tokens.wri, repoCwd: repo.cwd, exitOn: 'none', env: { WR_AGENT_CRASH: 'after_started:task.assigned' } });
  assert.equal((await ev(s, room, tokens.plan, W.assignProposal(pin, 'u1'))).status, 201);
  const d = await writer.done; assert.equal(d.sig, 'SIGKILL');
  writer.restart({ WR_AGENT_CRASH: '' });
  await W.until(() => writer.log().some((l) => l.kind === 'effect_unknown'), 'UNKNOWN recorded', 30000);
  await W.sleep(300);
  writer.proc.kill('SIGKILL'); await writer.done;
  assert.equal(writer.log().filter((l) => l.kind === 'effect_start').length, 1, 'never re-invoked');
  assert.equal(writer.log().filter((l) => l.kind === 'publish').length, 0);
  assert.equal((await W.roomState(s, room)).counts['artifact.ready'] || 0, 0, 'no artifact: the task waits (HOLD) for an owner decision');
});
