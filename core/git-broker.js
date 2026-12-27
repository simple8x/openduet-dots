'use strict';
// v5.4.6 (P0): ngữ cảnh Git SẠCH của control plane cho tác động ra ngoài (push, ls-remote, gh).
// Bất biến: đích tác động là ĐÚNG MỘT URL đã duyệt; không giá trị nào do repo/agent kiểm soát (config repo, hook,
// include/includeIf, url.insteadOf/pushInsteadOf, remote helper, proxy/biến môi trường trong repo, credential helper của repo)
// được dùng khi tác động chạy.
// - Ngữ cảnh = một repo bare mới trong data/broker/ (che bằng tmpfs trong mọi sandbox của agent/reviewer/test: cùng uid vẫn
//   không thấy, không ghi được). Cấu hình do broker tự viết: một remote "dest" với một url, không pushurl.
// - git chạy KHÔNG qua sandbox, môi trường dựng từ đầu (allowlist): không system/global config của server
//   (GIT_CONFIG_NOSYSTEM, GIT_CONFIG_GLOBAL = file của broker hoặc /dev/null), hooks tắt, giao thức theo danh sách cho phép
//   (GIT_ALLOW_PROTOCOL: mặc định https, ssh; "file" chỉ khi chủ hệ thống bật OPENDUET_REMOTE_TRANSPORTS).
// - Object đã review được nhập vào ngữ cảnh: pack-objects (đọc kho object của repo qua alternates) -> index-pack --strict trong
//   ngữ cảnh (tự tính lại hash từng object), rồi kiểm commit/tree/base khớp lần duyệt.
// - URL không bao giờ nằm trên argv hay log: ghi vào file config 0600 của ngữ cảnh; lỗi git che thông tin đăng nhập.
// - gh chạy trong thư mục rỗng của ngữ cảnh (không phải repo), môi trường allowlist, --repo/GH_REPO/GH_HOST ghim theo lần duyệt.
// Ranh giới triển khai bắt buộc: agent/reviewer/test luôn chạy trong sandbox (bwrap, data/ là tmpfs) hoặc hồ sơ strict (uid
// khác). Không có sandbox (OPENDUET_SANDBOX=off hay không có bwrap) thì cùng uid đọc/ghi được data/: KHÔNG cưỡng chế được;
// effectBinding ghi boundary = 'none' và câu hỏi duyệt nói rõ.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const os = require('os');
const { DATA_DIR, sandbox: SANDBOX } = require('../sandbox');

const BROKER_DIR = path.join(DATA_DIR, 'broker');
const urlHash = (u) => crypto.createHash('sha256').update(String(u)).digest('hex');
const redact = (u) => String(u).replace(/\/\/[^/@\s]*@/, '//***@').replace(/^([^@/\s:]+)@/, '***@');
const scrub = (s) => String(s || '').replace(/(https?:\/\/)[^/@\s]*@/g, '$1***@');

// Giao thức cho phép: do chủ hệ thống đặt qua môi trường của server (không phải của repo; biến OPENDUET_* không bao giờ tới
// tiến trình con). Mặc định https + ssh. file chỉ dùng cho cài đặt đặc biệt / test.
function transports() {
  const raw = String(process.env.OPENDUET_REMOTE_TRANSPORTS || 'https,ssh');
  return raw.split(',').map((s) => s.trim().toLowerCase()).filter((s) => ['https', 'ssh', 'file'].includes(s));
}

function brokerHome() {
  const home = process.env.OPENDUET_BROKER_HOME || path.join(BROKER_DIR, 'home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}

// Môi trường allowlist cho git/gh của broker. Chỉ giữ biến của chủ hệ thống cần cho mạng và xác thực gh.
const PASS = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'GIT_SSL_CAINFO', 'SSH_AUTH_SOCK'];
const GH_PASS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR'];
function cleanEnv(extra = {}, { gh = false } = {}) {
  const env = {};
  for (const k of [...PASS, ...(gh ? GH_PASS : [])]) if (process.env[k] !== undefined) env[k] = process.env[k];
  const home = brokerHome();
  const globalCfg = path.join(home, '.gitconfig');
  Object.assign(env, {
    HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: fs.existsSync(globalCfg) ? globalCfg : '/dev/null',
    GIT_TERMINAL_PROMPT: '0', GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: transports().join(':'), GIT_OPTIONAL_LOCKS: '0',
  }, extra);
  if (gh && !env.GH_CONFIG_DIR) env.GH_CONFIG_DIR = path.join(home, 'gh');
  return env;
}
const gitFlags = () => ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', ...transports().flatMap((p) => ['-c', `protocol.${p}.allow=always`])];

function gitSync(cwd, args, { input, env } = {}) {
  try {
    return execFileSync('git', [...gitFlags(), ...args], { cwd, input, env: cleanEnv(env), encoding: input && Buffer.isBuffer(input) ? undefined : 'utf8', maxBuffer: 4 * 1024 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    throw Object.assign(new Error(`git ${args[0]}: ${scrub(String(err.stderr || err.message)).trim().split('\n').slice(-3).join(' ') || `mã ${err.status}`}`), { status: err.status });
  }
}

// Lệnh bất đồng bộ (push, ls-remote, gh) có đăng ký dừng (Dừng tất cả). Không sandbox: đây là control plane.
function runAsync(cmd, args, { cwd, env, registerStop = () => () => {} } = {}) {
  return new Promise((resolve) => {
    let out = ''; let errOut = ''; let done = false;
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* đã thoát */ } };
    const unregister = registerStop(kill, kill) || (() => {});
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { errOut += d; });
    const finish = (code) => { if (done) return; done = true; unregister(); resolve({ code, stdout: out, stderr: scrub(errOut) }); };
    child.on('error', (e) => { errOut += e.message; finish(127); });
    child.on('close', (code) => finish(code === null ? 1 : code));
  });
}

// ---------- Đích: đọc cấu hình repo như DỮ LIỆU, không để git áp dụng nó ----------
const SEG = '[A-Za-z0-9_.-]+';
function parseRemote(url) {
  const u = String(url || '');
  if (!u || /[\s\0-\x1f\x7f]/.test(u)) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*::/.test(u)) return { transport: 'helper' }; // <helper>::<addr>: remote helper, không cho phép
  let m = u.match(new RegExp(`^https://(?:[^@/\\s]+@)?([A-Za-z0-9.-]+)(?::\\d+)?/(${SEG})/(${SEG}?)(?:\\.git)?/?$`));
  if (m) return { transport: 'https', host: m[1].toLowerCase(), owner: m[2], name: m[3] };
  m = u.match(new RegExp(`^ssh://(?:[^@/\\s]+@)?([A-Za-z0-9.-]+)(?::\\d+)?/(${SEG})/(${SEG}?)(?:\\.git)?/?$`));
  if (m) return { transport: 'ssh', host: m[1].toLowerCase(), owner: m[2], name: m[3] };
  if (!u.includes('://')) {
    m = u.match(new RegExp(`^(?:[^@/\\s:]+@)?([A-Za-z0-9.-]+):(${SEG})/(${SEG}?)(?:\\.git)?/?$`));
    if (m && m[1].length > 1) return { transport: 'ssh', host: m[1].toLowerCase(), owner: m[2], name: m[3] };
  }
  m = u.match(/^file:\/\/(\/[^\0]*)$/);
  if (m) { const parts = m[1].replace(/\/+$/, '').replace(/\.git$/, '').split('/').filter(Boolean); return { transport: 'file', host: 'local', owner: parts[parts.length - 2] || null, name: parts[parts.length - 1] || null, path: m[1] }; }
  if (u.startsWith('/') || u.startsWith('./') || u.startsWith('../')) return { transport: 'path' };
  const scheme = (u.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\//) || [])[1];
  return { transport: scheme ? scheme.toLowerCase() : 'unknown' };
}
const slugOf = (p) => (p && p.owner && p.name ? (p.host === 'github.com' || p.host === 'local' ? `${p.owner}/${p.name}` : `${p.host}/${p.owner}/${p.name}`) : null);

// Thư mục git chung của repo, tính bằng JS (không chạy git trong repo không tin cậy): .git là thư mục, hoặc file "gitdir:"
// (worktree) kèm file commondir.
function commonDir(repoCwd) {
  let dir = fs.realpathSync(repoCwd);
  for (;;) {
    const g = path.join(dir, '.git');
    if (fs.existsSync(g)) {
      const st = fs.lstatSync(g);
      let gitdir = g;
      if (st.isFile()) { const m = fs.readFileSync(g, 'utf8').match(/^gitdir:\s*(.+)\s*$/m); if (!m) throw new Error('.git không hợp lệ'); gitdir = path.resolve(dir, m[1].trim()); }
      else if (!st.isDirectory()) throw new Error('.git không hợp lệ');
      const cd = path.join(gitdir, 'commondir');
      const common = fs.existsSync(cd) ? path.resolve(gitdir, fs.readFileSync(cd, 'utf8').trim()) : gitdir;
      return fs.realpathSync(common);
    }
    const up = path.dirname(dir);
    if (up === dir) throw new Error('Không phải repo git.');
    dir = up;
  }
}
// Đọc cấu hình repo bằng --file (KHÔNG xử lý include): mọi giá trị là dữ liệu để kiểm, không phải để git áp dụng.
function readRepoConfig(file) {
  let txt = '';
  try { txt = gitSync(brokerHome(), ['config', '--file', file, '--null', '--list']); } catch (err) { if (fs.existsSync(file)) throw err; }
  const pairs = String(txt).split('\0').filter(Boolean).map((kv) => { const i = kv.indexOf('\n'); return i < 0 ? [kv.toLowerCase(), ''] : [kv.slice(0, i).toLowerCase(), kv.slice(i + 1)]; });
  return pairs;
}

// Đích hiệu lực DUY NHẤT của remote origin, hoặc lý do từ chối. Không áp dụng insteadOf (có insteadOf khớp -> từ chối).
function resolveDestination(repoCwd, name = 'origin') {
  const refuse = (code, why) => ({ refused: code, why });
  let cfg;
  try { cfg = readRepoConfig(path.join(commonDir(repoCwd), 'config')); } catch (err) { return refuse('remote_unreadable', `Không đọc được cấu hình repo: ${err.message}`); }
  if (cfg.some(([k]) => k === 'include.path' || /^includeif\..*\.path$/.test(k))) return refuse('config_include', 'Cấu hình repo có include/includeIf: không chứng minh được đích duy nhất; không push.');
  const urls = cfg.filter(([k]) => k === `remote.${name}.url`).map(([, v]) => v);
  const pushurls = cfg.filter(([k]) => k === `remote.${name}.pushurl`).map(([, v]) => v);
  if (urls.length === 0) return refuse('remote_missing', `Repo không có remote ${name}.`);
  if (urls.length > 1 || pushurls.length > 1) return refuse('remote_ambiguous', `Remote ${name} có nhiều URL (${urls.length} url, ${pushurls.length} pushurl): không push.`);
  const url = urls[0]; const dest = pushurls[0] || url;
  const rewrites = cfg.filter(([k]) => /^url\..*\.(insteadof|pushinsteadof)$/.test(k)).map(([, v]) => v);
  if (rewrites.some((p) => p && (url.startsWith(p) || dest.startsWith(p)))) return refuse('remote_redirect', 'Cấu hình repo có url.insteadOf/pushInsteadOf chuyển hướng remote: không push.');
  const pu = parseRemote(url); const pd = parseRemote(dest);
  const allowed = transports();
  if (!pd || !allowed.includes(pd.transport)) return refuse('transport_denied', `Giao thức của đích push không được cấp quyền (${pd ? pd.transport : 'không hợp lệ'}).`);
  if (!pu || !allowed.includes(pu.transport)) return refuse('transport_denied', `Giao thức của remote không được cấp quyền (${pu ? pu.transport : 'không hợp lệ'}).`);
  const repo = slugOf(pu);
  if (!repo) return refuse('pr_base_unverified', 'Không suy được repo GitHub đích từ URL remote.');
  if (slugOf(pd) !== repo || pd.host !== pu.host) return refuse('remote_redirect', 'pushurl trỏ tới repo khác URL fetch: không push.');
  return { name, url, dest, repo, host: pu.host, transport: pd.transport, urlHash: urlHash(url), destHash: urlHash(dest), display: redact(dest) };
}

// ---------- Ngữ cảnh ----------
const cfgQuote = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
// Ngữ cảnh rỗng: repo bare mới, cấu hình do broker ghi (đúng một remote "dest" nếu có đích), thư mục cwd rỗng cho gh.
function openRemoteCtx(effectId, dest) {
  fs.mkdirSync(BROKER_DIR, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(BROKER_DIR, `${String(effectId).replace(/[^\w-]/g, '')}-`));
  fs.chmodSync(dir, 0o700);
  gitSync(dir, ['init', '-q', '--bare', '--template=', dir]);
  if (dest) fs.appendFileSync(path.join(dir, 'config'), `[remote "dest"]\n\turl = ${cfgQuote(dest)}\n`);
  fs.chmodSync(path.join(dir, 'config'), 0o600);
  const ghDir = path.join(dir, 'gh-cwd'); fs.mkdirSync(ghDir, { mode: 0o700 });
  return { dir, ghDir };
}
function openCtx(effectId, { repoCwd, sha, base, tree, dest }) {
  if (!/^[0-9a-f]{40,64}$/.test(String(sha)) || !/^[0-9a-f]{40,64}$/.test(String(base))) throw Object.assign(new Error('Commit không hợp lệ.'), { code: 'pin_mismatch' });
  const ctx = openRemoteCtx(effectId, dest);
  const { dir } = ctx;
  try {
    const objects = path.join(commonDir(repoCwd), 'objects');
    const alt = path.join(dir, 'objects', 'info', 'alternates');
    fs.mkdirSync(path.dirname(alt), { recursive: true });
    // 1) Nhập object mới của commit đã review (so với commit gốc); index-pack tự tính lại hash (không tin kho object của repo).
    fs.writeFileSync(alt, `${objects}\n`);
    const pack = gitSync(dir, ['pack-objects', '--revs', '--stdout', '-q'], { input: Buffer.from(`${sha}\n^${base}\n`) });
    fs.rmSync(alt, { force: true });
    gitSync(dir, ['index-pack', '--stdin'], { input: pack }); // tự tính lại hash từng object (không --strict: object cũ của commit gốc nằm ở kho repo)
    const got = String(gitSync(dir, ['rev-parse', '--verify', '-q', `${sha}^{commit}`])).trim();
    const gotTree = String(gitSync(dir, ['rev-parse', '--verify', '-q', `${sha}^{tree}`])).trim();
    if (got !== sha || gotTree !== tree) throw Object.assign(new Error('Object nhập vào ngữ cảnh broker không khớp commit/cây đã duyệt.'), { code: 'pin_mismatch' });
    // 2) Lịch sử cũ (commit gốc đã có trên remote) đọc qua alternates để git tính phần cần gửi; remote tự kiểm hash khi nhận.
    fs.writeFileSync(alt, `${objects}\n`);
    try { gitSync(dir, ['merge-base', '--is-ancestor', base, sha]); } catch { throw Object.assign(new Error('Commit gốc đã duyệt không nằm trong lịch sử commit đã review.'), { code: 'base_not_ancestor' }); }
    return ctx;
  } catch (err) { removeCtx(ctx); throw err; }
}
function attachCtx(dir) {
  if (!dir || !fs.existsSync(path.join(dir, 'config')) || !dir.startsWith(BROKER_DIR + path.sep)) return null;
  return { dir, ghDir: path.join(dir, 'gh-cwd') };
}
// Đích đã ghi trong ngữ cảnh (để đối chiếu mã băm với lần duyệt): đúng một giá trị.
function ctxDest(ctx) {
  const vals = gitSync(ctx.dir, ['config', '--file', path.join(ctx.dir, 'config'), '--get-all', 'remote.dest.url']).trim().split('\n').filter(Boolean);
  const pushes = (() => { try { return gitSync(ctx.dir, ['config', '--file', path.join(ctx.dir, 'config'), '--get-all', 'remote.dest.pushurl']).trim().split('\n').filter(Boolean); } catch { return []; } })();
  if (vals.length !== 1 || pushes.length) throw Object.assign(new Error('Ngữ cảnh broker có nhiều đích.'), { code: 'remote_ambiguous' });
  return vals[0];
}
function removeCtx(ctx) { if (ctx && ctx.dir && ctx.dir.startsWith(BROKER_DIR + path.sep)) fs.rmSync(ctx.dir, { recursive: true, force: true }); }

async function lsRemote(ctx, ref, opts = {}) {
  const r = await runAsync('git', [...gitFlags(), 'ls-remote', 'dest', ref], { cwd: ctx.dir, env: cleanEnv(), ...opts });
  if (r.code !== 0) throw new Error(`git ls-remote: ${r.stderr.trim().split('\n').slice(-2).join(' ') || `mã ${r.code}`}`);
  return r.stdout.trim().split(/\s+/)[0] || null;
}
async function push(ctx, sha, ref, opts = {}) {
  const r = await runAsync('git', [...gitFlags(), 'push', '--porcelain', 'dest', `${sha}:${ref}`], { cwd: ctx.dir, env: cleanEnv(), ...opts });
  if (r.code !== 0) throw new Error(`git push: ${r.stderr.trim().split('\n').slice(-2).join(' ') || `mã ${r.code}`}`);
  return r.stdout;
}
async function gh(ctx, args, { repo, host }, opts = {}) {
  const env = cleanEnv({ GH_REPO: repo, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', ...(host && host !== 'github.com' && host !== 'local' ? { GH_HOST: host } : {}) }, { gh: true });
  const r = await runAsync('gh', args, { cwd: ctx.ghDir, env, ...opts });
  if (r.code !== 0) throw new Error(`gh ${args[0]} ${args[1] || ''}: ${r.stderr.trim().split('\n').slice(-2).join(' ') || `mã ${r.code}`}`);
  return r.stdout;
}

// Ranh giới có cưỡng chế được không (để ghi vào binding và câu hỏi duyệt; không giả vờ an toàn khi chỉ có JS guard).
// v5.4.6: ranh giới chỉ cưỡng chế được khi sandbox bật VÀ thông tin xác thực không nằm ở chỗ agent (cùng uid, thấy / ) đọc được.
// Phát hiện (không sửa): file xác thực trong HOME của server, hoặc HOME/GH_CONFIG_DIR của broker nằm ngoài data/.
function exposures() {
  const out = []; const home = os.homedir();
  const dropped = SANDBOX.dropUid && process.getuid && process.getuid() === 0;
  const readable = (p) => { try { const st = fs.statSync(p); return st.isFile() && (!dropped || (st.mode & 0o044) !== 0); } catch { return false; } };
  const cands = [path.join(home, '.config', 'gh', 'hosts.yml'), path.join(home, '.git-credentials'), path.join(home, '.netrc')];
  try { for (const f of fs.readdirSync(path.join(home, '.ssh'))) if (/^id_[a-z0-9_]+$/.test(f)) cands.push(path.join(home, '.ssh', f)); } catch {}
  for (const p of cands) if (readable(p)) out.push(p);
  const bh = process.env.OPENDUET_BROKER_HOME; if (bh && !path.resolve(bh).startsWith(DATA_DIR + path.sep)) out.push('OPENDUET_BROKER_HOME ngoài data/');
  const gc = process.env.GH_CONFIG_DIR; if (gc && !path.resolve(gc).startsWith(DATA_DIR + path.sep)) out.push('GH_CONFIG_DIR ngoài data/');
  return out;
}
const boundary = () => (!SANDBOX.active ? 'none' : (exposures().length ? 'sandbox-creds-exposed' : 'sandbox'));

module.exports = { commonDir, BROKER_DIR, resolveDestination, parseRemote, slugOf, openCtx, openRemoteCtx, attachCtx, ctxDest, removeCtx, lsRemote, push, gh, urlHash, redact, transports, boundary, exposures, cleanEnv };
