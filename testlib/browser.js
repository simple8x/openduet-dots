'use strict';
// Hạn mức trình duyệt và hạn mức thời gian cứng dùng chung cho test (v5.3.3: tách khỏi v52-browser.test.js).
const fs = require('fs');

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
// v5.3.3 (F5): tài nguyên đăng ký SAU khi đã hết hạn (vd trình duyệt mở xong muộn) bị diệt ngay lúc đăng ký; reg.expired cho
// phần thân biết để dừng sớm. Tài nguyên phải đăng ký lúc sinh (boot({ onChild }), không phải sau khi chờ xong.
function hardDeadline(ms, body) {
  const killers = [];
  let expired = false;
  const kill1 = (k) => { try { k(); } catch { /* đã chết */ } };
  const reg = (kill) => { if (expired) kill1(kill); else killers.push(kill); };
  Object.defineProperty(reg, 'expired', { get: () => expired });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      for (const k of killers.splice(0)) kill1(k);
      reject(new Error(`hết hạn mức thời gian trình duyệt (${ms} ms, cả vòng đời): đã diệt tài nguyên; không kết luận thành công`));
    }, ms);
  });
  const run = Promise.resolve().then(() => body(reg));
  run.catch(() => {}); // lỗi sau khi đã hết hạn không làm hỏng tiến trình test
  return Promise.race([run, timeout]).finally(() => clearTimeout(timer));
}
module.exports = { budget, hardDeadline, CAPS, capsWhy, findBrowser };
