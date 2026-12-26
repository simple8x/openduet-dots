'use strict';
// Bộ khởi chạy chặt (v5.2, viết lại ở v5.3 theo REVIEW_FINDINGS_v5.2 P0). sandbox.js (engine, không được sửa) gọi `bwrap`
// theo PATH với `--dev-bind / /` (gốc host ghi được), không tách mạng, không lọc môi trường theo danh sách cho phép.
// Ở hồ sơ strict, server đặt file này (qua một shim tên `bwrap`) đứng trước bwrap thật trong PATH. Shim:
//  1. Chỉ nhận đúng dạng tham số sandbox.js tạo ra; lạ là từ chối (exit 125): giao diện engine đã đổi.
//  2. Thư mục làm việc (sau realpath) phải nằm trong một workspace root bạn duyệt; thư mục git chung cũng vậy (đường
//     dẫn đọc từ .git/commondir là dữ liệu không tin cậy). Sai = từ chối (exit 126) trước khi dựng tham số mount.
//  3. Dựng hệ thống file theo DANH SÁCH CHO PHÉP (không lộ cả "/"): /usr, /bin, /sbin, /lib*, vài file /etc cần thiết,
//     thư mục runtime Node, đường dẫn chỉ-đọc bạn khai; /tmp, /var/tmp, /dev/shm, HOME là tmpfs; KHÔNG mount app, data,
//     /run, /var (socket quản trị như docker.sock không hiện ra). Chỉ thư mục làm việc, thư mục git chung, TMPDIR riêng và
//     các bind ghi bạn khai (kèm mục đích) là ghi được. Kiểm toán mount (auditMounts) trước khi chạy.
//  4. Tách user (không quyền: --cap-drop ALL, --disable-userns; server chạy root thì vào uid 65534), pid, ipc, uts, phiên
//     mới; tách mạng khi chính sách là "none" (chặn cả TCP lẫn Unix socket trừu tượng).
//  5. Môi trường: danh sách chặn bí mật xét TRƯỚC, rồi mới tới danh sách cho phép.
//  6. Ghi sổ sandbox đang chạy (pid namespace) vào data/launcher/run/ để Dừng tất cả kiểm độc lập với sổ sách engine:
//     khi tiến trình init của pid namespace chết, kernel diệt MỌI tiến trình trong đó, kể cả tiến trình đã setsid và đóng stdio.
// Chính sách đọc từ file JSON (tham số đầu), không từ env: engine bỏ OPENDUET_* khỏi env con.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const BASE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TZ', 'TMPDIR'];
const DENY = /(TOKEN|SECRET|PASS|KEY|CRED|AUTH|COOKIE|SESSION|PRIVATE|CERT)/i;
// v5.3: chặn trước, cho phép sau. Danh sách thêm (extra) KHÔNG vượt được danh sách chặn.
const envAllowed = (k, extra = []) => !DENY.test(k) && (BASE_ENV.includes(k) || extra.includes(k) || /^LC_[A-Z_]+$/.test(k) || /^GIT_[A-Z_]+$/.test(k));

const SYSTEM_RO = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
const ETC_RO = ['/etc/passwd', '/etc/group', '/etc/hosts', '/etc/resolv.conf', '/etc/nsswitch.conf', '/etc/localtime', '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d', '/etc/ssl', '/etc/ca-certificates', '/etc/alternatives', '/etc/gitconfig', '/etc/os-release', '/etc/mime.types'];
// Vùng hệ thống: workspace/bind ghi không được nằm trong hay chứa các vùng này.
const SYSTEM = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/boot', '/dev', '/proc', '/sys', '/run', '/var/run', '/var/lib', '/var/log', '/var/spool', '/var/cache', '/var/mail', '/var/backups', '/snap', '/root'];
// Không được là chính workspace root (thư mục con thì được).
const NOT_ROOT = ['/tmp', '/var/tmp', '/dev/shm', '/home', '/mnt', '/media', '/opt', '/srv', '/var'];
// Kho chứng thực: không bind (ghi hay đọc) và không làm workspace.
const CRED = /(^|\/)(\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.password-store|\.vault-token|\.config\/gh|\.config\/gcloud|\.local\/share\/keyrings|\.claude|\.codex|\.gemini|\.config\/opencode)(\/|$)|(secret|credential|keyring|token)/i;

const inside = (dir, p) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const refuse = (msg, exit = 126) => { throw Object.assign(new Error(msg), { exit }); };

function parseEngineArgs(argv) {
  const want = ['--die-with-parent', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc'];
  for (let i = 0; i < want.length; i++) if (argv[i] !== want[i]) return null;
  let i = want.length;
  let appRo = null;
  if (argv[i] === '--ro-bind') { if (argv[i + 1] !== argv[i + 2]) return null; appRo = argv[i + 1]; i += 3; }
  if (argv[i] !== '--tmpfs') return null;
  const data = argv[i + 1]; i += 2;
  if (argv[i] !== '--chdir') return null;
  const cwd = argv[i + 1]; i += 2;
  if (argv[i] !== '--') return null;
  const cmd = argv.slice(i + 1);
  if (!cmd.length || !data || !cwd) return null;
  return { appRo, data, cwd, cmd };
}

// v5.3.3 (F1): thư mục trạng thái riêng của dịch vụ được phép nằm trong /var/lib, đúng như deploy/setup-layout.sh dựng:
// /var/lib/<tên> (root hoặc chính tài khoản dịch vụ làm chủ, không ai khác ghi được, không symlink) và thư mục con
// /var/lib/<tên>/<con> THUỘC chính tài khoản đang chạy (không phải root), không ai khác ghi được. Đường dẫn phải sâu ít nhất
// 2 cấp (vd /var/lib/openduet/repos). /var/lib, /var/lib/<tên>, thư mục của tài khoản khác hay ghi được bởi người khác: từ chối.
function ownStateDir(r, s) {
  if (s !== '/var/lib' || typeof process.getuid !== 'function' || process.getuid() === 0) return false;
  const parts = r.split(path.sep); // ['', 'var', 'lib', '<tên>', '<con>', ...]
  if (parts.length < 5 || !parts[3] || !parts[4]) return false;
  const uid = process.getuid();
  const ok = (p, owners) => { let st; try { st = fs.lstatSync(p); } catch { return false; } return st.isDirectory() && !st.isSymbolicLink() && owners.includes(st.uid) && (st.mode & 0o022) === 0; };
  return ok(path.join('/var/lib', parts[3]), [0, uid]) && ok(path.join('/var/lib', parts[3], parts[4]), [uid]);
}

// Kiểm một thư mục ghi được (workspace root, workspace, git dir, bind ghi). Trả realpath hoặc ném lỗi.
// prot: { app, data, home, tmpDir, ro: [...] } (đã realpath).
function checkWritable(p, prot, what) {
  if (!p || !path.isAbsolute(p)) refuse(`${what}: phải là đường dẫn tuyệt đối (${p}).`);
  const r = real(p);
  if (!r) refuse(`${what}: không tồn tại (${p}).`);
  const st = fs.statSync(r);
  if (!st.isDirectory() && !st.isFile()) refuse(`${what}: không phải thư mục hay file thường (${r}).`);
  if (r === '/') refuse(`${what}: không được là "/".`);
  for (const s of SYSTEM) if ((inside(s, r) && !ownStateDir(r, s)) || inside(r, s)) refuse(`${what}: trùng hoặc chồng lấn vùng hệ thống ${s} (${r}).`);
  for (const [name, q] of [['app', prot.app], ['data', prot.data], ['HOME', prot.home]]) if (q && inside(r, q)) refuse(`${what}: chứa (hoặc là) thư mục ${name} (${r}).`);
  for (const [name, q] of [['app', prot.app], ['data', prot.data]]) if (q && inside(q, r)) refuse(`${what}: nằm trong thư mục ${name} (${r}).`);
  for (const q of prot.ro || []) if (inside(r, q)) refuse(`${what}: chứa đường dẫn chỉ-đọc ${q} (${r}).`);
  if (CRED.test(r)) refuse(`${what}: trông như kho chứng thực/bí mật (${r}).`);
  return r;
}

function checkRoot(p, prot) {
  const r = checkWritable(p, prot, 'Workspace root');
  if (!fs.statSync(r).isDirectory()) refuse(`Workspace root phải là thư mục (${r}).`);
  if (NOT_ROOT.includes(r)) refuse(`Workspace root không được là ${r} (chọn một thư mục con riêng).`);
  if (prot.tmpDir && (inside(r, prot.tmpDir) || inside(prot.tmpDir, r))) refuse(`Workspace root chồng lấn TMPDIR riêng của OpenDuet (${r}).`);
  return r;
}

function checkReadOnly(p, prot, what) {
  if (!p || !path.isAbsolute(p)) refuse(`${what}: phải là đường dẫn tuyệt đối (${p}).`);
  const r = real(p);
  if (!r) refuse(`${what}: không tồn tại (${p}).`);
  if (r === '/') refuse(`${what}: không được là "/".`);
  const st = fs.statSync(r);
  if (st.isSocket() || st.isFIFO() || st.isBlockDevice() || st.isCharacterDevice()) refuse(`${what}: không bind socket/FIFO/thiết bị (${r}).`);
  for (const s of ['/run', '/var/run', '/proc', '/sys', '/dev', '/var/lib', '/tmp', '/var/tmp']) if (inside(r, s)) refuse(`${what}: chứa vùng ${s} (${r}).`);
  for (const s of ['/run', '/var/run', '/proc', '/sys', '/dev']) if (inside(s, r)) refuse(`${what}: nằm trong vùng ${s} (${r}).`);
  for (const [name, q] of [['app', prot.app], ['data', prot.data], ['HOME', prot.home], ['TMPDIR riêng', prot.tmpDir]]) if (q && inside(r, q)) refuse(`${what}: chứa (hoặc là) ${name} (${r}).`);
  for (const [name, q] of [['app', prot.app], ['data', prot.data]]) if (q && inside(q, r)) refuse(`${what}: nằm trong ${name} (${r}).`);
  if (CRED.test(r)) refuse(`${what}: trông như kho chứng thực/bí mật (${r}).`);
  return r;
}

// Đọc .git (file) -> gitdir -> commondir. Mọi đường dẫn ở đây do nội dung repo quyết định: kiểm trước khi bind.
function gitDirs(ws) {
  const dotgit = path.join(ws, '.git');
  let st; try { st = fs.lstatSync(dotgit); } catch { return null; }
  if (st.isDirectory()) return null; // repo thường: .git nằm trong ws
  if (!st.isFile()) refuse('.git không phải file hay thư mục thường.');
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotgit, 'utf8'));
  if (!m) refuse('.git không có dòng gitdir hợp lệ.');
  const gitdir = real(path.resolve(ws, m[1]));
  if (!gitdir) refuse('gitdir trong .git không tồn tại.');
  const cf = path.join(gitdir, 'commondir');
  const common = fs.existsSync(cf) ? real(path.resolve(gitdir, fs.readFileSync(cf, 'utf8').trim())) : gitdir;
  if (!common) refuse('commondir không tồn tại.');
  return { gitdir, common };
}
const gitCommonDir = (ws) => { try { return gitDirs(ws)?.common || null; } catch { return null; } };

// Chuẩn hoá chính sách (realpath mọi thứ, kiểm lại: không tin file policy chỉ vì server đã kiểm lúc khởi động).
function normalizePolicy(policy) {
  const app = real(policy.appDir); const data = policy.dataDir ? path.resolve(policy.dataDir) : null;
  const tmp = real(policy.tmpDir); const home = policy.home ? (real(policy.home) || path.resolve(policy.home)) : null;
  if (!app || !tmp || !data) refuse('Thiếu thư mục app, data hoặc TMPDIR riêng.', 125);
  const prot0 = { app, data, home, tmpDir: tmp, ro: [] };
  const ro = [...(policy.runtimeRo || []), ...(policy.roPaths || [])].map((p) => checkReadOnly(p, prot0, 'Đường dẫn chỉ-đọc'));
  const prot = { ...prot0, ro };
  const roots = (policy.roots || []).map((p) => checkRoot(p, prot));
  if (!roots.length) refuse('Chưa có workspace root nào được duyệt (OPENDUET_STRICT_WORKSPACE_ROOTS).');
  const binds = (policy.writableBinds || []).map((b) => {
    if (!b || !String(b.purpose || '').trim()) refuse(`Bind ghi phải kèm mục đích (${b && b.path}).`);
    const r = checkWritable(b.path, prot, 'Bind ghi');
    for (const root of roots) if (inside(r, root) || inside(root, r)) refuse(`Bind ghi chồng lấn workspace root (${r}).`);
    return { path: r, purpose: String(b.purpose).trim() };
  });
  return { app, data, tmp, home, ro, roots, binds, prot, network: policy.network, uid: policy.uid };
}

// v5.3.2 (B1/B2, review độc lập v5.3.1): loại workspace xác định bằng METADATA GIT, không bằng tên thư mục.
//  - canonical: thư mục có .git là thư mục thật (repo gốc).
//  - worktree : thư mục có .git là FILE, và là worktree ĐÃ ĐĂNG KÝ của một repo gốc trong root, do engine đặt:
//      .git (file thường, không symlink) -> gitdir = <repo>/.git/worktrees/<x>; <x>/commondir -> <repo>/.git (thư mục thật);
//      <x>/gitdir (liên kết ngược git ghi khi đăng ký) trỏ đúng về <worktree>/.git; worktree nằm trực tiếp trong
//      <repo>/.openduet-worktrees (đường dẫn thật). Sai bất kỳ điều nào: từ chối chạy (không hạ xuống "chỉ đọc").
//  - plain    : không có .git ở thư mục làm việc hay thư mục cha trong root.
// Repo lồng trong repo (trừ worktree đã xác minh nằm trong chính repo gốc của nó) bị từ chối.
function readOneLine(file, what) {
  let st; try { st = fs.lstatSync(file); } catch { refuse(`${what}: không có ${file}.`); }
  if (!st.isFile()) refuse(`${what}: ${file} không phải file thường.`);
  const t = fs.readFileSync(file, 'utf8');
  if (t.length > 4096 || t.replace(/\n$/, '').includes('\n')) refuse(`${what}: ${file} không đúng dạng một dòng.`);
  return t.replace(/\n$/, '');
}
function verifyWorktree(top, P) {
  const m = /^gitdir: (\/.+)$/.exec(readOneLine(path.join(top, '.git'), 'Worktree'));
  if (!m) refuse('Worktree: .git không có dòng "gitdir: <đường dẫn tuyệt đối>" hợp lệ.');
  const gitdir = real(m[1]);
  if (!gitdir) refuse('Worktree: gitdir trong .git không tồn tại.');
  const common = real(path.resolve(gitdir, readOneLine(path.join(gitdir, 'commondir'), 'Worktree')));
  if (!common) refuse('Worktree: commondir không tồn tại.');
  if (path.dirname(gitdir) !== path.join(common, 'worktrees')) refuse('Worktree: gitdir không phải thư mục quản trị worktree của repo.');
  const canonical = path.dirname(common);
  if (path.basename(common) !== '.git') refuse('Worktree: thư mục git chung không phải <repo>/.git.');
  let cst; try { cst = fs.lstatSync(path.join(canonical, '.git')); } catch { cst = null; }
  if (!cst || !cst.isDirectory() || real(path.join(canonical, '.git')) !== common) refuse('Worktree: repo gốc không có .git là thư mục thật.');
  if (!P.roots.some((root) => inside(root, canonical))) refuse(`Thư mục git chung ${common} nằm ngoài mọi workspace root được duyệt.`);
  checkWritable(canonical, P.prot, 'Repo gốc');
  if (real(readOneLine(path.join(gitdir, 'gitdir'), 'Worktree')) !== path.join(top, '.git')) refuse('Worktree chưa đăng ký với repo gốc (liên kết ngược gitdir không khớp).');
  const wtDir = real(path.join(canonical, '.openduet-worktrees'));
  if (!wtDir || path.dirname(top) !== wtDir) refuse('Worktree không nằm trong thư mục worktree của engine (<repo>/.openduet-worktrees).');
  return { common, canonical, gitdir };
}
function locate(cwd, P) {
  const start = real(cwd);
  if (!start) refuse(`Thư mục làm việc không tồn tại (${cwd}).`);
  checkWritable(start, P.prot, 'Thư mục làm việc');
  if (!P.roots.some((root) => inside(root, start))) refuse(`Thư mục làm việc ${start} nằm ngoài mọi workspace root được duyệt.`);
  const found = [];
  for (let d = start; P.roots.some((root) => inside(root, d)); d = path.dirname(d)) {
    let st; try { st = fs.lstatSync(path.join(d, '.git')); } catch { st = null; }
    if (st) found.push({ dir: d, st });
    if (P.roots.includes(d) || d === '/') break;
  }
  if (!found.length) return { kind: 'plain', top: start, cwd: start };
  const { dir: top, st } = found[0];
  checkWritable(top, P.prot, 'Thư mục repo');
  if (st.isSymbolicLink()) refuse('.git là symlink: từ chối.');
  let L;
  if (st.isDirectory()) L = { kind: 'canonical', top, cwd: start };
  else if (st.isFile()) L = { kind: 'worktree', top, cwd: start, ...verifyWorktree(top, P) };
  else refuse('.git không phải file hay thư mục thường.');
  const outer = found.slice(1);
  const okNest = L.kind === 'worktree' && outer.length === 1 && outer[0].dir === L.canonical;
  if (outer.length && !okNest) refuse('Repo git lồng trong repo khác: từ chối.');
  return L;
}

// Kiểm toán danh sách mount đã dựng. Trả danh sách mount (để chẩn đoán) hoặc ném lỗi.
function auditMounts(args, P) {
  const mounts = [];
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const a = args[i];
    if (['--bind', '--ro-bind', '--ro-bind-try', '--symlink'].includes(a)) { mounts.push({ type: a === '--bind' ? 'rw' : a === '--symlink' ? 'symlink' : 'ro', src: args[i + 1], dest: args[i + 2] }); i += 2; }
    else if (['--tmpfs', '--dev', '--proc', '--chdir', '--uid', '--gid'].includes(a)) { if (['--tmpfs', '--dev', '--proc'].includes(a)) mounts.push({ type: a.slice(2), dest: args[i + 1] }); i += 1; }
    else if (a === '--remount-ro' && args[i + 1] === '/') i += 1; // v5.3.2: chỉ cho đúng "gốc chỉ đọc"
    else if (a === '--dev-bind' || a === '--dev-bind-try' || a === '--bind-try' || a === '--remount-ro') refuse(`Kiểm toán mount: không dùng ${a}.`);
  }
  const has = (f) => args.slice(0, args.indexOf('--')).includes(f);
  for (const f of ['--cap-drop', '--unshare-user', '--disable-userns', '--unshare-pid', '--die-with-parent', '--new-session']) if (!has(f)) refuse(`Kiểm toán mount: thiếu ${f}.`);
  if (P.network === 'none' && !has('--unshare-net')) refuse('Kiểm toán mount: chính sách mạng none nhưng thiếu --unshare-net.');
  for (const m of mounts) {
    if (m.type === 'symlink' || m.type === 'dev' || m.type === 'proc') continue;
    if (m.dest === '/') refuse('Kiểm toán mount: không mount gì lên "/".');
    if (m.type === 'tmpfs') continue; // tmpfs chỉ che (vd /tmp che app nằm dưới /tmp), không làm lộ
    for (const q of [P.app, P.data]) if (inside(m.dest, q) || inside(q, m.dest)) refuse(`Kiểm toán mount: ${m.dest} làm lộ app/data.`);
    if (m.type !== 'rw') continue;
    if (m.src !== m.dest || real(m.src) !== m.src) refuse(`Kiểm toán mount: bind ghi phải là đường dẫn thật, nguồn = đích (${m.src}).`);
    // v5.3.3 (F1): cùng quy tắc với checkWritable (thư mục trạng thái riêng của dịch vụ trong /var/lib được phép).
    for (const s of SYSTEM) if ((inside(s, m.dest) && !ownStateDir(m.dest, s)) || inside(m.dest, s)) refuse(`Kiểm toán mount: bind ghi ${m.dest} chồng vùng hệ thống ${s}.`);
    for (const q of [P.home, ...P.ro, ...SYSTEM_RO]) if (q && inside(m.dest, q)) refuse(`Kiểm toán mount: bind ghi ${m.dest} che ${q}.`);
  }
  return mounts;
}

// Trả { args, env, cwd, mounts } hoặc ném lỗi kèm mã thoát. Hàm thuần để test được.
// ctx.trustedCaller: tiến trình gọi shim là chính tiến trình server (kiểm bằng ppid ở phần chạy, xem dưới).
function buildStrict(argv, policy, env, ctx = {}) {
  const p = parseEngineArgs(argv);
  if (!p) refuse('Tham số sandbox không đúng dạng mong đợi (giao diện engine đã đổi?): từ chối chạy.', 125);
  const P = normalizePolicy(policy);
  const probeOnly = p.cwd === '/' && p.cmd.length === 1 && p.cmd[0] === 'true'; // phép thử bwrap của sandbox.js lúc nạp
  const L = probeOnly ? null : locate(p.cwd, P);
  // v5.3.2 (B1): quyền ghi .git chỉ cho lệnh git DO ENGINE GỌI. "Engine gọi" = shim được chính tiến trình server khởi chạy
  // (ppid) VÀ lệnh là đúng "git" như engine truyền. Code trong sandbox không khởi chạy được shim (shim nằm trong data/, bị che;
  // không tạo được user namespace lồng: --disable-userns), nên không giả danh được engine. Agent, lệnh test và mọi lệnh khác:
  //  - worktree đã xác minh: chỉ ghi được file trong worktree; file .git của worktree và thư mục git chung CHỈ ĐỌC.
  //  - repo gốc và thư mục khác: CHỈ ĐỌC.
  const engineGit = Boolean(ctx.trustedCaller) && p.cmd[0] === 'git';
  const rw = []; const ro = []; const roFiles = [];
  if (L && L.kind === 'worktree') {
    rw.push(L.top);
    if (engineGit) rw.push(L.common); else { ro.push(L.common); roFiles.push(path.join(L.top, '.git')); }
  } else if (L && L.kind === 'canonical' && engineGit) {
    rw.push(L.top);
    // v5.3.3 (F1): workspace của từng run nằm ngoài repo (<repo>/.openduet-worktrees là symlink tới OPENDUET_WORKSPACES_DIR/<id>,
    // xem linkWorkspaces). git của engine tạo/xoá worktree ở đó nên cần ghi được đích của symlink: đích phải là thư mục thật
    // nằm trong một workspace root đã duyệt và qua cùng kiểm tra như mọi thư mục ghi được. Không thì không bind (git báo lỗi).
    const wl = path.join(L.top, '.openduet-worktrees');
    let wst = null; try { wst = fs.lstatSync(wl); } catch { /* chưa có */ }
    if (wst && wst.isSymbolicLink()) {
      const target = real(wl);
      if (!target || !fs.statSync(target).isDirectory()) refuse(`${wl}: đích symlink không phải thư mục.`);
      if (!P.roots.some((root) => inside(root, target) && root !== target)) refuse(`${wl} trỏ ra ngoài mọi workspace root được duyệt (${target}).`);
      checkWritable(target, P.prot, 'Thư mục worktree của repo');
      if (inside(L.top, target) || inside(target, L.top)) refuse(`${wl}: đích chồng lấn repo.`);
      rw.push(target);
    }
  }
  else if (L) ro.push(L.top);
  const args = ['--die-with-parent', '--unshare-user', '--disable-userns', '--cap-drop', 'ALL', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--new-session'];
  if (P.uid === 0) args.push('--uid', '65534', '--gid', '65534'); // server chạy root: trong sandbox là nobody
  if (P.network === 'none') args.push('--unshare-net');
  args.push('--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/var/tmp', '--tmpfs', '/dev/shm');
  if (P.home) args.push('--tmpfs', P.home);
  for (const s of SYSTEM_RO) {
    let st; try { st = fs.lstatSync(s); } catch { continue; }
    if (st.isSymbolicLink()) args.push('--symlink', fs.readlinkSync(s), s);
    else if (st.isDirectory()) args.push('--ro-bind', s, s);
  }
  for (const e of ETC_RO) args.push('--ro-bind-try', e, e);
  for (const r of P.ro) args.push('--ro-bind', r, r);
  // v5.3.3 (F4): TMPDIR riêng chứa index tạm của engine: chỉ git do engine gọi được ghi. Agent, lệnh test, connector: mỗi lần
  // chạy một tmpfs RIÊNG ở cùng đường dẫn (TMPDIR vẫn dùng được, nhưng không thấy file tạm của engine hay của run khác).
  if (engineGit) args.push('--bind', P.tmp, P.tmp); else args.push('--tmpfs', P.tmp);
  for (const b of P.binds) args.push('--bind', b.path, b.path);
  for (const d of rw) args.push('--bind', d, d);
  for (const d of ro) args.push('--ro-bind', d, d);
  for (const f of roFiles) args.push('--ro-bind', f, f);
  // v5.3.2: gốc sandbox (tmpfs do bwrap dựng) chỉ đọc: không tạo được file "giả" ở chỗ của repo gốc hay bất kỳ đâu ngoài
  // các mount ghi được đã liệt kê.
  args.push('--remount-ro', '/', '--chdir', L ? L.cwd : '/', '--', ...p.cmd);
  const mounts = auditMounts(args, P);
  const out = {};
  for (const [k, v] of Object.entries(env)) if (envAllowed(k, policy.envAllow || [])) out[k] = v;
  out.TMPDIR = P.tmp;
  // Tắt hook và fsmonitor của repo cho mọi lệnh trong sandbox (cấu hình mức dòng lệnh, ưu tiên cao nhất).
  Object.assign(out, { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null', GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false' });
  return { args, env: out, cwd: L ? L.cwd : '/', mounts, kind: L ? L.kind : 'probe', engineGit, rw, ro: [...ro, ...roFiles] };
}

// Ghi sổ sandbox đang chạy: pid namespace + pid init (để Dừng tất cả kiểm độc lập).
function register(runDir, childPid) {
  try {
    const pidns = fs.readlinkSync(`/proc/${childPid}/ns/pid`);
    fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(runDir, `${process.pid}.json`), JSON.stringify({ shim: process.pid, child: childPid, pidns }), { mode: 0o600 });
  } catch { /* không ghi được sổ: tiến trình shim vẫn mang nhãn, Dừng tất cả vẫn thấy */ }
}

if (require.main === module) {
  const [policyFile, ...argv] = process.argv.slice(2);
  let policy;
  try { policy = JSON.parse(fs.readFileSync(policyFile, 'utf8')); } catch { console.error('[strict-launcher] không đọc được chính sách'); process.exit(125); }
  if (!policy.real) { console.error('[strict-launcher] chưa cài bubblewrap'); process.exit(127); }
  let built;
  try { built = buildStrict(argv, policy, process.env, { trustedCaller: Boolean(policy.serverPid) && process.ppid === policy.serverPid }); } catch (err) { console.error(`[strict-launcher] ${err.message}`); process.exit(err.exit || 125); }
  const args = ['--info-fd', '3', ...built.args];
  const child = spawn(policy.real, args, { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], env: built.env });
  let info = '';
  child.stdio[3].on('data', (d) => {
    info += d;
    const m = /"child-pid"\s*:\s*(\d+)/.exec(info);
    if (m && policy.runDir) { register(policy.runDir, Number(m[1])); info = ''; }
  });
  child.stdio[3].on('error', () => {});
  const cleanup = () => { try { if (policy.runDir) fs.rmSync(path.join(policy.runDir, `${process.pid}.json`), { force: true }); } catch { /* */ } };
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { try { child.kill(sig); } catch { /* */ } });
  child.on('error', (err) => { cleanup(); console.error(`[strict-launcher] ${err.code === 'ENOENT' ? 'chưa cài bubblewrap' : err.message}`); process.exit(127); });
  child.on('exit', (code, signal) => {
    cleanup();
    if (signal) { process.removeAllListeners(signal); process.kill(process.pid, signal); }
    process.exit(code ?? 1);
  });
}

module.exports = { buildStrict, parseEngineArgs, locate, verifyWorktree, gitCommonDir, gitDirs, envAllowed, normalizePolicy, checkRoot, checkWritable, checkReadOnly, auditMounts, ownStateDir, BASE_ENV, DENY, CRED, SYSTEM };
