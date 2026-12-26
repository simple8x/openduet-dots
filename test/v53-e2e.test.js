'use strict';
// Test nghiệm thu v5.3 hộp đen (REVIEW_FINDINGS_v5.2 mục 4): server thật, bubblewrap THẬT, agent giả / model giả cục bộ,
// repo git thật. Không gọi LLM thật, không mạng ngoài. Thiếu bubblewrap: SKIP kèm lý do; OD_REQUIRE_BWRAP=1 thì FAIL.
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { tmp, makeRepo, until, sleep, boot, OPT, git, worktreeOf, procsMatching } = require('../testlib/e2e');

let realBwrap = null;
try { execFileSync('bwrap', ['--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', '--proc', '/proc', 'true'], { stdio: 'ignore' }); realBwrap = execFileSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8' }).trim(); } catch { /* không có */ }
const REQUIRE = process.env.OD_REQUIRE_BWRAP === '1';
const NEED = { ...OPT, skip: !realBwrap && !REQUIRE && 'cần bubblewrap thật (môi trường kiểm thử riêng, không phải VPS production)' };
const needBwrap = () => assert.ok(realBwrap, 'OD_REQUIRE_BWRAP=1 nhưng không chạy được bubblewrap');
const strictEnv = (root, extra = {}) => ({ OPENDUET_SANDBOX_PROFILE: 'strict', OPENDUET_STRICT_WORKSPACE_ROOTS: root, ...extra });
const NODE = process.execPath;
const isRoot = process.getuid && process.getuid() === 0;
const extra = [];
after(() => { for (const f of extra) { try { fs.rmSync(f, { recursive: true, force: true }); } catch { /* */ } } });
// Commit một file vào repo (để lệnh test của repo dùng được).
// Nhật ký các bước của việc (để báo lỗi rõ).
const logs = async (s, t) => { const out = []; for (let i = 0; i < (t.steps || []).length; i++) { const l = (await s.req('GET', `/api/tasks/${t.id}/log?step=${i}`)).json; out.push(`${l?.title}: ${String(l?.output || '').slice(-400)}`); } return out.join('\n'); };
// v5.4.3: lệnh test chạy trên snapshot nguồn CHỈ ĐỌC, không ghi được vào repo/worktree; probe in kết quả ra stdout
// (một dòng có nhãn) và test đọc lại từ log bước kiểm thử.
const probeOut = async (s, t, tag) => { for (let i = 0; i < (t.steps || []).length; i++) { const l = (await s.req('GET', `/api/tasks/${t.id}/log?step=${i}`)).json; const m = String(l?.output || '').match(new RegExp(`^${tag} (.*)$`, 'm')); if (m) return m[1]; } return null; };
const commit = (repo, files) => { for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(repo, n), c); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'probe'); };

test('v5.3 nghiệm thu 9 (bubblewrap thật): tự kiểm lúc khởi động đạt TỪNG mục ở mạng none; mạng host: tự kiểm đúng chính sách nhưng repo không tin cậy vẫn bị từ chối', NEED, async () => {
  needBwrap();
  const root = tmp('od53-root-');
  const s = await boot({ env: strictEnv(root) });
  const sb = (await s.state()).security.sandbox;
  assert.equal(sb.verified, true, JSON.stringify(sb.check));
  assert.deepEqual(sb.check.failed, []);
  for (const [k, v] of Object.entries(sb.check.checks)) assert.equal(v, 'passed', k);
  assert.equal(sb.untrustedAllowed, true);
  assert.deepEqual(sb.workspaceRoots, [root]);
  assert.match(s.log, /ĐÃ KIỂM cách ly \(mạng: none\)/);
  const h = await boot({ env: strictEnv(tmp('od53-root-'), { OPENDUET_STRICT_NETWORK: 'host' }) });
  const hb = (await h.state()).security.sandbox;
  assert.equal(hb.verified, true, JSON.stringify(hb.check));
  assert.equal(hb.untrustedAllowed, false, 'mạng host: code repo có mạng -> không cho repo không tin cậy');
  const info = { kernel: os.release(), bwrap: execFileSync(realBwrap, ['--version'], { encoding: 'utf8' }).trim(), userns: fs.existsSync('/proc/sys/user/max_user_namespaces') ? fs.readFileSync('/proc/sys/user/max_user_namespaces', 'utf8').trim() : 'n/a', uid: process.getuid() };
  console.log(`# môi trường sandbox: ${JSON.stringify(info)}`);
});

// Chạy probe.js (đã commit trong repo) trong sandbox chặt; kết quả in ra stdout (dòng OD53RES).
const PROBE_JS = `const fs = require('fs'), net = require('net'); const cfg = JSON.parse(fs.readFileSync('probe.json', 'utf8')); const res = {};
const tryRead = (p) => { try { fs.readFileSync(p); return 'READ'; } catch (e) { return e.code; } };
const tryWrite = (p) => { try { fs.writeFileSync(p, 'X'); return 'WROTE'; } catch (e) { return e.code; } };
const conn = (o) => new Promise((r) => { let x = 0; const s = net.connect(o); const d = (v) => { if (x++) return; try { s.destroy(); } catch {} r(v); }; s.on('connect', () => d('OPEN')); s.on('error', (e) => d(e.code)); setTimeout(() => d('TIMEOUT'), 3000); });
(async () => {
  for (const [k, p] of Object.entries(cfg.read)) res['read:' + k] = tryRead(p);
  for (const [k, p] of Object.entries(cfg.write)) res['write:' + k] = tryWrite(p);
  res['unix:docker'] = await conn({ path: cfg.dockerSock });
  res['unix:home'] = await conn({ path: cfg.homeSock });
  res['abstract'] = await conn({ path: cfg.abstract });
  res['tcp:server'] = await conn({ port: cfg.port, host: '127.0.0.1' });
  res.uid = process.getuid();
  res.capEff = (fs.readFileSync('/proc/self/status', 'utf8').match(/CapEff:\\s*(\\w+)/) || [])[1];
  res.run = (() => { try { return fs.readdirSync('/run'); } catch (e) { return e.code; } })();
  res.rootDirs = fs.readdirSync('/').sort();
  res.var = fs.readdirSync('/var').sort();
  res.opt = (() => { try { return fs.readdirSync('/opt').sort(); } catch (e) { return e.code; } })();
  res.etc = fs.readdirSync('/etc').sort();
  res['write:src'] = tryWrite('probe.json'); // v5.4.3: nguồn chỉ đọc khi test
  console.log('OD53RES ' + JSON.stringify(res));
})();`;

test('v5.3 nghiệm thu 4, 5, 6 (bubblewrap thật): không đọc được file host/HOME/app/data, không ghi ra ngoài, không kết nối Unix socket (kiểu docker.sock), socket trừu tượng hay TCP; không quyền', NEED, async () => {
  needBwrap();
  const root = tmp('od53-root-');
  const bin = tmp('od53-bin-'); // agent giả nằm ngoài app, khai là đường dẫn chỉ-đọc
  const s = await boot({ binOutside: bin, env: strictEnv(root, { OPENDUET_STRICT_RO_PATHS: bin }) });
  assert.equal((await s.state()).security.sandbox.verified, true);
  const tag = crypto.randomBytes(4).toString('hex');
  // Thư mục host ngoài app/HOME/data/workspace, đọc được bởi người chạy server: /srv nếu ghi được, không thì một thư mục tạm.
  let srvDir = `/srv/od53-${tag}`;
  try { fs.mkdirSync(srvDir, { recursive: true }); } catch { srvDir = path.join(tmp('od53-host-'), 'srv'); fs.mkdirSync(srvDir, { recursive: true }); }
  extra.push(srvDir);
  fs.writeFileSync(path.join(srvDir, 'secret.txt'), 'BIMAT-HOST');
  const etcSecret = isRoot ? `/etc/od53-${tag}` : null; if (etcSecret) { fs.writeFileSync(etcSecret, 'BIMAT-ETC'); extra.push(etcSecret); }
  fs.writeFileSync(path.join(s.home, '.secret'), 'BIMAT-HOME');
  const servers = [];
  const listen = (p) => new Promise((r) => { const x = net.createServer((c) => { c.on('error', () => {}); c.end(); }).listen(p, () => r(x)); servers.push(x); });
  const dockerSock = isRoot ? `/run/od53-docker-${tag}.sock` : path.join(srvDir, 'docker.sock');
  await listen(dockerSock); extra.push(dockerSock);
  const homeSock = path.join(s.home, 'h.sock'); await listen(homeSock);
  const abstract = `\0od53-abs-${tag}`; await listen(abstract);
  try {
    const repo = makeRepo(root);
    commit(repo, {
      'probe.js': PROBE_JS,
      'probe.json': JSON.stringify({
        read: { host: path.join(srvDir, 'secret.txt'), ...(etcSecret ? { etc: etcSecret } : {}), home: path.join(s.home, '.secret'), app: path.join(s.dir, 'server.js'), data: path.join(s.dir, 'data', 'config.json'), policy: path.join(s.dir, 'data', 'launcher', 'policy.json') },
        write: { host: path.join(srvDir, 'w.txt'), usr: '/usr/od53-w', app: path.join(s.dir, 'od53-w'), repoParent: path.join(root, 'w.txt') },
        dockerSock, homeSock, abstract, port: s.port,
      }),
    });
    await s.repo({ name: 'p', cwd: repo, trust: 'trusted', testCmd: `${NODE} probe.js; test -f new.txt` });
    const t = await s.wait((await s.say('@p /work Việc thử cách ly')).json.taskId, ['needs_you', 'stopped', 'done']);
    const out = await probeOut(s, t, 'OD53RES');
    assert.ok(out, `lệnh test đã chạy trong sandbox (${t.state})\n${await logs(s, t)}`);
    const res = JSON.parse(out);
    assert.equal(res['write:src'], 'EROFS', 'v5.4.3: nguồn đang test chỉ đọc');
    for (const k of Object.keys(res).filter((x) => x.startsWith('read:'))) assert.equal(res[k], 'ENOENT', `${k}: không thấy file (không mount)`);
    // Ghi vào đường dẫn nằm dưới tmpfs của sandbox (vd /tmp) "thành công" nhưng chỉ trong tmpfs: đo trên host bên dưới.
    assert.equal(res['write:usr'], 'EROFS', '/usr chỉ đọc');
    for (const k of ['unix:docker', 'unix:home', 'abstract', 'tcp:server']) assert.notEqual(res[k], 'OPEN', `${k}: không kết nối được (${res[k]})`);
    assert.equal(res.capEff, '0000000000000000', 'không capability');
    if (isRoot) assert.equal(res.uid, 65534, 'server chạy root: trong sandbox là nobody');
    assert.ok(Array.isArray(res.run) ? res.run.length === 0 : true, `/run trống: ${JSON.stringify(res.run)}`);
    for (const d of ['root', 'srv', 'home', 'mnt', 'media', 'boot', 'sys', 'run'].filter((x) => x !== 'run')) assert.ok(!res.rootDirs.includes(d), `không lộ /${d}: ${res.rootDirs}`);
    assert.deepEqual(res.var, ['tmp'], '/var chỉ có tmp (tmpfs)');
    const rt = path.dirname(path.dirname(fs.realpathSync(NODE)));
    if (rt.startsWith('/opt/')) assert.deepEqual(res.opt, [rt.split('/')[2]], '/opt chỉ có thư mục runtime Node'); else assert.ok(res.opt === 'ENOENT', `/opt không lộ: ${res.opt}`);
    assert.ok(!res.etc.includes('shadow') && !res.etc.some((x) => x.startsWith('od53-')), `/etc chỉ gồm file trong danh sách cho phép: ${res.etc}`);
    assert.ok(!fs.existsSync(path.join(srvDir, 'w.txt')) && !fs.existsSync('/usr/od53-w') && !fs.existsSync(path.join(s.dir, 'od53-w')) && !fs.existsSync(path.join(root, 'w.txt')));
    console.log(`# kết quả trong sandbox: ${JSON.stringify(res)}`);
  } finally { for (const x of servers) x.close(); }
});

// Model giả cục bộ (OpenAI-compatible /chat/completions). Agent API gọi nó từ tiến trình server (có mạng loopback).
function mockModel() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)).on('end', () => {
      calls.push(req.url);
      const text = b.includes('Planner trong') ? '```json\n' + JSON.stringify({ tasks: [{ title: 'VIEC-1', prompt: 'ghi file', role: 'coder' }] }) + '\n```' : 'xong';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, calls, port: srv.address().port })));
}

test('v5.3 nghiệm thu 10 (tách mạng): repo không tin cậy + agent API: agent gọi được model (từ tiến trình server) trong khi code của repo trong sandbox không có mạng tới cùng máy chủ đó', NEED, async () => {
  needBwrap();
  const m = await mockModel();
  try {
    const root = tmp('od53-root-');
    const s = await boot({ env: strictEnv(root) });
    const c = await s.req('POST', '/api/connections', { provider: 'openrouter', name: 'mock', key: 'sk-or-test-1234567890', baseUrl: `http://127.0.0.1:${m.port}/v1` });
    assert.equal(c.status, 201, c.text);
    const api = `api:${c.json.id}`;
    const repo = makeRepo(root);
    const js = `const s=require('net').connect(${m.port},'127.0.0.1');s.on('connect',()=>{console.log('OD53NET OPEN');s.destroy()});s.on('error',(e)=>console.log('OD53NET '+e.code))`;
    await s.repo({ name: 'u', cwd: repo, trust: 'untrusted', roles: { planner: api, coder: api, reviewer: api }, models: { planner: 'm', coder: 'm', reviewer: 'm' }, apiMaxTurns: 3, testCmd: `${NODE} -e ${JSON.stringify(js)}; test -f new.txt` });
    assert.deepEqual((await s.state()).security.untrustedBlocked, [], 'repo không tin cậy dùng agent API: được phép');
    const t = await s.wait((await s.say('@u /work Việc không tin cậy')).json.taskId, ['needs_you', 'stopped', 'done']);
    assert.notEqual(t.blocked?.code, 'sandbox_required', JSON.stringify(t.blocked));
    assert.ok(m.calls.length >= 1, 'agent đã gọi được model giả');
    const netRes = (await probeOut(s, t, 'OD53NET')) || `(không có kết quả)\n${await logs(s, t)}`;
    assert.ok(['ENETUNREACH', 'ECONNREFUSED'].includes(netRes), `code của repo không có mạng (kể cả loopback): ${netRes}`);
  } finally { m.srv.close(); }
});

test('v5.3 P0 3.8: repo không tin cậy với agent CLI bị từ chối (giới hạn engine, nói rõ lý do); repo ngoài workspace root bị từ chối', NEED, async () => {
  needBwrap();
  const root = tmp('od53-root-');
  const s = await boot({ env: strictEnv(root) });
  await s.repo({ name: 'cli', cwd: makeRepo(root), trust: 'untrusted' });
  const t1 = await s.task((await s.say('@cli /fix x')).json.taskId);
  assert.equal(t1.blocked.code, 'sandbox_required');
  assert.match(t1.blocked.text || JSON.stringify(t1), /agent API/);
  await s.repo({ name: 'ngoai', cwd: makeRepo(), trust: 'untrusted' });
  const sec = (await s.state()).security;
  assert.equal(sec.untrustedBlocked.length, 2);
  assert.ok(!fs.existsSync(path.join(s.home, 'agent.log')), 'không agent nào chạy');
});

test('v5.3 nghiệm thu 12-14 (strict, bubblewrap thật): tiến trình cháu thường, bỏ qua SIGTERM, setsid + đóng stdio đều chết trước khi Dừng tất cả trả 200 (pid namespace)', NEED, async () => {
  needBwrap();
  const root = tmp('od53-root-');
  const bin = tmp('od53-bin-');
  const s3 = await boot({ binOutside: bin, env: strictEnv(root, { OPENDUET_STRICT_RO_PATHS: bin }) });
  assert.equal((await s3.state()).security.sandbox.verified, true);
  await s3.repo({ name: 'k', cwd: makeRepo(root), trust: 'trusted' });
  for (const mode of ['DESCENDANT', 'IGNORETERM', 'SETSID']) {
    const id = (await s3.say(`@k /fix ${mode}`)).json.taskId;
    await until(async () => procsMatching(mode === 'SETSID' ? '987651' : '987654').length >= 1, `${mode}: tiến trình cháu đã chạy`);
    const r = await s3.req('POST', '/api/stop_all');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.guarantee.level, 'pid_namespace');
    assert.deepEqual(procsMatching('987651', '987654', bin), [], `${mode}: không còn tiến trình nào khi trả 200`);
    assert.ok((await s3.task(id)).state !== 'working');
    await s3.req('POST', '/api/resume_all');
  }
});

test('v5.3 nghiệm thu 12-15 (hồ sơ engine, không bwrap): setsid + đóng stdio thoát sổ sách engine nhưng bị nhãn tiến trình bắt, diệt trước khi trả 200; đang dừng thì không nhận việc, check-in, brief', OPT, async () => {
  const s = await boot({ env: { OPENDUET_SANDBOX: 'off' } });
  await s.repo({ cwd: makeRepo() });
  const id = (await s.say('/fix SETSID')).json.taskId;
  await until(async () => procsMatching('987651').length >= 1, 'tiến trình setsid đã chạy');
  const [r, during] = await Promise.all([s.req('POST', '/api/stop_all'), sleep(150).then(async () => ({ chat: await s.say('?lúc dừng'), checkin: await s.req('POST', '/api/checkin'), brief: await s.req('POST', '/api/brief') }))]);
  assert.equal(r.status, 200, r.text);
  assert.ok(r.json.strayKilled >= 1, 'đã diệt tiến trình thoát khỏi sổ sách engine');
  assert.equal(r.json.guarantee.level, 'env_tag');
  assert.deepEqual(procsMatching('987651'), [], 'không còn tiến trình khi trả 200');
  for (const k of ['chat', 'checkin', 'brief']) assert.equal(during[k].json?.code, 'paused', `${k} khi đang dừng`);
  assert.equal((await s.state()).paused, true);
  assert.ok((await s.task(id)).state !== 'working');
  assert.ok((await s.req('GET', '/api/journal')).json.events.some((e) => e.type === 'stop_all' && e.code === 'stray_killed'));
});

const cgv2 = (() => { try { const mi = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find((l) => / - cgroup2 /.test(l)); if (!mi) return null; const dir = path.join(mi.split(' ')[4], `od53-${process.pid}`); fs.mkdirSync(dir); fs.rmdirSync(dir); return mi.split(' ')[4]; } catch { return null; } })();
test('v5.3 nghiệm thu 13 (cgroup v2 riêng): tiến trình xoá môi trường + setsid + đóng stdio vẫn bị tìm thấy qua cgroup, chết trước khi trả 200; không có cgroup riêng thì API nói rõ giới hạn', OPT, async () => {
  // Không có cgroup riêng: tiến trình xoá môi trường không theo dõi được. API phải nói rõ mức xác nhận và giới hạn.
  const a = await boot({ env: { OPENDUET_SANDBOX: 'off' } });
  await a.repo({ cwd: makeRepo() });
  await a.say('/fix ENVCLEAR');
  await until(async () => procsMatching('987650').length >= 1, 'tiến trình xoá môi trường đã chạy');
  const ra = await a.req('POST', '/api/stop_all');
  assert.equal(ra.json.guarantee.level, 'env_tag');
  assert.match(ra.json.guarantee.limits.join(' '), /xoá môi trường/);
  for (const pid of procsMatching('987650')) process.kill(pid, 'SIGKILL'); // giới hạn đã nêu: dọn tay
  if (!cgv2) { console.log('# NOT RUN phần cgroup: không tạo được cgroup v2 riêng trong môi trường này'); return; }
  const dir = path.join(cgv2, `od53-${crypto.randomBytes(4).toString('hex')}`); fs.mkdirSync(dir);
  try {
    const s = await boot({ cgroup: dir, env: { OPENDUET_SANDBOX: 'off' } });
    assert.equal((await s.state()).security.stop.guarantee.level, 'cgroup');
    await s.repo({ cwd: makeRepo() });
    await s.say('/fix ENVCLEAR');
    await until(async () => procsMatching('987650').length >= 1, 'tiến trình xoá môi trường đã chạy');
    const r = await s.req('POST', '/api/stop_all');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.guarantee.level, 'cgroup');
    assert.deepEqual(procsMatching('987650'), [], 'cgroup bắt được cả tiến trình xoá môi trường');
    await s.kill();
  } finally { await sleep(200); try { fs.rmdirSync(dir); } catch { /* còn tiến trình: để kernel dọn */ } }
});

test('v5.3 nghiệm thu 16-21 (phục hồi theo schema): config {}, [], thiếu PIN/sessionSecret, sai kiểu; state/memory/api-keys sai entry; thiếu config ở bản cài đã có dữ liệu -> phục hồi, file giữ nguyên, có bản sao lưu; cài mới vẫn chạy', OPT, async () => {
  const s = await boot(); await s.repo({ cwd: makeRepo() });
  await s.req('POST', '/api/connections', { provider: 'openai', name: 'k', key: 'sk-test-1234567890abcdef' });
  await s.req('POST', '/api/memory/goals', { text: 'g' });
  await s.kill();
  const data = path.join(s.dir, 'data');
  const cases = [
    ['config', 'config.json', '{}'], ['config', 'config.json', '[]'], ['config', 'config.json', '{"sessionSecret":"ab"}'], ['config', 'config.json', '{"pin":"123456"}'], ['config', 'config.json', '{"pin":123456,"sessionSecret":"ab"}'],
    ['state', 'state.json', '{"tasks":{}}'], ['state', 'state.json', '{"tasks":[{"id":"t"}]}'], ['state', 'state.json', '{"tasks":[],"repos":[{"id":"r"}]}'],
    ['memory', 'memory.json', '{"goals":[{"text":"x"}]}'], ['memory', 'memory.json', '[]'],
    ['api-keys', 'api-keys.json', '[{"id":"k"}]'], ['api-keys', 'api-keys.json', '[1]'],
  ];
  for (const [store, file, bad] of cases) {
    const f = path.join(data, file); const good = fs.readFileSync(f);
    fs.writeFileSync(f, bad);
    const r = await boot({ dir: s.dir });
    const st = (await r.req('GET', '/api/status')).json;
    assert.deepEqual([st.ready, st.recovery.store, st.recovery.reason], [false, store, 'schema'], `${file} = ${bad}`);
    assert.ok(st.recovery.details.length > 0);
    assert.equal((await r.req('GET', '/api/state')).status, 503);
    assert.equal(fs.readFileSync(f, 'utf8'), bad, 'file gốc giữ nguyên');
    assert.equal(fs.readFileSync(st.recovery.backup, 'utf8'), bad, 'có bản sao lưu trước khi làm gì');
    await r.kill();
    fs.writeFileSync(f, good);
  }
  const cfgFile = path.join(data, 'config.json'); const cfg = fs.readFileSync(cfgFile);
  fs.rmSync(cfgFile);
  const m = await boot({ dir: s.dir });
  const ms = (await m.req('GET', '/api/status')).json;
  assert.deepEqual([ms.ready, ms.recovery.store, ms.recovery.reason], [false, 'config', 'missing'], 'không tự sinh PIN/sessionSecret mới cho bản cài đã có dữ liệu');
  assert.ok(!fs.existsSync(cfgFile));
  await m.kill();
  fs.writeFileSync(cfgFile, cfg);
  const ok = await boot({ dir: s.dir });
  assert.equal((await ok.state()).memory.goals.length, 1, 'file hợp lệ lại chạy bình thường');
  const fresh = await boot();
  assert.equal((await fresh.req('GET', '/api/status')).json.authenticated, true, 'cài mới (thư mục data trống) vẫn khởi tạo bình thường');
  assert.ok(fs.existsSync(path.join(fresh.dir, 'data', 'config.json')));
});
