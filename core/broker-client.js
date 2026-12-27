'use strict';
// v5.5: phía controller của effect broker. Controller giữ quyền DUYỆT (cấp permit ký HMAC); KHÔNG thực hiện tác động Git.
// Tác động chỉ được cho phép khi ranh giới kiểm được: broker là tiến trình + UID riêng (không root), khác UID controller và
// UID agent; agent không vào được thư mục socket, không đọc được khoá. Không kiểm được -> BLOCKED (không có đường lui cùng UID).
// Chế độ dev KHÔNG tách UID chỉ khi bật tường minh OPENDUET_BROKER_INSECURE_DEV=1, server KHÔNG ở production và không
// chạy root; binding ghi broker = 'insecure-dev' và câu hỏi duyệt cảnh báo.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const P = require('../broker/permit');
const C = require('../broker/checks');

const SERVICE = path.join(__dirname, '..', 'broker', 'service.js');
const errOf = (msg, code, applied = false, extra = {}) => Object.assign(new Error(msg), { code, applied, ...extra });

class BrokerClient {
  constructor({ socketPath, key, dev = null }) { Object.assign(this, { socketPath, key, dev }); this.epoch = 0; this._probe = null; }

  // Một yêu cầu: kết nối, gửi dòng JSON ký HMAC (+ khối pack), nhận các dòng trả lời. onEvent cho sự kiện trung gian.
  request(op, body = {}, { pack = null, onEvent = () => {}, until = (m) => m.ok === false || m.event === 'result' || (m.ok && !m.event) } = {}) {
    return new Promise((resolve, reject) => {
      const s = net.createConnection(this.socketPath);
      let buf = ''; let done = false;
      const finish = (fn, v) => { if (done) return; done = true; s.destroy(); fn(v); };
      s.on('error', (err) => finish(reject, errOf(`không kết nối được broker: ${err.message}`, 'broker_unreachable')));
      s.on('close', () => finish(reject, errOf('broker đóng kết nối giữa chừng', 'broker_disconnected', 'unknown')));
      s.on('connect', () => {
        const ts = Date.now();
        s.write(`${JSON.stringify({ op, body, ts, mac: P.mac(this.key, { op, body, ts }) })}\n`);
      });
      s.on('data', (d) => {
        buf += d; let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          let m; try { m = JSON.parse(buf.slice(0, i)); } catch { m = { ok: false, code: 'bad_reply' }; }
          buf = buf.slice(i + 1);
          if (m.event === 'accepted' && pack) {
            onEvent(m);
            (async () => {
              for await (const chunk of pack()) s.write(`${JSON.stringify({ op: 'chunk', data: Buffer.from(chunk).toString('base64') })}\n`);
              s.write(`${JSON.stringify({ op: 'end' })}\n`);
            })().catch((err) => finish(reject, errOf(`không gửi được pack: ${err.message}`, 'pack_send_failed', false)));
            continue;
          }
          if (until(m)) { finish(resolve, m); return; }
          onEvent(m);
        }
      });
    });
  }
  hello() { return this.request('hello'); }

  // Kiểm ranh giới (phần tĩnh) trước MỖI tác động. Phần thử thật trong sandbox của agent do orchestrator làm (sandboxProbe).
  async probe({ agentUid = null } = {}) {
    if (this.dev) {
      const h = await this.hello().catch((err) => ({ ok: false, error: err.message }));
      return h.ok ? { ok: true, boundary: 'insecure-dev', brokerUid: h.uid } : { ok: false, boundary: 'blocked', why: `broker dev không chạy: ${h.error || h.code}` };
    }
    const why = [];
    let h;
    try { h = await this.hello(); } catch (err) { return { ok: false, boundary: 'blocked', why: err.message }; }
    if (!h.ok) return { ok: false, boundary: 'blocked', why: h.error || h.code };
    const me = process.getuid();
    if (h.insecure || h.mode !== 'production') why.push('broker không ở mode production');
    if (h.uid === 0) why.push('broker chạy root');
    if (h.uid === me) why.push('broker cùng UID controller');
    if (agentUid !== null && h.uid === agentUid) why.push('broker cùng UID agent');
    let st; try { st = fs.statSync(this.socketPath); } catch { st = null; }
    if (!st || st.uid !== h.uid) why.push('socket không thuộc UID broker');
    const dir = C.groupDir(path.dirname(this.socketPath), h.uid); if (dir) why.push(`thư mục socket: ${dir}`);
    try { const k = fs.statSync(this.keyFile); if (k.mode & 0o007) why.push('khoá permit đọc được bởi người khác'); } catch { why.push('không stat được khoá permit'); }
    const paths = { key: this.keyFile, socket: this.socketPath, state: h.stateDir || null };
    return why.length ? { ok: false, boundary: 'blocked', why: why.join('; '), brokerUid: h.uid, paths } : { ok: true, boundary: 'separated', brokerUid: h.uid, paths };
  }

  permit(fields) {
    const ttl = Number(process.env.OPENDUET_PERMIT_TTL_MS);
    // Thời hạn permit: tham số của chủ hệ thống (UNKNOWN). Chưa đặt -> không cấp permit (fail closed), không tự chọn số.
    if (!Number.isSafeInteger(ttl) || ttl <= 0) throw errOf('Chưa đặt thời hạn permit (OPENDUET_PERMIT_TTL_MS, chủ hệ thống quyết định); không tác động.', 'permit_ttl_unset');
    return { v: 1, id: crypto.randomBytes(12).toString('hex'), epoch: this.epoch, exp: Date.now() + ttl, ...fields };
  }
  async execute(permit, pack, onEvent) {
    const body = { permit };
    if (this.dev && permit.action !== 'merge') { const g = which('gh'); if (g) body.devGh = g; }
    return this.request('execute', body, { pack, onEvent });
  }
  status(effectId) { return this.request('status', { effectId }); }
  cancel(effectId, permitId) { return this.request('cancel', { effectId, permitId }); }
  reconcile(effectId) { return this.request('reconcile', { effectId }); }
  raiseEpoch(min) { return this.request('epoch', { min }); }
}
function which(bin) { for (const d of String(process.env.PATH || '').split(':')) { const p = path.join(d, bin); try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* */ } } return null; }

// ---------- dev: broker cùng UID, tiến trình riêng (chỉ khi bật tường minh) ----------
function startDev() {
  if (process.getuid && process.getuid() === 0) throw errOf('Không chạy broker dev cùng UID khi server là root.', 'broker_dev_refused');
  if (process.env.OPENDUET_MODE === 'production' || process.env.NODE_ENV === 'production') throw errOf('Không chạy broker dev ở production.', 'broker_dev_refused');
  // Dùng chung một broker dev giữa các tiến trình của cùng một lượt test (tiến trình con, server con) như broker production
  // (một dịch vụ, một sổ): OPENDUET_BROKER_DEV_DIR được đặt cho tiến trình con thừa kế.
  const shared = process.env.OPENDUET_BROKER_DEV_DIR;
  if (shared && fs.existsSync(path.join(shared, 'config.json'))) {
    const cfg0 = JSON.parse(fs.readFileSync(path.join(shared, 'config.json'), 'utf8'));
    const dev0 = { root: shared, cfg: cfg0, cfgFile: path.join(shared, 'config.json'), faultFile: cfg0.faultFile, child: null, shared: true };
    dev0.setFault = (f) => fs.writeFileSync(cfg0.faultFile, JSON.stringify(f || {}));
    dev0.start = () => { throw errOf('broker dev dùng chung do tiến trình khác quản lý', 'broker_dev_shared'); };
    dev0.kill = () => {}; dev0.restart = () => { throw errOf('broker dev dùng chung do tiến trình khác quản lý', 'broker_dev_shared'); };
    return { socketPath: cfg0.socketPath, key: fs.readFileSync(cfg0.keyFile), dev: dev0 };
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'od-broker-dev-'));
  fs.chmodSync(root, 0o700);
  const dirs = { state: path.join(root, 'state'), home: path.join(root, 'home'), run: path.join(root, 'run') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { mode: 0o700 });
  const keyFile = path.join(root, 'permit.key'); fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o600 });
  const faultFile = path.join(root, 'fault.json');
  const cfg = { mode: 'test', allowSameUid: true, stateDir: dirs.state, home: dirs.home, socketPath: path.join(dirs.run, 'broker.sock'), keyFile, faultFile,
    bin: { git: C.pinBin(['/usr/bin/git', '/bin/git'], [0], { check: false }).bin, setpriv: C.pinBin(['/usr/bin/setpriv', '/bin/setpriv'], [0], { check: false }).bin },
    childPath: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
    testPrefixes: String(process.env.OPENDUET_BROKER_DEV_ALLOW || '').split(':').filter(Boolean), targets: [] };
  const cfgFile = path.join(root, 'config.json'); fs.writeFileSync(cfgFile, JSON.stringify(cfg), { mode: 0o600 });
  const dev = { root, cfg, cfgFile, faultFile, child: null };
  dev.start = () => {
    const log = fs.openSync(path.join(root, 'broker.log'), 'a', 0o600);
    const ch = spawn(process.execPath, [SERVICE, '--config', cfgFile], { stdio: ['ignore', 'ignore', log], env: { PATH: '/usr/bin:/bin', HOME: dirs.home }, detached: true });
    fs.closeSync(log);
    ch.unref(); dev.child = ch;
    Object.defineProperty(dev, 'stderr', { configurable: true, get: () => { try { return fs.readFileSync(path.join(root, 'broker.log'), 'utf8').slice(-4000); } catch { return ''; } } });
    const t0 = Date.now();
    while (!fs.existsSync(cfg.socketPath)) { if (Date.now() - t0 > 15000 || ch.exitCode !== null) throw errOf(`broker dev không khởi động: ${dev.stderr || ''}`, 'broker_unreachable'); spawnSync('sleep', ['0.02']); }
  };
  dev.kill = () => {
    const pid = dev.child && dev.child.pid;
    try { dev.child.kill('SIGKILL'); } catch { /* */ }
    const t0 = Date.now(); while (pid && C.procStart(pid) && Date.now() - t0 < 5000) spawnSync('sleep', ['0.02']);
    try { fs.rmSync(cfg.socketPath, { force: true }); } catch { /* */ }
  };
  dev.restart = () => { dev.kill(); dev.start(); };
  dev.setFault = (f) => fs.writeFileSync(faultFile, JSON.stringify(f || {}));
  // CHỈ test: khởi động lại broker dev với cấu hình khác (vd git giả để tiêm lỗi vào git CỦA BROKER); sổ giữ nguyên.
  dev.reconfigure = (patch) => { const base = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); const next = { ...base, ...patch, bin: { ...base.bin, ...(patch.bin || {}) } }; fs.writeFileSync(cfgFile, JSON.stringify(next), { mode: 0o600 }); dev.restart(); };
  dev.baseConfig = JSON.parse(JSON.stringify(cfg));
  dev.resetConfig = () => { fs.writeFileSync(cfgFile, JSON.stringify(dev.baseConfig), { mode: 0o600 }); dev.restart(); };
  process.on('exit', () => { try { dev.child.kill('SIGKILL'); } catch { /* */ } });
  dev.start();
  process.env.OPENDUET_BROKER_DEV_DIR = root;
  return { socketPath: cfg.socketPath, key: fs.readFileSync(keyFile), dev };
}

let singleton = null;
function client() {
  if (singleton) return singleton;
  if (process.env.OPENDUET_BROKER_INSECURE_DEV === '1') {
    const d = startDev();
    singleton = new BrokerClient(d);
    return singleton;
  }
  const socketPath = process.env.OPENDUET_BROKER_SOCKET; const keyFile = process.env.OPENDUET_BROKER_KEY_FILE;
  if (!socketPath || !keyFile) throw errOf('Chưa cấu hình effect broker (OPENDUET_BROKER_SOCKET, OPENDUET_BROKER_KEY_FILE); tác động Git bị chặn.', 'broker_unconfigured');
  let key; try { key = fs.readFileSync(keyFile); } catch (err) { throw errOf(`Không đọc được khoá permit: ${err.message}`, 'broker_unconfigured'); }
  singleton = new BrokerClient({ socketPath, key });
  singleton.keyFile = keyFile;
  return singleton;
}
const reset = () => { if (singleton && singleton.dev) singleton.dev.kill(); singleton = null; };
module.exports = { client, reset, BrokerClient, errOf };
