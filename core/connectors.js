'use strict';
// Connector (Dots/Duet: agent làm việc qua các ứng dụng bạn đã kết nối). Chỉ đọc.
// Mỗi connector trả về "tín hiệu" để proactive biến thành gợi ý; không connector nào tự ghi.
// v5.1:
//  - Tiến trình chạy trong nhóm tiến trình riêng; huỷ (Dừng tất cả, hết giờ, check-in mới thay thế) diệt cả nhóm.
//  - Hết giờ: OPENDUET_CONNECTOR_TIMEOUT_SEC nếu bạn đặt; không đặt thì không có giờ cố định, check-in bị chặn trên
//    bởi mốc check-in kế tiếp (proactive huỷ lần cũ) và Dừng tất cả.
//  - Vân tay tín hiệu theo nội dung (không chỉ số lượng): đổi nội dung file bẩn hay commit chưa push thì vân tay đổi.
//  - Không lưu nội dung nguồn: chỉ lưu sha256.
const { spawn } = require('child_process');
const crypto = require('crypto');
const { wrap, childEnv } = require('../sandbox');

const OUT_CAP = 8 * 1024 * 1024; // kế thừa maxBuffer của v5 cho đầu ra cần đọc (không phải đầu ra băm)
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// opts: { signal, timeoutMs, hash, input }. hash=true: băm stdout dạng luồng, không giữ nội dung.
function run(cmd, args, cwd, opts = {}) {
  const [c, a] = wrap(cmd, args, cwd);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(c, a, { cwd, detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: childEnv({ GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1', GIT_OPTIONAL_LOCKS: '0' }) });
    } catch { return resolve({ ok: false, code: 'spawn_failed', stdout: '' }); }
    const h = opts.hash ? crypto.createHash('sha256') : null;
    const chunks = []; let size = 0; let why = null; let done = false;
    const killGroup = (reason) => { if (done) return; why ||= reason; try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* đã thoát */ } } };
    const timer = opts.timeoutMs ? setTimeout(() => killGroup('timeout'), opts.timeoutMs) : null;
    const onAbort = () => killGroup('aborted');
    if (opts.signal) { if (opts.signal.aborted) onAbort(); else opts.signal.addEventListener('abort', onAbort, { once: true }); }
    child.stdout.on('data', (d) => {
      if (h) { h.update(d); return; }
      size += d.length;
      if (size > OUT_CAP) return killGroup('output_too_large');
      chunks.push(d);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input || '');
    const finish = (code) => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (why) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* nhóm đã hết */ } }
      resolve({ ok: !why && code === 0, code: why || code, stdout: h ? h.digest('hex') : Buffer.concat(chunks).toString('utf8') });
    };
    child.on('error', () => finish('spawn_failed'));
    child.on('close', finish);
  });
}

const G = ['-c', 'core.fsmonitor=false'];
const fail = (code) => ({ error: code, signals: [] });

const git = {
  id: 'git',
  async signals(repo, opts) {
    const out = [];
    const st = await run('git', [...G, 'status', '--porcelain=v1', '-z'], repo.cwd, opts);
    if (!st.ok) return fail(st.code === 'timeout' || st.code === 'aborted' ? `git_${st.code}` : 'git_status_failed');
    const entries = st.stdout.split('\0').filter((e) => /^.. /.test(e));
    if (entries.length) {
      // Nội dung: diff so với HEAD (tắt diff ngoài/textconv) + hash các file chưa theo dõi (hash-object không -w, tắt filter).
      const diff = await run('git', [...G, 'diff', 'HEAD', '--binary', '--no-ext-diff', '--no-textconv'], repo.cwd, { ...opts, hash: true });
      const others = await run('git', [...G, 'ls-files', '--others', '--exclude-standard', '-z'], repo.cwd, opts);
      if (!others.ok) return fail(`git_${others.code === 'timeout' || others.code === 'aborted' ? others.code : 'ls_files_failed'}`);
      const paths = others.stdout.split('\0').filter(Boolean);
      const blobs = paths.length ? await run('git', [...G, 'hash-object', '--no-filters', '--stdin-paths'], repo.cwd, { ...opts, input: paths.join('\n') + '\n' }) : { ok: true, stdout: '' };
      if (!blobs.ok) return fail('git_hash_failed');
      const n = entries.length;
      out.push({ key: `git:dirty:${repo.id}`, sig: sha(`${st.stdout}\n${diff.ok ? diff.stdout : 'nohead'}\n${blobs.stdout}`), kind: 'ask', title: `${repo.name}: ${n} thay đổi chưa commit`,
        objective: `Tóm tắt ${n} thay đổi chưa commit trong repo (git status, git diff), nhóm theo mục đích, và nêu thay đổi nào có vẻ dở dang. Chỉ đọc.` });
    }
    const refs = await run('git', [...G, 'for-each-ref', '--format=%(refname:short)%09%(objectname)%09%(upstream:track)', 'refs/heads'], repo.cwd, opts);
    if (!refs.ok) return { error: 'git_refs_failed', signals: out };
    for (const line of refs.stdout.split('\n')) {
      const [branch, oid, track] = line.split('\t');
      const m = /ahead (\d+)/.exec(track || '');
      if (branch && m && !branch.startsWith('openduet/')) {
        // Vân tay = commit đầu nhánh: đổi nội dung commit (amend, rebase) mà số commit giữ nguyên vẫn đổi vân tay.
        out.push({ key: `git:ahead:${repo.id}:${branch}`, sig: oid, kind: 'ask', title: `${repo.name}: nhánh ${branch} có ${m[1]} commit chưa push`,
          objective: `Liệt kê ${m[1]} commit chưa push trên nhánh ${branch} (git log @{u}..${branch}) và tóm tắt chúng. Chỉ đọc, không push.` });
      }
    }
    return { signals: out };
  },
};

const github = {
  id: 'github',
  async signals(repo, opts) {
    const out = [];
    const mine = await run('gh', ['pr', 'list', '--author', '@me', '--state', 'open', '--json', 'number,title,headRefOid,statusCheckRollup'], repo.cwd, opts);
    if (!mine.ok) return fail(mine.code === 'timeout' || mine.code === 'aborted' ? `gh_${mine.code}` : 'gh_unavailable');
    let prs = [];
    try { prs = JSON.parse(mine.stdout || '[]'); } catch { return fail('gh_bad_output'); }
    for (const pr of Array.isArray(prs) ? prs : []) {
      const failed = (pr.statusCheckRollup || []).filter((c) => ['FAILURE', 'ERROR', 'TIMED_OUT'].includes(String(c.conclusion || c.state || '').toUpperCase()));
      if (failed.length && Number.isInteger(pr.number)) {
        out.push({ key: `gh:ci:${repo.id}:${pr.number}`, sig: sha(`${pr.headRefOid || ''}\n${failed.map((c) => c.name || c.context || '').sort().join(',')}`), kind: 'ask',
          title: `${repo.name}: PR #${pr.number} có ${failed.length} check lỗi`,
          objective: `Đọc log các check lỗi của PR #${pr.number} (gh pr checks ${pr.number}, gh run view --log-failed), tìm nguyên nhân và đề xuất cách sửa. Chỉ đọc, không push.` });
      }
    }
    const review = await run('gh', ['pr', 'list', '--search', 'review-requested:@me', '--state', 'open', '--json', 'number,title,headRefOid'], repo.cwd, opts);
    if (!review.ok) return { error: review.code === 'timeout' || review.code === 'aborted' ? `gh_${review.code}` : 'gh_unavailable', signals: out };
    let asks = [];
    try { asks = JSON.parse(review.stdout || '[]'); } catch { asks = []; }
    for (const pr of Array.isArray(asks) ? asks : []) {
      if (!Number.isInteger(pr.number)) continue;
      out.push({ key: `gh:review:${repo.id}:${pr.number}`, sig: sha(String(pr.headRefOid || '')), kind: 'ask', title: `${repo.name}: PR #${pr.number} chờ bạn review`,
        objective: `Tóm tắt PR #${pr.number} (gh pr view ${pr.number}, gh pr diff ${pr.number}) để bạn review: mục đích, rủi ro, chỗ cần xem kỹ. Chỉ đọc, không comment.` });
    }
    return { signals: out };
  },
};

module.exports = { connectors: { git, github }, run };
