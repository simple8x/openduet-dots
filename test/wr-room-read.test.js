'use strict';
// WR-ROOM-READ acceptance (lab, disposable stores only, fixture limits; no real credential is issued anywhere).
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const W = require('../testlib/workroom');
const D = require('../testlib/wr0-db');
const S = require('../core/workroom-store');
let RG = null; try { RG = require('../core/workroom-read-grants'); } catch { /* absent on the baseline */ }
const FIX = { OPENDUET_WORKROOM_READ_GRANT_MAX_TTL_S: '60', OPENDUET_WORKROOM_READ_RATE_PER_MIN: '4', OPENDUET_BUILD_COMMIT: 'e00e82c6f2be9456aefc5f379373448b15cb52e7' }; // FIXTURE values, not defaults
const KEYS_OK = ['authority', 'grantExpiresAt', 'paused', 'publicDocument', 'revision', 'roles', 'rolesDistinct', 'room', 'scope', 'state', 'stopped', 'version'];
const KEYS_UNKNOWN = ['authority', 'grantExpiresAt', 'room', 'scope', 'state', 'version'];
const L = { skip: W.LAB_SKIP, timeout: 120000 };
const fileSha = (f) => W.sha256(fs.readFileSync(f));

test('read grants module exists', () => assert.ok(RG, 'core/workroom-read-grants.js missing'));

test('config: disabled unless both owner limits are set; malformed values refuse startup', { skip: !RG }, () => {
  assert.equal(RG.readConfigFromEnv({}).enabled, false);
  assert.throws(() => RG.readConfigFromEnv({ OPENDUET_WORKROOM_READ_GRANT_MAX_TTL_S: '60' }), /both/);
  assert.throws(() => RG.readConfigFromEnv({ ...FIX, OPENDUET_WORKROOM_READ_RATE_PER_MIN: '0' }), /both/);
  assert.throws(() => RG.readConfigFromEnv({ ...FIX, OPENDUET_BUILD_COMMIT: 'main' }), /40-hex/);
  assert.deepEqual(RG.readConfigFromEnv(FIX), { enabled: true, maxTtlSec: 60, ratePerMin: 4, buildCommit: FIX.OPENDUET_BUILD_COMMIT });
});

test('separate grants DB: provisioning never touches workroom.db v4; missing or foreign DB = disabled', { skip: !RG || D.SKIP }, (t) => {
  const data = D.tmpdir(t); S.provision(path.join(data, 'workroom'));
  const before = fileSha(path.join(data, 'workroom', 'workroom.db'));
  const cfg = RG.readConfigFromEnv(FIX);
  assert.equal(new RG.ReadGrants(data, cfg).reason, 'read_grants_unprovisioned');
  RG.provision(data); assert.throws(() => RG.provision(data), (e) => e.code === 'already_provisioned');
  assert.equal(fileSha(path.join(data, 'workroom', 'workroom.db')), before);
  const st = new S.WorkroomStore(path.join(data, 'workroom'), { limits: D.LIMITS }); st.close(); // v4 store still opens unchanged
  const g = new RG.ReadGrants(data, cfg); assert.equal(g.enabled, true); g.close();
  const other = D.tmpdir(t); fs.mkdirSync(path.join(other, RG.DIR)); fs.writeFileSync(path.join(other, RG.DIR, 'grants.db'), '');
  assert.equal(new RG.ReadGrants(other, cfg).reason, 'read_grants_incompatible');
  assert.equal(new RG.ReadGrants(data, RG.readConfigFromEnv({})).reason, 'read_grants_unconfigured');
});

const provisionBoth = (dir) => { W.provisionData(dir); RG.provision(path.join(dir, 'data')); };
const statusOf = (s, room, token, headers = {}) => W.api(s, null, 'GET', `/api/workroom/rooms/${room}/public-document/status`, undefined, token ? { authorization: `Workroom ${token}` } : headers);
const mint = (s, room, grantId, expiresInSec = 60) => s.req('POST', `/api/workroom/rooms/${room}/read-grants`, { grantId, expiresInSec });

test('status route: minimal metadata, every other route refused, reads write nothing, restart, revoke, expiry, STOP', { ...L, skip: !RG || W.LAB_SKIP }, async () => {
  let s = await W.labServer({ beforeSpawn: provisionBoth, env: FIX });
  try {
    const r = await W.setupRoom(s, { title: 'public doc' }); const url = `/api/workroom/rooms/${r.room}`;
    const m1 = await mint(s, r.room, 'grant-one'); assert.equal(m1.status, 201, m1.text); const tok = m1.json.token;
    assert.match(tok, RG.READ_TOKEN);
    const dup = await mint(s, r.room, 'grant-one'); assert.equal(dup.status, 409); assert.ok(!dup.text.includes('wrr_'));
    assert.equal((await mint(s, r.room, 'grant-big', 61)).status, 400); // above the owner max
    assert.equal((await W.api(s, r.tokens.rev, 'POST', `${url}/read-grants`, { grantId: 'grant-x', expiresInSec: 5 })).status, 403);

    const a = await statusOf(s, r.room, tok); assert.equal(a.status, 200, a.buf?.toString());
    assert.deepEqual(Object.keys(a.json).sort(), KEYS_OK);
    assert.deepEqual(a.json.roles, ['planner', 'reviewer', 'writer']); assert.equal(a.json.rolesDistinct, true);
    assert.deepEqual(a.json.publicDocument, { status: 'NONE' }); assert.equal(a.json.authority, 'NONE'); assert.equal(a.json.state, 'OK');
    assert.deepEqual(a.json.version.build, { declaredCommit: FIX.OPENDUET_BUILD_COMMIT, attested: false });
    assert.equal(a.headers['cache-control'], 'no-store');

    // drive the room to DRAFTED with member tokens, then read again: status only, no text/facts/hash/principals
    const facts = { jobsPassed: 5, jobsTotal: 5, testPassed: 622, testSkipped: 19, testFailed: 0 };
    assert.equal((await s.req('POST', `${url}/public-plan`, { eventId: 'rr-request-0001', facts })).status, 201);
    const base = { taskId: null, sessionId: null, fence: 0, pin: r.pin, artifact: null };
    assert.equal((await W.api(s, r.tokens.plan, 'POST', `${url}/events`, { ...base, eventId: 'rr-plan-000001', type: 'public-plan.proposed', causalId: 'rr-request-0001', payload: { kind: 'public-release-summary', sections: ['scope', 'ci-jobs', 'test-counts'], style: 'concise' } })).status, 201);
    const text = 'DRAFT-BODY-MUST-NOT-LEAK 622 pass';
    const dsha = W.sha256(Buffer.from(text, 'utf8'));
    assert.equal((await W.api(s, r.tokens.wri, 'POST', `${url}/events`, { ...base, eventId: 'rr-draft-00001', type: 'public-draft.submitted', causalId: 'rr-plan-000001', payload: { kind: 'public-release-summary', text, sha256: dsha } })).status, 201);
    const b = await statusOf(s, r.room, tok); assert.equal(b.json.publicDocument.status, 'DRAFTED');
    const raw = b.buf.toString('utf8');
    for (const leak of [text, dsha, 'wrt_', 'wrr_', '"plan"', '"wri"', '"rev"', 'jobsPassed', 'sections', 'scope","ci-jobs']) assert.ok(!raw.includes(leak), `leak: ${leak}`);

    // the read grant is refused on every other route (GET and POST)
    const H = { authorization: `Workroom ${tok}` };
    const others = [['GET', url], ['GET', `${url}/events`], ['GET', `${url}/stream`], ['GET', `${url}/artifacts/${'a'.repeat(64)}`], ['GET', '/api/workroom/rooms'], ['GET', '/api/workroom/metrics'], ['GET', '/api/workroom/evidence'],
      ['POST', `${url}/events`, { ...base, eventId: 'rr-x-0000001', type: 'public-draft.held', causalId: 'rr-plan-000001', payload: { kind: 'public-release-summary', reason: 'UNKNOWN' } }], ['POST', `${url}/ack`, { seq: 1, eventId: 'x' }], ['POST', `${url}/notes`, { text: 'x' }],
      ['POST', `${url}/starts`, { cause: 'rr-draft-00001', nonce: 'a'.repeat(32), fence: 0 }], ['POST', `${url}/public-plan`, { eventId: 'rr-request-0002', facts }], ['POST', `${url}/stop`, { eventId: 'rr-stop-000001', reason: 'x' }],
      ['POST', `${url}/read-grants`, { grantId: 'grant-self', expiresInSec: 5 }], ['POST', `${url}/read-grants/grant-one/revoke`, {}], ['POST', '/api/workroom/rooms', {}]];
    for (const [method, p, body] of others) { const x = await W.api(s, null, method, p, body, H); assert.equal(x.status, 403, `${method} ${p} -> ${x.status}`); assert.equal(x.json.code, 'wrong_scope', `${method} ${p}`); }
    // the status route refuses the owner cookie, member tokens and non-GET
    assert.equal((await statusOf(s, r.room, null, { cookie: s.cookie })).json.code, 'wrong_scope');
    assert.equal((await statusOf(s, r.room, r.tokens.rev)).status, 403);
    assert.equal((await W.api(s, null, 'POST', `${url}/public-document/status`, {}, H)).status, 405);

    // wrong room: a grant for room A is refused at room B (fail closed, no existence oracle beyond the token's own room)
    const r2 = await W.setupRoom(s, { title: 'other' });
    assert.equal((await statusOf(s, r2.room, tok)).json.code, 'wrong_room');
    assert.equal((await statusOf(s, r.room, `wrr_${r.room}_${'0'.repeat(64)}`)).status, 401);

    // reads write nothing: head and committed events identical after many reads (fresh grant, within its rate)
    const g2 = (await mint(s, r.room, 'grant-two')).json.token;
    const evBefore = JSON.stringify(await W.roomEvents(s, r.room)); const headBefore = (await W.roomState(s, r.room)).head;
    for (let i = 0; i < 3; i++) assert.equal((await statusOf(s, r.room, g2)).status, 200);
    assert.equal(JSON.stringify(await W.roomEvents(s, r.room)), evBefore); assert.deepEqual((await W.roomState(s, r.room)).head, headBefore);

    // rate limit per grant (fixture 4/min): 7 quick reads cross at most one minute boundary, so at least one 429
    const g3 = (await mint(s, r.room, 'grant-rate')).json.token; const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await statusOf(s, r.room, g3)).status);
    assert.ok(codes.includes(429), codes.join()); assert.ok(codes.every((c) => c === 200 || c === 429));

    // expiry
    const g4 = (await mint(s, r.room, 'grant-short', 1)).json.token;
    assert.equal((await statusOf(s, r.room, g4)).status, 200);
    await W.sleep(1200); assert.equal((await statusOf(s, r.room, g4)).status, 401);

    // restart: grant survives, same answer
    const g5 = (await mint(s, r.room, 'grant-restart')).json.token; const pre = (await statusOf(s, r.room, g5)).json;
    await s.kill(); s = await W.labServer({ dir: s.dir, noProvision: true, env: FIX });
    assert.deepEqual((await statusOf(s, r.room, g5)).json, pre);

    // STOP: still readable as stopped; no new grant after STOP; revoke still allowed
    assert.equal((await s.req('POST', `${url}/stop`, { eventId: 'rr-stop-000001', reason: 'owner STOP' })).status, 201);
    const st = await statusOf(s, r.room, g5); assert.equal(st.json.stopped, true); assert.equal(st.json.publicDocument.status, 'DRAFTED');
    assert.equal((await mint(s, r.room, 'grant-after')).json.code, 'room_stopped');
    assert.equal((await s.req('POST', `${url}/read-grants/grant-restart/revoke`, {})).json.status, 'revoked');
    assert.equal((await s.req('POST', `${url}/read-grants/grant-restart/revoke`, {})).json.status, 'already_revoked');
    assert.equal((await statusOf(s, r.room, g5)).status, 401);
    assert.equal((await s.req('POST', `${url}/read-grants/grant-none/revoke`, {})).status, 404);
  } finally { await s.kill(); }
});

test('UNKNOWN: a latched (corrupt) room returns only identity/version, never stale status', { ...L, skip: !RG || W.LAB_SKIP }, async () => {
  let s = await W.labServer({ beforeSpawn: provisionBoth, env: FIX });
  try {
    const r = await W.setupRoom(s, { title: 'latch' });
    const tok = (await mint(s, r.room, 'grant-latch')).json.token;
    assert.equal((await statusOf(s, r.room, tok)).json.state, 'OK');
    await s.kill();
    D.raw(path.join(s.dir, 'data', 'workroom'), (d) => d.prepare('UPDATE events SET bytes = ? WHERE room = ? AND seq = 1').run(Buffer.from('{"corrupt":true}\n'), r.room));
    s = await W.labServer({ dir: s.dir, noProvision: true, env: FIX });
    const u = await statusOf(s, r.room, tok); assert.equal(u.status, 200, u.buf?.toString());
    assert.equal(u.json.state, 'UNKNOWN'); assert.deepEqual(Object.keys(u.json).sort(), KEYS_UNKNOWN);
  } finally { await s.kill(); }
});

test('disabled paths fail closed: unconfigured and unprovisioned servers issue nothing and read nothing', { ...L, skip: !RG || W.LAB_SKIP }, async () => {
  for (const [env, prov, code] of [[{}, provisionBoth, 'read_grants_unconfigured'], [FIX, null, 'read_grants_unprovisioned']]) {
    const s = await W.labServer(prov ? { beforeSpawn: prov, env } : { env });
    try {
      const r = await W.setupRoom(s, { title: 'off' });
      const m = await mint(s, r.room, 'grant-off'); assert.equal(m.status, 503); assert.equal(m.json.code, code);
      const x = await statusOf(s, r.room, `wrr_${r.room}_${'1'.repeat(64)}`); assert.equal(x.status, 503); assert.equal(x.json.code, code);
    } finally { await s.kill(); }
  }
});
