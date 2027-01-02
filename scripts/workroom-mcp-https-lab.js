#!/usr/bin/env node
'use strict';
// Local-only qualification of MCP Streamable HTTP. Not a remote connector or a deployment.
// No arbitrary upstream URL, no write/tool execution; reuses the one-room read-only MCP handler.
const fs = require('node:fs');
const https = require('node:https');
const crypto = require('node:crypto');
const path = require('node:path');
const { loadConfig, makeServer } = require('./workroom-mcp-read');

const LIMIT = 65536;
const VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);

function privateFile(file, max) {
  if (!path.isAbsolute(file || '') || !fs.constants.O_NOFOLLOW) throw new Error('private file required');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o777) !== 0o600 || st.uid !== process.getuid() ||
        st.size < 1 || st.size > max) throw new Error('private file required');
    const bytes = Buffer.alloc(max + 1);
    let n = 0, count;
    while (n < bytes.length && (count = fs.readSync(fd, bytes, n, bytes.length - n, null)) !== 0) n += count;
    if (n > max) throw new Error('private file too large');
    return bytes.subarray(0, n);
  } finally { fs.closeSync(fd); }
}

function config(env) {
  const wr = loadConfig(env);
  const port = Number(env.WORKROOM_HTTPS_LAB_PORT);
  if (!/^[1-9][0-9]{1,4}$/.test(env.WORKROOM_HTTPS_LAB_PORT || '') || port > 65535 || port === wr.port)
    throw new Error('invalid lab port');
  const bearer = privateFile(env.WORKROOM_HTTPS_LAB_CREDENTIAL_FILE, 128).toString('utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(bearer) || wr.grant.endsWith(bearer)) throw new Error('separate credential required');
  const key = privateFile(env.WORKROOM_HTTPS_LAB_KEY_FILE, LIMIT);
  const cert = privateFile(env.WORKROOM_HTTPS_LAB_CERT_FILE, LIMIT);
  return { wr, port, bearer, key, cert };
}

function createLab({ wr, bearer, key, cert }) {
  if (!/^[0-9a-f]{64}$/.test(bearer) || wr.grant.endsWith(bearer)) throw new Error('separate credential required');
  const expected = Buffer.from('Bearer ' + bearer);
  let session = null, active = false, result;
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const err = (res, status, code) => send(res, status, { error: code });
  const server = https.createServer({ key, cert, minVersion: 'TLSv1.2', requestTimeout: 10000,
    headersTimeout: 5000, keepAliveTimeout: 1000, maxHeaderSize: 8192 }, async (req, res) => {
    // Explicit loopback only. Never honor proxy headers or browser origins.
    if (req.socket.localAddress !== '127.0.0.1' || req.headers.host !== '127.0.0.1:' + server.address().port ||
        req.headers.origin !== undefined) return err(res, 403, 'origin_or_host_refused');
    if (req.url !== '/mcp') return err(res, 404, 'not_found');
    const auth = Buffer.from(req.headers.authorization || '');
    if (auth.length !== expected.length || !crypto.timingSafeEqual(auth, expected))
      return send(res, 401, { error: 'authentication_required' }, { 'www-authenticate': 'Bearer' });
    if (req.method !== 'POST') return send(res, 405, { error: 'method_refused' }, { allow: 'POST' });
    if ((req.headers['content-type'] || '').split(';')[0].trim() !== 'application/json')
      return err(res, 415, 'content_type_refused');
    const accept = String(req.headers.accept || '').split(',').map(v => v.split(';')[0].trim());
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) return err(res, 406, 'accept_required');
    if (active) return err(res, 429, 'busy');
    active = true;
    try {
      let n = 0, chunks = [];
      for await (const chunk of req) {
        n += chunk.length;
        if (n > LIMIT) { err(res, 413, 'body_too_large'); return; }
        chunks.push(chunk);
      }
      let message;
      try { message = JSON.parse(Buffer.concat(chunks, n).toString('utf8')); } catch {
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      }
      if (!message || Array.isArray(message) || typeof message !== 'object' || message.jsonrpc !== '2.0' ||
          typeof message.method !== 'string' || (message.id !== undefined &&
          !((typeof message.id === 'string' && message.id.length <= 128) || Number.isSafeInteger(message.id))))
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } });
      if (session && Date.now() >= session.expires) session = null;
      result = undefined;
      if (message.method === 'initialize') {
        if (message.id === undefined || req.headers['mcp-session-id'] !== undefined) return err(res, 400, 'initialize_refused');
        if (session) return err(res, 409, 'session_exists');
        const handle = makeServer(wr, value => { result = value; });
        await handle(message);
        if (!result?.result || !VERSIONS.has(result.result.protocolVersion)) return err(res, 400, 'initialize_refused');
        session = { id: crypto.randomBytes(32).toString('hex'), handle, expires: Date.now() + 10 * 60 * 1000,
          version: result.result.protocolVersion, initialized: false };
        return send(res, 200, result, { 'mcp-session-id': session.id });
      }
      if (!session || req.headers['mcp-session-id'] !== session.id) return err(res, 404, 'session_unknown');
      if (req.headers['mcp-protocol-version'] !== session.version) return err(res, 400, 'protocol_version_refused');
      if (message.method === 'notifications/initialized' && message.id === undefined) {
        session.initialized = true; return send(res, 202);
      }
      if (!session.initialized) return err(res, 400, 'not_initialized');
      if (message.id === undefined) return send(res, 202); // No side effects from notifications.
      await session.handle(message);
      return result === undefined ? err(res, 500, 'no_response') : send(res, 200, result);
    } catch { if (!res.headersSent) err(res, 500, 'internal_error'); }
    finally { active = false; result = undefined; }
  });
  server.maxConnections = 8;
  server.setTimeout(12000, socket => socket.destroy());
  return server;
}

if (require.main === module) {
  try {
    const cfg = config(process.env);
    const server = createLab(cfg);
    server.on('error', () => { process.stderr.write('HTTPS lab startup failed\n'); process.exit(2); });
    server.listen(cfg.port, '127.0.0.1', () => process.stderr.write('HTTPS lab ready (loopback only)\n'));
  } catch { process.stderr.write('HTTPS lab configuration refused\n'); process.exit(2); }
}
module.exports = { config, createLab };
