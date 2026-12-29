'use strict';
// Smoke test trình duyệt thật (v5.2, P2): đăng nhập, mở giao diện, giao một việc hỏi đáp an toàn, thấy việc xong.
// Lỗi console hoặc lỗi trang làm test fail. Thiếu Playwright/Chromium: SKIP kèm lý do (không bao giờ tính là pass),
// trừ khi OD_REQUIRE_BROWSER=1 (CI) thì thiếu trình duyệt là FAIL.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { PIN, makeRepo, boot } = require('../testlib/e2e');

function findBrowser() {
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(require.resolve('playwright/package.json'), 'utf8')); } catch { return { why: 'chưa cài Playwright' }; }
  const need = Number((/(\d+)/.exec(pkg.engines?.node || '0') || [0, 0])[1]);
  if (Number(process.versions.node.split('.')[0]) < need) return { why: `Playwright ${pkg.version} cần Node >= ${need}` };
  let pw;
  try { pw = require('playwright'); } catch (err) { return { why: `không nạp được Playwright: ${err.message.split('\n')[0]}` }; }
  // v5.3: OD_CHROMIUM_PATH = Chromium cài từ nguồn khác (vd npm @sparticuz/chromium khi máy không tải được bản của Playwright).
  // v5.3.1: bỏ --single-process (Chromium tự đóng khi chạy bằng tài khoản thường).
  const exe = process.env.OD_CHROMIUM_PATH;
  if (exe) return fs.existsSync(exe) ? { pw, version: pkg.version, launch: { executablePath: exe, args: ['--no-sandbox', '--disable-gpu'] } } : { why: `OD_CHROMIUM_PATH=${exe} không tồn tại` };
  try { if (!fs.existsSync(pw.chromium.executablePath())) return { why: `Playwright ${pkg.version} chưa có Chromium (chạy: npx playwright install chromium)` }; } catch { return { why: 'không tìm được Chromium' }; }
  return { pw, version: pkg.version, launch: {} };
}
const found = findBrowser();
const required = process.env.OD_REQUIRE_BROWSER === '1';
// v5.3.1 (quyết định: trình duyệt phải có giới hạn số bước, thời gian thực và ngân sách; con số hoãn lại): không có số mặc định
// trong mã. Thiếu OD_BROWSER_MAX_STEPS hoặc OD_BROWSER_WALL_MS: SKIP (hoặc FAIL khi OD_REQUIRE_BROWSER=1). Hết hạn mức: FAIL,
// không bao giờ coi là thành công. Số dùng khi chạy thử/CI chỉ là số thử nghiệm, không phải mặc định cho VPS.
const capInt = (v) => (/^[1-9][0-9]*$/.test(String(v || '')) ? Number(v) : null);
const CAPS = { steps: capInt(process.env.OD_BROWSER_MAX_STEPS), wallMs: capInt(process.env.OD_BROWSER_WALL_MS) };
const capsWhy = CAPS.steps && CAPS.wallMs ? '' : 'chưa đặt OD_BROWSER_MAX_STEPS và OD_BROWSER_WALL_MS (giới hạn bắt buộc, không có mặc định)';
function budget() {
  let steps = 0; const deadline = Date.now() + CAPS.wallMs;
  const left = () => { const ms = deadline - Date.now(); if (ms <= 0) throw new Error(`hết hạn mức thời gian trình duyệt (${CAPS.wallMs} ms): không kết luận thành công`); return ms; };
  return { left, step: async (fn) => { if (++steps > CAPS.steps) throw new Error(`hết hạn mức số bước trình duyệt (${CAPS.steps}): không kết luận thành công`); left(); return fn(left()); }, get steps() { return steps; } };
}
// Supervise the entire smoke scenario in a separate process from the
// instant it is spawned. No browser.process() (not a Playwright Browser API).
const { runWithDeadline, proc } = require('../testlib/process-deadline');
async function smoke() {
  const errors = [];
  const b = budget();
  const fixture = require('../testlib/aios-status-fixture').fileFixture();
  let s, browser;
  try {
    s = await boot({ env: fixture.env });
    // Verify the test setup before waiting on the DOM. A failed pin or missing
    // startup config is a direct test failure, not a 60-second selector timeout.
    const state = await b.step(() => s.state());
    assert.equal(state.aiosReference?.current, 'UNAVAILABLE');
    assert.equal(state.aiosReference?.history?.cases, 18);
    await s.repo({ cwd: makeRepo() });
    browser = await found.pw.chromium.launch({ ...found.launch, timeout: b.left() });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(CAPS.wallMs);
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`page: ${e.message}`));
    await b.step((t) => page.goto(`http://127.0.0.1:${s.port}/`, { timeout: t }));
    await b.step((t) => page.fill('#pin', PIN, { timeout: t }));
    await b.step((t) => page.click('#login-form button', { timeout: t }));
    await b.step((t) => page.waitForSelector('#app:not([hidden])', { timeout: t }));
    await b.step((t) => page.waitForSelector('#aios-reference', { timeout: t }));
    const reference = await b.step((t) => page.textContent('#aios-reference', { timeout: t }));
    assert.match(reference, /CHƯA XÁC MINH/);
    assert.match(reference, /Orchestra lịch sử: PASS · 18 ca · production HOLD/);
    assert.equal(await b.step(() => page.locator('#aios-reference button').count()), 0);
    assert.equal(await b.step(() => page.locator('.task').count()), 0);
    await b.step((t) => page.fill('#chat-input', '?xin chào', { timeout: t }));
    await b.step((t) => page.press('#chat-input', 'Enter', { timeout: t }));
    await b.step((t) => page.waitForSelector('.task.done', { timeout: t }));
    assert.match(await b.step((t) => page.textContent('.task.done .result', { timeout: t })), /TRA-LOI/);
    await b.step((t) => page.click('header nav button[data-tab="settings"]', { timeout: t }));
    await b.step((t) => page.waitForSelector('#tab-settings h3', { timeout: t }));
    await context.close();
  } finally {
    try { if (browser) await browser.close(); } finally {
      try { if (s) await s.kill(); } finally { fixture.clean(); }
    }
  }
  assert.deepEqual(errors, []);
}
if (process.env.OD_BROWSER_SMOKE_CHILD === '1') {
  smoke().catch((err) => { console.error(err); process.exitCode = 1; });
} else {
test('v5.2 P2 trình duyệt thật: đăng nhập, mở giao diện, giao việc hỏi đáp, thấy việc xong; không lỗi console/trang', { timeout: (CAPS.wallMs || 0) + 60000, skip: (!required && ((!found.pw && found.why) || capsWhy || process.platform !== 'linux')) || false }, async () => {
  assert.ok(found.pw, `OD_REQUIRE_BROWSER=1 nhưng ${found.why}`);
  assert.ok(!capsWhy, `OD_REQUIRE_BROWSER=1 nhưng ${capsWhy}`);
  assert.equal(process.platform, 'linux', 'cần bộ giám sát tiến trình Linux');
  const env = { ...process.env, OD_BROWSER_SMOKE_CHILD: '1' };
  delete env.NODE_TEST_CONTEXT;
  await runWithDeadline(CAPS.wallMs, process.execPath, [__filename], { env });
});

test('v5.3.1 giới hạn trình duyệt: hết số bước hoặc hết thời gian là FAIL, không phải thành công', { skip: capsWhy ? 'không cần trình duyệt; chỉ cần giới hạn được đặt' : false }, async () => {
  const saved = { ...CAPS };
  try {
    Object.assign(CAPS, { steps: 2, wallMs: 10000 }); // số thử nghiệm cho riêng phép thử này
    const b = budget();
    await b.step(async () => 1); await b.step(async () => 2);
    await assert.rejects(b.step(async () => 3), /hết hạn mức số bước/);
    Object.assign(CAPS, { steps: 100, wallMs: 30 });
    const c = budget();
    await new Promise((r) => setTimeout(r, 60));
    await assert.rejects(c.step(async () => 'ok'), /hết hạn mức thời gian/);
  } finally { Object.assign(CAPS, saved); }
});

test('audit B5: deadline kills and reaps descendants even if startup or cleanup never returns', { skip: process.platform !== 'linux' }, async () => {
  for (const where of ['server startup', 'browser launch', 'step', 'cleanup']) {
    let pid;
    const t0 = Date.now();
    const code = `const child=require('child_process').spawn('sleep',['30'],{detached:true,stdio:'ignore'}); console.log(child.pid); ${where === 'step' ? 'for(;;){}' : 'setInterval(()=>{},1000)'}`;
    await assert.rejects(runWithDeadline(350, process.execPath, ['-e', code], {
      onOutput: (text) => { if (/^\d+\s*$/.test(text)) pid = Number(text.trim()); }
    }), /hết hạn mức thời gian trình duyệt \(350 ms, cả vòng đời\)/, where);
    assert.ok(pid, where);
    assert.ok(Date.now() - t0 < 3000, where);
    assert.ok(!proc(pid) || ['Z', 'X'].includes(proc(pid).state), `${where}: descendant ${pid} survived`);
  }
});
}
module.exports = { budget, CAPS };
