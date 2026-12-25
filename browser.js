'use strict';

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

class DotBrowserManager {
  constructor() {
    this.launching = null; // Promise<Browser>, dùng chung để không bao giờ mở 2 Chromium
    this.sessions = new Map(); // dotId -> phiên riêng của Dot
  }

  hasPlaywright() {
    return Boolean(playwright);
  }

  ensureSession(dotId, dotName) {
    let s = this.sessions.get(dotId);
    if (s) return s;
    s = { dotId, dotName: dotName || dotId, url: 'about:blank', mode: playwright ? 'chromium' : 'preview', page: null, context: null, queue: Promise.resolve() };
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
      s.context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
      s.context.on('page', (p) => { s.page = p; }); // link mở tab mới: đi theo tab đó
    }
    if (!s.page || s.page.isClosed()) s.page = s.context.pages().pop() || await s.context.newPage();
    return s.page;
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

module.exports = { DotBrowserManager };
