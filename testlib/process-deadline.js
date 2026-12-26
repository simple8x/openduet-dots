'use strict';
// Test-only Linux supervisor. The test worker is a separate process, so a
// synchronous hang or a resource created before boot()/launch() returns cannot
// block the deadline. Track detached descendants by PID + starttime, not by
// Playwright private APIs or late registration.
const fs = require('fs');
const { spawn } = require('child_process');

function proc(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const x = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    return { pid, ppid: Number(x[1]), state: x[0], start: x[19] };
  } catch { return null; }
}
const sameAlive = (p) => { const cur = proc(p.pid); return cur && cur.start === p.start && !['Z', 'X'].includes(cur.state); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function runWithDeadline(ms, file, args, { env = process.env, onOutput = () => {} } = {}) {
  if (process.platform !== 'linux') throw new Error('Hard deadline supervisor requires Linux /proc (no claimed cleanup on other hosts).');
  const child = spawn(file, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const seen = new Map();
  const first = proc(child.pid);
  if (first) seen.set(first.pid, first);
  const scan = () => {
    const all = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p)).map((p) => proc(Number(p))).filter(Boolean);
    if (!seen.has(child.pid) && child.exitCode === null && child.signalCode === null) {
      const p = all.find((x) => x.pid === child.pid && x.ppid === process.pid);
      if (p) seen.set(p.pid, p);
    }
    // Never follow a reused PID; do include descendants that created a new
    // process group/session, and retain their identity after reparenting.
    const live = new Set(all.filter((p) => seen.get(p.pid)?.start === p.start).map((p) => p.pid));
    let changed;
    do {
      changed = false;
      for (const p of all) if (!live.has(p.pid) && live.has(p.ppid)) { seen.set(p.pid, p); live.add(p.pid); changed = true; }
    } while (changed);
  };
  let output = '';
  const append = (d) => { const text = String(d); output = (output + text).slice(-32000); onOutput(text); };
  child.stdout.on('data', append); child.stderr.on('data', append);
  const exited = new Promise((resolve) => {
    child.once('error', (err) => resolve({ error: err }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const interval = setInterval(scan, 25);
  let timer;
  let outcome;
  try {
    scan();
    outcome = await Promise.race([exited, new Promise((r) => { timer = setTimeout(() => r({ deadline: true }), ms); })]);
    scan();
    const leaked = [...seen.values()].filter(sameAlive);
    if (outcome.deadline || outcome.error || outcome.code !== 0 || leaked.length) {
      // Stop worker and all known descendants before killing so no new child
      // can be created after timeout. Re-scan to catch late descendants.
      for (let i = 0; i < 3; i++) {
        scan();
        for (const p of seen.values()) if (sameAlive(p)) { try { process.kill(p.pid, 'SIGSTOP'); } catch { /* gone */ } }
      }
      if (first && sameAlive(first)) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
      for (const p of seen.values()) if (sameAlive(p)) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
      // Wait for direct child's exit and check the rest. Destroy our pipe
      // handles even if an unsupported orphan still has an inherited fd.
      child.stdout.destroy(); child.stderr.destroy();
      const end = Date.now() + 2000;
      while ([...seen.values()].some(sameAlive) && Date.now() < end) await pause(20);
      const left = [...seen.values()].filter(sameAlive);
      await Promise.race([exited, pause(Math.max(0, end - Date.now()))]);
      if (left.length || (child.exitCode === null && child.signalCode === null && !outcome.error)) throw new Error(`không xác nhận được dọn tiến trình trình duyệt: ${left.map((p) => p.pid).join(', ')}\n${output}`);
      if (outcome.deadline) throw new Error(`hết hạn mức thời gian trình duyệt (${ms} ms, cả vòng đời): không kết luận thành công\n${output}`);
      if (outcome.error) throw outcome.error;
      throw new Error(`Tiến trình test trình duyệt lỗi hoặc còn tiến trình con (${outcome.code}/${outcome.signal}):\n${output}`);
    }
    return output;
  } finally {
    clearInterval(interval);
    clearTimeout(timer);
    child.stdout.destroy(); child.stderr.destroy();
  }
}
module.exports = { runWithDeadline, proc };
