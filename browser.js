'use strict';

const { scrubSecrets } = require('./redact');

let playwright = null;
try {
  playwright = require('playwright');
} catch (_) {
  playwright = null;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildPreviewSvg({ dotName, url, title, status, note }) {
  const safeUrl = escapeXml(String(url || 'about:blank').slice(0, 74));
  const safeTitle = escapeXml(String(title || 'Trang xem trước (Chế độ chưa cài Playwright)').slice(0, 56));
  const safeNote = escapeXml(String(note || 'Chạy: npm run install:browser để bật Chromium thật.').slice(0, 86));
  const safeStatus = escapeXml(status || 'READY');
  const time = escapeXml(new Date().toLocaleTimeString('vi-VN', { hour12: false }));

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 460" width="800" height="460">
    <rect width="800" height="460" fill="#0B1120"/>
    <rect x="0" y="0" width="800" height="52" fill="#1E293B"/>
    <circle cx="24" cy="26" r="6" fill="#EF4444"/>
    <circle cx="44" cy="26" r="6" fill="#F59E0B"/>
    <circle cx="64" cy="26" r="6" fill="#22C55E"/>
    <rect x="90" y="12" width="600" height="28" rx="8" fill="#0F172A"/>
    <text x="106" y="31" fill="#93C5FD" font-family="monospace" font-size="13">${safeUrl}</text>
    <rect x="704" y="12" width="80" height="28" rx="8" fill="#0284C7"/>
    <text x="744" y="31" text-anchor="middle" fill="#FFFFFF" font-family="sans-serif" font-size="11" font-weight="bold">${safeStatus}</text>
    <rect x="36" y="84" width="728" height="336" rx="16" fill="#111827" stroke="#334155" stroke-width="1.5"/>
    <text x="64" y="138" fill="#38BDF8" font-family="sans-serif" font-size="14" font-weight="bold">DOT BROWSER · ${escapeXml(dotName || 'Dot')}</text>
    <text x="64" y="182" fill="#F8FAFC" font-family="sans-serif" font-size="24" font-weight="bold">${safeTitle}</text>
    <rect x="64" y="210" width="672" height="1" fill="#26344F"/>
    <text x="64" y="250" fill="#CBD5E1" font-family="sans-serif" font-size="15">${safeNote}</text>
    <text x="64" y="294" fill="#94A3B8" font-family="monospace" font-size="13">Chụp lúc: ${time}</text>
    <rect x="64" y="330" width="220" height="44" rx="10" fill="#1E293B" stroke="#38BDF8"/>
    <text x="174" y="357" text-anchor="middle" fill="#38BDF8" font-family="sans-serif" font-size="13" font-weight="bold">Live Preview Active</text>
  </svg>`;
}

function browserError(err) {
  const first = String(err.message || err).split('\n')[0]; // các dòng sau có thể chứa giá trị vừa điền
  const missing = /Executable doesn't exist|executable doesn't exist/.test(err.message || '');
  return Object.assign(new Error(missing ? 'Chưa có Chromium. Chạy: npm run install:browser' : first), { status: 422 });
}

function normalizeUrl(raw) {
  let url = String(raw || '').trim();
  if (!url) throw browserError(new Error('URL không được để trống.'));
  if (!/^https?:\/\//i.test(url)) {
    url = (/^(localhost|127\.|\[::1\])/i.test(url) ? 'http://' : 'https://') + url;
  }
  try { return new URL(url).href; } catch { throw browserError(new Error('URL không hợp lệ.')); }
}

const isSecret = (t) => scrubSecrets(t) !== t;
const LOCAL = /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[(::1?|f[cd]|fe80|::ffff:))/i;
const isPrivate = (u) => { try { const h = new URL(u).hostname; return LOCAL.test(h) || !/[.:]/.test(h); } catch { return true; } };
const isSelf = (u, port) => { try { const x = new URL(u); return isPrivate(u) && String(x.port || (x.protocol === 'https:' ? 443 : 80)) === String(port); } catch { return false; } };
const isWeb = (u) => /^https?:/i.test(u);
// Danh sách này không thể đủ. Nút không khớp vẫn phải qua Auto-review, nên sót từ ở đây không thành "tự chạy".
const RISKY = /gửi|đăng (bài|ký)|thanh toán|\bmua\b|đặt (hàng|mua|chỗ)|xoá|xóa|huỷ|hủy|chuyển (tiền|khoản)|ký tên|xác nhận|đồng ý|\b(send|post|publish|submit|pay|buy|order|checkout|purchase|delete|remove|cancel|transfer|confirm|sign up|subscribe|accept|agree|authorize|allow|grant)\b/i;
const KEYS = ['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp'];

// Đổi lệnh của model thành hành động có loại rõ ràng cho Gate. Loại do code suy ra từ trang, không do model tự khai.
function classify(act, obs, port) {
  const el = ['click', 'type', 'select', 'press'].includes(act.cmd) ? obs.items[act.ref] : null;
  if (['click', 'type', 'select', 'press'].includes(act.cmd) && (!Number.isInteger(act.ref) || !el)) throw new Error(`không có phần tử [${act.ref}]`);
  const name = el && `"${el.label || el.role}"`;
  const at = { target: obs.url };
  const go = (url, summary) => ({ kind: isSelf(url, port) ? 'browser.self' : isSecret(url) ? 'secret.share' : isPrivate(url) ? 'browser.open_private' : 'browser.open', target: url, summary });
  switch (act.cmd) {
    case 'open': { const url = normalizeUrl(act.url); return go(url, `mở ${url}`); }
    case 'scroll': case 'back': return { ...at, kind: 'browser.view', summary: act.cmd === 'back' ? 'quay lại' : `cuộn ${act.dir === 'up' ? 'lên' : 'xuống'}` };
    case 'type': case 'select': {
      const text = String(act.text ?? '');
      if (!el.editable) throw new Error(`${name} không nhập được`);
      return { ...at, kind: el.credential ? 'browser.credential' : isSecret(text) ? 'secret.share' : 'browser.type', summary: el.credential ? `điền ${name}` : `nhập vào ${name}`, detail: el.credential ? '' : text };
    }
    case 'press':
      if (!KEYS.includes(act.key)) throw new Error(`phím "${act.key}" không được hỗ trợ`);
      if (act.key !== 'Enter') return { ...at, kind: 'browser.view', summary: `nhấn ${act.key}` };
      return { ...at, kind: el.credential || !el.search ? 'browser.submit' : 'browser.button', summary: `nhấn Enter ở ${name}`, detail: el.form };
    case 'click': {
      if (el.credential) return { ...at, kind: 'browser.credential', summary: `điền ${name}` };
      const base = { ...at, summary: `bấm ${name}`, detail: el.form };
      if (RISKY.test(el.label) || (el.submit && !el.search)) return { ...base, kind: 'browser.submit' };
      if (el.href && isWeb(el.href)) { const g = go(el.href, `bấm liên kết ${name} → ${el.href}`); return g.kind === 'browser.open' ? { ...g, kind: 'browser.link' } : g; }
      return { ...base, kind: el.editable ? 'browser.view' : 'browser.button' };
    }
    default: throw new Error(`lệnh "${act.cmd}" không tồn tại`);
  }
}

// Chạy trong trang. Trả về các node thật (giữ handle) cùng mô tả; ô nhạy cảm không bao giờ trả giá trị.
function collect() {
  const seen = (e) => { const r = e.getBoundingClientRect(); const c = getComputedStyle(e); return r.width > 1 && r.height > 1 && c.visibility !== 'hidden' && c.display !== 'none' && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth; };
  return [...document.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,summary,[contenteditable=""],[contenteditable=true],[role=button],[role=link],[role=menuitem],[role=option],[role=tab],[role=checkbox],[onclick]')].filter(seen);
}
function describe(e) {
  const t = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const type = (e.getAttribute('type') || '').toLowerCase();
  const secret = (x) => x.type === 'password' || /password|one-time-code|cc-/.test(x.getAttribute('autocomplete') || '') || /passw|mật ?khẩu|\botp\b|\bpin\b|cvv|cvc|card.?num|số thẻ/i.test([x.name, x.id, x.placeholder, x.getAttribute('aria-label')].join(' '));
  const editable = e.matches('textarea,select,[contenteditable=""],[contenteditable=true],input:not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=checkbox]):not([type=radio])');
  const f = e.form || e.closest('form');
  const credential = editable && secret(e);
  const val = (x) => (secret(x) ? (x.value ? '(đã điền, ẩn)' : '') : t(x.type === 'select-one' ? x.selectedOptions[0]?.text : x.value ?? x.textContent));
  return {
    role: e.getAttribute('role') || (editable ? 'ô nhập' : e.tagName.toLowerCase()),
    label: t(e.getAttribute('aria-label') || e.labels?.[0]?.innerText || (editable ? e.placeholder || e.name : e.innerText || e.value || e.title || e.querySelector('img')?.alt)),
    href: e.tagName === 'A' ? e.href : '',
    editable, credential,
    value: editable ? val(e) : '',
    submit: Boolean(f) && (type === 'submit' || type === 'image' || (e.tagName === 'BUTTON' && !type)),
    search: Boolean(f) && (f.method || 'get').toLowerCase() === 'get' && ![...f.elements].some(secret),
    form: f ? [...f.elements].filter((x) => x.name && !['hidden', 'submit', 'button'].includes(x.type)).map((x) => `${x.name}=${x.type === 'checkbox' || x.type === 'radio' ? (x.checked ? 'có' : 'không') : val(x)}`) : null,
  };
}

// Một hàm duy nhất gửi sang trang: đọc cả danh sách trong một lượt nên không bị lẫn trạng thái giữa các phần tử.
const describeAll = new Function('list', `return list.map(${describe})`);
const VIEWPORT = { width: 1280, height: 720 };

class DotBrowserManager {
  constructor({ port = 0, onFrame = () => {} } = {}) {
    this.port = port;
    this.onFrame = onFrame;
    this.launching = null; // Promise<Browser>, dùng chung để không bao giờ mở 2 Chromium
    this.sessions = new Map(); // dotId -> phiên riêng của Dot
  }

  hasPlaywright() {
    return Boolean(playwright);
  }

  ensureSession(dotId, dotName) {
    let s = this.sessions.get(dotId);
    if (s) return s;
    s = { dotId, dotName: dotName || dotId, url: 'about:blank', mode: playwright ? 'chromium' : 'preview', page: null, context: null, queue: Promise.resolve(), epoch: 0, human: false, waiters: [], hosts: new Set() };
    this.sessions.set(dotId, s);
    this.preview(s, {
      title: 'Trình duyệt riêng của Dot đã sẵn sàng',
      status: 'IDLE',
      note: playwright ? 'Nhập URL hoặc gõ /browse <url> để Dot mở trang.' : 'Chế độ Preview. Chạy: npm run install:browser để bật Chromium thật.',
    });
    return s;
  }

  preview(s, { title, status, note }) {
    Object.assign(s, {
      title,
      status,
      lastImage: Buffer.from(buildPreviewSvg({ dotName: s.dotName, url: s.url, title, status, note })),
      mime: 'image/svg+xml',
      updatedAt: new Date().toISOString(),
    });
  }

  launch() {
    if (!this.launching) {
      const attempt = playwright.chromium.launch({
        headless: true,
        executablePath: process.env.OPENDUET_BROWSER_PATH || undefined,
        // Server tự đóng Chromium khi tắt.
        handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      });
      this.launching = attempt;
      const reset = () => {
        if (this.launching !== attempt) return;
        this.launching = null;
        for (const s of this.sessions.values()) { s.context = null; s.page = null; }
      };
      attempt.then((b) => b.on('disconnected', reset), reset);
    }
    return this.launching;
  }

  async ensurePage(s) {
    const browser = await this.launch();
    if (!s.context) {
      s.context = await browser.newContext({ viewport: VIEWPORT, acceptDownloads: false, serviceWorkers: 'block' });
      s.context.on('page', (p) => { s.page = p; this.stream(s, p); }); // link mở tab mới: đi theo tab đó
      // Trang web không được với vào mạng nội bộ. Chỉ host người dùng tự mở hoặc đã duyệt mới qua.
      await s.context.route((u) => isWeb(u.href) && isPrivate(u.href), (r) => (s.hosts.has(new URL(r.request().url()).host) ? r.continue() : r.abort()));
    }
    if (!s.page || s.page.isClosed()) s.page = s.context.pages().pop() || await s.context.newPage();
    return s.page;
  }

  // Khung hình trực tiếp cho người xem. Lỗi ở đây chỉ làm mất hình trực tiếp, không ảnh hưởng thao tác.
  async stream(s, page) {
    try {
      const cdp = await s.context.newCDPSession(page);
      cdp.on('Page.screencastFrame', (f) => {
        cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
        if (s.page !== page) return;
        Object.assign(s, { lastImage: Buffer.from(f.data, 'base64'), mime: 'image/jpeg', updatedAt: new Date().toISOString() });
        this.onFrame(s.dotId, s.updatedAt);
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height });
    } catch (_) {}
  }

  // ---------- Người dùng luôn được ưu tiên hơn agent ----------
  touch(s) { s.epoch++; s.obs = null; }
  humanDriving(dotId) { return Boolean(this.sessions.get(dotId)?.human); }
  invite(dotId) { const s = this.sessions.get(dotId); if (s) { s.human = true; this.touch(s); } }
  takeover(dotId, dotName) { const s = this.ensureSession(dotId, dotName); s.human = true; this.touch(s); return this.getMeta(dotId); }
  release(dotId, dotName) {
    const s = this.ensureSession(dotId, dotName);
    s.human = false;
    this.touch(s);
    for (const w of s.waiters.splice(0)) w();
    return this.getMeta(dotId);
  }
  released(dotId) {
    const s = this.sessions.get(dotId);
    return s?.human ? new Promise((r) => s.waiters.push(r)) : Promise.resolve();
  }
  // Chạm vào màn hình = giành quyền, không cần bấm nút trước.
  async human(dotId, dotName, b) {
    this.takeover(dotId, dotName);
    if (!playwright) throw browserError(new Error('Chưa cài trình duyệt thật. Chạy: npm run install:browser'));
    return this.run(dotId, dotName, async (page) => {
      if (b.kind === 'tap') {
        const [x, y] = [Number(b.x), Number(b.y)];
        if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) throw new Error('Toạ độ không hợp lệ.');
        await page.mouse.click(x * VIEWPORT.width, y * VIEWPORT.height);
      } else if (b.kind === 'text') await page.keyboard.type(String(b.text ?? ''));
      else if (b.kind === 'key' && [...KEYS, 'Backspace'].includes(b.key)) await page.keyboard.press(b.key);
      else if (b.kind === 'scroll') await page.mouse.wheel(0, b.dir === 'up' ? -500 : 500);
      else throw new Error('Thao tác không hợp lệ.');
      await page.waitForTimeout(250);
    });
  }

  // ---------- Vòng nhìn / làm của agent ----------
  assertAgentPage(s, page) {
    if (s.human) throw new Error('người dùng đang điều khiển');
    if (isSelf(page.url(), this.port)) throw new Error('agent không được điều khiển chính OpenDuet');
  }

  async observe(dotId, dotName) {
    let obs;
    await this.run(dotId, dotName, async (page, s) => {
      this.assertAgentPage(s, page);
      s.obs?.list.dispose().catch(() => {});
      const list = await page.evaluateHandle(collect);
      const items = await list.evaluate(describeAll);
      const text = await page.evaluate(() => (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 8000));
      obs = { epoch: s.epoch, url: page.url(), title: await page.title(), items, text };
      s.obs = { list, obs };
    });
    return obs;
  }

  // Trang vẫn chạy trong lúc model nghĩ hoặc chờ duyệt. Chỉ làm khi trang, phần tử và nội dung form còn đúng như lúc nhìn.
  perform(dotId, dotName, act, obs) {
    return this.run(dotId, dotName, async (page, s) => {
      this.assertAgentPage(s, page);
      if (s.epoch !== obs.epoch || s.obs?.obs !== obs || page.url() !== obs.url) throw new Error('trang đã đổi từ lúc nhìn, cần nhìn lại');
      let el;
      if (Number.isInteger(act.ref) && obs.items[act.ref]) {
        el = (await s.obs.list.getProperty(String(act.ref))).asElement();
        const now = await el.evaluate((e) => e.isConnected).then((ok) => ok && el.evaluate(describe));
        if (JSON.stringify(now) !== JSON.stringify(obs.items[act.ref])) throw new Error('phần tử hoặc nội dung form đã đổi từ lúc nhìn, cần nhìn lại');
      }
      const before = new Set(s.hosts);
      if (act.cmd === 'open' || (act.cmd === 'click' && isWeb(obs.items[act.ref]?.href || ''))) {
        const url = act.cmd === 'open' ? normalizeUrl(act.url) : obs.items[act.ref].href;
        if (isPrivate(url)) s.hosts.add(new URL(url).host); // tới được đây nghĩa là người dùng đã duyệt
      }
      if (act.cmd === 'open') await page.goto(normalizeUrl(act.url), { waitUntil: 'domcontentloaded', timeout: 25000 });
      else if (act.cmd === 'click') await el.click({ timeout: 10000 });
      else if (act.cmd === 'type') await el.fill(String(act.text ?? ''), { timeout: 10000 });
      else if (act.cmd === 'select') await el.selectOption({ label: String(act.text ?? '') }, { timeout: 10000 });
      else if (act.cmd === 'press') await el.press(act.key, { timeout: 10000 });
      else if (act.cmd === 'scroll') await page.mouse.wheel(0, act.dir === 'up' ? -600 : 600);
      else if (act.cmd === 'back') await page.goBack({ waitUntil: 'domcontentloaded', timeout: 25000 });
      await page.waitForTimeout(400);
      await s.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
      // Redirect không đi qua route(): kiểm tra nơi thật sự tới.
      const end = s.page.url();
      if (isWeb(end) && isPrivate(end) && !s.hosts.has(new URL(end).host)) { s.hosts = before; await s.page.goto('about:blank'); throw new Error('trang chuyển hướng vào mạng nội bộ, đã chặn'); }
    });
  }

  async capture(s) {
    if (!s.page || s.page.isClosed()) return;
    s.lastImage = await s.page.screenshot({ type: 'png' });
    s.mime = 'image/png';
    s.url = s.page.url();
    s.title = await s.page.title().catch(() => '');
    s.updatedAt = new Date().toISOString();
  }

  getMeta(dotId) {
    const s = this.sessions.get(dotId);
    return {
      dotId,
      hasPlaywright: this.hasPlaywright(),
      mode: s.mode,
      human: s.human,
      url: s.url,
      title: s.title,
      status: s.status,
      updatedAt: s.updatedAt,
      imageUrl: `/api/dots/${encodeURIComponent(dotId)}/browser/screenshot?t=${Date.parse(s.updatedAt)}`,
    };
  }

  getScreenshot(dotId, dotName) {
    const s = this.ensureSession(dotId, dotName);
    return { buffer: s.lastImage, mime: s.mime };
  }

  // Mỗi Dot chỉ thao tác một việc tại một thời điểm (chat, lịch nền và UI có thể gọi cùng lúc).
  run(dotId, dotName, action) {
    const s = this.ensureSession(dotId, dotName);
    const job = s.queue.then(async () => {
      s.status = 'LOADING';
      try {
        await action(await this.ensurePage(s), s);
        await this.capture(s);
        s.status = 'READY';
      } catch (err) {
        await this.capture(s).catch(() => {});
        s.status = 'ERROR';
        throw browserError(err);
      }
      return this.getMeta(dotId);
    });
    s.queue = job.catch(() => {});
    return job;
  }

  simulate(dotId, dotName, title, url) {
    const s = this.ensureSession(dotId, dotName);
    if (url) s.url = url;
    this.preview(s, { title, status: 'PREVIEW', note: 'Chưa cài Playwright nên chưa mở trang thật. Chạy: npm run install:browser' });
    return this.getMeta(dotId);
  }

  async navigate(dotId, dotName, rawUrl) {
    const url = normalizeUrl(rawUrl);
    if (!playwright) return this.simulate(dotId, dotName, 'Đã ghi nhận URL (chế độ Preview)', url);
    const s = this.ensureSession(dotId, dotName); // chỉ người dùng (chat, UI, lịch của họ) gọi hàm này
    s.hosts.add(new URL(url).host);
    this.touch(s);
    return this.run(dotId, dotName, (page) => page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 }));
  }

  async refresh(dotId, dotName) {
    const s = this.ensureSession(dotId, dotName);
    if (!s.page || s.page.isClosed()) return this.getMeta(dotId);
    return this.run(dotId, dotName, () => {});
  }

  async click(dotId, dotName, selector) {
    if (!selector) throw browserError(new Error('Thiếu selector.'));
    if (!playwright) return this.simulate(dotId, dotName, `Mô phỏng click: ${selector}`);
    return this.run(dotId, dotName, async (page, s) => {
      await page.click(selector, { timeout: 10000 });
      await page.waitForTimeout(400);
      await s.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    });
  }

  async fill(dotId, dotName, selector, value) {
    if (!selector) throw browserError(new Error('Thiếu selector.'));
    if (!playwright) return this.simulate(dotId, dotName, `Mô phỏng nhập liệu vào: ${selector}`);
    return this.run(dotId, dotName, (page) => page.fill(selector, value, { timeout: 10000 }));
  }

  async closeSession(dotId) {
    const s = this.sessions.get(dotId);
    this.sessions.delete(dotId);
    if (s?.context) await s.context.close().catch(() => {});
  }

  async closeAll() {
    if (this.launching) await this.launching.then((b) => b.close()).catch(() => {});
  }
}

module.exports = { DotBrowserManager, classify, isPrivate, isSecret };
