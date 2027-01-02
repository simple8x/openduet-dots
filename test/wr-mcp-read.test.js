'use strict';
// WR-MCP-READ acceptance: stdio MCP discovery/call against the native REST status route on a disposable lab server.
// Test tokens only (minted in the lab), FIXTURE limits; no real grant, no port beyond 127.0.0.1, no model, no cost.
process.env.OPENDUET_SANDBOX = 'off';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const W = require('../testlib/workroom');
const D = require('../testlib/wr0-db');
const SCRIPT = path.join(__dirname, '..', 'scripts', 'workroom-mcp-read.js');
const exists = fs.existsSync(SCRIPT);
const M = exists ? require(SCRIPT) : null;
let RG = null; try { RG = require('../core/workroom-read-grants'); } catch { /* */ }
const FIX = { OPENDUET_WORKROOM_READ_GRANT_MAX_TTL_S: '60', OPENDUET_WORKROOM_READ_RATE_PER_MIN: '20', OPENDUET_BUILD_COMMIT: '021071a0e0fb3ea3702a2b1a08994d61f15a1336' }; // FIXTURE values
const TIMEOUT = '3000'; // FIXTURE MCP request timeout
const L = { skip: !exists || !RG || W.LAB_SKIP, timeout: 120000 };
const ROOM = 'wr-0123456789abcdef0123';

function grantFile(token, mode = 0o600) { const d = W.tmp('wrmcp-g-'); const f = path.join(d, 'grant'); fs.writeFileSync(f, token, { mode }); fs.chmodSync(f, mode); return f; }
function mcp(env) {
  const p = spawn(process.execPath, [SCRIPT], { env: { PATH: '/usr/bin:/bin', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = ''; let err = ''; const waiters = []; const lines = [];
  p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
  p.stdout.on('data', (d) => { out += d; let i; while ((i = out.indexOf('\n')) >= 0) { const l = out.slice(0, i); out = out.slice(i + 1); lines.push(l); const m = JSON.parse(l); const w = waiters.find((x) => x.id === m.id); if (w) { waiters.splice(waiters.indexOf(w), 1); w.r(m); } } });
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((r) => p.on('close', (code) => r(code)));
  let n = 0;
  const call = (method, params) => new Promise((r) => { const id = ++n; waiters.push({ id, r }); p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })}\n`); });
  const raw = (line, id) => new Promise((r) => { waiters.push({ id, r }); p.stdin.write(`${line}\n`); });
  const close = async () => { p.stdin.end(); return done; };
  return { call, raw, close, done, all: () => lines.join('\n'), err: () => err, proc: p };
}
async function init(c) {
  const r = await c.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  c.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  return r;
}
const provisionBoth = (dir) => { W.provisionData(dir); RG.provision(path.join(dir, 'data')); };
const mint = (s, room, grantId, expiresInSec = 60) => s.req('POST', `/api/workroom/rooms/${room}/read-grants`, { grantId, expiresInSec });
const rest = (s, room, tok) => W.api(s, null, 'GET', `/api/workroom/rooms/${room}/public-document/status`, undefined, { authorization: `Workroom ${tok}` });

test('mcp server script exists', () => assert.ok(exists, 'scripts/workroom-mcp-read.js missing'));

test('config fails closed: port, room, timeout, grant file mode, owner/member token, other room', { skip: !exists }, () => {
  const good = `wrr_${ROOM}_${'a'.repeat(64)}`;
  const env = (o = {}) => ({ WORKROOM_MCP_PORT: '4321', WORKROOM_MCP_ROOM: ROOM, WORKROOM_MCP_TIMEOUT_MS: TIMEOUT, WORKROOM_MCP_GRANT_FILE: grantFile(good), ...o });
  assert.equal(M.loadConfig(env()).room, ROOM);
  for (const [o, re] of [[{ WORKROOM_MCP_PORT: 'x' }, /PORT/], [{ WORKROOM_MCP_ROOM: 'room' }, /ROOM/], [{ WORKROOM_MCP_TIMEOUT_MS: undefined }, /TIMEOUT/], [{ WORKROOM_MCP_TIMEOUT_MS: '30001' }, /TIMEOUT/],
    [{ WORKROOM_MCP_GRANT_FILE: 'grant' }, /absolute/], [{ WORKROOM_MCP_GRANT_FILE: grantFile(good, 0o644) }, /0600/],
    [{ WORKROOM_MCP_GRANT_FILE: grantFile(`wrt_${ROOM}_${'a'.repeat(64)}`) }, /read grant/], [{ WORKROOM_MCP_GRANT_FILE: grantFile(`wrr_wr-ffffffffffffffffffff_${'a'.repeat(64)}`) }, /another room/]]) {
    assert.throws(() => M.loadConfig(env(o)), re);
  }
});

test('validate: exact key set, types, room and schema ids; UNKNOWN shape; anything else refused', { skip: !exists }, () => {
  const ok = { authority: 'NONE', scope: 'public-document-status', room: ROOM, version: { store: 'openduet.workroom.sqlite.v4', event: 'openduet.workroom.event.v1', readGrants: 'openduet.workroom.read-grants.v1', build: { declaredCommit: null, attested: false } }, grantExpiresAt: '2027-01-02T04:20:00.000Z', state: 'OK', revision: 3, stopped: false, paused: false, roles: ['planner', 'reviewer', 'writer'], rolesDistinct: true, publicDocument: { status: 'DRAFTED' } };
  assert.deepEqual(M.validate(ok, ROOM), ok);
  const { revision, stopped, paused, roles, rolesDistinct, publicDocument, ...unk } = ok;
  assert.deepEqual(M.validate({ ...unk, state: 'UNKNOWN' }, ROOM), { ...unk, state: 'UNKNOWN' });
  for (const bad of [{ ...ok, draft: 'x' }, { ...ok, room: 'wr-ffffffffffffffffffff' }, { ...ok, authority: 'OWNER' }, { ...ok, version: { ...ok.version, store: 'openduet.workroom.sqlite.v5' } },
    { ...ok, version: { ...ok.version, build: { declaredCommit: null, attested: true } } }, { ...ok, roles: ['planner', 'writer'] }, { ...ok, publicDocument: { status: 'SHIPPED' } },
    { ...ok, publicDocument: { status: 'DRAFTED', text: 'x' } }, { ...ok, revision: '3' }, { ...unk, state: 'OK' }, { ...ok, state: 'UNKNOWN' }, [], null]) assert.equal(M.validate(bad, ROOM), null, JSON.stringify(bad));
});

test('MCP over native REST: discovery, one no-argument read-only tool, exact status, no grant leak, no writes, STOP, revoke', L, async () => {
  const s = await W.labServer({ beforeSpawn: provisionBoth, env: FIX });
  let c;
  try {
    const r = await W.setupRoom(s, { title: 'mcp room' }); const url = `/api/workroom/rooms/${r.room}`;
    const tok = (await mint(s, r.room, 'grant-mcp')).json.token;
    const env = { WORKROOM_MCP_PORT: String(s.port), WORKROOM_MCP_ROOM: r.room, WORKROOM_MCP_TIMEOUT_MS: TIMEOUT, WORKROOM_MCP_GRANT_FILE: grantFile(tok) };
    // before initialize: refused
    const pre = mcp(env); assert.equal((await pre.call('tools/list')).error.code, -32002); await pre.close();
    c = mcp(env);
    const i = await init(c); assert.equal(i.result.protocolVersion, '2025-06-18'); assert.deepEqual(i.result.capabilities, { tools: { listChanged: false } });
    const list = (await c.call('tools/list')).result.tools;
    assert.equal(list.length, 1); assert.equal(list[0].name, M.TOOL);
    assert.deepEqual(list[0].inputSchema, { type: 'object', properties: {}, additionalProperties: false });
    assert.equal(list[0].annotations.readOnlyHint, true); assert.equal(list[0].annotations.openWorldHint, false);
    assert.equal((await c.call('tools/call', { name: M.TOOL, arguments: { url: 'http://127.0.0.1/api/workroom/rooms' } })).error.code, -32602);
    assert.equal((await c.call('tools/call', { name: M.TOOL, arguments: { room: r.room } })).error.code, -32602);
    assert.equal((await c.call('tools/call', { name: 'shell', arguments: {} })).error.code, -32602);
    assert.equal((await c.call('resources/read', { uri: 'file:///etc/passwd' })).error.code, -32601);
    assert.equal((await c.raw('[{"jsonrpc":"2.0","id":99,"method":"tools/list"}]', null)).error.code, -32600);

    const evBefore = JSON.stringify(await W.roomEvents(s, r.room));
    const got = (await c.call('tools/call', { name: M.TOOL, arguments: {} })).result;
    assert.equal(got.isError, false);
    assert.deepEqual(got.structuredContent, (await rest(s, r.room, tok)).json);
    assert.deepEqual(JSON.parse(got.content[0].text), got.structuredContent);
    assert.equal(got.structuredContent.publicDocument.status, 'NONE'); assert.equal(got.structuredContent.version.build.attested, false);
    assert.equal(JSON.stringify(await W.roomEvents(s, r.room)), evBefore);

    // a public document in progress is reported by status only
    const facts = { jobsPassed: 5, jobsTotal: 5, testPassed: 628, testSkipped: 19, testFailed: 0 };
    assert.equal((await s.req('POST', `${url}/public-plan`, { eventId: 'mcp-request-001', facts })).status, 201);
    const g2 = (await c.call('tools/call', { name: M.TOOL })).result; assert.equal(g2.structuredContent.publicDocument.status, 'REQUESTED');
    // STOP is reported, the STOP mechanism itself is untouched
    assert.equal((await s.req('POST', `${url}/stop`, { eventId: 'mcp-stop-00001', reason: 'owner STOP' })).status, 201);
    assert.equal((await c.call('tools/call', { name: M.TOOL, arguments: {} })).result.structuredContent.stopped, true);
    // revoked grant: isError, no body echoed
    assert.equal((await s.req('POST', `${url}/read-grants/grant-mcp/revoke`, {})).json.status, 'revoked');
    const rv = (await c.call('tools/call', { name: M.TOOL, arguments: {} })).result;
    assert.equal(rv.isError, true); assert.deepEqual(JSON.parse(rv.content[0].text), { error: 'grant_rejected', authority: 'NONE' }); assert.equal(rv.structuredContent, undefined);
    await c.close();
    for (const text of [c.all(), c.err(), pre.all(), pre.err()]) { assert.ok(!text.includes(tok), 'grant leaked'); assert.ok(!text.includes(tok.slice(-64)), 'grant secret leaked'); }
    assert.ok(!c.all().includes('testPassed'), 'facts leaked');
  } finally { if (c) c.proc.kill('SIGKILL'); await s.kill(); }
});

test('MCP: corrupt room reads as UNKNOWN; grant for another room refused at startup', L, async () => {
  let s = await W.labServer({ beforeSpawn: provisionBoth, env: FIX });
  try {
    const r = await W.setupRoom(s, { title: 'latch' }); const tok = (await mint(s, r.room, 'grant-latch')).json.token;
    const r2 = await W.setupRoom(s, { title: 'other' });
    const wrong = mcp({ WORKROOM_MCP_PORT: String(s.port), WORKROOM_MCP_ROOM: r2.room, WORKROOM_MCP_TIMEOUT_MS: TIMEOUT, WORKROOM_MCP_GRANT_FILE: grantFile(tok) });
    assert.equal(await wrong.done, 2); assert.ok(!wrong.err().includes(tok.slice(-64)));
    await s.kill();
    D.raw(path.join(s.dir, 'data', 'workroom'), (d) => d.prepare('UPDATE events SET bytes = ? WHERE room = ? AND seq = 1').run(Buffer.from('{"corrupt":true}\n'), r.room));
    s = await W.labServer({ dir: s.dir, noProvision: true, env: FIX });
    const c = mcp({ WORKROOM_MCP_PORT: String(s.port), WORKROOM_MCP_ROOM: r.room, WORKROOM_MCP_TIMEOUT_MS: TIMEOUT, WORKROOM_MCP_GRANT_FILE: grantFile(tok) });
    await init(c); const u = (await c.call('tools/call', { name: M.TOOL, arguments: {} })).result;
    assert.equal(u.isError, false); assert.equal(u.structuredContent.state, 'UNKNOWN'); assert.equal(u.structuredContent.publicDocument, undefined);
    await c.close();
  } finally { await s.kill(); }
});

test('MCP: unverifiable server answers fail closed without echoing the body (fake 127.0.0.1 server)', { skip: !exists, timeout: 60000 }, async () => {
  const tok = `wrr_${ROOM}_${'b'.repeat(64)}`;
  const good = { authority: 'NONE', scope: 'public-document-status', room: ROOM, version: { store: 'openduet.workroom.sqlite.v4', event: 'openduet.workroom.event.v1', readGrants: 'openduet.workroom.read-grants.v1', build: { declaredCommit: null, attested: false } }, grantExpiresAt: '2027-01-02T04:20:00.000Z', state: 'OK', revision: 2, stopped: false, paused: false, roles: ['planner', 'reviewer', 'writer'], rolesDistinct: true, publicDocument: { status: 'DRAFTED' } };
  let mode = 'leak'; const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization === `Workroom ${tok}` });
    if (mode === 'hang') return;
    if (mode === 'leak') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ...good, publicDocument: { status: 'DRAFTED', text: 'SECRET DRAFT' } })); }
    if (mode === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(JSON.stringify(good)); }
    if (mode === 'room') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ...good, room: 'wr-ffffffffffffffffffff' })); }
    if (mode === 'ok') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(good)); }
    res.writeHead(500); res.end('boom SECRET');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const c = mcp({ WORKROOM_MCP_PORT: String(srv.address().port), WORKROOM_MCP_ROOM: ROOM, WORKROOM_MCP_TIMEOUT_MS: '1000', WORKROOM_MCP_GRANT_FILE: grantFile(tok) });
  try {
    await init(c);
    const callErr = async () => JSON.parse((await c.call('tools/call', { name: M.TOOL, arguments: {} })).result.content[0].text).error;
    assert.equal(await callErr(), 'unverified_schema');
    mode = 'html'; assert.equal(await callErr(), 'unverified_schema');
    mode = 'room'; assert.equal(await callErr(), 'unverified_schema');
    mode = '500'; assert.equal(await callErr(), 'unexpected_status');
    mode = 'hang'; const t0 = Date.now(); assert.equal(await callErr(), 'transport_unknown'); assert.ok(Date.now() - t0 < 5000);
    mode = 'ok'; assert.deepEqual((await c.call('tools/call', { name: M.TOOL, arguments: {} })).result.structuredContent, good);
    await c.close();
    assert.ok(!c.all().includes('SECRET') && !c.err().includes('SECRET') && !c.err().includes('b'.repeat(64)));
    assert.ok(seen.every((x) => x.method === 'GET' && x.url === `/api/workroom/rooms/${ROOM}/public-document/status` && x.auth), JSON.stringify(seen));
  } finally { c.proc.kill('SIGKILL'); srv.closeAllConnections?.(); srv.close(); }
});
