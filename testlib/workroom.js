'use strict';
// WR0 test helpers: lab server, synthetic AIOS-style fixture repo (NOT AIOS code), room creation, fixture agents.
// Caps below are FIXTURE values for tests only (PROPOSED in production: the owner sets them; no default in code).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { boot, makeRepo, git, until, sleep, tmp, cleanups } = require('./e2e');
const { request, StreamClient, sha256 } = require('../core/workroom-client');

const FIXTURE_CAPS = { OPENDUET_WORKROOM_MAX_EVENT_BYTES: '16384', OPENDUET_WORKROOM_MAX_ARTIFACT_BYTES: '65536', OPENDUET_WORKROOM_MAX_STREAM_BUFFER_BYTES: '262144', OPENDUET_WORKROOM_MAX_SUBSCRIBERS: '8', OPENDUET_WORKROOM_MAX_DB_BYTES: '67108864', OPENDUET_WORKROOM_BUSY_TIMEOUT_MS: '1000' };
// R6: the store needs the built-in node:sqlite (Node >= 22.5). On older Node every lab test is skipped with this reason
// and test/wr0-legacy.test.js proves the server refuses lab mode with platform_hold (no fallback store).
const SQLITE_OK = (() => { try { require('../core/workroom-store').loadSqlite(); return true; } catch { return false; } })();
const LAB_SKIP = SQLITE_OK ? false : `platform_hold: node:sqlite needs Node >= 22.5 (this is ${process.versions.node}; lab runtime pinned 22.24.0)`;
function provisionData(dir) { const wr = path.join(dir, 'data', 'workroom'); if (!fs.existsSync(path.join(wr, 'workroom.db'))) { fs.mkdirSync(path.join(dir, 'data'), { recursive: true }); require('../core/workroom-store').provision(wr); } }
const LAB = { OPENDUET_WORKROOM: 'lab', ...FIXTURE_CAPS, OPENDUET_BROKER_INSECURE_DEV: '', OPENDUET_BROKER_DEV_ALLOW: '', OPENDUET_BROKER_SOCKET: '', OPENDUET_BROKER_KEY_FILE: '', OPENDUET_BROKER_DEV_DIR: '' }; // R6.2: a lab process runs with no effect broker
const FIXTURE_FILE = 'core/vnext_fixture.py';
const FIXTURE_TEXT = '# Synthetic AIOS-style fixture for WR0 (not AIOS code; no AIOS repo is read or edited).\n\ndef admission_gate(request):\n    """Fixture gate."""\n    return "HOLD"\n';
const CONTRACT = { kind: 'fixture-patch', title: 'mark fixture gate reviewed', file: FIXTURE_FILE, find: 'return "HOLD"', replace: 'return "HOLD"  # wr0: reviewed fixture', expect: '# wr0: reviewed fixture' };
const eid = (p = 'ev') => `${p}-${crypto.randomBytes(10).toString('hex')}`;

async function labServer(opts = {}) { return boot({ beforeSpawn: opts.noProvision ? null : provisionData, ...opts, env: { ...LAB, ...(opts.env || {}) } }); }
function fixtureRepo() {
  const d = makeRepo();
  fs.mkdirSync(path.join(d, 'core'), { recursive: true });
  fs.writeFileSync(path.join(d, FIXTURE_FILE), FIXTURE_TEXT);
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'synthetic AIOS-style fixture');
  return { cwd: d, base: git(d, 'rev-parse', 'HEAD').trim(), tree: git(d, 'rev-parse', 'HEAD^{tree}').trim() };
}
// Registered repo + room with three distinct principals. Returns { repo, room, tokens, pin }.
async function setupRoom(s, { repo, odTaskId = null, title = 'WR0 fixture room', members } = {}) {
  repo = repo || fixtureRepo();
  if (!repo.id) { const r = await s.repo({ cwd: repo.cwd, name: `wr-${crypto.randomBytes(4).toString('hex')}` }); repo.id = r.id; }
  const pin = { repo: repo.id, base: repo.base, tree: repo.tree };
  const r = await s.req('POST', '/api/workroom/rooms', { eventId: eid('room'), title, odTaskId, pin, members: members || [{ principal: 'plan', role: 'planner' }, { principal: 'wri', role: 'writer' }, { principal: 'rev', role: 'reviewer' }] });
  if (r.status !== 201) throw new Error(`room create ${r.status} ${r.text}`);
  return { repo, room: r.json.room.room, tokens: r.json.tokens, pin: { ...pin, candidate: null, candidateTree: null } };
}
const auth = (token) => ({ authorization: `Workroom ${token}` });
const api = (s, token, method, p, body, headers = {}) => request({ port: s.port, method, path: p, body, headers: { ...(token ? auth(token) : { cookie: s.cookie }), ...headers } });
const assignProposal = (pin, taskId, extra = {}) => ({ eventId: eid('asg'), type: 'task.assigned', taskId, sessionId: 'planner-1', causalId: null, fence: 0, pin, artifact: null, payload: { assignee: 'wri', contract: CONTRACT }, ...extra });
// R6.2: a direct (non-agent) publication must follow a fresh one-shot start of its cause, like the fixture agents do.
const startOp = (s, room, token, cause, fence = 0) => api(s, token, 'POST', `/api/workroom/rooms/${room}/starts`, { cause, nonce: crypto.randomBytes(16).toString('hex'), fence });
async function roomState(s, room) { return (await s.req('GET', `/api/workroom/rooms/${room}`)).json.room; }
async function roomEvents(s, room) { return (await s.req('GET', `/api/workroom/rooms/${room}/events`)).json.events; }

// Spawn a fixture agent process (actual subscriber role). Returns { proc, log(), done }.
function agent(s, { room, role, token, repoCwd, exitOn = 'outcome', env = {}, stateFile, logFile, adapter }) {
  const dir = tmp(`wr0-${role}-`);
  const tf = path.join(dir, 'token'); fs.writeFileSync(tf, token, { mode: 0o600 });
  stateFile = stateFile || path.join(dir, 'state.json'); logFile = logFile || path.join(dir, 'log.jsonl');
  const start = () => {
    const p = spawn(process.execPath, [path.join(s.dir, 'scripts', 'workroom-agent.js'), '--role', role, '--port', String(s.port), '--room', room, '--token-file', tf, '--state', stateFile, '--repo', repoCwd, '--log', logFile, '--exit-on', exitOn, ...(adapter ? ['--adapter', adapter] : [])], { env: { PATH: '/usr/bin:/bin', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = ''; p.stderr.on('data', (d) => { err += d; }); p.stdout.on('data', () => {});
    const done = new Promise((r) => p.on('close', (code, sig) => r({ code, sig, err })));
    cleanups.push(async () => { try { p.kill('SIGKILL'); } catch { /* */ } await done; });
    return { proc: p, done };
  };
  const h = { ...start(), stateFile, logFile, log: () => { try { return fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } } };
  h.restart = (envOver = {}) => { Object.assign(env, envOver); const n = start(); h.proc = n.proc; h.done = n.done; return h; };
  return h;
}
// Collect a stream into an array (records + notes) until closed.
function collect(s, room, { token, lastEventId = null } = {}) {
  const out = { records: [], notes: [], hello: null, closed: null, refused: null };
  const c = new StreamClient({ port: s.port, room, auth: token ? auth(token) : { cookie: s.cookie }, lastEventId }).start();
  c.on('hello', (h) => { out.hello = h; }); c.on('record', (r, m) => out.records.push({ ...r, _m: m })); c.on('note', (n) => out.notes.push(n));
  c.on('close', (w) => { out.closed = w; }); c.on('refused', (r) => { out.refused = r; });
  out.client = c; cleanups.push(() => c.close());
  return out;
}

// Build a fixture patch the way the writer does (temp clone at the exact base, fixed identity/dates). `replace` may be
// overridden to make a patch that applies but does not satisfy the contract.
function makePatch(repo, contract = CONTRACT, { replace } = {}) {
  const { execFileSync } = require('child_process');
  const os = require('os');
  // self-contained (no WR0-R2 module) so this helper also runs against older candidates for red/green evidence
  const FIXED = { GIT_AUTHOR_NAME: 'wr0-fixture', GIT_AUTHOR_EMAIL: 'wr0@fixture.invalid', GIT_COMMITTER_NAME: 'wr0-fixture', GIT_COMMITTER_EMAIL: 'wr0@fixture.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
  const applyContract = (text, c) => { const i = text.indexOf(c.find); return i < 0 ? null : text.slice(0, i) + c.replace + text.slice(i + c.find.length); };
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wr0-mkpatch-'));
  const env = { PATH: process.env.PATH, HOME: d, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...FIXED };
  const g = (cwd, a) => execFileSync('git', a, { cwd, env, encoding: 'utf8' });
  try {
    g(d, ['clone', '-q', '--no-local', repo.cwd, 'r']); const r = path.join(d, 'r');
    g(r, ['checkout', '-q', '--detach', repo.base]);
    const f = path.join(r, contract.file);
    fs.writeFileSync(f, applyContract(fs.readFileSync(f, 'utf8'), { ...contract, replace: replace ?? contract.replace }));
    g(r, ['add', '-A']); g(r, ['commit', '-q', '-m', `wr0: ${contract.title}`]);
    const bytes = Buffer.from(execFileSync('git', ['diff', '--binary', '--full-index', repo.base, 'HEAD'], { cwd: r, env }));
    return { bytes, candidate: g(r, ['rev-parse', 'HEAD']).trim(), candidateTree: g(r, ['rev-parse', 'HEAD^{tree}']).trim() };
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

module.exports = { makePatch, LAB, FIXTURE_CAPS, LAB_SKIP, SQLITE_OK, provisionData, FIXTURE_FILE, FIXTURE_TEXT, CONTRACT, eid, labServer, fixtureRepo, setupRoom, auth, api, assignProposal, roomState, roomEvents, agent, collect, sha256, until, sleep, tmp, startOp };
