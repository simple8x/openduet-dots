'use strict';
// v5.3 (P0 Dừng tất cả): theo dõi tiến trình ĐỘC LẬP với sổ sách engine (orchestrator.stoppers/busy).
//  1. Nhãn tiến trình: server đặt OD_RUN_TAG=<ngẫu nhiên mỗi lần chạy> vào môi trường của chính nó. Engine truyền
//     process.env xuống mọi tiến trình con (childEnv chỉ bỏ OPENDUET_*), nên tiến trình con, cháu, kể cả đã setsid và đóng
//     stdio, vẫn mang nhãn trong /proc/<pid>/environ. Giới hạn: tiến trình tự xoá môi trường (exec với env rỗng) thì mất nhãn.
//  0. Cgroup v2 riêng (mạnh nhất, khuyên dùng khi triển khai: systemd service/scope riêng cho server): nếu lúc khởi động
//     cgroup của server chỉ chứa chính server, mọi tiến trình con cháu nằm trong cùng cgroup (kể cả đã setsid, đóng stdio,
//     xoá môi trường) -> đọc cgroup.procs là thấy hết. Giới hạn: tiến trình có quyền ghi cgroupfs (root, không sandbox) tự
//     chuyển được cgroup.
//  2. Pid namespace (hồ sơ strict): shim ghi sổ data/launcher/run/<pid>.json {pidns}. Mọi tiến trình trong namespace đó bị
//     tìm theo /proc/<pid>/ns/pid, không phụ thuộc môi trường. Init của namespace chết thì kernel diệt cả namespace.
// Chỉ đọc /proc của cùng người dùng (environ của người dùng khác không đọc được: bỏ qua).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TAG = 'OD_RUN_TAG';

function stat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = s.slice(s.lastIndexOf(')') + 2).split(' ');
    return { state: rest[0], start: rest[19] };
  } catch { return null; }
}

class ProcTracker {
  constructor({ runDir = null, env = process.env } = {}) {
    if (!env[TAG]) env[TAG] = crypto.randomBytes(12).toString('hex');
    this.tag = env[TAG];
    this.marker = Buffer.from(`${TAG}=${this.tag}\0`);
    this.runDir = runDir;
    this.supported = process.platform === 'linux' && fs.existsSync('/proc/self/environ');
    this.cgroup = this.supported ? ProcTracker.detectCgroup() : null;
  }

  // Cgroup v2 của server; dedicated = lúc khởi động chỉ có chính server trong đó.
  static detectCgroup() {
    try {
      const line = fs.readFileSync('/proc/self/cgroup', 'utf8').split('\n').find((l) => l.startsWith('0::'));
      if (!line) return null;
      const rel = line.slice(3).trim();
      const mi = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find((l) => / - cgroup2 /.test(l));
      if (!mi || rel === '/') return null;
      const dir = path.join(mi.split(' ')[4], rel);
      const procs = fs.readFileSync(path.join(dir, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean).map(Number);
      return { dir, dedicated: procs.length === 1 && procs[0] === process.pid };
    } catch { return null; }
  }

  sandboxes() {
    if (!this.runDir) return [];
    let files = []; try { files = fs.readdirSync(this.runDir).filter((f) => f.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const f of files) { try { const r = JSON.parse(fs.readFileSync(path.join(this.runDir, f), 'utf8')); if (r && r.pidns) out.push({ ...r, file: f }); } catch { /* */ } }
    return out;
  }

  // Tiến trình còn sống thuộc lần chạy này (trừ chính server). Trả [{ pid, start, why }].
  scan() {
    if (!this.supported) return [];
    const ns = new Set(this.sandboxes().map((s) => s.pidns));
    const out = [];
    const cg = new Set();
    if (this.cgroup?.dedicated) { try { for (const x of fs.readFileSync(path.join(this.cgroup.dir, 'cgroup.procs'), 'utf8').split('\n')) if (x) cg.add(Number(x)); } catch { /* */ } }
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      const pid = Number(d);
      if (pid === process.pid) continue;
      const st = stat(pid);
      if (!st || st.state === 'Z' || st.state === 'X') continue;
      let why = cg.has(pid) ? 'cgroup' : null;
      if (!why && ns.size) { try { if (ns.has(fs.readlinkSync(`/proc/${pid}/ns/pid`))) why = 'pidns'; } catch { /* */ } }
      if (!why) {
        try {
          const env = fs.readFileSync(`/proc/${pid}/environ`);
          if (env.indexOf(this.marker) === 0 || env.indexOf(Buffer.concat([Buffer.from([0]), this.marker])) >= 0) why = 'tag';
        } catch { /* không đọc được: không phải tiến trình của mình */ }
      }
      if (why) out.push({ pid, start: st.start, why });
    }
    return out;
  }

  // SIGKILL đúng tiến trình đã thấy (so thời điểm khởi động để không diệt nhầm pid đã được tái dùng).
  kill(list) {
    let n = 0;
    for (const p of list) { const st = stat(p.pid); if (st && st.start === p.start) { try { process.kill(p.pid, 'SIGKILL'); n++; } catch { /* */ } } }
    return n;
  }

  // Bỏ sổ của sandbox không còn tiến trình nào.
  prune() {
    const alive = new Set();
    for (const d of fs.readdirSync('/proc')) { if (/^\d+$/.test(d)) { try { alive.add(fs.readlinkSync(`/proc/${d}/ns/pid`)); } catch { /* */ } } }
    for (const s of this.sandboxes()) if (!alive.has(s.pidns)) { try { fs.rmSync(path.join(this.runDir, s.file), { force: true }); } catch { /* */ } }
  }

  guarantee(profile) {
    if (!this.supported) return { level: 'engine_bookkeeping', limits: ['Không có /proc: chỉ xác nhận theo sổ sách engine.'] };
    if (this.cgroup?.dedicated) return { level: 'cgroup', limits: ['Tiến trình có quyền ghi cgroupfs (root, không sandbox) tự chuyển được cgroup.'] };
    return profile === 'strict'
      ? { level: 'pid_namespace', limits: ['Tiến trình ngoài sandbox (shim, gh của connector) được theo dõi bằng nhãn môi trường.'] }
      : { level: 'env_tag', limits: ['Hồ sơ engine: tiến trình tự xoá môi trường (exec với env rỗng) VÀ tách khỏi nhóm tiến trình thì không theo dõi được.'] };
  }
}

module.exports = { ProcTracker, TAG };
