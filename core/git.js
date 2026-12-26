'use strict';
// Đọc trạng thái git THẬT của repo (v5.1): danh tính repo, nhánh hiện tại, đầu nhánh. Chạy trong sandbox như engine,
// tắt fsmonitor (repo lạ có thể cấu hình lệnh chạy khi đọc index). Chỉ đọc, không ghi gì vào repo.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { wrap, childEnv } = require('../sandbox');

const SAFE = ['-c', 'core.fsmonitor=false'];
function git(cwd, args) {
  const [c, a] = wrap('git', [...SAFE, ...args], cwd);
  return execFileSync(c, a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024, env: childEnv({ GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }) }).trim();
}
function tryGit(cwd, args) { try { return git(cwd, args); } catch { return null; } }
function realDir(cwd) { try { const r = fs.realpathSync(String(cwd)); return fs.statSync(r).isDirectory() ? r : null; } catch { return null; } }

// Danh tính: thư mục git chung (realpath + inode). Thư mục thường: realpath + inode. Đổi repo ở cùng đường dẫn -> khác danh tính.
function identity(cwd) {
  const real = realDir(cwd);
  if (!real) return null;
  try {
    if (tryGit(real, ['rev-parse', '--is-inside-work-tree']) === 'true') {
      const common = fs.realpathSync(path.resolve(real, tryGit(real, ['rev-parse', '--git-common-dir'])));
      return `git:${common}:${fs.statSync(common).ino}`;
    }
    return `dir:${real}:${fs.statSync(real).ino}`;
  } catch { return null; }
}
const currentBranch = (cwd) => (realDir(cwd) ? tryGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']) || null : null);
function headOf(cwd, branch) {
  if (!branch || !/^[\w./-]+$/.test(branch) || branch.startsWith('-')) return null;
  return realDir(cwd) ? tryGit(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]) || null : null;
}
// Ảnh chụp mục tiêu thật tại thời điểm gọi.
function inspect(cwd) {
  const real = realDir(cwd);
  return { cwd: real, identity: real ? identity(real) : null, branch: real ? currentBranch(real) : null };
}

// v5.3.3 (F3): bằng chứng để đối chiếu thao tác dở dang sau khi khởi động lại.
function isAncestor(cwd, a, b) {
  if (!/^[0-9a-f]{40,64}$/.test(a || '') || !/^[0-9a-f]{40,64}$/.test(b || '')) return false;
  try { git(cwd, ['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; } // mã 1 = không phải tổ tiên
}
function mergeInProgress(cwd) { return !!tryGit(cwd, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']); }

module.exports = { inspect, identity, currentBranch, headOf, realDir, isAncestor, mergeInProgress };
