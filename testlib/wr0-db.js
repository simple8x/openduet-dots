'use strict';
// WR0-R6 store-level test helpers (adapter-neutral invariants over the SQLite adapter). FIXTURE limits only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const S = require('../core/workroom-store');
const W = require('./workroom');

const LIMITS = { maxEventBytes: 16384, maxArtifactBytes: 65536, maxDbBytes: 67108864, busyTimeoutMs: 1000 }; // fixture values
const SKIP = W.LAB_SKIP || (process.platform !== 'linux' ? 'linux only' : false);
const H40 = (c) => c.repeat(40);
const PIN = { repo: 'repo_fixture', base: H40('a'), tree: H40('b'), candidate: null, candidateTree: null };
const OWNER = { principal: 'owner', role: 'owner' }; const PLAN = { principal: 'plan', role: 'planner' }; const WRI = { principal: 'wri', role: 'writer' };
const members = ['plan:planner', 'wri:writer', 'rev:reviewer'].map((x) => { const [principal, role] = x.split(':'); return { principal, role, tokenSha256: S.sha256(`tok-${principal}`) }; });
const roomEv = (tag) => ({ eventId: `room-${tag}-000001`, type: 'room.created', taskId: null, sessionId: null, causalId: null, fence: 0, pin: PIN, artifact: null, payload: { title: 'r', odTaskId: null, members } });
const assign = (taskId) => ({ eventId: `asg-${taskId}-0000`, type: 'task.assigned', taskId, sessionId: null, causalId: null, fence: 0, pin: PIN, artifact: null, payload: { assignee: 'wri', contract: { kind: 'fixture-patch', title: 't', file: 'a.txt', find: 'a', replace: 'b', expect: 'b' } } });
const STOP = (n = 1) => ({ eventId: `stop-wr0-${String(n).padStart(6, '0')}`, type: 'room.stopped', taskId: null, sessionId: null, causalId: null, fence: 0, pin: PIN, artifact: null, payload: { reason: 'owner STOP' } });
function tmpdir(t) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wr0-db-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; }
// Provisioned workroom dir; stores opened by tests are closed at the end.
function setup(t, tag = 'db') {
  const dir = path.join(tmpdir(t), 'workroom'); S.provision(dir);
  const opened = []; t.after(() => { for (const s of opened) try { s.close(); } catch { /* */ } });
  const open = (o = {}) => { const s = new S.WorkroomStore(dir, { limits: LIMITS, ...o }); opened.push(s); return s; };
  const roomId = S.roomIdFor(`room-${tag}-000001`);
  return { dir, open, roomId, room: (o) => open(o).room(roomId), create: (o) => { const r = open(o).room(roomId); r.propose(roomEv(tag), OWNER); return r; } };
}
// Raw access to the durable DB (independent connection, no store owner) for damage and inspection.
function raw(dir, fn, { fk = false } = {}) { const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(path.join(dir, 'workroom.db')); try { d.exec(`PRAGMA foreign_keys=${fk ? 'ON' : 'OFF'}`); return fn(d); } finally { d.close(); } }
// TEST-ONLY independent connections (never a store owner; the store contract stays one owner per DB):
//  probeWrite: another connection tries to COMMIT a write right now (busy timeout 0) -> 'store_busy' | 'committed'.
//  view: a READ-ONLY verified projection of a room over its own read-only connection (inspection only; writes refused).
function probeWrite(dir) {
  const { DatabaseSync } = require('node:sqlite'); const d = new DatabaseSync(path.join(dir, 'workroom.db'), { timeout: 0 });
  try { d.exec('BEGIN IMMEDIATE'); d.prepare("INSERT INTO meta(k, v) VALUES ('probe', 'x')").run(); d.prepare("DELETE FROM meta WHERE k = 'probe'").run(); d.exec('COMMIT'); return 'committed'; }
  catch (e) { try { d.exec('ROLLBACK'); } catch { /* */ } if ((Number(e.errcode) & 0xff) === 5 || (Number(e.errcode) & 0xff) === 6) return 'store_busy'; throw e; }
  finally { d.close(); }
}
function view(dir, roomId) {
  const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(path.join(dir, 'workroom.db'), { readOnly: true, timeout: 1000 });
  const stmts = new Map();
  const ro = { limits: LIMITS, hook() {}, _guard() {}, _q(sql) { let s = stmts.get(sql); if (!s) { s = db.prepare(sql); stmts.set(sql, s); } return s; },
    _read(fn) { const own = !db.isTransaction; if (own) db.exec('BEGIN'); try { return fn(); } finally { if (own) db.exec('COMMIT'); } },
    _write() { throw Object.assign(new Error('read-only test view'), { code: 'read_only' }); } };
  const r = new S.Room(ro, roomId); r.refresh({ full: true }); r.close = () => db.close(); return r;
}
const STORE = JSON.stringify(path.join(__dirname, '..', 'core', 'workroom-store.js'));
const LIM = JSON.stringify(LIMITS);
// Run code in a child process that is its own store owner. `body` sees: S, st (store), room(id), dir, args.
function child(dir, body, extra = [], { async = false } = {}) {
  const code = `const S=require(${STORE});const dir=process.argv[1];const args=process.argv.slice(2);const mk=(o)=>new S.WorkroomStore(dir,{limits:${LIM},...o});${body}`;
  return async ? spawn(process.execPath, ['-e', code, dir, ...extra], { stdio: ['ignore', 'pipe', 'pipe'] }) : spawnSync(process.execPath, ['-e', code, dir, ...extra], { encoding: 'utf8' });
}
const startAs = (room, actor, cause, fence = 0) => room.start(actor, { cause, nonce: require('crypto').randomBytes(16).toString('hex'), fence }); // R6.2
module.exports = { startAs, S, LIMITS, SKIP, H40, PIN, OWNER, PLAN, WRI, members, roomEv, assign, STOP, tmpdir, setup, raw, child, probeWrite, view, STORE, LIM };
