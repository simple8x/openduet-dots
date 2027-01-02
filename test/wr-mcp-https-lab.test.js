'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { createLab } = require('../scripts/workroom-mcp-https-lab');
const { TOOL } = require('../scripts/workroom-mcp-read');

const listen = s => new Promise((resolve, reject) => {
  s.once('error', reject); s.listen(0, '127.0.0.1', () => resolve(s.address().port));
});
const close = s => new Promise(resolve => { s.closeAllConnections?.(); s.close(resolve); });

test('HTTPS local transport: verified TLS, independent credential, session, one status-only tool, and refusal', { timeout: 30000 }, async () => {
  try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { return assert.fail('openssl required for TLS lab'); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wr-mcp-https-'));
  const room = 'wr-0123456789abcdef0123';
  const grant = 'wrr_' + room + '_' + crypto.randomBytes(32).toString('hex');
  const bearer = crypto.randomBytes(32).toString('hex');
  let requests = 0, revoked = false, lab, upstream;
  const status = { authority: 'NONE', scope: 'public-document-status', room, state: 'OK',
    grantExpiresAt: new Date(Date.now() + 60000).toISOString(), revision: 1, stopped: true,
    paused: false, roles: ['planner','reviewer','writer'], rolesDistinct: true, publicDocument: { status: 'NONE' },
    version: { store: 'openduet.workroom.sqlite.v4', event: 'openduet.workroom.event.v1',
      readGrants: 'openduet.workroom.read-grants.v1', build: { declaredCommit: null, attested: false } } };
  try {
    const keyPath = path.join(dir, 'key.pem'), certPath = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
    const key = fs.readFileSync(keyPath), cert = fs.readFileSync(certPath);
    upstream = http.createServer((req,res) => {
      requests++;
      assert.equal(req.method, 'GET');
      assert.equal(req.url, '/api/workroom/rooms/' + room + '/public-document/status');
      assert.equal(req.headers.authorization, 'Workroom ' + grant);
      res.writeHead(revoked ? 401 : 200, {'content-type':'application/json'});
      res.end(JSON.stringify(revoked ? { error: 'revoked' } : status));
    });
    const wrPort = await listen(upstream);
    const wr = { port: wrPort, room, grant, timeoutMs: 1000 };
    lab = createLab({ wr, bearer, key, cert });
    const port = await listen(lab);
    let sid, version, id = 0;
    const call = (method, params, opts = {}) => new Promise((resolve, reject) => {
      const message = opts.notification ? { jsonrpc:'2.0', method, params } : { jsonrpc:'2.0', id: ++id, method, params };
      const data = JSON.stringify(message);
      const hdr = { authorization:'Bearer ' + bearer, accept:'application/json, text/event-stream',
        'content-type':'application/json','content-length':Buffer.byteLength(data),
        ...(sid ? {'mcp-session-id':sid,'mcp-protocol-version':version} : {}), ...opts.headers };
      const req = https.request({ host:'127.0.0.1', port, path:opts.path || '/mcp', method:'POST', ca:cert, headers:hdr }, res => {
        let text = ''; res.setEncoding('utf8'); res.on('data', x => text += x);
        res.on('end', () => resolve({ code:res.statusCode, headers:res.headers, body:text ? JSON.parse(text) : null }));
      });
      req.on('error', reject); req.end(data);
    });
    const init = { protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'lab', version:'1'} };
    assert.equal((await call('initialize', init, { headers:{authorization:'Bearer ' + grant} })).code, 401);
    assert.equal((await call('initialize', init, { headers:{origin:'https://example.invalid'} })).code, 403);
    assert.equal((await call('initialize', init, {path:'/other'})).code, 404);
    assert.equal((await call('tools/list')).code, 404);
    assert.equal(requests, 0);
    const i = await call('initialize', init); assert.equal(i.code, 200);
    sid = i.headers['mcp-session-id']; version = i.body.result.protocolVersion; assert.match(sid, /^[a-f0-9]{64}$/);
    assert.equal((await call('tools/list')).code, 400);
    assert.equal((await call('notifications/initialized', {}, {notification:true})).code, 202);
    assert.equal((await call('tools/list', {}, {headers:{'mcp-session-id':'unknown'}})).code, 404);
    const tools = (await call('tools/list')).body.result.tools;
    assert.equal(tools.length, 1); assert.equal(tools[0].name, TOOL); assert.equal(tools[0].annotations.readOnlyHint, true);
    assert.equal((await call('tools/call', {name:TOOL,arguments:{room:'other'}})).body.error.code, -32602);
    assert.equal((await call('tools/call', {name:'shell',arguments:{}})).body.error.code, -32602);
    assert.equal(requests, 0);
    const got = (await call('tools/call', {name:TOOL,arguments:{}})).body;
    assert.deepEqual(got.result.structuredContent, status);
    assert.ok(!JSON.stringify(got).includes(grant) && !JSON.stringify(got).includes(bearer));
    assert.equal(requests, 1);
    revoked = true;
    assert.equal((await call('tools/call', {name:TOOL,arguments:{}})).body.result.isError, true);
    assert.equal(requests, 2);
  } finally {
    if (lab) await close(lab);
    if (upstream) await close(upstream);
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
