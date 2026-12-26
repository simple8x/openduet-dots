'use strict';
// Smoke test trình duyệt thật (v5.2, P2): đăng nhập, mở giao diện, giao một việc hỏi đáp an toàn, thấy việc xong.
// Lỗi console hoặc lỗi trang làm test fail. Thiếu Playwright/Chromium: SKIP kèm lý do (không bao giờ tính là pass),
// trừ khi OD_REQUIRE_BROWSER=1 (CI) thì thiếu trình duyệt là FAIL.
const { test } = require('node:test');
const assert = require('node:assert');
const { PIN, makeRepo, boot } = require('../testlib/e2e');

const { budget, hardDeadline, CAPS, capsWhy, findBrowser } = require('../testlib/browser');
const found = findBrowser();
const required = process.env.OD_REQUIRE_BROWSER === '1';


test('v5.2 P2 trình duyệt thật: đăng nhập, mở giao diện, giao việc hỏi đáp, thấy việc xong; không lỗi console/trang', { timeout: (CAPS.wallMs || 0) + 60000, skip: (!required && ((!found.pw && found.why) || capsWhy)) || false }, async () => {
  assert.ok(found.pw, `OD_REQUIRE_BROWSER=1 nhưng ${found.why}`);
  assert.ok(!capsWhy, `OD_REQUIRE_BROWSER=1 nhưng ${capsWhy}`);
  const errors = [];
  await hardDeadline(CAPS.wallMs, async (reg) => {
    const b = budget();
    const s = await boot({ onChild: reg });
    await s.repo({ cwd: makeRepo() });
    if (reg.expired) return;
    // v5.3.3 (F5): Browser của Playwright không có process(); trước đây hàm diệt ném lỗi (bị nuốt) nên hết hạn KHÔNG diệt được
    // Chromium. Mở bằng launchServer để có tiến trình thật mà diệt, rồi kết nối tới nó.
    const server = await found.pw.chromium.launchServer({ ...found.launch, timeout: b.left() });
    reg(() => server.process().kill('SIGKILL'));
    if (reg.expired) return;
    const browser = await found.pw.chromium.connect(server.wsEndpoint(), { timeout: b.left() });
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
    } finally { await browser.close(); await server.close(); await s.kill(); }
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

test('v5.3.3 F5 trình duyệt thật: hết hạn trong lúc Chromium đang mở; trình duyệt mở xong SAU hạn bị diệt ngay lúc đăng ký, không còn tiến trình', { timeout: 60000, skip: (!required && !found.pw && found.why) || false }, async () => {
  assert.ok(found.pw, `OD_REQUIRE_BROWSER=1 nhưng ${found.why}`);
  let browser = null; let pid = null;
  try {
  await assert.rejects(hardDeadline(1, async (reg) => { // 1 ms: số thử nghiệm; Chromium (ấm) mở mất vài chục ms, nên hết hạn khi đang mở
    browser = await found.pw.chromium.launchServer({ ...found.launch, timeout: 30000 });
    pid = browser.process().pid;
    reg(() => browser.process().kill('SIGKILL'));
  }), /hết hạn mức thời gian trình duyệt \(1 ms/);
  const end = Date.now() + 30000;
  while (!pid && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  assert.ok(pid, 'Chromium đã mở (sau hạn)');
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  while (alive() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(), false, 'Chromium mở muộn đã bị diệt');
  } finally { if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* đã chết */ } } } // test lỗi cũng không để lại Chromium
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
