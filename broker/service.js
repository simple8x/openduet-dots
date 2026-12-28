#!/usr/bin/env node
'use strict';
// v5.5: EFFECT BROKER, tiến trình + UID riêng (không root). Đường DUY NHẤT thực hiện tác động Git (merge/update-ref, push, PR).
//  - Chỉ nhận yêu cầu qua Unix socket (thư mục: chủ = broker, nhóm = controller, người khác không vào được), mỗi yêu cầu ký
//    HMAC bằng khoá chung với controller. Không có lệnh/argv tự do: chỉ execute(permit) / status / cancel / reconcile / epoch.
//  - Permit gắn effectId/action/đích/nhánh gốc/commit gốc/commit/cây/bằng chứng/epoch/hạn; dùng MỘT lần (sổ bền của broker).
//  - Object từ repo của agent chỉ được nhận như DỮ LIỆU (pack), index-pack vào kho riêng của broker, kiểm hash/cây/gốc;
//    không đọc config/hook/alternates/helper của repo agent, không chạy file nào agent ghi được.
//  - Binary tuyệt đối đã kiểm chủ sở hữu (git, gh, setpriv), env dựng từ đầu (PATH cố định, HOME riêng), chỉ giao thức
//    https (file chỉ khi cấu hình mode "test"), ssh bị chặn.
//  - Sổ hiệu ứng + fencing thuộc broker: INTENT (permit đã dùng) -> DISPATCHED (ghi TRƯỚC lệnh có tác động, kèm pid+thời điểm
//    khởi động của tiến trình con) -> receipt từng bước -> CONFIRMED | PARTIAL | NOT_APPLIED | UNKNOWN | REFUSED.
//    Sau khi đã gửi push: không bao giờ NOT_APPLIED (trừ khi remote từ chối rõ ràng); có receipt push: ít nhất PARTIAL.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const P = require('./permit');
const C = require('./checks');
const { writeFileAtomic } = require('../core/store');

const VERSION = 1;
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const die = (msg) => { process.stderr.write(`openduet-broker: TỪ CHỐI KHỞI ĐỘNG: ${msg}\n`); process.exit(2); };

// ---------- cấu hình + kiểm ranh giới ----------
const cfgPath = arg('--config');
if (!cfgPath) die('thiếu --config');
let cfg;
try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (err) { die(`không đọc được cấu hình: ${err.message}`); }
const UID = process.getuid(); const GID = process.getgid();
const TEST = cfg.mode === 'test';
const INSECURE = TEST && cfg.allowSameUid === true; // chỉ cho chế độ dev/test cùng uid; production không bao giờ
if (!TEST && cfg.mode !== 'production') die('mode phải là "production" hoặc "test"');
if (UID === 0) die('broker không được chạy bằng root');
const OWN = [0, UID];
function boundaryChecks() {
  const bad = [];
  if (!INSECURE) {
    if (!Number.isInteger(cfg.controllerUid)) bad.push('thiếu controllerUid');
    if (UID === cfg.controllerUid) bad.push('broker cùng uid với controller');
    for (const a of cfg.agentUids || []) if (UID === a) bad.push('broker cùng uid với agent');
    if (!Array.isArray(cfg.agentUids) || !cfg.agentUids.length) bad.push('thiếu agentUids');
    const t = C.trustedPath(cfgPath, OWN); if (t) bad.push(`cấu hình: ${t}`);
    for (const d of [cfg.stateDir, cfg.home]) { const e = C.privateDir(d, UID) || C.trustedPath(d, OWN); if (e) bad.push(e); }
    const sd = C.groupDir(path.dirname(cfg.socketPath), UID) || C.trustedPath(path.dirname(cfg.socketPath), OWN); if (sd) bad.push(`thư mục socket: ${sd}`);
    const kp = C.trustedPath(cfg.keyFile, OWN); if (kp) bad.push(`khoá permit: ${kp}`);
    try { const st = fs.statSync(cfg.keyFile); if (st.uid !== UID && st.uid !== 0) bad.push('khoá permit không thuộc broker/root'); if (st.mode & 0o027) bad.push('khoá permit: nhóm ghi được hoặc người khác đọc được'); } catch { bad.push('không đọc được khoá permit'); }
    for (const t2 of cfg.targets || []) {
      if (t2.kind === 'local') { const e = C.trustedPath(t2.path, OWN); if (e) bad.push(`đích local: ${e}`); }
      else if (t2.kind !== 'https' && !(TEST && t2.kind === 'file')) bad.push(`giao thức đích không được cấp ở production: ${t2.kind}`);
    }
  }
  return bad;
}
const bad = boundaryChecks();
if (bad.length) die(bad.join('; '));
const BIN = {};
for (const [k, cands] of Object.entries({ git: [cfg.bin?.git, '/usr/bin/git'], gh: [cfg.bin?.gh, '/usr/bin/gh'], setpriv: [cfg.bin?.setpriv, '/usr/bin/setpriv'], flock: ['/usr/bin/flock', '/bin/flock'], sh: ['/bin/sh'] })) {
  // Binary do chủ hệ thống chỉ định mà không tin cậy -> từ chối (không âm thầm rơi về binary khác).
  if (!INSECURE && cands[0]) { const own = C.pinBin([cands[0]], OWN); if (!own.bin) die(`${k} chỉ định không tin cậy: ${own.tried.join('; ')}`); }
  const r = C.pinBin(cands, OWN, { check: !INSECURE });
  if (!r.bin && k !== 'gh') die(`không có ${k} tin cậy: ${r.tried.join('; ')}`);
  BIN[k] = r.bin;
}
let KEY;
try { KEY = fs.readFileSync(cfg.keyFile); if (KEY.length < 32) throw new Error('khoá quá ngắn'); } catch (err) { die(`khoá permit: ${err.message}`); }
const HOME = cfg.home;
const STORES = path.join(cfg.stateDir, 'stores');
fs.mkdirSync(STORES, { recursive: true, mode: 0o700 });
const TRANSPORTS = TEST ? ['https', 'file'] : ['https'];
const CHILD_PATH = cfg.childPath === undefined ? '/usr/bin:/bin' : cfg.childPath;
if (typeof CHILD_PATH !== 'string' || !CHILD_PATH.split(':').every((d) => path.isAbsolute(d) && (INSECURE || C.trustedPath(d, OWN) === null))) die('childPath không tin cậy');
const prefixes = TEST ? (cfg.testPrefixes || []).map((p) => { try { return fs.realpathSync(p); } catch { return null; } }).filter(Boolean) : [];
const under = (p, base) => p === base || p.startsWith(base.endsWith('/') ? base : `${base}/`);

// ---------- tiêm lỗi (CHỈ mode test) ----------
function fault() { if (!TEST || !cfg.faultFile) return {}; try { return JSON.parse(fs.readFileSync(cfg.faultFile, 'utf8')); } catch { return {}; } }
let saves = 0; let failing = false;
function checkpoint(name) {
  const f = fault();
  if (f.failSavesAfter === name) failing = true; // đĩa đầy từ điểm này (tới khi bỏ tiêm lỗi)
  if (f.crashAt === name) { process.stderr.write(`[fault] crash tại ${name}\n`); process.kill(process.pid, 'SIGKILL'); }
}

// Linux kernel flock, not a read/check/write PID file. The fd stays open in THIS
// process: flock(1) inherits the same open file description as fd 3. It is
// acquired before loading the ledger or unlinking any IPC endpoint and falls
// away automatically on death. Never unlink/replace the lock inode.
const lockPath = path.join(cfg.stateDir, 'broker.lock');
let ledgerLock;
try {
  ledgerLock = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  const st = fs.fstatSync(ledgerLock);
  if (!st.isFile() || st.uid !== UID || (st.mode & 0o077)) throw new Error('lock không tin cậy');
  execFileSync(BIN.flock, ['-n', '3'], { stdio: ['ignore', 'ignore', 'pipe', ledgerLock], env: { PATH: '/usr/bin:/bin' } });
} catch (err) { die(`không khoá được sổ hiệu ứng (broker khác hoặc lỗi lock): ${err.message}`); }

// ---------- sổ bền ----------
const LEDGER = path.join(cfg.stateDir, 'ledger.json');
let L = { v: 1, minEpoch: 0, consumed: {}, effects: {} };
if (fs.existsSync(LEDGER)) { try { L = JSON.parse(fs.readFileSync(LEDGER, 'utf8')); } catch (err) { die(`sổ hiệu ứng hỏng: ${err.message}`); } }
let faultKey = '';
function save() {
  const f = fault();
  const key = JSON.stringify(f); if (key !== faultKey) { faultKey = key; saves = 0; } // saveFailAt đếm từ lúc đặt lỗi
  saves++;
  if (failing && !f.failSavesAfter) failing = false;
  if (failing || (f.saveFailAt && (saves === f.saveFailAt || (f.sticky && saves >= f.saveFailAt)))) {
    try { fs.writeFileSync(`${cfg.faultFile}.fired`, String(saves)); } catch { /* */ }
    throw Object.assign(new Error('ENOSPC: lỗi giả của broker'), { code: 'ENOSPC' });
  }
  writeFileAtomic(LEDGER, JSON.stringify(L));
}
// Chuyển trạng thái có điều kiện (CAS theo id + trạng thái mong đợi); chỉ có hiệu lực khi ghi bền được.
function settle(e, expected, patch) {
  if (L.effects[e.id] !== e || (expected && e.state !== expected)) throw Object.assign(new Error('sổ đã đổi'), { code: 'stale_write' });
  const prev = JSON.parse(JSON.stringify(e));
  Object.assign(e, patch, { updatedAt: new Date().toISOString() });
  try { save(); } catch (err) { for (const k of Object.keys(e)) delete e[k]; Object.assign(e, prev); throw Object.assign(new Error(`ghi sổ broker lỗi: ${err.message}`), { code: 'broker_ledger_write_failed' }); }
}

// ---------- khoá một phiên bản + khôi phục ----------
const PIDF = path.join(cfg.stateDir, 'broker.pid');
// PID file is diagnostic only; ledgerLock is the exclusive authority.
writeFileAtomic(PIDF, JSON.stringify({ pid: process.pid, start: C.procStart(process.pid) }));
const live = new Set();
const reconciling = new Set();
(function recover() {
  let changed = false;
  for (const e of Object.values(L.effects)) {
    if (e.state === 'INTENT') { Object.assign(e, { state: 'NOT_APPLIED', code: 'interrupted_before_dispatch', error: 'broker dừng trước khi tác động bắt đầu' }); changed = true; }
    else if (e.state === 'DISPATCHED') {
      // Tiến trình con (git/gh) của lần chạy trước: đã chết theo broker (pdeathsig) hoặc bị cách ly (kill nhóm) tại đây.
      // Diệt CẢ NHÓM tiến trình (pgid = pid tiến trình con đã ghi), kể cả khi tiến trình chính đã chết theo pdeathsig:
      // tiến trình cháu (vd gh tách nền) vẫn ở trong nhóm. Kernel chỉ cho gửi tín hiệu tới tiến trình của chính UID broker.
      const ch = e.child;
      if (ch && ch.pid) {
        let hit = false; try { process.kill(-ch.pid, 'SIGKILL'); hit = true; } catch { /* nhóm không còn */ }
        if (C.procStart(ch.pid) === ch.start) { try { process.kill(ch.pid, 'SIGKILL'); hit = true; } catch { /* */ } }
        e.quarantined = hit ? 'killed' : 'none_alive';
      }
      Object.assign(e, { state: 'UNKNOWN', code: 'broker_restarted', error: 'broker dừng khi tác động đang chạy; kết quả cần đối soát' });
      changed = true;
    }
  }
  if (changed) { try { save(); } catch (err) { die(`không ghi được sổ khi khôi phục: ${err.message}`); } }
}());

// ---------- chạy git/gh: env dựng từ đầu, binary tuyệt đối ----------
function env({ gh = false, devGh = null } = {}) {
  const gcfg = path.join(HOME, '.gitconfig');
  const e = { PATH: CHILD_PATH, HOME, LANG: 'C', LC_ALL: 'C', TZ: 'UTC', XDG_CONFIG_HOME: path.join(HOME, '.config'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: fs.existsSync(gcfg) ? gcfg : '/dev/null', GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: TRANSPORTS.join(':'), GIT_SSH_COMMAND: '/bin/false', GIT_SSH: '/bin/false', GIT_ASKPASS: '/bin/false', SSH_ASKPASS: '/bin/false' };
  if (gh) Object.assign(e, { GH_CONFIG_DIR: path.join(HOME, 'gh'), GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' });
  if (devGh) e.OD_DEV_GH = '1';
  for (const [k, v] of Object.entries(cfg.extraEnv || {})) if (/^(HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR|GIT_SSL_CAINFO)$/.test(k)) e[k] = String(v);
  return e;
}
const FLAGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', ...TRANSPORTS.flatMap((t) => ['-c', `protocol.${t}.allow=always`]), '-c', 'core.sshCommand=/bin/false', '-c', 'credential.interactive=never'];
const scrub = (s) => String(s || '').replace(/(https?:\/\/)[^/@\s]*@/g, '$1***@').replace(/(gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '$1***').slice(0, 2000);
function gitSync(args, { cwd = STORES, input, gitDir } = {}) {
  return execFileSync(BIN.git, [...FLAGS, ...(gitDir ? [`--git-dir=${gitDir}`] : []), ...args], { cwd, input, env: env(), encoding: input && Buffer.isBuffer(input) ? undefined : 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 }).toString().trim();
}
const gitTry = (args, o) => { try { return gitSync(args, o); } catch { return null; } };
// Tiến trình con có tác động mạng: nhóm tiến trình riêng, chết theo broker (setpriv --pdeathsig KILL), pid + thời điểm khởi
// động ghi vào sổ TRƯỚC khi chờ (khởi động lại thì cách ly).
function tracked(e, bin, args, { cwd, envv, effect = false }) {
  return new Promise((resolve) => {
    // The trusted wrapper cannot exec Git/gh until the broker writes one
    // token to its pipe. EOF (including broker death before pdeathsig is
    // installed), failed tracking or revoked/expired permit leaves it gated.
    const gate = 'IFS= read -r token && [ "$token" = OD_DISPATCH ] || exit 125; exec "$@"';
    const argv = [BIN.setpriv, ['--pdeathsig', 'KILL', '--', BIN.sh, '-c', gate, 'od-gate', bin, ...args]];
    let child;
    try { child = spawn(argv[0], argv[1], { cwd, env: envv, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (err) { resolve({ code: -1, stdout: '', stderr: err.message, spawnError: true, notReleased: true }); return; }
    let out = ''; let errs = ''; let released = false; let reason = null;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { errs += d; });
    child.stdin.on('error', () => {}); // child may die before receiving the gate
    child.on('error', (err) => resolve({ code: -1, stdout: out, stderr: `${errs}${err.message}`, spawnError: true, notReleased: !released, reason }));
    child.on('close', (code) => resolve({ code, stdout: out, stderr: errs, notReleased: !released, reason }));
    try {
      if (!child.pid) throw new Error('không có pid con');
      const start = C.procStart(child.pid);
      if (!start) throw new Error('không đo được định danh tiến trình con');
      e.child = { pid: child.pid, start };
      save(); // must succeed DURABLY before the irreversible command can run
      reason = effect ? fenced(e) : null;
      if (reason) { child.stdin.end(); return; }
      released = true;
      child.stdin.end('OD_DISPATCH\n');
    } catch (err) {
      reason = { code: 'broker_child_tracking_failed', error: scrub(err.message) };
      child.stdin.end(); // no token: no effect, even if the child outlives us
      // The wrapper is still gated; wait for close, and never authorize it.
    }
  });
}

// ---------- đích ----------
function canonFile(url) {
  if (!String(url).startsWith('file://')) return null;
  const p = String(url).slice(7);
  if (!path.isAbsolute(p) || /[\s\0]/.test(p)) return null;
  try { return fs.realpathSync(p); } catch { return null; }
}
function canonHttps(url) {
  const m = String(url).match(/^https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/);
  return m ? { host: m[1].toLowerCase(), repo: `${m[2]}/${m[3]}`, url: `https://${m[1].toLowerCase()}/${m[2]}/${m[3]}.git` } : null;
}
// Đích được cấp: so danh tính chuẩn hoá ĐẦY ĐỦ (đường dẫn thật cho file/local; host + owner/name cho https), không so hậu tố.
function allowTarget(t, repo) {
  if (t.kind === 'local') {
    let real; try { real = fs.realpathSync(t.path); } catch { return { why: 'đích local không có' }; }
    if ((cfg.targets || []).some((x) => x.kind === 'local' && (() => { try { return fs.realpathSync(x.path) === real; } catch { return false; } })())) return { path: real, id: `local:${real}` };
    if (prefixes.some((b) => under(real, b))) return { path: real, id: `local:${real}` };
    return { why: 'đích local không nằm trong danh sách được cấp' };
  }
  if (t.kind === 'file') {
    if (!TEST) return { why: 'giao thức file bị chặn ở production' };
    const real = canonFile(t.url);
    if (!real) return { why: 'URL file không hợp lệ' };
    if (!prefixes.some((b) => under(real, b))) return { why: 'đích file không nằm trong danh sách được cấp' };
    return { url: `file://${real}`, id: `file:${real}`, repo };
  }
  if (t.kind === 'https') {
    const c = canonHttps(t.url);
    if (!c) return { why: 'URL https không hợp lệ' };
    const hit = (cfg.targets || []).find((x) => x.kind === 'https' && canonHttps(x.url)?.url === c.url);
    if (!hit) return { why: 'đích https không nằm trong danh sách được cấp' };
    if (String(repo).toLowerCase() !== (c.host === 'github.com' ? c.repo : `${c.host}/${c.repo}`).toLowerCase()) return { why: 'repo GitHub không khớp URL đích' };
    return { url: c.url, id: `https:${c.url}`, repo, host: c.host };
  }
  return { why: 'loại đích không hỗ trợ' };
}

// ---------- kho broker: nhận pack như dữ liệu ----------
function newStore(id) {
  const dir = path.join(STORES, `${id}.git`);
  fs.rmSync(dir, { recursive: true, force: true });
  gitSync(['init', '-q', '--bare', '--template=', dir]);
  return dir;
}
function importPack(dir, packFile, p) {
  gitSync(['index-pack', '--strict', '--stdin'], { gitDir: dir, input: fs.readFileSync(packFile) });
  if (gitTry(['cat-file', '-t', p.head], { gitDir: dir }) !== 'commit') throw Object.assign(new Error('pack không chứa commit đã duyệt'), { code: 'pack_mismatch' });
  if (gitTry(['rev-parse', '--verify', '-q', `${p.head}^{tree}`], { gitDir: dir }) !== p.tree) throw Object.assign(new Error('cây của commit khác cây đã duyệt'), { code: 'pack_mismatch' });
  if (gitTry(['cat-file', '-t', p.baseSha], { gitDir: dir }) !== 'commit') throw Object.assign(new Error('pack thiếu commit gốc'), { code: 'pack_mismatch' });
  try { gitSync(['merge-base', '--is-ancestor', p.baseSha, p.head], { gitDir: dir }); } catch { throw Object.assign(new Error('commit gốc không là tổ tiên của commit đã duyệt'), { code: 'pack_mismatch' }); }
}
function setDest(dir, url) {
  fs.writeFileSync(path.join(dir, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = true\n[remote "dest"]\n\turl = ${url}\n`, { mode: 0o600 });
}
async function lsRemote(e, dir, ref) {
  const r = await tracked(e, BIN.git, [...FLAGS, `--git-dir=${dir}`, 'ls-remote', 'dest', ref], { cwd: dir, envv: env() });
  if (r.code !== 0) throw new Error(`ls-remote: ${scrub(r.stderr)}`);
  const line = r.stdout.split('\n').find((l) => l.endsWith(`\t${ref}`));
  return line ? line.split('\t')[0] : '';
}

// ---------- PR: gh với đích đã ghim ----------
const PR_FIELDS = 'number,url,state,baseRefName,headRefName,headRefOid,isCrossRepository,headRepository,headRepositoryOwner';
function prSlug(url) {
  const m = String(url || '').match(/^https:\/\/([A-Za-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)$/);
  if (!m) return null;
  const host = m[1].toLowerCase();
  return { repo: host === 'github.com' ? `${m[2]}/${m[3]}` : `${host}/${m[2]}/${m[3]}`, number: Number(m[4]) };
}
const sameRepo = (a, b) => Boolean(a && b && String(a).toLowerCase() === String(b).toLowerCase());
function prIdentity(pr, { repo, base, head, sha }) {
  const why = [];
  if (!pr || typeof pr !== 'object') return { ok: false, why: ['không đọc được PR'] };
  const u = prSlug(pr.url);
  if (!u || !sameRepo(u.repo, repo)) why.push('repo');
  if (u && Number(pr.number) !== u.number) why.push('number');
  if (pr.baseRefName !== base) why.push('base');
  if (pr.headRefName !== head) why.push('head');
  if (pr.headRefOid !== sha) why.push('headSha');
  if (pr.isCrossRepository !== false) why.push('crossRepo');
  const owner = pr.headRepositoryOwner?.login; const name = pr.headRepository?.name;
  if (!owner || !name || !sameRepo(repo.split('/').slice(-2).join('/'), `${owner}/${name}`)) why.push('headRepo');
  return { ok: why.length === 0, why, receipt: { repo, number: Number(pr.number), url: pr.url, base: pr.baseRefName, head: pr.headRefName, headSha: pr.headRefOid, state: pr.state || null } };
}
function ghBin(e) { return (TEST && e.devGh) || BIN.gh; }
async function gh(e, args, { repo, host }) {
  const bin = ghBin(e);
  if (!bin) throw new Error('không có gh tin cậy');
  const cwd = path.join(STORES, `${e.id}.gh`); fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const envv = { ...env({ gh: true, devGh: e.devGh }), GH_REPO: repo };
  if (host && host !== 'github.com' && host !== 'local') envv.GH_HOST = host;
  const r = await tracked(e, bin, args, { cwd, envv, effect: args[0] === 'pr' && args[1] === 'create' });
  if (r.notReleased && args[0] === 'pr' && args[1] === 'create') throw Object.assign(new Error(r.reason?.error || 'lệnh tạo PR chưa mở gate'), { code: r.reason?.code || 'pr_not_released', notReleased: true });
  if (r.code !== 0) throw new Error(`gh ${args[0]} ${args[1] || ''}: ${scrub(r.stderr || r.stdout)}`);
  return r.stdout.trim();
}
async function findPr(e) {
  const t = e.target;
  try {
    const list = JSON.parse(await gh(e, ['pr', 'list', '--repo', t.repo, '--head', e.branch, '--state', 'all', '--json', PR_FIELDS], t));
    if (!Array.isArray(list)) return { pr: null };
    const from = list.filter((p) => p && p.headRefName === e.branch);
    const good = from.map((p) => prIdentity(p, { repo: t.repo, base: e.baseBranch, head: e.branch, sha: e.head })).find((x) => x.ok);
    if (good) return { pr: good.receipt };
    return from.length ? { pr: null, mismatch: true } : { pr: '' };
  } catch { return { pr: null }; }
}

// ---------- thực thi ----------
const view = (e) => { const o = { ...e }; delete o.child; return o; };
// v5.5.1: thu hồi (Dừng tất cả -> epoch) và hạn được kiểm LẠI ngay trước MỖI bước không đảo ngược (update-ref, push, tạo PR),
// không chỉ lúc nhận permit. Gọi đồng bộ: giữa lần kiểm này và lệnh có tác động không có `await`, nên yêu cầu `epoch` không xen được.
function fenced(e) {
  if (e.epoch < L.minEpoch) return { code: 'permit_revoked', error: 'permit thuộc epoch đã thu hồi (Dừng tất cả)' };
  if (!(e.exp > Date.now())) return { code: 'permit_expired', error: 'permit hết hạn' };
  return null;
}
async function runMerge(e, store) {
  const T = e.target.path; const ref = `refs/heads/${e.baseBranch}`;
  const g = (args) => gitSync(args, { cwd: T });
  const bare = gitTry(['rev-parse', '--is-bare-repository'], { cwd: T }) === 'true';
  const refuse = (code, msg) => settle(e, 'INTENT', { state: 'NOT_APPLIED', code, error: msg });
  if (gitTry(['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd: T }) !== e.baseSha) return refuse('stale_base', 'nhánh đích không còn ở commit gốc đã duyệt');
  if (!bare) {
    if (gitTry(['symbolic-ref', '-q', 'HEAD'], { cwd: T }) !== ref) return refuse('stale_base', `repo đích không ở nhánh ${e.baseBranch}`);
    if (gitTry(['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'], { cwd: T })) return refuse('repo_busy', 'repo đích có merge dở dang');
    const dirty = gitTry(['status', '--porcelain', '--untracked-files=no'], { cwd: T });
    if (dirty === null || dirty) return refuse('repo_dirty', 'không xác minh được repo đích sạch hoặc repo có thay đổi chưa commit');
  }
  // Chép pack ĐÃ KIỂM từ kho broker sang kho object của đích (tmp + rename).
  const objs = path.resolve(T, gitSync(['rev-parse', '--git-path', 'objects'], { cwd: T }), 'pack');
  for (const f of fs.readdirSync(path.join(store, 'objects', 'pack'))) {
    if (!/\.(pack|idx)$/.test(f)) continue;
    const tmp = path.join(objs, `.tmp-${e.id}-${f}`); fs.copyFileSync(path.join(store, 'objects', 'pack', f), tmp); fs.renameSync(tmp, path.join(objs, f));
  }
  let tree;
  try { tree = g(['merge-tree', '--write-tree', '--no-messages', e.baseSha, e.head]).split('\n')[0]; } catch (err) {
    return refuse(err.status === 1 ? 'merge_conflict' : 'cas_unavailable', err.status === 1 ? 'xung đột khi merge; không đổi gì' : 'git không hỗ trợ merge-tree --write-tree (cần >= 2.38)');
  }
  const M = g(['-c', 'user.name=openduet', '-c', 'user.email=openduet@localhost', 'commit-tree', tree, '-p', e.baseSha, '-p', e.head, '-m', e.message || `Merge ${e.head.slice(0, 12)}`]);
  if (!bare) { try { g(['read-tree', '-n', '-m', '-u', e.baseSha, M]); } catch { return refuse('repo_dirty', 'cây làm việc của repo đích không cập nhật được'); } }
  checkpoint('before_merge_dispatch');
  const stale = fenced(e);
  if (stale) return refuse(stale.code, stale.error);
  settle(e, 'INTENT', { state: 'DISPATCHED', phase: 'merge', prepared: M, dispatchGate: 'pid-fsynced-v1', child: null, dispatchedAt: new Date().toISOString() });
  checkpoint('after_merge_dispatch');
  const mergeFence = fenced(e);
  if (mergeFence) return settle(e, 'DISPATCHED', { state: 'NOT_APPLIED', code: mergeFence.code, error: mergeFence.error });
  const r = await tracked(e, BIN.git, [...FLAGS, '-c', 'core.logAllRefUpdates=always', 'update-ref', '-m', `openduet-broker ${e.id}`, ref, M, e.baseSha], { cwd: T, envv: env(), effect: true });
  if (r.notReleased) return settle(e, 'DISPATCHED', { state: 'NOT_APPLIED', code: r.reason?.code || 'merge_not_released', error: r.reason?.error || 'lệnh merge chưa mở gate' });
  // A lost response (signal, IO error after CAS) is not a failed CAS.
  // Only positive receipt evidence can promote a released effect out of UNKNOWN.
  if (r.code !== 0) return settle(e, 'DISPATCHED', { state: 'UNKNOWN', code: 'merge_unknown', error: `update-ref đã gửi nhưng không xác nhận được: ${scrub(r.stderr)}` });
  checkpoint('after_update_ref');
  try { settle(e, 'DISPATCHED', { receipts: { ...e.receipts, merge: { commit: M, base: e.baseSha, sha: e.head, at: new Date().toISOString() } } }); } catch (err) {
    e.receipts = { ...e.receipts, merge: { commit: M, base: e.baseSha, sha: e.head, unpersisted: true } };
    throw err;
  }
  let synced = true;
  if (!bare) { try { g(['read-tree', '-m', '-u', e.baseSha, M]); } catch { synced = false; } }
  settle(e, 'DISPATCHED', { state: 'CONFIRMED', result: { commit: M, worktreeSynced: synced } });
}
// A new permit cannot resurrect a prior PARTIAL receipt after this logical
// PR was already dispatched. This check is across all historical effects,
// not just the carriedFrom row; UNKNOWN is also protected by target locks.
function prAlreadyDispatched(e) {
  return Object.values(L.effects).some((o) => o.id !== e.id &&
    o.target?.id === e.target?.id && o.branch === e.branch &&
    o.baseBranch === e.baseBranch && o.head === e.head &&
    (o.prCreate === 'dispatched' || Boolean(o.receipts?.pr) ||
      (o.prCreate !== 'not_dispatched' && o.phase === 'pr' && ['DISPATCHED','UNKNOWN','CONFIRMED'].includes(o.state))));
}
async function runPr(e, store) {
  const t = e.target; const ref = `refs/heads/${e.branch}`;
  setDest(store, t.url);
  let remoteBase;
  try { remoteBase = await lsRemote(e, store, `refs/heads/${e.baseBranch}`); } catch (err) { return settle(e, 'INTENT', { state: 'NOT_APPLIED', code: 'pr_base_unverified', error: `không đọc được remote đã duyệt: ${err.message}` }); }
  if (remoteBase !== e.baseSha) return settle(e, 'INTENT', { state: 'NOT_APPLIED', code: 'pr_base_unverified', error: `nhánh ${e.baseBranch} trên remote khác commit gốc đã duyệt; không push` });
  if (prAlreadyDispatched(e)) return settle(e, 'INTENT', { state: 'NOT_APPLIED', code: 'pr_already_dispatched', error: 'sổ broker đã ghi một lần tạo PR cho đúng đích/nhánh/commit; không gửi lại' });
  if (e.action === 'pr_only') {
    // Tiếp tục từ PARTIAL: chỉ dựa receipt push TRONG SỔ BROKER (đích + head + nhánh + repo), không dựa dữ liệu controller gửi.
    const src = L.effects[e.carriedFrom];
    const rc = src && src.receipts && src.receipts.push;
    if (!src || src.state !== 'PARTIAL' || !rc || rc.target !== t.id || rc.sha !== e.head || rc.branch !== e.branch || !sameRepo(rc.repo, t.repo) || src.baseBranch !== e.baseBranch || src.baseSha !== e.baseSha || src.tree !== e.tree) return settle(e, 'INTENT', { state: 'NOT_APPLIED', code: 'partial_receipt_mismatch', error: 'receipt push không khớp đích/commit/nhánh/repo đã duyệt; không push lại' });
    let cur; try { cur = await lsRemote(e, store, ref); } catch { cur = undefined; }
    if (cur !== e.head) return settle(e, 'INTENT', { state: 'NOT_APPLIED', code: 'partial_ref_changed', error: 'nhánh đã push trước đó không còn đúng trên remote; không push lại (push lại cần duyệt riêng)' });
    // v5.5.1: chỉ tạo lại PR khi sổ CHỨNG MINH lần trước chưa hề gọi `gh pr create` (sổ cũ không có dấu này: từ chối).
    if (src.prCreate !== 'not_dispatched') return settle(e, 'INTENT', { state: 'NOT_APPLIED', code: 'pr_unproven', error: 'lần trước đã (hoặc có thể đã) gọi tạo PR; không tạo lại' });
    const stale = fenced(e);
    if (stale) return settle(e, 'INTENT', { state: 'NOT_APPLIED', code: stale.code, error: stale.error });
    settle(e, 'INTENT', { state: 'DISPATCHED', phase: 'pr', prCreate: 'not_dispatched', dispatchedAt: new Date().toISOString(), receipts: { ...e.receipts, push: { ...rc, carried: true, reused: true, effectId: e.carriedFrom } } });
  } else {
    checkpoint('before_push_dispatch');
    const stale = fenced(e);
    if (stale) return settle(e, 'INTENT', { state: 'NOT_APPLIED', code: stale.code, error: stale.error });
    settle(e, 'INTENT', { state: 'DISPATCHED', phase: 'push', prCreate: 'not_dispatched', dispatchedAt: new Date().toISOString() });
    checkpoint('after_push_dispatch');
    const pushFence = fenced(e);
    if (pushFence) return settle(e, 'DISPATCHED', { state: 'NOT_APPLIED', code: pushFence.code, error: pushFence.error });
    const r = await tracked(e, BIN.git, [...FLAGS, `--git-dir=${store}`, 'push', '--porcelain', 'dest', `${e.head}:${ref}`], { cwd: store, envv: env(), effect: true });
    if (r.notReleased) return settle(e, 'DISPATCHED', { state: 'NOT_APPLIED', code: r.reason?.code || 'push_not_released', error: r.reason?.error || 'lệnh push chưa mở gate' });
    checkpoint('after_push');
    const line = r.stdout.split('\n').find((l) => l.includes(`\t${e.head}:${ref}\t`) || l.includes(`:${ref}\t`));
    if (r.code !== 0 && line && line.startsWith('!') && line.includes('[remote rejected]')) return settle(e, 'DISPATCHED', { state: 'NOT_APPLIED', code: 'push_rejected', error: `remote từ chối push: ${scrub(line)}` });
    let now; try { now = await lsRemote(e, store, ref); } catch { now = undefined; }
    if (now !== e.head) return settle(e, 'DISPATCHED', { state: 'UNKNOWN', code: 'push_unknown', error: `push ${r.code === 0 ? 'báo xong' : 'lỗi'} nhưng nhánh trên remote ${now === undefined ? 'không đọc được' : 'không trỏ đúng commit'}; không tự làm lại` });
    const receipt = { target: t.id, repo: t.repo, branch: e.branch, sha: e.head, effectId: e.id, at: new Date().toISOString() };
    try { settle(e, 'DISPATCHED', { phase: 'pr', receipts: { ...e.receipts, push: receipt } }); } catch (err) {
      e.receipts = { ...e.receipts, push: { ...receipt, unpersisted: true } }; // giữ trong bộ nhớ: đã push là sự thật đã đo
      throw err;
    }
    checkpoint('after_push_receipt');
  }
  // Re-read both refs after the last push (or carried receipt), in one
  // observation immediately before dispatch. A move already visible at this
  // boundary requires a new approval; never call create on a stale base/head.
  // GitHub's create-by-ref API itself has no expected-OID CAS; external
  // concurrent changes after observation remain a documented external race.
  const bRef = `refs/heads/${e.baseBranch}`;
  const rr = await tracked(e, BIN.git, [...FLAGS, `--git-dir=${store}`, 'ls-remote', 'dest', bRef, ref], { cwd: store, envv: env() });
  const lines = rr.stdout.trim().split('\n').map((l) => l.split('\t'));
  const exactRef = (name, sha) => {
    const hits = lines.filter((parts) => parts[1] === name);
    return hits.length === 1 && hits[0].length === 2 && hits[0][0] === sha;
  };
  if (rr.code !== 0 || !exactRef(bRef, e.baseSha) || !exactRef(ref, e.head))
    return settle(e, 'DISPATCHED', { state: 'PARTIAL', code: 'pr_refs_stale', prCreate: 'not_dispatched', error: 'đã push nhưng không xác nhận được cả base/head đã duyệt trước tạo PR' });
  const body = e.body || ''; let out;
  // v5.5.1: thu hồi/hết hạn giữa push và tạo PR: không gọi gh. Push đã xảy ra -> PARTIAL, giữ receipt; tạo PR cần duyệt mới.
  const stale = fenced(e);
  if (stale) return settle(e, 'DISPATCHED', { state: 'PARTIAL', code: stale.code, error: `đã push, chưa tạo PR: ${stale.error}` });
  // Ghi bền TRƯỚC khi gọi: từ đây danh sách PR rỗng không còn chứng minh được là chưa tạo PR.
  settle(e, 'DISPATCHED', { prCreate: 'dispatched' });
  const prFence = fenced(e);
  if (prFence) return settle(e, 'DISPATCHED', { state: 'PARTIAL', prCreate: 'not_dispatched', code: prFence.code, error: prFence.error });
  // gh tạo PR lỗi: PR có thể đã được tạo phía remote (danh sách PR có thể trễ) -> UNKNOWN, giữ receipt push; Đối soát đo sau.
  try { out = await gh(e, ['pr', 'create', '--repo', t.repo, '--head', e.branch, '--base', e.baseBranch, '--title', e.title || e.branch, '--body', body], t); } catch (err) {
    if (err.notReleased) return settle(e, 'DISPATCHED', { state: 'PARTIAL', prCreate: 'not_dispatched', code: err.code, error: `đã push; chưa tạo PR: ${err.message}` });
    return settle(e, 'DISPATCHED', { state: 'UNKNOWN', code: 'pr_unknown', error: `đã push; tạo PR lỗi, kết quả không rõ: ${err.message}` });
  }
  checkpoint('after_pr_create');
  const created = (out.match(/https:\/\/\S+/g) || []).pop() || '';
  const cu = prSlug(created);
  if (!cu || !sameRepo(cu.repo, t.repo)) return settle(e, 'DISPATCHED', { state: 'UNKNOWN', code: 'pr_identity_mismatch', error: 'gh trả PR không thuộc repo đã duyệt' });
  let v;
  try { v = JSON.parse(await gh(e, ['pr', 'view', String(cu.number), '--repo', t.repo, '--json', PR_FIELDS], t)); } catch (err) { return settle(e, 'DISPATCHED', { state: 'UNKNOWN', code: 'pr_unknown', error: `đã tạo PR nhưng không đọc lại được: ${err.message}` }); }
  const id = prIdentity(v, { repo: t.repo, base: e.baseBranch, head: e.branch, sha: e.head });
  if (!id.ok || v.url !== created) return settle(e, 'DISPATCHED', { state: 'UNKNOWN', code: 'pr_identity_mismatch', error: `PR không đúng định danh (${id.why.join(', ')})` });
  settle(e, 'DISPATCHED', { state: 'CONFIRMED', receipts: { ...e.receipts, pr: id.receipt }, result: { url: id.receipt.url } });
}

// Đối soát: CHỈ ĐO, theo dữ liệu đã duyệt trong sổ broker. Không chạy lại gì.
async function reconcile(e) {
  if (live.has(e.id)) return { inFlight: true };
  if (!['UNKNOWN'].includes(e.state)) return {};
  const facts = {};
  if (e.action === 'merge') {
    const T = e.target.path; const ref = `refs/heads/${e.baseBranch}`;
    const now = gitTry(['rev-parse', '--verify', '-q', `${ref}^{commit}`], { cwd: T });
    facts.refNow = now;
    if (e.receipts?.merge && !e.receipts.merge.unpersisted && e.receipts.merge.commit === e.prepared) {
      return settle(e, 'UNKNOWN', { state: 'CONFIRMED', result: { commit: e.prepared }, facts });
    }
    if (e.prepared && now && (now === e.prepared || gitTry(['merge-base', '--is-ancestor', e.prepared, now], { cwd: T }) === '')) {
      return settle(e, 'UNKNOWN', { state: 'CONFIRMED', result: { commit: e.prepared }, receipts: { ...e.receipts, merge: e.receipts?.merge || { commit: e.prepared, base: e.baseSha, sha: e.head, reconciled: true } }, facts });
    }
    const log = e.prepared ? gitTry(['log', '-g', '--format=%H', ref], { cwd: T }) : '';
    if (log === null) return settle(e, 'UNKNOWN', { facts, code: 'reflog_unreadable' });
    if (e.prepared && log.split('\n').includes(e.prepared)) {
      facts.reverted = true; // đã merge (reflog của đích, do broker sở hữu), sau đó bị đổi lại
      return settle(e, 'UNKNOWN', { state: 'CONFIRMED', result: { commit: e.prepared, reverted: true }, receipts: { ...e.receipts, merge: e.receipts?.merge || { commit: e.prepared, base: e.baseSha, sha: e.head, reconciled: true } }, facts });
    }
    // Only the NEW durable gate protocol can prove no release: the child
    // identity has to be persisted before the command receives its token.
    if (e.dispatchGate === 'pid-fsynced-v1' && !e.child)
      return settle(e, 'UNKNOWN', { state: 'NOT_APPLIED', code: 'merge_not_released', facts });
    // History absence may be retention, deletion or read failure. Keep the
    // target locked after any possible release; it is not proof of no effect.
    return settle(e, 'UNKNOWN', { code: 'merge_unproven', facts });
  }
  const store = newStore(`${e.id}-rec`);
  try {
    setDest(store, e.target.url);
    let pushed = Boolean(e.receipts?.push);
    if (!pushed && e.action === 'push_pr') {
      let cur; try { cur = await lsRemote(e, store, `refs/heads/${e.branch}`); } catch { cur = undefined; }
      facts.refNow = cur === undefined ? 'unreadable' : cur || 'none';
      if (cur === e.head) { pushed = true; e.receipts = { ...e.receipts, push: { target: e.target.id, repo: e.target.repo, branch: e.branch, sha: e.head, effectId: e.id, reconciled: true } }; }
    }
    if (!pushed) return settle(e, 'UNKNOWN', { facts, code: 'push_unproven' }); // đã gửi push: ref không có KHÔNG chứng minh chưa push
    const f = await findPr(e);
    facts.pr = f.pr ? 'found' : f.pr === '' ? 'none' : f.mismatch ? 'mismatch' : 'unknown';
    if (f.pr) return settle(e, 'UNKNOWN', { state: 'CONFIRMED', receipts: { ...e.receipts, pr: f.pr }, result: { url: f.pr.url }, facts });
    // v5.5.1: PARTIAL (được phép tạo PR lại) chỉ khi sổ chứng minh chưa gọi `gh pr create`. Đã gọi mà danh sách rỗng có thể chỉ là
    // chưa thấy (nhất quán cuối cùng): giữ UNKNOWN, giữ khoá đích; đối soát lại sau.
    if (f.pr === '' && e.prCreate === 'not_dispatched') return settle(e, 'UNKNOWN', { state: 'PARTIAL', receipts: e.receipts, facts });
    return settle(e, 'UNKNOWN', { receipts: e.receipts, facts, code: f.mismatch ? 'pr_identity_mismatch' : f.pr === '' ? 'pr_unproven' : 'pr_unknown' });
  } finally { fs.rmSync(store, { recursive: true, force: true }); }
}

// ---------- IPC ----------
function authOk(req) {
  if (!req || typeof req.op !== 'string' || !Number.isSafeInteger(req.ts)) return false;
  return P.verify(KEY, { op: req.op, body: req.body ?? null, ts: req.ts }, req.mac);
}
const LOCKS = new Set(['INTENT', 'DISPATCHED', 'UNKNOWN']);
function admit(p, req) {
  const why = P.shapeError(p);
  if (why) return { code: 'permit_invalid', error: `permit sai: ${why}` };
  if (L.consumed[p.id]) return { code: 'permit_replay', error: 'permit đã dùng hoặc đã huỷ' };
  if (L.effects[p.effectId]) return { code: 'permit_replay', error: 'effectId đã có trong sổ' };
  if (p.exp <= Date.now()) return { code: 'permit_expired', error: 'permit hết hạn' };
  if (p.epoch < L.minEpoch) return { code: 'permit_revoked', error: 'permit thuộc epoch đã thu hồi' };
  const t = allowTarget(p.target, p.repo);
  if (t.why) return { code: 'target_denied', error: t.why };
  const wanted = new Set([p.baseBranch, ...(p.action === 'merge' ? [] : [p.branch])]);
  for (const o of Object.values(L.effects)) {
    const held = [o.baseBranch, ...(o.action === 'merge' ? [] : [o.branch])];
    if (LOCKS.has(o.state) && o.target?.id === t.id && held.some((r) => wanted.has(r))) return { code: 'effect_in_flight', error: `tác động ${o.id} trên cùng đích chưa kết thúc` };
  }
  if (p.action === 'pr_only' && (!L.effects[p.carriedFrom] || !L.effects[p.carriedFrom].receipts?.push)) return { code: 'partial_receipt_mismatch', error: 'không có receipt push trong sổ broker' };
  if (req.body.devGh !== undefined && !(TEST && typeof req.body.devGh === 'string' && path.isAbsolute(req.body.devGh))) return { code: 'permit_invalid', error: 'devGh chỉ dùng ở mode test' };
  return { target: { ...t, repo: t.repo || p.repo } };
}
function handle(sock) {
  let buf = ''; let session = null;
  const send = (o) => { try { sock.write(`${JSON.stringify(o)}\n`); } catch { /* controller đã đi: broker vẫn làm tiếp và ghi sổ */ } };
  sock.on('error', () => {});
  sock.on('close', () => {
    if (session && !session.done && session.entry && session.entry.state === 'INTENT' && !session.started) {
      try { settle(session.entry, 'INTENT', { state: 'NOT_APPLIED', code: 'pack_incomplete', error: 'kết nối đóng trước khi nhận đủ pack' }); } catch { /* khởi động lại: INTENT -> NOT_APPLIED */ }
      try { fs.rmSync(session.packFile, { force: true }); } catch { /* */ }
    }
  });
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let req; try { req = JSON.parse(line); } catch { send({ ok: false, code: 'bad_request' }); sock.destroy(); return; }
      if (session && session.receiving) {
        if (req.op === 'chunk' && typeof req.data === 'string') { fs.appendFileSync(session.packFile, Buffer.from(req.data, 'base64')); continue; }
        if (req.op === 'end') { session.receiving = false; session.started = true; execute(session, send).catch(() => {}); continue; }
        send({ ok: false, code: 'bad_request' }); sock.destroy(); return;
      }
      if (!authOk(req)) { send({ ok: false, code: 'unauthenticated', error: 'yêu cầu không ký hợp lệ' }); sock.destroy(); return; }
      try { dispatchOp(req, send, (s) => { session = s; }); } catch (err) { send({ ok: false, code: err.code || 'error', error: err.message }); }
    }
  });
}
function dispatchOp(req, send, setSession) {
  const b = req.body || {};
  if (req.op === 'hello') return send({ ok: true, uid: UID, gid: GID, mode: cfg.mode, insecure: INSECURE, version: VERSION, minEpoch: L.minEpoch, stateDir: cfg.stateDir });
  if (req.op === 'status') { const e = L.effects[b.effectId]; return send({ ok: true, entry: e ? view(e) : null, live: Boolean(e && live.has(e.id)) }); }
  if (req.op === 'cancel') {
    // Controller hỏi lại một effect mà nó không biết broker đã nhận chưa: nếu permit chưa được dùng thì khoá vĩnh viễn (không
    // thể dùng sau này) -> chứng minh được "chưa tác động". Đồng bộ trong một lượt event loop: không xen với execute.
    const e = L.effects[b.effectId];
    if (e) return send({ ok: true, entry: view(e), live: live.has(e.id) });
    if (typeof b.permitId !== 'string' || !b.permitId) return send({ ok: false, code: 'bad_request' });
    if (!L.consumed[b.permitId]) { L.consumed[b.permitId] = 'cancelled'; try { save(); } catch (err) { delete L.consumed[b.permitId]; return send({ ok: false, code: 'broker_ledger_write_failed', error: err.message }); } }
    return send({ ok: true, entry: null, cancelled: L.consumed[b.permitId] === 'cancelled' });
  }
  if (req.op === 'epoch') {
    if (!Number.isSafeInteger(b.min) || b.min < 0) return send({ ok: false, code: 'bad_request' });
    // v5.5.1: luôn ghi đĩa trước khi báo xong; ghi lỗi thì VẪN giữ mức mới trong bộ nhớ (chặt hơn) và báo lỗi (chưa bền).
    if (b.min > L.minEpoch) L.minEpoch = b.min;
    try { save(); } catch (err) { return send({ ok: false, code: 'broker_ledger_write_failed', error: err.message }); }
    return send({ ok: true, minEpoch: L.minEpoch });
  }
  if (req.op === 'reconcile') {
    const e = L.effects[b.effectId];
    if (!e) return send({ ok: true, entry: null });
    if (reconciling.has(e.id)) return send({ ok: true, entry: view(e), inFlight: true });
    reconciling.add(e.id);
    reconcile(e).then((r) => send({ ok: true, entry: view(e), inFlight: Boolean(r && r.inFlight) }), (err) => send({ ok: true, entry: view(e), code: err.code || 'reconcile_failed', error: err.message })).finally(() => reconciling.delete(e.id));
    return undefined;
  }
  if (req.op === 'execute') {
    const p = b.permit;
    const a = admit(p, req);
    if (a.code) return send({ ok: false, code: a.code, error: a.error });
    const e = { id: p.effectId, permitId: p.id, action: p.action, target: a.target, baseBranch: p.baseBranch, baseSha: p.baseSha, branch: p.branch || null, head: p.head, tree: p.tree, evidenceId: p.evidenceId || null, epoch: p.epoch, exp: p.exp, carriedFrom: p.carriedFrom || null, title: p.title || null, body: p.body || null, message: p.message || null, state: 'INTENT', receipts: {}, at: new Date().toISOString() };
    if (TEST && b.devGh) e.devGh = b.devGh;
    // Dùng permit: ghi bền TRƯỚC mọi thứ khác (đồng bộ: không xen với cancel/execute khác).
    L.consumed[p.id] = p.effectId; L.effects[e.id] = e;
    try { save(); } catch (err) { delete L.consumed[p.id]; delete L.effects[e.id]; return send({ ok: false, code: 'broker_ledger_write_failed', error: err.message }); }
    checkpoint('after_consume');
    const session = { entry: e, receiving: p.action !== 'pr_only', packFile: path.join(STORES, `${e.id}.pack`), done: false, started: p.action === 'pr_only' };
    setSession(session);
    send({ ok: true, event: 'accepted', effectId: e.id });
    if (p.action === 'pr_only') execute(session, send).catch(() => {});
    return undefined;
  }
  return send({ ok: false, code: 'bad_op' });
}
async function execute(session, send) {
  const e = session.entry; live.add(e.id);
  let store = null;
  try {
    store = newStore(e.id);
    if (e.action !== 'pr_only') {
      try { importPack(store, session.packFile, e); } catch (err) { settle(e, 'INTENT', { state: 'NOT_APPLIED', code: err.code || 'pack_mismatch', error: err.message }); return; }
    }
    if (e.action === 'merge') await runMerge(e, store); else await runPr(e, store);
  } catch (err) {
    // Lỗi ghi sổ / lỗi bất ngờ: chưa dispatch -> chưa có gì xảy ra; đã dispatch -> UNKNOWN (trong bộ nhớ; đĩa giữ DISPATCHED
    // -> khởi động lại UNKNOWN). Không bao giờ báo kết quả cuối khi chưa ghi bền.
    if (e.state === 'INTENT') { try { settle(e, 'INTENT', { state: 'NOT_APPLIED', code: err.code || 'broker_error', error: scrub(err.message) }); } catch { e.state = 'NOT_APPLIED'; e.code = 'broker_ledger_write_failed'; e.unpersisted = true; } }
    else if (e.state === 'DISPATCHED') { try { settle(e, 'DISPATCHED', { state: 'UNKNOWN', code: err.code || 'broker_error', error: scrub(err.message) }); } catch { Object.assign(e, { state: 'UNKNOWN', code: 'broker_ledger_write_failed', unpersisted: true }); } }
  } finally {
    live.delete(e.id); session.done = true;
    try { fs.rmSync(session.packFile, { force: true }); } catch { /* */ }
    if (store) { try { fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(path.join(STORES, `${e.id}.gh`), { recursive: true, force: true }); } catch { /* */ } }
    send({ ok: true, event: 'result', entry: view(e) });
  }
}

// ---------- socket ----------
try { fs.rmSync(cfg.socketPath, { force: true }); } catch { /* */ }
const old = process.umask(0o117);
const server = net.createServer(handle);
server.listen(cfg.socketPath, () => {
  process.umask(old);
  try { fs.chmodSync(cfg.socketPath, 0o660); } catch { /* */ }
  process.stdout.write(`openduet-broker: sẵn sàng (uid ${UID}, mode ${cfg.mode}${INSECURE ? ', KHÔNG TÁCH UID (dev)' : ''})\n`);
});
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(); process.exit(0); });
module.exports = {};
void os; void crypto;
