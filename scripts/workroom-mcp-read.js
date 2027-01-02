#!/usr/bin/env node
'use strict';
// WR-MCP-READ (lab, production HOLD): a stdio MCP server with exactly ONE read-only tool and no arguments.
// The tool reads GET http://127.0.0.1:<port>/api/workroom/rooms/<room>/public-document/status for the ONE room fixed in
// the operator's configuration, with that room's read grant (wrr_), and returns only a re-validated copy of the response.
// No URL, path, method, header or room argument exists; no shell, no file write, no model call, no owner/member token.
// The grant is read from a 0600 file and never appears in a result, an error or a log line.
// Anything the server cannot verify (config, transport, status code, key set, types, room, schema ids) -> isError,
// fail closed, no body echoed.
//
// Transport: MCP over stdio, newline-delimited JSON-RPC 2.0 (no batches). Logs go to stderr only (fixed strings).
// env (operator-owned, no defaults): WORKROOM_MCP_PORT, WORKROOM_MCP_ROOM, WORKROOM_MCP_GRANT_FILE, WORKROOM_MCP_TIMEOUT_MS
const fs = require('fs');
const path = require('path');
const { request } = require('../core/workroom-client');

const TOOL = 'workroom_public_document_status';
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_LINE = 65536; // PROPOSED protocol input bound (bytes per JSON-RPC line)
const EXPECT = { store: 'openduet.workroom.sqlite.v4', event: 'openduet.workroom.event.v1', readGrants: 'openduet.workroom.read-grants.v1' };
const STATUSES = ['NONE', 'REQUESTED', 'PROPOSED', 'DRAFTED', 'REVIEW_CLAIMED', 'REJECTED', 'HOLD_REVIEW', 'HOLD_UNKNOWN', 'HOLD_RATE_LIMITED', 'HOLD_REFUSED'];
const KEYS_OK = ['authority', 'grantExpiresAt', 'paused', 'publicDocument', 'revision', 'roles', 'rolesDistinct', 'room', 'scope', 'state', 'stopped', 'version'];
const KEYS_UNKNOWN = ['authority', 'grantExpiresAt', 'room', 'scope', 'state', 'version'];
const HTTP_CODES = { 401: 'grant_rejected', 403: 'scope_or_room_refused', 404: 'not_found', 405: 'method_refused', 429: 'rate_limited', 503: 'read_grants_disabled' };
const log = (s) => process.stderr.write(`[workroom-mcp-read] ${s}\n`);

// ---------- configuration (startup fails closed) ----------
function loadConfig(env) {
  const bad = (m) => { throw Object.assign(new Error(m), { code: 'config' }); };
  if (!/^[1-9][0-9]{1,4}$/.test(String(env.WORKROOM_MCP_PORT || '')) || Number(env.WORKROOM_MCP_PORT) > 65535) bad('WORKROOM_MCP_PORT');
  const room = String(env.WORKROOM_MCP_ROOM || '');
  if (!/^wr-[0-9a-f]{20}$/.test(room)) bad('WORKROOM_MCP_ROOM');
  if (!/^[1-9][0-9]{0,4}$/.test(String(env.WORKROOM_MCP_TIMEOUT_MS || '')) || Number(env.WORKROOM_MCP_TIMEOUT_MS) > 30000) bad('WORKROOM_MCP_TIMEOUT_MS (1..30000, owner value)');
  const f = String(env.WORKROOM_MCP_GRANT_FILE || '');
  if (!path.isAbsolute(f)) bad('WORKROOM_MCP_GRANT_FILE must be absolute');
  let st; try { st = fs.lstatSync(f); } catch { bad('WORKROOM_MCP_GRANT_FILE unreadable'); }
  if (!st.isFile() || (st.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && st.uid !== process.getuid())) bad('WORKROOM_MCP_GRANT_FILE must be a regular 0600 file owned by this user');
  const grant = fs.readFileSync(f, 'utf8').trim();
  const m = /^wrr_(wr-[0-9a-f]{20})_[0-9a-f]{64}$/.exec(grant);
  if (!m) bad('grant file does not hold a read grant');
  if (m[1] !== room) bad('grant is for another room');
  return { port: Number(env.WORKROOM_MCP_PORT), room, timeoutMs: Number(env.WORKROOM_MCP_TIMEOUT_MS), grant };
}

// ---------- strict response validation ----------
const isStr = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;
const isoOk = (v) => isStr(v) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && !Number.isNaN(Date.parse(v));
function validate(j, room) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const keys = Object.keys(j).sort().join();
  const unknown = keys === KEYS_UNKNOWN.join() && j.state === 'UNKNOWN';
  if (!unknown && !(keys === KEYS_OK.join() && j.state === 'OK')) return null;
  if (j.authority !== 'NONE' || j.scope !== 'public-document-status' || j.room !== room || !isoOk(j.grantExpiresAt)) return null;
  const v = j.version;
  if (!v || typeof v !== 'object' || Object.keys(v).sort().join() !== 'build,event,readGrants,store') return null;
  if (v.store !== EXPECT.store || v.event !== EXPECT.event || v.readGrants !== EXPECT.readGrants) return null;
  if (!v.build || Object.keys(v.build).sort().join() !== 'attested,declaredCommit' || v.build.attested !== false || !(v.build.declaredCommit === null || /^[0-9a-f]{40}$/.test(v.build.declaredCommit))) return null;
  const version = { store: v.store, event: v.event, readGrants: v.readGrants, build: { declaredCommit: v.build.declaredCommit, attested: false } };
  const base = { authority: 'NONE', scope: j.scope, room: j.room, version, grantExpiresAt: j.grantExpiresAt };
  if (unknown) return { ...base, state: 'UNKNOWN' };
  if (!Number.isSafeInteger(j.revision) || j.revision < 1 || typeof j.stopped !== 'boolean' || typeof j.paused !== 'boolean' || j.rolesDistinct !== true) return null;
  if (!Array.isArray(j.roles) || j.roles.join() !== 'planner,reviewer,writer') return null;
  if (!j.publicDocument || Object.keys(j.publicDocument).join() !== 'status' || !STATUSES.includes(j.publicDocument.status)) return null;
  return { ...base, state: 'OK', revision: j.revision, stopped: j.stopped, paused: j.paused, roles: ['planner', 'reviewer', 'writer'], rolesDistinct: true, publicDocument: { status: j.publicDocument.status } };
}

const OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['authority', 'scope', 'room', 'version', 'grantExpiresAt', 'state'],
  properties: {
    authority: { const: 'NONE' }, scope: { const: 'public-document-status' }, room: { type: 'string' }, grantExpiresAt: { type: 'string' },
    state: { enum: ['OK', 'UNKNOWN'] }, revision: { type: 'integer' }, stopped: { type: 'boolean' }, paused: { type: 'boolean' },
    roles: { type: 'array', items: { enum: ['planner', 'reviewer', 'writer'] } }, rolesDistinct: { const: true },
    publicDocument: { type: 'object', additionalProperties: false, properties: { status: { enum: STATUSES } } },
    version: { type: 'object' },
  },
};

async function readStatus(cfg) {
  let r;
  try {
    r = await request({ port: cfg.port, host: '127.0.0.1', method: 'GET', path: `/api/workroom/rooms/${cfg.room}/public-document/status`, headers: { authorization: `Workroom ${cfg.grant}` }, timeoutMs: cfg.timeoutMs });
  } catch { return { error: 'transport_unknown' }; }
  if (r.status !== 200) return { error: HTTP_CODES[r.status] || 'unexpected_status' };
  if (!String(r.headers['content-type'] || '').startsWith('application/json')) return { error: 'unverified_schema' };
  const data = validate(r.json, cfg.room);
  return data ? { data } : { error: 'unverified_schema' };
}

// ---------- MCP (JSON-RPC 2.0 over stdio) ----------
function makeServer(cfg, write) {
  let ready = false;
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const error = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
  const tool = { name: TOOL, title: 'Workroom public-document status (read-only)', description: 'Read-only minimal status of the one configured Workroom public-document room. Takes no arguments.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, outputSchema: OUTPUT_SCHEMA, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } };
  return async function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return error(msg && !Array.isArray(msg) && msg.id !== undefined ? msg.id : null, -32600, 'invalid request');
    const { id, method, params } = msg; const isReq = id !== undefined && id !== null;
    if (!isReq) return; // notifications (initialized, cancelled) need no answer
    if (method === 'initialize') {
      const want = params && params.protocolVersion; ready = true;
      return reply(id, { protocolVersion: VERSIONS.includes(want) ? want : VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'openduet-workroom-read', version: '0.1.0-lab' } });
    }
    if (method === 'ping') return reply(id, {});
    if (!ready) return error(id, -32002, 'not initialized');
    if (method === 'tools/list') return reply(id, { tools: [tool] });
    if (method === 'tools/call') {
      if (!params || params.name !== TOOL) return error(id, -32602, 'unknown tool');
      const a = params.arguments;
      if (!(a === undefined || (a && typeof a === 'object' && !Array.isArray(a) && Object.keys(a).length === 0))) return error(id, -32602, 'this tool takes no arguments');
      const out = await readStatus(cfg);
      if (out.error) { log(`call refused: ${out.error}`); return reply(id, { content: [{ type: 'text', text: JSON.stringify({ error: out.error, authority: 'NONE' }) }], isError: true }); }
      log(`call ok: state ${out.data.state}`);
      return reply(id, { content: [{ type: 'text', text: JSON.stringify(out.data) }], structuredContent: out.data, isError: false });
    }
    return error(id, -32601, 'method not found');
  };
}

function main() {
  let cfg;
  try { cfg = loadConfig(process.env); } catch (e) { log(`config refused: ${e.message}`); process.exit(2); }
  const write = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  const handle = makeServer(cfg, write);
  let buf = ''; let chain = Promise.resolve();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    if (buf.length > MAX_LINE && !buf.includes('\n')) { log('input line over bound: closing'); process.exit(3); }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > MAX_LINE) { write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'line too long' } }); continue; }
      let msg; try { msg = JSON.parse(line); } catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); continue; }
      chain = chain.then(() => handle(msg)).catch(() => log('internal error'));
    }
  });
  process.stdin.on('end', () => { chain.then(() => process.exit(0)); });
  log(`ready for room ${cfg.room}`);
}
if (require.main === module) main();
module.exports = { loadConfig, validate, makeServer, TOOL };
