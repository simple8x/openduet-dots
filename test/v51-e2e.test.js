'use strict';
// Test hồi quy v5.1 hộp đen: server thật, agent giả, gh giả, repo git thật. Không gọi LLM thật, không ghi lên GitHub.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { PIN, git, tmp, makeRepo, worktreeOf, until, sleep, boot, OPT, procGone, procsMatching } = require('../testlib/e2e');

const NOKEY = { 'idempotency-key': null };
const snapshot = async (s) => { const st = await s.state(); return JSON.stringify({ t: st.tasks.map((x) => [x.id, x.state]), r: st.repos, m: st.memory, se: st.settings, p: st.paused, c: st.chat.length }); };

test('v5.1 P0 idempotency: mọi lệnh ghi thiếu khoá bị từ chối và không đổi gì; danh mục lệnh ghi được phủ đủ', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  const rp = await s.repo({ cwd: repo });
  const t = await s.wait((await s.say('?x')).json.taskId, ['done']);
  const g = (await s.req('POST', '/api/memory/goals', { text: 'g' })).json;
  const cases = [
    ['POST', '/api/chat', { text: '?y' }, 'POST /api/chat'],
    ...['answer', 'stop', 'resume', 'accept', 'dismiss', 'feedback'].map((op) => ['POST', `/api/tasks/${t.id}/${op}`, { value: 'up' }, 'POST /api/tasks/:id/{answer,stop,resume,accept,dismiss,feedback}']),
    ['POST', '/api/stop_all', {}, 'POST /api/stop_all'], ['POST', '/api/resume_all', {}, 'POST /api/resume_all'],
    ...['start','status','stop'].map(op=>['POST', '/api/aios-control/'+op, {}, 'POST /api/aios-control/{start,status,stop}']),
    ['POST', '/api/checkin', {}, 'POST /api/checkin'], ['POST', '/api/brief', {}, 'POST /api/brief'],
    ['POST', '/api/watch/poll', {}, 'POST /api/watch/poll'], // v5.4
    ['POST', '/api/memory/goals', { text: 'z' }, 'POST /api/memory/{goals,rules,facts}'],
    ['POST', '/api/memory/facts/fact_x/confirm', {}, 'POST /api/memory/facts/:id/confirm'],
    ['DELETE', `/api/memory/goals/${g.id}`, undefined, 'DELETE /api/memory/:kind/:id'],
    ['POST', '/api/repos', { name: 'r9', cwd: repo, trust: 'trusted' }, 'POST /api/repos'],
    ['PUT', `/api/repos/${rp.id}`, { testCmd: 'true' }, 'PUT /api/repos/:id'], ['DELETE', `/api/repos/${rp.id}`, undefined, 'DELETE /api/repos/:id'],
    ['PUT', '/api/settings', { briefAt: '07:00' }, 'PUT /api/settings'],
    ['POST', '/api/connections', { provider: 'openai', name: 'k', key: 'sk-test-1234567890abcdef' }, 'POST /api/connections'],
    ['PATCH', '/api/connections/key_x', { key: 'x' }, 'PATCH /api/connections/:id'], ['DELETE', '/api/connections/key_x', undefined, 'DELETE /api/connections/:id'],
  ];
  const routes = (await s.req('GET', '/api/routes')).json.writes;
  assert.deepEqual([...new Set(cases.map((c) => c[3]))].sort(), [...routes].sort(), 'mỗi lệnh ghi trong danh mục có ít nhất một ca thử');
  const before = await snapshot(s);
  for (const [m, url, body] of cases) {
    const r = await s.req(m, url, body, NOKEY);
    assert.equal(r.json?.code, 'idempotency_required', `${m} ${url}`);
  }
  assert.equal(await snapshot(s), before, 'không lệnh nào thiếu khoá làm đổi trạng thái');
  assert.equal((await s.req('GET', '/api/state', undefined, NOKEY)).status, 200, 'lệnh đọc không cần khoá');
});

test('v5.1 P0 idempotency: đồng thời cùng khoá chạy một lần; khác nội dung xung đột; sau khởi động lại vẫn phát lại', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo });
  const k = { 'idempotency-key': 'dup-key-0001' };
  const [a, b, c] = await Promise.all([s.say('?một', k), s.say('?một', k), s.say('?một', k)]);
  assert.deepEqual([a.json, b.json], [c.json, c.json]);
  assert.equal([a, b, c].filter((r) => r.headers['idempotent-replay'] === 'true').length, 2);
  assert.equal((await s.say('?khác', k)).json.code, 'idempotency_conflict');
  const st = await s.state();
  assert.equal(st.tasks.length, 1);
  assert.equal(st.chat.filter((m) => m.role === 'user').length, 1, 'tin nhắn của bạn ghi đúng một lần');
  await s.wait(a.json.taskId, ['done']);
  await s.kill();
  const s2 = await boot({ dir: s.dir });
  const again = await s2.say('?một', k);
  assert.equal(again.headers['idempotent-replay'], 'true');
  assert.equal(again.json.taskId, a.json.taskId);
  assert.equal((await s2.state()).tasks.length, 1, 'phát lại sau khởi động lại không tạo việc mới');
});

test('v5.1 P0 Dừng tất cả: việc đang chờ merge không merge được khi dừng; giữ qua khởi động lại; Bật lại thì làm tiếp', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo, testCmd: 'test -f new.txt' });
  const t = await s.wait((await s.say('/work Việc X')).json.taskId, ['needs_you']);
  assert.equal((await s.req('POST', '/api/stop_all')).status, 200);
  assert.equal((await s.answer(t, 'merge')).json.code, 'paused');
  await s.kill();
  const s2 = await boot({ dir: s.dir });
  assert.match(s2.log, /Dừng tất cả/);
  assert.equal((await s2.state()).paused, true);
  assert.equal((await s2.say('?x')).json.code, 'paused');
  assert.equal((await s2.req('POST', '/api/checkin')).json.code, 'paused');
  assert.equal((await s2.req('POST', '/api/brief')).json.code, 'paused');
  const t2 = await s2.task(t.id);
  assert.equal((await s2.answer(t2, 'merge')).json.code, 'paused');
  assert.ok(!fs.existsSync(path.join(repo, 'new.txt')), 'không merge khi đang dừng');
  await s2.req('POST', '/api/resume_all');
  // v5.3.1 (quyết định duyệt): Dừng tất cả đổi thế hệ (owner epoch) -> lần duyệt hỏi trước đó bị vô hiệu, hỏi lại.
  const inv = await s2.answer(t2, 'merge');
  assert.equal(inv.json.code, 'approval_invalidated');
  assert.deepEqual(inv.json.changed, ['epoch']);
  assert.equal((await s2.answer({ ...t2, question: inv.json.question }, 'merge')).status, 200);
  assert.ok(fs.existsSync(path.join(repo, 'new.txt')));
});

test('v5.1 P1 mục tiêu thật (v5.3.2: kèm vô hiệu lần duyệt): đổi nhánh, đổi đường dẫn, đổi repo ở cùng đường dẫn -> từ chối; nhánh đích có commit mới -> test lại rồi mới merge', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  const rp = await s.repo({ cwd: repo, testCmd: 'test -f new.txt' });
  let t = await s.wait((await s.say('/work Việc Y')).json.taskId, ['needs_you']);
  // v5.3.2 (B4): mỗi lần đích đổi (nhánh, đường dẫn, danh tính) thì lần duyệt đang chờ bị vô hiệu và hỏi lại; câu hỏi mới
  // trả lời khi đích vẫn lệch thì bị từ chối out_of_scope như trước.
  const reask = async (why) => { const x = await s.answer(t, 'merge'); assert.equal(x.json.code, 'approval_invalidated', why); t = { ...t, question: x.json.question }; return x; };
  git(repo, 'checkout', '-q', '-b', 'dev');
  await reask('đổi nhánh');
  let r = await s.answer(t, 'merge');
  assert.equal(r.json.code, 'out_of_scope', 'repo đang ở nhánh khác nhánh gốc');
  git(repo, 'checkout', '-q', 'main');
  await reask('đổi nhánh lại');

  const other = makeRepo();
  await s.req('PUT', `/api/repos/${rp.id}`, { cwd: other });
  await reask('đổi đường dẫn');
  assert.equal((await s.answer(t, 'merge')).json.code, 'out_of_scope', 'đường dẫn repo đã đổi');
  await s.req('PUT', `/api/repos/${rp.id}`, { cwd: repo });
  await reask('đổi đường dẫn lại');

  fs.writeFileSync(path.join(repo, 'main.txt'), 'm\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'main moved');
  r = await s.answer(t, 'merge');
  // v5.4.2: nhánh đích đi tiếp làm lần duyệt cũ hết hiệu lực (dấu bối cảnh có commit gốc đã test và đầu nhánh đích).
  assert.equal(r.json.code, 'approval_invalidated', 'nhánh đích có commit mới sau review');
  assert.deepEqual(r.json.question.options.map((o) => o.id), ['retry', 'revise', 'discard']);
  assert.ok(!fs.existsSync(path.join(repo, 'new.txt')));
  t = await s.task(t.id);
  assert.equal((await s.answer(t, 'retry')).status, 200);
  t = await until(async () => { const x = await s.task(t.id); return x.state === 'needs_you' && x.question.options.some((o) => o.id === 'merge') ? x : null; }, 'review lại');
  assert.equal((await s.answer(t, 'merge')).status, 200, 'review mới trên nhánh đích hiện tại thì merge được');
  assert.ok(fs.existsSync(path.join(repo, 'new.txt')));

  t = await s.wait((await s.say('/work Việc Z LAN-2')).json.taskId, ['needs_you']);
  const wt = worktreeOf(repo);
  const moved = `${repo}-cu`;
  fs.renameSync(repo, moved);
  fs.mkdirSync(repo); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'impostor');
  r = await s.answer(t, 'merge');
  assert.equal(r.json.code, 'approval_invalidated', 'danh tính repo đổi');
  r = await s.answer({ ...t, question: r.json.question }, 'merge');
  assert.equal(r.json.code, 'out_of_scope', 'repo khác ở cùng đường dẫn');
  assert.ok(!fs.existsSync(path.join(repo, 'new.txt')));
  assert.ok(wt);
});

test('v5.1 P1 gợi ý: siêu dữ liệu còn nguyên sau khởi động lại; đã bỏ thì không gợi lại khi tín hiệu chưa đổi; đổi nội dung thì gợi lại', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'X\n');
  assert.equal((await s.req('POST', '/api/checkin')).json.proposed, 1);
  const p = (await s.state()).tasks[0];
  assert.ok(p.proposalSig && p.proposalKey);
  assert.match(p.updates[0].text, /Gợi ý từ check-in/);
  await s.kill();
  let s2 = await boot({ dir: s.dir });
  const p2 = (await s2.state()).tasks[0];
  assert.deepEqual([p2.proposalSig, p2.proposalKey, p2.updates[0].text], [p.proposalSig, p.proposalKey, p.updates[0].text]);
  assert.equal((await s2.req('POST', `/api/tasks/${p.id}/dismiss`, {})).status, 200);
  await s2.kill();
  s2 = await boot({ dir: s.dir });
  assert.equal((await s2.req('POST', '/api/checkin')).json.proposed, 0, 'đã bỏ, tín hiệu chưa đổi, sau khởi động lại vẫn không gợi lại');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'Y\n');
  assert.equal((await s2.req('POST', '/api/checkin')).json.proposed, 1, 'cùng số file bẩn nhưng nội dung đổi -> gợi lại');
});

let bwrap = false;
try { execFileSync('bwrap', ['--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', 'true'], { stdio: 'ignore' }); bwrap = true; } catch { /* */ }
// v5.3: máy có bubblewrap thì mô phỏng "thiếu sandbox" bằng một `bwrap` hỏng đứng trước trong PATH (trước đây test bị SKIP).
test('v5.1 P1 sandbox: repo phải khai báo tin cậy; repo không tin cậy không chạy khi thiếu sandbox; chế độ bắt buộc thì không khởi động', OPT, async () => {
  let pathPrefix = '';
  if (bwrap) { pathPrefix = tmp('od51-nobwrap-'); fs.writeFileSync(path.join(pathPrefix, 'bwrap'), '#!/bin/sh\necho "bwrap hỏng (mô phỏng)" >&2\nexit 1\n', { mode: 0o755 }); }
  // v5.5 (F2): bwrap không còn tìm theo PATH; mô phỏng "bwrap không dùng được" bằng bwrap chỉ định không tin cậy (không root sở hữu).
  const bwEnv = pathPrefix ? { OPENDUET_BWRAP_BIN: path.join(pathPrefix, 'bwrap') } : {};
  const s = await boot({ pathPrefix, env: bwEnv }); const repo = makeRepo();
  assert.equal((await s.req('POST', '/api/repos', { name: 'r', cwd: repo })).status, 400, 'không có mặc định tin cậy');
  await s.repo({ name: 'u', cwd: repo, trust: 'untrusted', testCmd: 'true' });
  const r = await s.say('@u /fix gì đó');
  assert.match(r.json.reply, /Chưa bắt đầu được/);
  const t = await s.task(r.json.taskId);
  assert.equal(t.blocked.code, 'sandbox_required');
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x');
  assert.equal((await s.req('POST', '/api/checkin')).json.proposed, 0, 'không chạy git trong repo không tin cậy');
  assert.ok(!fs.existsSync(path.join(s.home, 'agent.log')), 'không tiến trình agent nào được chạy (không có gì để nhận biến môi trường)');
  const st = await s.state();
  assert.equal(st.security.sandbox.engineActive, false, 'v5.2: trường đổi tên; thêm verified');
  assert.equal(st.security.sandbox.verified, false);
  assert.ok(st.security.untrustedBlocked.length === 1);
  assert.ok((await s.req('GET', '/api/journal')).json.events.some((e) => e.code === 'sandbox_required'));
  assert.match(s.log, /Repo không tin cậy bị từ chối/);
  const req = await boot({ env: { OPENDUET_SANDBOX: 'required', ...bwEnv }, expectExit: true, pathPrefix });
  assert.equal(req.exitCode, 1);
  assert.match(req.log, /OPENDUET_SANDBOX=required nhưng/);
});

test('v5.1 P1 gh treo: có timeout bạn đặt thì check-in xong, tiến trình bị diệt, repo khác vẫn có gợi ý; không đặt thì Dừng tất cả huỷ được', OPT, async () => {
  const hung = (s) => fs.writeFileSync(path.join(s.dir, 'fakebin', 'gh'), `#!/bin/sh\necho "BIMAT-OUTPUT"\nsleep 987653 &\necho $! >> "$HOME/gh-sleep.pid"\nwait\n`, { mode: 0o755 });
  // v5.3: tìm theo dòng lệnh trên host (pid ghi từ trong bwrap của engine là pid của namespace).
  const alive = () => procsMatching('987653');
  const s = await boot({ env: { OPENDUET_CONNECTOR_TIMEOUT_SEC: '1' } }); const a = makeRepo(); const b = makeRepo();
  hung(s);
  await s.repo({ name: 'a', cwd: a, connectors: ['github'] });
  await s.repo({ name: 'b', cwd: b, connectors: ['git'] });
  fs.writeFileSync(path.join(b, 'dirty.txt'), 'x');
  const r = await s.req('POST', '/api/checkin');
  assert.equal(r.json.proposed, 1);
  await sleep(200);
  assert.deepEqual(alive(), [], 'tiến trình gh treo đã bị diệt');
  const j = (await s.req('GET', '/api/journal')).json.events;
  assert.ok(j.some((e) => e.type === 'connector' && e.code === 'gh_timeout'));
  assert.doesNotMatch(fs.readFileSync(path.join(s.dir, 'data', 'journal.jsonl'), 'utf8'), /BIMAT/);
  assert.ok((await s.state()).tasks.every((t) => t.state === 'proposed'), 'không tự bắt đầu việc nào');
  assert.match(s.log, /Timeout gh {3}: 1 giây/);

  const s2 = await boot(); const c = makeRepo(); const d = makeRepo();
  hung(s2);
  await s2.repo({ name: 'c', cwd: c, connectors: ['github'] });
  await s2.repo({ name: 'd', cwd: d, connectors: ['git'] });
  fs.writeFileSync(path.join(d, 'dirty.txt'), 'x');
  const pending = s2.req('POST', '/api/checkin');
  await until(async () => (await s2.state()).tasks.length === 1, 'repo d có gợi ý dù gh của repo c đang treo');
  await until(() => fs.existsSync(path.join(s2.home, 'gh-sleep.pid')), 'gh đã chạy');
  await s2.req('POST', '/api/stop_all');
  const done = await pending;
  assert.equal(done.json.aborted, true);
  await sleep(200);
  assert.deepEqual(alive(), [], 'Dừng tất cả diệt gh đang treo');
});

test('v5.1 P1 chống dò PIN: tắt thì báo rõ; bật thì khoá cả PIN đúng; giá trị sai không khởi động; không in PIN ra log', OPT, async () => {
  const off = await boot();
  assert.match(off.log, /Chống dò PIN : TẮT/);
  for (let i = 0; i < 4; i++) assert.equal((await off.req('POST', '/api/login', { pin: '000000' }, { cookie: null })).status, 401);
  assert.equal((await off.state()).security.loginLimit.on, false);
  assert.doesNotMatch(off.log, new RegExp(PIN));

  const on = await boot({ env: { OPENDUET_LOGIN_MAX_FAILS: '2', OPENDUET_LOGIN_LOCK_SEC: '60' } });
  assert.match(on.log, /Chống dò PIN : BẬT \(2 lần sai -> khoá 60 giây\)/);
  assert.equal((await on.req('POST', '/api/login', { pin: '000000' }, { cookie: null })).status, 401);
  assert.equal((await on.req('POST', '/api/login', { pin: '000001' }, { cookie: null })).status, 429);
  assert.equal((await on.req('POST', '/api/login', { pin: PIN }, { cookie: null })).status, 429, 'đang khoá: PIN đúng cũng bị từ chối');
  assert.equal((await on.req('GET', '/api/state', undefined, { cookie: null, authorization: `Bearer ${PIN}` })).status, 401, 'Bearer cũng bị khoá');

  for (const env of [{ OPENDUET_LOGIN_MAX_FAILS: 'abc', OPENDUET_LOGIN_LOCK_SEC: '60' }, { OPENDUET_LOGIN_MAX_FAILS: '-1', OPENDUET_LOGIN_LOCK_SEC: '60' }, { OPENDUET_LOGIN_MAX_FAILS: '3' }, { OPENDUET_CONNECTOR_TIMEOUT_SEC: '0' }]) {
    const bad = await boot({ env, expectExit: true });
    assert.equal(bad.exitCode, 1, JSON.stringify(env));
    assert.match(bad.log, /\[LOI\]/);
  }

  const gen = await boot({ env: { OPENDUET_PIN: '' } });
  const cfg = JSON.parse(fs.readFileSync(path.join(gen.dir, 'data', 'config.json'), 'utf8'));
  assert.equal(gen.loginStatus, 401);
  assert.match(gen.log, /PIN {10}: xem trong/);
  assert.doesNotMatch(gen.log, new RegExp(`${cfg.pin}|${cfg.sessionSecret}`), 'PIN tự sinh và session secret không xuất hiện trong log');
});
