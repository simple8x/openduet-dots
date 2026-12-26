'use strict';
// Test nghiệm thu v5.3 mức đơn vị (REVIEW_FINDINGS_v5.2 mục 4): sandbox (1-4, 7, 8), recovery (16-19), journal (22-25),
// theo dõi tiến trình độc lập. Không gọi LLM, không mạng ngoài.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const SL = require('../core/strict-launcher');
const launcher = require('../core/launcher');
const schema = require('../core/schema');
const { Journal } = require('../core/journal');
const { ProcTracker, TAG } = require('../core/proctrack');
const { procsMatching } = require('../testlib/e2e');

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'od53-')));
const engineArgs = (cwd, app, data, cmd = ['sh', '-c', 'x']) => ['--die-with-parent', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', '--ro-bind', app, app, '--tmpfs', data, '--chdir', cwd, '--', ...cmd];
function world() {
  const root = tmp();
  const app = path.join(root, 'app'); const wroot = path.join(root, 'roots'); const ws = path.join(wroot, 'run_ws1'); const tmpDir = path.join(root, 't'); const home = path.join(root, 'home');
  for (const d of [app, path.join(app, 'data'), wroot, ws, tmpDir, home]) fs.mkdirSync(d, { recursive: true });
  const policy = { appDir: app, dataDir: path.join(app, 'data'), tmpDir, home, network: 'none', roots: [wroot], writableBinds: [], roPaths: [], envAllow: [] };
  return { root, app, ws, wroot, tmpDir, home, policy };
}
const build = (w, cwd, pol = {}) => SL.buildStrict(engineArgs(cwd, w.app, w.policy.dataDir), { ...w.policy, ...pol }, {});
const refused = (fn, re) => assert.throws(fn, (e) => e.exit === 126 && (!re || re.test(e.message)));

test('v5.3 nghiệm thu 1 (workspace allow-root): nhận workspace trong root; từ chối /etc, /var/lib, /, thư mục cha của app/HOME/data, ngoài root', () => {
  const w = world();
  assert.equal(build(w, w.ws).cwd, w.ws);
  for (const bad of ['/etc', '/var/lib', '/', w.root, path.dirname(w.app), w.home, w.policy.dataDir, w.app]) refused(() => build(w, bad), null);
  const out = path.join(w.root, 'ngoai'); fs.mkdirSync(out);
  refused(() => build(w, out), /ngoài mọi workspace root/);
  for (const r of ['/', '/etc', '/var/lib', '/tmp', w.root, path.dirname(w.app), w.home, w.app, w.policy.dataDir]) assert.throws(() => SL.normalizePolicy({ ...w.policy, roots: [r] }), (e) => e.exit === 126, `root ${r}`);
});

test('v5.3 nghiệm thu 2 (symlink escape): workspace là symlink trỏ ra ngoài root bị từ chối sau realpath; symlink trong root vẫn dùng được', () => {
  const w = world();
  const out = path.join(w.root, 'ngoai'); fs.mkdirSync(out);
  fs.symlinkSync(out, path.join(w.wroot, 'link-ra-ngoai'));
  fs.symlinkSync('/etc', path.join(w.wroot, 'link-etc'));
  refused(() => build(w, path.join(w.wroot, 'link-ra-ngoai')), /ngoài mọi workspace root/);
  refused(() => build(w, path.join(w.wroot, 'link-etc')), null);
  fs.symlinkSync(w.ws, path.join(w.wroot, 'link-trong'));
  assert.equal(build(w, path.join(w.wroot, 'link-trong')).cwd, w.ws, 'symlink trong root: dùng đường dẫn thật');
  // root khai bằng symlink tới thư mục hệ thống cũng bị từ chối
  fs.symlinkSync('/usr', path.join(w.root, 'root-usr'));
  assert.throws(() => SL.normalizePolicy({ ...w.policy, roots: [path.join(w.root, 'root-usr')] }), (e) => e.exit === 126);
});

test('v5.3 nghiệm thu 3 (git metadata escape): .git/commondir trỏ tới /, thư mục cha của app, HOME, data, /etc, /var/lib bị từ chối TRƯỚC khi dựng tham số', () => {
  const w = world();
  const gd = path.join(w.wroot, 'repo', '.git', 'worktrees', 'r1'); fs.mkdirSync(gd, { recursive: true });
  fs.writeFileSync(path.join(w.ws, '.git'), `gitdir: ${gd}\n`);
  for (const target of ['/', path.dirname(w.app), w.home, w.policy.dataDir, '/etc', '/var/lib', w.root]) {
    fs.writeFileSync(path.join(gd, 'commondir'), `${target}\n`);
    refused(() => build(w, w.ws), null);
  }
  // gitdir trỏ thẳng ra ngoài root
  const outGit = path.join(w.root, 'ngoai-git'); fs.mkdirSync(outGit);
  fs.writeFileSync(path.join(w.ws, '.git'), `gitdir: ${outGit}\n`);
  refused(() => build(w, w.ws), null);
  fs.writeFileSync(path.join(w.ws, '.git'), 'rác\n');
  refused(() => build(w, w.ws), /gitdir/);
  // v5.3.2 (B2): commondir hợp lệ nhưng worktree chưa đăng ký (không có liên kết ngược) vẫn bị từ chối.
  fs.writeFileSync(path.join(w.ws, '.git'), `gitdir: ${gd}\n`);
  fs.writeFileSync(path.join(gd, 'commondir'), '../..\n');
  refused(() => build(w, w.ws), /gitdir|đăng ký/);
});

test('v5.3 nghiệm thu 4 (mount audit): mọi bind ghi có nguồn = đích = đường dẫn thật, không che/lộ vùng bảo vệ; tham số dựng sai bị kiểm toán chặn', () => {
  const w = world();
  const bindDir = path.join(w.root, 'cache'); fs.mkdirSync(bindDir);
  const { args, mounts } = build(w, w.ws, { writableBinds: [{ path: bindDir, purpose: 'cache build' }] });
  const rw = mounts.filter((m) => m.type === 'rw');
  // v5.3.1: thư mục không phải worktree của run (không có .git trỏ về thư mục git chung) chỉ đọc với lệnh không phải git.
  assert.deepEqual(rw.map((m) => m.dest), [bindDir]); // v5.3.3 (F4): TMPDIR riêng không còn bind ghi cho lệnh không phải git của engine
  assert.ok(mounts.some((m) => m.type === 'ro' && m.dest === w.ws));
  for (const m of rw) { assert.equal(m.src, m.dest); assert.equal(fs.realpathSync(m.src), m.src); }
  for (const m of mounts) if (m.type === 'ro' || m.type === 'rw') assert.ok(!m.dest.startsWith(w.app) && !w.app.startsWith(m.dest + '/') && m.dest !== '/', `không lộ app: ${m.dest}`);
  const P = SL.normalizePolicy(w.policy);
  const base = args.slice(0, args.indexOf('--chdir'));
  const tail = ['--chdir', w.ws, '--', 'sh'];
  for (const bad of [['--bind', '/', '/'], ['--bind', '/etc', '/etc'], ['--ro-bind', w.app, w.app], ['--bind', w.policy.dataDir, w.policy.dataDir], ['--dev-bind', '/', '/'], ['--bind', w.home, w.home]]) {
    assert.throws(() => SL.auditMounts([...base, ...bad, ...tail], P), (e) => e.exit === 126, bad.join(' '));
  }
  assert.throws(() => SL.auditMounts(base.filter((a) => a !== '--unshare-net').concat(tail), P), /unshare-net/);
  assert.throws(() => SL.auditMounts(base.filter((a, i) => a !== '--cap-drop' && base[i - 1] !== '--cap-drop').concat(tail), P), /cap-drop/);
});

test('v5.3 P0 3.4: bind ghi phải có mục đích; từ chối /, thư mục cha app/HOME/data, vùng hệ thống, kho chứng thực; chỉ-đọc không nhận socket', () => {
  const w = world();
  const ok = path.join(w.root, 'cache'); fs.mkdirSync(ok);
  assert.throws(() => SL.normalizePolicy({ ...w.policy, writableBinds: [{ path: ok, purpose: '' }] }), /mục đích/);
  for (const p of ['/', '/etc', '/usr/local', w.root, path.dirname(w.app), w.home, w.policy.dataDir]) assert.throws(() => SL.normalizePolicy({ ...w.policy, writableBinds: [{ path: p, purpose: 'x' }] }), (e) => e.exit === 126, p);
  for (const c of ['.ssh', '.aws', '.config/gh', '.claude']) { const d = path.join(w.root, 'h2', c); fs.mkdirSync(d, { recursive: true }); assert.throws(() => SL.normalizePolicy({ ...w.policy, writableBinds: [{ path: d, purpose: 'x' }] }), /chứng thực/, c); }
  assert.throws(() => SL.normalizePolicy({ ...w.policy, writableBinds: [{ path: w.wroot, purpose: 'x' }] }), /workspace root/);
  const sock = path.join(w.root, 's.sock');
  const srv = require('net').createServer().listen(sock);
  return new Promise((r) => srv.on('listening', r)).then(() => {
    assert.throws(() => SL.normalizePolicy({ ...w.policy, roPaths: [sock] }), /socket/);
    for (const p of ['/run', '/proc', w.app, w.home, w.tmpDir]) assert.throws(() => SL.normalizePolicy({ ...w.policy, roPaths: [p] }), (e) => e.exit === 126, p);
    srv.close();
  });
});

test('v5.3 nghiệm thu 7 (env secret deny): thêm GH_TOKEN, ANTHROPIC_API_KEY, AWS_SECRET_ACCESS_KEY… vào danh sách thêm: khởi động bị từ chối; ở bộ khởi chạy vẫn bị chặn', () => {
  const w = world();
  for (const n of ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'OPENAI_API_KEY', 'NPM_TOKEN', 'DB_PASSWORD', 'GOOGLE_APPLICATION_CREDENTIALS', 'SSH_AUTH_SOCK', 'SESSION_COOKIE', 'MY_PRIVATE_KEY']) {
    assert.throws(() => launcher.prepare({ appDir: w.app, dataDir: w.policy.dataDir, env: { OPENDUET_STRICT_ENV_ALLOW: n } }), /bí mật/, n);
    assert.equal(SL.envAllowed(n, [n]), false, n);
  }
  assert.equal(SL.envAllowed('DATABASE_URL', ['DATABASE_URL']), true, 'tên không giống bí mật vẫn thêm được');
});

// bwrap "cấu hình sai": nhận tham số nhưng bỏ qua cách ly.
const FAKE_BWRAP = `#!${process.execPath}
const a = process.argv.slice(2); const c = a[a.indexOf('--chdir') + 1]; const cmd = a.slice(a.indexOf('--') + 1);
const r = require('child_process').spawnSync(cmd[0], cmd.slice(1), { cwd: c, stdio: 'inherit' });
process.exit(r.status ?? 1);
`;
test('v5.3 nghiệm thu 8 (probe completeness): bwrap bỏ qua cách ly -> từng mục failed; không tạo được tệp canh gác -> not_tested; không bao giờ verified nhờ mảng rỗng', async () => {
  const w = world();
  const fb = tmp(); fs.writeFileSync(path.join(fb, 'bwrap'), FAKE_BWRAP, { mode: 0o755 });
  const oldPath = process.env.PATH; const oldHome = process.env.HOME;
  process.env.PATH = `${fb}:${oldPath}`;
  const wrap = (cmd, args, cwd) => ['bwrap', ['--chdir', cwd, '--', cmd, ...args]];
  try {
    const cfg = { tmpDir: w.tmpDir, network: 'none', roots: [w.wroot] };
    const r = await launcher.probe({ wrap, appDir: w.app, dataDir: w.policy.dataDir, cfg, allowedEnv: () => true });
    assert.equal(r.verified, false);
    for (const k of ['writeHost', 'readHost', 'writeApp', 'readApp', 'writeData', 'readData', 'writeHome', 'readHome', 'unixSocket', 'abstractSocket', 'tcp', 'canonicalReadOnly']) assert.equal(r.checks[k], 'failed', k);
    assert.equal(r.checks.workspaceWritable, 'passed');
    // HOME và data không tồn tại: không tạo được tệp canh gác -> not_tested (không phải passed)
    process.env.HOME = path.join(w.root, 'khong-co-home');
    const r2 = await launcher.probe({ wrap, appDir: w.app, dataDir: path.join(w.app, 'khong-co-data'), cfg, allowedEnv: () => true });
    for (const k of ['writeHome', 'readHome', 'writeData', 'readData']) assert.equal(r2.checks[k], 'not_tested', k);
    assert.equal(r2.verified, false);
    assert.ok(r2.failed.includes('writeHome'));
    const r3 = await launcher.probe({ wrap, appDir: w.app, dataDir: w.policy.dataDir, cfg: { ...cfg, roots: [] }, allowedEnv: () => true });
    assert.equal(r3.verified, false, 'không có root: không kiểm được');
  } finally { process.env.PATH = oldPath; process.env.HOME = oldHome; }
  assert.deepEqual(fs.readdirSync(w.wroot), ['run_ws1'], 'dọn thư mục probe');
});

test('v5.3 nghiệm thu 16-19 (schema): config {}, [], thiếu PIN, thiếu sessionSecret, sai kiểu; state/memory/api-keys sai cấu trúc hay sai entry đều có lỗi; bản hợp lệ thì không', () => {
  const good = { pin: '123456', sessionSecret: 'ab12' };
  assert.deepEqual(schema.config(good), []);
  for (const bad of [{}, [], { pin: '123456' }, { sessionSecret: 'ab' }, { pin: 123456, sessionSecret: 'ab' }, { pin: '12a', sessionSecret: 'ab' }, { pin: '1', sessionSecret: 'zz!' }, null, 'x']) assert.ok(schema.config(bad).length > 0, JSON.stringify(bad));
  const task = { id: 't1', state: 'working', kind: 'work', objective: 'o', steps: [], updates: [], createdAt: 'x' };
  assert.deepEqual(schema.state({ tasks: [task], repos: [{ id: 'r', cwd: '/x', trust: 'trusted' }] }), []);
  for (const bad of [{ tasks: {} }, { tasks: [1] }, { tasks: [{ ...task, state: 'lạ' }] }, { tasks: [{ ...task, steps: null }] }, { tasks: [{ id: 't' }] }, { repos: [{ id: 'r' }] }, { repos: [{ id: 'r', cwd: '/x', trust: 'maybe' }] }, { paused: 'yes' }, { idem: [] }, []]) assert.ok(schema.state(bad).length > 0, JSON.stringify(bad));
  assert.deepEqual(schema.memory({ goals: [{ id: 'g', source: 'user', text: 't' }] }), []);
  for (const bad of [[], { goals: {} }, { rules: [{ source: 'user' }] }, { facts: [{ id: 'f', source: 1 }] }, { facts: ['x'] }]) assert.ok(schema.memory(bad).length > 0, JSON.stringify(bad));
  assert.deepEqual(schema.apiKeys([{ id: 'k', provider: 'openai', key: 'sk', baseUrl: 'https://x' }]), []);
  for (const bad of [{}, [1], [{ id: 'k' }], [{ id: 'k', provider: 'openai', key: 1, baseUrl: 'x' }], [{ provider: 'openai', key: '', baseUrl: 'x' }]]) assert.ok(schema.apiKeys(bad).length > 0, JSON.stringify(bad));
});

// ---------- Journal ----------
const ev = (seq, at, extra = {}) => JSON.stringify({ seq, at, type: 'x', ...extra });
const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-12-01T00:00:00.000Z';
const CUT = '2026-06-01T00:00:00.000Z';
// Toàn bộ byte đã lưu trữ (theo thứ tự manifest) + file chính.
function allBytes(j) {
  const m = JSON.parse(fs.readFileSync(j.manifestFile, 'utf8'));
  return Buffer.concat([...m.segments.map((s) => fs.readFileSync(path.join(j.archiveDir, s.name))), fs.existsSync(j.file) ? fs.readFileSync(j.file) : Buffer.alloc(0)]);
}

test('v5.3 nghiệm thu 22 (journal 120k sự kiện): lưu trữ theo khối, bộ nhớ giữ có chặn (không tỉ lệ với kích thước file); không sự kiện nào mất', () => {
  const d = tmp(); const f = path.join(d, 'journal.jsonl');
  const N = 120000; const lines = [];
  for (let i = 1; i <= N; i++) lines.push(ev(i, i <= 100000 ? OLD : NEW, { count: i }));
  fs.writeFileSync(f, lines.join('\n') + '\n');
  const original = fs.readFileSync(f); const size = original.length;
  const j = new Journal(f);
  j.stats.bytesRead = 0; j.stats.peakHeld = 0;
  const r = j.archive(CUT);
  assert.equal(r.ok, true); assert.equal(r.moved, 100000);
  assert.ok(j.stats.peakHeld <= 2 * 64 * 1024 + 4096, `bộ nhớ giữ tối đa ${j.stats.peakHeld} byte (file ${size} byte)`);
  assert.ok(j.stats.bytesRead <= 4 * size, `byte đọc ${j.stats.bytesRead} (tuyến tính, ≤ 4 lần file: quét + chép + kiểm sha256 + ghi phần còn lại)`);
  assert.deepEqual(allBytes(j), original, 'segment + file chính = đúng từng byte ban đầu');
  assert.deepEqual(j.read(0, 2).events.map((e) => e.seq), [100001, 100002]);
  assert.equal(new Journal(f).seq, N);
});

test('v5.3 nghiệm thu 22b (journal ~40 MB, heap V8 giới hạn 24 MB): lưu trữ vẫn chạy xong (cách đọc cả file vào bộ nhớ sẽ hết heap)', () => {
  const d = tmp(); const f = path.join(d, 'journal.jsonl');
  const fd = fs.openSync(f, 'w'); const pad = 'p'.repeat(60);
  for (let b = 0; b < 50; b++) { const chunk = []; for (let i = 1; i <= 10000; i++) { const n = b * 10000 + i; chunk.push(ev(n, n <= 400000 ? OLD : NEW, { code: pad })); } fs.writeSync(fd, chunk.join('\n') + '\n'); }
  fs.closeSync(fd);
  const size = fs.statSync(f).size;
  assert.ok(size > 35e6, `file ${size} byte`);
  const script = `const { Journal } = require(${JSON.stringify(path.join(__dirname, '..', 'core', 'journal.js'))}); const j = new Journal(${JSON.stringify(f)}); const r = j.archive(${JSON.stringify(CUT)}); console.log(JSON.stringify({ ok: r.ok, moved: r.moved, peak: j.stats.peakHeld, heap: process.memoryUsage().heapUsed }));`;
  const out = require('child_process').execFileSync(process.execPath, ['--max-old-space-size=24', '-e', script], { encoding: 'utf8' });
  const res = JSON.parse(out);
  assert.deepEqual([res.ok, res.moved], [true, 400000], out);
  assert.equal(new Journal(f).seq, 500000);
});

test('v5.3 nghiệm thu 23 (gap, trùng, dòng hỏng, seq lùi): chép nguyên văn sang segment, ghi bất thường vào manifest, không sự kiện nào âm thầm mất', () => {
  const d = tmp(); const f = path.join(d, 'journal.jsonl');
  const body = [ev(1, OLD), ev(2, OLD), '{hỏng', ev(2, OLD), ev(5, OLD), ev(4, OLD), 'không phải json', ev(6, OLD), ev(7, NEW), '{dở dang'].join('\n') + '\n' + ev(8, NEW);
  fs.writeFileSync(f, body);
  const j = new Journal(f);
  const r = j.archive(CUT);
  assert.equal(r.ok, true); assert.equal(r.moved, 8);
  assert.deepEqual(r.anomalies, { corrupt: 2, gaps: 2, duplicates: 1, outOfOrder: 1 }, '1,2,2(trùng),5(gap),4(lùi),6(gap so với 4)');
  assert.equal(allBytes(j).toString(), body, 'mọi byte còn nguyên (kể cả dòng cuối chưa có xuống dòng: không lưu trữ)');
  assert.ok(fs.readFileSync(f, 'utf8').startsWith(ev(7, NEW)));
  const m = JSON.parse(fs.readFileSync(j.manifestFile, 'utf8'));
  assert.deepEqual([m.segments[0].firstSeq, m.segments[0].lastSeq, m.lastSeq], [1, 6, 6]);
  assert.equal(j.verifyArchive({ full: true }).ok, true);
});

test('v5.3 nghiệm thu 24 (crash ở từng bước): sau khởi động lại không mất, không trùng ngoài kiểm soát (segment mồ côi đổi tên, không tính)', () => {
  for (const step of ['segment_written', 'manifest_written', 'main_tmp', 'main_renamed']) {
    const d = tmp(); const f = path.join(d, 'journal.jsonl');
    const body = [1, 2, 3, 4].map((i) => ev(i, OLD)).concat([5, 6].map((i) => ev(i, NEW))).join('\n') + '\n';
    fs.writeFileSync(f, body);
    const j = new Journal(f);
    j.crashAt = step;
    assert.throws(() => j.archive(CUT), /crash giả lập/, step);
    // "khởi động lại": đối tượng mới, ghi thêm sự kiện rồi lưu trữ lại
    const j2 = new Journal(f);
    assert.equal(j2.seq, 6, `${step}: seq không lùi`);
    j2.append({ type: 'sau-crash' });
    const r = j2.archive(CUT);
    assert.equal(r.ok, true, `${step}: ${r.code}`);
    const all = allBytes(j2).toString();
    assert.ok(all.startsWith(body), `${step}: không mất byte nào`);
    const seqs = all.trim().split('\n').map((l) => JSON.parse(l).seq);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6, 7], `${step}: không trùng`);
    const files = fs.readdirSync(j2.archiveDir);
    if (step === 'segment_written') assert.ok(files.some((x) => x.includes('.orphan-')), 'segment mồ côi được giữ, đổi tên');
    assert.equal(JSON.parse(fs.readFileSync(j2.manifestFile, 'utf8')).pending, null);
    assert.equal(j2.verifyArchive({ full: true }).ok, true);
  }
});

test('v5.3 P1 journal: lưu trữ hỏng (segment thiếu/cắt cụt/sai sha256, manifest hỏng, file lưu trữ kiểu v5.2) -> không lưu trữ, không cắt file chính', () => {
  const mk = () => {
    const d = tmp(); const f = path.join(d, 'journal.jsonl');
    fs.writeFileSync(f, [1, 2].map((i) => ev(i, OLD)).join('\n') + '\n');
    const j = new Journal(f); assert.equal(j.archive(CUT).moved, 2);
    fs.appendFileSync(f, ev(3, OLD) + '\n' + ev(4, NEW) + '\n');
    return j;
  };
  const cases = {
    segment_missing: (j) => fs.rmSync(path.join(j.archiveDir, 'seg-000001.jsonl')),
    segment_size_mismatch: (j) => fs.truncateSync(path.join(j.archiveDir, 'seg-000001.jsonl'), 5),
    segment_checksum_mismatch: (j) => { const p = path.join(j.archiveDir, 'seg-000001.jsonl'); const b = fs.readFileSync(p); b[2] = b[2] === 0x41 ? 0x42 : 0x41; fs.writeFileSync(p, b); },
    manifest_invalid: (j) => fs.writeFileSync(j.manifestFile, '{"version":1}'),
    legacy_archive_present: (j) => fs.writeFileSync(j.legacyArchive, ev(0, OLD) + '\n'),
  };
  for (const [code, damage] of Object.entries(cases)) {
    const j = mk(); damage(j);
    const before = fs.readFileSync(j.file);
    const r = j.archive(CUT);
    assert.deepEqual([r.ok, r.code], [false, code]);
    assert.deepEqual(fs.readFileSync(j.file), before, `${code}: file chính giữ nguyên`);
  }
});

test('v5.3 nghiệm thu 25 (nhiều chu kỳ): seq liên tục giữa các segment, sha256 từng segment khớp, segment + file chính = mọi sự kiện đúng thứ tự', () => {
  const d = tmp(); const f = path.join(d, 'journal.jsonl');
  const j = new Journal(f);
  const real = Date.prototype.toISOString;
  let all = 0;
  for (let cycle = 0; cycle < 5; cycle++) {
    const at = `2026-0${cycle + 1}-15T00:00:00.000Z`;
    Date.prototype.toISOString = function () { return at; }; // eslint-disable-line no-extend-native
    try { for (let i = 0; i < 50; i++) { j.append({ type: 'c', count: cycle }); all++; } } finally { Date.prototype.toISOString = real; }
    assert.equal(j.archive(`2026-0${cycle + 1}-20T00:00:00.000Z`).moved, 50);
  }
  const m = JSON.parse(fs.readFileSync(j.manifestFile, 'utf8'));
  assert.equal(m.segments.length, 5);
  m.segments.forEach((s, i) => { assert.equal(s.firstSeq, i * 50 + 1); assert.equal(s.lastSeq, (i + 1) * 50); assert.deepEqual(s.anomalies, { corrupt: 0, gaps: 0, duplicates: 0, outOfOrder: 0 }); assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(j.archiveDir, s.name))).digest('hex'), s.sha256); });
  assert.deepEqual(allBytes(j).toString().trim().split('\n').map((l) => JSON.parse(l).seq), Array.from({ length: all }, (_, i) => i + 1));
  assert.equal(j.verifyArchive({ full: true }).ok, true);
});

// ---------- Theo dõi tiến trình ----------
test('v5.3 P0 Dừng tất cả (đơn vị): tiến trình mang nhãn đã setsid và đóng stdio vẫn được tìm thấy và diệt; tiến trình không mang nhãn không bị đụng', async () => {
  const env = {};
  const t = new ProcTracker({ env });
  assert.ok(env[TAG] && t.tag === env[TAG]);
  const run = (tag, mark) => spawn('setsid', ['/bin/sh', '-c', `exec </dev/null >/dev/null 2>&1; sleep ${mark}`], { stdio: 'ignore', detached: true, env: { ...process.env, ...(tag ? { [TAG]: tag } : {}) } });
  const a = run(t.tag, '987640'); const b = run(null, '987641'); a.unref(); b.unref();
  await new Promise((r) => setTimeout(r, 300));
  const found = t.scan();
  const untagged = procsMatching('987641');
  assert.ok(found.some((p) => p.why === 'tag'), JSON.stringify(found));
  assert.ok(untagged.length && !found.some((p) => untagged.includes(p.pid)), 'không mang nhãn: không thuộc lần chạy này');
  assert.ok(t.kill(found) >= 1);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(t.scan(), []);
  assert.deepEqual(procsMatching('987640'), [], 'tiến trình mang nhãn đã chết');
  assert.deepEqual(procsMatching('987641'), untagged, 'tiến trình không mang nhãn còn nguyên');
  for (const pid of untagged) process.kill(pid, 'SIGKILL');
  assert.equal(t.guarantee('engine').level, t.cgroup?.dedicated ? 'cgroup' : 'env_tag');
  assert.equal(t.guarantee('strict').level, t.cgroup?.dedicated ? 'cgroup' : 'pid_namespace');
});
