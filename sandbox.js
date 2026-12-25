'use strict';

// Agent, lệnh test và git (có thể chạy hook/config trong repo) đều là code không tin cậy.
// Trên Linux có bubblewrap: che thư mục data/ (API key, PIN), khoá ghi mã nguồn server và
// tách PID namespace để không đọc được môi trường của tiến trình server.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const APP_DIR = fs.realpathSync(__dirname);
const DATA_DIR = path.join(APP_DIR, 'data');
const MODE = String(process.env.OPENDUET_SANDBOX || '').trim() || 'auto'; // auto | required | off
// Gõ sai (vd "require") trước đây chạy như auto: có thể mất sandbox mà không ai biết.
if (!['auto', 'required', 'off'].includes(MODE)) throw new Error(`OPENDUET_SANDBOX="${MODE}" không hợp lệ: chỉ nhận auto, required hoặc off.`);

const inside = (dir, target) => target === dir || target.startsWith(dir + path.sep);
const isProtected = (realPath) => inside(DATA_DIR, realPath);

function bwrapArgs(cwd) {
  const args = ['--die-with-parent', '--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc'];
  if (!inside(APP_DIR, cwd)) args.push('--ro-bind', APP_DIR, APP_DIR);
  args.push('--tmpfs', DATA_DIR, '--chdir', cwd, '--');
  return args;
}

const status = { active: false, reason: '' };
if (MODE === 'off') status.reason = 'đã tắt bằng OPENDUET_SANDBOX=off';
else if (process.platform !== 'linux') status.reason = 'chỉ hỗ trợ Linux';
else {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    execFileSync('bwrap', [...bwrapArgs('/'), 'true'], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
    status.active = true;
  } catch (err) {
    status.reason = err.code === 'ENOENT' ? 'chưa cài bubblewrap' : `bubblewrap không chạy được: ${String(err.stderr || err.message).trim().split('\n')[0]}`;
  }
}

function wrap(cmd, args, cwd) {
  if (!status.active) return [cmd, args];
  return ['bwrap', [...bwrapArgs(fs.realpathSync(cwd)), cmd, ...args]];
}

// Biến OPENDUET_* (có PIN) không bao giờ truyền xuống tiến trình con.
function childEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) if (k.toUpperCase().startsWith('OPENDUET_')) delete env[k];
  return env;
}

module.exports = { wrap, childEnv, isProtected, sandbox: { ...status, required: MODE === 'required' } };
