'use strict';
// WR0 W12: the ACTUAL owner room panel in a real browser (Chromium via Playwright, same gate as v52-browser): two rooms,
// live timeline update on push (no reload, no polling), and room isolation. Fixture-only: no provider, no live agent.
// Missing Playwright/Chromium: SKIP with the reason (never a pass), unless OD_REQUIRE_BROWSER=1 (CI) where it is FAIL.
process.env.OPENDUET_SANDBOX = 'off';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { PIN } = require('../testlib/e2e');
const W = require('../testlib/workroom');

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
const capInt = (v) => (/^[1-9][0-9]*$/.test(String(v || '')) ? Number(v) : null);
const CAPS = { steps: capInt(process.env.OD_BROWSER_MAX_STEPS), wallMs: capInt(process.env.OD_BROWSER_WALL_MS) };
const capsWhy = CAPS.steps && CAPS.wallMs ? '' : 'chưa đặt OD_BROWSER_MAX_STEPS và OD_BROWSER_WALL_MS (giới hạn bắt buộc, không có mặc định)';
function budget() {
  let steps = 0; const deadline = Date.now() + CAPS.wallMs;
  const left = () => { const ms = deadline - Date.now(); if (ms <= 0) throw new Error(`hết hạn mức thời gian trình duyệt (${CAPS.wallMs} ms): không kết luận thành công`); return ms; };
  return { left, step: async (fn) => { if (++steps > CAPS.steps) throw new Error(`hết hạn mức số bước trình duyệt (${CAPS.steps}): không kết luận thành công`); left(); return fn(left()); } };
}
const { runWithDeadline } = require('../testlib/process-deadline');

async function panel() {
  const errors = []; const b = budget(); let s, browser;
  try {
    s = await W.labServer();
    const repo = W.fixtureRepo();
    const A = await W.setupRoom(s, { repo, title: 'Phong A' });
    const B = await W.setupRoom(s, { repo, title: 'Phong B' });
    browser = await found.pw.chromium.launch({ ...found.launch, timeout: b.left() });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(CAPS.wallMs);
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`page: ${e.message}`));
    let requests = 0; page.on('request', (r) => { if (r.url().includes('/api/workroom/rooms/') && r.url().includes('/events')) requests++; });
    await b.step((t) => page.goto(`http://127.0.0.1:${s.port}/`, { timeout: t }));
    await b.step((t) => page.fill('#pin', PIN, { timeout: t }));
    await b.step((t) => page.click('#login-form button', { timeout: t }));
    await b.step((t) => page.waitForSelector('#app:not([hidden])', { timeout: t }));
    await b.step((t) => page.click('header nav button[data-tab="workroom"]', { timeout: t }));
    await b.step((t) => page.waitForFunction(() => document.querySelectorAll('.wr-room').length === 2, null, { timeout: t }));
    await b.step((t) => page.click(`.wr-room[data-room="${A.room}"]`, { timeout: t }));
    await b.step((t) => page.waitForFunction((id) => document.querySelector('.wr-timeline')?.dataset.room === id && document.querySelectorAll('.wr-ev').length === 1, A.room, { timeout: t }));
    const members = await b.step((t) => page.textContent('.wr-members', { timeout: t }));
    assert.match(members, /plan \(planner\).*wri \(writer\).*rev \(reviewer\)/);
    // push: commit to room A from outside the browser; the panel must show it without reload or polling
    const t0 = Date.now();
    const r = await W.api(s, A.tokens.plan, 'POST', `/api/workroom/rooms/${A.room}/events`, W.assignProposal(A.pin, 'ui1'));
    assert.equal(r.status, 201);
    await b.step((t) => page.waitForSelector('.wr-ev.wr-task-assigned', { timeout: t }));
    const uiDelayMs = Date.now() - t0;
    // isolation: an event in room B never appears in room A's timeline
    await W.api(s, B.tokens.plan, 'POST', `/api/workroom/rooms/${B.room}/events`, { ...W.assignProposal(B.pin, 'only-b'), payload: { assignee: 'wri', contract: { ...W.CONTRACT, title: 'CHI-PHONG-B' } } });
    await W.api(s, A.tokens.wri, 'POST', `/api/workroom/rooms/${A.room}/notes`, { text: 'tien do 50%' });
    await b.step((t) => page.waitForSelector('.wr-note', { timeout: t }));
    const aText = await b.step((t) => page.textContent('#tab-workroom', { timeout: t }));
    assert.ok(!aText.includes('CHI-PHONG-B'), 'room B event leaked into room A');
    assert.equal(await b.step(() => page.locator('.wr-ev').count()), 2, 'a note is not a timeline event');
    await b.step((t) => page.click(`.wr-room[data-room="${B.room}"]`, { timeout: t }));
    await b.step((t) => page.waitForFunction((id) => document.querySelector('.wr-timeline')?.dataset.room === id && document.body.textContent.includes('CHI-PHONG-B'), B.room, { timeout: t }));
    assert.ok(!(await b.step((t) => page.textContent('#tab-workroom', { timeout: t }))).includes('tien do 50%'), 'room A note leaked into room B');
    // the existing Tasks tab still renders
    await b.step((t) => page.click('header nav button[data-tab="tasks"]', { timeout: t }));
    await b.step((t) => page.waitForSelector('#tab-tasks:not([hidden])', { timeout: t }));
    console.log(`W12 raw: uiPushDelayMs=${uiDelayMs} eventListPolls=${requests} rooms=2`);
    assert.equal(requests, 0, 'the panel never polls the event list');
    await context.close();
  } finally {
    try { if (browser) await browser.close(); } finally { if (s) await s.kill(); }
  }
  assert.deepEqual(errors, []);
}
if (process.env.OD_BROWSER_SMOKE_CHILD === '1') {
  panel().catch((err) => { console.error(err); process.exitCode = 1; });
} else {
  test('W12 room panel in a real browser: live timeline on push, two rooms isolated, no console errors', { timeout: (CAPS.wallMs || 0) + 60000, skip: (!required && ((!found.pw && found.why) || capsWhy || process.platform !== 'linux')) || false }, async (t) => {
    assert.ok(found.pw, `OD_REQUIRE_BROWSER=1 nhưng ${found.why}`);
    assert.ok(!capsWhy, `OD_REQUIRE_BROWSER=1 nhưng ${capsWhy}`);
    const env = { ...process.env, OD_BROWSER_SMOKE_CHILD: '1' };
    delete env.NODE_TEST_CONTEXT;
    let out = '';
    await runWithDeadline(CAPS.wallMs, process.execPath, [__filename], { env, onOutput: (x) => { out += x; } });
    const raw = /W12 raw:[^\n]*/.exec(out); if (raw) t.diagnostic(raw[0]);
  });
}
