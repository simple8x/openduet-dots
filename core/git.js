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

// v5.4: URL remote origin (để broker biết owner/repo). Chỉ đọc cấu hình, chạy như mọi lệnh đọc khác.
// v5.4.1: commit a có nằm trong lịch sử của b không (exit 0 = có, 1 = không, lỗi khác = không, fail closed).
function isAncestor(cwd, a, b) {
  if (!realDir(cwd) || !/^[0-9a-f]{7,64}$/.test(String(a)) || !/^[0-9a-f]{7,64}$/.test(String(b))) return false;
  try { git(cwd, ['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; }
}
// v5.4.5 (RV-3): đo ba trạng thái cho ĐỐI SOÁT: true (exit 0), false (exit 1, chắc chắn không phải tổ tiên), null (mọi lỗi
// khác: không đo được). isAncestor ở trên vẫn fail closed cho kiểm TRƯỚC tác động; đối soát thì lỗi đọc không được thành "không".
function ancestry(cwd, a, b) {
  if (!realDir(cwd) || !/^[0-9a-f]{7,64}$/.test(String(a)) || !/^[0-9a-f]{7,64}$/.test(String(b))) return null;
  try { git(cwd, ['merge-base', '--is-ancestor', a, b]); return true; } catch (err) { return err && err.status === 1 ? false : null; }
}
function remoteUrl(cwd) { return realDir(cwd) ? tryGit(cwd, ['remote', 'get-url', 'origin']) || null : null; }

// v5.4.4: remote theo tên: URL fetch và URL push (đích thật của push), để gắn vào lần duyệt PR.
function remoteOf(cwd, name = 'origin') {
  if (!realDir(cwd)) return null;
  const url = tryGit(cwd, ['remote', 'get-url', name]);
  if (!url) return null;
  // v5.4.5: + URL ghi trong cấu hình (gh suy repo đích từ đây): đổi nó sau khi hỏi thì duyệt cũ hết hiệu lực.
  return { name, url, pushUrl: tryGit(cwd, ['remote', 'get-url', '--push', name]) || url, raw: tryGit(cwd, ['config', '--get', `remote.${name}.url`]) || url };
}

// WR0: exact commit + tree of a full 40-hex commit id in the repo (read only). null when not a commit of this repo.
function commitTree(cwd, sha) {
  if (!realDir(cwd) || !/^[0-9a-f]{40}$/.test(String(sha))) return null;
  const commit = tryGit(cwd, ['rev-parse', '--verify', '-q', `${sha}^{commit}`]);
  const tree = commit === sha ? tryGit(cwd, ['rev-parse', '--verify', '-q', `${sha}^{tree}`]) : null;
  return commit === sha && /^[0-9a-f]{40}$/.test(String(tree)) ? { commit, tree } : null;
}

module.exports = { commitTree, inspect, identity, currentBranch, headOf, realDir, remoteUrl, remoteOf, isAncestor, ancestry };
