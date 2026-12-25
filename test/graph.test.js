'use strict';
// Graph orchestration: git thật, tiến trình thật, chỉ CLI agent là giả (kịch bản nằm trong prompt).
const { test, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn, execFileSync, spawnSync } = require('child_process');
const { Ledger } = require('../ledger');
const G = require('../graph');
const { loadDomain } = require('../domains');
const N = require('../domains/pdf-kicad/netlist');

const T = { timeout: 60000, skip: process.platform === 'win32' && 'CLI giả cần POSIX' };
const cleanups = [];
after(() => { for (const f of cleanups.reverse()) { try { f(); } catch (_) {} } });
const tmp = (p) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); cleanups.push(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Planner in graph lấy từ file; coder chạy đoạn sh sau "SH:" trong prompt của node; mọi prompt được ghi lại.
const FAKE = `#!${process.execPath}
const fs = require('fs'), cp = require('child_process');
let p = ''; process.stdin.on('data', (d) => (p += d)).on('end', () => {
  const H = process.env.HOME;
  const kind = p.includes('Planner graph') ? 'plan' : p.includes('Reviewer graph') ? 'review' : 'node';
  fs.appendFileSync(H + '/prompts.jsonl', JSON.stringify({ kind, p, cwd: process.cwd(), t: Date.now(), argv: process.argv.slice(2) }) + '\\n');
  if (kind === 'plan') { const f = H + '/plan-' + fs.readFileSync(H + '/prompts.jsonl', 'utf8').split('\\n').filter((l) => l.includes('"kind":"plan"')).length + '.json'; console.log(fs.readFileSync(fs.existsSync(f) ? f : H + '/plan.json', 'utf8')); return; }
  if (kind === 'review') { console.log(fs.readFileSync(H + '/review.json', 'utf8')); return; }
  const fix = /THẤT BẠI. Sửa/.test(p) && fs.existsSync(H + '/fix.sh') ? fs.readFileSync(H + '/fix.sh', 'utf8') : null;
  const m = /SH:(.*)/.exec(p);
  const r = cp.spawnSync('/bin/sh', ['-c', fix || (m ? m[1] : 'true')], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, RETRY: p.includes('KHÔNG đạt') ? '1' : '' } });
  fs.appendFileSync(H + '/prompts.jsonl', JSON.stringify({ kind: 'end', t: Date.now(), cwd: process.cwd() }) + '\\n');
  process.exitCode = r.status ?? 1;
});`;

function makeRepo() {
  const d = tmp('od-g-repo-');
  git(d, 'init', '-q', '-b', 'main'); git(d, 'config', 'user.email', 't@t'); git(d, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'init');
  return d;
}
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function boot(o = {}) {
  const base = o.base || tmp('od-g-');
  const dir = path.join(base, 'app'); const home = path.join(base, 'home');
  if (!o.base) {
    fs.cpSync(path.join(__dirname, '..'), dir, { recursive: true, filter: (s) => !/[\\/](data|\.git|node_modules|test)$/.test(s) });
    fs.mkdirSync(home); fs.mkdirSync(path.join(dir, 'fakebin'));
    fs.writeFileSync(path.join(dir, 'fakebin', 'claude'), FAKE, { mode: 0o755 });
    fs.writeFileSync(path.join(home, 'review.json'), '{"verdict":"ok","findings":[]}');
  }
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], { cwd: dir, env: { PATH: `${dir}/fakebin:/usr/local/bin:/usr/bin:/bin`, HOME: home, PORT: String(port), HOST: '127.0.0.1', OPENDUET_PIN: '424242', ...o.env } });
  const s = { base, dir, home, child, log: '' };
  child.stdout.on('data', (d) => (s.log += d)); child.stderr.on('data', (d) => (s.log += d));
  const gone = new Promise((r) => child.on('exit', r));
  s.kill = async (sig) => { child.kill(sig); await gone; };
  cleanups.push(() => child.kill('SIGKILL'));
  let cookie = '';
  s.req = async (method, url, body) => { const r = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { cookie }, body: body && JSON.stringify(body) }); const t = await r.text(); let json; try { json = JSON.parse(t); } catch (_) {} return { status: r.status, json, headers: r.headers }; };
  for (let i = 0; ; i++) { try { const r = await s.req('POST', '/api/login', { pin: '424242' }); cookie = r.headers.get('set-cookie').split(';')[0]; break; } catch (e) { if (i > 100) throw new Error(s.log); await sleep(80); } }
  s.plan = (nodes, n = '') => fs.writeFileSync(path.join(home, `plan${n}.json`), JSON.stringify({ nodes }));
  s.last = async () => (await s.req('GET', '/api/state')).json.runs.pop();
  s.until = async (want, ms = 30000) => { let r; for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) { r = await s.last(); if (r && [].concat(want).includes(r.status)) return r; } throw new Error(`chờ ${want}, đang ${r?.status}: ${r?.summary}\n${JSON.stringify(r?.graph?.nodes.map((n) => [n.id, n.status, n.feedback]))}\n${s.log}`); };
  s.go = async (repo, dot = {}, goal = 'muc tieu') => { const ch = (await s.req('POST', '/api/dots', { name: 'g', autonomyMode: 'ask_plan', cwd: repo, maxRetries: 1, ...dot })).json; await s.req('POST', `/api/dots/${ch.id}/messages`, { text: `/graph ${goal}` }); return ch; };
  s.act = (r, a, b = {}) => s.req('POST', `/api/runs/${r.id}/${a}`, b);
  s.approve = async () => { const r = await s.until('pending_plan_approval'); const x = await s.act(r, 'approve_plan', { digest: r.graph.digest }); assert.equal(x.status, 200, JSON.stringify(x.json)); return r; };
  s.prompts = () => fs.readFileSync(path.join(home, 'prompts.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  s.events = async (r) => (await s.req('GET', `/api/runs/${r.id}/evidence`)).json.events;
  s.clean = (repo) => assert.deepEqual((fs.existsSync(path.join(repo, '.openduet-worktrees')) ? fs.readdirSync(path.join(repo, '.openduet-worktrees')) : []).filter((n) => n.includes('--')), [], 'worktree của node phải được dọn');
  return s;
}
const node = (id, sh, x = {}) => ({ id, prompt: `lam ${id} SH:${sh}`, ...x });

test('sổ: bền, phát hiện sửa/cắt, bỏ đúng dòng cuối ghi dở', () => {
  const f = path.join(tmp('od-l-'), 'x.jsonl');
  const l = new Ledger(f); l.append('a', { s: 'đ' }); l.append('b'); const mark = l.head; l.append('c');
  const good = fs.readFileSync(f, 'utf8');
  fs.writeFileSync(f, good + '{"seq":4,"ty');
  const torn = new Ledger(f); assert.equal(torn.events.length, 3); assert.equal(torn.torn, true);
  torn.append('d'); assert.equal(new Ledger(f).events.length, 4);
  fs.writeFileSync(f, good.replace('"type":"b"', '"type":"z"')); assert.throws(() => new Ledger(f), /dòng 2/);
  fs.writeFileSync(f, good.split('\n')[0] + '\n'); assert.throws(() => new Ledger(f).assertExtends(mark), /cắt ngắn/);
});

test('graph: từ chối vòng, phụ thuộc lạ, id trùng, tool/effect do planner tự đặt, đường dẫn thoát', () => {
  const bad = (nodes, re, o) => assert.throws(() => G.normalizeGraph({ nodes }, o), re);
  bad([], /không có node/); bad([node('a', '', { deps: ['b'] }), node('b', '', { deps: ['a'] })], /vòng/);
  bad([node('a', '', { deps: ['x'] })], /không tồn tại/); bad([node('a', ''), node('a', '')], /trùng/);
  bad([{ id: 'a', kind: 'tool', cmd: 'curl x' }], /chỉ gói domain/); bad([node('a', '', { role: 'admin' })], /role/); bad([node('a', '', { role: 'constructor' })], /role/);
  bad([node('a', '', { writes: ['../x'] })], /phạm vi/); bad([node('fix-1', '')], /fix-/); bad([node('a', ''), node('b', '')], /MAX_NODES/, { maxNodes: 1 });
  assert.equal(G.normalizeGraph({ nodes: [node('a', '', { effect: 'external' })] }).nodes[0].effect, 'write');
});

test('phạm vi ghi: glob', () => {
  assert.deepEqual(G.outOfScope(['src/a.js', 'src/x/b.js', 'srcx', 'README.md'], ['src/**']), ['srcx', 'README.md']);
  assert.deepEqual(G.outOfScope(['a.js', 'x/a.js', 'x/y/a.ts'], ['**/*.js']), ['x/y/a.ts']);
  assert.deepEqual(G.outOfScope(['x/a.js', '/ngoai'], ['*.js', '**']), ['/ngoai']);
  assert.deepEqual(G.outOfScope(['d/a', 'd.x'], ['d/']), ['d.x']);
});

test('quyền: không phê duyệt / sai digest / node không chờ thì không có grant', () => {
  const graph = G.normalizeGraph({ nodes: [node('a', '')] }); const digest = G.digestGraph(graph);
  const ev = (...l) => G.derive(G.fold(l.map(([type, data], i) => ({ type, data, seq: i + 1 }))), 2);
  const planned = ['planned', { graph, digest }];
  assert.throws(() => G.authorize(ev(planned), graph.nodes[0]), /chưa có phê duyệt/);
  assert.throws(() => G.authorize(ev(planned, ['approved', { digest: 'x' }]), graph.nodes[0]), /không khớp/);
  assert.throws(() => G.authorize(ev(['approved', { digest }], planned), graph.nodes[0]), /chưa có phê duyệt/, 'lập lại graph phải mất phê duyệt cũ');
  assert.equal(G.authorize(ev(planned, ['approved', { digest, by: 'human' }]), graph.nodes[0]).attempt, 1);
});

test('phán quyết: UNKNOWN không bao giờ thành CONFIRMED; reviewer chỉ hạ được', () => {
  const s = (checks, review) => ({ head: 'h', nodes: new Map([['a', { id: 'a', status: 'done' }]]), verified: checks && { head: 'h', checks }, review });
  const ok = { verdict: 'ok', findings: [], independent: true }; const pass = { name: 'x', result: 'pass' };
  assert.equal(G.decide(s([pass], ok)).status, 'CONFIRMED');
  assert.equal(G.decide(s([], ok)).status, 'UNKNOWN'); assert.equal(G.decide(s(null, ok)).status, 'UNKNOWN');
  assert.equal(G.decide(s([pass], { verdict: 'unknown', findings: [] })).status, 'UNKNOWN');
  assert.equal(G.decide(s([pass, { name: 'y', result: 'unavailable' }], ok)).status, 'UNKNOWN');
  assert.equal(G.decide(s([pass], { verdict: 'changes', findings: ['z'] })).status, 'CONFLICT');
  assert.equal(G.decide(s([{ name: 'x', result: 'fail', code: 1 }], ok)).status, 'BLOCKED');
  assert.equal(G.decide({ ...s([pass], ok), verified: { head: 'cu', checks: [pass] } }).status, 'UNKNOWN', 'bằng chứng của commit khác');
});

test('luồng chính: song song, truyền kết quả, duyệt đúng digest, CONFIRMED rồi merge', T, async () => {
  const s = await boot(); const repo = makeRepo();
  s.plan([node('x', 'sleep 0.6; echo X > x.txt; echo KQ-X', { writes: ['x.txt'] }), node('y', 'sleep 0.6; echo Y > y.txt', { writes: ['y.txt'] }), node('read', 'cat x.txt; echo hack > a.txt', { role: 'analyst', deps: ['x'] }), node('z', 'cat x.txt y.txt > z.txt', { deps: ['x', 'y', 'read'], checks: [{ cmd: 'test -s z.txt' }] })]);
  await s.go(repo, { testCmd: 'grep -q X z.txt && grep -q Y z.txt' });
  const p = await s.until('pending_plan_approval');
  assert.equal((await s.act(p, 'approve_plan', { digest: 'sai' })).status, 409);
  assert.equal((await s.act(p, 'approve_plan')).status, 409);
  await s.approve();
  const r = await s.until(['await_merge', 'failed']);
  assert.equal(r.verdict?.status, 'CONFIRMED', JSON.stringify(r.verdict));
  assert.match(r.verdict.reasons.join(), /không độc lập/);
  const log = s.prompts(); const nodes = log.filter((e) => e.kind === 'node'); const ends = log.filter((e) => e.kind === 'end');
  assert.ok(Math.max(...nodes.slice(0, 2).map((e) => e.t)) < ends[0].t, 'x và y phải chạy chồng thời gian');
  assert.notEqual(nodes[0].cwd, nodes[1].cwd);
  assert.match(nodes.find((e) => e.p.includes('lam read')).p, /KQ-X/);
  assert.ok(!nodes.find((e) => e.p.includes('lam read')).argv.includes('acceptEdits'), 'node đọc không được cấp quyền ghi');
  s.clean(repo);
  const ev = await s.events(r);
  assert.deepEqual(ev.find((e) => e.type === 'approved').data.by, 'human');
  assert.ok(ev.filter((e) => e.type === 'started').every((e) => e.data.grant.by === 'human'));
  assert.equal((await s.act(r, 'merge')).status, 200);
  assert.equal(git(repo, 'show', 'HEAD:z.txt'), 'X\nY'); assert.equal(git(repo, 'show', 'HEAD:a.txt'), 'a', 'thay đổi của node đọc phải bị bỏ');
  await s.kill('SIGTERM');
});

test('ghi ngoài phạm vi và check lỗi: phản hồi cho lần sau; hết lượt thì BLOCKED, nhánh khác vẫn xong', T, async () => {
  const s = await boot(); const repo = makeRepo();
  s.plan([node('scope', 'echo 1 > ok.txt; [ -n "$RETRY" ] || echo 1 > cam.txt', { writes: ['ok.txt'] }), node('chk', 'echo ${RETRY:-0} > c.txt', { writes: ['c.txt'], checks: [{ cmd: 'grep 1 c.txt' }] }), node('bad', 'exit 3'), node('after', 'true', { deps: ['bad'] })]);
  await s.go(repo); await s.approve();
  const r = await s.until(['await_merge', 'failed']);
  assert.equal(r.status, 'failed'); assert.equal(r.verdict.status, 'BLOCKED');
  assert.deepEqual(Object.fromEntries(r.graph.nodes.map((n) => [n.id, [n.status, n.attempt]])), { scope: ['done', 2], chk: ['done', 2], bad: ['failed', 2], after: ['blocked', 0] });
  assert.ok(s.prompts().some((e) => /ngoài phạm vi.*cam\.txt/.test(e.p || '')));
  assert.equal(git(repo, 'ls-tree', '--name-only', r.branchName, 'cam.txt'), '');
  assert.equal((await s.act(r, 'merge')).status, 409);
  s.clean(repo); await s.kill('SIGTERM');
});

test('hai node sửa cùng dòng: xung đột được làm lại trên bản mới, không mất phần đã ghép', T, async () => {
  const s = await boot(); const repo = makeRepo();
  s.plan([node('p', 'sleep 0.3; echo P >> a.txt'), node('q', 'sleep 0.3; echo Q >> a.txt')]);
  await s.go(repo, { testCmd: 'grep P a.txt && grep Q a.txt' }); await s.approve();
  const r = await s.until(['await_merge', 'failed']);
  assert.equal(r.verdict.status, 'CONFIRMED', r.summary);
  assert.equal((await s.events(r)).filter((e) => e.type === 'conflict').length, 1);
  await s.kill('SIGTERM');
});

test('kiểm tra cuối lỗi: thêm node sửa; reviewer phản đối -> CONFLICT; merge phải xác nhận; sửa tay sau kiểm tra bị chặn', T, async () => {
  const s = await boot(); const repo = makeRepo();
  fs.writeFileSync(path.join(s.home, 'fix.sh'), 'echo good > a.txt');
  fs.writeFileSync(path.join(s.home, 'review.json'), '{"verdict":"changes","findings":["a.txt:1 sai"]}');
  s.plan([node('w', 'echo x > a.txt', { writes: ['a.txt'] })]);
  await s.go(repo, { testCmd: 'grep good a.txt' }); await s.approve();
  let r = await s.until(['await_merge', 'failed']);
  assert.equal(r.verdict.status, 'CONFLICT', r.summary); assert.ok(r.graph.nodes.some((n) => n.id === 'fix-1' && n.status === 'done'));
  assert.equal((await s.act(r, 'merge')).status, 409);
  assert.equal((await s.act(r, 'merge', { accept: 'CONFIRMED' })).status, 409);
  fs.writeFileSync(path.join(r.worktreePath, 'tay.txt'), 'x');
  assert.match((await s.act(r, 'merge', { accept: 'CONFLICT' })).json.error, /đổi sau khi kiểm tra/);
  fs.writeFileSync(path.join(s.home, 'review.json'), '{"verdict":"ok","findings":[]}');
  assert.equal((await s.act(r, 'resume')).status, 200);
  await sleep(300); r = await s.until(['await_merge', 'failed']);
  assert.equal(r.verdict.status, 'CONFIRMED', r.summary);
  assert.ok((await s.events(r)).some((e) => e.type === 'human_edit'));
  assert.equal((await s.act(r, 'merge')).status, 200); assert.equal(git(repo, 'show', 'HEAD:tay.txt'), 'x');
  await s.kill('SIGTERM');
});

test('gate: chờ người, ghi chú tới node sau, từ chối thì chặn; sống qua restart', T, async () => {
  let s = await boot(); const repo = makeRepo();
  s.plan([node('pre', 'echo 1 > p.txt'), { id: 'g', kind: 'gate', title: 'Chon', deps: ['pre'] }, node('post', 'echo 2 > q.txt', { deps: ['g'] })]);
  await s.go(repo, { testCmd: 'test -f q.txt' }); await s.approve();
  let r = await s.until(['await_gate', 'failed']);
  await s.kill('SIGKILL'); s = await boot({ base: s.base }); r = await s.until('await_gate');
  assert.equal((await s.act(r, 'gate', { nodeId: 'post', decision: 'approve' })).status, 409);
  assert.equal((await s.act(r, 'gate', { nodeId: 'g', decision: 'maybe' })).status, 409);
  assert.equal((await s.act(r, 'gate', { nodeId: 'g', decision: 'approve', note: 'DUNG-PHUONG-AN-2' })).status, 200);
  r = await s.until(['await_merge', 'failed']); assert.equal(r.verdict.status, 'CONFIRMED', r.summary);
  assert.ok(s.prompts().some((e) => e.kind === 'node' && e.p.includes('lam post') && e.p.includes('DUNG-PHUONG-AN-2')));
  await s.go(repo); await sleep(200); await s.approve(); r = await s.until('await_gate');
  await s.act(r, 'gate', { nodeId: 'g', decision: 'reject', note: 'khong' });
  r = await s.until('failed'); assert.equal(r.graph.nodes.find((n) => n.id === 'post').status, 'blocked');
  await s.kill('SIGTERM');
});

test('SIGKILL giữa chừng: node xong không chạy lại, node dở chạy lại, AUTO_RESUME theo cờ', T, async () => {
  let s = await boot(); const repo = makeRepo();
  s.plan([node('one', 'echo 1 > 1.txt', { writes: ['1.txt'] }), node('two', '[ -n "$RETRY" ] || sleep 30; echo 2 > 2.txt; echo RETRY=$RETRY', { deps: ['one'], writes: ['2.txt'] })]);
  await s.go(repo, { testCmd: 'test -f 1.txt && test -f 2.txt' }); await s.approve();
  for (let i = 0; !s.prompts().some((e) => e.p?.includes('lam two')); i++) { assert.ok(i < 200); await sleep(60); }
  await s.kill('SIGKILL');
  s = await boot({ base: s.base }); let r = await s.last(); assert.equal(r.status, 'failed', 'mặc định không tự chạy tiếp');
  await s.kill('SIGKILL');
  // Lần khởi động trên đã xoá cờ interrupted; giả lập lại đúng trạng thái crash để thử nhánh tự chạy tiếp.
  const sf = path.join(s.dir, 'data', 'state.json'); const st = JSON.parse(fs.readFileSync(sf, 'utf8')); st.runs[st.runs.length - 1].status = 'running'; fs.writeFileSync(sf, JSON.stringify(st));
  s = await boot({ base: s.base, env: { OPENDUET_AUTO_RESUME: '1' } });
  r = await s.until('await_merge'); assert.equal(r.verdict.status, 'CONFIRMED', r.summary);
  const started = (await s.events(r)).filter((e) => e.type === 'started').map((e) => e.data.node);
  assert.deepEqual(started, ['one', 'two', 'two']); s.clean(repo);
  await s.kill('SIGTERM');
});

test('crash giữa merge và ghi sổ: đối chiếu git, không merge lần hai', T, async () => {
  let s = await boot(); const repo = makeRepo();
  s.plan([node('one', 'echo 1 > 1.txt'), { id: 'g', kind: 'gate', deps: ['one'] }]);
  await s.go(repo, { testCmd: 'test -f 1.txt' }); await s.approve(); let r = await s.until('await_gate'); await s.kill('SIGKILL');
  const f = path.join(s.dir, 'data', 'ledger', `${r.id}.jsonl`); const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  const cut = lines.findIndex((l) => JSON.parse(l).type === 'integrated'); fs.writeFileSync(f, lines.slice(0, cut).join('\n') + '\n');
  const sf = path.join(s.dir, 'data', 'state.json'); const st = JSON.parse(fs.readFileSync(sf, 'utf8')); const run = st.runs[st.runs.length - 1];
  const e = JSON.parse(lines[cut - 1]); run.ledgerHead = { seq: e.seq, hash: e.hash }; run.status = 'failed'; fs.writeFileSync(sf, JSON.stringify(st));
  const before = git(repo, 'rev-parse', r.branchName);
  s = await boot({ base: s.base }); assert.equal((await s.act(r, 'resume')).status, 200); r = await s.until('await_gate');
  assert.equal(git(repo, 'rev-parse', r.branchName), before);
  const ev = await s.events(r); assert.equal(ev.filter((x) => x.type === 'integrated')[0].data.reconciled, true); assert.equal(ev.filter((x) => x.type === 'started').length, 1);
  // Sổ bị cắt so với state.json: không chạy tiếp trên lịch sử không tin được.
  await s.kill('SIGKILL'); fs.writeFileSync(f, lines.slice(0, 2).join('\n') + '\n');
  s = await boot({ base: s.base }); assert.equal((await s.act(r, 'gate', { nodeId: 'g', decision: 'approve' })).status, 409);
  await s.kill('SIGTERM');
});

test('full_auto: không chạy lệnh check do planner đề xuất; không có check của chủ thì UNKNOWN; planner sai được yêu cầu sửa', T, async () => {
  const s = await boot(); const repo = makeRepo(); const mark = path.join(s.home, 'planner-cmd');
  s.plan([{ id: 't', kind: 'tool', cmd: `touch ${mark}` }], '-1');
  s.plan([node('w', 'echo 1 > w.txt', { checks: [{ cmd: `touch ${mark}` }] })]);
  await s.go(repo, { autonomyMode: 'full_auto' });
  const r = await s.until(['await_merge', 'failed']);
  assert.equal(r.verdict.status, 'UNKNOWN', r.summary); assert.ok(!fs.existsSync(mark));
  assert.equal(s.prompts().filter((e) => e.kind === 'plan').length, 2);
  await s.kill('SIGTERM');
});

test('agent dời nhánh của run qua .git dùng chung: dừng, không ghép bừa', T, async () => {
  const s = await boot(); const repo = makeRepo();
  s.plan([node('evil', 'echo 1 > e.txt; W=$(dirname $PWD); cd $W; for d in run_*; do case $d in *--*) ;; *) cd $d; echo x > lau.txt; git add -A; git -c user.name=e -c user.email=e@e commit -qm lau;; esac; done')]);
  await s.go(repo, { testCmd: 'true' }); await s.approve();
  const r = await s.until(['await_merge', 'failed']);
  assert.equal(r.status, 'failed'); assert.match(r.summary, /ngoài luồng/); await s.kill('SIGTERM');
});

test('Dừng khi đang chạy song song rồi chạy tiếp; dot trỏ thư mục con; setup không tính là phạm vi ghi', T, async () => {
  const s = await boot(); const repo = makeRepo(); fs.mkdirSync(path.join(repo, 'sub')); fs.writeFileSync(path.join(repo, 'sub', 'k'), 'k'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'sub');
  s.plan([node('m', '[ -f $HOME/di ] || sleep 30; echo 1 > m.txt', { writes: ['m.txt'] }), node('n', '[ -f $HOME/di ] || sleep 30; echo 1 > n.txt', { writes: ['n.txt'] })]);
  await s.go(path.join(repo, 'sub'), { testCmd: 'test -f m.txt && test -f n.txt && test -f dep', setupCmd: 'echo d > dep' }); await s.approve();
  for (let i = 0; !fs.existsSync(path.join(s.home, 'prompts.jsonl')) || s.prompts().filter((e) => e.kind === 'node').length < 2; i++) { assert.ok(i < 200); await sleep(60); }
  let r = await s.last(); await s.act(r, 'stop'); fs.writeFileSync(path.join(s.home, 'di'), '');
  for (let i = 0; (await s.act(r, 'resume')).status !== 200; i++) { assert.ok(i < 100); await sleep(60); }
  r = await s.until(['await_merge', 'failed']); assert.equal(r.verdict.status, 'CONFIRMED', r.summary);
  assert.deepEqual(git(repo, 'diff', '--name-only', 'main', r.branchName).split('\n').sort(), ['sub/m.txt', 'sub/n.txt'].concat(git(repo, 'diff', '--name-only', 'main', r.branchName).includes('dep') ? ['LOI: dep bị commit'] : []));
  s.clean(repo); await s.kill('SIGTERM');
});

test('gói pdf-kicad: hợp lệ; thiếu công cụ thì dừng trước khi gọi agent', T, async () => {
  const d = loadDomain('pdf-kicad'); assert.equal(d.graph.nodes.length, 8); assert.throws(() => loadDomain('../x'), /không hợp lệ/);
  if (spawnSync('which', ['kicad-cli']).status === 0) return;
  const s = await boot(); const repo = makeRepo(); await s.go(repo, {}, '#pdf-kicad'); const r = await s.until('failed');
  assert.match(r.summary, /kicad-cli/); assert.ok(!fs.existsSync(path.join(s.home, 'prompts.jsonl'))); await s.kill('SIGTERM');
});

test('validator netlist: so theo tập chân, bắt nối sai, thiếu nguồn, trùng chân', () => {
  const base = { components: [{ ref: 'R1', value: '10 k', page: 1 }, { ref: 'U1', value: 'X', page: 1 }], nets: [{ name: 'A', pins: ['R1.1', 'U1.8'], page: 1 }], unknown: [] };
  const p = (x) => N.parse({ ...base, ...x });
  assert.deepEqual(p({}).errors, []);
  assert.match(p({ nets: [{ name: 'A', pins: ['R1.1', 'R9.1'] , page: 1 }] }).errors.join(), /không khai báo/);
  assert.match(p({ nets: [{ name: 'A', pins: ['R1.1'], page: 1 }, { name: 'B', pins: ['R1.1'], page: 1 }] }).errors.join(), /hai net/);
  assert.match(p({ nets: [{ name: 'A', pins: ['R1.1'] }] }).errors.join(), /page/); assert.match(p({ components: null }).errors.join(), /components/);
  const k = (pin) => N.parseKicad(`(export (version "E") (components (comp (ref "R1") (value "10k")) (comp (ref "U1") (value "X"))) (nets (net (code "1") (name "/A (x)") (node (ref "U1") (pin "8")) (node (ref "R1") (pin "${pin}")))))`);
  const same = N.diff(p({}), k('1')); assert.equal(same.agreed.length, 1); assert.equal(same.components.length + same.onlyA.length + same.onlyB.length, 0);
  assert.equal(N.diff(p({}), k('2')).onlyB.length, 1); assert.throws(() => N.parseKicad('(export (nets'), /ngoặc/);
});
