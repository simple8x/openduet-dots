'use strict';
// v5.4: broker GitHub CHỈ ĐỌC, chạy trong tiến trình server (có mạng), tách khỏi sandbox chạy code của repo (không mạng).
// - Không chạy lệnh nào của repo: chỉ `gh api` với đường dẫn API do broker tự dựng (GET), cwd trung lập (không phải repo),
//   nên không đọc cấu hình/hook của repo. Không có hàm ghi: push/PR vẫn chỉ qua Gate (hành động pr, luôn chờ bạn).
// - Kết quả được lọc bí mật và cắt gọn trước khi vào task hay memory.
const os = require('os');
const { spawn } = require('child_process');
const { scrubSecrets } = require('../redact');

const SLUG = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{40}$/;

// owner/repo từ URL remote github.com (https, ssh, git@). Không phải github.com hoặc lạ: null (không đoán).
function slugFromRemote(url) {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/.exec(String(url || '').trim());
  return m && SLUG.test(m[1]) ? m[1] : null;
}

// runner(args, { timeoutMs, signal }) -> Promise<{ code, stdout }>. Mặc định: gh thật, env tối thiểu (PATH, HOME, GH_TOKEN nếu có).
// v5.4.1: signal (AbortSignal) huỷ được lệnh đang chạy (Dừng tất cả, đổi epoch): giết cả nhóm tiến trình, trả code -2.
let DEV_GH = null;
function ghBin() {
  const pinned = require('../broker/checks').pinBin([process.env.OPENDUET_GH_BIN, '/usr/bin/gh', '/usr/local/bin/gh'], [0]).bin;
  if (process.env.OPENDUET_BROKER_INSECURE_DEV === '1' && process.env.OPENDUET_ENV !== 'production' && !(process.getuid && process.getuid() === 0)) {
    for (const d of String(process.env.PATH || '').split(':')) { const p = require('path').join(d, 'gh'); try { require('fs').accessSync(p, require('fs').constants.X_OK); DEV_GH = p; return p; } catch { /* */ } }
  }
  return pinned;
}
function ghRunner(args, { timeoutMs = null, signal = null } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ code: -2, stdout: '' });
    const env = { PATH: '/usr/bin:/bin', HOME: process.env.HOME, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' };
    if (process.env.GH_TOKEN) env.GH_TOKEN = process.env.GH_TOKEN;
    // v5.5 (F2): gh (chạy NGOÀI sandbox, có token) là binary đã ghim (root sở hữu, cha không ghi được), không theo PATH.
    // Chỉ chế độ dev KHÔNG tách UID (bật tường minh, không production) mới dùng gh theo PATH (gh giả của test).
    const bin = ghBin();
    if (!bin) return resolve({ code: -1, stdout: '' });
    let child; try { child = spawn(bin, args, { cwd: os.tmpdir(), env: bin === DEV_GH ? { ...env, PATH: process.env.PATH } : env, stdio: ['ignore', 'pipe', 'ignore'], detached: true }); } catch { return resolve({ code: -1, stdout: '' }); }
    let out = ''; let size = 0;
    const timer = timeoutMs ? setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* */ } }, timeoutMs) : null;
    const onAbort = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('close', () => signal?.removeEventListener('abort', onAbort));
    child.stdout.on('data', (d) => { size += d.length; if (size <= 4 * 1024 * 1024) out += d; });
    child.on('error', () => { if (timer) clearTimeout(timer); resolve({ code: -1, stdout: '' }); });
    child.on('close', (code) => { if (timer) clearTimeout(timer); resolve({ code, stdout: out }); });
  });
}

class GitHubBroker {
  constructor({ runner = ghRunner, timeoutMs = null } = {}) { Object.assign(this, { runner, timeoutMs }); }

  async get(pathname, { signal = null } = {}) {
    if (!/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./?=&-]+$/.test(pathname) || /(^|\/)\.\.?(\/|$)|\/\//.test(pathname)) throw Object.assign(new Error('Đường dẫn API không hợp lệ.'), { code: 'bad_path' });
    if (signal?.aborted) throw Object.assign(new Error('Đã huỷ.'), { code: 'aborted' });
    const r = await this.runner(['api', '-X', 'GET', '-H', 'Accept: application/vnd.github+json', pathname], { timeoutMs: this.timeoutMs, signal });
    if (signal?.aborted || r.code === -2) throw Object.assign(new Error('Đã huỷ.'), { code: 'aborted' });
    if (r.code !== 0) throw Object.assign(new Error('gh api lỗi (chưa đăng nhập, không có mạng, hoặc không có quyền).'), { code: 'broker_unavailable' });
    return r.stdout;
  }

  // Check runs của đúng một commit. Trả [{ id, name, status, conclusion, url }].
  // v5.4.1: SHA đầu nhánh TRÊN REMOTE (không dùng HEAD local để chọn commit cần đọc CI).
  async branchHead(slug, branch, { signal = null } = {}) {
    if (!SLUG.test(slug) || !/^[A-Za-z0-9._/-]{1,200}$/.test(String(branch)) || /\.\.|^\/|\/$|\/\//.test(branch)) throw Object.assign(new Error('slug/nhánh không hợp lệ.'), { code: 'bad_ref' });
    let j; try { j = JSON.parse(await this.get(`repos/${slug}/branches/${branch.split('/').map(encodeURIComponent).join('/')}`, { signal })); } catch (err) { if (err.code) throw err; throw Object.assign(new Error('Phản hồi không đọc được.'), { code: 'broker_bad_json' }); }
    const sha = String(j?.commit?.sha || '');
    if (!SHA.test(sha)) throw Object.assign(new Error('Không đọc được SHA nhánh trên remote.'), { code: 'broker_bad_json' });
    return sha;
  }

  async checks(slug, sha, { signal = null } = {}) {
    if (!SLUG.test(slug) || !SHA.test(sha)) throw Object.assign(new Error('slug/sha không hợp lệ.'), { code: 'bad_ref' });
    let j; try { j = JSON.parse(await this.get(`repos/${slug}/commits/${sha}/check-runs?per_page=100`, { signal })); } catch (err) { if (err.code) throw err; throw Object.assign(new Error('Phản hồi không đọc được.'), { code: 'broker_bad_json' }); }
    return (j.check_runs || []).map((c) => ({ id: Number(c.id) || null, name: scrubSecrets(String(c.name || '')).slice(0, 120), status: String(c.status || ''), conclusion: c.conclusion ? String(c.conclusion) : null, url: /^https:\/\/github\.com\//.test(c.html_url || '') ? c.html_url : null }));
  }

  // Đuôi log của một job (đã lọc bí mật, tối đa maxBytes).
  async jobLog(slug, jobId, { signal = null, maxBytes = 6000 } = {}) {
    if (!SLUG.test(slug) || !Number.isSafeInteger(Number(jobId))) throw Object.assign(new Error('slug/job không hợp lệ.'), { code: 'bad_ref' });
    const text = await this.get(`repos/${slug}/actions/jobs/${Number(jobId)}/logs`, { signal });
    return scrubSecrets(text.slice(-maxBytes));
  }
}

module.exports = { GitHubBroker, slugFromRemote, ghRunner };
