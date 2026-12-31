'use strict';
// Test hộp đen v5: chép app ra thư mục tạm, chạy server thật với CLI agent giả và gh giả, repo git thật.
// Không gọi provider LLM thật.
const { after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = process.env.OD_ROOT || path.join(__dirname, '..');
// v5.5: test dùng effect broker chế độ dev (tiến trình riêng, CÙNG UID, chỉ khi bật tường minh); đích file/local trong tmp.
// Thời hạn permit trong test là giá trị THỬ NGHIỆM, không phải mặc định (chủ hệ thống đặt; UNKNOWN).
if (!process.env.OPENDUET_BROKER_INSECURE_DEV && !process.env.OPENDUET_BROKER_SOCKET && !(process.getuid && process.getuid() === 0)) process.env.OPENDUET_BROKER_INSECURE_DEV = '1';
if (!process.env.OPENDUET_BROKER_DEV_ALLOW) process.env.OPENDUET_BROKER_DEV_ALLOW = fs.realpathSync(os.tmpdir());
if (!process.env.OPENDUET_PERMIT_TTL_MS) process.env.OPENDUET_PERMIT_TTL_MS = '600000';
// Server con dùng chung broker dev của lượt test (một dịch vụ, một sổ: khởi động lại server vẫn đối soát đúng).
function brokerEnv() {
  const out = {};
  for (const k of ['OPENDUET_BROKER_INSECURE_DEV', 'OPENDUET_BROKER_DEV_ALLOW', 'OPENDUET_PERMIT_TTL_MS', 'OPENDUET_BROKER_SOCKET', 'OPENDUET_BROKER_KEY_FILE']) if (process.env[k]) out[k] = process.env[k];
  if (process.env.OPENDUET_BROKER_INSECURE_DEV === '1') { try { require('../core/broker-client').client(); } catch { /* server sẽ tự báo */ } }
  if (process.env.OPENDUET_BROKER_DEV_DIR) out.OPENDUET_BROKER_DEV_DIR = process.env.OPENDUET_BROKER_DEV_DIR;
  return out;
}
const crypto = require('crypto');
const PIN = '424242';
const cleanups = [];
// v5.2: dọn có chờ: mỗi bước dọn là async (chờ server thoát hẳn, đóng luồng). Chạy cả khi test lỗi.
after(async () => { for (const f of cleanups.reverse()) { try { await f(); } catch { /* */ } } });

// Agent giả: nhận diện vai trò qua prompt của engine v4.8.1 (không đổi ở v5).
const FAKE = `#!${process.execPath}
const fs = require('fs'), cp = require('child_process');
let input = process.argv.slice(2).join(' ');
let done = false;
fs.appendFileSync(process.env.HOME + '/agent.log', 'ran ' + Object.keys(process.env).filter((k) => k.startsWith('OPENDUET')).join(',') + '\\n');
const go = () => {
  if (done) return; done = true;
  const has = (s) => input.includes(s);
  if (has('Planner trong')) {
    const fence = '\`\`\`';
    console.log(fence + 'json\\n' + JSON.stringify({ tasks: [{ title: 'VIEC-1', prompt: 'ghi file', role: 'coder' }] }) + '\\n' + fence);
  } else if (has('Coder agent')) {
    if (has('SLOW')) { cp.spawn('sleep', ['987654'], { stdio: 'inherit' }); return setTimeout(() => {}, 1e8); }
    if (has('IGNORETERM') || has('DESCENDANT')) {
      // Ghi pid của mọi tiến trình để test kiểm sau Dừng tất cả. IGNORETERM: bỏ qua SIGTERM (chỉ SIGKILL mới dừng được).
      const pids = process.env.HOME + '/pids';
      if (has('IGNORETERM')) process.on('SIGTERM', () => {});
      const trap = has('IGNORETERM') ? 'trap "" TERM; ' : '';
      const sh = cp.spawn('/bin/sh', ['-c', trap + 'sleep 987654 & echo $! >> "' + pids + '"; wait'], { stdio: 'inherit' });
      fs.appendFileSync(pids, process.pid + '\\n' + sh.pid + '\\n');
      return setTimeout(() => {}, 1e8);
    }
    // v5.3: tiến trình cháu tự tách nhóm (setsid) và đóng stdio; ENVCLEAR: xoá cả môi trường. Dấu vết trên host: số 98765x.
    if (has('SETSID') || has('ENVCLEAR')) {
      const inner = 'exec </dev/null >/dev/null 2>&1; sleep ' + (has('ENVCLEAR') ? '987650' : '987651');
      cp.spawn('setsid', has('ENVCLEAR') ? ['env', '-i', '/bin/sh', '-c', inner] : ['/bin/sh', '-c', inner], { stdio: 'ignore', detached: true }).unref();
      return setTimeout(() => {}, 1e8);
    }
    // v5.3: nội dung lần 2 khác độ dài lần 1. Ghi đè CÙNG độ dài ngay sau khi engine tạo worktree (cùng nhịp đồng hồ của
    // filesystem) bị getWorkDiff của engine bỏ sót (index copy làm mất bảo vệ "racy git"): lỗi engine, xem CHANGES-v5.3.
    // v5.3.1 SAMESIZE: ghi đè a.txt CÙNG độ dài ngay sau khi tạo worktree (hồi quy E1 trên engine đã sửa).
    // v5.3.2 LINGER: không sửa gì, để lại tiến trình nền (setsid) ghi dấu sau 1,5 s (hồi quy B6: phải bị diệt trước khi kiểm/xoá).
    if (has('LINGER')) { const m = /LINGER:(\\S+)/.exec(input)[1]; cp.spawn('setsid', ['/bin/sh', '-c', 'sleep 1.5; echo late > ' + JSON.stringify(m) + '; exec sleep 987659'], { stdio: 'ignore', detached: true }).unref(); console.log('coded'); return; }
    // v5.4 FIXCALC: sửa thật lỗi add với số âm trong repo thử (calc.js) và thêm test; DOCS: ghi docs.txt.
    if (has('FIXCALC')) { fs.writeFileSync('calc.js', 'module.exports.add = (a, b) => a + b;\\n'); fs.appendFileSync('test.js', "require('assert').strictEqual(require('./calc').add(-2, -3), -5);\\n"); console.log('coded'); process.exit(0); }
    if (has('DOCS')) { fs.writeFileSync('docs.txt', 'docs\\n'); console.log('coded'); process.exit(0); }
    if (has('SAMESIZE')) fs.writeFileSync('a.txt', 'b\\n');
    else fs.writeFileSync('new.txt', 'NEW ' + (has('LAN-2') ? 'LAN-2 (lan 2)' : 'LAN-1') + '\\n');
    console.log('coded');
  } else if (has('Chỉ trả lời câu hỏi')) console.log('TRA-LOI ' + (has('PR #7') ? 'PR7' : ''));
  // v5.4: reviewer trả kết luận có cấu trúc. REJECTME -> REJECT; UNSURE -> không có dòng VERDICT (UNKNOWN).
  // v5.4.4 REVIEWWRITE: reviewer thử ghi vào thư mục đang review (phải lỗi: snapshot chỉ đọc), in kết quả rồi kết luận.
  else if (has('Code Reviewer') && has('REVIEWWRITE')) { let r; try { fs.writeFileSync('rv.txt', 'x'); r = 'WROTE'; } catch (e) { r = e.code; } console.log('RVW:' + r + ' CWD:' + process.cwd()); console.log('VERDICT: ACCEPT'); }
  else if (has('Code Reviewer')) console.log(has('REJECTME') ? 'Thiếu xử lý lỗi.\\nVERDICT: REJECT' : has('UNSURE') ? 'REVIEW-OK' : 'REVIEW-OK\\nVERDICT: ACCEPT');
  process.exit(0);
};
// v5.3: chỉ dùng mốc dự phòng 700 ms khi chưa nhận byte stdin nào; đang nhận dở thì chờ 'end' (tránh đọc prompt thiếu khi máy chậm).
let got = false;
process.stdin.on('data', (d) => { got = true; input += d; }).on('end', go);
setTimeout(() => { if (!got) go(); }, 700);
`;
// gh giả: một PR của bạn có check lỗi; không PR nào chờ review.
const FAKE_GH = `#!/bin/sh
case "$*" in
  *review-requested*) echo '[]';;
  *"pr list"*) echo '[{"number":7,"title":"t","headRefOid":"abc123","statusCheckRollup":[{"name":"ci","conclusion":"FAILURE"},{"name":"lint","conclusion":"SUCCESS"}]}]';;
  *) echo "gh giả: lệnh lạ $*" >&2; exit 1;;
esac
`;

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tmp = (p) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); cleanups.push(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
function makeRepo(parent) {
  const d = parent ? fs.realpathSync(fs.mkdtempSync(path.join(parent, 'repo-'))) : tmp('od5-repo-');
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.email', 't@t'); git(d, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'init');
  return d;
}
const worktreeOf = (repo) => git(repo, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice(9)).find((p) => p !== repo);
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(80); }
  throw new Error(`Hết giờ chờ: ${typeof what === 'function' ? what() : what}`);
}

// binOutside: agent/gh giả nằm NGOÀI thư mục app (hồ sơ strict chỉ cho mount chỉ-đọc ngoài app). cgroup: thư mục cgroup v2
// riêng để server khởi động trong đó (thử xác nhận Dừng tất cả theo cgroup).
// openToSandboxUid (v5.3.1, chỉ cho test root + hạ UID): thư mục app/bin đọc được bởi tài khoản sandbox.
async function boot({ env = {}, dir, expectExit = false, binOutside = false, cgroup = null, pathPrefix = '', openToSandboxUid = false, launchPrefix = null, port: fixedPort = null, beforeSpawn = null } = {}) {
  let bin;
  if (!dir) {
    dir = path.join(tmp('od5-app-'), 'app');
    fs.cpSync(ROOT, dir, { recursive: true, filter: (s) => !/[\\/](data|\.git|node_modules)$/.test(s) });
    bin = typeof binOutside === 'string' ? binOutside : binOutside ? tmp('od5-bin-') : path.join(dir, 'fakebin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'claude'), FAKE, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
    if (openToSandboxUid) for (const d of [path.dirname(dir), bin, path.dirname(bin)]) if (d !== os.tmpdir()) fs.chmodSync(d, 0o755);
  } else bin = typeof binOutside === 'string' ? binOutside : path.join(dir, 'fakebin');
  const home = path.join(path.dirname(dir), 'home'); fs.mkdirSync(home, { recursive: true });
  if (openToSandboxUid) fs.chownSync(home, openToSandboxUid, openToSandboxUid); // HOME của agent thuộc tài khoản sandbox
  if (beforeSpawn) beforeSpawn(dir); // WR0-R6: explicit one-time provisioning of the workroom DB before the server starts
  const port = fixedPort || await freePort(); // WR0: restart on the same port (subscribers reconnect)
  // launchPrefix (v5.3.2, chỉ cho test giả lập dịch vụ): lệnh bọc ngoài server (vd bwrap mount namespace + setpriv).
  const [file, argv] = launchPrefix ? [launchPrefix[0], [...launchPrefix.slice(1), process.execPath, 'server.js']] : cgroup ? ['/bin/sh', ['-c', `echo $$ > ${JSON.stringify(path.join(cgroup, 'cgroup.procs'))} && exec ${JSON.stringify(process.execPath)} server.js`]] : [process.execPath, ['server.js']];
  const child = spawn(file, argv, { cwd: dir, env: { PATH: `${pathPrefix ? `${pathPrefix}:` : ''}${bin}:/usr/bin:/bin`, HOME: home, GIT_CONFIG_NOSYSTEM: '1', PORT: String(port), HOST: '127.0.0.1', OPENDUET_PIN: PIN, OPENDUET_ENV: 'development', ...brokerEnv(), ...env } });
  const s = { dir, port, log: '', cookie: '', home, exitCode: null, bin };
  child.stdout.on('data', (d) => (s.log += d)); child.stderr.on('data', (d) => (s.log += d));
  const gone = new Promise((r) => child.on('close', (code) => { s.exitCode = code; r(code); }));
  s.hardKill = () => { try { child.kill('SIGKILL'); } catch { /* đã thoát */ } }; // v5.3.2: cho hạn mức thời gian cứng
  // Dừng server và CHỜ: SIGTERM (server tự dừng tiến trình agent của nó), quá hạn thì SIGKILL; rồi đóng luồng stdio.
  s.kill = async () => {
    if (s.exitCode === null && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      if (await Promise.race([gone.then(() => true), sleep(8000).then(() => false)]) === false) child.kill('SIGKILL');
    }
    await gone;
    child.stdout.destroy(); child.stderr.destroy();
  };
  cleanups.push(() => s.kill());
  if (expectExit) { await Promise.race([gone, sleep(8000)]); await s.kill(); return s; }
  // Lệnh ghi tự mang Idempotency-Key ngẫu nhiên, trừ khi test truyền khoá riêng hoặc null (để thử thiếu khoá).
  s.req = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const h = { ...(s.cookie ? { cookie: s.cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers };
    if (method !== 'GET' && !['/api/login', '/api/logout'].includes(url) && !('idempotency-key' in headers)) h['idempotency-key'] = crypto.randomBytes(12).toString('hex');
    for (const k of Object.keys(h)) if (h[k] === null || h[k] === undefined) delete h[k];
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: h, agent: false }, (res) => {
      const b = []; res.on('data', (d) => b.push(d)).on('end', () => { const text = Buffer.concat(b).toString(); let json; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, text, json, headers: res.headers }); });
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  await until(async () => (await s.req('GET', '/api/status').catch(() => null))?.status === 200, () => `server lên\n${s.log}`);
  const login = await s.req('POST', '/api/login', { pin: PIN });
  s.loginStatus = login.status;
  if (login.status === 200) s.cookie = login.headers['set-cookie'][0].split(';')[0];
  s.state = async () => (await s.req('GET', '/api/state')).json;
  // v5.4.3: merge/PR cần bằng chứng test thật; repo thử mặc định có lệnh test tầm thường (truyền testCmd: '' để bỏ).
  s.repo = async (o) => { const r = await s.req('POST', '/api/repos', { name: 'r', trust: 'trusted', testCmd: 'true', ...o }); assert.equal(r.status, 201, r.text); return r.json; };
  s.say = async (text, headers) => s.req('POST', '/api/chat', { text }, headers);
  s.task = async (id) => (await s.state()).tasks.find((t) => t.id === id);
  // v5.3: báo lỗi kèm trạng thái hiện tại của việc (để điều tra test chập chờn).
  let lastSeen = null;
  s.wait = (id, states) => until(async () => { const t = await s.task(id); lastSeen = t; return t && states.includes(t.state) ? t : null; }, () => `task ${id} -> ${states}; hiện: ${JSON.stringify(lastSeen && { state: lastSeen.state, blocked: lastSeen.blocked, q: lastSeen.question?.kind, steps: lastSeen.steps?.map((x) => `${x.title}:${x.status}`), updates: lastSeen.updates?.slice(-4) })}`);
  s.answer = (t, choice, note, qid) => s.req('POST', `/api/tasks/${t.id}/answer`, { questionId: qid ?? t.question.id, choice, note });
  return s;
}
const OPT = { timeout: 60000 };
// v5.3: tìm tiến trình trên host theo dấu vết trong dòng lệnh (pid ghi từ trong sandbox là pid của namespace, không dùng được).
function procsMatching(...markers) {
  const out = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    try {
      if (fs.readFileSync(`/proc/${d}/stat`, 'utf8').split(') ')[1][0] === 'Z') continue;
      const cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' ');
      if (markers.some((m) => cmd.includes(m))) out.push(Number(d));
    } catch { /* đã thoát */ }
  }
  return out;
}
const procGone = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] === 'Z'; } catch { return true; } };
module.exports = { ROOT, PIN, FAKE, FAKE_GH, git, tmp, makeRepo, worktreeOf, freePort, sleep, until, boot, OPT, cleanups, procGone, procsMatching };
