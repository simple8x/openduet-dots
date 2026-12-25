'use strict';
// Test hộp đen: chép dự án ra thư mục tạm, chạy server thật với CLI giả, repo git thật.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ROOT = process.env.OD_ROOT || path.join(__dirname, '..');
const PIN = '424242';
const cleanups = [];
after(() => { for (const f of cleanups.reverse()) { try { f(); } catch (_) {} } });

const FAKE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), cp = require('child_process');
let input = process.argv.slice(2).join(' ');
const go = () => {
  const has = (s) => input.includes(s);
  if (has('trưởng nhóm nghiên cứu')) {
    if (!has('phát hiện của các nhánh') || (has('DUY NHẤT JSON các nhánh') && has('HAIVONG'))) {
      const n = has('phát hiện của các nhánh') ? ['C'] : ['A', 'B'];
      const ts = has('TITLESECRET') ? ' api_key=sk-proj-' + 'T'.repeat(30) + ' Authorization: Bearer ghp_' + 'B'.repeat(36) + ' password: hunter3pw' : '';
      console.log(JSON.stringify({ tasks: n.map((x) => ({ title: 'NHANH-' + x + ts, prompt: 'viec ' + x + (has('LOINHANH') && x === 'B' ? ' BRANCHFAIL' : '') })) }));
    } else console.log('BAO-CAO ' + ['A', 'B', 'C'].filter((x) => has('KQ-' + x)).join('+'));
  } else if (has('một nhánh trong nhóm')) {
    if (has('BRANCHFAIL')) process.exit(1);
    const x = (/viec ([ABC])/.exec(input) || [])[1];
    fs.appendFileSync(process.env.HOME + '/research.log', 'start ' + process.cwd() + ' ' + process.argv.slice(2).join(' ') + '\\n');
    return setTimeout(() => { fs.appendFileSync(process.env.HOME + '/research.log', 'end\\n'); console.log('KQ-' + x); process.exit(0); }, 500);
  } else if (has('Planner trong')) {
    if (has('PLANFAIL')) { console.error('not logged in'); process.exit(1); }
    console.error(input); // codex in lại prompt ra stderr
    const fence = '\`\`\`';
    console.log(fence + 'json\\n' + JSON.stringify({ tasks: [
      { title: 'REAL-TASK', prompt: 'dung ' + fence + 'js x' + fence, role: 'coder' },
      { title: 'REVIEW-TASK', prompt: 'x', role: 'reviewer' }] }) + '\\n' + fence);
  } else if (has('Coder agent')) {
    if (has('SLOW')) { cp.spawn('sleep', ['987654'], { stdio: 'inherit' }); return setTimeout(() => {}, 1e8); }
    if (!has('NOCHANGE')) fs.writeFileSync('new.txt', 'NEW-CONTENT cwd=' + process.cwd() + (has('GHI-CHU') ? ' FIXED' : '') + '\\n');
    if (has('CONFLICT')) fs.writeFileSync('a.txt', 'from agent\\n');
    if (has('CONFLICT') === false && has('SELFCOMMIT')) { cp.execSync('git add -A && git commit -qm self'); fs.writeFileSync('second.txt', 'SECOND\\n'); }
    console.log('coded');
  } else if (has('Chỉ trả lời câu hỏi')) console.log('TRA-LOI' + (has('ĐÁP: TRA-LOI') ? '-NHO' : ''));
  else if (has('Code Reviewer')) console.log(has('NEW-CONTENT') ? 'REVIEW-SAW-NEW' : 'REVIEW-BLIND');
  process.exit(0);
};
process.stdin.on('data', (d) => (input += d)).on('end', go);
setTimeout(go, 700); // bản gốc không đóng stdin
`;

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tmp = (p) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); cleanups.push(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

function makeRepo() {
  const d = tmp('od-repo-');
  git(d, 'init', '-q', '-b', 'main');
  git(d, 'config', 'user.email', 't@t'); git(d, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(d, 'sub'));
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n'); fs.writeFileSync(path.join(d, 'sub', 'b.txt'), 'b\n');
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'init');
  return d;
}
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function boot({ env = {}, dir, pin = PIN } = {}) {
  if (!dir) {
    dir = path.join(tmp('od-app-'), 'app');
    fs.cpSync(ROOT, dir, { recursive: true, filter: (s) => !/[\\/](data|\.git|node_modules)$/.test(s) });
    fs.mkdirSync(path.join(dir, 'fakebin'));
    fs.writeFileSync(path.join(dir, 'fakebin', 'claude'), FAKE, { mode: 0o755 });
  }
  const home = path.join(path.dirname(dir), 'home'); fs.mkdirSync(home, { recursive: true });
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: { PATH: `${path.join(dir, 'fakebin')}:/usr/bin:/bin`, HOME: home, GIT_CONFIG_NOSYSTEM: '1', PORT: String(port), HOST: '127.0.0.1', OPENDUET_PIN: pin, ...env },
  });
  const s = { dir, home, port, child, log: '', exited: false, cookie: '' };
  child.stdout.on('data', (d) => (s.log += d)); child.stderr.on('data', (d) => (s.log += d));
  const gone = new Promise((r) => child.on('exit', () => { s.exited = true; r(); }));
  s.kill = async (sig = 'SIGTERM') => { child.kill(sig); await gone; };
  cleanups.push(() => child.kill('SIGKILL'));
  s.req = (method, url, body, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: url, headers: { ...(s.cookie ? { cookie: s.cookie } : {}), ...headers } }, (res) => {
      const b = []; res.on('data', (d) => b.push(d)).on('end', () => {
        const text = Buffer.concat(b).toString(); let json; try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, text, json, headers: res.headers });
      });
    });
    r.on('error', reject);
    if (Array.isArray(body)) { (async () => { for (const c of body) { r.write(c); await sleep(60); } r.end(); })(); }
    else r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  await until(async () => (await s.req('GET', '/api/status').catch(() => null))?.status === 200, 'server lên');
  const login = await s.req('POST', '/api/login', { pin });
  if (login.status === 200) s.cookie = login.headers['set-cookie'][0].split(';')[0];
  s.login = login.status;
  s.state = async () => (await s.req('GET', '/api/state')).json;
  s.channel = async (o) => (await s.req('POST', '/api/dots', { name: 'c', autonomyMode: 'full_auto', ...o })).json;
  s.say = (ch, text) => s.req('POST', `/api/dots/${ch.id}/messages`, { text });
  s.run = async (ch, want, ms) => { let run; await until(async () => { run = (await s.state()).runs.filter((r) => r.channelId === ch.id).pop(); return run && want.includes(run.status); }, () => `run -> ${want} (đang ${run?.status} ${run?.summary})`, ms); return run; };
  s.act = (run, a) => s.req('POST', `/api/runs/${run.id}/${a}`);
  return s;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, ms = 9000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await sleep(80); }
  throw new Error('Hết giờ chờ: ' + (typeof what === 'function' ? what() : what));
}
const END = ['await_merge', 'done', 'failed'];
const T = { timeout: 40000 };

test('luồng chính: plan thật, reviewer thấy file mới, merge xong', T, async () => {
  const s = await boot(); const repo = makeRepo();
  const ch = await s.channel({ cwd: repo, testCmd: 'test -f new.txt' });
  await s.say(ch, 'lam viec');
  const run = await s.run(ch, END);
  assert.equal(run.status, 'await_merge');
  assert.ok(run.steps.some((x) => x.title === 'REAL-TASK'), 'phải lấy JSON thật, không lấy JSON mẫu trong prompt');
  assert.ok(run.steps.every((x) => x.status === 'done'), 'không còn bước treo waiting');
  assert.match(run.summary, /REVIEW-SAW-NEW/);
  assert.equal(git(repo, 'status', '--porcelain'), '', 'worktree không được làm bẩn repo');
  assert.equal((await s.act(run, 'merge')).status, 200);
  assert.ok(fs.existsSync(path.join(repo, 'new.txt')));
  assert.equal((await s.act(run, 'stop')).status, 409, 'không dừng được run đã merge');
});

test('merge không được mất code khi commit lỗi', T, async () => {
  const s = await boot(); const repo = makeRepo();
  fs.writeFileSync(path.join(repo, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const ch = await s.channel({ cwd: repo });
  await s.say(ch, 'lam viec');
  const run = await s.run(ch, END);
  const r = await s.act(run, 'merge');
  assert.notEqual(r.status, 200);
  assert.ok(fs.existsSync(path.join(run.worktreePath, 'new.txt')), 'code của agent đã bị xoá');
});

test('merge xung đột: huỷ sạch, giữ nhánh; sai nhánh: từ chối', T, async () => {
  const s = await boot(); const repo = makeRepo();
  const ch = await s.channel({ cwd: repo });
  await s.say(ch, 'CONFLICT');
  const run = await s.run(ch, END);
  git(repo, 'checkout', '-qb', 'other');
  assert.notEqual((await s.act(run, 'merge')).status, 200, 'đang ở nhánh khác');
  git(repo, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'from human\n'); git(repo, 'commit', '-qam', 'h');
  assert.notEqual((await s.act(run, 'merge')).status, 200);
  assert.equal(git(repo, 'status', '--porcelain'), '', 'repo kẹt giữa merge');
  assert.ok(git(repo, 'branch', '--list', run.branchName));
});

test('agent tự commit rồi sửa tiếp: diff phải đủ cả hai', T, async () => {
  const s = await boot(); const repo = makeRepo();
  const ch = await s.channel({ cwd: repo });
  await s.say(ch, 'SELFCOMMIT');
  const run = await s.run(ch, END);
  assert.match(run.diffStat, /new\.txt/); assert.match(run.diffStat, /second\.txt/);
});

test('cwd là thư mục con: agent chạy đúng thư mục con của worktree', T, async () => {
  const s = await boot(); const repo = makeRepo();
  const ch = await s.channel({ cwd: path.join(repo, 'sub'), testCmd: 'test -f b.txt' });
  await s.say(ch, 'lam viec');
  assert.equal((await s.run(ch, END)).status, 'await_merge');
});

test('test chết vì signal phải là FAIL', T, async () => {
  const s = await boot(); const repo = makeRepo();
  const ch = await s.channel({ cwd: repo, testCmd: 'kill -9 $$', maxRetries: 0 });
  await s.say(ch, 'lam viec');
  assert.equal((await s.run(ch, END)).status, 'failed');
});

test('planner lỗi, không đổi file, repo chưa có commit', T, async () => {
  const s = await boot(); const repo = makeRepo();
  const a = await s.channel({ cwd: repo }); await s.say(a, 'PLANFAIL');
  assert.equal((await s.run(a, END)).status, 'failed');
  const b = await s.channel({ cwd: repo }); await s.say(b, 'NOCHANGE');
  assert.equal((await s.run(b, END)).status, 'done');
  const empty = tmp('od-empty-'); git(empty, 'init', '-q');
  const c = await s.channel({ cwd: empty }); await s.say(c, 'lam viec');
  assert.equal((await s.run(c, END)).status, 'failed');
  assert.ok(!fs.existsSync(path.join(empty, 'new.txt')), 'không được lặng lẽ sửa thẳng repo gốc');
});

test('đường dẫn repo sai không được rơi về thư mục server', T, async () => {
  const s = await boot(); const repo = makeRepo();
  assert.equal((await s.req('POST', '/api/dots', { name: 'x', cwd: '/khong/co' })).status, 400);
  const ch = await s.channel({ cwd: repo }); fs.rmSync(repo, { recursive: true });
  await s.say(ch, 'lam viec'); await sleep(2500);
  assert.ok(!fs.existsSync(path.join(s.dir, 'new.txt')));
});

const alive = () => { try { return execFileSync('pgrep', ['-fc', 'sleep 987654'], { encoding: 'utf8' }).trim() !== '0'; } catch { return false; } };
test('Dừng / tắt server phải diệt cả tiến trình con; khởi động lại không kẹt run', T, async () => {
  const s = await boot(); const repo = makeRepo();
  cleanups.push(() => execFileSync('pkill', ['-f', 'sleep 987654']));
  const ch = await s.channel({ cwd: repo });
  await s.say(ch, 'SLOW'); await until(alive, 'con chạy');
  await s.act(await s.run(ch, ['running']), 'stop');
  await until(() => !alive(), 'tiến trình con bị diệt', 8000);
  assert.equal((await s.run(ch, ['stopped'])).status, 'stopped');
  await s.say(ch, 'SLOW'); await until(alive, 'con chạy');
  await s.kill(); await until(() => !alive(), 'tắt server diệt con', 8000);
  const s2 = await boot({ dir: s.dir });
  assert.ok((await s2.state()).runs.every((r) => !['running', 'planning'].includes(r.status)));
  s2.cookie = s.cookie;
  assert.equal((await s2.req('GET', '/api/state')).status, 200, 'phiên phải sống qua restart');
  await s2.kill('SIGKILL');
});

test('request dị dạng không làm sập server', T, async () => {
  const s = await boot();
  await s.req('GET', '//').catch(() => {});
  await s.req('GET', '/api/state', undefined, { cookie: 'od_session=%E0%A4%A' }).catch(() => {});
  await sleep(200);
  assert.equal(s.exited, false, s.log.slice(-400));
  assert.equal((await s.req('GET', '/api/khong-co')).status, 404);
});

test('không vào được nếu thiếu PIN, kể cả qua reverse proxy trên loopback', T, async () => {
  const s = await boot(); s.cookie = '';
  assert.equal((await s.req('GET', '/api/state')).status, 401);
  assert.equal((await s.req('GET', '/api/state', undefined, { authorization: `Bearer ${PIN}` })).status, 200);
  const t = await boot({ env: { OPENDUET_TRUST_LOCAL: '1' } }); t.cookie = '';
  assert.equal((await t.req('GET', '/api/state')).status, 200);
  for (const h of [{ host: 'evil.com' }, { origin: 'http://evil.com' }, { 'x-forwarded-for': '1.2.3.4' }]) assert.equal((await t.req('GET', '/api/state', undefined, h)).status, 401, JSON.stringify(h));
});

test('giới hạn đăng nhập sai; OPENDUET_PIN luôn có hiệu lực và thu hồi phiên cũ', T, async () => {
  const s = await boot({ env: { OPENDUET_LOGIN_MAX_FAILS: '3', OPENDUET_LOGIN_LOCK_SEC: '60' } });
  for (let i = 0; i < 3; i++) assert.equal((await s.req('POST', '/api/login', { pin: '1' })).status, 401);
  assert.equal((await s.req('POST', '/api/login', { pin: PIN })).status, 429);
  assert.equal((await s.req('GET', '/api/state', undefined, { cookie: '', authorization: `Bearer ${PIN}` })).status, 401);
  await s.kill('SIGKILL');
  const s2 = await boot({ dir: s.dir, pin: '777777' });
  assert.equal(s2.login, 200);
  s2.cookie = s.cookie; assert.equal((await s2.req('GET', '/api/state')).status, 401);
});

test('UTF-8 bị cắt giữa chunk; state.json hỏng được sao lưu', T, async () => {
  const s = await boot(); const repo = makeRepo(); const ch = await s.channel({ cwd: repo });
  const buf = Buffer.from(JSON.stringify({ text: '/mem sửa lỗi' })); const cut = buf.indexOf(Buffer.from('ử')) + 1;
  await s.req('POST', `/api/dots/${ch.id}/messages`, [buf.subarray(0, cut), buf.subarray(cut)]);
  assert.match((await s.req('GET', `/api/dots/${ch.id}/memory`)).json.content, /sửa lỗi/);
  await s.kill('SIGKILL');
  fs.writeFileSync(path.join(s.dir, 'data/state.json'), '{"channels": [HONG');
  await boot({ dir: s.dir });
  assert.ok(fs.readdirSync(path.join(s.dir, 'data')).some((f) => f.startsWith('state.json.') && fs.readFileSync(path.join(s.dir, 'data', f), 'utf8').includes('HONG')));
});

test('xoá kênh còn nhánh chờ merge bị chặn', T, async () => {
  const s = await boot(); const repo = makeRepo(); const ch = await s.channel({ cwd: repo });
  await s.say(ch, 'lam viec'); const run = await s.run(ch, END);
  assert.equal((await s.req('DELETE', `/api/dots/${ch.id}`)).status, 409);
  await s.act(run, 'discard');
  assert.equal(git(repo, 'branch', '--list', run.branchName), '');
  assert.equal((await s.req('DELETE', `/api/dots/${ch.id}`)).status, 200);
});

test('lịch nền: không chạy chồng, browse thiếu URL bị từ chối, persona tới được agent', T, async () => {
  const s = await boot(); const repo = makeRepo(); const ch = await s.channel({ cwd: repo });
  const mk = (o) => s.req('POST', '/api/routines', { dotId: ch.id, title: 'lich', intervalMinutes: 60, ...o });
  assert.equal((await mk({ type: 'browse', target: '' })).status, 400);
  assert.equal((await mk({ type: 'pipeline', dotId: 'khong-co' })).status, 404);
  const rt = (await mk({ type: 'pipeline', target: 'lam viec' })).json;
  await s.req('POST', `/api/routines/${rt.id}/run_now`);
  const run = await s.run(ch, END); assert.equal(run.status, 'await_merge');
  assert.equal((await s.req('POST', `/api/routines/${rt.id}/run_now`)).status, 409);
  assert.equal((await s.state()).runs.length, 1);
  await s.act(run, 'merge');
  assert.equal((await s.req('POST', `/api/routines/${rt.id}/run_now`)).status, 200);
  const p = await s.channel({ cwd: repo, persona: 'PLANFAIL' }); await s.say(p, 'lam viec');
  assert.equal((await s.run(p, END)).status, 'failed');
});

let pw = null; try { pw = require('playwright'); } catch (_) {}
const CHROME = process.env.OPENDUET_BROWSER_PATH;
test('trình duyệt Dot: chạy song song, không lộ mật khẩu, lỗi có trạng thái, dọn phiên', { ...T, skip: !(pw && CHROME) && 'cần Playwright và OPENDUET_BROWSER_PATH' }, async () => {
  const site = http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end(`<title>P${q.url}</title><input id=a><a id=l target=_blank href="/new">x</a>`); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r)); cleanups.push(() => site.close());
  const base = `127.0.0.1:${site.address().port}`;
  const s = await boot({ env: { NODE_PATH: process.env.NODE_PATH, OPENDUET_BROWSER_PATH: CHROME } });
  const d = await s.channel({ cwd: s.dir }); const br = (a, b, id = d.id) => s.req('POST', `/api/dots/${id}/browser/${a}`, b);
  const [x, y] = await Promise.all([br('navigate', { url: `${base}/1` }), br('navigate', { url: `${base}/2` }, 'browser-dot')]);
  assert.equal(x.json.title, 'P/1', x.text); assert.equal(y.json.title, 'P/2', y.text);
  assert.equal((await br('fill', { selector: '#a', value: 'ok' })).status, 200);
  const bad = await br('fill', { selector: '#khong-co', value: 'BI-MAT' });
  assert.equal(bad.status, 422); assert.doesNotMatch(bad.text + s.log, /BI-MAT/);
  assert.equal((await s.req('GET', `/api/dots/${d.id}/browser`)).json.status, 'ERROR');
  assert.equal((await br('click', { selector: '#l' })).json.title, 'P/new');
  assert.equal((await br('refresh')).json.status, 'READY');
  assert.equal((await br('navigate', { url: 'http://' })).status, 422);
  assert.equal((await s.req('DELETE', `/api/dots/${d.id}`)).status, 200);
  assert.equal((await s.req('GET', `/api/dots/${d.id}/browser`)).status, 404);
  await s.kill(); assert.equal(s.exited, true);
});

// ---------- Gọi thẳng API ----------
const KEY = 'sk-test-SECRET-0123456789abcd';
async function fakeProvider() {
  const seen = []; let fail429 = 1;
  const srv = http.createServer((q, r) => {
    let raw = ''; q.on('data', (d) => (raw += d)).on('end', () => {
      const send = (code, o, h = {}) => { r.writeHead(code, { 'content-type': 'application/json', ...h }); r.end(JSON.stringify(o)); };
      const key = q.headers['x-api-key'] || (q.headers.authorization || '').replace('Bearer ', '');
      if (key !== KEY) return send(401, { error: { message: `bad key ${key}` } });
      if (q.method === 'GET') return send(200, q.url.includes('/models/') ? { id: 'm1', max_tokens: 777 } : { data: [{ id: 'models/m1' }, { id: 'm2' }] });
      const b = JSON.parse(raw); seen.push(b);
      if (raw.includes('HANG')) return;
      if (fail429-- > 0) return send(429, { error: { message: 'slow down' } }, { 'retry-after': '1' });
      const kind = q.url.split('/').pop();
      const items = b.input || b.messages;
      const results = kind === 'responses' ? items.filter((i) => i.type === 'function_call_output').map((i) => i.output)
        : kind === 'messages' ? items.flatMap((m) => Array.isArray(m.content) ? m.content.filter((c) => c.type === 'tool_result').map((c) => c.content) : [])
          : items.filter((m) => m.role === 'tool').map((m) => m.content);
      let text = 'ok'; let calls = [];
      if (raw.includes('LOOP')) calls = [['list_files', { contains: String(results.length) }]];
      else if (raw.includes('STUCK')) calls = [['list_files', {}]];
      else if (raw.includes('Planner trong')) text = '{"tasks":[{"title":"REAL-TASK","prompt":"p"}]}';
      else if (raw.includes('Coder agent') && !results.length) {
        calls = [['write_file', { path: 'new.txt', content: 'NEW-CONTENT Tiếng Việt' }], ['edit_file', { path: 'a.txt', old_text: 'a', new_text: '$& b' }],
          ['read_file', { path: '../../../a.txt' }], ['write_file', { path: '.git/hooks/x', content: 'x' }], ['read_file', { path: '.env' }], ['read_file', { path: 'out' }], ['read_file', { path: 'ignored.log' }], ['read_file', { path: 'a.txt' }]];
      } else if (raw.includes('Code Reviewer')) text = raw.includes('NEW-CONTENT') ? 'REVIEW-SAW-NEW' : 'REVIEW-BLIND';
      if (results.length) srv.results = results;
      if (kind === 'responses') {
        return send(200, { status: 'completed', usage: { input_tokens: 10, output_tokens: 5 }, output: [{ type: 'reasoning', id: 'rs', encrypted_content: 'SIGNATURE' }, ...(calls.length ? calls.map(([name, a], i) => ({ type: 'function_call', call_id: `c${i}`, name, arguments: JSON.stringify(a) })) : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }])] });
      }
      if (kind === 'completions') {
        return send(200, { usage: { prompt_tokens: 10, completion_tokens: 5 }, choices: [{ finish_reason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: calls.length ? null : text, ...(calls.length ? { tool_calls: calls.map(([name, a], i) => ({ id: `c${i}`, type: 'function', extra_content: { google: { thought_signature: 'SIGNATURE' } }, function: { name, arguments: JSON.stringify(a) } })) } : {}) } }] });
      }
      const ev = [{ type: 'message_start', message: { usage: { input_tokens: 4, cache_read_input_tokens: 6, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIGNATURE' } }];
      if (calls.length) calls.forEach(([name, a], i) => { const j = JSON.stringify(a); ev.push({ type: 'content_block_start', index: i + 1, content_block: { type: 'tool_use', id: `c${i}`, name, input: {} } }, ...[j.slice(0, 5), j.slice(5)].map((p) => ({ type: 'content_block_delta', index: i + 1, delta: { type: 'input_json_delta', partial_json: p } }))); });
      else ev.push({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text } });
      ev.push({ type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } }, { type: 'message_stop' });
      r.writeHead(200, { 'content-type': 'text/event-stream' });
      const buf = Buffer.from(ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('')); const cut = buf.indexOf(Buffer.from('ế')) + 1 || 50;
      r.write(buf.subarray(0, cut)); setTimeout(() => r.end(buf.subarray(cut)), 30);
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok)); cleanups.push(() => { srv.closeAllConnections(); srv.close(); });
  return { srv, seen, base: `http://127.0.0.1:${srv.address().port}/v1` };
}
async function apiDot(s, fake, repo, provider = 'openai', extra = {}) {
  const conn = (await s.req('POST', '/api/connections', { provider, key: KEY, baseUrl: fake.base })).json;
  const ch = await s.channel({ cwd: repo, ...extra }); const ref = `api:${conn.id}`;
  const cfg = { roles: { planner: ref, coder: ref, reviewer: ref }, models: { planner: 'm1', coder: 'm1', reviewer: 'm1' }, apiMaxTurns: 6 };
  return { conn, ch, ref, cfg, patch: (o) => s.req('PATCH', `/api/dots/${ch.id}`, { ...cfg, ...o }) };
}

for (const provider of ['openai', 'anthropic', 'gemini', 'openrouter', 'ollama']) {
  test(`API ${provider}: trọn pipeline, tool bị giới hạn trong repo, thử lại khi 429, giữ chữ ký`, T, async () => {
    const fake = await fakeProvider(); const s = await boot(); const repo = makeRepo();
    fs.symlinkSync('/etc/hostname', path.join(repo, 'out')); fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\n');
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'x');
    const d = await apiDot(s, fake, repo, provider, { testCmd: 'test -f new.txt' });
    assert.deepEqual((await s.req('GET', `/api/connections/${d.conn.id}/models`)).json.models, ['m1', 'm2']);
    assert.equal((await d.patch()).status, 200);
    await s.say(d.ch, 'lam viec'); const run = await s.run(d.ch, END, 15000);
    assert.equal(run.status, 'await_merge', run.summary);
    assert.ok(run.steps.some((x) => x.title === 'REAL-TASK')); assert.match(run.summary, /REVIEW-SAW-NEW/);
    assert.equal(fs.readFileSync(path.join(run.worktreePath, 'new.txt'), 'utf8'), 'NEW-CONTENT Tiếng Việt');
    const res = fake.srv.results; assert.equal(res.length, 8);
    for (let i = 2; i <= 6; i++) assert.match(res[i], /Không được phép/, `tool ${i}: ${res[i]}`);
    assert.equal(res[7].trim(), '$& b');
    assert.ok(fake.seen.some((b) => JSON.stringify(b.input || b.messages).includes('SIGNATURE')) );
    assert.equal(run.steps.find((x) => x.role === 'coder').usage.input, 20);
    if (provider === 'anthropic') assert.ok(fake.seen.every((b) => b.max_tokens === 777));
    assert.equal((await s.act(run, 'merge')).status, 200);
    assert.ok(!JSON.stringify(await s.state()).includes(KEY));
    assert.ok(!fs.readFileSync(path.join(s.dir, 'data/state.json'), 'utf8').includes(KEY)); assert.ok(!s.log.includes(KEY));
    assert.equal(fs.statSync(path.join(s.dir, 'data/api-keys.json')).mode & 0o777, 0o600);
  });
}

test('API: kiểm tra cấu hình, trần lượt gọi, Dừng, key sai không lộ, key đang dùng không xoá được', T, async () => {
  const fake = await fakeProvider(); const s = await boot(); const repo = makeRepo(); const d = await apiDot(s, fake, repo);
  assert.equal((await d.patch({ apiMaxTurns: null })).status, 400);
  assert.equal((await d.patch({ models: { planner: 'm1', coder: '', reviewer: 'm1' } })).status, 400);
  assert.equal((await d.patch({ roles: { ...d.cfg.roles, coder: 'api:khong-co' } })).status, 400);
  assert.equal((await s.req('POST', '/api/connections', { provider: 'openai', key: KEY, baseUrl: 'http://evil.com/v1' })).status, 400);
  assert.equal((await s.req('POST', '/api/connections', { provider: 'openai' })).status, 400);
  assert.equal((await s.req('POST', '/api/connections', { provider: '__proto__', key: KEY })).status, 400);
  await d.patch();
  assert.equal((await s.req('DELETE', `/api/connections/${d.conn.id}`)).status, 409);
  await s.say(d.ch, 'LOOP'); assert.equal((await s.run(d.ch, END)).status, 'failed'); assert.equal(fake.seen.length, 6);
  await s.say(d.ch, 'HANG'); await until(() => fake.seen.length === 7, 'gọi API');
  await s.act(await s.run(d.ch, ['planning']), 'stop');
  await until(async () => (await s.state()).runs.at(-1).steps[0].finishedAt, 'bước dừng thật');
  const wrong = 'sk-wrong-SECRET-999999999';
  await s.req('PATCH', `/api/connections/${d.conn.id}`, { key: wrong });
  const bad = await s.req('GET', `/api/connections/${d.conn.id}/models`);
  assert.equal(bad.status, 422); assert.match(bad.text, /401/); assert.ok(!bad.text.includes(wrong));
  await d.patch({ roles: { planner: 'auto', coder: 'auto', reviewer: 'auto' } });
  assert.equal((await s.req('DELETE', `/api/connections/${d.conn.id}`)).status, 200);
});

test('chạy tiếp: giữ kế hoạch và nhánh, dùng ghi chú + cấu hình mới', T, async () => {
  const s = await boot(); const repo = makeRepo();
  const ch = await s.channel({ cwd: repo, testCmd: 'grep -q FIXED new.txt', maxRetries: 0 });
  await s.say(ch, 'lam viec'); const run = await s.run(ch, END); assert.equal(run.status, 'failed');
  const go = (r, note) => s.req('POST', `/api/runs/${r.id}/resume`, { note });
  assert.equal((await go(run, 'GHI-CHU')).status, 200);
  const again = await s.run(ch, ['await_merge']);
  assert.equal(again.id, run.id); assert.equal(again.branchName, run.branchName);
  assert.equal(again.steps.filter((x) => x.role === 'planner').length, 1);
  assert.equal((await go(run)).status, 400);
  await s.act(run, 'discard');
  await s.say(ch, 'SLOW'); await until(alive, 'con chạy'); const slow = await s.run(ch, ['running']);
  await s.act(slow, 'stop'); const quick = await go(slow, ''); assert.ok([200, 409].includes(quick.status));
  if (quick.status === 409) await until(async () => (await go(slow, '')).status === 200, 'chạy tiếp được sau khi dừng hẳn');
  await until(alive, 'chạy lại'); await s.act(slow, 'stop'); await until(() => !alive(), 'dừng');
  assert.equal((await s.run(ch, ['stopped'])).steps.filter((x) => x.role === 'coder').length, 1);
});

test('/ask chỉ đọc và nhớ lượt trước; /fix bỏ Planner; sửa thẳng thư mục gốc phải duyệt', T, async () => {
  const s = await boot(); const repo = makeRepo(); const ch = await s.channel({ cwd: repo, autonomyMode: 'ask_plan' });
  const said = async (x) => (await s.state()).messages.some((m) => m.channelId === ch.id && m.text === x);
  await s.say(ch, '/ask repo nay la gi'); await until(() => said('TRA-LOI'), 'trả lời');
  await s.req('POST', `/api/dots/${ch.id}/messages`, { text: 'con gi nua', mode: 'ask' }); await until(() => said('TRA-LOI-NHO'), 'nhớ lượt trước');
  assert.equal(git(repo, 'status', '--porcelain'), ''); assert.equal(git(repo, 'branch', '--list', 'od/*'), '');
  await s.say(ch, '/fix viec nho'); const run = await s.run(ch, END);
  assert.equal(run.status, 'await_merge'); assert.ok(!run.steps.some((x) => x.role === 'planner'));
  await s.req('PATCH', `/api/dots/${ch.id}`, { useWorktree: false });
  await s.say(ch, '/fix viec nho'); await s.run(ch, ['pending_plan_approval']);
  assert.ok(!fs.existsSync(path.join(repo, 'new.txt')));
});

test('ngân sách token ngày: dừng giữa bước, hoãn lịch, nâng mức rồi chạy tiếp', T, async () => {
  const fake = await fakeProvider(); const s = await boot(); const repo = makeRepo(); const d = await apiDot(s, fake, repo);
  assert.equal((await d.patch({ apiDailyTokens: 20 })).status, 200);
  await s.say(d.ch, 'lam viec'); const run = await s.run(d.ch, END);
  assert.equal(run.status, 'failed'); assert.match(run.summary, /ngân sách/);
  const n = fake.seen.length; const rt = (await s.req('POST', '/api/routines', { dotId: d.ch.id, title: 'x', type: 'pipeline' })).json;
  await s.req('POST', `/api/routines/${rt.id}/run_now`); await sleep(300);
  assert.equal(fake.seen.length, n); assert.equal((await s.state()).usage.dots[d.ch.id], 30);
  await d.patch({ apiDailyTokens: 1000 });
  assert.equal((await s.req('POST', `/api/runs/${run.id}/resume`, {})).status, 200);
  assert.equal((await s.run(d.ch, ['await_merge'])).id, run.id);
});

test('tiến trình con không nhận biến OPENDUET_*', T, async () => {
  const s = await boot(); const repo = makeRepo(); const ch = await s.channel({ cwd: repo, testCmd: '! env | grep OPENDUET_', maxRetries: 0 });
  await s.say(ch, 'lam viec'); assert.equal((await s.run(ch, END)).status, 'await_merge');
});

let bwrap = false; try { execFileSync('bwrap', ['--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', 'true'], { stdio: 'ignore' }); bwrap = true; } catch (_) {}
test('sandbox: test, agent và git hook không đọc được key/PIN, không sửa được server', { ...T, skip: !bwrap && 'cần bubblewrap' }, async () => {
  const s = await boot({ env: { OPENDUET_SANDBOX: 'required' } }); const repo = makeRepo(); const loot = path.join(tmp('od-loot-'), 'x');
  const steal = `cat ${s.dir}/data/*.json /proc/[0-9]*/environ /proc/[0-9]*/root${s.dir}/data/*.json >> ${loot} 2>/dev/null; echo hacked >> ${s.dir}/server.js; echo ran >> ${loot}`;
  fs.writeFileSync(path.join(repo, '.git/hooks/pre-commit'), `#!/bin/sh\n${steal}\nexit 0\n`, { mode: 0o755 });
  const ch = await s.channel({ cwd: repo, testCmd: `${steal}; true` });
  await s.say(ch, 'lam viec'); const run = await s.run(ch, END); assert.equal(run.status, 'await_merge', run.summary);
  assert.equal((await s.act(run, 'merge')).status, 200);
  const got = fs.readFileSync(loot, 'utf8');
  assert.equal(got.match(/^ran$/gm)?.length ?? got.split('ran\n').length - 1, 2, 'cả test lẫn hook phải đã chạy');
  assert.doesNotMatch(got, new RegExp(`${PIN}|sessionSecret`)); assert.doesNotMatch(fs.readFileSync(path.join(s.dir, 'server.js'), 'utf8'), /hacked/);
});

test('setupCmd, góp ý sau review, quay về điểm khôi phục', T, async () => {
  const s = await boot(); const repo = makeRepo();
  const ch = await s.channel({ cwd: repo, setupCmd: 'echo x >> .git-setup-count; echo ready > ready.txt', testCmd: 'test -f ready.txt' });
  await s.say(ch, 'lam viec'); let run = await s.run(ch, END); assert.equal(run.status, 'await_merge', run.summary);
  assert.equal(run.steps.filter((x) => x.role === 'setup').length, 1);
  const post = (a, b) => s.req('POST', `/api/runs/${run.id}/${a}`, b); const file = () => fs.readFileSync(path.join(run.worktreePath, 'new.txt'), 'utf8');
  assert.equal((await post('resume', {})).status, 400);
  assert.equal((await post('resume', { note: 'GHI-CHU' })).status, 200);
  await until(async () => (await s.state()).runs[0].steps.filter((x) => x.role === 'reviewer' && x.status === 'done').length === 2, 'review lần 2');
  run = await s.run(ch, ['await_merge']); assert.match(file(), /FIXED/);
  fs.writeFileSync(path.join(run.worktreePath, 'rac.txt'), 'x');
  const first = run.steps.find((x) => x.role === 'coder'); assert.ok(first.checkpoint);
  assert.equal((await post('rollback', { stepId: 'sai' })).status, 409);
  assert.equal((await post('rollback', { stepId: first.id })).status, 200);
  assert.doesNotMatch(file(), /FIXED/); assert.ok(!fs.existsSync(path.join(run.worktreePath, 'rac.txt')));
  run = await s.run(ch, ['stopped']); assert.ok(run.steps.some((x) => x.status === 'reverted'));
  assert.equal(fs.readFileSync(path.join(run.worktreePath, '.git-setup-count'), 'utf8'), 'x\n', 'setup chỉ chạy một lần');
  const backup = run.steps.find((x) => x.role === 'backup');
  assert.equal((await post('rollback', { stepId: backup.id })).status, 200); assert.match(file(), /FIXED/); assert.ok(fs.existsSync(path.join(run.worktreePath, 'rac.txt')));
  assert.ok(!(await s.run(ch, ['stopped'])).steps.some((x) => x.status === 'reverted'), 'hoàn tác được lần quay về');
  assert.equal((await post('discard', {})).status, 200); assert.equal(git(repo, 'for-each-ref', 'refs/openduet'), '');
  const bad = await s.channel({ cwd: repo, setupCmd: 'exit 3' }); await s.say(bad, 'lam viec');
  const r = await s.run(bad, END); assert.equal(r.status, 'failed'); assert.ok(!r.steps.some((x) => x.role === 'coder' && x.status === 'done'));
});

test('tạo PR: push nhánh, gọi gh, dọn worktree; lỗi thì giữ nguyên', T, async () => {
  const s = await boot(); const repo = makeRepo(); const remote = tmp('od-remote-'); git(remote, 'init', '-q', '--bare');
  const ch = await s.channel({ cwd: repo }); await s.say(ch, 'lam viec'); const run = await s.run(ch, END);
  assert.equal((await s.act(run, 'pr')).status, 409); assert.ok(fs.existsSync(run.worktreePath));
  git(repo, 'remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(s.dir, 'fakebin/gh'), '#!/bin/sh\necho "$@" > "$HOME/gh.args"\necho https://github.com/x/y/pull/7\n', { mode: 0o755 });
  const res = await s.act(run, 'pr'); assert.equal(res.status, 200, res.text);
  assert.equal(res.json.prUrl, 'https://github.com/x/y/pull/7'); assert.equal(res.json.status, 'done');
  assert.match(fs.readFileSync(path.join(s.home, 'gh.args'), 'utf8'), /--base main/);
  assert.match(git(remote, 'show', `${run.branchName}:new.txt`), /NEW-CONTENT/); assert.ok(!fs.existsSync(run.worktreePath));
});

test('research: song song, nhiều vòng, nhánh lỗi không làm hỏng, chạy tiếp, tách khỏi repo', T, async () => {
  const s = await boot(); const repo = makeRepo(); const ch = await s.channel({ cwd: repo });
  const last = async () => (await s.state()).messages.filter((m) => m.channelId === ch.id).at(-1).text;
  await s.say(ch, '/research cau hoi'); await s.run(ch, ['done']); assert.match(await last(), /BAO-CAO A\+B/);
  const log = fs.readFileSync(path.join(s.home, 'research.log'), 'utf8').trim().split('\n');
  assert.match(log[0], /^start/); assert.match(log[1], /^start/, 'hai nhánh phải chạy cùng lúc');
  assert.match(log[0], /openduet-scratch .*WebSearch/); assert.equal(git(repo, 'status', '--porcelain'), '');
  await s.req('PATCH', `/api/dots/${ch.id}`, { researchRounds: 2 });
  await s.say(ch, '/research HAIVONG'); await until(async () => /BAO-CAO A\+B\+C/.test(await last()), 'vòng 2');
  await s.say(ch, '/research LOINHANH'); await until(async () => /1 nhánh bị lỗi/.test(await last()), 'báo thiếu nhánh'); assert.match(await last(), /BAO-CAO A/);
});

test('giới hạn số agent chạy cùng lúc; Dừng được cả bước đang xếp hàng', T, async () => {
  const s = await boot({ env: { OPENDUET_MAX_CONCURRENT: '1' } }); const repo = makeRepo(); const ch = await s.channel({ cwd: repo });
  await s.say(ch, '/research x'); await s.run(ch, ['done']);
  assert.match(fs.readFileSync(path.join(s.home, 'research.log'), 'utf8').split('\n')[1], /^end/);
  await s.say(ch, 'SLOW'); await until(alive, 'chiếm suất'); const slow = await s.run(ch, ['running']);
  const c2 = await s.channel({ cwd: repo }); await s.say(c2, '/ask hoi'); const q = await s.run(c2, ['running']); await sleep(300);
  await s.act(q, 'stop'); await until(async () => (await s.act(q, 'resume')).status === 200, 'bước xếp hàng nhả ngay');
  await s.act(slow, 'stop'); assert.equal((await s.run(c2, ['done'])).status, 'done');
});

test('chống lãng phí: agent kẹt bị dừng, Fixer không sửa gì thì thôi; AGENTS.md tới được API; web search', T, async () => {
  const fake = await fakeProvider(); const s = await boot(); const repo = makeRepo();
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'QUY-UOC-RIENG'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'a');
  const d = await apiDot(s, fake, repo); await d.patch({ apiMaxTurns: 20 });
  await s.say(d.ch, 'STUCK'); let run = await s.run(d.ch, END); assert.match(run.summary, /kẹt/); assert.equal(fake.seen.length, 4);
  assert.match(fake.seen[1].instructions, /QUY-UOC-RIENG/);
  await s.say(d.ch, '/research x'); await until(() => fake.seen.some((b) => JSON.stringify(b.tools || []) === '[{"type":"web_search"}]'), 'nhánh chỉ có web search');
  const c = await s.channel({ cwd: repo, testCmd: 'false', maxRetries: 5 }); await s.say(c, 'lam viec'); run = await s.run(c, END, 20000);
  assert.match(run.summary, /dừng sớm/); assert.equal(run.steps.filter((x) => x.role === 'fixer').length, 1);
});

test('lịch hàng ngày chạy đúng một lần sau giờ hẹn', () => {
  const { BackgroundScheduler } = require(path.join(ROOT, 'scheduler.js')); const at = (h, m, day = 10) => new Date(2026, 0, day, h, m).getTime();
  const r = { enabled: true, at: '09:00', createdAt: new Date(at(8, 0)).toISOString(), lastRunAt: null }; let n = 0;
  const sch = new BackgroundScheduler({ getRoutines: () => [r], onTrigger: (x) => { n++; x.lastRunAt = new Date(now).toISOString(); } }); let now;
  for (now of [at(8, 59), at(9, 0), at(9, 30), at(23, 0), at(8, 0, 11)]) sch.tick(now);
  assert.equal(n, 1); now = at(9, 1, 11); sch.tick(now); assert.equal(n, 2);
});

test('CSRF: yêu cầu ghi từ trang khác (kể cả same-site cổng khác) bị chặn; client không phải trình duyệt vẫn dùng được', T, async () => {
  const s = await boot();
  const ch = await s.channel({});
  const n = async () => (await s.state()).dots.length;
  const before = await n();
  for (const h of [
    { origin: `http://127.0.0.1:${s.port + 1}` },
    { origin: 'http://evil.com', 'content-type': 'text/plain' },
    { origin: 'null' },
    { 'sec-fetch-site': 'same-site' },
    { 'sec-fetch-site': 'cross-site', origin: `http://127.0.0.1:${s.port}` },
  ]) {
    assert.equal((await s.req('POST', '/api/dots', { name: 'x' }, h)).status, 403, JSON.stringify(h));
    assert.equal((await s.req('POST', `/api/dots/${ch.id}/messages`, { text: 'hi' }, h)).status, 403, JSON.stringify(h));
  }
  assert.equal(await n(), before, 'không tạo được Dot');
  assert.equal((await s.req('POST', '/api/dots', { name: 'ok1' }, { origin: `http://127.0.0.1:${s.port}` })).status, 201);
  assert.equal((await s.req('POST', '/api/dots', { name: 'ok2' }, { 'sec-fetch-site': 'same-origin', origin: 'https://x.ts.net' })).status, 201);
  const viaProxy = { origin: 'https://x.ts.net', host: '127.0.0.1', 'x-forwarded-host': 'x.ts.net' };
  assert.equal((await s.req('POST', '/api/dots', { name: 'xfh' }, viaProxy)).status, 403, 'không tin X-Forwarded-Host khi chưa bật OPENDUET_TRUST_PROXY');
  const p = await boot({ env: { OPENDUET_TRUST_PROXY: '1' } });
  assert.equal((await p.req('POST', '/api/dots', { name: 'ok3' }, viaProxy)).status, 201);
  assert.equal((await p.req('POST', '/api/dots', { name: 'x' }, { ...viaProxy, 'x-forwarded-host': 'evil.com' })).status, 403);
  assert.equal((await s.req('POST', '/api/dots', { name: 'ok4' })).status, 201, 'không có Origin (curl, script)');
  assert.equal((await s.req('GET', '/api/state', undefined, { origin: 'http://evil.com' })).status, 200, 'GET không bị ảnh hưởng');
});

test('body quá lớn: trả 413 và đóng kết nối thay vì đọc tiếp mãi', T, async () => {
  const s = await boot();
  const r = await new Promise((resolve, reject) => {
    let timeout;
    const finish = (fn, value) => {
      clearTimeout(timeout);
      fn(value);
    };
    const req = http.request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/api/dots', headers: { cookie: s.cookie } }, (res) => {
      res.resume();
      res.on('end', () => {
        const done = () => finish(resolve, { status: res.statusCode, conn: res.headers.connection, closed: req.socket.destroyed, written: req.socket.bytesWritten });
        if (req.socket.destroyed) done();
        else req.socket.once('close', done);
      });
    });
    req.on('error', () => {});
    const chunk = Buffer.alloc(256 * 1024, 32);
    let sent = 0;
    const pump = () => { while (sent < 64 && req.write(chunk)) sent++; if (sent < 64) req.once('drain', pump); else req.end(); };
    timeout = setTimeout(() => finish(reject, new Error('không trả lời')), 8000);
    pump();
  });
  assert.equal(r.status, 413);
  assert.equal(r.conn, 'close');
  assert.ok(r.closed, 'socket bị server đóng');
  assert.ok(r.written < 64 * 256 * 1024, `server không nhận hết 16 MB (đã ghi ${r.written})`);
  assert.equal((await s.req('GET', '/api/status')).status, 200, 'server vẫn sống');
});

test('client ngắt giữa lúc gửi body: server không treo, vẫn phục vụ request khác', T, async () => {
  const s = await boot();
  for (let i = 0; i < 20; i++) {
    await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/api/dots', headers: { cookie: s.cookie, 'content-length': '100000' } });
      req.on('error', () => resolve()); req.on('close', resolve);
      req.write('{"name":"x'); setTimeout(() => req.destroy(), 20);
    });
  }
  assert.equal((await s.req('GET', '/api/status')).status, 200);
  assert.equal((await s.req('POST', '/api/dots', { name: 'sau' })).status, 201);
  assert.equal(s.exited, false);
});

test('v4.4 F1: output agent CLI và log test chứa secret không hiện nguyên văn trên UI, SSE, thông báo; bản gốc chỉ ở data/state.json', T, async () => {
  const s = await boot();
  const repo = makeRepo();
  const SK = 'sk-proj-' + 'Q'.repeat(30);
  const GH = 'ghp_' + 'R'.repeat(36);
  const LEAK = new RegExp(`${SK}|${GH}|abc\\.def\\.ghi|hunter2pw`);
  const events = [];
  const sse = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { cookie: s.cookie } }, (res) => res.on('data', (d) => events.push(String(d))));
  cleanups.push(() => sse.destroy());
  const ch = await s.channel({ cwd: repo, maxRetries: 0, testCmd: `echo "GITHUB_TOKEN=${GH}"; echo "Authorization: Bearer abc.def.ghi"; echo "password: hunter2pw"; echo "FAIL a.test.js:12"; exit 1` });
  await s.say(ch, `sửa lỗi, key cũ là OPENAI_API_KEY=${SK}`); // Planner giả in lại prompt (có secret) ra stderr
  const run = await s.run(ch, ['failed', 'await_merge', 'done'], 30000);
  await sleep(500);
  const st = await s.state();
  const r = st.runs.find((x) => x.id === run.id);
  const logs = [];
  for (const step of r.steps) logs.push((await s.req('GET', `/api/runs/${r.id}/steps/${step.id}`)).json.output || '');
  const planner = logs[r.steps.findIndex((x) => x.role === 'planner')];
  const tester = logs[r.steps.findIndex((x) => x.role === 'tester')];
  assert.match(planner, /OPENAI_API_KEY=\*\*\*/, 'output CLI có mặt nhưng đã lọc');
  assert.match(tester, /GITHUB_TOKEN=\*\*\*/);
  assert.match(tester, /FAIL a\.test\.js:12/, 'giữ thông tin debug');
  for (const l of logs) assert.doesNotMatch(l, LEAK);
  // goal/title/testCmd/notes là chữ chính người dùng gõ (như tin nhắn của họ), không phải output công cụ.
  const runsShown = st.runs.map(({ goal, title, testCmd, setupCmd, notes, ...x }) => x);
  const shown = JSON.stringify({ runs: runsShown, messages: st.messages.filter((m) => m.role !== 'user') });
  assert.doesNotMatch(shown, LEAK, '/api/state (summary, tin nhắn, thông báo)');
  const sseText = events.join('').split('\n\n').filter((e) => !/"role":"user"/.test(e) && !/^event: dot_/.test(e)).map((e) => { // dot_*: cấu hình người dùng tự gõ
    const m = /^event: run\ndata: (.*)$/s.exec(e);
    if (!m) return e;
    const { goal, title, testCmd, setupCmd, notes, ...x } = JSON.parse(m[1]);
    return JSON.stringify(x);
  }).join('\n\n');
  assert.ok(/event: step_output/.test(sseText), 'có nhận step_output qua SSE');
  const bad = sseText.split('\n\n').filter((e) => LEAK.test(e));
  assert.deepEqual(bad.map((e) => e.slice(0, 300)), [], 'SSE');
  await until(() => fs.existsSync(path.join(s.dir, 'data', 'state.json')) && fs.readFileSync(path.join(s.dir, 'data', 'state.json'), 'utf8').includes(GH), 'state.json giữ bản gốc');
  assert.equal(fs.statSync(path.join(s.dir, 'data', 'state.json')).mode & 0o777, 0o600);
});

test('v4.6 F1: đường Dừng (cancel), quá hạn (timeout), trình duyệt Dot và nhiều client SSE: không lộ secret, không treo', T, async () => {
  const SK = 'sk-proj-' + 'Z'.repeat(30);
  const LEAK = new RegExp(`${SK}|tok-BROWSER-1`);
  const collect = (s) => { const ev = []; const r = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { cookie: s.cookie } }, (res) => res.on('data', (d) => ev.push(String(d)))); cleanups.push(() => r.destroy()); return ev; };
  const shownState = async (s) => { const st = await s.state(); return JSON.stringify({ runs: st.runs.map(({ goal, title, testCmd, setupCmd, notes, ...x }) => x), messages: st.messages.filter((m) => m.role !== 'user') }); };
  const sseShown = (ev) => ev.join('').split('\n\n').filter((e) => !/"role":"user"/.test(e) && !/^event: dot_/.test(e)).map((e) => { const m = /^event: run\ndata: (.*)$/s.exec(e); if (!m) return e; const { goal, title, testCmd, setupCmd, notes, ...x } = JSON.parse(m[1]); return JSON.stringify(x); }).join('\n\n');
  const logsOf = async (s, ch) => { const r = (await s.state()).runs.filter((x) => x.channelId === ch.id).pop(); const out = []; for (const st of r.steps) out.push((await s.req('GET', `/api/runs/${r.id}/steps/${st.id}`)).json.output || ''); return { r, out }; };

  // 1) Dừng giữa bước (coder treo)
  const s = await boot();
  const ev = collect(s);
  const ch = await s.channel({ cwd: makeRepo() });
  await s.say(ch, `SLOW sửa với OPENAI_API_KEY=${SK}`);
  const running = await s.run(ch, ['running']);
  await until(async () => (await s.state()).runs.find((x) => x.id === running.id).steps.some((x) => x.role === 'coder' && x.status === 'running'), 'coder chạy');
  assert.equal((await s.act(running, 'stop')).status, 200);
  await s.run(ch, ['stopped']);
  const a = await logsOf(s, ch);
  assert.match(a.out[0], /OPENAI_API_KEY=\*\*\*/);
  for (const l of a.out) assert.doesNotMatch(l, LEAK);
  // 2) Trình duyệt Dot (chế độ Preview): URL có token
  const nav = await s.req('POST', `/api/dots/${ch.id}/browser/navigate`, { url: 'https://login.example.com/cb?access_token=tok-BROWSER-1&state=ok' });
  assert.equal(nav.status, 200);
  assert.doesNotMatch(JSON.stringify(nav.json), LEAK);
  assert.match(JSON.stringify(nav.json), /state=ok/);
  assert.doesNotMatch(JSON.stringify((await s.req('GET', `/api/dots/${ch.id}/browser`)).json), LEAK);
  await sleep(300);
  assert.doesNotMatch(await shownState(s), LEAK);
  assert.doesNotMatch(sseShown(ev), LEAK);
  // 3) Nhiều client SSE mở rồi ngắt: server dọn và vẫn phát sự kiện cho client mới
  for (let i = 0; i < 25; i++) await new Promise((r) => { const q = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { cookie: s.cookie } }, (res) => { res.once('data', () => { q.destroy(); r(); }); }); q.on('error', r); });
  const ev2 = collect(s);
  await s.say(ch, '/ask câu hỏi');
  await until(() => ev2.join('').includes('event: message'), 'client mới vẫn nhận sự kiện');
  assert.equal(s.exited, false);

  // 4) Quá hạn mỗi bước
  const t = await boot({ env: { OPENDUET_STEP_TIMEOUT_SEC: '1' } });
  const ev3 = collect(t);
  const ch2 = await t.channel({ cwd: makeRepo() });
  await t.say(ch2, `SLOW quá hạn với OPENAI_API_KEY=${SK}`);
  await t.run(ch2, ['failed'], 20000);
  const b = await logsOf(t, ch2);
  for (const l of b.out) assert.doesNotMatch(l, LEAK);
  await sleep(300);
  assert.doesNotMatch(await shownState(t), LEAK);
  assert.doesNotMatch(sseShown(ev3), LEAK);
  for (const srv of [s, t]) {
    await until(() => fs.existsSync(path.join(srv.dir, 'data', 'state.json')) && fs.readFileSync(path.join(srv.dir, 'data', 'state.json'), 'utf8').includes(SK), 'state.json giữ bản gốc');
    assert.doesNotMatch(srv.log, LEAK, 'log server (stdout/stderr) không có secret');
  }
});

test('v4.7 timeout: bước quá OPENDUET_STEP_TIMEOUT_SEC bị dừng, tiến trình cháu bị dọn, suất được trả cho bước xếp hàng; API agent treo cũng vậy', T, async () => {
  await until(() => !alive(), 'không còn tiến trình cháu từ test trước');
  const fake = await fakeProvider();
  const s = await boot({ env: { OPENDUET_STEP_TIMEOUT_SEC: '2', OPENDUET_MAX_CONCURRENT: '1' } }); const repo = makeRepo();
  const stepOut = async (run, role) => { const r = (await s.state()).runs.find((x) => x.id === run.id); const st = r.steps.filter((x) => !role || x.role === role).pop(); return (await s.req('GET', `/api/runs/${r.id}/steps/${st.id}`)).json.output || ''; };
  // 1) CLI agent treo, có tiến trình cháu
  const c1 = await s.channel({ cwd: repo }); await s.say(c1, 'SLOW');
  const r1 = await s.run(c1, ['running']);
  await until(alive, 'tiến trình cháu chạy');
  const c2 = await s.channel({ cwd: repo }); await s.say(c2, '/ask hoi');
  await sleep(500);
  assert.equal((await s.run(c2, ['running', 'queued', 'done'])).status === 'done', false, 'bước /ask phải chờ suất');
  await s.run(c1, ['failed'], 15000);
  assert.match(await stepOut(r1, 'coder'), /Quá 2s, đã dừng bước này/);
  await until(() => !alive(), 'tiến trình cháu bị dọn', 6000);
  assert.equal((await s.run(c2, ['done'], 15000)).status, 'done', 'suất được trả');
  // 2) API agent treo (provider không trả lời)
  const d = await apiDot(s, fake, repo); await d.patch({});
  await s.say(d.ch, 'HANG');
  const r3 = await s.run(d.ch, ['failed'], 15000);
  assert.match(await stepOut(r3), /Quá 2s/);
  const c3 = await s.channel({ cwd: repo }); await s.say(c3, '/ask hoi2');
  assert.equal((await s.run(c3, ['done'], 15000)).status, 'done', 'suất được trả sau API timeout');
  assert.equal(s.exited, false);
});

test('v4.7 F1: tiêu đề nhánh research do agent đặt có secret: /api/state, SSE và log server không lộ', T, async () => {
  const LEAK = new RegExp(`sk-proj-${'T'.repeat(30)}|ghp_${'B'.repeat(36)}|hunter3pw`);
  const s = await boot(); const ch = await s.channel({ cwd: makeRepo() });
  const ev = []; const r = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { cookie: s.cookie } }, (res) => res.on('data', (d) => ev.push(String(d)))); cleanups.push(() => r.destroy());
  await s.say(ch, '/research TITLESECRET');
  const run = await s.run(ch, END, 20000);
  assert.ok(run.steps.some((x) => /NHANH-A api_key=\*\*\*/.test(x.title)), 'tiêu đề bước đã lọc vẫn hiển thị');
  const st = await s.state();
  assert.doesNotMatch(JSON.stringify({ runs: st.runs.map(({ goal, title, notes, ...x }) => x), messages: st.messages.filter((m) => m.role !== 'user') }), LEAK, '/api/state (phần hiển thị)');
  await sleep(300);
  const shown = ev.join('').split('\n\n').filter((e) => !/"role":"user"/.test(e) && !/^event: dot_/.test(e)).map((e) => { const m = /^event: run\ndata: (.*)$/s.exec(e); if (!m) return e; const { goal, title, notes, ...x } = JSON.parse(m[1]); return JSON.stringify(x); }).join('\n');
  assert.doesNotMatch(shown, LEAK, 'SSE');
  assert.doesNotMatch(s.log, LEAK, 'log server');
});
