'use strict';
// WR-ROOM-READ (lab, production HOLD): per-room read-only capability grants for ONE route,
// GET /api/workroom/rooms/:room/public-document/status. Zero authority: a grant can never post, ack, note, start,
// stream or read events/artifacts/drafts. Technique: narrow, revocable, expiring capability tokens stored only as
// SHA-256 (as fine-grained read-only repository tokens / RBAC `get` on one resourceName).
//
// Storage is a SEPARATE database (<dataDir>/workroom-read-grants/grants.db), created only by the explicit provisioning
// step. The Workroom event store (workroom.db, schema v4) is never opened, altered or migrated by this module.
// Absent file, wrong schema, or missing owner limits = feature disabled (fail closed), never a fallback.
// Limits (max TTL, reads per minute) are owner choices with NO default in code; tests use labelled fixture values.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const S = require('./workroom-store');

const SCHEMA_ID = 'openduet.workroom.read-grants.v1';
const READ_TOKEN = /^wrr_(wr-[0-9a-f]{20})_([0-9a-f]{64})$/;
const GRANT_ID = /^[a-z0-9][a-z0-9-]{3,39}$/;
const DIR = 'workroom-read-grants';
const fail = (code, msg, status) => { throw new S.WorkroomError(code, msg, status); };
const SQL = `
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
CREATE TABLE grants(room TEXT NOT NULL, grant_id TEXT NOT NULL, token_sha256 TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
  created_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, revoked_ms INTEGER, PRIMARY KEY (room, grant_id)) STRICT;
`;
function fsyncDir(d) { const fd = fs.openSync(d, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }

// Explicit, separate provisioning step. Never overwrites, never migrates.
function provision(dataDir) {
  const { DatabaseSync } = S.loadSqlite();
  const dir = path.join(dataDir, DIR); const file = path.join(dir, 'grants.db');
  if (fs.existsSync(file)) fail('already_provisioned', `${file} exists: not overwritten`, 409);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fsyncDir(dataDir);
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA;');
    db.exec('BEGIN IMMEDIATE'); db.exec(SQL);
    db.prepare('INSERT INTO meta(k, v) VALUES (?, ?)').run('schema', SCHEMA_ID);
    db.exec('COMMIT');
  } finally { db.close(); }
  fs.chmodSync(file, 0o600); fsyncDir(dir);
  return file;
}

// Parse optional owner limits. Both or neither; malformed = startup error (no silent default).
function readConfigFromEnv(env) {
  const ttl = env.OPENDUET_WORKROOM_READ_GRANT_MAX_TTL_S; const rate = env.OPENDUET_WORKROOM_READ_RATE_PER_MIN;
  const build = env.OPENDUET_BUILD_COMMIT;
  if (build !== undefined && build !== '' && !/^[0-9a-f]{40}$/.test(build)) throw new Error('OPENDUET_BUILD_COMMIT must be a 40-hex commit (declared build metadata, not attestation)');
  const declared = build ? build : null;
  if ((ttl === undefined || ttl === '') && (rate === undefined || rate === '')) return { enabled: false, reason: 'read_grants_unconfigured', buildCommit: declared };
  const okInt = (v) => /^[1-9][0-9]{0,6}$/.test(String(v || ''));
  if (!okInt(ttl) || !okInt(rate)) throw new Error('OPENDUET_WORKROOM_READ_GRANT_MAX_TTL_S and OPENDUET_WORKROOM_READ_RATE_PER_MIN must both be set (owner values, no default)');
  return { enabled: true, maxTtlSec: Number(ttl), ratePerMin: Number(rate), buildCommit: declared };
}

class ReadGrants {
  // Returns an instance whose .enabled is false (with .reason) when anything is missing. Never creates the file.
  constructor(dataDir, cfg, { now = () => Date.now() } = {}) {
    this.cfg = cfg; this.now = now; this.windows = new Map(); this.enabled = false; this.reason = cfg.enabled ? null : cfg.reason;
    if (!cfg.enabled) return;
    const file = path.join(dataDir, DIR, 'grants.db');
    if (!fs.existsSync(file)) { this.reason = 'read_grants_unprovisioned'; return; }
    const { DatabaseSync } = S.loadSqlite();
    this.db = new DatabaseSync(file, { timeout: 1000 });
    this.db.exec('PRAGMA synchronous=EXTRA;');
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => r.name).join();
    const schema = tables === 'grants,meta' ? this.db.prepare("SELECT v FROM meta WHERE k='schema'").get() : null;
    if (!schema || schema.v !== SCHEMA_ID) { this.db.close(); this.db = null; this.reason = 'read_grants_incompatible'; return; }
    this.enabled = true;
  }
  _on() { if (!this.enabled) fail(this.reason || 'read_grants_disabled', 'read grants are not available (fail closed)', 503); }
  mint(room, { grantId, expiresInSec } = {}) {
    this._on();
    if (!GRANT_ID.test(String(grantId))) fail('schema', 'grantId: 4-40 chars [a-z0-9-]', 400);
    if (!Number.isSafeInteger(expiresInSec) || expiresInSec < 1 || expiresInSec > this.cfg.maxTtlSec) fail('schema', `expiresInSec must be 1..${this.cfg.maxTtlSec} (owner max)`, 400);
    const token = `wrr_${room}_${crypto.randomBytes(32).toString('hex')}`;
    const now = this.now(); const expires = now + expiresInSec * 1000;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM grants WHERE room = ? AND grant_id = ?').get(room, grantId)) fail('grant_exists', 'grant id exists: a token is shown once and never re-issued', 409);
      this.db.prepare('INSERT INTO grants(room, grant_id, token_sha256, scope, created_ms, expires_ms, revoked_ms) VALUES (?,?,?,?,?,?,NULL)')
        .run(room, grantId, S.sha256(token), 'public-document-status', now, expires);
      this.db.exec('COMMIT');
    } catch (e) { try { this.db.exec('ROLLBACK'); } catch { /* */ } throw e; }
    return { grantId, token, scope: 'public-document-status', expiresAt: new Date(expires).toISOString() };
  }
  revoke(room, grantId) {
    this._on();
    if (!GRANT_ID.test(String(grantId))) fail('schema', 'grantId', 400);
    const row = this.db.prepare('SELECT revoked_ms FROM grants WHERE room = ? AND grant_id = ?').get(room, grantId);
    if (!row) fail('no_grant', 'no such grant', 404);
    if (row.revoked_ms !== null) return { status: 'already_revoked', grantId };
    this.db.prepare('UPDATE grants SET revoked_ms = ? WHERE room = ? AND grant_id = ? AND revoked_ms IS NULL').run(this.now(), room, grantId);
    this.windows.delete(`${room}/${grantId}`);
    return { status: 'revoked', grantId };
  }
  // Authenticate a read token for exactly this room. Throws on anything else.
  check(token, room) {
    this._on();
    const m = READ_TOKEN.exec(String(token));
    if (!m) fail('unauthenticated', 'bad read token', 401);
    if (m[1] !== room) fail('wrong_room', 'read token is not valid for this room', 403);
    const row = this.db.prepare('SELECT room, grant_id, scope, expires_ms, revoked_ms FROM grants WHERE token_sha256 = ?').get(S.sha256(token));
    if (!row || row.room !== room || row.scope !== 'public-document-status') fail('unauthenticated', 'unknown read token', 401);
    if (row.revoked_ms !== null) fail('unauthenticated', 'read token revoked', 401);
    const now = this.now();
    if (now >= row.expires_ms) fail('unauthenticated', 'read token expired', 401);
    // Fixed one-minute window per grant, in memory (resets on restart: documented limitation).
    const k = `${room}/${row.grant_id}`; const w = this.windows.get(k); const minute = Math.floor(now / 60000);
    if (!w || w.minute !== minute) this.windows.set(k, { minute, n: 1 });
    else if (++w.n > this.cfg.ratePerMin) fail('rate_limited', 'read rate limit reached', 429);
    return { grantId: row.grant_id, expiresAt: new Date(row.expires_ms).toISOString() };
  }
  close() { try { this.db?.close(); } catch { /* */ } }
}

module.exports = { ReadGrants, provision, readConfigFromEnv, READ_TOKEN, SCHEMA_ID, DIR };
