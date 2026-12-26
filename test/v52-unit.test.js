'use strict';
// Test hồi quy v5.2 mức đơn vị: bộ khởi chạy chặt, chính sách khởi chạy, rào chắn Dừng tất cả, nạp trạng thái quan trọng,
// journal (mở đọc đuôi, đọc tìm nhị phân, lưu trữ), bỏ khoá idempotency hết hạn. Không gọi LLM, không mạng ngoài.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildStrict, envAllowed } = require('../core/strict-launcher');
const launcher = require('../core/launcher');
const { loadCritical, StateCorruptError } = require('../core/store');
const { Journal, IdemStore } = require('../core/journal');
const { Worker } = require('../core/worker');

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'od52-')));
// Đúng dạng tham số sandbox.js (engine) tạo ra.
const engineArgs = (cwd, app, data, cmd = ['sh', '-c', 'x']) => ['--die-with-parent', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', '--ro-bind', app, app, '--tmpfs', data, '--chdir', cwd, '--', ...cmd];

// v5.3: chính sách có workspace root (ws nằm trong root), không còn --ro-bind "/" (nhìn file theo danh sách cho phép).
function world() {
  const root = tmp();
  const app = path.join(root, 'app'); const wroot = path.join(root, 'roots'); const ws = path.join(wroot, 'ws'); const tmpDir = path.join(root, 't'); const home = path.join(root, 'home');
  for (const d of [app, wroot, ws, tmpDir, home]) fs.mkdirSync(d, { recursive: true });
  const policy = { appDir: app, dataDir: path.join(app, 'data'), tmpDir, home, network: 'none', roots: [wroot], writableBinds: [], roPaths: [], envAllow: [] };
  return { root, app, ws, wroot, tmpDir, home, policy };
}
const pairs = (args, flag) => { const out = []; args.forEach((a, i) => { if (a === flag) out.push(args[i + 1]); }); return out; };

test('v5.2→v5.3 P0 sandbox: tham số chặt: không lộ "/" (không --dev-bind, không --ro-bind /), không mount app/data, tách user/mạng/pid, chỉ workspace + TMPDIR riêng ghi được', () => {
  const w = world();
  const { args, cwd } = buildStrict(engineArgs(w.ws, w.app, w.policy.dataDir), w.policy, {});
  const cut = args.indexOf('--');
  const opts = args.slice(0, cut);
  assert.ok(!opts.includes('--dev-bind'), 'không bind gốc host ghi được');
  assert.ok(!pairs(opts, '--ro-bind').includes('/'), 'v5.3: không lộ cả "/" (kể cả chỉ đọc)');
  assert.ok(!opts.includes(w.app) && !opts.includes(w.policy.dataDir), 'v5.3: không mount app, không mount data');
  for (const f of ['--unshare-net', '--new-session', '--unshare-ipc', '--unshare-user', '--disable-userns', '--cap-drop']) assert.ok(opts.includes(f), f);
  // v5.3.3 (F4): lệnh không phải git của engine: TMPDIR riêng là tmpfs riêng của lần chạy (không thấy vùng tạm engine).
  assert.deepEqual(pairs(opts, '--tmpfs'), ['/tmp', '/var/tmp', '/dev/shm', w.home, w.tmpDir]);
  // v5.3.1 (workspace ghi được riêng cho từng run): thư mục không phải worktree run_* thì chỉ đọc với lệnh không phải git.
  assert.deepEqual(pairs(opts, '--bind'), [], 'không bind ghi nào từ host');
  assert.ok(pairs(opts, '--ro-bind').includes(w.ws), 'thư mục không phải worktree của run: chỉ đọc');
  assert.equal(cwd, w.ws);
  assert.deepEqual(args.slice(cut + 1), ['sh', '-c', 'x']);
  const host = buildStrict(engineArgs(w.ws, w.app, w.policy.dataDir), { ...w.policy, network: 'host' }, {});
  assert.ok(!host.args.includes('--unshare-net'), 'mạng host chỉ khi bạn chọn');
});

test('v5.2→v5.3 P0 sandbox: worktree git: bind thêm thư mục git chung (trong root); workspace trong/chứa app, "/" hay ngoài root bị từ chối; tham số lạ bị từ chối', () => {
  const w = world();
  // v5.3.2 (B2): worktree phải là worktree git ĐÃ ĐĂNG KÝ do engine đặt trong <repo>/.openduet-worktrees; cấu trúc giả bị từ chối.
  const repoGit = path.join(w.wroot, 'repo', '.git'); fs.mkdirSync(path.join(repoGit, 'worktrees', 'r1'), { recursive: true });
  fs.writeFileSync(path.join(repoGit, 'worktrees', 'r1', 'commondir'), '../..\n');
  fs.writeFileSync(path.join(w.ws, '.git'), `gitdir: ${path.join(repoGit, 'worktrees', 'r1')}\n`);
  assert.throws(() => buildStrict(engineArgs(w.ws, w.app, w.policy.dataDir), w.policy, {}), (e) => e.exit === 126, 'worktree giả (chưa đăng ký) bị từ chối');
  const { execFileSync: x } = require('child_process');
  const g = (cwd, ...a) => x('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...a], { cwd, stdio: 'ignore' });
  const repo = path.join(w.wroot, 'real'); fs.mkdirSync(repo); g(repo, 'init', '-q'); g(repo, 'commit', '-q', '--allow-empty', '-m', 'i');
  const wt = path.join(repo, '.openduet-worktrees', 'run_r1'); g(repo, 'worktree', 'add', '-q', '--detach', wt);
  const common = path.join(repo, '.git');
  assert.deepEqual(pairs(buildStrict(engineArgs(wt, w.app, w.policy.dataDir), w.policy, {}).args, '--bind'), [wt], 'agent: chỉ worktree ghi được (TMPDIR là tmpfs riêng)');
  assert.deepEqual(pairs(buildStrict(engineArgs(wt, w.app, w.policy.dataDir, ['git', 'add', '-A']), w.policy, {}, { trustedCaller: true }).args, '--bind'), [w.tmpDir, wt, common], 'git do server gọi: thêm .git chung');
  const inApp = path.join(w.app, 'repo'); fs.mkdirSync(inApp);
  assert.throws(() => buildStrict(engineArgs(inApp, w.app, w.policy.dataDir), w.policy, {}), (e) => e.exit === 126);
  assert.throws(() => buildStrict(engineArgs(w.root, w.app, w.policy.dataDir), w.policy, {}), (e) => e.exit === 126, 'workspace chứa app');
  assert.throws(() => buildStrict(engineArgs('/', w.app, w.policy.dataDir, ['sh']), w.policy, {}), (e) => e.exit === 126);
  assert.throws(() => buildStrict(['--dev-bind', '/', '/', '--', 'sh'], w.policy, {}), (e) => e.exit === 125, 'giao diện engine đổi: từ chối');
  const probe = buildStrict(['--die-with-parent', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', '--tmpfs', w.policy.dataDir, '--chdir', '/', '--', 'true'], w.policy, {});
  assert.deepEqual(probe.args.slice(-3), ['/', '--', 'true'], 'phép thử bwrap của sandbox.js lúc nạp vẫn chạy được');
  assert.deepEqual(pairs(probe.args, '--bind'), []); // v5.3.3 (F4): TMPDIR riêng là tmpfs riêng
  assert.ok(pairs(probe.args, '--tmpfs').includes(w.tmpDir));
});

test('v5.2→v5.3 P0 sandbox: môi trường con chỉ gồm tên được phép; biến bí mật của host không đi qua; danh sách thêm KHÔNG vượt được danh sách chặn', () => {
  const w = world();
  const env = { PATH: '/usr/bin', HOME: '/h', LC_ALL: 'C', GIT_INDEX_FILE: '/x', GIT_TOKEN: 'S1', GH_TOKEN: 'S2', ANTHROPIC_API_KEY: 'S3', AWS_SECRET_ACCESS_KEY: 'S4', MY_HOST_SECRET: 'S5', DATABASE_URL: 'S6', OPENDUET_PIN: 'S7' };
  const out = buildStrict(engineArgs(w.ws, w.app, w.policy.dataDir), w.policy, env).env;
  assert.deepEqual(Object.keys(out).sort(), ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_0', 'GIT_CONFIG_VALUE_1', 'GIT_INDEX_FILE', 'HOME', 'LC_ALL', 'PATH', 'TMPDIR']);
  assert.equal(out.TMPDIR, w.tmpDir);
  assert.ok(!Object.values(out).some((v) => /^S\d$/.test(v)));
  const extra = buildStrict(engineArgs(w.ws, w.app, w.policy.dataDir), { ...w.policy, envAllow: ['DATABASE_URL', 'GH_TOKEN', 'ANTHROPIC_API_KEY'] }, env).env;
  assert.equal(extra.DATABASE_URL, 'S6');
  assert.ok(!('GH_TOKEN' in extra) && !('ANTHROPIC_API_KEY' in extra), 'v5.3: danh sách chặn bí mật xét trước');
  assert.equal(envAllowed('GIT_ASKPASS_TOKEN'), false);
});

test('v5.2→v5.3 P0 sandbox: chính sách khởi chạy: giá trị sai bị từ chối; strict thiếu workspace root bị từ chối; engine không cài shim; strict cài shim trước PATH', () => {
  const w = world();
  const dataDir = path.join(w.app, 'data'); fs.mkdirSync(dataDir);
  const S = { OPENDUET_SANDBOX_PROFILE: 'strict', OPENDUET_STRICT_WORKSPACE_ROOTS: w.wroot };
  assert.throws(() => launcher.prepare({ appDir: w.app, dataDir, env: { OPENDUET_SANDBOX_PROFILE: 'loose' } }), /engine hoặc strict/);
  assert.throws(() => launcher.prepare({ appDir: w.app, dataDir, env: { ...S, OPENDUET_STRICT_NETWORK: 'some' } }), /none hoặc host/);
  assert.throws(() => launcher.prepare({ appDir: w.app, dataDir, env: { OPENDUET_STRICT_HOME_BINDS: '/x' } }), /OPENDUET_STRICT_WRITABLE_BINDS/);
  assert.throws(() => launcher.prepare({ appDir: w.app, dataDir, env: { OPENDUET_STRICT_ENV_ALLOW: 'OPENDUET_PIN' } }), /không hợp lệ/);
  assert.throws(() => launcher.prepare({ appDir: w.app, dataDir, env: { OPENDUET_SANDBOX_PROFILE: 'strict' } }), /OPENDUET_STRICT_WORKSPACE_ROOTS/);
  const e1 = { PATH: '/usr/bin' };
  assert.equal(launcher.prepare({ appDir: w.app, dataDir, env: e1 }).profile, 'engine');
  assert.equal(e1.PATH, '/usr/bin', 'hồ sơ engine: không đổi PATH');
  const e2 = { PATH: '/usr/bin', ...S, OPENDUET_BWRAP_REAL: '/khong/co' };
  const cfg = launcher.prepare({ appDir: w.app, dataDir, env: e2 });
  assert.ok(e2.PATH.startsWith(cfg.launcherDir + path.delimiter));
  assert.equal(e2.TMPDIR, cfg.tmpDir);
  assert.equal((fs.statSync(path.join(cfg.launcherDir, 'bwrap')).mode & 0o777).toString(8), '700');
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg.launcherDir, 'policy.json'), 'utf8')).network, 'none', 'mặc định strict: không mạng');
});

test('v5.2→v5.3 P0 sandbox: tự kiểm không đạt khi engine không bọc lệnh bằng bwrap (không báo cách ly giả)', async () => {
  const w = world();
  const r = await launcher.probe({ wrap: (c, a) => [c, a], appDir: w.app, dataDir: path.join(w.app, 'data'), cfg: { tmpDir: w.tmpDir, network: 'none', roots: [w.wroot] }, allowedEnv: () => true });
  assert.equal(r.verified, false);
  assert.match(r.error, /không bọc lệnh/);
  assert.deepEqual(fs.readdirSync(w.app), [], 'không để lại tệp canh gác');
});

test('v5.2 P0 Dừng tất cả: rào chắn chỉ xong khi engine gỡ hết mục dừng và luồng; quá hạn bạn đặt thì báo chưa xác nhận', async () => {
  const orchestrator = { stoppers: new Map([['run_a', new Set([{}])]]), busy: new Map([['run_a', 1]]) };
  const worker = new Worker({ orchestrator, engine: {}, git: {}, getRepo() {}, getRules: () => [], getTask() {}, journal: { append() {} }, onChange() {} });
  const tasks = [{ id: 't', state: 'stopped', run: { id: 'run_a' } }];
  const slow = await worker.confirmStopped(tasks, { timeoutMs: 150 });
  assert.deepEqual([slow.ok, slow.pending, slow.why], [false, ['run_a'], 'timeout']);
  setTimeout(() => orchestrator.stoppers.delete('run_a'), 100);
  setTimeout(() => orchestrator.busy.delete('run_a'), 200);
  const t0 = Date.now();
  const r = await worker.confirmStopped(tasks, { timeoutMs: null });
  assert.equal(r.ok, true);
  assert.ok(Date.now() - t0 >= 180, 'không báo xong trước khi engine gỡ hết');
  let resolveCheckin;
  const checkin = new Promise((z) => { resolveCheckin = z; });
  const waiting = worker.confirmStopped(tasks, { extra: [checkin], timeoutMs: 100 });
  assert.equal((await waiting).ok, false, 'check-in chưa đóng thì chưa xong');
  resolveCheckin();
  assert.equal((await worker.confirmStopped(tasks, { extra: [checkin] })).ok, true);
  assert.equal((await worker.confirmStopped([{ id: 'x', state: 'working', run: { id: 'run_b' } }], { timeoutMs: 50 })).why, 'task_still_working');
});

test('v5.2 P1 trạng thái hỏng: không thay bằng trạng thái rỗng; giữ nguyên byte file gốc; thiếu file (cài mới) mới dùng mặc định', () => {
  const d = tmp();
  const f = path.join(d, 'state.json');
  assert.deepEqual(loadCritical('state', f, () => ({ fresh: true })), { fresh: true });
  for (const bad of ['{hỏng', '', 'null', '[1]']) {
    fs.writeFileSync(f, bad);
    assert.throws(() => loadCritical('state', f, () => ({}), (v) => v && typeof v === 'object' && !Array.isArray(v)), (e) => e instanceof StateCorruptError && e.store === 'state' && e.file === f);
    assert.equal(fs.readFileSync(f, 'utf8'), bad, 'không đổi tên, không ghi đè');
  }
  fs.writeFileSync(f, '{"tasks":[]}');
  assert.deepEqual(loadCritical('state', f, () => ({})), { tasks: [] });
  fs.chmodSync(f, 0o000);
  if (process.getuid && process.getuid() !== 0) assert.throws(() => loadCritical('state', f, () => ({})), (e) => e.reason === 'unreadable');
  fs.chmodSync(f, 0o600);
});

test('v5.2 P1 journal: mở chỉ đọc phần đuôi; đọc tiếp bằng tìm nhị phân (số byte đọc không tỉ lệ với kích thước file)', () => {
  const d = tmp();
  const f = path.join(d, 'journal.jsonl');
  const at = new Date().toISOString();
  const lines = [];
  for (let i = 1; i <= 100000; i++) lines.push(JSON.stringify({ seq: i, at, type: 'x', count: i }));
  fs.writeFileSync(f, lines.join('\n') + '\n');
  const size = fs.statSync(f).size;
  const j = new Journal(f);
  assert.equal(j.seq, 100000);
  assert.ok(j.stats.bytesRead <= 64 * 1024, `mở file đọc ${j.stats.bytesRead} byte trên ${size}`);
  j.stats.bytesRead = 0;
  const r = j.read(99990, 0);
  assert.deepEqual(r.events.map((e) => e.seq), [99991, 99992, 99993, 99994, 99995, 99996, 99997, 99998, 99999, 100000]);
  assert.ok(j.stats.bytesRead < size / 20, `đọc tiếp đọc ${j.stats.bytesRead} byte trên ${size}`);
  assert.deepEqual(j.read(0, 3).events.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(j.read(50000, 2).events.map((e) => e.seq), [50001, 50002]);
  assert.equal(j.append({ type: 'y' }).seq, 100001);
});

test('v5.2→v5.3 P1 lưu giữ: journal cũ chuyển sang segment đúng thứ tự, chạy lại không trùng, seq tiếp tục; khoá idempotency chỉ bỏ bản đã xong và hết hạn', () => {
  const d = tmp();
  const f = path.join(d, 'journal.jsonl');
  const old = '2026-01-01T00:00:00.000Z'; const now = new Date().toISOString();
  fs.writeFileSync(f, [1, 2, 3].map((i) => JSON.stringify({ seq: i, at: old, type: 'o' })).concat([4, 5].map((i) => JSON.stringify({ seq: i, at: now, type: 'n' }))).join('\n') + '\n');
  const j = new Journal(f);
  const cutoff = '2026-06-01T00:00:00.000Z';
  assert.equal(j.archive(cutoff).moved, 3);
  assert.equal(j.archive(cutoff).moved, 0, 'chạy lại không chuyển trùng');
  const m = JSON.parse(fs.readFileSync(j.manifestFile, 'utf8'));
  assert.deepEqual(fs.readFileSync(path.join(j.archiveDir, m.segments[0].name), 'utf8').trim().split('\n').map((l) => JSON.parse(l).seq), [1, 2, 3]);
  assert.deepEqual(j.read(0).events.map((e) => e.seq), [4, 5]);
  fs.writeFileSync(f, '');
  assert.equal(new Journal(f).seq, 3, 'file chính trống: seq lấy từ manifest, không quay về 0');
  const records = {
    old_done1: { op: 'A', status: 200, body: {}, at: old }, old_pend1: { op: 'A', pending: true, at: old }, new_done1: { op: 'A', status: 200, body: {}, at: now },
  };
  let persisted = 0;
  const store = new IdemStore(records, () => persisted++);
  assert.equal(store.prune(cutoff), 1);
  // v5.3.1 (quyết định: tombstone giữ vô thời hạn): bản cũ đã xong không bị xoá, chỉ thu gọn thành tombstone.
  assert.deepEqual(Object.keys(records).sort(), ['new_done1', 'old_done1', 'old_pend1'], 'không xoá danh tính chống trùng');
  assert.deepEqual(records.old_done1, { op: 'A', status: 200, at: old, tombstone: true });
  assert.ok(records.old_pend1.pending, 'bản đang dở không bao giờ bị đụng tới');
  assert.equal(persisted, 1);
});
