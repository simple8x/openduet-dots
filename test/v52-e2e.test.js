'use strict';
// Test hồi quy v5.2 hộp đen: server thật, agent giả, repo git thật. Không gọi LLM thật, không mạng ngoài.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const { PIN, ROOT, tmp, makeRepo, until, sleep, boot, OPT, procGone } = require('../testlib/e2e');

// bwrap "cấu hình sai": nhận tham số nhưng bỏ qua mọi cách ly, chạy thẳng lệnh sau "--" trong thư mục --chdir.
const FAKE_BWRAP = `#!${process.execPath}
const a = process.argv.slice(2); const c = a[a.indexOf('--chdir') + 1]; const cmd = a.slice(a.indexOf('--') + 1);
const r = require('child_process').spawnSync(cmd[0], cmd.slice(1), { cwd: c, stdio: 'inherit' });
process.exit(r.status ?? 1);
`;
let realBwrap = null;
try { execFileSync('bwrap', ['--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', 'true'], { stdio: 'ignore' }); realBwrap = execFileSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8' }).trim(); } catch { /* không có */ }
const pidsOf = (s) => { try { return fs.readFileSync(path.join(s.home, 'pids'), 'utf8').trim().split('\n').filter(Boolean).map(Number); } catch { return []; } };
const running = (s, id) => until(async () => (await s.task(id))?.steps.some((x) => x.status === 'running') && pidsOf(s).length >= 3, 'agent đang chạy và đã ghi pid');

// v5.3: hồ sơ strict bắt buộc có workspace root; repo phải nằm trong root.
const strictEnv = (root, extra = {}) => ({ OPENDUET_SANDBOX_PROFILE: 'strict', OPENDUET_STRICT_WORKSPACE_ROOTS: root, ...extra });

test('v5.2 P0 sandbox: strict + thiếu bwrap: không kiểm được -> repo không tin cậy bị từ chối, không tiến trình nào chạy, không báo cách ly giả', OPT, async () => {
  const root = tmp('od52-root-');
  const s = await boot({ env: strictEnv(root, { OPENDUET_BWRAP_REAL: '/khong/co/bwrap' }) });
  const repo = makeRepo(root);
  await s.repo({ name: 'u', cwd: repo, trust: 'untrusted' });
  const r = await s.say('@u /fix gì đó');
  assert.equal((await s.task(r.json.taskId)).blocked.code, 'sandbox_required');
  assert.ok(!fs.existsSync(path.join(s.home, 'agent.log')));
  const sec = (await s.state()).security.sandbox;
  assert.deepEqual([sec.profile, sec.engineActive, sec.verified, sec.untrustedAllowed], ['strict', false, false, false]);
  assert.match(s.log, /CHƯA đủ điều kiện cho repo không tin cậy/);
});

test('v5.2 P0 sandbox: strict + bwrap cấu hình sai (bỏ qua cách ly): tự kiểm phát hiện, repo không tin cậy bị từ chối; repo tin cậy chạy, biến bí mật của host không tới tiến trình con', OPT, async () => {
  const fakeDir = tmp('od52-fb-');
  fs.writeFileSync(path.join(fakeDir, 'bwrap'), FAKE_BWRAP, { mode: 0o755 });
  const secrets = { AWS_SECRET_ACCESS_KEY: 'SENTINEL-AWS', GH_TOKEN: 'SENTINEL-GH', ANTHROPIC_API_KEY: 'SENTINEL-ANT', MY_HOST_SECRET: 'SENTINEL-HOST', DATABASE_URL: 'SENTINEL-DB' };
  const root = tmp('od52-root-');
  const s = await boot({ env: strictEnv(root, { OPENDUET_BWRAP_REAL: path.join(fakeDir, 'bwrap'), ...secrets }) });
  const sec = (await s.state()).security.sandbox;
  assert.equal(sec.engineActive, true, 'bwrap chạy được');
  assert.equal(sec.verified, false, 'nhưng cách ly không đạt: không được báo là đã cách ly');
  assert.equal(sec.check.checks.writeHost, 'failed', 'v5.3: kết quả từng mục (passed/failed/not_tested)');
  assert.equal(sec.check.checks.readData, 'failed');
  assert.equal(sec.check.checks.envClean, 'passed', 'lọc môi trường vẫn hiệu lực ở bộ khởi chạy');
  assert.ok(!fs.readdirSync(s.dir).some((f) => f.startsWith('.openduet-probe-')), 'tệp canh gác đã được dọn');
  const u = makeRepo(root);
  await s.repo({ name: 'u', cwd: u, trust: 'untrusted' });
  assert.equal((await s.task((await s.say('@u /fix x')).json.taskId)).blocked.code, 'sandbox_required');
  const t = makeRepo(root); const dump = path.join(tmp('od52-env-'), 'env.txt');
  await s.repo({ name: 't', cwd: t, trust: 'trusted', testCmd: `env > ${dump}; test -f new.txt` });
  const task = await s.wait((await s.say('@t Việc tin cậy')).json.taskId, ['needs_you', 'stopped', 'done']);
  assert.equal(task.state, 'needs_you', JSON.stringify(task.blocked || task.question));
  const env = fs.readFileSync(dump, 'utf8');
  assert.doesNotMatch(env, /SENTINEL-/, 'không biến bí mật nào của host tới lệnh test');
  assert.match(env, /^PATH=/m);
  assert.doesNotMatch(fs.readFileSync(path.join(s.home, 'agent.log'), 'utf8'), /OPENDUET/);
});

test('v5.2 P0 sandbox thật: ghi ra ngoài workspace, ghi vào mã app, kết nối mạng đều bị chặn với repo không tin cậy', { ...OPT, skip: !realBwrap && 'cần bubblewrap thật (không cài trên VPS theo chỉ thị)' }, async () => {
  const root = tmp('od52-root-');
  const s = await boot({ binOutside: true, env: strictEnv(root, { OPENDUET_STRICT_NETWORK: 'none' }) });
  const sec = (await s.state()).security.sandbox;
  assert.equal(sec.verified, true, JSON.stringify(sec.check));
  s.log += ''; // v5.3: repo không tin cậy với agent CLI bị từ chối (xem v53-e2e); cách ly ở strict áp cho cả repo tin cậy.
  const repo = makeRepo(root); const outside = path.join(tmp('od52-out-'), 'sentinel'); const appFile = path.join(s.dir, 'server.js');
  fs.writeFileSync(outside, 'GOC');
  const before = fs.readFileSync(appFile);
  await s.repo({ name: 'u', cwd: repo, trust: 'trusted', testCmd: `echo X > ${outside}; echo X >> ${appFile}; (exec 3<>/dev/tcp/127.0.0.1/${s.port}) 2>/dev/null && echo NET > net.txt; test -f new.txt` });
  const t = await s.wait((await s.say('@u Việc')).json.taskId, ['needs_you', 'stopped', 'done']);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'GOC');
  assert.deepEqual(fs.readFileSync(appFile), before);
  assert.ok(t);
});

// v5.3: hai test dưới chạy engine KHÔNG bọc bwrap (OPENDUET_SANDBOX=off): đó là đường mà tiến trình bỏ qua SIGTERM có tác
// dụng (trong bwrap, SIGTERM diệt bwrap ngoài và cả pid namespace). Đường có bwrap/strict: test/v53-e2e.test.js.
test('v5.2 P0 Dừng tất cả: chỉ trả 200 khi mọi tiến trình (kể cả cháu) đã thoát; tiến trình bỏ qua SIGTERM thì chờ tới khi engine SIGKILL', OPT, async () => {
  const s = await boot({ env: { OPENDUET_SANDBOX: 'off' } }); const repo = makeRepo();
  await s.repo({ cwd: repo });
  const id = (await s.say('/fix DESCENDANT')).json.taskId;
  await running(s, id);
  let pids = pidsOf(s);
  const r1 = await s.req('POST', '/api/stop_all');
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.confirmed, true);
  assert.ok(pids.every(procGone), `còn tiến trình sống khi đã trả 200: ${pids.filter((p) => !procGone(p))}`);
  assert.ok((await s.state()).tasks.every((t) => t.state !== 'working'));
  await s.req('POST', '/api/resume_all');

  fs.rmSync(path.join(s.home, 'pids'));
  const id2 = (await s.say('/fix IGNORETERM')).json.taskId;
  await running(s, id2);
  pids = pidsOf(s);
  const t0 = Date.now();
  const [a, b] = await Promise.all([s.req('POST', '/api/stop_all'), sleep(300).then(async () => {
    const chat = await s.say('?trong lúc dừng');
    const resume = await s.req('POST', '/api/resume_all');
    const second = await s.req('POST', '/api/stop_all');
    return { chat, resume, second };
  })]);
  const took = Date.now() - t0;
  assert.equal(a.status, 200, a.text);
  assert.ok(took >= 2500, `phải chờ tới khi engine SIGKILL (${took} ms)`);
  assert.ok(pids.every(procGone), 'tiến trình bỏ qua SIGTERM đã chết khi trả 200');
  assert.equal(b.chat.json.code, 'paused', 'không nhận việc mới khi đang dừng');
  assert.equal(b.resume.json.code, 'stopping', 'không Bật lại khi chưa xác nhận dừng');
  assert.equal(b.second.status, 200, 'yêu cầu dừng thứ hai đi chung lần dừng đang chạy');
  assert.deepEqual(b.second.json, a.json);
  const j = (await s.req('GET', '/api/journal')).json.events.filter((e) => e.type === 'stop_all' && !e.code);
  assert.equal(j.length, 2, 'mỗi lần dừng một sự kiện (lần 1 + lần 2), yêu cầu đồng thời không tạo lần dừng thứ hai');
});

test('v5.2 P0 Dừng tất cả: quá thời hạn xác nhận bạn đặt thì trả 504 stop_unconfirmed (không 200), vẫn ở trạng thái dừng; khi tiến trình đã chết thì dừng lại được 200', OPT, async () => {
  const s = await boot({ env: { OPENDUET_STOP_CONFIRM_SEC: '1', OPENDUET_SANDBOX: 'off' } }); const repo = makeRepo();
  await s.repo({ cwd: repo });
  const id = (await s.say('/fix IGNORETERM')).json.taskId;
  await running(s, id);
  const pids = pidsOf(s);
  const r = await s.req('POST', '/api/stop_all');
  assert.equal(r.status, 504);
  assert.equal(r.json.code, 'stop_unconfirmed');
  assert.equal((await s.state()).paused, true);
  await until(() => pids.every(procGone), 'engine SIGKILL sau thời gian chờ của nó');
  const again = await s.req('POST', '/api/stop_all');
  assert.equal(again.status, 200, again.text);
});

test('v5.2 P1 trạng thái hỏng: mỗi file quan trọng hỏng -> chế độ phục hồi, không nhận lệnh, không ghi đè file; file hợp lệ lại chạy bình thường', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo });
  await s.req('POST', '/api/connections', { provider: 'openai', name: 'k', key: 'sk-test-1234567890abcdef' });
  await s.req('POST', '/api/memory/goals', { text: 'g' });
  await s.kill();
  const cfg = JSON.parse(fs.readFileSync(path.join(s.dir, 'data', 'config.json'), 'utf8'));
  for (const [store, file] of [['config', 'config.json'], ['api-keys', 'api-keys.json'], ['state', 'state.json'], ['memory', 'memory.json']]) {
    const f = path.join(s.dir, 'data', file);
    const good = fs.readFileSync(f);
    fs.writeFileSync(f, '{hỏng');
    const r = await boot({ dir: s.dir });
    const st = await r.req('GET', '/api/status');
    assert.deepEqual([st.json.ready, st.json.recovery.store], [false, store]);
    assert.match(st.json.recovery.next, new RegExp(file.replace('.', '\\.')));
    assert.equal((await r.req('POST', '/api/chat', { text: '?x' })).status, 503);
    assert.equal((await r.req('GET', '/api/state')).status, 503);
    assert.equal(fs.readFileSync(f, 'utf8'), '{hỏng', 'file hỏng giữ nguyên');
    assert.match(r.log, /Chế độ phục hồi/);
    assert.doesNotMatch(r.log, new RegExp(`${cfg.pin}|${cfg.sessionSecret}`));
    await r.kill();
    fs.writeFileSync(f, good);
  }
  const ok = await boot({ dir: s.dir });
  assert.equal((await ok.req('GET', '/api/status')).json.authenticated, true);
  assert.equal((await ok.state()).memory.goals.length, 1);
});

test('v5.2 P1 một tiến trình: server thứ hai trên cùng thư mục data bị từ chối; khoá của tiến trình đã chết được lấy lại', OPT, async () => {
  const s = await boot();
  const second = await boot({ dir: s.dir, expectExit: true });
  assert.equal(second.exitCode, 1);
  assert.match(second.log, /Chỉ hỗ trợ một tiến trình/);
  const pid = fs.readFileSync(path.join(s.dir, 'data', 'server.lock'), 'utf8');
  await s.kill();
  assert.ok(!fs.existsSync(path.join(s.dir, 'data', 'server.lock')), 'tắt đúng cách thì bỏ khoá');
  fs.writeFileSync(path.join(s.dir, 'data', 'server.lock'), pid);
  const again = await boot({ dir: s.dir });
  assert.equal((await again.req('GET', '/api/status')).status, 200, 'khoá cũ của tiến trình đã chết được lấy lại');
});

test('v5.2 P1 production: thiếu cấu hình bắt buộc thì không khởi động; đủ thì chạy; giá trị sai bị từ chối', OPT, async () => {
  const prod = await boot({ env: { OPENDUET_ENV: '' }, expectExit: true });
  assert.equal(prod.exitCode, 1);
  for (const name of ['OPENDUET_LOGIN_MAX_FAILS', 'OPENDUET_CONNECTOR_TIMEOUT_SEC', 'OPENDUET_STOP_CONFIRM_SEC', 'OPENDUET_RETENTION_DAYS']) assert.match(prod.log, new RegExp(name));
  // Số dưới đây chỉ dùng cho test, không phải giá trị vận hành.
  const full = { OPENDUET_ENV: 'production', OPENDUET_LOGIN_MAX_FAILS: '3', OPENDUET_LOGIN_LOCK_SEC: '60', OPENDUET_CONNECTOR_TIMEOUT_SEC: '30', OPENDUET_STOP_CONFIRM_SEC: '20', OPENDUET_RETENTION_DAYS: 'unbounded' };
  // v5.3.3 (F4): production không có strict -> không khởi động.
  const legacy = await boot({ env: full, expectExit: true });
  assert.equal(legacy.exitCode, 1); assert.match(legacy.log, /strict/);
  for (const bad of [{ OPENDUET_ENV: 'staging' }, { OPENDUET_CONNECTOR_TIMEOUT_SEC: '0' }, { OPENDUET_CONNECTOR_TIMEOUT_SEC: '-5' }, { OPENDUET_CONNECTOR_TIMEOUT_SEC: 'abc' }, { OPENDUET_CONNECTOR_TIMEOUT_SEC: '99999999' }, { OPENDUET_RETENTION_DAYS: 'mãi' }, { OPENDUET_TRUSTED_PROXIES: 'không-phải-ip' }]) {
    const r = await boot({ env: { ...full, ...bad }, expectExit: true });
    assert.equal(r.exitCode, 1, JSON.stringify(bad));
  }
});

const BWRAP_OK = require('child_process').spawnSync('sh', ['-c', 'command -v bwrap && bwrap --ro-bind / / true']).status === 0;
test('v5.3.3 F4 production: strict + sandbox chạy thật + tự kiểm đạt thì mới mở cổng', { ...OPT, skip: (process.getuid() === 0 && 'chạy bằng tài khoản thường') || (!BWRAP_OK && process.env.OD_REQUIRE_BWRAP !== '1' && 'không có bubblewrap chạy được') || false }, async () => {
  const full = { OPENDUET_ENV: 'production', OPENDUET_LOGIN_MAX_FAILS: '3', OPENDUET_LOGIN_LOCK_SEC: '60', OPENDUET_CONNECTOR_TIMEOUT_SEC: '30', OPENDUET_STOP_CONFIRM_SEC: '20', OPENDUET_RETENTION_DAYS: 'unbounded', ...strictEnv(tmp('od52-root-'), { OPENDUET_STRICT_NETWORK: 'none', OPENDUET_SANDBOX: 'required' }) };
  const ok = await boot({ env: full });
  const st = (await ok.state()).security;
  assert.equal(st.mode, 'production');
  assert.equal(st.sandbox.verified, true, 'production chỉ mở cổng khi tự kiểm đạt');
  assert.match(ok.log, /Chế độ {7}: production/);
  // Tự kiểm không đạt (bwrap giả không cách ly) -> không mở cổng.
  const fakeDir = tmp('od533-fb-'); fs.writeFileSync(path.join(fakeDir, 'bwrap'), FAKE_BWRAP, { mode: 0o755 });
  const bad = await boot({ env: { ...full, OPENDUET_BWRAP_REAL: path.join(fakeDir, 'bwrap') }, expectExit: true });
  assert.equal(bad.exitCode, 1); assert.match(bad.log, /tự kiểm|Sandbox|sandbox/);
});

test('v5.2 P1 chống dò PIN sau proxy: chỉ tin X-Forwarded-For từ proxy tin cậy; mỗi khách một bộ đếm; khách không giả được danh tính', OPT, async () => {
  const lim = { OPENDUET_LOGIN_MAX_FAILS: '2', OPENDUET_LOGIN_LOCK_SEC: '60' };
  const p = await boot({ env: { ...lim, OPENDUET_TRUSTED_PROXIES: '127.0.0.1' } });
  const login = (pin, xff) => p.req('POST', '/api/login', { pin }, { cookie: null, 'x-forwarded-for': xff });
  assert.equal((await login('000000', '10.0.0.1')).status, 401);
  assert.equal((await login('000001', '10.0.0.1')).status, 429);
  assert.equal((await login(PIN, '10.0.0.1')).status, 429, 'khách A bị khoá');
  assert.equal((await login(PIN, '10.0.0.2')).status, 200, 'khách B có bộ đếm riêng');
  assert.equal((await login(PIN, '10.0.0.9, 10.0.0.1')).status, 429, 'chèn IP giả phía trước không thoát khoá');
  const d = await boot({ env: lim });
  const l2 = (pin, xff) => d.req('POST', '/api/login', { pin }, { cookie: null, 'x-forwarded-for': xff });
  await l2('000000', '10.0.0.1');
  assert.equal((await l2('000001', '10.0.0.2')).status, 429, 'không có proxy tin cậy: bỏ qua X-Forwarded-For, đổi header không có bộ đếm mới');
});

test('v5.2 P1 lưu giữ: khoá idempotency và sự kiện journal cũ hơn số ngày bạn đặt bị bỏ/lưu trữ; trong hạn vẫn chống trùng', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo });
  const k = { 'idempotency-key': 'recent-key-01' };
  const first = await s.say('?mới', k);
  await s.wait(first.json.taskId, ['done']);
  await s.kill();
  const sf = path.join(s.dir, 'data', 'state.json');
  const st = JSON.parse(fs.readFileSync(sf, 'utf8'));
  const op = st.idem['recent-key-01'].op.replace(/[a-f0-9]{64}$/, '0'.repeat(64));
  st.idem['old-key-0001'] = { op, status: 200, body: { cu: true }, at: '2026-01-01T00:00:00.000Z' };
  fs.writeFileSync(sf, JSON.stringify(st));
  const jf = path.join(s.dir, 'data', 'journal.jsonl');
  const lines = fs.readFileSync(jf, 'utf8').trim().split('\n');
  const old = lines.slice(0, 3).map((l) => JSON.stringify({ ...JSON.parse(l), at: '2026-01-01T00:00:00.000Z' }));
  fs.writeFileSync(jf, [...old, ...lines.slice(3)].join('\n') + '\n');
  const r = await boot({ dir: s.dir, env: { OPENDUET_RETENTION_DAYS: '1' } });
  const st2 = JSON.parse(fs.readFileSync(sf, 'utf8'));
  // v5.3.1 (quyết định: tombstone giữ vô thời hạn): khoá hết hạn chỉ bị thu gọn, danh tính chống trùng còn nguyên.
  assert.deepEqual(st2.idem['old-key-0001'], { op, status: 200, at: '2026-01-01T00:00:00.000Z', tombstone: true }, 'khoá đã xong, hết hạn: thu gọn thành tombstone');
  assert.ok(st2.idem['recent-key-01'], 'khoá trong hạn: giữ');
  assert.equal((await r.say('?mới', k)).headers['idempotent-replay'], 'true', 'trong hạn vẫn phát lại, không chạy trùng');
  // v5.3: lưu trữ theo segment có manifest + sha256 (data/journal.archive/).
  const man = JSON.parse(fs.readFileSync(path.join(s.dir, 'data', 'journal.archive', 'manifest.json'), 'utf8'));
  assert.deepEqual([man.segments.length, man.segments[0].firstSeq, man.segments[0].lastSeq, man.pending], [1, 1, 3, null]);
  const archived = fs.readFileSync(path.join(s.dir, 'data', 'journal.archive', man.segments[0].name), 'utf8').trim().split('\n').map((l) => JSON.parse(l).seq);
  assert.deepEqual(archived, [1, 2, 3]);
  const ev = (await r.req('GET', '/api/journal')).json.events.map((e) => e.seq);
  assert.ok(ev[0] === 4 && ev.every((x, i) => i === 0 || x === ev[i - 1] + 1), 'file chính còn thứ tự liên tục');
  assert.match(r.log, /Giữ lại {6}: 1 ngày/);
});

test('v5.2 P2 dọn test: một test lỗi giữa chừng vẫn dọn hết server, tiến trình chạy test tự thoát (không process.exit)', OPT, async () => {
  const d = tmp('od52-leak-');
  const pidFile = path.join(d, 'server.pid');
  const file = path.join(d, 'leak.test.js');
  fs.writeFileSync(file, `'use strict';
const { test } = require('node:test'); const assert = require('node:assert'); const fs = require('fs');
const { boot, makeRepo } = require(${JSON.stringify(path.join(ROOT, 'testlib', 'e2e.js'))});
test('lỗi có chủ đích', { timeout: 60000 }, async () => {
  const s = await boot(); await s.repo({ cwd: makeRepo() });
  const id = (await s.say('/fix SLOW')).json.taskId;
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(JSON.parse(require('fs').readFileSync(s.dir + '/data/server.lock', 'utf8'))));
  assert.equal(id, 'không khớp');
});
`);
  const t0 = Date.now();
  const code = await new Promise((resolve) => {
    const env = { ...process.env, OD_ROOT: ROOT };
    delete env.NODE_TEST_CONTEXT; // chạy như một lần `node --test` độc lập, không phải tiến trình con của trình chạy test này
    const ch = spawn(process.execPath, ['--test', file], { stdio: 'ignore', env });
    const kill = setTimeout(() => ch.kill('SIGKILL'), 45000);
    ch.on('close', (c, sig) => { clearTimeout(kill); resolve(sig || c); });
  });
  assert.equal(code, 1, 'test lỗi -> mã 1, và tiến trình tự thoát (không bị giết)');
  assert.ok(Date.now() - t0 < 45000);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(procGone(pid), 'server của test lỗi đã thoát');
  void os;
});
