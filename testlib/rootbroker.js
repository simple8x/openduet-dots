'use strict';
// v5.5 (chỉ test, chạy bằng root như admin): dựng effect broker THẬT bằng UID riêng (odbroker, không root), mode production,
// đích merge = bản clone của repo làm việc, thuộc broker (nhóm controller chỉ đọc). Không gọi dịch vụ thật.
// Trả về env cho server: socket + file khoá + ánh xạ repo làm việc -> đích broker + TTL permit của TEST (không phải mặc định).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFileSync } = require('child_process');

const SERVICE = path.join(__dirname, '..', 'broker', 'service.js');
const SETPRIV = '/usr/bin/setpriv';
const sh = (cmd, args, opt = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opt }).trim();
function user(name) {
  if (spawnSync('id', ['-u', name]).status !== 0) sh('useradd', ['-M', '-U', '-s', '/usr/sbin/nologin', name]);
  return { uid: Number(sh('id', ['-u', name])), gid: Number(sh('id', ['-g', name])) };
}

async function startRootBroker({ controller, agentUids = [], source, name = 'odbroker' }) {
  if (process.getuid() !== 0) throw new Error('startRootBroker cần root (admin dựng tài khoản)');
  const B = user(name);
  fs.mkdirSync('/srv', { recursive: true, mode: 0o755 });
  const base = fs.realpathSync(fs.mkdtempSync('/srv/odb-')); fs.chmodSync(base, 0o755);
  const d = (n) => path.join(base, n);
  for (const n of ['etc', 'target']) fs.mkdirSync(d(n), { mode: 0o755 });
  for (const n of ['state', 'home']) { fs.mkdirSync(d(n), { mode: 0o700 }); fs.chownSync(d(n), B.uid, B.gid); }
  fs.mkdirSync(d('run'), { mode: 0o750 }); fs.chownSync(d('run'), B.uid, controller.gid); fs.chmodSync(d('run'), 0o2750);
  fs.writeFileSync(d('etc/permit.key'), crypto.randomBytes(32), { mode: 0o640 }); fs.chownSync(d('etc/permit.key'), B.uid, controller.gid);
  const T = d('target/repo');
  fs.writeFileSync(d('etc/admin.gitconfig'), '[safe]\n\tdirectory = *\n');
  sh('git', ['clone', '-q', '--no-hardlinks', source, T], { env: { PATH: '/usr/bin:/bin', HOME: '/root', GIT_CONFIG_GLOBAL: d('etc/admin.gitconfig') } });
  sh('git', ['-C', T, 'remote', 'remove', 'origin'], { env: { PATH: '/usr/bin:/bin', HOME: '/root', GIT_CONFIG_GLOBAL: d('etc/admin.gitconfig') } });
  sh('chown', ['-R', `${B.uid}:${controller.gid}`, T]); sh('chmod', ['-R', 'g-w,o-rwx,g+rX', T]); fs.chmodSync(d('target'), 0o755);
  const cfg = { mode: 'production', controllerUid: controller.uid, agentUids, stateDir: d('state'), home: d('home'), socketPath: d('run/broker.sock'), keyFile: d('etc/permit.key'), bin: { git: '/usr/bin/git', setpriv: SETPRIV }, targets: [{ kind: 'local', path: T }] };
  fs.writeFileSync(d('etc/config.json'), JSON.stringify(cfg), { mode: 0o644 });
  const child = spawn(SETPRIV, ['--reuid', String(B.uid), '--regid', String(B.gid), '--clear-groups', '--no-new-privs', process.execPath, SERVICE, '--config', d('etc/config.json')], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: d('home') }, detached: true });
  let log = ''; child.stdout.on('data', (x) => { log += x; }); child.stderr.on('data', (x) => { log += x; });
  const t0 = Date.now(); while (!fs.existsSync(cfg.socketPath) && Date.now() - t0 < 15000 && child.exitCode === null) await new Promise((r) => setTimeout(r, 50));
  if (!fs.existsSync(cfg.socketPath)) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* */ } throw new Error(`broker không khởi động: ${log}`); }
  const env = { OPENDUET_BROKER_SOCKET: cfg.socketPath, OPENDUET_BROKER_KEY_FILE: cfg.keyFile, OPENDUET_BROKER_TARGETS: JSON.stringify({ [source]: T }), OPENDUET_PERMIT_TTL_MS: '600000' /* giá trị CỦA TEST, không phải mặc định */ };
  return {
    env, target: T, base, uid: B.uid, log: () => log,
    stop() { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* */ } try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* */ } },
  };
}
module.exports = { startRootBroker };
