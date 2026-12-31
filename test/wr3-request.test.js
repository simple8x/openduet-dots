'use strict';
// Real loopback TCP fault injection; no provider, model, credential or production route.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { request } = require('../core/workroom-client');
async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}
function within(promise, ms) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('test deadline: request was stranded')), ms); })]).finally(() => clearTimeout(timer));
}
test('WR3 RPC aborted mid-body rejects unknown immediately, not a partial success or hanging pump', { timeout: 5000 }, async t => {
  let cut = false;
  const port = await serve(t, (_, res) => {
    res.writeHead(201, { 'content-type':'application/json', 'content-length': 128 });
    res.write('{"status":');
    setTimeout(() => { cut = true; res.socket.destroy(); }, 30);
  });
  await assert.rejects(within(request({ port, method:'POST', path:'/', body:{}, timeoutMs:2000 }), 1000), { code:'ECONNRESET' });
  assert.equal(cut, true);
});
test('WR3 RPC stalls with no response and expires; socket is destroyed', { timeout:5000 }, async t => {
  let arrived = false; let closed;
  const stopped = new Promise(resolve => { closed = resolve; });
  const port = await serve(t, (req, _res) => { arrived = true; req.socket.on('close', closed); });
  await assert.rejects(within(request({ port, method:'POST', path:'/', body:{}, timeoutMs:200 }), 1000), {code:'ETIMEDOUT'});
  assert.equal(arrived, true);
  await within(stopped, 1000);
});
test('WR3 RPC completed response still returns exact JSON bytes', { timeout:5000 }, async t => {
  const raw = '{"status":"started"}';
  const port = await serve(t, (_,res) => { res.writeHead(201, { 'content-type':'application/json', 'content-length': Buffer.byteLength(raw) }); res.end(raw); });
  const out = await request({ port, method:'POST', path:'/', body:{}, timeoutMs:2000 });
  assert.equal(out.status, 201); assert.equal(out.buf.toString('utf8'), raw); assert.equal(out.json.status,'started');
});
