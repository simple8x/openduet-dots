'use strict';
// v4.1: các điểm từ review độc lập (F3 mock/shell, cấu hình song song, bảo vệ file, trần read_files, SSE lỗi/ngắt).
process.env.OPENDUET_SANDBOX = 'off';
delete process.env.OPENDUET_MAX_CONCURRENT;

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const cp482 = require('child_process');
const { spawnSync } = cp482;
const { runApiAgent } = require('../api-agent');
const { Orchestrator } = require('../orchestrator');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const orch = () => new Orchestrator({
  agents: [], readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify() {},
  onAnswer() {}, getConnection: () => null, budgetLeft: () => Infinity, addUsage() {},
});

// ---------- F3: mọi loại bước ----------
for (const agentId of ['mock', 'shell', 'api:x']) {
  test(`F3: exception trong bước ${agentId} -> bước thành failed, không treo running, không rò suất chạy`, async () => {
    const o = orch();
    o.performStep = async (run, step) => { step.status = 'running'; await sleep(5); throw new Error(`spawn lỗi ${agentId}`); };
    const run = { id: 'r', status: 'running', steps: [] };
    const step = o.addStep(run, 'tester', 't', agentId);
    await assert.rejects(o.runStep(run, step, ''), new RegExp(`spawn lỗi ${agentId}`));
    assert.equal(step.status, 'failed');
    assert.match(step.output, /\[Lỗi\] spawn lỗi/);
    assert.ok(step.finishedAt);
    assert.equal(o.running, 0);
    assert.equal(o.queue.length, 0);
  });
}

test('F3: bước bị Dừng giữa chừng rồi ném lỗi -> stopped, không phải failed', async () => {
  const o = orch();
  const run = { id: 'r', status: 'running', steps: [] };
  o.performStep = async (r, step) => { step.status = 'running'; r.status = 'stopped'; throw new Error('bị kill'); };
  const step = o.addStep(run, 'tester', 't', 'shell');
  await assert.rejects(o.runStep(run, step, ''));
  assert.equal(step.status, 'stopped');
});

// ---------- Cấu hình song song / timeout ----------
const loadWith = (env) => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(ROOT, 'orchestrator.js'))})`], {
  env: { PATH: process.env.PATH, OPENDUET_SANDBOX: 'off', ...env }, encoding: 'utf8',
});
test('OPENDUET_MAX_CONCURRENT / STEP_TIMEOUT_SEC sai thì không khởi động; hợp lệ hoặc bỏ trống thì chạy', () => {
  for (const v of ['-1', '0', '1.5', 'abc', '2x', '1e3', '99999999999999999999']) {
    const r = loadWith({ OPENDUET_MAX_CONCURRENT: v });
    assert.notEqual(r.status, 0, `MAX_CONCURRENT=${v} phải bị từ chối`);
    assert.match(r.stderr, /OPENDUET_MAX_CONCURRENT=.*không hợp lệ/);
  }
  assert.notEqual(loadWith({ OPENDUET_STEP_TIMEOUT_SEC: '-5' }).status, 0);
  for (const env of [{}, { OPENDUET_MAX_CONCURRENT: '' }, { OPENDUET_MAX_CONCURRENT: '2' }, { OPENDUET_MAX_CONCURRENT: ' 3 ' }, { OPENDUET_STEP_TIMEOUT_SEC: '60' }]) {
    const r = loadWith(env);
    assert.equal(r.status, 0, `${JSON.stringify(env)}: ${r.stderr}`);
  }
});

test('mock/shell không chiếm suất OPENDUET_MAX_CONCURRENT (đúng mô tả README: chỉ đếm agent)', async () => {
  const r = spawnSync(process.execPath, ['-e', `
    const { Orchestrator } = require(${JSON.stringify(path.join(ROOT, 'orchestrator.js'))});
    const o = new Orchestrator({ agents: [], readMemory: () => '', onRunUpdate() {}, onStepOutput() {}, onNotify() {}, onAnswer() {}, getConnection: () => null, budgetLeft: () => Infinity, addUsage() {} });
    let active = 0, peakAgent = 0, peakAll = 0;
    o.performStep = async (run, step) => { active++; peakAll = Math.max(peakAll, active); if (step.agentId === 'api:x') peakAgent = Math.max(peakAgent, o.running); await new Promise((r) => setTimeout(r, 30)); active--; return { code: 0 }; };
    const run = { id: 'r', status: 'running', steps: [] };
    const ids = ['api:x', 'api:x', 'api:x', 'shell', 'mock'];
    Promise.all(ids.map((id) => o.runStep(run, o.addStep(run, 'coder', id, id)))).then(() => console.log(JSON.stringify({ peakAgent, peakAll, running: o.running })));
  `], { env: { PATH: process.env.PATH, OPENDUET_SANDBOX: 'off', OPENDUET_MAX_CONCURRENT: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.peakAgent, 1, 'agent API: tối đa 1');
  assert.equal(out.peakAll, 3, '1 agent + shell + mock chạy cùng lúc');
  assert.equal(out.running, 0);
});

// ---------- read_files: bảo vệ file và trần output ----------
async function mockChat(script) {
  const log = [];
  const server = http.createServer((req, res) => {
    const parts = []; // gom Buffer rồi mới giải mã: ghép chuỗi theo từng chunk làm hỏng ký tự UTF-8 bị cắt giữa chunk
    req.on('data', (c) => { parts.push(c); });
    req.on('end', () => {
      const body = Buffer.concat(parts).toString('utf8');
      const json = JSON.parse(body);
      log.push(json);
      const message = script(json, log.length);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', ...message }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { conn: { id: 'k', provider: 'ollama', name: 'm', key: '', baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, log, close: () => new Promise((r) => server.close(r)) };
}
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const runAgent = (conn, cwd, extra = {}) => runApiAgent({ conn, model: 'm', prompt: 'p', cwd, canWrite: true, web: false, maxTurns: 5, timeoutSec: 0, onChunk() {}, registerStop: () => () => {}, ...extra });
const outputs = (json) => json.messages.filter((m) => m.role === 'tool').map((m) => m.content);

function repoWithLinks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-hard-'));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'config'), 'GITCONFIG\n');
  fs.writeFileSync(path.join(repo, '.env'), 'SECRET_ENV\n');
  fs.writeFileSync(path.join(repo, '.envrc'), 'export SECRET_RC=1\n');
  fs.writeFileSync(path.join(repo, '.env.example'), 'EXAMPLE=1\n');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'build/\n');
  fs.writeFileSync(path.join(repo, 'ok.txt'), 'OK\n');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'OUTSIDE\n');
  fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(repo, 'l-out'));
  fs.symlinkSync(path.join(repo, '.git', 'config'), path.join(repo, 'l-git'));
  fs.symlinkSync(path.join(repo, '.env'), path.join(repo, 'l-env'));
  fs.symlinkSync(path.join(repo, 'ok.txt'), path.join(repo, 'l-ok'));
  fs.symlinkSync(path.join(dir, 'nope'), path.join(repo, 'l-broken'));
  return repo;
}

test('read_files: symlink ra ngoài / vào .git / tới .env bị chặn; .envrc bị chặn; file mẫu và .gitignore đọc được', async (t) => {
  const repo = repoWithLinks();
  const p = await mockChat((j, n) => (n === 1 ? { tool_calls: [call('a', 'read_files', { paths: ['l-out', 'l-git', 'l-env', 'l-broken', '.envrc', '.ENVRC', '.env.local', '.env.example', '.gitignore', 'l-ok'] })] } : { content: 'xong' }));
  t.after(p.close);
  const res = await runAgent(p.conn, repo, { canWrite: false });
  assert.equal(res.code, 0, res.output);
  const out = outputs(p.log[1])[0];
  const sec = Object.fromEntries(out.split(/\n\n(?==== )/).map((s) => [s.split('\n')[0].replace(/=== | ===/g, ''), s]));
  for (const k of ['l-out', 'l-git', 'l-env', 'l-broken', '.envrc', '.ENVRC', '.env.local']) assert.match(sec[k], /Lỗi: /, k);
  assert.match(sec['l-out'], /ra ngoài/);
  assert.match(sec['.envrc'], /bí mật/);
  assert.match(sec['.env.example'], /EXAMPLE=1/);
  assert.match(sec['.gitignore'], /build\//);
  assert.match(sec['l-ok'], /^OK/m);
  assert.doesNotMatch(out, /OUTSIDE|GITCONFIG|SECRET_ENV|SECRET_RC/);
});

test('ghi/xoá: không sửa được .envrc hay file qua symlink ra ngoài', async (t) => {
  const repo = repoWithLinks();
  const p = await mockChat((j, n) => (n === 1 ? { tool_calls: [
    call('w1', 'write_file', { path: '.envrc', content: 'x' }),
    call('w2', 'write_file', { path: 'l-out', content: 'PWN' }),
    call('w3', 'delete_file', { path: 'l-env' }),
    call('w4', 'edit_file', { path: '.env.production', old_text: 'a', new_text: 'b' }),
  ] } : { content: 'xong' }));
  t.after(p.close);
  await runAgent(p.conn, repo);
  for (const o of outputs(p.log[1])) assert.match(o, /^Lỗi: /);
  assert.equal(fs.readFileSync(path.join(repo, '.envrc'), 'utf8'), 'export SECRET_RC=1\n');
  assert.equal(fs.readFileSync(path.join(path.dirname(repo), 'outside.txt'), 'utf8'), 'OUTSIDE\n');
  assert.ok(fs.existsSync(path.join(repo, '.env')));
});

test('read_files: trần cứng cho cả chuỗi trả về (tiêu đề + lỗi), schema có maxItems/maxLength, đường dẫn quá dài bị từ chối', async (t) => {
  const repo = repoWithLinks();
  const long = (i) => `${String(i).padStart(2, '0')}${'d'.repeat(3998)}`; // 20 đường dẫn 4000 ký tự không tồn tại
  const p = await mockChat((j, n) => (n === 1 ? { tool_calls: [
    call('a', 'read_files', { paths: Array.from({ length: 20 }, (_, i) => long(i)) }),
    call('b', 'read_file', { path: 'x'.repeat(5000) }),
  ] } : { content: 'xong' }));
  t.after(p.close);
  await runAgent(p.conn, repo, { canWrite: false });
  const spec = p.log[0].tools.find((x) => x.function.name === 'read_files').function.parameters.properties.paths;
  assert.equal(spec.maxItems, 20);
  assert.equal(spec.items.maxLength, 4096);
  const [batch, single] = outputs(p.log[1]);
  assert.ok(batch.length <= 30000, `tổng ${batch.length}`);
  assert.equal((batch.match(/^=== /gm) || []).length, 20);
  assert.match(single, /dài quá 4096/);
  assert.ok(single.length < 400, 'không lặp lại nguyên văn đường dẫn dài');
});

// ---------- SSE: lỗi giữa stream và ngắt kết nối ----------
async function anthropicMock(plan) {
  let posts = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"max_tokens":1000}'); }
      plan(++posts, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { conn: { id: 'k', provider: 'anthropic', name: 'm', key: 'sk-test-123456789', baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, posts: () => posts, close: () => new Promise((r) => server.close(r)) };
}
const ev = (o) => `data: ${JSON.stringify(o)}\n\n`;
const okStream = [
  ev({ type: 'message_start', message: { usage: { input_tokens: 5 } } }),
  ev({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'XONG' } }),
  ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
].join('');

test('SSE: event error có thể thử lại (overloaded) -> thử lại rồi xong; lỗi không thử lại -> dừng, không lộ key', async (t) => {
  const m = await anthropicMock((n, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (n === 1) return res.end(ev({ type: 'message_start', message: { usage: {} } }) + ev({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }));
    res.end(okStream);
  });
  t.after(m.close);
  const r = await runAgent(m.conn, repoWithLinks(), { canWrite: false });
  assert.equal(r.code, 0, r.output);
  assert.equal(m.posts(), 2);
  assert.match(r.output, /Thử lại/);

  const bad = await anthropicMock((n, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(ev({ type: 'error', error: { type: 'invalid_request_error', message: 'sai sk-test-123456789' } })); });
  t.after(bad.close);
  const r2 = await runAgent(bad.conn, repoWithLinks(), { canWrite: false });
  assert.equal(r2.code, 1);
  assert.equal(bad.posts(), 1);
  assert.doesNotMatch(r2.output, /sk-test-123456789/);
});

test('SSE: server ngắt kết nối giữa stream -> thử lại, không treo', async (t) => {
  const m = await anthropicMock((n, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (n === 1) { res.write(ev({ type: 'message_start', message: { usage: {} } })); return setTimeout(() => res.socket.destroy(), 20); }
    res.end(okStream);
  });
  t.after(m.close);
  const r = await runAgent(m.conn, repoWithLinks(), { canWrite: false, timeoutSec: 20 });
  assert.equal(r.code, 0, r.output);
  assert.equal(m.posts(), 2);
});

// ---------- v4.2 ----------
const { safeReason } = require('../orchestrator');

test('v4.2 R1: gọi thẳng performStep (không qua runStep) mà ném lỗi -> bước vẫn kết thúc; qua runStep không ghi lỗi hai lần', async () => {
  const o = orch(); // getConnection trả null -> executeStep ném "API key của bước này đã bị xoá"
  const run = { id: 'r', status: 'running', steps: [], models: {} };
  const s1 = o.addStep(run, 'coder', 'c', 'api:gone');
  await assert.rejects(o.performStep(run, s1, 'p'), /bị xoá/);
  assert.equal(s1.status, 'failed');
  assert.match(s1.output, /\[Lỗi\] API key/);
  assert.ok(s1.finishedAt);

  const s2 = o.addStep(run, 'coder', 'c', 'api:gone');
  await assert.rejects(o.runStep(run, s2, 'p'));
  assert.equal(s2.status, 'failed');
  assert.equal((s2.output.match(/\[Lỗi\]/g) || []).length, 1, 'chỉ một dòng lỗi');
  assert.equal(o.running, 0);

  const stopped = { id: 'r2', status: 'stopped', steps: [], models: {} };
  const s3 = o.addStep(stopped, 'coder', 'c', 'api:gone');
  await assert.rejects(o.performStep(stopped, s3, 'p'));
  assert.equal(s3.status, 'stopped');
});

test('v4.2 R2: safeReason bỏ key, token, đường dẫn tuyệt đối, URL; giữ thông báo thường; cắt ≤ 200 ký tự', () => {
  const cases = [
    ['HTTP 401: Incorrect API key provided: sk-proj-abcdEFGH1234567890abcdefXYZ', /sk-proj|abcdEFGH/],
    ['open /home/user/secret-repo/.env failed', /\/home|secret-repo|\.env/],
    ['cannot read C:\\Users\\me\\keys.txt', /Users|keys\.txt/],
    ['cannot read ~/.ssh/id_rsa', /\.ssh|id_rsa/],
    ['GET https://api.example.com/v1/x?token=abc123 failed', /example\.com|abc123/],
    ['Authorization: Bearer eyJhbGciOi.short', /eyJ/],
    ['password: hunter2 and x-api-key: k-123', /hunter2|k-123/],
  ];
  for (const [msg, leak] of cases) {
    const out = safeReason(new Error(msg));
    assert.doesNotMatch(out, leak, `${msg} -> ${out}`);
    assert.ok(out.length <= 200);
  }
  assert.equal(safeReason(new Error('API key của bước này đã bị xoá.')), 'API key của bước này đã bị xoá.');
  assert.equal(safeReason(Object.assign(new Error("ENOENT: open '/srv/x'"), { code: 'ENOENT' })), 'không tìm thấy file/thư mục');
  assert.ok(safeReason(new Error('x '.repeat(500))).length <= 200);
  assert.equal(safeReason(undefined), 'lỗi không rõ');
});

test('v4.2 R2: lỗi nhánh research chứa key/đường dẫn/URL -> prompt tổng hợp chỉ có bản đã làm sạch', async () => {
  const o = orch();
  let synth = '';
  const secret = 'sk-live-ZZZZ9999yyyyXXXX8888wwww';
  o.performStep = async (run, step, prompt) => {
    step.status = 'running';
    if (step.role === 'lead') {
      if (!run.todo) return { code: 0, stdout: '{"tasks":[{"title":"A","prompt":"a"},{"title":"B","prompt":"b"}]}' };
      synth = prompt;
      return { code: 0, stdout: 'BAO-CAO' };
    }
    if (step.title.endsWith('B')) throw new Error(`HTTP 401 key=${secret} at /home/op/.config/od/keys.json via https://proxy.local/x?sig=abc`);
    return { code: 0, stdout: 'KQ-A' };
  };
  const run = { id: 'run_s', channelId: 'd', kind: 'research', status: 'running', goal: 'q', notes: [], steps: [], agents: { planner: 'p', coder: 'c' }, researchRounds: 1, persona: '' };
  await o.startResearch(run);
  assert.equal(run.status, 'done');
  assert.match(synth, /Các nhánh bị lỗi.*B \(/);
  assert.doesNotMatch(synth, /ZZZZ9999|\/home\/op|keys\.json|proxy\.local|sig=abc/);
});

test('v4.2 R14: giới hạn đường dẫn tính theo byte UTF-8 (ASCII và Unicode nhiều byte); schema của mọi công cụ file có maxLength', async (t) => {
  const repo = repoWithLinks();
  const paths = {
    ascii4096: 'a'.repeat(4096), ascii4097: 'a'.repeat(4097),
    e2048: 'é'.repeat(2048), e2049: 'é'.repeat(2049), // 2 byte mỗi ký tự
    emoji1025: '😀'.repeat(1025), // 4 byte, 2 đơn vị UTF-16: 2050 "ký tự" JS nhưng 4100 byte
  };
  const names = Object.keys(paths);
  const p = await mockChat((j, n) => (n === 1 ? { tool_calls: names.map((k) => call(k, 'read_file', { path: paths[k] })) } : { content: 'xong' }));
  t.after(p.close);
  await runAgent(p.conn, repo, { canWrite: true });
  const out = Object.fromEntries(p.log[1].messages.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m.content]));
  for (const k of ['ascii4097', 'e2049', 'emoji1025']) assert.match(out[k], /dài quá 4096 byte/, k);
  for (const k of ['ascii4096', 'e2048']) assert.doesNotMatch(out[k], /dài quá/, k);
  for (const name of ['read_file', 'write_file', 'edit_file', 'delete_file']) {
    const spec = p.log[0].tools.find((x) => x.function.name === name).function.parameters.properties.path;
    assert.equal(spec.maxLength, 4096, name);
  }
  assert.equal(p.log[0].tools.find((x) => x.function.name === 'read_files').function.parameters.properties.paths.items.maxLength, 4096);
});

// ---------- v4.3 ----------
const { scrubSecrets } = require('../redact');
const SECRETS = {
  urlCred: 'https://bot:ghp_AAAABBBBCCCCDDDDEEEEFFFF1111@github.com/o/r.git',
  query: 'GET https://api.example.com/v1/x?access_token=tok123&page=2',
  bearer: 'Authorization: Bearer abc.def.ghi',
  labeled: 'password=hunter2 secret: s3cr3t',
  openai: 'Incorrect API key provided: sk-proj-abcdEFGH1234567890abcdefXYZ',
  aws: 'creds AKIAABCDEFGHIJKLMNOP leaked',
  jwt: 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
};
const LEAKS = /ghp_AAAA|tok123|abc\.def|hunter2|s3cr3t|sk-proj|AKIAABCD|eyJhbGci/;

test('v4.3 R2b: scrubSecrets bỏ bí mật nhưng giữ đường dẫn, host, SHA, số dòng, thông báo thường', () => {
  for (const [k, v] of Object.entries(SECRETS)) assert.doesNotMatch(scrubSecrets(v), LEAKS, k);
  assert.equal(scrubSecrets(SECRETS.urlCred), 'https://***@github.com/o/r.git');
  assert.match(scrubSecrets(SECRETS.query), /api\.example\.com\/v1\/x\?access_token=\*\*\*&page=2/);
  const debug = 'Error: Cannot find module /srv/app/lib/x.js at line 42 (commit 4b825dc642cb6eb9a060e54bf8d69288fbee4904)';
  assert.equal(scrubSecrets(debug), debug, 'không mất thông tin debug');
  assert.equal(scrubSecrets('Duplicate key: name'), 'Duplicate key: name');
  assert.equal(scrubSecrets(undefined), '');
});

test('v4.3 R2b: lỗi bước, summary/thông báo của run và log test gửi cho Fixer đều đã làm sạch; log server chỉ giữ bản đã lọc (đổi ở v4.6)', async (t) => {
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' '));
  t.after(() => { console.error = orig; });
  const notes = [];
  const o = new Orchestrator({
    agents: [], readMemory: () => '', appendMemory() {}, onRunUpdate() {}, onStepOutput() {}, onNotify: (run, text) => notes.push(text),
    onAnswer() {}, getConnection: () => null, budgetLeft: () => Infinity, addUsage() {},
  });
  // 1) Lỗi bất ngờ của bước
  o.executeStep = async (run, step) => { step.status = 'running'; throw new Error(`push failed ${SECRETS.urlCred} in /srv/repo/a.js`); };
  const run = { id: 'r', status: 'running', steps: [], models: {} };
  const step = o.addStep(run, 'coder', 'c', 'shell');
  await assert.rejects(o.performStep(run, step, ''));
  assert.doesNotMatch(step.output, LEAKS);
  assert.match(step.output, /\/srv\/repo\/a\.js/, 'giữ đường dẫn để debug');
  // v4.6 (F1 AC3): log server không còn giữ secret thô; vẫn có đường dẫn để debug. Bản gốc chỉ ở data/state.json.
  assert.ok(logged.some((l) => l.includes('/srv/repo/a.js')), 'log server vẫn có thông tin debug');
  assert.ok(!logged.some((l) => l.includes('ghp_AAAA')), 'log server không chứa secret thô');
  // 2) failRun: summary + thông báo
  o.failRun(run, `Bước lỗi: ${SECRETS.openai} ${SECRETS.bearer}`);
  assert.doesNotMatch(run.summary, LEAKS);
  assert.doesNotMatch(notes.at(-1), LEAKS);
  // 3) Log test -> prompt của Fixer
  const prompts = [];
  o.runStep = async (r, s, prompt = '') => {
    if (s.role === 'fixer') { prompts.push(prompt); return { code: 0, output: '' }; }
    return { code: 1, output: `FAIL test/a.test.js:12\nenv OPENAI_API_KEY=${SECRETS.openai.split(': ')[1]}\n${SECRETS.jwt}` };
  };
  const r2 = { id: 'r2', status: 'running', steps: [], testCmd: 'npm test', maxRetries: 1, workCwd: os.tmpdir(), agents: { coder: 'mock' }, goal: 'g' };
  assert.equal(await o.testAndFix(r2), false);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /FAIL test\/a\.test\.js:12/, 'giữ vị trí lỗi cho Fixer');
  assert.doesNotMatch(prompts[0], LEAKS);
});

// ---------- R25: search ----------
function naiveSearch(root, rel, needle) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  if (text.includes('\0') || !text.includes(needle)) return [];
  const out = [];
  text.split('\n').forEach((line, i) => { if (line.includes(needle)) out.push(`${rel}:${i + 1}: ${line.trim().slice(0, 200)}`); });
  return out;
}
async function searchVia(repo, args, extra = {}) {
  const p = await mockChat((j, n) => (n === 1 ? { tool_calls: [call('s', 'search', args)] } : { content: 'xong' }));
  try {
    await runAgent(p.conn, repo, { canWrite: false, ...extra });
    return outputs(p.log[1])[0];
  } finally { await p.close(); }
}

test('v4.3 R25: search theo luồng cho kết quả giống hệt cách cũ (khớp vắt qua ranh giới khối, UTF-8 nhiều byte bị cắt, CRLF, dòng cuối không xuống dòng)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-search-'));
  const CH = 64 * 1024;
  // Đặt "KIM" và ký tự nhiều byte ngay ranh giới 64 KB.
  const parts = ['a'.repeat(CH - 2) + 'KIM tiêu đề\r\n', 'x'.repeat(CH - 1) + 'é KIM\n', 'trong dòng KIM 😀😀\n'.repeat(5000), 'cuối KIM không xuống dòng'];
  fs.writeFileSync(path.join(dir, 'big.txt'), parts.join(''));
  fs.writeFileSync(path.join(dir, 'small.txt'), 'không\nKIM ở đây\n');
  fs.writeFileSync(path.join(dir, 'long.txt'), `${' '.repeat(70000)}abc KIM ${'q'.repeat(150000)}\n${' '.repeat(100)}KIM ngắn${' '.repeat(90000)}\n   \t KIM\r\nKI\nM\n`);
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.concat([Buffer.from('KIM\n'), Buffer.alloc(CH * 2), Buffer.from([0]), Buffer.from('KIM\n')]));
  const expected = ['big.txt', 'bin.dat', 'long.txt', 'small.txt'].flatMap((f) => naiveSearch(dir, f, 'KIM'));
  // Tìm toàn bộ bằng cách đọc lần lượt các trang
  let all = [];
  for (let offset = 1, guard = 0; guard < 50; guard++) {
    const out = await searchVia(dir, { text: 'KIM', offset });
    const more = out.match(/\[Còn \d+ kết quả; gọi lại với offset=(\d+)\]$/);
    all = all.concat(out.replace(/\n?\[Còn .*$/, '').split('\n').filter(Boolean));
    if (!more) break;
    offset = Number(more[1]);
  }
  assert.ok(expected.length > 5000);
  assert.deepEqual(all, expected);
});

test('v4.3 R25: không đọc cả file vào RAM; file không đọc được không làm hỏng cả lần tìm', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-search-'));
  fs.writeFileSync(path.join(dir, 'huge.log'), Buffer.alloc(40 * 1024 * 1024, 'z'.charCodeAt(0))); // một dòng 40 MB
  fs.appendFileSync(path.join(dir, 'huge.log'), '\nKIM cuối file\n');
  fs.writeFileSync(path.join(dir, 'locked.txt'), 'KIM bị khoá\n');
  fs.writeFileSync(path.join(dir, 'ok.txt'), 'KIM ok\n');
  const realRead = fs.readFileSync;
  const realOpen = fs.openSync;
  let readWhole = 0;
  fs.readFileSync = function (f, ...rest) { if (String(f).endsWith('huge.log')) readWhole++; return realRead.call(this, f, ...rest); };
  fs.openSync = function (f, ...rest) { if (String(f).endsWith('locked.txt')) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); return realOpen.call(this, f, ...rest); };
  t.after(() => { fs.readFileSync = realRead; fs.openSync = realOpen; });
  global.gc?.();
  const before = process.memoryUsage().rss;
  const out = await searchVia(dir, { text: 'KIM' });
  const grew = process.memoryUsage().rss - before;
  assert.equal(readWhole, 0, 'không gọi readFileSync trên file lớn');
  assert.match(out, /huge\.log:2: KIM cuối file/);
  assert.match(out, /ok\.txt:1: KIM ok/);
  assert.match(out, /Không đọc được 1 file: locked\.txt/);
  assert.ok(grew < 20 * 1024 * 1024, `RSS tăng ${grew} byte (file 40 MB, một dòng)`);
});

test('v4.3 R25: giới hạn tuỳ chọn OPENDUET_SEARCH_MAX_FILE_BYTES — mặc định tắt; bật thì bỏ qua file lớn và báo tên; giá trị sai thì không khởi động', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-search-'));
  fs.writeFileSync(path.join(dir, 'big.txt'), `${'y'.repeat(5000)}\nKIM lớn\n`);
  fs.writeFileSync(path.join(dir, 'small.txt'), 'KIM nhỏ\n');
  const off = await searchVia(dir, { text: 'KIM' });
  assert.match(off, /big\.txt:2/);
  assert.doesNotMatch(off, /Bỏ qua/);
  const on = await searchVia(dir, { text: 'KIM' }, { searchMaxFileBytes: 1000 });
  assert.doesNotMatch(on, /big\.txt:2/);
  assert.match(on, /small\.txt:1: KIM nhỏ/);
  assert.match(on, /Bỏ qua 1 file lớn hơn 1000 byte: big\.txt/);
  for (const v of ['0', '-1', '1.5', 'abc']) {
    const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(ROOT, 'api-agent.js'))})`], { env: { PATH: process.env.PATH, OPENDUET_SANDBOX: 'off', OPENDUET_SEARCH_MAX_FILE_BYTES: v }, encoding: 'utf8' });
    assert.notEqual(r.status, 0, v);
    assert.match(r.stderr, /OPENDUET_SEARCH_MAX_FILE_BYTES=.*không hợp lệ/);
  }
});

// ---------- v4.4 ----------
test('v4.4 F2: scrubSecrets nhận thêm client_secret, refresh_token, id_token, x-auth-token, private_key... trong query, header, JSON, biến môi trường, lỗi', () => {
  const cases = {
    query: 'redirect https://app.example.com/cb?code=oac123&state=ok&client_secret=cs999&refresh_token=rt777',
    header: 'X-Auth-Token: xat-555\nX-Api-Key: xak-444\nCookie: sid=s3ss; theme=dark\nAuthorization: Basic dXNlcjpwYXNz',
    json: '{"client_secret": "cs-AAA", "refresh_token":"rt-BBB", "id_token": "it.CCC", "access_token": "at-DDD", "private_key": "pk-EEE", "clientSecret":"cs-FFF"}',
    env: 'export AWS_SECRET_ACCESS_KEY=wJalrXUtn GITHUB_TOKEN=gh-111 DB_PASSWORD="pw-222" STRIPE_API_KEY=sk_test_333',
    yaml: 'session_token: st-666\nsecret-key = sk-777x\nrefresh-token: rt-888',
    pem: 'key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nabc\n-----END RSA PRIVATE KEY-----\ndone',
    pemCut: 'log tail -----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA',
    error: 'Error: invalid_grant (client_secret=cs-err9) for https://bot:pass9@git.example.com/r.git',
  };
  const leak = /oac123|cs999|rt777|xat-555|xak-444|s3ss|dXNlcjpwYXNz|cs-AAA|rt-BBB|it\.CCC|at-DDD|pk-EEE|cs-FFF|wJalrXUtn|gh-111|pw-222|sk_test_333|st-666|sk-777x|rt-888|MIIEowIBAAKCAQEA|b3BlbnNzaC1rZXktdjEAAAAA|cs-err9|pass9/;
  for (const [k, v] of Object.entries(cases)) {
    assert.doesNotMatch(scrubSecrets(v), leak, k);
    assert.doesNotMatch(safeReason(new Error(v)), leak, `safeReason ${k}`);
  }
  assert.match(scrubSecrets(cases.query), /state=ok/, 'giữ tham số thường');
  assert.match(scrubSecrets(cases.header), /theme|Cookie: \*\*\*/);
  assert.match(scrubSecrets(cases.pem), /done$/, 'giữ phần sau khoá');
  for (const keep of ['Duplicate key: name', 'max_tokens: 1000 tokens used', 'auth: failed for user bob', 'pwd: /home/bob/repo', 'Error at /srv/a.js:12 commit 4b825dc642cb6eb9a060e54bf8d69288fbee4904', 'secretary said hi']) {
    assert.equal(scrubSecrets(keep), keep, keep);
  }
});

const ITER_PAGE = 30000;
function oldPage(text, offset, unit) { // y nguyên page() của v4.3, làm chuẩn so sánh
  const lines = text.split('\n');
  const from = Math.max(1, Math.trunc(Number(offset)) || 1);
  let size = 0;
  let i = from - 1;
  while (i < lines.length && (size === 0 || size + lines[i].length < ITER_PAGE)) size += lines[i++].length + 1;
  const body = lines.slice(from - 1, i).join('\n').slice(0, ITER_PAGE);
  return i < lines.length ? `${body}\n[Còn ${lines.length - i} ${unit}; gọi lại với offset=${i + 1}]` : body;
}

test('v4.4 F3: phân trang khi quét cho kết quả giống hệt cách cũ ở mọi offset (200 000 kết quả, nhiều file, có file nhị phân bị huỷ)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-page-'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'KIM a\n'.repeat(120000));
  fs.writeFileSync(path.join(dir, 'b.bin'), Buffer.concat([Buffer.from('KIM b\n'.repeat(50000)), Buffer.from([0])]));
  fs.writeFileSync(path.join(dir, 'c.txt'), `${'x'.repeat(250)} KIM dài\n`.repeat(80000));
  const hits = [];
  for (const f of ['a.txt', 'c.txt']) {
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').forEach((line, i) => { if (line.includes('KIM')) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 200)}`); });
  }
  const text = hits.join('\n');
  for (const offset of [undefined, 1, 2, 5000, 119999, 120000, 120001, 150000, 199999, 200000, 200001, 999999]) {
    assert.equal(await searchVia(dir, { text: 'KIM', offset }), oldPage(text, offset, 'kết quả') || '(không tìm thấy)', `offset ${offset}`);
  }
});

test('v4.4 F3: 2 000 000 kết quả khớp chạy được với heap giới hạn 64 MB (cách cũ giữ mọi kết quả sẽ hết bộ nhớ)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-mem-'));
  fs.writeFileSync(path.join(dir, 'big.txt'), 'KIM\n'.repeat(2000000));
  const script = `
    const http = require('http');
    const { runApiAgent } = require(${JSON.stringify(path.join(ROOT, 'api-agent.js'))});
    const offset = Number(process.argv[1]);
    let n = 0, out = '';
    const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      n++; if (n === 2) out = JSON.parse(b).messages.filter((m) => m.role === 'tool')[0].content;
      const message = n === 1 ? { role: 'assistant', content: '', tool_calls: [{ id: 's', type: 'function', function: { name: 'search', arguments: JSON.stringify({ text: 'KIM', offset }) } }] } : { role: 'assistant', content: 'xong' };
      res.end(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }], usage: {} }));
    }); }).listen(0, '127.0.0.1', async () => {
      const r = await runApiAgent({ conn: { provider: 'ollama', name: 'm', key: '', baseUrl: 'http://127.0.0.1:' + srv.address().port + '/v1' }, model: 'm', prompt: 'p', cwd: ${JSON.stringify(dir)}, canWrite: false, web: false, maxTurns: 3, timeoutSec: 0, onChunk() {}, registerStop: () => () => {} });
      const lines = out.split('\\n');
      console.log(JSON.stringify({ code: r.code, first: lines[0], last: lines.at(-1), count: lines.length, len: out.length, heapMB: Math.round(process.memoryUsage().heapUsed / 1048576) }));
      srv.close();
    });`;
  const run = (offset) => {
    const r = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', script, String(offset)], { env: { PATH: process.env.PATH, OPENDUET_SANDBOX: 'off' }, encoding: 'utf8', timeout: 240000 });
    assert.equal(r.status, 0, `offset ${offset}: ${r.stderr.slice(-500)}`);
    return JSON.parse(r.stdout);
  };
  const first = run(1);
  assert.equal(first.code, 0);
  assert.equal(first.first, 'big.txt:1: KIM');
  const shown = first.count - 1;
  assert.equal(first.last, `[Còn ${2000000 - shown} kết quả; gọi lại với offset=${shown + 1}]`);
  assert.ok(first.len <= 30100);
  const mid = run(1500000);
  assert.equal(mid.first, 'big.txt:1500000: KIM');
  const end = run(1999999);
  assert.equal(end.first, 'big.txt:1999999: KIM');
  assert.equal(end.last, 'big.txt:2000000: KIM', 'trang cuối không có "Còn"');
  REPORT_V44.memory = { matches: 2000000, heapLimitMB: 64, pages: { first, mid, end } };
});

test('v4.4 F3: danh sách file bị bỏ qua chỉ giữ 10 tên đầu và tổng số', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-skip-'));
  for (let i = 0; i < 15; i++) fs.writeFileSync(path.join(dir, `f${String(i).padStart(2, '0')}.txt`), 'KIM\n');
  const realOpen = fs.openSync;
  fs.openSync = function (f, ...rest) { if (/f\d\d\.txt$/.test(String(f))) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return realOpen.call(this, f, ...rest); };
  t.after(() => { fs.openSync = realOpen; });
  const out = await searchVia(dir, { text: 'KIM' });
  assert.match(out, /\[Không đọc được 15 file: f00\.txt, f01\.txt, f02\.txt, f03\.txt, f04\.txt, f05\.txt, f06\.txt, f07\.txt, f08\.txt, f09\.txt, …\]/);
  assert.match(out, /^\(không tìm thấy\)/);
});

const REPORT_V44 = {};
test.after(() => { if (process.env.OPENDUET_V44_REPORT) fs.writeFileSync(process.env.OPENDUET_V44_REPORT, JSON.stringify(REPORT_V44, null, 2)); });

// ---------- v4.5 ----------
test('v4.5 F2: giá trị secret trong nháy (nhiều từ, escape, nháy bên trong, JSON/YAML, JSON mã hoá hai lần) được che trọn, không che cả dòng', () => {
  const cases = [
    ['CLIENT_SECRET="my secret phrase 123" next=1', 'CLIENT_SECRET="***" next=1'],
    ["DB_PASSWORD='correct horse battery staple' ok", "DB_PASSWORD='***' ok"],
    ['{"client_secret": "my secret phrase", "name": "app one"}', '{"client_secret": "***", "name": "app one"}'],
    ['{"refresh_token":"r t x","id_token" : "i d","user":"bob smith"}', '{"refresh_token":"***","id_token" : "***","user":"bob smith"}'],
    ['password: "two words here"\nhost: db one', 'password: "***"\nhost: db one'],
    ["  api_key: 'plain words'\n  region: eu west", "  api_key: '***'\n  region: eu west"],
    ['  api_key: plain words here # chú thích\n  port: 5432', '  api_key: *** # chú thích\n  port: 5432'],
    ['- token: abc def ghi', '- token: ***'],
    ['password="a \\"quoted\\" pass word" user=bob', 'password="***" user=bob'],
    ["secret='it\\'s my secret' tail", "secret='***' tail"],
    ['secret="it\'s a secret" tail', 'secret="***" tail'],
    ['"{\\"client_secret\\":\\"x y z\\",\\"id\\":1}"', '"{\\"client_secret\\":\\"***\\",\\"id\\":1}"'],
    ['x-auth-token: \'a b c\' then', "x-auth-token: '***' then"],
    ['private_key="-----multi word key-----" end', 'private_key="***" end'],
    ['password="unterminated long value', 'password="***'],
    ['login failed, password: hunter2 for user bob', 'login failed, password: *** for user bob'],
  ];
  for (const [input, want] of cases) assert.equal(scrubSecrets(input), want, input);
  const words = /my secret phrase|correct horse|two words|plain words|abc def|quoted|it.s|x y z|a b c|multi word|unterminated|hunter2/;
  for (const [input] of cases) assert.doesNotMatch(safeReason(new Error(input)), words, `safeReason: ${input}`);
  for (const keep of ['Duplicate key: name', 'max_tokens: 1000', 'auth: failed for user bob', 'note: "two words"']) assert.equal(scrubSecrets(keep), keep);
});

test('v4.5 N1: playwright được ghim đúng 1.61.1 (bản cuối chạy được Node 18) trong package.json, package-lock và install:browser', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.optionalDependencies?.playwright, '1.61.1', 'ghim chính xác, không ^ hay ~');
  assert.equal(pkg.dependencies?.playwright, undefined);
  assert.equal(pkg.engines.node, '>=18.0.0', 'vẫn hỗ trợ Node 18');
  assert.equal(lock.packages['']?.optionalDependencies?.playwright, '1.61.1');
  for (const name of ['playwright', 'playwright-core']) {
    const e = lock.packages[`node_modules/${name}`];
    assert.equal(e?.version, '1.61.1', name);
    assert.match(e.integrity, /^sha512-/, `${name} có integrity`);
    assert.equal(e.resolved, `https://registry.npmjs.org/${name}/-/${name}-1.61.1.tgz`);
  }
  const script = pkg.scripts['install:browser'];
  assert.match(script, /^npm ci\b/, 'cài đúng theo lockfile');
  assert.match(script, /&& playwright install chromium$/, 'dùng playwright cục bộ đã ghim');
  assert.doesNotMatch(script, /npm install playwright|npx playwright|@latest/, 'không kéo bản mới nhất');
});

// ---------- v4.6 ----------
const REPORT_V46 = {};
test.after(() => { if (process.env.OPENDUET_V46_REPORT) fs.writeFileSync(process.env.OPENDUET_V46_REPORT, JSON.stringify(REPORT_V46, null, 2)); });

test('v4.6 F2: ma trận khoá × định dạng (key=value, nháy có dấu cách, escape, JSON, YAML, JSON mã hoá hai lần, header, query, bị cắt)', () => {
  const keys = ['password', 'passwd', 'secret', 'token', 'api_key', 'access_token', 'client_secret', 'refresh_token', 'id_token', 'x-auth-token', 'private_key'];
  const V = 'S3cr3t-v4lue';
  for (const k of keys) {
    const forms = [
      `${k}=${V} tail=ok`,
      `${k}: ${V}`,
      `${k}="${V} two words" tail=ok`,
      `${k}='${V} two words' tail=ok`,
      `${k}="${V} \\"esc\\" more" tail=ok`,
      `{"${k}": "${V} with space", "keep": "visible"}`,
      `"{\\"${k}\\":\\"${V} x\\",\\"keep\\":1}"`,
      `  ${k}: "${V} quoted"\n  keep: visible`,
      `  ${k}: ${V} plain words # note\n  keep: visible`,
      `${k}="${V} truncated never closed`,
      `GET /cb?${k}=${V}&keep=visible`,
    ];
    for (const f of forms) {
      const out = scrubSecrets(f);
      assert.doesNotMatch(out, /S3cr3t|two words|esc|with space|quoted|plain words|truncated/, `${k} :: ${f} -> ${out}`);
      if (/keep|tail/.test(f)) assert.match(out, /keep|tail=ok/, `giữ phần không nhạy cảm: ${f} -> ${out}`);
    }
  }
  // khoá riêng PEM (đủ và bị cắt)
  for (const t of ['RSA ', 'EC ', 'OPENSSH ', 'ENCRYPTED ', '']) {
    assert.doesNotMatch(scrubSecrets(`-----BEGIN ${t}PRIVATE KEY-----\nAAAAbbbbCCCC\n-----END ${t}PRIVATE KEY-----\nafter`), /AAAAbbbbCCCC/);
    assert.doesNotMatch(scrubSecrets(`x -----BEGIN ${t}PRIVATE KEY-----\nAAAAbbbbCCCC`), /AAAAbbbbCCCC/);
  }
});

test('v4.6 F2: YAML block scalar | |- |+ > >- >+ (và chỉ số thụt) che cả nội dung khối, giữ trường khác', () => {
  assert.equal(scrubSecrets('database:\n  password: |\n    secret-line-one\n    secret-line-two\n  username: appuser\n  host: db.internal'),
    'database:\n  password: [REDACTED]\n  username: appuser\n  host: db.internal', 'ví dụ trong yêu cầu');
  for (const ind of ['|', '|-', '|+', '>', '>-', '>+', '|2', '>2-', '|+2', '| # chú thích']) {
    const yml = `app:\n  db:\n    client_secret: ${ind}\n      L1-secret\n\n      L2-secret\n    user: bob\n  name: demo\n`;
    const out = scrubSecrets(yml);
    assert.doesNotMatch(out, /L1-secret|L2-secret/, ind);
    assert.match(out, /client_secret: \[REDACTED\]\n    user: bob\n  name: demo\n$/, `${ind} -> ${JSON.stringify(out)}`);
  }
});

test('v4.6 F2: YAML nhiều khối, thụt nhiều cấp, khối rỗng, dòng trống, danh sách, bị cắt giữa khối, CRLF', () => {
  const yml = [
    'top:', '  a:', '    b:', '      token: >-', '        T1-secret', '        T2-secret', '      keep1: x',
    '  password: |', '  keep2: y', // khối rỗng
    '- private_key: |', '    K1-secret', '  user: bob', // trong danh sách: user là trường cùng mục
    'refresh_token: |+', '  R1-secret', '', '', 'keep3: z',
  ].join('\n');
  const out = scrubSecrets(yml);
  assert.doesNotMatch(out, /T1-secret|T2-secret|K1-secret|R1-secret/);
  for (const k of ['keep1: x', 'keep2: y', '  user: bob', 'keep3: z']) assert.ok(out.includes(k), k);
  assert.match(out, /refresh_token: \[REDACTED\]\n\n\nkeep3: z/, 'giữ dòng trống cuối khối');
  assert.doesNotMatch(scrubSecrets('cfg:\n  secret: |\n    C1-secret\n    C2-sec'), /C1-secret|C2-sec/, 'bị cắt giữa khối');
  assert.doesNotMatch(scrubSecrets('password: |\r\n  W1-secret\r\nuser: a\r\n'), /W1-secret/, 'CRLF');
  assert.match(scrubSecrets('password: |\r\n  W1-secret\r\nuser: a\r\n'), /user: a\r\n$/);
});

test('v4.6 F2: giá trị YAML có nháy nhiều dòng, nháy không đóng, giá trị thường nhiều dòng (an toàn: che rộng hơn trong khối thụt)', () => {
  const out = scrubSecrets('client_secret: "line one\n  line two" # c\nx: 1\npassword: "never closed\n  more secret\nnext: 2\nsecret: plain start\n  continued secret\nok: yes\ntoken:\n  nested-secret\nz: 1');
  assert.doesNotMatch(out, /line one|line two|never closed|more secret|plain start|continued secret|nested-secret/);
  for (const k of ['x: 1', 'next: 2', 'ok: yes', 'z: 1', '# c']) assert.ok(out.includes(k), k);
  assert.equal(scrubSecrets('note: |\n  not a secret\nkeep: 1'), 'note: |\n  not a secret\nkeep: 1', 'khoá không nhạy cảm giữ nguyên');
});

test('v4.6 F2: stress (không có catastrophic backtracking; không lộ secret)', () => {
  const cases = {
    'rất dài, không secret (5 MB)': 'x'.repeat(5e6),
    'nháy không đóng + escape lặp (400 KB)': `password="${'a\\'.repeat(200000)}`,
    'nháy kép lặp (200 KB)': `token: ${'"'.repeat(200000)}`,
    'nhiều khoảng trắng và # (400 KB)': `password: ${'a '.repeat(100000)}${' #'.repeat(100000)}`,
    'JSON mã hoá hai lần bị cắt (400 KB)': `"{\\"client_secret\\":\\"${'y '.repeat(200000)}`,
    'YAML block scalar rất dài (≈12 MB, 200k dòng)': `cfg:\n  private_key: |\n${'    BLOCKSECRETLINE-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n'.repeat(200000)}  keep: 1`,
    'nhiều secret liên tiếp (50k cặp)': 'password=x1 token="a b" '.repeat(50000),
    'nhiều dòng YAML nhạy cảm (100k dòng)': 'secret: |\n  s\nk: v\n'.repeat(33000),
  };
  REPORT_V46.stress = [];
  for (const [name, input] of Object.entries(cases)) {
    global.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = process.hrtime.bigint();
    const out = scrubSecrets(input);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const heapMB = Math.round((process.memoryUsage().heapUsed - heap0) / 1048576);
    REPORT_V46.stress.push({ name, inputBytes: Buffer.byteLength(input), ms: Math.round(ms), heapDeltaMB: heapMB, outputBytes: Buffer.byteLength(out) });
    assert.ok(ms < 3000, `${name}: ${ms} ms`);
    assert.doesNotMatch(out.slice(0, 2e6), /BLOCKSECRETLINE|x1 |"a b"/, name);
  }
});

test('v4.6 5.2: read_file / read_files đọc theo luồng cho kết quả giống hệt cách cũ (UTF-8 nhiều byte ở ranh giới khối, dòng dài hơn PAGE, CRLF, rỗng, nhị phân)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-read-'));
  const CH = 64 * 1024;
  const files = {
    'mb.txt': 'a'.repeat(CH - 1) + 'é😀 dòng một\r\n' + 'ngắn\n'.repeat(9000) + 'cuối không xuống dòng',
    'long.txt': `${'L'.repeat(70000)}\nsau\n${'M'.repeat(40000)}\n`,
    'empty.txt': '',
    'nl.txt': '\n\n\n',
  };
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  fs.writeFileSync(path.join(dir, 'late.bin'), Buffer.concat([Buffer.from('chữ\n'.repeat(40000)), Buffer.from([0])]));
  const oldRead = (text, offset) => oldPage(text, offset, 'dòng') || '(file trống)';
  const p = await mockChat((j, n) => (n === 1 ? { tool_calls: [
    ...Object.keys(files).flatMap((f) => [undefined, 2, 4500, 9002, 99999].map((o, i) => call(`${f}#${i}`, 'read_file', { path: f, offset: o }))),
    call('bin', 'read_file', { path: 'late.bin' }),
    call('batch', 'read_files', { paths: ['mb.txt', 'long.txt', 'empty.txt', 'late.bin'] }),
  ] } : { content: 'xong' }));
  try {
    await runAgent(p.conn, dir, { canWrite: false });
    const out = Object.fromEntries(p.log[1].messages.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m.content]));
    for (const [f, c] of Object.entries(files)) [undefined, 2, 4500, 9002, 99999].forEach((o, i) => assert.equal(out[`${f}#${i}`], oldRead(c, o), `${f} offset ${o}`));
    assert.equal(out.bin, 'Lỗi: Đây là file nhị phân.');
    const budget = Math.floor(30000 / 4);
    const oldHead = (t) => (t.length > budget ? `${t.slice(0, budget)}\n[Bị cắt ở ${budget}/${t.length} ký tự; đọc tiếp bằng read_file với offset]` : (t || '(file trống)'));
    assert.equal(out.batch, [`=== mb.txt ===\n${oldHead(files['mb.txt'])}`, `=== long.txt ===\n${oldHead(files['long.txt'])}`, '=== empty.txt ===\n(file trống)', '=== late.bin ===\nLỗi: Đây là file nhị phân.'].join('\n\n'));
  } finally { await p.close(); }
});

test('v4.6 5.2: read_file và read_files trên file 60 MB một dòng chạy được với heap giới hạn 64 MB', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-readmem-'));
  fs.writeFileSync(path.join(dir, 'huge.log'), Buffer.alloc(60 * 1024 * 1024, 'q'.charCodeAt(0)));
  const script = `
    const http = require('http');
    const { runApiAgent } = require(${JSON.stringify(path.join(ROOT, 'api-agent.js'))});
    let n = 0; const outs = [];
    const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
      n++; if (n === 2) for (const m of JSON.parse(b).messages) if (m.role === 'tool') outs.push(m.content.length + ':' + m.content.slice(-90));
      const calls = [{ id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"huge.log"}' } }, { id: 'b', type: 'function', function: { name: 'read_files', arguments: '{"paths":["huge.log"]}' } }];
      res.end(JSON.stringify({ choices: [{ message: n === 1 ? { role: 'assistant', content: '', tool_calls: calls } : { role: 'assistant', content: 'xong' }, finish_reason: 'stop' }], usage: {} }));
    }); }).listen(0, '127.0.0.1', async () => {
      const r = await runApiAgent({ conn: { provider: 'ollama', name: 'm', key: '', baseUrl: 'http://127.0.0.1:' + srv.address().port + '/v1' }, model: 'm', prompt: 'p', cwd: ${JSON.stringify(dir)}, canWrite: false, web: false, maxTurns: 3, timeoutSec: 0, onChunk() {}, registerStop: () => () => {} });
      console.log(JSON.stringify({ code: r.code, outs, heapMB: Math.round(process.memoryUsage().heapUsed / 1048576) })); srv.close();
    });`;
  const r = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', script], { env: { PATH: process.env.PATH, OPENDUET_SANDBOX: 'off' }, encoding: 'utf8', timeout: 240000 });
  assert.equal(r.status, 0, r.stderr.slice(-400));
  const res = JSON.parse(r.stdout);
  assert.equal(res.outs.length, 2);
  assert.match(res.outs[0], /^30000:q+$/, 'read_file: 30 000 ký tự đầu');
  assert.match(res.outs[1], /^30000:/, 'read_files: trần 30 000 ký tự');
  REPORT_V46.readMemory = res;
});

test('v4.6 5.1: search và list_files không lộ nội dung .env/.envrc/symlink ra ngoài/.git', async () => {
  const repo = repoWithLinks();
  fs.appendFileSync(path.join(repo, '.env'), 'NEEDLE_ENV\n');
  fs.appendFileSync(path.join(repo, '.envrc'), 'NEEDLE_RC\n');
  fs.appendFileSync(path.join(path.dirname(repo), 'outside.txt'), 'NEEDLE_OUT\n');
  fs.appendFileSync(path.join(repo, '.git', 'config'), 'NEEDLE_GIT\n');
  fs.writeFileSync(path.join(repo, 'ok.txt'), 'NEEDLE_OK\n');
  const s1 = await searchVia(repo, { text: 'NEEDLE' });
  assert.match(s1, /ok\.txt:1: NEEDLE_OK/);
  assert.doesNotMatch(s1, /NEEDLE_ENV|NEEDLE_RC|NEEDLE_OUT|NEEDLE_GIT/);
  const s2 = await searchVia(repo, { text: 'NEEDLE', path: '../' });
  assert.doesNotMatch(s2, /NEEDLE_OUT/);
});

test('v4.6 N1: playwright cục bộ (node_modules) thắng bản toàn cục trên NODE_PATH', () => {
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'od-n1-'));
  fs.copyFileSync(path.join(ROOT, 'browser.js'), path.join(app, 'browser.js'));
  fs.copyFileSync(path.join(ROOT, 'redact.js'), path.join(app, 'redact.js')); // browser.js cần nó từ v6
  const mk = (base, ver, body) => { const d = path.join(base, 'playwright'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'playwright', version: ver, main: 'index.js' })); fs.writeFileSync(path.join(d, 'index.js'), body); };
  const glob = fs.mkdtempSync(path.join(os.tmpdir(), 'od-n1-global-'));
  mk(glob, '9.9.9', 'console.error("GLOBAL"); process.exit(7);'); // giả lập Playwright mới tự thoát
  const probe = `const b = require(${JSON.stringify(path.join(app, 'browser.js'))}); console.log(require.resolve('playwright', { paths: [${JSON.stringify(app)}] }));`;
  const run = () => spawnSync(process.execPath, ['-e', probe], { env: { PATH: process.env.PATH, NODE_PATH: glob }, encoding: 'utf8' });
  const without = run();
  assert.equal(without.status, 7, 'không có bản cục bộ: bản toàn cục được nạp (và làm thoát)');
  mk(path.join(app, 'node_modules'), '1.61.1', 'module.exports = { chromium: {} };');
  const withLocal = run();
  assert.equal(withLocal.status, 0, withLocal.stderr);
  assert.equal(withLocal.stdout.trim(), path.join(app, 'node_modules', 'playwright', 'index.js'));
});

test('v4.6 F1: đường thử lại (retry) của agent API: thông báo lỗi provider có secret được ghi vào log bước, và bị lọc khi hiển thị', async (t) => {
  let n = 0;
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => {
    n++;
    if (n === 1) { res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' }); return res.end(JSON.stringify({ error: { message: 'rate limited for client_secret=cs-RETRY-123 Bearer tok.RETRY' } })); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'xong' }, finish_reason: 'stop' }], usage: {} }));
  }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const r = await runAgent({ provider: 'ollama', name: 'm', key: '', baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, repoWithLinks(), { canWrite: false });
  assert.equal(r.code, 0);
  assert.match(r.output, /Thử lại/);
  assert.match(r.output, /cs-RETRY-123/, 'bản gốc trong log bước (lưu ở state.json phía server)');
  assert.doesNotMatch(scrubSecrets(r.output), /cs-RETRY-123|tok\.RETRY/, 'bản hiển thị (cùng hàm ở ranh giới UI/SSE/API)');
});

test('v4.6 5.4: SSE nhiều event bị cắt ở ranh giới tuỳ ý (từng byte) vẫn ghép đúng; provider treo bị dừng đúng hạn timeout', async (t) => {
  const bytes = Buffer.from(okStream);
  const m = await anthropicMock((n, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let i = 0;
    const pump = () => { if (i >= bytes.length) return res.end(); res.write(bytes.subarray(i, i + 1 + (i % 7))); i += 1 + (i % 7); setImmediate(pump); };
    pump();
  });
  t.after(m.close);
  const r = await runAgent(m.conn, repoWithLinks(), { canWrite: false });
  assert.equal(r.code, 0, r.output);
  assert.equal(r.stdout, 'XONG');
  assert.equal(m.posts(), 1);
  const hang = await anthropicMock((n, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(ev({ type: 'message_start', message: { usage: {} } })); /* treo, không bao giờ end */ });
  t.after(() => { hang.close(); });
  const t0 = Date.now();
  const r2 = await runAgent(hang.conn, repoWithLinks(), { canWrite: false, timeoutSec: 1 });
  assert.equal(r2.code, 130);
  assert.match(r2.output, /Quá 1s/);
  assert.ok(Date.now() - t0 < 5000, 'dừng gần đúng 1 giây');
});

// ---------------- v4.7 ----------------
const { FileTools } = require('../api-agent');
const tmpDir = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const HAS_PROC = (() => { try { return fs.statSync('/proc/self/fd').isDirectory(); } catch { return false; } })();

test('v4.7 F1: logSafe lọc cả label động (tiêu đề nhánh có API key, Bearer, password), không chỉ lỗi', () => {
  const SK = 'sk-proj-' + 'L'.repeat(30); const GH = 'ghp_' + 'B'.repeat(36);
  const code = `const { logSafe } = require(${JSON.stringify(path.join(ROOT, 'redact.js'))});
    logSafe('[research r1] nhánh "deploy api_key=${SK} Authorization: Bearer ${GH} password: hunter2pw" lỗi:', new Error('boom token=${SK}'));
    logSafe(\`[step \${'s1'}] Bearer ${GH}\`, 'x');
    logSafe({ toString() { return 'obj password=hunter2pw'; } }, null);`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, new RegExp(`${SK}|${GH}|hunter2pw`));
  assert.match(r.stderr, /\[research r1\] nhánh "deploy api_key=\*\*\*/);
  assert.match(r.stderr, /boom token=\*\*\*/);
  assert.match(r.stderr, /\[step s1\]/);
});

test('v4.7 F2: ca biên YAML (sequence lồng, key có nháy, comment + chỉ số thụt, anchor/tag, nhiều khối liền nhau, cắt cụt) không lộ, giữ trường bên cạnh', () => {
  const S = 'S3cr3tVal';
  const cases = {
    nestedSeq: [`a:\n  - b:\n      - name: x\n        password: |\n          ${S}1\n          ${S}2\n        host: h1\n  - c:\n      - - token: ${S}3\n          keep: ok`, ['name: x', 'host: h1', 'keep: ok']],
    quotedKeyDq: [`"password": |\n  ${S}4\nuser: bob`, ['user: bob']],
    quotedKeySq: [`'api_key': >-\n  ${S}5\n  ${S}6\nuser: bob`, ['user: bob']],
    quotedKeyQuotedVal: [`"client_secret": "${S}7"\nx: 1`, ['x: 1']],
    quotedKeySpaceColon: [`"auth_token" : >\n  ${S}8\nuser: bob`, ['user: bob']],
    blockCommentIndicator: [`password: |2 # comment here\n    ${S}9\nuser: bob`, ['user: bob']],
    blockKeepComment: [`secret: >+  # c\n  ${S}10\n\nnext: 1`, ['next: 1']],
    anchor: [`password: &pw |\n  ${S}11\nuser: bob`, ['user: bob']],
    tag: [`token: !!binary |\n  ${S}12\nuser: bob`, ['user: bob']],
    anchorTag: [`api_key: &k !secret >-\n  ${S}13\nuser: bob`, ['user: bob']],
    tagQuoted: [`secret: !vault "${S}14"\nuser: bob`, ['user: bob']],
    anchorPlain: [`password: &p ${S}15\nuser: bob`, ['user: bob']],
    tagNextLine: [`password:\n  !!str ${S}16\nuser: bob`, ['user: bob']],
    consecutive: [`password: |\n  ${S}17\ntoken: >\n  ${S}18\nsecret: |-\n  ${S}19\nuser: bob\nmeta: keep`, ['user: bob', 'meta: keep']],
    siblings: [`db:\n  host: db.local\n  password: |\n    ${S}20\n  port: 5432\n  user: app`, ['host: db.local', 'port: 5432', 'user: app']],
    seqItem: [`- password: |\n    ${S}21\n- user: bob`, ['- user: bob']],
    crlfAnchor: [`token: &t |\r\n  ${S}22\r\nuser: bob\r\n`, ['user: bob']],
    truncatedBlock: [`password: |\n  ${S}23`, []],
    truncatedQuote: [`password: "${S}24\n  more${S}25`, []],
  };
  for (const [name, [text, keep]] of Object.entries(cases)) {
    const out = scrubSecrets(text);
    assert.ok(!out.includes(S), `${name} lộ secret:\n${out}`);
    for (const k of keep) assert.ok(out.includes(k), `${name} mất "${k}":\n${out}`);
  }
});

test('v4.7 5.2: edit_file kiểm tra kích thước bằng fstat trước khi đọc — file 40 MB bị từ chối với heap 64 MB, file không đổi; đúng bằng giới hạn vẫn sửa được', () => {
  const dir = tmpDir('od-edit-');
  const code = `const fs = require('fs'), path = require('path');
    const { FileTools } = require(${JSON.stringify(path.join(ROOT, 'api-agent.js'))});
    const dir = ${JSON.stringify(dir)};
    const fd = fs.openSync(path.join(dir, 'big.txt'), 'w'); const chunk = Buffer.alloc(1 << 20, 'a');
    for (let i = 0; i < 40; i++) fs.writeSync(fd, chunk); fs.writeSync(fd, 'NEEDLE'); fs.closeSync(fd);
    fs.writeFileSync(path.join(dir, 'edge.txt'), 'x'.repeat(1000 - 6) + 'NEEDLE');
    const ft = new FileTools(dir, true, { editMaxFileBytes: 1000 });
    const out = {};
    try { ft.call('edit_file', { path: 'big.txt', old_text: 'NEEDLE', new_text: 'X' }); out.big = 'sửa được (sai)'; } catch (e) { out.big = e.message; }
    out.edge = ft.call('edit_file', { path: 'edge.txt', old_text: 'NEEDLE', new_text: 'DONE' });
    out.bigSize = fs.statSync(path.join(dir, 'big.txt')).size;
    out.edgeTail = fs.readFileSync(path.join(dir, 'edge.txt'), 'utf8').slice(-4);
    out.heapMB = Math.round(process.memoryUsage().heapUsed / 1048576);
    console.log(JSON.stringify(out));`;
  try {
    const r = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', code], { encoding: 'utf8', env: { PATH: process.env.PATH, OPENDUET_SANDBOX: 'off' } });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.match(out.big, /41943046 byte vượt giới hạn sửa 1000 byte \(OPENDUET_EDIT_MAX_FILE_BYTES\); không sửa gì/);
    assert.equal(out.bigSize, 40 * 1048576 + 6, 'file lớn giữ nguyên');
    assert.equal(out.edge, 'Đã sửa.');
    assert.equal(out.edgeTail, 'DONE');
    assert.ok(out.heapMB < 32, `heap ${out.heapMB} MB`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('v4.7 5.2: OPENDUET_EDIT_MAX_FILE_BYTES mặc định tắt (hành vi cũ); giá trị sai thì không khởi động; tool trả lỗi rõ ràng qua agent', async () => {
  for (const v of ['0', '-1', 'abc', '1.5', '1e6']) {
    const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(ROOT, 'api-agent.js'))})`], { env: { PATH: process.env.PATH, OPENDUET_SANDBOX: 'off', OPENDUET_EDIT_MAX_FILE_BYTES: v }, encoding: 'utf8' });
    assert.notEqual(r.status, 0, `"${v}" phải bị từ chối`);
    assert.match(r.stderr, /OPENDUET_EDIT_MAX_FILE_BYTES=.*không hợp lệ/);
  }
  const dir = tmpDir('od-edit2-');
  try {
    fs.writeFileSync(path.join(dir, 'a.txt'), 'hello world\n'.repeat(200));
    fs.writeFileSync(path.join(dir, 'b.txt'), 'xin chào ĐÂY\n');
    const p = await mockChat((j, n) => (n === 1 ? { tool_calls: [call('1', 'edit_file', { path: 'a.txt', old_text: 'hello world\nhello', new_text: 'X' }), call('2', 'edit_file', { path: 'b.txt', old_text: 'ĐÂY', new_text: 'ĐÓ' })] } : { content: 'xong' }));
    try {
      await runAgent(p.conn, dir, { editMaxFileBytes: 100 });
      const [a, b] = outputs(p.log[1]);
      assert.match(a, /2400 byte vượt giới hạn sửa 100 byte/);
      assert.equal(b, 'Đã sửa.');
      assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'xin chào ĐÓ\n');
      assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'hello world\n'.repeat(200));
    } finally { await p.close(); }
    // mặc định (không đặt): file lớn vẫn sửa được như cũ
    const ft = new FileTools(dir, true);
    assert.equal(ft.call('edit_file', { path: 'a.txt', old_text: 'hello world\n'.repeat(200), new_text: 'ALL\n' }), 'Đã sửa.');
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'ALL\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('v4.7 O5: đổi symlink trong lúc đọc/ghi/sửa/xoá (race thật với tiến trình khác) không lộ, không ghi, không tạo, không xoá file ngoài thư mục', { skip: !HAS_PROC && 'cần /proc (Linux)' }, async () => {
  const { spawn } = require('child_process');
  const root = tmpDir('od-race-root-'); const out = tmpDir('od-race-out-'); const inner = path.join(root, 'inner');
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(inner, 'x'), 'INSIDE'); fs.writeFileSync(path.join(inner, 'y'), 'INY');
  fs.writeFileSync(path.join(out, 'x'), 'SECRET-OUTSIDE'); fs.writeFileSync(path.join(out, 'y'), 'ORIG-OUT'); fs.writeFileSync(path.join(out, 'z'), 'AAA-ORIG'); fs.writeFileSync(path.join(out, 'w'), 'KEEP');
  fs.symlinkSync(inner, path.join(root, 'd'));
  const tog = spawn(process.execPath, ['-e', `const fs=require('fs');const r=${JSON.stringify(root)};let t=0;for(;;){t^=1;try{fs.symlinkSync(t?${JSON.stringify(out)}:${JSON.stringify(inner)},r+'/d.tmp');fs.renameSync(r+'/d.tmp',r+'/d');}catch{}}`], { stdio: 'ignore' });
  const ft = new FileTools(root, true);
  const res = { leak: 0, ok: 0, denied: 0, createdOutside: 0, deletedOutside: 0 };
  try {
    await sleep(150);
    for (let i = 0; i < 1500; i++) {
      try { if (ft.call('read_file', { path: 'd/x' }).includes('SECRET')) res.leak++; else res.ok++; } catch { res.denied++; }
      try { ft.call('read_files', { paths: ['d/x'] }).includes('SECRET') && res.leak++; } catch {}
      try { ft.call('write_file', { path: 'd/y', content: 'PWNED' }); } catch {}
      fs.writeFileSync(path.join(inner, 'z'), 'AAA-in');
      try { ft.call('edit_file', { path: 'd/z', old_text: 'AAA', new_text: 'BBB' }); } catch {}
      try { fs.unlinkSync(path.join(inner, 'nf')); } catch {}
      try { ft.call('write_file', { path: 'd/nf', content: 'NEW' }); } catch {}
      if (fs.existsSync(path.join(out, 'nf'))) { res.createdOutside++; fs.unlinkSync(path.join(out, 'nf')); }
      fs.writeFileSync(path.join(inner, 'w'), 'tmp');
      try { ft.call('delete_file', { path: 'd/w' }); } catch {}
      if (!fs.existsSync(path.join(out, 'w'))) { res.deletedOutside++; fs.writeFileSync(path.join(out, 'w'), 'KEEP'); }
    }
  } finally { tog.kill('SIGKILL'); }
  try {
    assert.ok(res.ok > 0 && res.denied > 0, `race phải thực sự xảy ra: ${JSON.stringify(res)}`);
    assert.equal(res.leak, 0, 'không đọc được nội dung file ngoài');
    assert.equal(fs.readFileSync(path.join(out, 'y'), 'utf8'), 'ORIG-OUT', 'write_file không ghi đè file ngoài');
    assert.equal(fs.readFileSync(path.join(out, 'z'), 'utf8'), 'AAA-ORIG', 'edit_file không sửa file ngoài');
    assert.equal(res.createdOutside, 0, 'không tạo file mới ngoài thư mục');
    assert.equal(res.deletedOutside, 0, 'delete_file không xoá file ngoài');
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); }
});

test('v4.7 O5: FIFO không làm treo server; symlink hợp lệ trong repo vẫn đọc/ghi/sửa/xoá được; tạo thư mục con mới; thư mục cha trỏ ra ngoài bị chặn', () => {
  const root = tmpDir('od-o5-'); const out = tmpDir('od-o5-out-');
  try {
    fs.writeFileSync(path.join(root, 'real.txt'), 'REAL');
    fs.symlinkSync('real.txt', path.join(root, 'l'));
    fs.symlinkSync(out, path.join(root, 'outdir'));
    const ft = new FileTools(root, true);
    const fifo = spawnSync('mkfifo', [path.join(root, 'pipe')]);
    if (fifo.status === 0) {
      const t0 = Date.now();
      assert.throws(() => ft.call('read_file', { path: 'pipe' }), /Không phải file thường/);
      assert.throws(() => ft.call('write_file', { path: 'pipe', content: 'x' }));
      assert.ok(Date.now() - t0 < 2000, 'không treo');
    }
    assert.match(ft.call('read_file', { path: 'l' }), /REAL/);
    assert.equal(ft.call('edit_file', { path: 'l', old_text: 'REAL', new_text: 'EDITED' }), 'Đã sửa.');
    assert.equal(ft.call('write_file', { path: 'l', content: 'WRITTEN' }), 'Đã ghi.');
    assert.equal(fs.readFileSync(path.join(root, 'real.txt'), 'utf8'), 'WRITTEN');
    assert.equal(ft.call('write_file', { path: 'new/deep/f.txt', content: 'Ổn' }), 'Đã ghi.');
    assert.equal(fs.readFileSync(path.join(root, 'new/deep/f.txt'), 'utf8'), 'Ổn');
    assert.equal(ft.call('delete_file', { path: 'new/deep/f.txt' }), 'Đã xoá.');
    assert.equal(fs.existsSync(path.join(root, 'new/deep/f.txt')), false);
    assert.equal(ft.call('delete_file', { path: 'l' }), 'Đã xoá.');
    assert.equal(fs.readFileSync(path.join(root, 'real.txt'), 'utf8'), 'WRITTEN', 'xoá symlink không xoá file đích');
    assert.throws(() => ft.call('write_file', { path: 'outdir/sub/evil.txt', content: 'x' }), /ra ngoài/);
    assert.deepEqual(fs.readdirSync(out), [], 'không tạo gì ngoài thư mục');
    assert.throws(() => ft.call('delete_file', { path: 'outdir/x' }), /ra ngoài/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); }
});

// ---------------- v4.8 ----------------
test('v4.8 O5: đổi tên/chuyển thư mục cha, thư mục trung gian, entry ra ngoài repo trong lúc đọc/ghi/sửa/xoá: không đọc, sửa, xoá được file nằm ngoài repo', { skip: !HAS_PROC && 'cần /proc (Linux)', timeout: 180000 }, () => {
  const harness = path.join(ROOT, 'tools', 'o5-rename-race.js');
  for (const [scen, n] of [['parent', 1500], ['intermediate', 1000], ['entry', 600]]) {
    const r = spawnSync(process.execPath, [harness, ROOT, String(n), scen], { encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, r.stderr);
    const res = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.ok(res.readOk > 0 && res.denied > 0 && res.cycles > 0, `${scen}: race phải thực sự xảy ra: ${r.stdout}`);
    assert.equal(res.readLeak, 0, `${scen}: đọc được file ngoài repo`);
    assert.equal(res.deletedOutside || 0, 0, `${scen}: xoá file ngoài repo`);
    assert.equal(res.modifiedOutside || 0, 0, `${scen}: sửa file ngoài repo`);
    for (const k of Object.keys(res)) assert.ok(!k.startsWith('final_'), `${scen}: file ngoài repo bị đổi (${k}=${res[k]})`);
  }
});

test('v4.8 O5: delete_file không xoá khi entry bị thay giữa lúc kiểm tra và lúc xoá (trả entry về chỗ cũ); xoá bình thường không để lại file tạm', { skip: !HAS_PROC && 'cần /proc (Linux)' }, () => {
  const root = tmpDir('od-del-'); const out = tmpDir('od-del-out-');
  try {
    fs.mkdirSync(path.join(root, 'p'));
    fs.writeFileSync(path.join(root, 'p', 'w'), 'INSIDE');
    fs.writeFileSync(path.join(out, 'secret'), 'KEEP');
    const ft = new FileTools(root, true);
    // Mô phỏng tiến trình khác: ngay trước khi chuyển entry vào tên tạm, thay entry bằng file ngoài repo.
    const realRename = fs.renameSync;
    let swapped = false;
    fs.renameSync = (a, b) => {
      if (!swapped && String(b).includes('.openduet-del-')) { swapped = true; realRename(path.join(root, 'p', 'w'), path.join(out, 'held')); realRename(path.join(out, 'secret'), path.join(root, 'p', 'w')); }
      return realRename(a, b);
    };
    try { assert.throws(() => ft.call('delete_file', { path: 'p/w' }), /đổi trong lúc xoá; không xoá gì/); } finally { fs.renameSync = realRename; }
    assert.equal(fs.readFileSync(path.join(root, 'p', 'w'), 'utf8'), 'KEEP', 'file bị thay được trả về chỗ cũ, không bị xoá');
    assert.deepEqual(fs.readdirSync(root).filter((f) => f.startsWith('.openduet-del-')), []);
    fs.writeFileSync(path.join(root, 'p', 'n'), 'x');
    assert.equal(ft.call('delete_file', { path: 'p/n' }), 'Đã xoá.');
    assert.deepEqual(fs.readdirSync(root).filter((f) => f.startsWith('.openduet-del-')), [], 'không để lại file tạm');
    assert.throws(() => ft.call('delete_file', { path: 'p' }), /thư mục|EISDIR|directory/i);
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); }
});


test('v4.8 O5: readlinkSync lỗi sau khi tạo file mới: báo lỗi, không ghi nội dung, không dọn (v4.8.1)', { skip: !HAS_PROC && 'cần /proc (Linux)' }, () => {
  const root = tmpDir('od-cleanup-');
  try {
    const ft = new FileTools(root, true);
    const realOpen = fs.openSync;
    const realReadlink = fs.readlinkSync;
    let createdFd = null;
    let injected = false;

    fs.openSync = (...args) => {
      const fd = realOpen(...args);
      const flags = args[1];
      if (typeof flags === 'number' &&
          (flags & fs.constants.O_CREAT) &&
          (flags & fs.constants.O_EXCL)) {
        createdFd = fd;
      }
      return fd;
    };

    fs.readlinkSync = (target, ...args) => {
      if (!injected && createdFd !== null &&
          target === `/proc/self/fd/${createdFd}`) {
        injected = true;
        throw Object.assign(new Error('mock readlink failure'), { code: 'EIO' });
      }
      return realReadlink(target, ...args);
    };

    try {
      assert.throws(
        () => ft.call('write_file', { path: 'new.txt', content: 'SHOULD-NOT-EXIST' }),
        /mock readlink failure/
      );
    } finally {
      fs.openSync = realOpen;
      fs.readlinkSync = realReadlink;
    }

    assert.equal(injected, true, 'phải kích hoạt lỗi readlink sau khi tạo file');
    // v4.8.1: không dọn khi không xác minh được vị trí file (có thể đã nằm ngoài repo). File còn lại phải rỗng.
    assert.equal(fs.existsSync(path.join(root, 'new.txt')), true, 'không dọn file khi không xác minh được vị trí');
    assert.equal(fs.readFileSync(path.join(root, 'new.txt'), 'utf8'), '', 'không ghi nội dung khi kiểm tra thất bại');
    assert.deepEqual(
      fs.readdirSync(root).filter((name) => name.startsWith('.openduet-del-')),
      [],
      'không để lại file tạm'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v4.8 O5: rollback không ghi đè entry mới xuất hiện sau rename', { skip: !HAS_PROC && 'cần /proc (Linux)' }, () => {
  const root = tmpDir('od-rollback-');
  const out = tmpDir('od-rollback-out-');
  try {
    fs.mkdirSync(path.join(root, 'p'));
    fs.writeFileSync(path.join(root, 'p', 'w'), 'ORIGINAL');
    fs.writeFileSync(path.join(out, 'held'), 'HOLDER');

    const ft = new FileTools(root, true);
    const realRename = fs.renameSync;
    let injected = false;

    fs.renameSync = (a, b) => {
      const result = realRename(a, b);
      if (!injected && String(b).includes('.openduet-del-')) {
        injected = true;
        // Thay inode đang ở tên tạm và tạo entry mới tại đường dẫn ban đầu.
        realRename(b, path.join(out, 'held'));
        fs.writeFileSync(b, 'TEMP-REPLACEMENT');
        fs.writeFileSync(a, 'NEW-ENTRY');
      }
      return result;
    };

    try {
      assert.throws(
        () => ft.call('delete_file', { path: 'p/w' }),
        /đổi trong lúc xoá; không xoá gì/
      );
    } finally {
      fs.renameSync = realRename;
    }

    assert.equal(injected, true, 'phải kích hoạt race sau rename');
    assert.equal(fs.readFileSync(path.join(root, 'p', 'w'), 'utf8'), 'NEW-ENTRY');
    const temps = fs.readdirSync(root).filter((f) => f.startsWith('.openduet-del-'));
    assert.equal(temps.length, 1, 'file tạm phải được giữ lại khi không rollback an toàn');
    assert.equal(fs.readFileSync(path.join(root, temps[0]), 'utf8'), 'TEMP-REPLACEMENT');
    assert.equal(fs.readFileSync(path.join(out, 'held'), 'utf8'), 'ORIGINAL');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('v4.8.1 O5: thư mục cha bị chuyển ra ngoài repo ngay sau khi write_file tạo file mới: không xoá file nằm ngoài repo', { skip: !HAS_PROC && 'cần /proc (Linux)' }, () => {
  const root = tmpDir('od-mvout-'); const out = tmpDir('od-mvout-out-');
  try {
    fs.mkdirSync(path.join(root, 'p'));
    const ft = new FileTools(root, true);
    const realOpen = fs.openSync; const realReadlink = fs.readlinkSync;
    let createdFd = null; let moved = false;
    fs.openSync = (...args) => {
      const fd = realOpen(...args);
      if (typeof args[1] === 'number' && (args[1] & fs.constants.O_CREAT) && (args[1] & fs.constants.O_EXCL)) createdFd = fd;
      return fd;
    };
    // Tiến trình khác chuyển thư mục cha ra ngoài repo đúng lúc kiểm tra đường dẫn thật của file vừa tạo.
    fs.readlinkSync = (target, ...rest) => {
      if (!moved && createdFd !== null && target === `/proc/self/fd/${createdFd}`) { moved = true; fs.renameSync(path.join(root, 'p'), path.join(out, 'p')); }
      return realReadlink(target, ...rest);
    };
    try {
      assert.throws(() => ft.call('write_file', { path: 'p/new.txt', content: 'DATA' }), /ra ngoài/);
    } finally { fs.openSync = realOpen; fs.readlinkSync = realReadlink; }
    assert.equal(moved, true, 'phải kích hoạt việc chuyển thư mục');
    assert.equal(fs.existsSync(path.join(out, 'p', 'new.txt')), true, 'không được xoá file đang nằm ngoài repo');
    assert.equal(fs.readFileSync(path.join(out, 'p', 'new.txt'), 'utf8'), '', 'không ghi nội dung ra ngoài repo');
    assert.deepEqual(fs.readdirSync(root).filter((f) => f.startsWith('.openduet-del-')), [], 'không kéo file ngoài repo vào tên tạm');
  } finally { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); }
});

// ---------- v4.8.2 ----------
const gitRepo = (prefix) => { const root = tmpDir(prefix); cp482.execFileSync('git', ['init', '-q'], { cwd: root }); return root; };

test('v4.8.2: symlink trong repo không vượt được .gitignore (đọc, ghi, tạo mới, tráo link lúc mở); link tới file thường và submodule vẫn dùng được', () => {
  const root = gitRepo('od-ign-');
  try {
    fs.writeFileSync(path.join(root, '.gitignore'), 'creds.json\npriv/\n');
    fs.writeFileSync(path.join(root, 'creds.json'), 'TOPSECRET');
    fs.mkdirSync(path.join(root, 'priv')); fs.writeFileSync(path.join(root, 'priv', 'a'), 'PRIVSECRET');
    fs.writeFileSync(path.join(root, 'ok.txt'), 'OK'); fs.mkdirSync(path.join(root, 'src')); fs.writeFileSync(path.join(root, 'src', 'b'), 'SRC');
    fs.symlinkSync('creds.json', path.join(root, 'notes.txt')); fs.symlinkSync('priv', path.join(root, 'docs'));
    fs.symlinkSync('ok.txt', path.join(root, 'alias.txt')); fs.symlinkSync('src', path.join(root, 'lib'));
    const ft = new FileTools(root, true);
    for (const p of ['creds.json', 'notes.txt', 'docs/a']) {
      assert.throws(() => ft.call('read_file', { path: p }), /\.gitignore/, p);
      assert.throws(() => ft.call('write_file', { path: p, content: 'X' }), /\.gitignore/, p);
    }
    assert.doesNotMatch(ft.call('read_files', { paths: ['notes.txt', 'docs/a'] }), /SECRET/);
    assert.throws(() => ft.call('write_file', { path: 'docs/new', content: 'X' }), /\.gitignore/);
    assert.equal(fs.existsSync(path.join(root, 'priv', 'new')), false);
    assert.equal(fs.readFileSync(path.join(root, 'creds.json'), 'utf8'), 'TOPSECRET');
    assert.equal(ft.call('read_file', { path: 'alias.txt' }), 'OK');
    assert.equal(ft.call('read_file', { path: 'lib/b' }), 'SRC');
    ft.call('write_file', { path: 'lib/c', content: 'C' });
    assert.equal(fs.readFileSync(path.join(root, 'src', 'c'), 'utf8'), 'C');

    // Link bị tráo sang file bị ignore sau khi resolve() đã cho qua.
    if (HAS_PROC) {
      const realOpen = fs.openSync; let swapped = false;
      fs.openSync = (p, ...rest) => {
        if (!swapped && p === path.join(root, 'ok.txt')) { swapped = true; fs.unlinkSync(p); fs.symlinkSync('creds.json', p); }
        return realOpen(p, ...rest);
      };
      try { assert.throws(() => ft.call('read_file', { path: 'ok.txt' }), /\.gitignore/); } finally { fs.openSync = realOpen; }
      assert.equal(swapped, true);
    }

    // Trong submodule, git của repo ngoài không trả lời được check-ignore: phải hỏi chính submodule.
    const sub = gitRepo('od-sub-');
    try {
      const g = (cwd, ...a) => cp482.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always', ...a], { cwd, stdio: 'pipe' });
      fs.writeFileSync(path.join(sub, '.gitignore'), 'hid\n'); fs.writeFileSync(path.join(sub, 'f'), 'SUBFILE'); g(sub, 'add', '-A'); g(sub, 'commit', '-qm', 'x');
      g(root, 'submodule', 'add', '-q', sub, 'mod'); fs.writeFileSync(path.join(root, 'mod', 'hid'), 'HIDSECRET');
      assert.equal(ft.call('read_file', { path: 'mod/f' }), 'SUBFILE');
      assert.throws(() => ft.call('read_file', { path: 'mod/hid' }), /\.gitignore/);
    } finally { fs.rmSync(sub, { recursive: true, force: true }); }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('v4.8.2: edit_file từ chối file không phải UTF-8 và giữ nguyên từng byte; UTF-8 có BOM vẫn sửa được', () => {
  const root = tmpDir('od-enc-');
  try {
    const ft = new FileTools(root, true);
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x61, 0x62, 0x63]);
    fs.writeFileSync(path.join(root, 'l1.txt'), latin);
    assert.throws(() => ft.call('edit_file', { path: 'l1.txt', old_text: 'abc', new_text: 'xyz' }), /UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(root, 'l1.txt')), latin);
    fs.writeFileSync(path.join(root, 'u.txt'), '\uFEFFTiếng Việt abc');
    ft.call('edit_file', { path: 'u.txt', old_text: 'abc', new_text: '😀' });
    assert.equal(fs.readFileSync(path.join(root, 'u.txt'), 'utf8'), '\uFEFFTiếng Việt 😀');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Làm hỏng fs.writeSync chỉ với file đích (không đụng bản sao lưu). times = số lần báo lỗi (Infinity: đĩa đầy mãi).
function failWrites(target, times, fn) {
  const realWrite = fs.writeSync; const ino = fs.statSync(target).ino; let wrote = false; let hits = 0;
  fs.writeSync = (fd, buf, off, len, pos) => {
    if (fs.fstatSync(fd).ino !== ino) return realWrite(fd, buf, off, len, pos);
    if (!wrote) { wrote = true; return realWrite(fd, buf, off, Math.min(4, len), pos); }
    if (hits < times) { hits++; throw Object.assign(new Error('ENOSPC: no space'), { code: 'ENOSPC' }); }
    return realWrite(fd, buf, off, len, pos);
  };
  try { return fn(); } finally { fs.writeSync = realWrite; assert.ok(hits > 0, 'phải kích hoạt lỗi ghi'); }
}
const OPS = [
  ['write_file dài hơn', 'write_file', { path: 'a.txt', content: 'N'.repeat(60) }],
  ['write_file ngắn hơn', 'write_file', { path: 'a.txt', content: 'NEW-SHORT' }],
  ['edit_file', 'edit_file', { path: 'a.txt', old_text: 'HEAD', new_text: 'a much longer head' }],
];
const leftovers = (root) => fs.readdirSync(root).filter((f) => f.startsWith('.openduet-'));

test('v4.8.3: ghi lỗi một lần giữa chừng thì nội dung cũ còn nguyên, không để lại file tạm', () => {
  for (const [label, op, args] of OPS) {
    const root = tmpDir('od-w1-');
    try {
      const ft = new FileTools(root, true); const f = path.join(root, 'a.txt'); fs.writeFileSync(f, 'HEAD abc TAIL');
      failWrites(f, 1, () => assert.throws(() => ft.call(op, args), /ENOSPC/, label));
      assert.equal(fs.readFileSync(f, 'utf8'), 'HEAD abc TAIL', label);
      assert.deepEqual(leftovers(root), [], label);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('v4.8.3: đĩa lỗi cả khi phục hồi thì bản cũ còn nguyên trong bản sao lưu và lỗi nêu tên bản đó', () => {
  for (const [label, op, args] of OPS) {
    const root = tmpDir('od-w2-');
    try {
      const ft = new FileTools(root, true); const f = path.join(root, 'a.txt'); fs.writeFileSync(f, 'HEAD abc TAIL');
      let msg = '';
      failWrites(f, Infinity, () => { try { ft.call(op, args); } catch (err) { msg = err.message; } });
      const left = leftovers(root);
      assert.equal(left.length, 1, label); assert.ok(msg.includes(left[0]), `${label}: ${msg}`);
      assert.equal(fs.readFileSync(path.join(root, left[0]), 'utf8'), 'HEAD abc TAIL', label);
      assert.equal(fs.statSync(path.join(root, left[0])).mode & 0o777, 0o600);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }
});

test('v4.8.3: ghi thành công giữ inode, quyền, hardlink, symlink; dài hơn/ngắn hơn/rỗng/file mới đều đúng', () => {
  const root = tmpDir('od-w3-');
  try {
    const ft = new FileTools(root, true); const f = path.join(root, 'a.sh');
    fs.writeFileSync(f, 'old content'); fs.chmodSync(f, 0o750); fs.linkSync(f, path.join(root, 'hard')); fs.symlinkSync('a.sh', path.join(root, 'soft'));
    const { ino } = fs.statSync(f);
    for (const c of ['x'.repeat(200000), 'short', '', 'từ rỗng']) {
      ft.call('write_file', { path: 'soft', content: c });
      for (const n of ['a.sh', 'hard', 'soft']) assert.equal(fs.readFileSync(path.join(root, n), 'utf8'), c);
    }
    assert.equal(fs.statSync(f).ino, ino); assert.equal(fs.statSync(f).mode & 0o777, 0o750);
    assert.ok(fs.lstatSync(path.join(root, 'soft')).isSymbolicLink());
    ft.call('write_file', { path: 'n/m', content: 'mới' }); assert.equal(fs.readFileSync(path.join(root, 'n', 'm'), 'utf8'), 'mới');
    assert.deepEqual(leftovers(root), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

const BWRAP = cp482.spawnSync('bwrap', ['--dev-bind', '/', '/', 'true']).status === 0;
test('v4.8.3: ENOSPC thật (tmpfs 256 KB): write_file/edit_file lỗi thì từng byte cũ còn nguyên', { skip: !BWRAP && 'cần bubblewrap' }, () => {
  const mnt = tmpDir('od-full-');
  try {
    const code = `const fs=require('fs');const {FileTools}=require(${JSON.stringify(path.join(__dirname, '..', 'api-agent.js'))});
      const d=${JSON.stringify(mnt)},f=d+'/a.txt',ft=new FileTools(d,true),old='A'.repeat(80000)+'END';fs.writeFileSync(f,old);const out=[];
      const t=(n,op,a)=>{let e='';try{ft.call(op,a)}catch(x){e=x.code||x.message}out.push([n,e,fs.readFileSync(f,'utf8')===old,fs.readdirSync(d).filter(x=>x.startsWith('.openduet-')).length])};
      t('mở rộng','write_file',{path:'a.txt',content:'B'.repeat(200000)});
      t('edit','edit_file',{path:'a.txt',old_text:'END',new_text:'C'.repeat(200000)});
      try{fs.writeFileSync(d+'/fill',Buffer.alloc(1e6))}catch{}
      t('đầy hẳn','write_file',{path:'a.txt',content:'D'.repeat(80003)});
      t('đầy hẳn, ngắn','write_file',{path:'a.txt',content:'D'});
      fs.unlinkSync(d+'/fill');ft.call('write_file',{path:'a.txt',content:'ok'});out.push(['ok',fs.readFileSync(f,'utf8')]);console.log(JSON.stringify(out));`;
    const r = cp482.spawnSync('bwrap', ['--dev-bind', '/', '/', '--size', '262144', '--tmpfs', mnt, process.execPath, '-e', code], { env: { ...process.env, OPENDUET_SANDBOX: 'off' }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [['mở rộng', 'ENOSPC', true, 0], ['edit', 'ENOSPC', true, 0], ['đầy hẳn', 'ENOSPC', true, 0], ['đầy hẳn, ngắn', 'ENOSPC', true, 0], ['ok', 'ok']]);
  } finally { fs.rmSync(mnt, { recursive: true, force: true }); }
});

test('v4.8.2 O5: delete_file không xoá file ngoài repo khi thư mục cha ra/vào/ra (ABA: cùng inode ở cả hai lần nhìn)', { skip: !HAS_PROC && 'cần /proc (Linux)' }, () => {
  const root = tmpDir('od-aba-'); const out = tmpDir('od-aba-out-');
  const realL = fs.lstatSync; const realR = fs.renameSync;
  try {
    const p = path.join(root, 'p'); const m = path.join(out, 'm'); const s = path.join(out, 's'); const held = path.join(out, 'held');
    fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'w'), 'INSIDE'); fs.writeFileSync(s, 'OUTSIDE');
    const goOut = () => { realR(p, m); realR(path.join(m, 'w'), held); realR(s, path.join(m, 'w')); };
    const goIn = () => { realR(path.join(m, 'w'), s); realR(held, path.join(m, 'w')); realR(m, p); };
    const ft = new FileTools(root, true);
    let looks = 0; let renamed = false;
    const look = (fn) => (t, ...r) => { if (/^\/proc\/self\/fd\/\d+\/w$/.test(String(t)) && looks++ === 0) { goOut(); const st = fn(t, ...r); goIn(); return st; } return fn(t, ...r); };
    const realO = fs.openSync; fs.lstatSync = look(realL); fs.openSync = look(realO); // lần nhìn đầu là lstat (v4.8.2) hoặc open O_PATH (v4.8.3)
    fs.renameSync = (a, b) => { if (!renamed && String(b).includes('.openduet-del-')) { renamed = true; goOut(); } return realR(a, b); };
    try { assert.throws(() => ft.call('delete_file', { path: 'p/w' }), /không xoá gì/); } finally { fs.lstatSync = realL; fs.openSync = realO; fs.renameSync = realR; }
    assert.equal(looks > 0, true);
    assert.equal(fs.readFileSync(renamed ? path.join(m, 'w') : s, 'utf8'), 'OUTSIDE', 'file ngoài repo phải còn nguyên chỗ'); // v4.8.3 từ chối trước khi chuyển
    assert.deepEqual(fs.readdirSync(root).filter((f) => f.startsWith('.openduet-del-')), []);
  } finally { fs.lstatSync = realL; fs.renameSync = realR; fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); }
});

test('v4.8.2 O5: entry bị thay bằng thư mục thì trả thư mục về chỗ cũ; không trả về được thì báo rõ tên tạm', { skip: !HAS_PROC && 'cần /proc (Linux)' }, () => {
  const root = tmpDir('od-dirswap-'); const realR = fs.renameSync; const realLink = fs.linkSync;
  try {
    const ft = new FileTools(root, true); const e = path.join(root, 'e');
    const once = (swap) => { let hit = false; fs.renameSync = (a, b) => { if (!hit && String(b).includes('.openduet-del-')) { hit = true; swap(); } return realR(a, b); }; };
    fs.writeFileSync(e, 'x');
    once(() => { fs.unlinkSync(e); fs.mkdirSync(e); fs.writeFileSync(path.join(e, 'data'), 'KEEP'); });
    try { assert.throws(() => ft.call('delete_file', { path: 'e' }), /không xoá gì/); } finally { fs.renameSync = realR; }
    assert.equal(fs.readFileSync(path.join(e, 'data'), 'utf8'), 'KEEP');
    fs.rmSync(e, { recursive: true }); fs.writeFileSync(e, 'x');
    once(() => { fs.writeFileSync(`${e}2`, 'NEW'); realR(`${e}2`, e); });
    fs.linkSync = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); }; // filesystem không có hardlink
    let msg = '';
    try { ft.call('delete_file', { path: 'e' }); } catch (err) { msg = err.message; } finally { fs.renameSync = realR; fs.linkSync = realLink; }
    const left = fs.readdirSync(root).filter((f) => f.startsWith('.openduet-del-'));
    assert.equal(left.length, 1);
    assert.ok(msg.includes(left[0]), `phải báo tên tạm: ${msg}`);
    assert.equal(fs.readFileSync(path.join(root, left[0]), 'utf8'), 'NEW');
  } finally { fs.renameSync = realR; fs.linkSync = realLink; fs.rmSync(root, { recursive: true, force: true }); }
});

test('v4.8.2: lọc bí mật chạy tuyến tính trên văn bản dài (không khoá server), vẫn lọc đúng', () => {
  const { scrubSecrets: scrub, safeReason: reason } = require('../redact');
  for (const unit of ['a.', 'a-', 'SECRET', 'TOKEN_A', 'eyJaaaaaaaa.']) {
    const text = unit.repeat(Math.floor(200000 / unit.length));
    for (const fn of [scrub, reason]) {
      const t = process.hrtime.bigint(); fn(text);
      const ms = Number(process.hrtime.bigint() - t) / 1e6;
      assert.ok(ms < 1000, `${unit} ${ms} ms`); // bản cũ: 1,5–18 giây
    }
  }
  const long = 'a.'.repeat(5000);
  assert.equal(scrub(`${long} https://user:pw@h/x`), `${long} https://***@h/x`);
  assert.equal(scrub(`${long}https://user:pw@h/x`), `${long}https://***@h/x`);
  assert.equal(scrub('FOO=TOKEN=abc MY_SECRET_2 = "x y" SECRETSECRET=1'), 'FOO=TOKEN=*** MY_SECRET_2 = "***" SECRETSECRET=***');
  assert.equal(reason('gọi https://h/x?y=1 lỗi'), 'gọi <url> lỗi');
});

test('v4.8.2: cấu hình sai chính tả thì không khởi động (không lặng lẽ tắt bảo vệ)', () => {
  const load = (file, env) => cp482.spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '..', file))})`], { env: { ...process.env, OPENDUET_SANDBOX: 'off', ...env }, encoding: 'utf8' });
  for (const [file, env, ok] of [
    ['sandbox.js', { OPENDUET_SANDBOX: 'require' }, false], ['sandbox.js', { OPENDUET_SANDBOX: '' }, true], ['sandbox.js', { OPENDUET_SANDBOX: 'auto' }, true],
    ['orchestrator.js', { OPENDUET_STEP_TIMEOUT_SEC: '2147484' }, false], // setTimeout tràn: mọi bước bị dừng ngay sau 1 ms
    ['orchestrator.js', { OPENDUET_STEP_TIMEOUT_SEC: '2147483' }, true],
    ['server.js', { OPENDUET_LOGIN_MAX_FAILS: 'five', OPENDUET_LOGIN_LOCK_SEC: '60' }, false],
  ]) {
    const r = load(file, env);
    assert.equal(r.status === 0, ok, `${file} ${JSON.stringify(env)}: ${r.stderr.slice(0, 300)}`);
    if (!ok) assert.match(r.stderr, new RegExp(Object.keys(env)[0]));
  }
});

test('v4.8.2: dừng run đang chờ suất không để lại stopper (shutdown không phải chờ hết thời gian ân hạn)', () => {
  const code = `const {Orchestrator}=require(${JSON.stringify(path.join(__dirname, '..', 'orchestrator.js'))});
    const o=new Orchestrator({agents:[],onRunUpdate(){},onStepOutput(){}});
    (async()=>{const a={id:'a',steps:[]},b={id:'b',steps:[]};await o.acquireSlot(a);const w=o.acquireSlot(b);o.stopRun(b);await w;o.releaseSlot();o.releaseSlot();
    console.log(JSON.stringify([o.stoppers.size,o.running,o.queue.length]));})();`;
  const r = cp482.spawnSync(process.execPath, ['-e', code], { env: { ...process.env, OPENDUET_SANDBOX: 'off', OPENDUET_MAX_CONCURRENT: '1' }, encoding: 'utf8' });
  assert.equal(r.stdout.trim(), '[0,0,0]', r.stderr);
});

test('v4.8.3 O5: đóng ABA của delete_file: thư mục cha ra/vào ở MỌI khe quanh lần nhìn đầu vẫn không xoá file ngoài repo', { skip: !HAS_PROC && 'cần /proc (Linux)' }, () => {
  // Ở mỗi lời gọi fs liên quan tới entry/thư mục cha, thư mục được đặt "ngoài" hay "trong" theo từng bit của mask.
  // File ngoài repo (OUTSIDE) chỉ tồn tại dưới tên entry khi thư mục đang ở ngoài.
  const names = ['openSync', 'lstatSync', 'readlinkSync', 'renameSync', 'linkSync', 'fstatSync'];
  const real = Object.fromEntries(names.map((n) => [n, fs[n]]));
  let deleted = 0; let denied = 0;
  for (let mask = 0; mask < 1024; mask++) {
    const root = tmpDir('od-aba2-'); const out = tmpDir('od-aba2-out-');
    try {
      const p = path.join(root, 'p'); const m = path.join(out, 'm'); const s = path.join(out, 's'); const held = path.join(out, 'held');
      fs.mkdirSync(p); fs.writeFileSync(path.join(p, 'w'), 'INSIDE'); fs.writeFileSync(s, 'OUTSIDE');
      const ft = new FileTools(root, true); const abs = path.join(root, 'p', 'w'); const dfd = ft.openParentDir(abs, false);
      let isOut = false; let step = 0;
      const mv = (a, b) => { try { real.renameSync(a, b); return true; } catch { return false; } };
      const place = (want) => {
        if (want === isOut) return; isOut = want;
        if (want) { mv(p, m); mv(path.join(m, 'w'), held); mv(s, path.join(m, 'w')); } else { mv(path.join(m, 'w'), s); mv(held, path.join(m, 'w')); mv(m, p); }
      };
      for (const n of names) fs[n] = (...a) => { place(Boolean(mask & (1 << Math.min(step++, 9)))); return real[n](...a); };
      let ok = false;
      try { ft.unlinkAtIfSame(dfd, 'w'); ok = true; } catch { /* từ chối */ } finally { Object.assign(fs, real); }
      if (ok) deleted++; else denied++;
      fs.closeSync(dfd);
      const all = cp482.execFileSync('grep', ['-rl', 'OUTSIDE', root, out], { encoding: 'utf8' }).trim().split('\n');
      assert.equal(all.length, 1, `mask ${mask}: file ngoài repo phải còn đúng một bản`);
    } finally { Object.assign(fs, real); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(out, { recursive: true, force: true }); }
  }
  assert.ok(deleted > 0 && denied > 0, `${deleted}/${denied}`);
});
