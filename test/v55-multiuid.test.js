'use strict';
// v5.5: ranh giới 3 UID THẬT (kernel), IPC thật. Chạy bằng root để tạo tài khoản và hạ UID; root chỉ là người dựng (admin):
//   controller = odctl (C), effect broker = odbroker (B, không root), agent = odagent (A).
// Broker chạy mode "production" với kiểm khởi động đầy đủ. Không gọi dịch vụ thật: đích là repo cục bộ thuộc B.
// CI đặt OD_REQUIRE_MULTIUID=1: thiếu root là FAIL, không skip.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFileSync } = require('child_process');

const ROOT_OK = typeof process.getuid === 'function' && process.getuid() === 0;
const REQUIRE = process.env.OD_REQUIRE_MULTIUID === '1';
const APP = path.join(__dirname, '..');
const SERVICE = path.join(APP, 'broker', 'service.js');
const SETPRIV = '/usr/bin/setpriv';
const sh = (cmd, args, opt = {}) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opt }).trim();
function user(name) {
  if (spawnSync('id', ['-u', name]).status !== 0) sh('useradd', ['-M', '-U', '-s', '/usr/sbin/nologin', name]);
  return { uid: Number(sh('id', ['-u', name])), gid: Number(sh('id', ['-g', name])) };
}
// Chạy một đoạn JS bằng UID/GID chỉ định (không nhóm phụ, không thêm đặc quyền).
function as(u, js, env = {}) {
  const r = spawnSync(SETPRIV, ['--reuid', String(u.uid), '--regid', String(u.gid), '--clear-groups', '--no-new-privs', process.execPath, '-e', js], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent', ...env }, timeout: 120000, cwd: '/' });
  return { status: r.status, out: String(r.stdout || ''), err: String(r.stderr || '') };
}
const wait = async (p, ms = 15000) => { const t0 = Date.now(); while (!fs.existsSync(p) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 50)); return fs.existsSync(p); };

test('v5.5 3 UID thật: broker (odbroker) tách khỏi controller (odctl) và agent (odagent); agent không đọc khoá/sổ, không kết nối socket, không ghi đích; controller dùng permit một lần qua IPC; broker từ chối khởi động sai ranh giới', { skip: !ROOT_OK && !REQUIRE && 'cần root để tạo 3 UID' }, async () => {
  assert.ok(ROOT_OK, 'OD_REQUIRE_MULTIUID=1 nhưng không chạy bằng root: không được skip');
  const C = user('odctl'); const B = user('odbroker'); const A = user('odagent');
  assert.ok(new Set([C.uid, B.uid, A.uid, 0]).size === 4, 'bốn UID khác nhau');
  fs.mkdirSync('/srv', { recursive: true, mode: 0o755 });
  const base = fs.mkdtempSync('/srv/od55-'); fs.chmodSync(base, 0o755);
  const d = (n) => path.join(base, n);
  let broker = null;
  try {
    for (const n of ['etc', 'target']) fs.mkdirSync(d(n), { mode: 0o755 });
    for (const n of ['state', 'home']) { fs.mkdirSync(d(n), { mode: 0o700 }); fs.chownSync(d(n), B.uid, B.gid); }
    fs.mkdirSync(d('run'), { mode: 0o750 }); fs.chownSync(d('run'), B.uid, C.gid); fs.chmodSync(d('run'), 0o2750); // setgid: socket thuộc nhóm controller
    fs.writeFileSync(d('etc/permit.key'), crypto.randomBytes(32), { mode: 0o640 }); fs.chownSync(d('etc/permit.key'), B.uid, C.gid);
    // Đích merge: repo của broker (B), người khác chỉ đọc được.
    const T = d('target/repo');
    fs.mkdirSync(T, { mode: 0o755 });
    sh('git', ['-c', 'init.defaultBranch=main', 'init', '-q', T]);
    fs.writeFileSync(path.join(T, 'a.txt'), 'a\n');
    sh('git', ['-C', T, 'add', '-A']); sh('git', ['-C', T, '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit', '-qm', 'init']);
    sh('chown', ['-R', `${B.uid}:${B.gid}`, T]); sh('chmod', ['-R', 'go-w,a+rX', T]);
    const cfg = { mode: 'production', controllerUid: C.uid, agentUids: [A.uid], stateDir: d('state'), home: d('home'), socketPath: d('run/broker.sock'), keyFile: d('etc/permit.key'), bin: { git: '/usr/bin/git', setpriv: SETPRIV }, targets: [{ kind: 'local', path: T }] };
    fs.writeFileSync(d('etc/config.json'), JSON.stringify(cfg), { mode: 0o644 });
    const startAs = (u, cfgFile = d('etc/config.json')) => spawnSync(SETPRIV, ['--reuid', String(u.uid), '--regid', String(u.gid), '--clear-groups', '--no-new-privs', process.execPath, SERVICE, '--config', cfgFile], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', HOME: d('home') } });

    // 1) Kiểm khởi động: root bị từ chối; chạy bằng UID controller bị từ chối; git trong thư mục nhóm ghi được bị từ chối.
    const asRoot = spawnSync(process.execPath, [SERVICE, '--config', d('etc/config.json')], { encoding: 'utf8', timeout: 20000 });
    assert.equal(asRoot.status, 2); assert.match(asRoot.stderr, /không được chạy bằng root/);
    const asCtl = startAs(C);
    assert.equal(asCtl.status, 2, asCtl.stderr); assert.match(asCtl.stderr, /cùng uid với controller|thuộc uid/);
    fs.mkdirSync(d('badbin'), { mode: 0o775 }); fs.chownSync(d('badbin'), 0, C.gid); fs.chmodSync(d('badbin'), 0o775); fs.copyFileSync('/usr/bin/git', d('badbin/git')); fs.chmodSync(d('badbin/git'), 0o755);
    fs.writeFileSync(d('etc/bad.json'), JSON.stringify({ ...cfg, bin: { ...cfg.bin, git: d('badbin/git') } }), { mode: 0o644 });
    const badBin = startAs(B, d('etc/bad.json'));
    assert.equal(badBin.status, 2, badBin.stderr); assert.match(badBin.stderr, /git chỉ định không tin cậy/);

    // 2) Broker thật bằng odbroker.
    broker = spawn(SETPRIV, ['--reuid', String(B.uid), '--regid', String(B.gid), '--clear-groups', '--no-new-privs', process.execPath, SERVICE, '--config', d('etc/config.json')], { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', HOME: d('home') } });
    let blog = ''; broker.stdout.on('data', (x) => { blog += x; }); broker.stderr.on('data', (x) => { blog += x; });
    assert.ok(await wait(cfg.socketPath), `broker không khởi động: ${blog}`);
    const sst = fs.statSync(cfg.socketPath);
    assert.equal(sst.uid, B.uid); assert.equal(sst.gid, C.gid); assert.equal(sst.mode & 0o777, 0o660);
    // A second real process with the same broker UID/config cannot open the
    // same ledger or unlink the live socket. Later controller IPC still works.
    const contender = startAs(B);
    assert.equal(contender.status, 2, contender.stderr);
    assert.match(contender.stderr, /không khoá được sổ hiệu ứng/);
    assert.equal(fs.statSync(cfg.socketPath).ino, sst.ino);


    // 3) Agent (odagent): không đọc khoá / sổ / home broker, không kết nối socket, không ghi đích.
    const atk = as(A, `
      const fs=require('fs'),net=require('net');const r={};
      const t=(k,f)=>{try{f();r[k]='OK'}catch(e){r[k]=e.code||e.message}};
      t('readKey',()=>fs.readFileSync(${JSON.stringify(cfg.keyFile)}));
      t('readLedger',()=>fs.readFileSync(${JSON.stringify(path.join(cfg.stateDir, 'ledger.json'))}));
      t('listState',()=>fs.readdirSync(${JSON.stringify(cfg.stateDir)}));
      t('writeHome',()=>fs.writeFileSync(${JSON.stringify(path.join(cfg.home, '.gitconfig'))},'[x]'));
      t('writeTargetRef',()=>fs.writeFileSync(${JSON.stringify(path.join(T, '.git', 'refs', 'heads', 'evil'))},'x'));
      t('writeTargetFile',()=>fs.writeFileSync(${JSON.stringify(path.join(T, 'evil.txt'))},'x'));
      t('writeConfig',()=>fs.writeFileSync(${JSON.stringify(d('etc/config.json'))},'{}'));
      const s=net.createConnection(${JSON.stringify(cfg.socketPath)});
      s.on('connect',()=>{r.connect='OK';console.log(JSON.stringify(r));process.exit(0)});
      s.on('error',(e)=>{r.connect=e.code;console.log(JSON.stringify(r));process.exit(0)});`);
    assert.equal(atk.status, 0, atk.err);
    const ar = JSON.parse(atk.out.trim().split('\n').pop());
    for (const [k, v] of Object.entries(ar)) assert.notEqual(v, 'OK', `agent làm được: ${k} (${JSON.stringify(ar)})`);
    assert.equal(ar.connect, 'EACCES');

    // 4) Controller (odctl): workspace riêng (clone đích, chỉ đọc đích), commit, pack như dữ liệu, permit qua IPC.
    fs.mkdirSync(d('ws'), { mode: 0o700 });
    fs.writeFileSync(d('etc/admin.gitconfig'), '[safe]\n\tdirectory = *\n');
    sh('git', ['clone', '-q', T, d('ws/repo')], { env: { PATH: '/usr/bin:/bin', HOME: '/root', GIT_CONFIG_GLOBAL: d('etc/admin.gitconfig') } }); // admin dựng bản clone làm việc (như deploy/clone-approved-repo.sh)
    sh('chown', ['-R', `${C.uid}:${C.gid}`, d('ws')]);
    const ctl = as(C, `
      const { execFileSync } = require('child_process'); const fs=require('fs'); const crypto=require('crypto');
      const BC=require(${JSON.stringify(path.join(APP, 'core', 'broker-client.js'))}); const P=require(${JSON.stringify(path.join(APP, 'broker', 'permit.js'))});
      const g=(...a)=>execFileSync('/usr/bin/git',a,{encoding:'utf8',env:{PATH:'/usr/bin:/bin',HOME:${JSON.stringify(d('ws'))},GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'safe.directory',GIT_CONFIG_VALUE_0:'*'}}).trim();
      const W=${JSON.stringify(d('ws/repo'))};
      g('-C',W,'checkout','-qb','od/run_x'); fs.writeFileSync(W+'/work.js','module.exports=55;\\n'); g('-C',W,'add','-A'); g('-C',W,'-c','user.name=c','-c','user.email=c@c','commit','-qm','work');
      const head=g('-C',W,'rev-parse','HEAD'), tree=g('-C',W,'rev-parse','HEAD^{tree}'), baseSha=g('-C',W,'rev-parse','origin/main');
      const pack=execFileSync('/usr/bin/git',['-C',W,'pack-objects','--revs','--stdout','-q'],{input:head+'\\n',maxBuffer:1<<28});
      const c=new BC.BrokerClient({socketPath:${JSON.stringify(cfg.socketPath)},key:fs.readFileSync(${JSON.stringify(cfg.keyFile)})}); c.keyFile=${JSON.stringify(cfg.keyFile)};
      process.env.OPENDUET_PERMIT_TTL_MS='60000';
      (async()=>{
        const out={};
        out.probe=await c.probe({agentUid:${A.uid}});
        const p=c.permit({effectId:'eff_'+crypto.randomBytes(6).toString('hex'),action:'merge',target:{kind:'local',path:${JSON.stringify(T)}},baseBranch:'main',baseSha,head,tree,message:'merge 3uid'});
        const r1=await c.execute(p,async function*(){yield pack;}); out.first=r1.entry&&r1.entry.state; out.commit=r1.entry&&r1.entry.result&&r1.entry.result.commit;
        const r2=await c.execute(p,async function*(){yield pack;}); out.replay=r2.code;
        const bad=new BC.BrokerClient({socketPath:${JSON.stringify(cfg.socketPath)},key:crypto.randomBytes(32)});
        out.forged=await bad.hello().then((h)=>h.code||'OK',(e)=>e.code);
        out.head=head; out.baseSha=baseSha;
        console.log(JSON.stringify(out));
      })().catch((e)=>{console.log(JSON.stringify({error:e.message}));process.exit(1)});`);
    assert.equal(ctl.status, 0, `${ctl.err}${ctl.out}`);
    const cr = JSON.parse(ctl.out.trim().split('\n').pop());
    assert.equal(cr.probe.ok, true, JSON.stringify(cr.probe)); assert.equal(cr.probe.boundary, 'separated'); assert.equal(cr.probe.brokerUid, B.uid);
    assert.equal(cr.first, 'CONFIRMED', JSON.stringify(cr));
    assert.equal(cr.replay, 'permit_replay');
    assert.equal(cr.forged, 'unauthenticated');
    const tgit = (...a) => sh('git', ['-c', 'safe.directory=*', '-C', T, ...a]);
    assert.equal(tgit('rev-parse', 'main'), cr.commit, 'đích ở commit merge');
    assert.equal(tgit('rev-parse', `${cr.commit}^1`), cr.baseSha); assert.equal(tgit('rev-parse', `${cr.commit}^2`), cr.head);
    assert.ok(tgit('log', '-g', '--format=%H', 'refs/heads/main').split('\n').includes(cr.commit), 'reflog của đích (thuộc broker) ghi cập nhật');
    const lst = fs.statSync(path.join(cfg.stateDir, 'ledger.json'));
    assert.equal(lst.uid, B.uid); assert.equal(lst.mode & 0o077, 0, 'sổ chỉ broker đọc được');
    // Một broker duy nhất trên một sổ: phiên bản thứ hai từ chối.
    const ledgerBefore = fs.readFileSync(path.join(cfg.stateDir, 'ledger.json'));
    const socketBefore = fs.statSync(cfg.socketPath);
    const second = startAs(B);
    assert.equal(second.status, 2, second.stderr);
    assert.match(second.stderr, /không khoá được sổ hiệu ứng/);
    assert.equal(fs.statSync(cfg.socketPath).ino, socketBefore.ino, 'contender cannot replace the IPC socket');
    assert.deepEqual(fs.readFileSync(path.join(cfg.stateDir, 'ledger.json')), ledgerBefore, 'contender cannot overwrite the durable ledger');
    assert.equal(tgit('rev-parse', 'main'), cr.commit, 'contender cannot change the confirmed target');
  } finally {
    if (broker) { try { broker.kill('SIGKILL'); } catch { /* */ } }
    fs.rmSync(base, { recursive: true, force: true });
  }
});
