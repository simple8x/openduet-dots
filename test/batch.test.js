'use strict';
// Kiểm thử xử lý theo lô (batch): đúng kết quả từng phần tử, lỗi cô lập, giữ thứ tự,
// giới hạn chạy song song, và tiết kiệm token so với gọi lần lượt. Provider được giả lập (không gọi mạng thật).
process.env.OPENDUET_MAX_CONCURRENT = '2'; // phải đặt trước khi nạp orchestrator
process.env.OPENDUET_SANDBOX = 'off';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { runBatch } = require('../batch');
const { runApiAgent } = require('../api-agent');
const { Orchestrator } = require('../orchestrator');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REPORT = {};
test.after(() => {
  const out = process.env.OPENDUET_BATCH_REPORT;
  if (out) fs.writeFileSync(out, JSON.stringify(REPORT, null, 2));
});

// ---------- runBatch ----------
test('runBatch: giữ thứ tự đầu vào dù xong theo thứ tự ngược', async () => {
  const delays = [60, 40, 20, 0];
  const done = [];
  const r = await runBatch(delays, async (ms, i) => { await sleep(ms); done.push(i); return `kq${i}`; });
  assert.deepEqual(done, [3, 2, 1, 0]);
  assert.deepEqual(r.map((x) => x.value), ['kq0', 'kq1', 'kq2', 'kq3']);
  assert.ok(r.every((x) => x.ok));
});

test('runBatch: phần tử lỗi (ném đồng bộ, reject) không ảnh hưởng phần tử khác', async () => {
  const r = await runBatch([1, 2, 3, 4], async (n) => {
    if (n === 2) throw new Error('hỏng 2');
    if (n === 3) return Promise.reject(new Error('hỏng 3'));
    await sleep(5);
    return n * 10;
  });
  assert.deepEqual(r.map((x) => x.ok), [true, false, false, true]);
  assert.equal(r[0].value, 10);
  assert.equal(r[3].value, 40);
  assert.match(r[1].error.message, /hỏng 2/);
  assert.match(r[2].error.message, /hỏng 3/);
});

test('runBatch: không vượt giới hạn song song và có dùng hết giới hạn', async () => {
  let active = 0;
  let peak = 0;
  const r = await runBatch(Array.from({ length: 9 }, (_, i) => i), async (i) => {
    active++; peak = Math.max(peak, active);
    await sleep(10 + (i % 3) * 5);
    active--;
    return i;
  }, { limit: 3 });
  assert.equal(peak, 3);
  assert.deepEqual(r.map((x) => x.value), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
});

test('runBatch: limit không hợp lệ thì chạy hết song song; danh sách rỗng; huỷ thì không nhận việc mới', async () => {
  assert.deepEqual(await runBatch([], async () => 1), []);
  let peak = 0; let active = 0;
  await runBatch([1, 2, 3], async () => { active++; peak = Math.max(peak, active); await sleep(5); active--; }, { limit: 'abc' });
  assert.equal(peak, 3);
  const ac = new AbortController();
  const started = [];
  const r = await runBatch([0, 1, 2, 3], async (i) => { started.push(i); if (i === 0) ac.abort(new Error('dừng')); await sleep(5); return i; }, { limit: 1, signal: ac.signal });
  assert.deepEqual(started, [0]);
  assert.equal(r[0].ok, true);
  assert.ok(r.slice(1).every((x) => !x.ok && /dừng/.test(x.error.message)));
});

// ---------- Provider giả lập (kiểu chat/completions) ----------
async function mockProvider(script) {
  const log = [];
  const server = http.createServer((req, res) => {
    const parts = []; // gom Buffer rồi mới giải mã: ghép chuỗi theo từng chunk làm hỏng ký tự UTF-8 bị cắt giữa chunk
    req.on('data', (c) => { parts.push(c); });
    req.on('end', () => {
      const body = Buffer.concat(parts).toString('utf8');
      const json = JSON.parse(body);
      log.push({ bytes: Buffer.byteLength(body), json });
      const message = script(json, log.length);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '', ...message }, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: Math.ceil(Buffer.byteLength(body) / 4), completion_tokens: 10 },
      }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const conn = { id: 'k', provider: 'ollama', name: 'mock', key: '', baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
  return { conn, log, close: () => new Promise((r) => server.close(r)) };
}

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const toolOutputs = (json) => json.messages.filter((m) => m.role === 'tool').map((m) => m.content);

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-batch-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(repo, `${n}.txt`), `FILE-${n.toUpperCase()}\n${'x'.repeat(3000)}\n`);
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET=hunter2\n');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'OUTSIDE\n');
  return { dir, repo };
}

const agent = (conn, cwd, extra = {}) => runApiAgent({
  conn, model: 'm', prompt: 'đọc a, b, c', cwd, canWrite: false, web: false, maxTurns: 10, timeoutSec: 0,
  onChunk() {}, registerStop: () => () => {}, ...extra,
});

test('read_files: đúng nội dung từng file, lỗi cô lập từng phần tử, giữ thứ tự, không lộ bí mật', async (t) => {
  const { repo } = makeRepo();
  const p = await mockProvider((json, n) => (n === 1
    ? { tool_calls: [call('c1', 'read_files', { paths: ['b.txt', '../outside.txt', 'missing.txt', '.env', 'a.txt'] })] }
    : { content: 'xong' }));
  t.after(p.close);
  const res = await agent(p.conn, repo);
  assert.equal(res.code, 0, res.output);
  assert.ok(p.log[0].json.tools.some((x) => x.function.name === 'read_files'), 'công cụ read_files được khai báo');
  const out = toolOutputs(p.log[1].json)[0];
  const sections = out.split(/\n\n(?==== )/);
  assert.deepEqual(sections.map((s) => s.split('\n')[0]), ['=== b.txt ===', '=== ../outside.txt ===', '=== missing.txt ===', '=== .env ===', '=== a.txt ===']);
  assert.match(sections[0], /FILE-B/);
  assert.match(sections[1], /Lỗi: .*ngoài thư mục làm việc/);
  assert.match(sections[2], /Lỗi: /);
  assert.match(sections[3], /Lỗi: .*bí mật/);
  assert.match(sections[4], /FILE-A/);
  assert.doesNotMatch(out, /hunter2|OUTSIDE/);
});

test('read_files: từ chối danh sách rỗng hoặc quá dài; tổng nội dung bị chặn', async (t) => {
  const { repo } = makeRepo();
  fs.writeFileSync(path.join(repo, 'big.txt'), 'y'.repeat(100000));
  const p = await mockProvider((json, n) => {
    if (n === 1) return { tool_calls: [call('c1', 'read_files', { paths: [] }), call('c2', 'read_files', { paths: Array.from({ length: 21 }, (_, i) => `f${i}`) }), call('c3', 'read_files', { paths: ['big.txt', 'a.txt'] })] };
    return { content: 'xong' };
  });
  t.after(p.close);
  const res = await agent(p.conn, repo);
  assert.equal(res.code, 0, res.output);
  const [empty, tooMany, big] = toolOutputs(p.log[1].json);
  assert.match(empty, /Lỗi: Thiếu paths/);
  assert.match(tooMany, /Lỗi: Tối đa 20 file/);
  assert.ok(big.length < 31000, `chặn tổng nội dung (${big.length})`);
  assert.match(big, /Bị cắt ở 15000\/100000/);
  assert.match(big, /FILE-A/);
});

test('tiết kiệm token: 1 lượt read_files so với 3 lượt read_file lần lượt', async (t) => {
  const { repo } = makeRepo();
  const seq = await mockProvider((json, n) => (n <= 3 ? { tool_calls: [call(`c${n}`, 'read_file', { path: `${'abc'[n - 1]}.txt` })] } : { content: 'xong' }));
  const bat = await mockProvider((json, n) => (n === 1 ? { tool_calls: [call('c1', 'read_files', { paths: ['a.txt', 'b.txt', 'c.txt'] })] } : { content: 'xong' }));
  t.after(seq.close); t.after(bat.close);
  const a = await agent(seq.conn, repo);
  const b = await agent(bat.conn, repo);
  assert.equal(a.code, 0); assert.equal(b.code, 0);
  // Cả hai cách đều đưa đủ nội dung 3 file tới model.
  for (const run of [seq, bat]) for (const f of ['FILE-A', 'FILE-B', 'FILE-C']) assert.ok(run.log.at(-1).json.messages.some((m) => String(m.content).includes(f)), f);
  const sum = (log) => log.reduce((n, x) => n + x.bytes, 0);
  REPORT.tokenSavings = {
    unbatched: { requests: a.usage.requests, inputTokens: a.usage.input, bytesSent: sum(seq.log) },
    batched: { requests: b.usage.requests, inputTokens: b.usage.input, bytesSent: sum(bat.log) },
  };
  REPORT.tokenSavings.savedPct = Math.round((1 - b.usage.input / a.usage.input) * 100);
  assert.equal(a.usage.requests, 4);
  assert.equal(b.usage.requests, 2);
  assert.ok(b.usage.input < a.usage.input * 0.6, JSON.stringify(REPORT.tokenSavings));
});

test('nhiều tool call độc lập trong một lượt: kết quả đúng id và đúng thứ tự, call lỗi không kéo call khác', async (t) => {
  const { repo } = makeRepo();
  const p = await mockProvider((json, n) => (n === 1
    ? { tool_calls: [call('x1', 'read_file', { path: 'c.txt' }), call('x2', 'read_file', { path: '.env' }), { id: 'x3', type: 'function', function: { name: 'read_file', arguments: '{hỏng' } }, call('x4', 'read_file', { path: 'a.txt' })] }
    : { content: 'xong' }));
  t.after(p.close);
  const res = await agent(p.conn, repo);
  assert.equal(res.code, 0);
  const tools = p.log[1].json.messages.filter((m) => m.role === 'tool');
  assert.deepEqual(tools.map((m) => m.tool_call_id), ['x1', 'x2', 'x3', 'x4']);
  assert.match(tools[0].content, /FILE-C/);
  assert.match(tools[1].content, /^Lỗi: .*bí mật/);
  assert.match(tools[2].content, /^Lỗi: /);
  assert.match(tools[3].content, /FILE-A/);
});

test('rút gọn lịch sử: tắt mặc định; bật thì kết quả công cụ cũ được rút gọn, lượt mới nhất giữ nguyên', async (t) => {
  const { repo } = makeRepo();
  const script = (json, n) => (n <= 3 ? { tool_calls: [call(`c${n}`, 'read_file', { path: `${'abc'[n - 1]}.txt` })] } : { content: 'xong' });
  const off = await mockProvider(script);
  const on = await mockProvider(script);
  t.after(off.close); t.after(on.close);
  const a = await agent(off.conn, repo);
  const b = await agent(on.conn, repo, { historyChars: 4000 });
  assert.equal(a.code, 0); assert.equal(b.code, 0);
  const lastOff = toolOutputs(off.log.at(-1).json);
  const lastOn = toolOutputs(on.log.at(-1).json);
  assert.ok(lastOff.every((o) => /FILE-/.test(o)), 'mặc định không rút gọn');
  assert.match(lastOn[0], /Đã rút gọn/);
  assert.match(lastOn[1], /Đã rút gọn/);
  assert.match(lastOn[2], /FILE-C/, 'lượt mới nhất giữ nguyên');
  REPORT.historyCompaction = { limitChars: 4000, inputTokensOff: a.usage.input, inputTokensOn: b.usage.input };
  assert.ok(b.usage.input < a.usage.input);
  assert.match(b.output, /\[Rút gọn\]/);
});

// ---------- Research: lô nhánh song song qua Orchestrator thật ----------
test('research: nhánh ném lỗi bị cô lập, nhánh khác vẫn xong, phát hiện theo thứ tự nhánh, tôn trọng OPENDUET_MAX_CONCURRENT', async () => {
  const answers = [];
  const o = new Orchestrator({
    agents: [], readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify() {},
    onAnswer: (run, text) => answers.push(text), getConnection: () => null, budgetLeft: () => Infinity, addUsage() {},
  });
  let active = 0; let peak = 0; const finished = [];
  let synthPrompt = '';
  const delay = { A: 80, B: 10, C: 40, D: 5 };
  o.performStep = async (run, step, prompt) => {
    step.status = 'running';
    if (step.role === 'lead') {
      if (!run.todo) return { code: 0, output: '', stdout: '{"tasks":[{"title":"A","prompt":"pa"},{"title":"B","prompt":"pb"},{"title":"C","prompt":"pc"},{"title":"D","prompt":"pd"}]}' };
      synthPrompt = prompt;
      return { code: 0, output: '', stdout: 'BAO-CAO' };
    }
    active++; peak = Math.max(peak, active);
    const name = step.title.split(': ')[1];
    try {
      await sleep(delay[name]);
      if (name === 'B') throw new Error('key bị xoá');
      finished.push(name);
      step.status = 'done';
      return { code: 0, output: '', stdout: `KQ-${name}` };
    } finally { active--; }
  };
  const run = { id: 'run_t', channelId: 'dot_t', kind: 'research', status: 'pending_start', goal: 'q', notes: [], steps: [], agents: { planner: 'p', coder: 'c' }, researchRounds: 1, persona: '' };
  await o.startResearch(run);
  assert.equal(run.status, 'done', run.summary || run.error);
  assert.equal(peak, 2, 'đúng giới hạn 2 nhánh cùng lúc');
  assert.deepEqual(finished.sort(), ['A', 'C', 'D'], 'các nhánh khác vẫn chạy xong');
  assert.deepEqual(run.findings.map((f) => f.title), ['A', 'C', 'D'], 'thứ tự theo nhánh, không theo thứ tự xong');
  assert.ok(synthPrompt.indexOf('### A') < synthPrompt.indexOf('### C') && synthPrompt.indexOf('### C') < synthPrompt.indexOf('### D'));
  assert.match(synthPrompt, /Các nhánh bị lỗi.*B \(key bị xoá\)/, 'lý do exception của nhánh không bị nuốt');
  const stepB = run.steps.find((s) => s.title.endsWith(': B'));
  assert.equal(stepB.status, 'failed', 'bước lỗi không treo ở running');
  assert.match(stepB.output, /key bị xoá/);
  assert.match(answers[0], /1 nhánh bị lỗi/);
  assert.equal(o.running, 0, 'trả hết suất chạy');
});

test('v4.7 F1: tiêu đề nhánh research (do agent đặt) có secret và nhánh ném lỗi — log server, bước, thông báo, summary không lộ', async () => {
  const SK = 'sk-proj-' + 'T'.repeat(30); const GH = 'ghp_' + 'B'.repeat(36);
  const LEAK = new RegExp(`${SK}|${GH}|hunter3pw`);
  const answers = []; const notes = []; const outputs = [];
  const o = new Orchestrator({
    agents: [], readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput: (r, s, out) => outputs.push(String(out ?? '')), onNotify: (...a) => notes.push(JSON.stringify(a)),
    onAnswer: (run, text) => answers.push(text), getConnection: () => null, budgetLeft: () => Infinity, addUsage() {},
  });
  const title = `deploy api_key=${SK} Authorization: Bearer ${GH} password: hunter3pw`;
  o.performStep = async (run, step) => {
    step.status = 'running';
    if (step.role === 'lead') {
      if (!run.todo) return { code: 0, output: '', stdout: JSON.stringify({ tasks: [{ title, prompt: 'pa' }, { title: 'OK', prompt: 'pb' }] }) };
      return { code: 0, output: '', stdout: 'BAO-CAO' };
    }
    if (step.title.includes('deploy')) throw new Error(`hỏng token=${SK}`);
    step.status = 'done';
    return { code: 0, output: '', stdout: 'KQ' };
  };
  const logged = []; const orig = console.error;
  console.error = (...a) => logged.push(a.map(String).join(' '));
  const run = { id: 'run_s', channelId: 'dot_s', kind: 'research', status: 'pending_start', goal: 'q', notes: [], steps: [], agents: { planner: 'p', coder: 'c' }, researchRounds: 1, persona: '' };
  try { await o.startResearch(run); } finally { console.error = orig; }
  assert.equal(run.status, 'done', run.summary || run.error);
  const line = logged.find((l) => l.includes('[research run_s]'));
  assert.ok(line, `phải có dòng log lỗi nhánh: ${logged.join('\n')}`);
  assert.match(line, /nhánh "deploy api_key=\*\*\*/);
  for (const l of logged) assert.doesNotMatch(l, LEAK, 'log server');
  const stepD = run.steps.find((s) => s.title.includes('deploy'));
  assert.doesNotMatch(stepD.output, LEAK, 'output bước');
  for (const t of [...answers, ...notes, ...outputs, run.summary || '']) assert.doesNotMatch(t, LEAK, 'thông báo / summary / step_output');
});

test('stream SSE: dòng data cuối không có xuống dòng vẫn được xử lý (không retry tốn token)', async (t) => {
  const { repo } = makeRepo();
  let posts = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"max_tokens":1000}'); }
      posts++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (o) => `data: ${JSON.stringify(o)}`;
      res.end([
        ev({ type: 'message_start', message: { usage: { input_tokens: 5 } } }),
        ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'XONG' } }),
        ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
      ].join('\n')); // không có \n ở cuối
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const conn = { id: 'k', provider: 'anthropic', name: 'mock', key: 'sk-test', baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
  const res = await agent(conn, repo);
  assert.equal(res.code, 0, res.output);
  assert.equal(res.stdout, 'XONG');
  assert.equal(posts, 1, 'không phải gửi lại request');
});
