'use strict';

// Agent, lệnh test và git (có thể chạy hook/config trong repo) đều là code không tin cậy.
// Trên Linux có bubblewrap: che thư mục data/ (API key, PIN), khoá ghi mã nguồn server và
// tách PID namespace để không đọc được môi trường của tiến trình server.
// v5.3.1 (E2, được duyệt sửa engine): server chạy bằng root thì bwrap (không đặc quyền) vẫn giữ uid 0 và toàn bộ capability
// cho code trong sandbox. Khi là root: hạ UID/GID (OPENDUET_SANDBOX_UID/GID, chủ hệ thống chọn, khác 0) bằng setpriv TRƯỚC
// bwrap, bỏ mọi capability, no_new_privs; lúc nạp kiểm lại trong sandbox (uid, gid, CapEff = 0). Thiếu cấu hình, setpriv/bwrap
// không chạy hay kiểm không khớp: FAIL-CLOSED, mọi lệnh bọc đều bị từ chối (không chạy thẳng bằng root). Không phải root:
// hành vi như cũ.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const APP_DIR = fs.realpathSync(__dirname);
const DATA_DIR = path.join(APP_DIR, 'data');
const MODE = process.env.OPENDUET_SANDBOX || 'auto'; // auto | required | off
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

const inside = (dir, target) => target === dir || target.startsWith(dir + path.sep);
const isProtected = (realPath) => inside(DATA_DIR, realPath);

// v5.4.3: roBinds = thư mục gắn CHỈ ĐỌC trong sandbox (vd snapshot nguồn để test): ghi vào đó lỗi EROFS, kể cả cùng uid.
function bwrapArgs(cwd, roBinds = []) {
  const args = ['--die-with-parent', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc'];
  for (const p of roBinds) args.push('--ro-bind', p, p);
  if (!inside(APP_DIR, cwd)) args.push('--ro-bind', APP_DIR, APP_DIR);
  args.push('--tmpfs', DATA_DIR, '--chdir', cwd, '--');
  return args;
}

const ID = /^[1-9][0-9]*$/;
const drop = IS_ROOT ? { uid: String(process.env.OPENDUET_SANDBOX_UID || ''), gid: String(process.env.OPENDUET_SANDBOX_GID || '') } : null;
// Lệnh khởi chạy bwrap: root -> setpriv hạ quyền rồi exec bwrap.
const launch = (args) => (drop ? ['setpriv', ['--reuid', drop.uid, '--regid', drop.gid, '--clear-groups', '--inh-caps=-all', '--bounding-set=-all', '--no-new-privs', 'bwrap', ...args]] : ['bwrap', args]);

const status = { active: false, reason: '', failClosed: false, dropUid: drop ? drop.uid : null };
const closed = (reason) => { status.active = false; status.failClosed = true; status.reason = reason; };
if (IS_ROOT && (!ID.test(drop.uid) || !ID.test(drop.gid))) closed('server chạy bằng root nhưng chưa đặt OPENDUET_SANDBOX_UID/OPENDUET_SANDBOX_GID (số khác 0): không chạy lệnh nào bằng root');
else if (MODE === 'off') { if (IS_ROOT) closed('server chạy bằng root: không cho tắt sandbox (OPENDUET_SANDBOX=off)'); else status.reason = 'đã tắt bằng OPENDUET_SANDBOX=off'; }
else if (process.platform !== 'linux') { if (IS_ROOT) closed('chỉ hỗ trợ Linux'); else status.reason = 'chỉ hỗ trợ Linux'; }
else {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const [c, a] = launch([...bwrapArgs('/'), 'true']);
    execFileSync(c, a, { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
    if (drop) {
      // Kiểm lại: bên trong sandbox đúng uid/gid đã hạ và không còn capability nào.
      const [c2, a2] = launch([...bwrapArgs('/'), '/bin/sh', '-c', 'id -u; id -g; grep "^CapEff:" /proc/self/status']);
      const out = execFileSync(c2, a2, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim().split('\n');
      const cap = (out[2] || '').replace(/^CapEff:\s*/, '');
      if (out[0] !== drop.uid || out[1] !== drop.gid || !/^0+$/.test(cap)) throw Object.assign(new Error(`kiểm hạ quyền không khớp (uid ${out[0]}, gid ${out[1]}, CapEff ${cap})`), { verify: true });
    }
    status.active = true;
  } catch (err) {
    const why = err.verify ? err.message : err.code === 'ENOENT' ? `chưa cài ${drop ? 'setpriv hoặc ' : ''}bubblewrap` : `bubblewrap không chạy được: ${String(err.stderr || err.message).trim().split('\n')[0]}`;
    if (IS_ROOT) closed(why); else status.reason = why;
  }
}

function wrap(cmd, args, cwd, { roBinds = [] } = {}) {
  if (status.failClosed) throw Object.assign(new Error(`Sandbox fail-closed: ${status.reason}`), { code: 'sandbox_fail_closed' });
  if (!status.active) {
    // Không có sandbox thì không cưỡng chế được chỉ đọc: người gọi cần chỉ đọc phải tự từ chối (không chạy giả như có).
    if (roBinds.length) throw Object.assign(new Error('Không có sandbox để gắn thư mục chỉ đọc.'), { code: 'ro_unavailable' });
    return [cmd, args];
  }
  return launch([...bwrapArgs(fs.realpathSync(cwd), roBinds.map((p) => fs.realpathSync(p))), cmd, ...args]);
}

// Biến OPENDUET_* (có PIN) không bao giờ truyền xuống tiến trình con.
// v5.4.6: thông tin xác thực của broker (token gh/GitHub, askpass, ssh-agent) KHÔNG truyền xuống agent/test/git chạy trong
// sandbox: chỉ broker (core/git-broker.js, env allowlist riêng) được dùng. Caller vẫn có thể truyền tường minh qua extra.
const CRED_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_AUTH_SOCK', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT'];
function childEnv(extra) {
  const base = { ...process.env };
  for (const k of CRED_ENV) delete base[k];
  const env = { ...base, ...extra };
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('OPENDUET_')) delete env[k];
  return env;
}

module.exports = { CRED_ENV, wrap, childEnv, isProtected, APP_DIR, DATA_DIR, sandbox: { ...status, required: MODE === 'required' } };
