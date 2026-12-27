'use strict';
// Test hộp đen v5: server thật, CLI agent giả, gh giả, repo git thật. Không gọi provider LLM thật.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { PIN, git, tmp, makeRepo, worktreeOf, until, boot } = require('../testlib/e2e');
const GF = require('../testlib/ghfake');
const OPT = { timeout: 60000 };

test('v5 e2e: xác thực, chống CSRF, OPENDUET_TRUST_LOCAL không còn tác dụng, body quá lớn bị chặn', OPT, async () => {
  const s = await boot({ env: { OPENDUET_TRUST_LOCAL: '1' } });
  const anon = { ...s, cookie: '' };
  assert.equal((await s.req('GET', '/api/state', undefined, { cookie: '' })).status, 401, 'tiến trình cục bộ (vd agent) không vào được khi thiếu phiên');
  assert.equal((await s.req('POST', '/api/memory/rules', { class: 'shared', mode: 'allow' }, { cookie: '', host: `127.0.0.1:${s.port}` })).status, 401);
  assert.equal((await s.req('POST', '/api/chat', { text: 'x' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await s.req('POST', '/api/chat', { text: 'x' }, { origin: 'http://evil.example' })).status, 403);
  assert.equal((await s.req('POST', '/api/login', { pin: '000000' }, { cookie: '' })).status, 401);
  assert.equal((await s.req('POST', '/api/chat', { text: 'x'.repeat(3 * 1024 * 1024) })).status, 413);
  assert.match(s.log, /TRUST_LOCAL không còn tác dụng/);
  assert.ok(anon);
});

test('v5 e2e: giao việc -> nhánh cô lập tự làm -> một câu hỏi kèm đề xuất -> câu hỏi cũ và nhánh đổi bị từ chối -> sửa tiếp -> merge', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo, testCmd: 'test -f new.txt' });
  const r = await s.say('/work Thêm file new');
  assert.equal(r.status, 200, r.text);
  let t = await s.wait(r.json.taskId, ['needs_you', 'stopped', 'done']);
  assert.equal(t.state, 'needs_you');
  assert.equal(t.question.kind, 'merge', 'việc trong nhánh cô lập không hỏi duyệt kế hoạch');
  assert.equal(t.question.recommend, 'merge');
  assert.match(t.question.why, /Test xanh/);
  assert.equal(t.question.hasTree, true);
  assert.equal(git(repo, 'status', '--porcelain'), '', 'repo gốc không bị đụng');
  const chat = (await s.state()).chat.map((m) => m.text);
  assert.ok(chat.some((x) => /^Mình bắt đầu/.test(x)) && chat.some((x) => /đã xong. Bạn muốn làm gì/.test(x)), 'chat chỉ có dòng xác nhận và dòng báo cáo');
  assert.ok(chat.length <= 4, `chat không rải tiến độ từng bước (${chat.length})`);

  assert.equal((await s.answer(t, 'merge', '', 'q_cu')).json.code, 'stale_question');
  assert.equal((await s.answer(t, 'xoa')).status, 400);
  fs.writeFileSync(path.join(worktreeOf(repo), 'new.txt'), 'SUA-TAY\n');
  const stale = await s.answer(t, 'merge');
  assert.equal(stale.json.code, 'stale_target');
  assert.deepEqual(stale.json.question.options.map((o) => o.id), ['retry', 'revise', 'discard'], 'v5.1: không còn Merge/PR, thêm Test và review lại');
  assert.ok(!fs.existsSync(path.join(repo, 'new.txt')), 'không merge nội dung chưa test/review');
  t = await s.task(t.id);
  assert.equal((await s.answer(t, 'revise', '')).json.code, 'note_required');
  assert.equal((await s.answer(t, 'revise', 'LAN-2')).status, 200);
  t = await until(async () => { const x = await s.task(t.id); return x.state === 'needs_you' && x.question.options.some((o) => o.id === 'merge') ? x : null; }, 'hỏi merge lại');
  assert.equal((await s.answer(t, 'merge')).status, 200);
  t = await s.wait(t.id, ['done']);
  assert.match(fs.readFileSync(path.join(repo, 'new.txt'), 'utf8'), /LAN-2/);
  assert.match(t.result, /Đã merge/);
  const j = (await s.req('GET', '/api/journal')).json.events;
  assert.ok(j.some((e) => e.type === 'effect' && e.action === 'merge' && e.code === 'stale_target'));
  assert.ok(j.some((e) => e.type === 'effect' && e.action === 'merge' && e.decision === 'done' && e.by === 'user'));
  assert.doesNotMatch(fs.readFileSync(path.join(s.dir, 'data', 'journal.jsonl'), 'utf8'), /Thêm file new|LAN-2|SUA-TAY/, 'journal không chứa nội dung');
});

test('v5 e2e: luật shared=allow -> tự merge khi đủ bằng chứng; luật shared=block -> câu hỏi không có Merge; không có test -> không tự merge', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  const rp = await s.repo({ cwd: repo, testCmd: 'test -f new.txt' });
  assert.equal((await s.req('POST', '/api/memory/rules', { class: 'outbound', mode: 'allow' })).status, 400, 'push/PR không bao giờ được cho phép tự làm');
  const allow = (await s.req('POST', '/api/memory/rules', { class: 'shared', mode: 'allow', repoId: rp.id, text: 'tự merge repo này' })).json;
  let t = await s.wait((await s.say('/work Việc A')).json.taskId, ['done', 'needs_you']);
  assert.equal(t.state, 'done', JSON.stringify(t.question));
  assert.ok(fs.existsSync(path.join(repo, 'new.txt')));
  assert.ok(t.updates.some((u) => /tự merge/.test(u.text)));

  await s.req('DELETE', `/api/memory/rules/${allow.id}`);
  await s.req('POST', '/api/memory/rules', { class: 'shared', mode: 'block' });
  fs.rmSync(path.join(repo, 'new.txt')); git(repo, 'commit', '-qam', 'rm');
  t = await s.wait((await s.say('/work Việc B')).json.taskId, ['needs_you']);
  assert.deepEqual(t.question.options.map((o) => o.id).includes('merge'), false);
  const blocked = await s.answer(t, 'merge');
  assert.equal(blocked.status, 409, 'v5.1: lựa chọn bị luật chặn trả đúng lý do thay vì "không có lựa chọn"');
  assert.equal(blocked.json.code, 'rule_block');
  assert.equal((await s.answer(t, 'xoa')).status, 400);

  const repo2 = makeRepo();
  await s.repo({ name: 'r2', cwd: repo2 });
  await s.req('POST', '/api/memory/rules', { class: 'shared', mode: 'allow', text: 'x' });
  t = await s.wait((await s.say('@r2 /work Việc C')).json.taskId, ['needs_you', 'done']);
  assert.equal(t.state, 'needs_you', 'chặn vẫn thắng cho phép');
});

test('v5 e2e: thư mục không phải git -> sửa thẳng thư mục là shared -> hỏi duyệt kế hoạch trước -> bắt đầu -> xong', OPT, async () => {
  const s = await boot(); const dir = tmp('od5-plain-');
  await s.repo({ cwd: dir });
  let t = await s.wait((await s.say('/work Ghi file')).json.taskId, ['needs_you']);
  assert.equal(t.question.kind, 'plan');
  assert.match(t.question.why, /sửa thẳng thư mục/);
  assert.ok(!fs.existsSync(path.join(dir, 'new.txt')), 'chưa sửa gì trước khi bạn đồng ý');
  assert.equal((await s.answer(t, 'approve')).status, 200);
  t = await s.wait(t.id, ['done']);
  assert.ok(fs.existsSync(path.join(dir, 'new.txt')));
});

test('v5 e2e: check-in chỉ đọc -> gợi ý; nhận thì chạy; bỏ thì không gợi lại tới khi tín hiệu đổi', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo, connectors: ['git', 'github'] });
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x');
  const before = git(repo, 'status', '--porcelain');
  assert.equal((await s.req('POST', '/api/checkin')).json.proposed, 2);
  assert.equal(git(repo, 'status', '--porcelain'), before, 'check-in không ghi gì vào repo');
  let st = await s.state();
  const props = st.tasks.filter((t) => t.state === 'proposed');
  assert.deepEqual(props.map((t) => t.origin), ['checkin', 'checkin']);
  assert.ok(props.every((t) => t.kind === 'ask'), 'gợi ý từ check-in là việc chỉ đọc');
  const ci = props.find((t) => /PR #7/.test(t.title));
  const dirty = props.find((t) => /chưa commit/.test(t.title));
  assert.match(ci.title, /1 check lỗi/);
  assert.equal((await s.req('POST', '/api/checkin')).json.proposed, 0, 'không gợi trùng');
  assert.equal((await s.req('POST', `/api/tasks/${ci.id}/accept`, {})).status, 200);
  const done = await s.wait(ci.id, ['done']);
  assert.match(done.answer, /TRA-LOI PR7/);
  assert.equal(done.origin, 'user', 'bạn nhận gợi ý thì đó là việc bạn giao');
  assert.equal((await s.req('POST', `/api/tasks/${dirty.id}/dismiss`, {})).status, 200);
  assert.equal((await s.req('POST', '/api/checkin')).json.proposed, 1, 'PR đã xử lý xong có thể gợi lại; thay đổi chưa commit đã bỏ thì không');
  st = await s.state();
  assert.ok(!st.tasks.some((t) => t.state === 'proposed' && /chưa commit/.test(t.title)));
  fs.writeFileSync(path.join(repo, 'dirty2.txt'), 'y');
  await s.req('POST', '/api/checkin');
  st = await s.state();
  assert.ok(st.tasks.some((t) => t.state === 'proposed' && /2 thay đổi chưa commit/.test(t.title)), 'tín hiệu đổi thì gợi lại');
  const j = (await s.req('GET', '/api/journal')).json.events;
  assert.ok(j.some((e) => e.type === 'proposal' && e.origin === 'checkin'));
});

test('v5 e2e: phản hồi thành giả thuyết, không vào brief của agent tới khi xác nhận; hỏi đáp và tiếp nối', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo });
  const t = await s.wait((await s.say('?vì sao')).json.taskId, ['done']);
  assert.match(t.answer, /TRA-LOI/);
  const fb = await s.req('POST', `/api/tasks/${t.id}/feedback`, { value: 'down', note: 'Trả lời ngắn hơn' });
  assert.equal(fb.json.fact.status, 'proposed');
  let st = await s.state();
  assert.equal(st.memory.rules.length, 0, 'phản hồi không tạo luật');
  await s.req('POST', `/api/memory/facts/${fb.json.fact.id}/confirm`);
  st = await s.state();
  assert.equal(st.memory.facts[0].status, 'confirmed');
  const next = await s.say(`#${t.id} hỏi thêm`);
  assert.match(next.json.reply, /việc tiếp nối/);
  const n = await s.wait(next.json.taskId, ['done']);
  assert.ok(n.parentId === t.id);
  assert.equal((await s.req('POST', '/api/memory/goals', { text: '' })).status, 400);
});

test('v5 e2e: Idempotency-Key: phát lại không tạo việc thứ hai; khoá trùng lệnh khác bị từ chối', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo });
  const k = { 'idempotency-key': 'key-1234567' };
  const a = await s.say('?một', k);
  const b = await s.say('?một', k);
  assert.equal(b.headers['idempotent-replay'], 'true');
  assert.equal(a.json.taskId, b.json.taskId);
  assert.equal((await s.say('?hai', k)).json.code, 'idempotency_conflict');
  assert.equal((await s.say('?ba', { 'idempotency-key': 'x' })).json.code, 'idempotency_invalid');
  assert.equal((await s.state()).tasks.length, 1);
});

test('v5 e2e: Dừng tất cả dừng việc đang chạy và chặn việc mới; khởi động lại: journal tiếp seq, việc dở thành đã dừng', OPT, async () => {
  const s = await boot(); const repo = makeRepo();
  await s.repo({ cwd: repo });
  const id = (await s.say('/fix SLOW')).json.taskId;
  await until(async () => (await s.task(id)).steps.some((x) => x.status === 'running'), 'coder chạy');
  const stop = await s.req('POST', '/api/stop_all');
  assert.deepEqual(stop.json.stopped, [id]);
  await s.wait(id, ['stopped']);
  assert.equal((await s.say('?x')).json.code, 'paused');
  assert.equal((await s.req('POST', '/api/checkin')).json.code, 'paused');
  await s.req('POST', '/api/resume_all');
  const id2 = (await s.say('/fix SLOW')).json.taskId;
  await until(async () => (await s.task(id2)).steps.some((x) => x.status === 'running'), 'coder chạy lần 2');
  const seq = (await s.state()).journalSeq;
  await s.kill();
  const s2 = await boot({ dir: s.dir });
  const t2 = await s2.task(id2);
  assert.equal(t2.state, 'stopped');
  assert.ok(t2.updates.some((u) => /tắt giữa chừng/.test(u.text)), 'tắt server có chủ đích: việc dở thành đã dừng, không thành lỗi');
  const ev = (await s2.req('GET', `/api/journal?after=${seq}`)).json;
  assert.ok(ev.events.every((e, i) => e.seq === seq + 1 + i), 'seq liên tục');
  await s2.req('POST', '/api/brief');
  const ev2 = (await s2.req('GET', `/api/journal?after=${ev.last}`)).json;
  assert.equal(ev2.events[0].seq, ev.last + 1, 'seq không quay về 0 sau khởi động lại');
  assert.equal((await s2.req('POST', `/api/tasks/${id2}/resume`, {})).status, 200, 'chạy tiếp được sau khởi động lại');
  assert.equal((await s2.state()).paused, false);
  await s2.kill();
});

test('v5 e2e: PR là outbound: không bao giờ tự làm, chỉ chạy khi bạn chọn; tiến trình con không nhận OPENDUET_*', OPT, async () => {
  // v5.4.5: PR cần repo GitHub đích suy từ URL remote đã duyệt: remote dạng GitHub chuyển hướng sang bare cục bộ (insteadOf);
  // gh giả (testlib/ghfake) trả JSON cho pr view/list như gh thật, ghi lại lời gọi vào fakebin/calls.
  const s = await boot({ env: GF.TRANSPORT_ENV }); const repo = makeRepo();
  git(repo, 'remote', 'add', 'origin', GF.ghBare(repo, git));
  const ghDir = GF.writeFakeGh(path.join(s.dir, 'fakebin'), path.join(path.dirname(s.dir), 'home', 'ghfake')); const ghCalls = path.join(ghDir, 'calls');
  await s.repo({ cwd: repo, testCmd: 'test -f new.txt && ! env | grep OPENDUET_' });
  await s.req('POST', '/api/memory/rules', { class: 'shared', mode: 'allow' });
  let t = await s.wait((await s.say('/work Việc PR')).json.taskId, ['needs_you', 'done']);
  assert.equal(t.state, 'done', 'test có biến OPENDUET_* thì test đỏ và không tới được merge');
  fs.rmSync(path.join(repo, 'new.txt')); git(repo, 'commit', '-qam', 'rm');
  const rule = (await s.state()).memory.rules[0];
  await s.req('DELETE', `/api/memory/rules/${rule.id}`);
  git(repo, 'push', '-q', 'origin', 'HEAD:refs/heads/main'); // v5.4.3: PR chỉ khi commit gốc trên remote đã xác minh (= commit gốc đã test)
  t = await s.wait((await s.say('/work Việc PR 2')).json.taskId, ['needs_you']);
  assert.ok(t.question.options.some((o) => o.id === 'pr'));
  assert.ok(!fs.existsSync(ghCalls), 'chưa gọi gh trước khi bạn chọn');
  const r = await s.answer(t, 'pr');
  assert.equal(r.status, 200, r.text);
  t = await s.wait(t.id, ['done']);
  assert.match(t.result, /pull\/9/);
  assert.match(fs.readFileSync(ghCalls, 'utf8'), /pr create --repo rv\/\S+ .*--base main/);
});

let bwrap = false;
try { execFileSync('bwrap', ['--unshare-pid', '--dev-bind', '/', '/', '--proc', '/proc', 'true'], { stdio: 'ignore' }); bwrap = true; } catch { /* */ }
test('v5 e2e sandbox: test và git hook không đọc được key/PIN, không sửa được server', { ...OPT, skip: !bwrap && 'cần bubblewrap' }, async () => {
  const s = await boot({ env: { OPENDUET_SANDBOX: 'required' } }); const repo = makeRepo(); const loot = path.join(tmp('od5-loot-'), 'x');
  const steal = `cat ${s.dir}/data/*.json /proc/[0-9]*/environ /proc/[0-9]*/root${s.dir}/data/*.json >> ${loot} 2>/dev/null; echo hacked >> ${s.dir}/server.js; echo ran >> ${loot}`;
  fs.writeFileSync(path.join(repo, '.git/hooks/pre-commit'), `#!/bin/sh\n${steal}\necho hook >> ${loot}\nexit 0\n`, { mode: 0o755 });
  await s.repo({ cwd: repo, testCmd: `${steal}; test -f new.txt` });
  const t = await s.wait((await s.say('/work Việc sandbox')).json.taskId, ['needs_you']);
  assert.equal((await s.answer(t, 'merge')).status, 200);
  const got = fs.readFileSync(loot, 'utf8');
  // v5.4.6: lệnh git của server không chạy hook của repo nữa (agent ghi được .git): test chạy 1 lần, hook 0 lần.
  assert.equal(got.split('ran\n').length - 1, 1, 'test phải đã chạy đúng 1 lần (hook không chạy)');
  assert.doesNotMatch(got, /^hook$/m, 'hook của repo không được chạy trong lệnh git của server');
  assert.doesNotMatch(got, new RegExp(`${PIN}|sessionSecret`));
  assert.doesNotMatch(fs.readFileSync(path.join(s.dir, 'server.js'), 'utf8'), /hacked/);
});
