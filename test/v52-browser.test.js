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
// v5.3.2 (B5): hạn mức thời gian CỨNG cho cả vòng đời (khởi động server, mở trình duyệt, các bước, dọn dẹp). Hết hạn: diệt
// ngay (SIGKILL, đồng bộ) mọi tài nguyên đã đăng ký rồi FAIL, không chờ thao tác đang treo. Dọn dẹp cũng nằm trong hạn mức.
function hardDeadline(ms, body) {
  const killers = [];
  const reg = (kill) => { killers.push(kill); };
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      for (const k of killers.splice(0)) { try { k(); } catch { /* đã chết */ } }
      reject(new Error(`hết hạn mức thời gian trình duyệt (${ms} ms, cả vòng đời): đã diệt tài nguyên; không kết luận thành công`));
    }, ms);
  });
  const run = Promise.resolve().then(() => body(reg));
  run.catch(() => {}); // lỗi sau khi đã hết hạn không làm hỏng tiến trình test
  return Promise.race([run, timeout]).finally(() => clearTimeout(timer));
}
module.exports = { budget, hardDeadline, CAPS };

test('v5.2 P2 trình duyệt thật: đăng nhập, mở giao diện, giao việc hỏi đáp, thấy việc xong; không lỗi console/trang', { timeout: (CAPS.wallMs || 0) + 60000, skip: (!required && ((!found.pw && found.why) || capsWhy)) || false }, async () => {
  assert.ok(found.pw, `OD_REQUIRE_BROWSER=1 nhưng ${found.why}`);
  assert.ok(!capsWhy, `OD_REQUIRE_BROWSER=1 nhưng ${capsWhy}`);
  const errors = [];
  await hardDeadline(CAPS.wallMs, async (reg) => {
    const b = budget();
    const s = await boot();
    reg(() => s.hardKill());
    await s.repo({ cwd: makeRepo() });
    const browser = await found.pw.chromium.launch({ ...found.launch, timeout: b.left() });
    reg(() => browser.process()?.kill('SIGKILL'));
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      page.setDefaultTimeout(CAPS.wallMs);
      page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
      page.on('pageerror', (e) => errors.push(`page: ${e.message}`));
      await b.step((t) => page.goto(`http://127.0.0.1:${s.port}/`, { timeout: t }));
      await b.step((t) => page.fill('#pin', PIN, { timeout: t }));
      await b.step((t) => page.click('#login-form button', { timeout: t }));
      await b.step((t) => page.waitForSelector('#app:not([hidden])', { timeout: t }));
      await b.step((t) => page.fill('#chat-input', '?xin chào', { timeout: t }));
      await b.step((t) => page.press('#chat-input', 'Enter', { timeout: t }));
      await b.step((t) => page.waitForSelector('.task.done', { timeout: t }));
      assert.match(await b.step((t) => page.textContent('.task.done .result', { timeout: t })), /TRA-LOI/);
      await b.step((t) => page.click('header nav button[data-tab="settings"]', { timeout: t }));
      await b.step((t) => page.waitForSelector('#tab-settings h3', { timeout: t }));
      await context.close();
    } finally { await browser.close(); await s.kill(); }
  });
  assert.deepEqual(errors, []);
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

test('v5.3.2 B5 hạn mức cứng cả vòng đời: thao tác treo (kể cả lúc khởi động hoặc dọn dẹp) bị diệt và FAIL đúng hạn', async () => {
  const { spawn } = require('child_process');
  for (const where of ['khởi động', 'bước', 'dọn dẹp']) {
    let child; const t0 = Date.now();
    await assert.rejects(hardDeadline(300, async (reg) => {
      child = spawn('sleep', ['30']); reg(() => child.kill('SIGKILL')); // tài nguyên thật cần diệt
      if (where === 'dọn dẹp') { try { /* bước xong */ } finally { await new Promise(() => {}); } }
      await new Promise(() => {}); // treo vĩnh viễn
    }), /hết hạn mức thời gian trình duyệt \(300 ms, cả vòng đời\)/, where);
    const dt = Date.now() - t0;
    assert.ok(dt < 1500, `${where}: FAIL sau ${dt} ms`);
    await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r)));
    assert.equal(child.signalCode, 'SIGKILL', `${where}: tài nguyên bị diệt`);
  }
});
