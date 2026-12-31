'use strict';
// WR0 W01/W14 legacy control: with OPENDUET_WORKROOM unset the server is the legacy server. This file needs no WR0
// module, so it runs unchanged on the exact base (b340a77) and on the candidate and must be green on both.
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { boot, makeRepo } = require('../testlib/e2e');

test('W01 legacy control: workroom unset -> no route, no state/routes key, no file; legacy chat/task/STOP/idempotency unchanged', { timeout: 90000 }, async () => {
  const s = await boot();
  for (const [m, p] of [['GET', '/api/workroom/rooms'], ['GET', '/api/workroom/rooms/wr-00000000000000000000/stream'], ['POST', '/api/workroom/rooms']]) {
    const r = await s.req(m, p, m === 'POST' ? {} : undefined); const u = await s.req(m, '/api/no-such-route', m === 'POST' ? {} : undefined);
    assert.equal(r.status, u.status, `${m} ${p} answers exactly like an unknown route`); assert.deepEqual(r.json, u.json);
  }
  const routes = (await s.req('GET', '/api/routes')).json; assert.deepEqual(Object.keys(routes).sort(), ['exempt', 'writes']);
  assert.ok(!routes.writes.some((w) => w.includes('workroom')));
  const st = await s.state(); assert.equal(st.workroom, undefined);
  assert.equal((await s.req('POST', '/api/chat', { text: 'x' }, { 'idempotency-key': null })).status, 400, 'writes still require Idempotency-Key');
  await s.repo({ cwd: makeRepo(), name: 'legacy' });
  assert.ok((await s.say('?xin chào')).status < 300);
  assert.equal((await s.req('POST', '/api/stop_all', {})).status, 200);
  assert.equal((await s.req('POST', '/api/resume_all', {})).status, 200);
  assert.ok(!fs.existsSync(path.join(s.dir, 'data', 'workroom')), 'no workroom file when disabled');
  assert.equal((await s.req('GET', '/api/workroom/rooms', undefined, { authorization: `Workroom wrt_wr-00000000000000000000_${'0'.repeat(64)}`, cookie: null })).status, 401, 'a workroom token is not a session');
});
