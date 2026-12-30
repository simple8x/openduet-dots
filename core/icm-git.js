'use strict';
// OD-ICM/1: read an operator-pinned ICM snapshot from a LOCAL git object store, plumbing only.
// Never checks out, never runs hooks/filters/smudge/fsmonitor, never contacts a remote (protocol.allow=never,
// replace refs off), never executes or follows anything inside the snapshot. Only regular blobs (mode 100644)
// in the fixed layout are read; symlinks, submodules (gitlinks), executable files, nested dirs, traversal or
// unknown paths reject the WHOLE snapshot (no partial import). Sizes are checked before content is read.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { IcmError, PATH_RE } = require('./icm');

const fail = (code, msg) => { throw new IcmError(code, msg); };
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIRS = new Set(['goals', 'rules', 'decisions', 'tasks', 'reference', 'handoffs', 'reports', 'records']);

// Fixed git binary: operator path or a fixed system location, never resolved through PATH. Must be a regular file
// not writable by group/other (a user-writable git could be swapped under the server).
const GIT_CANDIDATES = ['/usr/bin/git', '/bin/git', '/usr/local/bin/git'];
function resolveGit(explicit) {
  const list = explicit ? [explicit] : GIT_CANDIDATES;
  for (const p of list) {
    if (!path.isAbsolute(p)) throw new Error('OPENDUET_ICM_GIT_BIN must be an absolute path');
    let real; try { real = fs.realpathSync(p); } catch { continue; }
    const st = fs.statSync(real);
    if (!st.isFile() || (st.mode & 0o022) || !(st.mode & 0o111)) throw new Error(`git binary ${p} is not a protected executable file`);
    return real;
  }
  throw new Error('no git binary at a fixed system path (set OPENDUET_ICM_GIT_BIN)');
}
function gitEnv() {
  // Clean environment: nothing from the server's own GIT_* settings, no global/system config, no lazy fetch.
  return { PATH: '/usr/bin:/bin', HOME: '/nonexistent', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' };
}
function git(ctx, args, maxBuffer, overflow = 'blob_over_limit') {
  const left = ctx.deadline - Date.now();
  if (left <= 0) fail('git_deadline', 'snapshot read exceeded the operator wall deadline');
  try {
    return execFileSync(ctx.bin, ['--git-dir', ctx.gitDir, '-c', 'core.fsmonitor=false', '-c', 'protocol.allow=never', '-c', 'core.hooksPath=/dev/null', '-c', 'core.alternateRefsCommand=', ...args], { env: gitEnv(), maxBuffer, stdio: ['ignore', 'pipe', 'pipe'], timeout: left, killSignal: 'SIGKILL' });
  } catch (err) {
    if (err.code === 'ETIMEDOUT' || (err.signal === 'SIGKILL' && Date.now() >= ctx.deadline)) fail('git_deadline', 'snapshot read exceeded the operator wall deadline');
    if (err.code === 'ENOBUFS' || /maxBuffer/i.test(String(err.message))) fail(overflow, 'git output exceeds operator limit');
    fail('git_read_failed', 'pinned object not readable from local store');
  }
}

// pin: { gitDir, commit, tree }, limits: { files, fileBytes, totalBytes } -> Map(path -> Buffer)
// Repo-local config is read by git; refuse stores whose config pulls in other files (include/includeIf) so the read
// cannot be steered by files outside the pinned store.
function checkConfig(gitDir) {
  let fd;
  try { fd = fs.openSync(path.join(gitDir, 'config'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); } catch (err) { if (err.code === 'ENOENT') return; fail('pin_invalid', 'git config not readable (symlink refused)'); }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 65536) fail('pin_invalid', 'git config type/size');
    const text = fs.readFileSync(fd, 'utf8');
    if (/^\s*\[\s*include(?:if)?\b/im.test(text)) fail('git_config_include', 'snapshot store config uses include/includeIf');
  } finally { fs.closeSync(fd); }
}
function readSnapshot(pin, limits, { gitBin = resolveGit(null) } = {}) {
  if (!path.isAbsolute(pin.gitDir || '')) fail('pin_invalid', 'git dir must be an absolute path');
  if (!OID.test(pin.commit || '') || !OID.test(pin.tree || '')) fail('pin_invalid', 'commit/tree must be full object ids');
  let st;
  try { st = fs.lstatSync(pin.gitDir); } catch { fail('pin_invalid', 'git dir missing'); }
  if (st.isSymbolicLink() || !st.isDirectory()) fail('pin_invalid', 'git dir must be a real directory (no symlink)');
  if (!Number.isSafeInteger(limits.gitDeadlineMs) || limits.gitDeadlineMs <= 0) fail('pin_invalid', 'git deadline unset');
  checkConfig(pin.gitDir);
  const ctx = { gitDir: pin.gitDir, bin: gitBin, deadline: Date.now() + limits.gitDeadlineMs };
  const type = git(ctx, ['cat-file', '-t', pin.commit], 64).toString().trim();
  if (type !== 'commit') fail('commit_mismatch', 'pinned commit is not a commit object');
  const head = git(ctx, ['cat-file', 'commit', pin.commit], 1 << 20).toString('utf8').split('\n')[0];
  if (head !== `tree ${pin.tree}`) fail('tree_mismatch', 'pinned tree differs from the commit tree');
  // -r -t: list trees too so nested dirs and gitlinks are seen; -z: raw paths, no quoting.
  const listing = git(ctx, ['ls-tree', '-r', '-t', '-z', '--full-tree', pin.tree], (limits.files + 8) * 512, 'files_over_limit').toString('utf8');
  const files = new Map(); const seen = new Set(); const blobs = [];
  for (const rec of listing.split('\0').filter(Boolean)) {
    const m = /^(\d{6}) (blob|tree|commit) ([0-9a-f]+)\t(.+)$/s.exec(rec);
    if (!m) fail('tree_malformed', 'unexpected tree record');
    const [, mode, kind, id, p] = m;
    if (seen.has(p.toLowerCase())) fail('duplicate_path', `duplicate path ${p}`);
    seen.add(p.toLowerCase());
    if (kind === 'commit' || mode === '160000') fail('submodule', `submodule/gitlink not allowed: ${p}`);
    if (mode === '120000') fail('symlink', `symlink not allowed: ${p}`);
    if (kind === 'tree') { if (!DIRS.has(p)) fail('unsafe_path', `directory not allowed: ${p}`); continue; }
    if (mode !== '100644') fail('unsafe_mode', `only regular non-executable files: ${p}`);
    if (p.split('/').some((s) => s === '..' || s === '.' || s === '') || p.startsWith('/') || p.includes('\\') || !PATH_RE.test(p)) fail('unsafe_path', `path not allowed: ${p}`);
    blobs.push({ id, p });
  }
  if (blobs.length > limits.files) fail('files_over_limit', 'snapshot has more files than the operator limit');
  let total = 0;
  for (const b of blobs) {
    const size = Number(git(ctx, ['cat-file', '-s', b.id], 64).toString().trim());
    if (!Number.isSafeInteger(size) || size > limits.fileBytes) fail('blob_over_limit', `file over operator byte limit: ${b.p}`);
    total += size;
    if (total > limits.totalBytes) fail('total_over_limit', 'snapshot over operator total byte limit');
    const bytes = git(ctx, ['cat-file', 'blob', b.id], size + 1);
    if (bytes.length !== size) fail('blob_size_mismatch', `blob size changed: ${b.p}`);
    files.set(b.p, bytes);
  }
  return files;
}

module.exports = { readSnapshot, gitEnv, resolveGit };
