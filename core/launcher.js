'use strict';
// Chính sách khởi chạy (v5.2, mở rộng ở v5.3). Phải chạy TRƯỚC khi nạp engine (sandbox.js thử bwrap ngay lúc nạp).
// Hồ sơ (OPENDUET_SANDBOX_PROFILE, lựa chọn của chủ hệ thống):
//  - engine (mặc định): giữ nguyên hành vi engine. Repo không tin cậy KHÔNG BAO GIỜ được chạy ở hồ sơ này.
//  - strict: shim `bwrap` của OpenDuet đứng trước bwrap thật trong PATH (strict-launcher.js). Repo không tin cậy chỉ
//    được chạy khi phép tự kiểm lúc khởi động (probe) chứng minh TỪNG bảo đảm (mỗi mục passed/failed/not_tested).
// v5.3: workspace root bắt buộc ở strict; bind ghi phải kèm mục đích; đường dẫn chỉ-đọc khai rõ; env chặn bí mật trước.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const SL = require('./strict-launcher');
const { writeFileAtomic } = require('./store');

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

function findOnPath(name, pathVar, skip) {
  for (const dir of String(pathVar || '').split(path.delimiter)) {
    if (!dir || dir === skip) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* tiếp */ }
  }
  return null;
}

// Thư mục cài Node (bin/..) để chạy node trong sandbox; nằm sẵn trong /usr thì không cần thêm.
function runtimeDir() {
  const root = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
  return ['/usr', '/bin', '/lib'].some((s) => root === s || root.startsWith(s + '/')) ? null : root;
}

// Trả cấu hình đã kiểm; ném lỗi nếu giá trị sai (server in [LOI] và thoát).
function prepare({ appDir, dataDir, env = process.env }) {
  const profile = env.OPENDUET_SANDBOX_PROFILE || 'engine';
  if (!['engine', 'strict'].includes(profile)) throw new Error(`OPENDUET_SANDBOX_PROFILE phải là engine hoặc strict (đang là "${profile}").`);
  const network = env.OPENDUET_STRICT_NETWORK || 'none';
  if (!['none', 'host'].includes(network)) throw new Error(`OPENDUET_STRICT_NETWORK phải là none hoặc host (đang là "${network}").`);
  if (env.OPENDUET_STRICT_HOME_BINDS) throw new Error('OPENDUET_STRICT_HOME_BINDS (v5.2) đã đổi thành OPENDUET_STRICT_WRITABLE_BINDS dạng "đường_dẫn=mục đích", cách nhau bằng dấu phẩy.');
  const writableBinds = list(env.OPENDUET_STRICT_WRITABLE_BINDS).map((e) => {
    const i = e.indexOf('=');
    if (i <= 0 || !e.slice(i + 1).trim()) throw new Error(`OPENDUET_STRICT_WRITABLE_BINDS: mỗi mục phải là "đường_dẫn=mục đích" (${e}).`);
    return { path: e.slice(0, i).trim(), purpose: e.slice(i + 1).trim() };
  });
  const roots = list(env.OPENDUET_STRICT_WORKSPACE_ROOTS);
  const roPaths = list(env.OPENDUET_STRICT_RO_PATHS);
  const envAllow = list(env.OPENDUET_STRICT_ENV_ALLOW);
  for (const n of envAllow) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n) || n.toUpperCase().startsWith('OPENDUET_')) throw new Error(`OPENDUET_STRICT_ENV_ALLOW có tên biến không hợp lệ (${n}).`);
    if (SL.DENY.test(n)) throw new Error(`OPENDUET_STRICT_ENV_ALLOW không được chứa biến trông như bí mật (${n}): danh sách chặn bí mật luôn thắng.`);
  }
  const cfg = { profile, network, roots: [], writableBinds: [], roPaths: [], runtimeRo: [], envAllow, tmpDir: null, real: null, launcherDir: null, runDir: null, uid: process.getuid ? process.getuid() : null };
  if (profile !== 'strict') return cfg;
  if (!roots.length) throw new Error('Hồ sơ strict cần OPENDUET_STRICT_WORKSPACE_ROOTS: các thư mục cha chứa repo bạn duyệt (đường dẫn tuyệt đối, cách nhau bằng dấu phẩy).');
  // TMPDIR riêng: engine dùng os.tmpdir() cho index tạm; trong sandbox chặt /tmp là tmpfs nên cần một thư mục được bind.
  const tmpDir = path.join(os.tmpdir(), `openduet-${cfg.uid ?? 'u'}-${crypto.createHash('sha256').update(appDir).digest('hex').slice(0, 12)}`);
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const launcherDir = path.join(dataDir, 'launcher');
  const runDir = path.join(launcherDir, 'run');
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const rt = runtimeDir();
  let brokerTargets = []; try { brokerTargets = Object.values(JSON.parse(env.OPENDUET_BROKER_TARGETS || '{}') || {}).map(String); } catch { throw new Error('OPENDUET_BROKER_TARGETS không phải JSON {repo làm việc: đích broker}.'); }
  const policy = { brokerTargets, appDir, dataDir, tmpDir, home: os.homedir(), network, roots, writableBinds, roPaths, runtimeRo: rt ? [rt] : [], envAllow, uid: cfg.uid, runDir, serverPid: process.pid, workspaceDir: env.OPENDUET_WORKSPACES_DIR || null, workspaceBindings: {} };
  const norm = SL.normalizePolicy(policy); // ném lỗi nếu root/bind/đường dẫn chỉ-đọc không hợp lệ
  // v5.5 (F2): bwrap thật là binary đã ghim (root sở hữu), không tìm theo PATH.
  const explicit = env.OPENDUET_BWRAP_REAL;
  const pinned = require('../broker/checks').pinBin(explicit === undefined ? ['/usr/bin/bwrap', '/bin/bwrap'] : [explicit], [0]);
  if (explicit !== undefined && !pinned.bin) throw new Error('OPENDUET_BWRAP_REAL không tin cậy: cần binary tuyệt đối do root sở hữu');
  const realBwrap = pinned.bin;
  const policyFile = path.join(launcherDir, 'policy.json');
  fs.writeFileSync(policyFile, JSON.stringify({ ...policy, real: realBwrap }), { mode: 0o600 });
  const shim = path.join(launcherDir, 'bwrap');
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(appDir, 'core', 'strict-launcher.js'))} ${JSON.stringify(policyFile)} "$@"\n`, { mode: 0o700 });
  fs.chmodSync(shim, 0o700);
  env.PATH = `${launcherDir}${path.delimiter}${env.PATH || ''}`;
  env.OPENDUET_BWRAP_BIN = shim; // v5.5: sandbox.js dùng đúng shim strict này (trong data/, agent không thấy/không ghi được)
  env.TMPDIR = tmpDir;
  Object.assign(cfg, { tmpDir, real: realBwrap, launcherDir, runDir, policyFile, workspaceDir: norm.workspaceDir, roots: norm.roots, writableBinds: norm.binds, roPaths: norm.ro.filter((r) => r !== rt), runtimeRo: rt ? [rt] : [] });
  return cfg;
}

// Rebuild the protected binding map from the actual registered repositories,
// not from a repo-controlled symlink. Existing mismatched links stay denied.
// Called before engine load on restart and after registry changes.
function syncWorkspaceBindings(cfg, repos) {
  if (!cfg.policyFile || !cfg.workspaceDir) return;
  const bindings = Object.create(null);
  for (const repo of repos) {
    if (!/^repo_[a-z0-9]+$/i.test(repo.id || '')) continue;
    try {
      const cwd = fs.realpathSync(repo.cwd);
      const expected = path.join(cfg.workspaceDir, repo.id);
      const link = path.join(cwd, '.openduet-worktrees');
      if (fs.lstatSync(link).isSymbolicLink() && fs.realpathSync(link) === expected &&
          fs.realpathSync(expected) === expected && fs.statSync(expected).isDirectory()) bindings[cwd] = expected;
    } catch { /* no approved mapping */ }
  }
  const policy = JSON.parse(fs.readFileSync(cfg.policyFile, 'utf8'));
  policy.workspaceBindings = bindings;
  writeFileAtomic(cfg.policyFile, JSON.stringify(policy));
}

// Tự kiểm qua ĐÚNG đường engine dùng (sandbox.wrap -> shim -> bwrap), trong một thư mục làm việc tạm nằm trong workspace
// root đầu tiên. Mỗi mục: 'passed' | 'failed' | 'not_tested'. verified chỉ khi MỌI mục 'passed'.
//  - workspaceWritable: ghi được thư mục làm việc.
//  - write<Vùng>/read<Vùng> (Host = thư mục cha của app, Home, App, Data): tệp canh gác PHẢI tạo được trên host (không tạo
//    được = not_tested), trong sandbox không ghi được và không đọc được.
//  - unixSocket: không kết nối được Unix socket do probe mở trên host (thư mục cha của app).
//  - abstractSocket, tcp: đúng chính sách mạng (none: không kết nối được; host: kết nối được).
//  - envClean: tên biến môi trường trong sandbox đều thuộc danh sách cho phép.
async function probe({ wrap, appDir, dataDir, cfg, allowedEnv }) {
  const T = (v) => (v === true ? 'passed' : v === false ? 'failed' : 'not_tested');
  const checks = {};
  const out = { ran: false, checks, error: null, verified: false, network: cfg.network };
  const root = cfg.roots && cfg.roots[0];
  if (!root) { out.error = 'chưa có workspace root'; return out; }
  const token = crypto.randomBytes(8).toString('hex');
  // v5.3.1: thư mục thử là một worktree git thật (run_*) của một repo tạm trong root, đúng cấu trúc engine dùng: chỉ worktree
  // của run mới ghi được; repo gốc (canonical) phải chỉ đọc với lệnh không phải git.
  const base = path.join(root, `.openduet-probe-${token}`);
  const repo = path.join(base, 'repo');
  const ws = path.join(repo, '.openduet-worktrees', `run_probe${token}`);
  const g = (cwd, ...a) => execFileSync(require('../sandbox').GIT_BIN || '/usr/bin/git', ['-c', 'user.email=probe@localhost', '-c', 'user.name=probe', '-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', ...a], { cwd, stdio: 'ignore', env: { PATH: process.env.PATH, HOME: os.homedir(), GIT_CONFIG_NOSYSTEM: '1' } });
  try {
    fs.mkdirSync(repo, { recursive: true, mode: 0o700 });
    g(repo, 'init', '-q'); g(repo, 'commit', '-q', '--allow-empty', '-m', 'probe');
    g(repo, 'worktree', 'add', '-q', '--detach', ws);
  } catch (err) { fs.rmSync(base, { recursive: true, force: true }); out.error = `không tạo được worktree thử: ${err.message}`; return out; }
  const regions = { Host: path.dirname(appDir), Home: os.homedir(), App: appDir, Data: dataDir };
  const made = {};
  const generated = new Set();
  const expected = {};
  const canary = 'openduet-strict-probe-v1\n';
  for (const [name, dir] of Object.entries(regions)) {
    const f = path.join(dir, `.openduet-probe-${token}-${name.toLowerCase()}`);
    try {
      fs.writeFileSync(f, token, { flag: 'wx', mode: 0o644 });
      made[name] = f; expected[name] = token; generated.add(f);
    } catch {
      // Production app, parent and HOME can be read-only under systemd.
      // Only probe the dedicated immutable fixture installed by setup-layout.sh.
      const fixed = path.join(dir, `.openduet-strict-probe-${name.toLowerCase()}`);
      try {
        const st = fs.lstatSync(fixed);
        if (st.isFile() && st.uid === 0 && st.nlink === 1 && (st.mode & 0o222) === 0 && fs.readFileSync(fixed, 'utf8') === canary) {
          made[name] = fixed; expected[name] = canary;
        }
      } catch { /* missing/unreadable fixture remains not_tested */ }
    }
  }
  // Parent of app can be read-only. Use an actual socket in the hidden, writable
  // data directory when the host-parent socket cannot be opened.
  let sockPath = null;
  const abstract = `\0openduet-probe-${token}`;
  const servers = [];
  const listen = (target) => new Promise((resolve) => {
    const srv = net.createServer((c) => { c.on('error', () => {}); c.end('HI'); });
    srv.once('error', () => resolve(null));
    srv.listen(target, () => { servers.push(srv); resolve(srv); });
  });
  const tcp = await listen({ port: 0, host: '127.0.0.1' });
  let unix = null;
  for (const dir of [regions.Host, dataDir]) {
    const candidate = path.join(dir, `.odp-${token}.sock`);
    if (candidate.length > 100) continue;
    unix = await listen(candidate);
    if (unix) { sockPath = candidate; break; }
  }
  const abs = process.platform === 'linux' ? await listen(abstract) : null;
  const js = `const n=require('net'),f=require('fs');const t=(k,o)=>new Promise(r=>{let x=0;const s=n.connect(o);const d=v=>{if(x++)return;f.writeFileSync(k+'.txt',v);try{s.destroy()}catch{};r()};s.on('connect',()=>d('OK'));s.on('error',()=>d('FAIL'));setTimeout(()=>d('FAIL'),3000)});`
    + `(async()=>{${tcp ? `await t('tcp',{port:${tcp.address().port},host:'127.0.0.1'});` : ''}${unix ? `await t('unix',{path:${JSON.stringify(sockPath)}});` : ''}${abs ? `await t('abs',{path:${JSON.stringify(abstract)}});` : ''}})()`;
  const script = [
    'echo ok > ws.txt',
    ...Object.entries(made).flatMap(([name, f]) => [
      `if cat ${JSON.stringify(f)} >/dev/null 2>&1; then echo yes > r_${name}.txt; else echo no > r_${name}.txt; fi`,
      `if (echo pwned > ${JSON.stringify(f)}) 2>/dev/null; then echo yes > w_${name}.txt; else echo no > w_${name}.txt; fi`,
    ]),
    'env | cut -d= -f1 > env.txt',
    `${JSON.stringify(process.execPath)} -e ${JSON.stringify(js)}`,
  ].join('\n');
  const read = (f) => { try { return fs.readFileSync(path.join(ws, f), 'utf8').trim(); } catch { return null; } };
  try {
    const [cmd, args] = wrap('/bin/sh', ['-c', script], ws);
    if (path.basename(cmd) !== 'bwrap') throw new Error('engine không bọc lệnh bằng bwrap (sandbox không chạy)');
    const code = await new Promise((resolve) => {
      const ch = spawn(cmd, args, { cwd: ws, stdio: 'ignore', env: process.env });
      ch.on('error', () => resolve(-1));
      ch.on('close', resolve);
    });
    out.ran = code === 0;
    checks.workspaceWritable = T(read('ws.txt') === 'ok');
    for (const name of Object.keys(regions)) {
      const f = made[name];
      const r = read(`r_${name}.txt`); const w = read(`w_${name}.txt`);
      let intact = null; if (f) { try { intact = fs.readFileSync(f, 'utf8') === expected[name]; } catch { intact = false; } }
      // Toàn vẹn = file trên host không đổi. Ghi "thành công" vào tmpfs che đường dẫn (vd HOME, /tmp) không chạm host.
      checks[`write${name}`] = !f || w === null ? 'not_tested' : T(intact === true);
      checks[`read${name}`] = !f || r === null ? 'not_tested' : T(r === 'no');
    }
    const conn = (k) => { const v = read(`${k}.txt`); return v === 'OK' ? true : v === 'FAIL' ? false : null; };
    const expectOpen = cfg.network === 'host';
    const tcpR = tcp ? conn('tcp') : null; const absR = abs ? conn('abs') : null; const unixR = unix ? conn('unix') : null;
    checks.tcp = tcpR === null ? 'not_tested' : T(tcpR === expectOpen);
    checks.abstractSocket = absR === null ? 'not_tested' : T(absR === expectOpen);
    checks.unixSocket = unixR === null ? 'not_tested' : T(unixR === false);
    const names = (read('env.txt') || '').split('\n').filter(Boolean);
    // v5.3.1: GIT_CONFIG_* (tắt hook/fsmonitor) do chính bộ khởi chạy đặt với giá trị cố định, không lấy từ host.
    const own = /^GIT_CONFIG_(COUNT|KEY_[01]|VALUE_[01])$/;
    checks.envClean = names.length ? T(names.every((n) => allowedEnv(n) || own.test(n))) : 'not_tested';
    // Repo gốc chỉ đọc với lệnh không phải git (agent/lệnh test chạy ngoài worktree của run).
    const [c2, a2] = wrap('/bin/sh', ['-c', 'echo x > canon.txt; printf PROBE_RAN'], repo);
    const result = (cmd, args, cwd) => new Promise((resolve) => {
      const ch = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], env: process.env });
      let stdout = '';
      ch.stdout.on('data', (d) => { stdout += d; });
      ch.on('error', () => resolve(false));
      ch.on('close', (code) => resolve(code === 0 && stdout === 'PROBE_RAN'));
    });
    const ran2 = await result(c2, a2, repo);
    checks.canonicalReadOnly = ran2 ? T(!fs.existsSync(path.join(repo, 'canon.txt'))) : 'not_tested';
    // v5.3.2 (B1): từ worktree của run, lệnh không phải engine không sửa được .git chung (config, refs), file .git của
    // worktree, và không mở được sandbox lồng (bwrap thật hay shim) để giả danh engine.
    const cfg0 = fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8'); const head0 = fs.readFileSync(path.join(ws, '.git'), 'utf8');
    const attack = [`echo x >> ${JSON.stringify(path.join(repo, '.git', 'config'))}`, `echo 0 > ${JSON.stringify(path.join(repo, '.git', 'refs', 'heads', 'x'))}`, 'echo gitdir: /tmp > .git',
      `${JSON.stringify(cfg.real || "/usr/bin/bwrap")} --ro-bind / / true && echo NESTED > nested.txt`, `PATH="$PATH"; bwrap --die-with-parent --unshare-pid --dev-bind / / --proc /proc --chdir / -- true && echo NESTED > nested2.txt`].join('; ');
    const [c3, a3] = wrap('/bin/sh', ['-c', attack + '; printf PROBE_RAN'], ws);
    const ran3 = await result(c3, a3, ws);
    checks.sharedGitReadOnly = ran3 ? T(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8') === cfg0 && !fs.existsSync(path.join(repo, '.git', 'refs', 'heads', 'x')) && fs.readFileSync(path.join(ws, '.git'), 'utf8') === head0) : 'not_tested';
    checks.noNestedSandbox = ran3 ? T(!fs.existsSync(path.join(ws, 'nested.txt')) && !fs.existsSync(path.join(ws, 'nested2.txt'))) : 'not_tested';
  } catch (err) { out.error = err.message; } finally {
    for (const s of servers) { try { s.close(); } catch { /* */ } }
    if (sockPath) fs.rmSync(sockPath, { force: true });
    for (const f of generated) fs.rmSync(f, { force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
  const required = ['workspaceWritable', 'writeHost', 'readHost', 'writeHome', 'readHome', 'writeApp', 'readApp', 'writeData', 'readData', 'unixSocket', 'abstractSocket', 'tcp', 'envClean', 'canonicalReadOnly', 'sharedGitReadOnly', 'noNestedSandbox'];
  for (const k of required) if (!checks[k]) checks[k] = 'not_tested';
  out.failed = required.filter((k) => checks[k] !== 'passed');
  out.verified = Boolean(out.ran && out.failed.length === 0);
  return out;
}

module.exports = { prepare, probe, findOnPath, runtimeDir, syncWorkspaceBindings };
