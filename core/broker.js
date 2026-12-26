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

// runner(args, { timeoutMs }) -> Promise<{ code, stdout }>. Mặc định: gh thật, env tối thiểu (PATH, HOME, GH_TOKEN nếu có).
function ghRunner(args, { timeoutMs = null } = {}) {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' };
    if (process.env.GH_TOKEN) env.GH_TOKEN = process.env.GH_TOKEN;
    let child; try { child = spawn('gh', args, { cwd: os.tmpdir(), env, stdio: ['ignore', 'pipe', 'ignore'], detached: true }); } catch { return resolve({ code: -1, stdout: '' }); }
    let out = ''; let size = 0;
    const timer = timeoutMs ? setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* */ } }, timeoutMs) : null;
    child.stdout.on('data', (d) => { size += d.length; if (size <= 4 * 1024 * 1024) out += d; });
    child.on('error', () => { if (timer) clearTimeout(timer); resolve({ code: -1, stdout: '' }); });
    child.on('close', (code) => { if (timer) clearTimeout(timer); resolve({ code, stdout: out }); });
  });
}

class GitHubBroker {
  constructor({ runner = ghRunner, timeoutMs = null } = {}) { Object.assign(this, { runner, timeoutMs }); }

  async get(pathname) {
    if (!/^repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./?=&-]+$/.test(pathname) || /(^|\/)\.\.?(\/|$)|\/\//.test(pathname)) throw Object.assign(new Error('Đường dẫn API không hợp lệ.'), { code: 'bad_path' });
    const r = await this.runner(['api', '-X', 'GET', '-H', 'Accept: application/vnd.github+json', pathname], { timeoutMs: this.timeoutMs });
    if (r.code !== 0) throw Object.assign(new Error('gh api lỗi (chưa đăng nhập, không có mạng, hoặc không có quyền).'), { code: 'broker_unavailable' });
    return r.stdout;
  }

  // Check runs của đúng một commit. Trả [{ id, name, status, conclusion, url }].
  async checks(slug, sha) {
    if (!SLUG.test(slug) || !SHA.test(sha)) throw Object.assign(new Error('slug/sha không hợp lệ.'), { code: 'bad_ref' });
    let j; try { j = JSON.parse(await this.get(`repos/${slug}/commits/${sha}/check-runs?per_page=100`)); } catch (err) { if (err.code) throw err; throw Object.assign(new Error('Phản hồi không đọc được.'), { code: 'broker_bad_json' }); }
    return (j.check_runs || []).map((c) => ({ id: Number(c.id) || null, name: scrubSecrets(String(c.name || '')).slice(0, 120), status: String(c.status || ''), conclusion: c.conclusion ? String(c.conclusion) : null, url: /^https:\/\/github\.com\//.test(c.html_url || '') ? c.html_url : null }));
  }

  // Đuôi log của một job (đã lọc bí mật, tối đa maxBytes).
  async jobLog(slug, jobId, maxBytes = 6000) {
    if (!SLUG.test(slug) || !Number.isSafeInteger(Number(jobId))) throw Object.assign(new Error('slug/job không hợp lệ.'), { code: 'bad_ref' });
    const text = await this.get(`repos/${slug}/actions/jobs/${Number(jobId)}/logs`);
    return scrubSecrets(text.slice(-maxBytes));
  }
}

module.exports = { GitHubBroker, slugFromRemote, ghRunner };
