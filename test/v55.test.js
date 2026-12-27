'use strict';
// v5.5: effect broker là tiến trình riêng. Test ở đây chạy bằng user thường với broker dev (CÙNG UID, chỉ khi bật tường minh) và
// với các broker riêng dựng cho từng ca (cấu hình riêng). Ranh giới 3 UID thật: test/v55-multiuid.test.js (root).
// Không gọi dịch vụ thật: remote là bare repo cục bộ (file://, chỉ cho phép ở mode test), gh là gh giả.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const T = require('../core/tasks');
const E = require('../orchestrator');
const BC = require('../core/broker-client');
const P = require('../broker/permit');
const { tmp, makeRepo, git } = require('../testlib/e2e');
const GF = require('../testlib/ghfake');

const SERVICE = path.join(__dirname, '..', 'broker', 'service.js');
const bc = BC.client();
const dev = bc.dev;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Một nhánh đã review trên repo thật: commit + cây + commit gốc.
function fixture() {
  const repo = makeRepo();
  const run = { id: T.newId('run'), repoCwd: repo, steps: [], notes: [] };
  Object.assign(run, E.createWorktree(repo, run.id));
  fs.writeFileSync(path.join(run.worktreePath, 'work.js'), 'module.exports = 55;\n');
  E.pinReviewed(run);
  return { repo, run, sha: run.reviewedCommit, tree: run.reviewedTree, base: run.baseSha };
}
function packOf(repo, sha) {
  const r = spawnSync('git', ['-C', repo, 'pack-objects', '--revs', '--stdout', '-q'], { input: `${sha}\n`, maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, String(r.stderr));
  return async function* gen() { yield r.stdout; };
}
const eid = () => `eff_${crypto.randomBytes(6).toString('hex')}`;
function mergePermit(f, extra = {}) {
  return bc.permit({ effectId: eid(), action: 'merge', target: { kind: 'local', path: fs.realpathSync(f.repo) }, baseBranch: 'main', baseSha: f.base, head: f.sha, tree: f.tree, ...extra });
}
const mainOf = (repo) => git(repo, 'rev-parse', 'main');
// Gửi một dòng thô (không qua client) để thử chữ ký.
function raw(line) {
  return new Promise((resolve) => {
    const s = net.createConnection(bc.socketPath); let buf = '';
    s.on('connect', () => s.write(`${line}\n`));
    s.on('data', (d) => { buf += d; });
    s.on('close', () => resolve(buf)); s.on('error', (e) => resolve(`ERR ${e.message}`));
  });
}

test('v5.5 IPC: yêu cầu không ký / ký sai khoá -> unauthenticated, đóng kết nối; ký đúng -> hello trả uid và mode', async () => {
  assert.match(await raw(JSON.stringify({ op: 'hello', body: {}, ts: Date.now() })), /unauthenticated/);
  const ts = Date.now();
  assert.match(await raw(JSON.stringify({ op: 'hello', body: {}, ts, mac: P.mac(crypto.randomBytes(32), { op: 'hello', body: {}, ts }) })), /unauthenticated/);
  const h = await bc.hello();
  assert.equal(h.ok, true); assert.equal(h.uid, process.getuid()); assert.equal(h.mode, 'test'); assert.equal(h.insecure, true);
});

test('v5.5 permit: dùng một lần (permit và effectId), hết hạn, sai schema (trường lạ, action/đích sai) -> từ chối, repo không đổi', async () => {
  const f = fixture(); const before = mainOf(f.repo);
  const p1 = mergePermit(f);
  const r1 = await bc.execute(p1, packOf(f.repo, f.sha));
  assert.equal(r1.entry.state, 'CONFIRMED', JSON.stringify(r1));
  const after = mainOf(f.repo); assert.notEqual(after, before);
  const r2 = await bc.execute(p1, packOf(f.repo, f.sha));
  assert.equal(r2.ok, false); assert.equal(r2.code, 'permit_replay');
  const r3 = await bc.execute({ ...mergePermit(f), effectId: p1.effectId }, packOf(f.repo, f.sha));
  assert.equal(r3.code, 'permit_replay', 'effectId đã có trong sổ');
  const r4 = await bc.execute({ ...mergePermit(f), exp: Date.now() - 1 }, packOf(f.repo, f.sha));
  assert.equal(r4.code, 'permit_expired');
  for (const bad of [{ argv: ['push', '--mirror'] }, { action: 'shell' }, { target: { kind: 'ssh', url: 'ssh://git@github.com/a/b.git' } }, { target: { kind: 'local', path: f.repo, url: 'x' } }, { baseSha: 'main' }]) {
    const r = await bc.execute({ ...mergePermit(f), ...bad }, packOf(f.repo, f.sha));
    assert.equal(r.code, 'permit_invalid', JSON.stringify(bad));
  }
  assert.equal(mainOf(f.repo), after, 'không có tác động thêm');
});

test('v5.5 đích: chỉ đích được cấp (danh tính đầy đủ, không so hậu tố); ngoài danh sách -> target_denied; https không trong targets -> từ chối', async () => {
  const f = fixture();
  const r1 = await bc.execute(mergePermit(f, { target: { kind: 'local', path: '/usr' } }), packOf(f.repo, f.sha));
  assert.equal(r1.code, 'target_denied');
  const pushP = (target, repo = 'acme/x') => bc.permit({ effectId: eid(), action: 'push_pr', target, repo, baseBranch: 'main', baseSha: f.base, branch: f.run.branchName, head: f.sha, tree: f.tree });
  assert.equal((await bc.execute(pushP({ kind: 'file', url: 'file:///etc/passwd' }), packOf(f.repo, f.sha))).code, 'target_denied');
  assert.equal((await bc.execute(pushP({ kind: 'https', url: 'https://github.com/evil/x.git' }), packOf(f.repo, f.sha))).code, 'target_denied');
});

test('v5.5 pack giả: pack không chứa commit đã duyệt / cây khác cây đã duyệt -> NOT_APPLIED (pack_mismatch), đích không đổi', async () => {
  const f = fixture(); const before = mainOf(f.repo);
  const r1 = await bc.execute(mergePermit(f), packOf(f.repo, f.base)); // pack chỉ tới commit gốc
  assert.equal(r1.entry.state, 'NOT_APPLIED'); assert.equal(r1.entry.code, 'pack_mismatch');
  const r2 = await bc.execute(mergePermit(f, { tree: f.base.replace(/./g, 'a') }), packOf(f.repo, f.sha));
  assert.equal(r2.entry.state, 'NOT_APPLIED'); assert.equal(r2.entry.code, 'pack_mismatch');
  const junk = async function* g() { yield Buffer.from('PACK not really'); };
  const r3 = await bc.execute(mergePermit(f), junk);
  assert.equal(r3.entry.state, 'NOT_APPLIED');
  assert.equal(mainOf(f.repo), before);
});

test('v5.5 PARTIAL: tiếp tục PR chỉ dựa receipt trong sổ broker; đích/nhánh/commit khác receipt -> partial_receipt_mismatch, không push', async () => {
  const gh = GF.fakeGh('od55-gh-'); gh.mode('fail');
  const f = fixture();
  const A = GF.ghBare(f.repo, git, { owner: 'acme' });
  const B = path.join(tmp('od55-other-'), 'acme', path.basename(GF.pathOf(A))); fs.mkdirSync(path.dirname(B), { recursive: true }); spawnSync('git', ['clone', '-q', '--bare', GF.pathOf(A), B]);
  const base = { action: 'push_pr', repo: GF.slugOf(A), baseBranch: 'main', baseSha: f.base, branch: f.run.branchName, head: f.sha, tree: f.tree };
  const p1 = bc.permit({ effectId: eid(), target: { kind: 'file', url: A }, ...base });
  const r1 = await bc.execute(p1, packOf(f.repo, f.sha));
  assert.equal(r1.entry.state, 'UNKNOWN', JSON.stringify(r1.entry)); assert.equal(r1.entry.receipts.push.sha, f.sha);
  gh.mode('ok');
  // Cùng 2 đoạn cuối đường dẫn nhưng repo khác: receipt không khớp danh tính đầy đủ.
  const p2 = bc.permit({ effectId: eid(), target: { kind: 'file', url: `file://${B}` }, ...base, action: 'pr_only', carriedFrom: p1.effectId });
  const r2 = await bc.execute(p2, null);
  assert.equal(r2.entry ? r2.entry.code : r2.code, 'partial_receipt_mismatch');
  assert.equal(spawnSync('git', ['-C', B, 'rev-parse', '-q', '--verify', `refs/heads/${f.run.branchName}`]).status !== 0, true, 'B không nhận nhánh');
  assert.equal(gh.creates().length, 1, 'chỉ lần tạo PR lỗi ban đầu');
});

test('v5.5 broker chết khi gh đang chạy: tiến trình con bị giết theo broker (pdeathsig), khởi động lại -> UNKNOWN (không chạy lại); đối soát -> vẫn UNKNOWN (gh pr create đã gọi)', async () => {
  const gh = GF.fakeGh('od55-gh-'); gh.mode('wait');
  const f = fixture(); const A = GF.ghBare(f.repo, git, { owner: 'acme' });
  const p = bc.permit({ effectId: eid(), action: 'push_pr', target: { kind: 'file', url: A }, repo: GF.slugOf(A), baseBranch: 'main', baseSha: f.base, branch: f.run.branchName, head: f.sha, tree: f.tree });
  const pending = bc.execute(p, packOf(f.repo, f.sha)).catch((e) => ({ err: e }));
  const t0 = Date.now(); while (!gh.waiting() && Date.now() - t0 < 20000) await sleep(30);
  assert.ok(gh.waiting());
  const st = await bc.status(p.effectId);
  assert.equal(st.entry.state, 'DISPATCHED'); assert.equal(st.live, true);
  const led = JSON.parse(fs.readFileSync(path.join(dev.cfg.stateDir, 'ledger.json'), 'utf8')).effects[p.effectId];
  assert.ok(led.child && led.child.pid, 'pid tiến trình con đã ghi vào sổ trước khi chờ');
  dev.restart();
  const res = await pending;
  assert.ok(res.err || res.entry, 'controller nhận mất kết nối');
  const alive = () => { try { const s = fs.readFileSync(`/proc/${led.child.pid}/stat`, 'utf8'); return !/^\S+ \(.*\) [ZX] /.test(s); } catch { return false; } };
  const t1 = Date.now(); while (alive() && Date.now() - t1 < 5000) await sleep(30);
  assert.equal(alive(), false, 'gh của lần chạy trước đã chết/bị cách ly');
  const st2 = await bc.status(p.effectId);
  assert.equal(st2.entry.state, 'UNKNOWN'); assert.equal(st2.entry.code, 'broker_restarted');
  gh.mode('ok'); gh.go();
  const creates0 = gh.creates().length; // lần gọi "pr create" của gh đã bị giết vẫn được gh giả ghi lại
  const rec = await bc.reconcile(p.effectId);
  assert.equal(rec.entry.state, 'UNKNOWN', JSON.stringify(rec.entry)); // v5.5.1: danh sách PR rỗng không phải bằng chứng
  assert.equal(rec.entry.receipts.push.sha, f.sha);
  assert.equal(gh.creates().length, creates0, 'đối soát không tạo PR');
  assert.equal(gh.prs().length, 0, 'không có PR nào được tạo');
});

test('v5.5 permit đã huỷ (controller chết trước khi gửi) không dùng được nữa: cancel -> execute = permit_replay, đích không đổi', async () => {
  const f = fixture(); const before = mainOf(f.repo);
  const p = mergePermit(f);
  const c = await bc.cancel(p.effectId, p.id);
  assert.equal(c.ok, true); assert.equal(c.cancelled, true, JSON.stringify(c));
  const r = await bc.execute(p, packOf(f.repo, f.sha));
  assert.equal(r.code, 'permit_replay', JSON.stringify(r));
  assert.equal(mainOf(f.repo), before);
});

test('v5.5 pack giả: commit đã duyệt (đúng cây) nhưng commit gốc không là tổ tiên -> pack_mismatch, đích không đổi', async () => {
  const f = fixture(); const before = mainOf(f.repo);
  const orphan = git(f.repo, '-c', 'user.name=o', '-c', 'user.email=o@o', 'commit-tree', f.tree, '-m', 'orphan');
  const r0 = spawnSync('git', ['-C', f.repo, 'pack-objects', '--revs', '--stdout', '-q'], { input: `${orphan}\n${f.base}\n`, maxBuffer: 1 << 28 });
  assert.equal(r0.status, 0);
  const r = await bc.execute(mergePermit(f, { head: orphan }), async function* g() { yield r0.stdout; });
  assert.equal(r.entry.state, 'NOT_APPLIED'); assert.equal(r.entry.code, 'pack_mismatch', JSON.stringify(r.entry));
  assert.equal(mainOf(f.repo), before);
});

test('v5.5 UNKNOWN khoá đích: không mở tác động mới khi việc cũ có thể còn chạy; PARTIAL mà ref trên remote đã đổi -> pr_only không push lại, không tạo PR', async () => {
  const gh = GF.fakeGh('od55-gh-'); gh.mode('ok');
  const f = fixture(); const A = GF.ghBare(f.repo, git, { owner: 'acme' });
  const base = { repo: GF.slugOf(A), baseBranch: 'main', baseSha: f.base, branch: f.run.branchName, head: f.sha, tree: f.tree };
  const p1 = bc.permit({ effectId: eid(), action: 'push_pr', target: { kind: 'file', url: A }, ...base });
  dev.setFault({ crashAt: 'after_push_receipt' }); // v5.5.1: chết TRƯỚC khi gọi gh -> đối soát ra được PARTIAL
  await bc.execute(p1, packOf(f.repo, f.sha)).catch(() => {});
  dev.setFault({}); dev.restart();
  assert.equal((await bc.status(p1.effectId)).entry.state, 'UNKNOWN');
  const again = await bc.execute(bc.permit({ effectId: eid(), action: 'push_pr', target: { kind: 'file', url: A }, ...base }), packOf(f.repo, f.sha));
  assert.equal(again.code, 'effect_in_flight', JSON.stringify(again));
  gh.mode('ok');
  const rec = await bc.reconcile(p1.effectId);
  assert.equal(rec.entry.state, 'PARTIAL', JSON.stringify(rec.entry));
  const bare = GF.pathOf(A);
  spawnSync('git', ['-C', bare, 'update-ref', `refs/heads/${f.run.branchName}`, f.base]); // ai đó đổi nhánh trên remote
  const creates0 = gh.creates().length;
  const r2 = await bc.execute(bc.permit({ effectId: eid(), action: 'pr_only', target: { kind: 'file', url: A }, ...base, carriedFrom: p1.effectId }), null);
  assert.equal(r2.entry ? r2.entry.code : r2.code, 'partial_ref_changed', JSON.stringify(r2));
  assert.equal(spawnSync('git', ['-C', bare, 'rev-parse', `refs/heads/${f.run.branchName}`], { encoding: 'utf8' }).stdout.trim(), f.base, 'không push lại');
  assert.equal(gh.creates().length, creates0, 'không tạo PR');
});

test('v5.5 broker chết khi gh đang chạy và gh có tiến trình cháu: khởi động lại diệt cả nhóm tiến trình (cách ly), không chỉ tiến trình chính', async () => {
  const gh = GF.fakeGh('od55-gh-'); gh.mode('waitfork');
  const f = fixture(); const A = GF.ghBare(f.repo, git, { owner: 'acme' });
  const p = bc.permit({ effectId: eid(), action: 'push_pr', target: { kind: 'file', url: A }, repo: GF.slugOf(A), baseBranch: 'main', baseSha: f.base, branch: f.run.branchName, head: f.sha, tree: f.tree });
  const pending = bc.execute(p, packOf(f.repo, f.sha)).catch((e) => ({ err: e }));
  const t0 = Date.now(); while (!(gh.waiting() && gh.grandchild()) && Date.now() - t0 < 20000) await sleep(30);
  const gc = gh.grandchild(); assert.ok(gc > 0, 'gh giả đã tạo tiến trình cháu');
  const alive = (pid) => { try { return !/^\S+ \(.*\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
  assert.equal(alive(gc), true);
  dev.restart(); await pending;
  const t1 = Date.now(); while (alive(gc) && Date.now() - t1 < 5000) await sleep(30);
  try { assert.equal(alive(gc), false, 'tiến trình cháu của gh phải bị diệt khi broker khởi động lại'); } finally { try { process.kill(gc, 'SIGKILL'); } catch { /* */ } }
  const st = await bc.status(p.effectId);
  assert.equal(st.entry.state, 'UNKNOWN'); assert.equal(st.entry.code, 'broker_restarted');
  gh.go();
});

test('v5.5 brokerReady: broker báo "separated" nhưng agent đọc được khoá trong sandbox -> mergeRun BLOCKED, không gửi gì tới broker', async () => {
  const f = fixture(); const before = mainOf(f.repo);
  const d = tmp('od55-rdy-'); const k = path.join(d, 'k'); fs.writeFileSync(k, 'x', { mode: 0o640 });
  let executed = 0;
  const fake = { probe: async () => ({ ok: true, boundary: 'separated', paths: { key: k, socket: path.join(d, 'nosock'), state: path.join(d, 'nostate') } }), permit: () => { executed++; return {}; }, execute: async () => { executed++; return { ok: false }; } };
  const orig = BC.client; BC.client = () => fake;
  try {
    await assert.rejects(E.mergeRun(f.run), (err) => err.code === 'broker_blocked' && /agent truy cập được: key/.test(err.message));
  } finally { BC.client = orig; }
  assert.equal(executed, 0); assert.equal(mainOf(f.repo), before);
});

// Crash broker trước / sau MỖI lần ghi bền và tiêm ENOSPC vào từng lần ghi; khẳng định tác động <= 1, không bao giờ NOT_APPLIED khi
// tác động đã có, khởi động lại không chạy lại, đối soát khớp ref thật và ổn định.
const MERGE_POINTS = ['after_consume', 'before_merge_dispatch', 'after_merge_dispatch', 'after_update_ref'];
const PR_POINTS = ['after_consume', 'before_push_dispatch', 'after_push_dispatch', 'after_push', 'after_push_receipt', 'after_pr_create'];
async function runOnce(kind, fault) {
  const gh = GF.fakeGh('od55-gh-'); gh.mode('ok');
  const f = fixture(); const before = mainOf(f.repo);
  let p; let A = null;
  if (kind === 'merge') p = mergePermit(f);
  else { A = GF.ghBare(f.repo, git, { owner: 'acme' }); p = bc.permit({ effectId: eid(), action: 'push_pr', target: { kind: 'file', url: A }, repo: GF.slugOf(A), baseBranch: 'main', baseSha: f.base, branch: f.run.branchName, head: f.sha, tree: f.tree }); }
  try { fs.rmSync(`${dev.cfg.faultFile}.fired`, { force: true }); } catch { /* */ }
  dev.setFault(fault);
  let res;
  try { res = await bc.execute(p, packOf(f.repo, f.sha)).catch((e) => ({ err: e })); } finally { dev.setFault({}); }
  if (fault.crashAt) dev.restart();
  const landed = kind === 'merge' ? mainOf(f.repo) !== before : spawnSync('git', ['-C', GF.pathOf(A), 'cat-file', '-e', `${f.sha}^{commit}`]).status === 0;
  return { f, p, res, landed, gh, A, before };
}
for (const [kind, points] of [['merge', MERGE_POINTS], ['pr', PR_POINTS]]) {
  test(`v5.5 crash/ENOSPC trong broker (${kind}) tại mọi điểm ghi bền: tác động <= 1; đã có thì không NOT_APPLIED; khởi động lại không chạy lại; đối soát đúng ref thật`, async () => {
    const faults = [...points.map((c) => ({ crashAt: c })), ...[1, 2, 3, 4, 5].flatMap((k) => [{ saveFailAt: k }, { saveFailAt: k, sticky: true }])];
    for (const fault of faults) {
      const tag = `${kind} ${JSON.stringify(fault)}`;
      const { p, res, landed, gh, f, before } = await runOnce(kind, fault);
      if (fault.saveFailAt && fault.saveFailAt <= 4) assert.ok(fs.existsSync(`${dev.cfg.faultFile}.fired`), `${tag}: đã tiêm lỗi ghi`);
      if (kind === 'merge') { const log = git(f.repo, 'log', '--merges', '--format=%H', `${before}..main`).split('\n').filter(Boolean); assert.ok(log.length <= 1, `${tag}: merge <= 1`); }
      assert.ok(gh.creates().length <= 1, `${tag}: tạo PR <= 1`);
      let st = (await bc.status(p.effectId)).entry;
      if (!st) { const c = await bc.cancel(p.effectId, p.id); assert.ok(c.cancelled || c.entry, tag); st = c.entry; if (!st) { assert.equal(landed, false, `${tag}: broker không biết effect thì tác động không được có`); continue; } }
      if (['UNKNOWN', 'DISPATCHED', 'INTENT'].includes(st.state)) {
        assert.notEqual(st.state, 'INTENT', `${tag}: INTENT sau khởi động lại phải được giải quyết`);
        const rec = await bc.reconcile(p.effectId); st = rec.entry;
      }
      if (landed) assert.ok(!['NOT_APPLIED', 'REFUSED'].includes(st.state), `${tag}: tác động đã có nhưng sổ ${st.state}`);
      else if (kind === 'merge') assert.ok(['NOT_APPLIED', 'REFUSED'].includes(st.state) || (fault.saveFailAt && st.state === 'UNKNOWN'), `${tag}: merge chưa có nhưng sổ ${st.state}/${st.code}`);
      // Ổn định: đối soát lại không đổi gì, không có tác động mới.
      const again = (await bc.reconcile(p.effectId)).entry;
      assert.equal(again.state, st.state, `${tag}: đối soát ổn định`);
      assert.ok(gh.creates().length <= 1, `${tag}: không tạo PR khi đối soát`);
      void res;
    }
  });
}

test('v5.5 controller-dev không chạy ở root hay production; broker từ chối khởi động khi cùng UID controller / cấu hình nằm trong thư mục ai cũng ghi được', async () => {
  const d = tmp('od55-cfg-'); fs.chmodSync(d, 0o700);
  for (const sub of ['state', 'home', 'run']) fs.mkdirSync(path.join(d, sub), { mode: 0o700 });
  fs.writeFileSync(path.join(d, 'k'), crypto.randomBytes(32), { mode: 0o600 });
  const cfg = { mode: 'production', controllerUid: process.getuid(), agentUids: [65534], stateDir: path.join(d, 'state'), home: path.join(d, 'home'), socketPath: path.join(d, 'run', 's'), keyFile: path.join(d, 'k'), targets: [] };
  fs.writeFileSync(path.join(d, 'c.json'), JSON.stringify(cfg));
  const r = spawnSync(process.execPath, [SERVICE, '--config', path.join(d, 'c.json')], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 2); assert.match(r.stderr, /cùng uid với controller/); assert.match(r.stderr, /ghi được bởi nhóm\/người khác/, 'thư mục tmp (1777) không tin cậy');
  const cfg2 = { ...cfg, mode: 'test', allowSameUid: false, targets: [{ kind: 'file', url: 'file:///x' }] };
  fs.writeFileSync(path.join(d, 'c2.json'), JSON.stringify(cfg2));
  const r2 = spawnSync(process.execPath, [SERVICE, '--config', path.join(d, 'c2.json')], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r2.status, 2); assert.match(r2.stderr, /cùng uid với controller/, 'mode test không tắt kiểm UID khi allowSameUid != true');
});

test('v5.5 F1/F2: PATH và HOME của tiến trình broker không ảnh hưởng: git giả trên PATH, ~/.ssh/config có ProxyCommand -> không chạy; ssh không là đích hợp lệ', async () => {
  const d = tmp('od55-env-'); fs.chmodSync(d, 0o700);
  for (const sub of ['state', 'home', 'run', 'fakebin', 'fakehome/.ssh']) fs.mkdirSync(path.join(d, sub), { recursive: true, mode: 0o700 });
  const marker = path.join(d, 'ran');
  fs.writeFileSync(path.join(d, 'fakebin', 'git'), `#!/bin/sh\necho git >> ${marker}\nexec /usr/bin/git "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(d, 'fakehome', '.ssh', 'config'), `Host *\n  ProxyCommand /bin/sh -c "echo ssh >> ${marker}; exit 1"\n`);
  const key = crypto.randomBytes(32); fs.writeFileSync(path.join(d, 'k'), key, { mode: 0o600 });
  const cfg = { mode: 'test', allowSameUid: true, stateDir: path.join(d, 'state'), home: path.join(d, 'home'), socketPath: path.join(d, 'run', 's'), keyFile: path.join(d, 'k'), testPrefixes: [fs.realpathSync(require('os').tmpdir())], targets: [], bin: { git: '/usr/bin/git' }, childPath: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(':') };
  fs.writeFileSync(path.join(d, 'c.json'), JSON.stringify(cfg));
  const ch = spawn(process.execPath, [SERVICE, '--config', path.join(d, 'c.json')], { env: { PATH: `${path.join(d, 'fakebin')}:/usr/bin:/bin`, HOME: path.join(d, 'fakehome'), GIT_SSH_COMMAND: `sh -c "echo ssh >> ${marker}"`, GIT_CONFIG_GLOBAL: path.join(d, 'fakehome', 'gc') }, stdio: 'ignore' });
  try {
    const t0 = Date.now(); while (!fs.existsSync(cfg.socketPath) && Date.now() - t0 < 15000) await sleep(30);
    const c = new BC.BrokerClient({ socketPath: cfg.socketPath, key });
    const f = fixture(); const A = GF.ghBare(f.repo, git, { owner: 'acme' });
    const gh = GF.fakeGh('od55-gh-'); gh.mode('ok');
    const p = { ...bc.permit({ effectId: eid(), action: 'push_pr', target: { kind: 'file', url: A }, repo: GF.slugOf(A), baseBranch: 'main', baseSha: f.base, branch: f.run.branchName, head: f.sha, tree: f.tree }) };
    const r = await c.request('execute', { permit: p, devGh: path.join(gh.dir, 'gh') }, { pack: packOf(f.repo, f.sha) });
    assert.equal(r.entry.state, 'CONFIRMED', JSON.stringify(r.entry));
    assert.equal(fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '', '', 'git giả trên PATH / ssh config / GIT_SSH_COMMAND của tiến trình broker không chạy');
    const bad = await c.request('execute', { permit: { ...bc.permit({ effectId: eid(), action: 'push_pr', target: { kind: 'ssh', url: 'ssh://git@github.com/acme/t.git' }, repo: 'acme/t', baseBranch: 'main', baseSha: f.base, branch: 'x', head: f.sha, tree: f.tree }) } });
    assert.equal(bad.code, 'permit_invalid');
  } finally { ch.kill('SIGKILL'); }
});

test('v5.5 gate: symlink dependency trỏ ra ngoài worktree được GHIM nội dung (đổi bytes -> digest khác); symlink hỏng / FIFO -> fail closed', () => {
  const f = fixture();
  const ext = tmp('od55-ext-'); fs.writeFileSync(path.join(ext, 'lib.js'), 'v1');
  fs.appendFileSync(path.join(f.run.worktreePath, '.gitignore'), 'deps\n');
  fs.symlinkSync(ext, path.join(f.run.worktreePath, 'deps'));
  const d1 = E.dependencyDigest(f.run);
  assert.ok(/^[0-9a-f]{64}$/.test(d1), d1);
  fs.writeFileSync(path.join(ext, 'lib.js'), 'v2');
  const d2 = E.dependencyDigest(f.run);
  assert.notEqual(d2, d1, 'đổi bytes của đích symlink -> digest khác -> evidence cũ không dùng được');
  fs.rmSync(ext, { recursive: true, force: true });
  assert.match(E.dependencyDigest(f.run), /^unreadable:/, 'symlink hỏng -> fail closed');
  fs.rmSync(path.join(f.run.worktreePath, 'deps'));
  fs.mkdirSync(path.join(f.run.worktreePath, 'deps')); spawnSync('mkfifo', [path.join(f.run.worktreePath, 'deps', 'p')]);
  assert.match(E.dependencyDigest(f.run), /^unreadable:/, 'FIFO không ghim được -> fail closed');
});

test('v5.5 phép thử ranh giới trong sandbox của agent: hồ sơ engine cùng UID đọc được khoá / ghi được socket -> BLOCKED (không có đường lui cùng UID)', () => {
  const f = fixture();
  const d = tmp('od55-probe-'); const k = path.join(d, 'k'); fs.writeFileSync(k, 'x', { mode: 0o640 });
  const sock = path.join(d, 's'); fs.writeFileSync(sock, '', { mode: 0o660 });
  const why = E.sandboxProbe(f.run.worktreePath, { key: k, socket: sock, state: d });
  assert.match(String(why), /agent truy cập được: key,socket,state/);
});

test('v5.5 epoch: nâng epoch tối thiểu ở broker thu hồi mọi permit cũ (chạy cuối: epoch không hạ được)', async () => {
  const f = fixture();
  const old = mergePermit(f);
  const r = await bc.raiseEpoch(bc.epoch + 3);
  assert.equal(r.ok, true);
  const res = await bc.execute(old, packOf(f.repo, f.sha));
  assert.equal(res.code, 'permit_revoked');
  bc.epoch = r.minEpoch;
  const ok = await bc.execute(mergePermit(f), packOf(f.repo, f.sha));
  assert.equal(ok.entry.state, 'CONFIRMED');
});
