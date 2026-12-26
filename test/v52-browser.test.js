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
  const exe = process.env.OD_CHROMIUM_PATH;
  if (exe) return fs.existsSync(exe) ? { pw, version: pkg.version, launch: { executablePath: exe, args: ['--no-sandbox', '--disable-gpu', '--no-zygote', '--single-process'] } } : { why: `OD_CHROMIUM_PATH=${exe} không tồn tại` };
  try { if (!fs.existsSync(pw.chromium.executablePath())) return { why: `Playwright ${pkg.version} chưa có Chromium (chạy: npx playwright install chromium)` }; } catch { return { why: 'không tìm được Chromium' }; }
  return { pw, version: pkg.version, launch: {} };
}
const found = findBrowser();
const required = process.env.OD_REQUIRE_BROWSER === '1';

test('v5.2 P2 trình duyệt thật: đăng nhập, mở giao diện, giao việc hỏi đáp, thấy việc xong; không lỗi console/trang', { timeout: 90000, skip: !found.pw && !required && found.why }, async () => {
  assert.ok(found.pw, `OD_REQUIRE_BROWSER=1 nhưng ${found.why}`);
  const s = await boot();
  await s.repo({ cwd: makeRepo() });
  const browser = await found.pw.chromium.launch(found.launch);
  const errors = [];
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`page: ${e.message}`));
    await page.goto(`http://127.0.0.1:${s.port}/`);
    await page.fill('#pin', PIN);
    await page.click('#login-form button');
    await page.waitForSelector('#app:not([hidden])');
    await page.fill('#chat-input', '?xin chào');
    await page.press('#chat-input', 'Enter');
    await page.waitForSelector('.task.done', { timeout: 30000 });
    assert.match(await page.textContent('.task.done .result'), /TRA-LOI/);
    await page.click('header nav button[data-tab="settings"]');
    await page.waitForSelector('#tab-settings h3');
    await context.close();
  } finally { await browser.close(); }
  assert.deepEqual(errors, []);
});
