'use strict';
// Test đơn vị lõi v5: Gate, Memory, Journal, Task/đề xuất, Coordinator.parse, Proactive.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const gate = require('../core/gate');
const { Memory } = require('../core/memory');
const { Journal, idempotent } = require('../core/journal');
const T = require('../core/tasks');
const { parse } = require('../core/coordinator');
const { Proactive, dueSlot, validTimes } = require('../core/proactive');
const { actionOf, autoMergeOk } = require('../core/worker');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'od5-'));
const task = (o = {}) => ({ id: 'task_x', repoId: 'repo_a', repoCwd: '/r', baseBranch: 'main', origin: 'user', ...o });
const tgt = (o = {}) => ({ repoId: 'repo_a', cwd: '/r', baseBranch: 'main', ...o });

test('v5 gate: mặc định trong việc bạn giao: đảo ngược được thì làm, có hậu quả thì hỏi, ra ngoài luôn hỏi', () => {
  const d = (action, o) => gate.decide({ action, task: task(o), target: tgt() }).decision;
  assert.equal(d('answer'), 'pass');
  assert.equal(d('work'), 'pass');
  assert.equal(d('work_in_place'), 'review');
  assert.equal(d('merge'), 'review');
  assert.equal(d('pr'), 'review');
  assert.equal(d('discard'), 'review');
  assert.equal(d('xoa_het'), 'deny');
});

test('v5 gate: luật Chặn > Hỏi > Cho phép; outbound không nhận "allow"; luật theo repo chỉ áp cho repo đó', () => {
  const rules = [{ class: 'shared', mode: 'allow' }, { class: 'shared', mode: 'ask', repoId: 'repo_a' }];
  assert.equal(gate.decide({ action: 'merge', task: task(), rules, target: tgt() }).code, 'rule_ask');
  assert.equal(gate.decide({ action: 'merge', task: task({ repoId: 'repo_b' }), rules, target: tgt({ repoId: 'repo_b' }) }).decision, 'pass');
  const blocked = [...rules, { class: 'shared', mode: 'block' }];
  assert.equal(gate.decide({ action: 'merge', task: task(), rules: blocked, target: tgt() }).code, 'rule_block');
  assert.equal(gate.decide({ action: 'merge', task: task(), rules: blocked, by: 'user', target: tgt() }).decision, 'deny', 'luật Chặn thắng cả khi bạn bấm');
  assert.throws(() => gate.validateRule({ class: 'outbound', mode: 'allow' }), /chỉ nhận/);
  assert.throws(() => gate.validateRule({ class: 'read', mode: 'block' }), /chỉ nhận/);
});

test('v5 gate: luật cứng không nới được: việc theo lịch chỉ làm local, việc check-in chỉ đọc, PR luôn chờ bạn', () => {
  const allowAll = [{ class: 'local', mode: 'allow' }, { class: 'shared', mode: 'allow' }];
  const d = (action, origin) => gate.decide({ action, task: task({ origin }), rules: allowAll, target: tgt() });
  assert.equal(d('work', 'schedule').decision, 'pass');
  assert.equal(d('merge', 'schedule').code, 'unattended');
  assert.equal(d('work_in_place', 'schedule').code, 'unattended');
  assert.equal(d('work', 'checkin').code, 'unasked');
  assert.equal(d('answer', 'checkin').decision, 'pass');
  assert.equal(d('pr', 'user').code, 'outbound');
  assert.equal(d('merge', 'user').decision, 'pass');
});

test('v5 gate: hiệu ứng ngoài phạm vi task (repo, thư mục, nhánh gốc khác) bị từ chối kể cả khi bạn bấm', () => {
  const by = 'user';
  assert.equal(gate.decide({ action: 'merge', task: task(), by, target: tgt({ repoId: 'repo_b' }) }).code, 'out_of_scope');
  assert.equal(gate.decide({ action: 'merge', task: task(), by, target: tgt({ cwd: '/khac' }) }).code, 'out_of_scope');
  assert.equal(gate.decide({ action: 'merge', task: task(), by, target: tgt({ baseBranch: 'release' }) }).code, 'out_of_scope');
  assert.equal(gate.decide({ action: 'merge', task: task(), by, target: tgt() }).decision, 'pass');
});

test('v5 memory: mục tiêu và luật chỉ từ lời bạn; giả thuyết không vào brief cho tới khi xác nhận', () => {
  const m = new Memory();
  assert.throws(() => m.addGoal('x', 'inferred'), /lời của bạn/);
  assert.throws(() => m.addRule({ class: 'shared', mode: 'allow' }, 'agent'), /lời của bạn/);
  m.addGoal('Ra bản 2.0 trước Tết', 'user');
  m.addRule({ class: 'shared', mode: 'ask' }, 'user', 'luôn hỏi trước khi merge');
  const f = m.addFact('Bạn thích commit nhỏ', 'inferred', 'phản hồi up');
  assert.equal(f.status, 'proposed');
  assert.doesNotMatch(m.brief('repo_a'), /commit nhỏ/);
  assert.match(m.brief('repo_a'), /Tết/);
  assert.match(m.brief('repo_a'), /luôn hỏi/);
  m.confirmFact(f.id);
  assert.match(m.brief('repo_a'), /commit nhỏ/);
  assert.equal(m.rules().length, 1, 'ghi chú không bao giờ thành luật');
  m.remove('facts', f.id);
  assert.doesNotMatch(m.brief('repo_a'), /commit nhỏ/);
});

test('v5 journal: chỉ trường cố định, seq liên tục qua khởi động lại, đọc tiếp bằng con trỏ, bỏ dòng hỏng', () => {
  const file = path.join(tmp(), 'j.jsonl');
  const j = new Journal(file);
  j.append({ type: 'gate', taskId: 'task_1', objective: 'BI-MAT-NOI-DUNG', prompt: 'p', output: 'o', decision: 'pass' });
  j.append({ type: 'answer', taskId: 'task_1' });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /BI-MAT|"prompt"|"output"|"objective"/);
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
  fs.appendFileSync(file, '{hỏng\n');
  const j2 = new Journal(file);
  assert.equal(j2.append({ type: 'x' }).seq, 3);
  assert.deepEqual(j2.read(1).events.map((e) => e.seq), [2, 3]);
  assert.deepEqual(j2.read(0, 1).events.map((e) => e.seq), [1]);
});

test('v5 idempotency: khoá mới, phát lại, xung đột, khoá sai định dạng', () => {
  const store = { abcdefgh: { op: 'A', status: 200, body: { x: 1 } } };
  assert.equal(idempotent(store, undefined, 'A').kind, 'none');
  assert.equal(idempotent(store, 'bad key!', 'A').kind, 'invalid');
  assert.equal(idempotent(store, 'zzzzzzzz', 'A').kind, 'new');
  assert.deepEqual(idempotent(store, 'abcdefgh', 'A'), { kind: 'replay', status: 200, body: { x: 1 } });
  assert.equal(idempotent(store, 'abcdefgh', 'B').kind, 'conflict');
});

test('v5 đề xuất: chỉ từ sự thật đo được, không từ lời agent', () => {
  const run = (ev, tree = 'abc') => ({ branchName: 'openduet/x', baseBranch: 'main', evidence: ev, reviewedTree: tree, reviewedCommit: 'c0', baseSha: 'b0' });
  // v5.4.3 (bạn chốt: thiếu bằng chứng thì chặn merge/PR): đề xuất merge chỉ khi bằng chứng đủ; mọi bằng chứng thiếu/cũ/mock: không có Merge/PR.
  const full = (o = {}) => T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: 'abc', base: 'b0', commit: 'c0', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 'abc', commit: 'c0', ...o });
  assert.equal(T.mergeQuestion(run(full())).recommend, 'merge');
  const noMerge = (q) => !q.options.some((o) => ['merge', 'pr'].includes(o.id));
  assert.ok(noMerge(T.mergeQuestion(run(full({ mock: true })))), 'mock: không merge');
  assert.ok(noMerge(T.mergeQuestion(run({ tested: true, reviewOk: false, mock: false }))), 'bằng chứng cũ: không merge');
  assert.ok(noMerge(T.mergeQuestion(run(full({ tested: false, test: null })))), 'không có test: không merge');
  assert.ok(noMerge(T.mergeQuestion(run(full(), null))), 'không có vân tay sau review: không merge');
  assert.equal(T.mergeQuestion(run(full({ tested: false, test: null }))).recommend, 'retry');
  const stale = T.mergeQuestion(run({ tested: true, reviewOk: true }), { stale: true });
  assert.deepEqual(stale.options.map((o) => o.id), ['retry', 'revise', 'discard'], 'v5.1: thêm "Test và review lại", vẫn không có Merge/PR');
  assert.equal(T.mergeQuestion({ ...run({}), baseBranch: null }).options.some((o) => o.id === 'pr'), false, 'không có nhánh đích thì không có PR');
  assert.equal(T.failedQuestion({ summary: 'x', noProgress: true }).recommend, 'revise');
  // v5.4 (hợp đồng bằng chứng): bằng chứng cũ không gắn tree/lệnh và không có kết luận reviewer KHÔNG đủ để tự merge.
  assert.equal(autoMergeOk({ evidence: { tested: true, reviewOk: true, mock: false }, reviewedTree: 't' }), false);
  const fullW = (o = {}) => ({ evidence: T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', test: { command: 'npm test', exit: 0, tree: 't', base: 'b', commit: 'c', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 't', commit: 'c', ...o }), reviewedTree: 't', reviewedCommit: 'c', baseSha: 'b' }); // v5.4.1: bằng chứng niêm phong
  assert.equal(autoMergeOk(fullW()), true);
  for (const [k, o] of [['REJECT', { verdict: 'REJECT' }], ['UNKNOWN', { verdict: 'UNKNOWN' }], ['mock', { mock: true }], ['test tree khác', { test: { command: 'npm test', exit: 0, tree: 'x', base: 'b' } }], ['commit gốc khác', { test: { command: 'npm test', exit: 0, tree: 't', base: 'z' } }], ['không có lệnh', { test: { command: null, exit: 0, tree: 't', base: 'b' } }], ['review tree khác', { reviewTree: 'x' }]]) assert.equal(autoMergeOk(fullW(o)), false, k);
  assert.equal(autoMergeOk({ evidence: { tested: false, reviewOk: true, mock: false }, reviewedTree: 't' }), false);
  assert.equal(actionOf('approve', false), 'work_in_place');
  assert.equal(actionOf('cancel', true), null);
});

test('v5 trạng thái: run v4 -> task; brief liệt kê việc cần bạn kèm đề xuất', () => {
  assert.equal(T.stateOfRun('planning'), 'working');
  assert.equal(T.stateOfRun('await_merge'), 'needs_you');
  assert.equal(T.stateOfRun('failed'), 'needs_you');
  assert.equal(T.stateOfRun('merged'), 'done');
  const a = T.newTask({ objective: 'Sửa đăng nhập', repoId: 'r' });
  T.setQuestion(a, T.mergeQuestion({ branchName: 'b', baseBranch: 'main', evidence: T.sealEvidence({ tested: true, reviewOk: true, mock: false, verdict: 'ACCEPT', reasons: [], test: { command: 'npm test', exit: 0, tree: 't', base: 'b0', commit: 'c0', readOnly: true, sandbox: { active: true, profile: 'engine' }, config: 'CFG' }, reviewReadOnly: true, reviewConfig: 'CFG', reviewTree: 't', commit: 'c0' }), reviewedTree: 't', reviewedCommit: 'c0', baseSha: 'b0' })); // v5.4.3: bằng chứng đủ
  const b = T.newTask({ objective: 'Gợi ý X', repoId: 'r', state: 'proposed', origin: 'checkin' });
  const text = T.brief([a, b]);
  assert.match(text, /1 việc cần bạn/);
  assert.match(text, /Đề xuất: Merge/);
  assert.match(text, /1 gợi ý/);
  assert.equal(T.brief([]).split('\n')[0], 'Không có việc nào cần bạn.');
  assert.equal(T.publicTask({ ...a, run: { diffPreview: 'd', branchName: 'b' } }).run, undefined);
  assert.equal(T.publicTask(a).question.tree, undefined, 'vân tay không gửi ra trình duyệt');
});

test('v5 coordinator.parse: cú pháp rõ ràng, không đoán', () => {
  const pick = (p) => ({ followUp: p.followUp, repo: p.repo, kind: p.kind, text: p.text });
  assert.deepEqual(pick(parse('?vì sao lỗi')), { followUp: null, repo: null, kind: 'ask', text: 'vì sao lỗi' });
  assert.deepEqual(pick(parse('#task_ab12 @web /research so sánh')), { followUp: 'task_ab12', repo: 'web', kind: 'research', text: 'so sánh' });
  assert.notEqual(parse('/fixture abc').kind, 'fix', '/fix phải là cả từ');
  // v5.4: ý định mơ hồ không còn mặc định là sửa code (trước đây "làm X" -> work).
  // v5.4.2 (bạn chốt: mặc định chỉ đọc): không có /work, /fix thì chỉ đọc, kể cả câu có động từ sửa.
  assert.equal(parse('làm X').intent, 'read'); assert.equal(parse('làm X').kind, 'ask');
  assert.equal(parse('sửa lỗi X').kind, 'ask'); assert.equal(parse('sửa lỗi X').edit, false);
  assert.equal(parse('/work sửa lỗi X').kind, 'work'); assert.equal(parse('/work sửa lỗi X').edit, true);
});

test('v5 proactive: không đặt giờ thì không chạy; mốc đã chạy không chạy lại; giờ sai bị từ chối', async () => {
  assert.equal(dueSlot([], null, new Date()), null);
  const now = new Date(2026, 11, 26, 10, 5);
  assert.equal(dueSlot(['09:00', '15:00'], null, now), '2026-12-26|09:00');
  assert.equal(dueSlot(['09:00'], '2026-12-26|09:00', now), null);
  assert.equal(dueSlot(['11:00'], null, now), null);
  assert.throws(() => validTimes(['25:00']), /không hợp lệ/);
  assert.deepEqual(validTimes(['15:00', '09:00', '09:00']), ['09:00', '15:00']);

  const settings = { checkins: ['09:00'], lastCheckin: null, briefAt: '08:00', lastBrief: null, schedules: [{ at: '10:00', repoId: 'r', objective: 'o', lastRun: null }] };
  const calls = { propose: 0, brief: 0, sched: 0 };
  let paused = false;
  const p = new Proactive({
    connectors: { git: { signals: async () => ({ signals: [{ key: 'k', sig: '1' }] }) } }, getRepos: () => [{ id: 'r' }], getSettings: () => settings,
    saveSettings: (x) => Object.assign(settings, x), propose: () => { calls.propose++; return true; }, postBrief: () => calls.brief++, startScheduled: () => calls.sched++,
    isPaused: () => paused, epoch: () => 0, journal: { append() {} },
  });
  paused = true; await p.tick(now); assert.deepEqual(calls, { propose: 0, brief: 0, sched: 0 }, 'Dừng tất cả: không làm gì');
  paused = false; await p.tick(now); await p.checking?.promise; await p.tick(now); await p.checking?.promise;
  assert.deepEqual(calls, { propose: 1, brief: 1, sched: 1 }, 'mỗi mốc chạy đúng một lần');
});
