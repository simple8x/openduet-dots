'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  Orchestrator,
  detectAgents,
  getRepoSnapshot,
  scratchDir,
  isGitRepo,
  mergeRun,
  cleanupWorktree,
  clampRetries,
  positiveIntEnv,
  uid,
  nowIso,
  findJson,
} = require('./orchestrator');
const { DotBrowserManager } = require('./browser');
const { BackgroundScheduler } = require('./scheduler');
const { scrubSecrets, logSafe } = require('./redact');
// Lỗi hiện trên UI / thông báo: bỏ phần giống bí mật; bản gốc vẫn ghi ở log server.
const errText = (err) => { logSafe('[lỗi]', err); return scrubSecrets(err?.message || err); };
const { PROVIDERS, normalizeConnection, checkKey, publicConnection, listModels, WEB_TOOLS } = require('./api-agent');
const { sandbox } = require('./sandbox');
const { loadDomain, listDomains } = require('./domains');
const { Ledger } = require('./ledger');
const { Gate, KINDS, normalizeRules } = require('./gate');
const { DotMind, Operator } = require('./dot');

const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const MEMORY_DIR = path.join(DATA_DIR, 'memory');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const KEYS_FILE = path.join(DATA_DIR, 'api-keys.json');

if (sandbox.required && !sandbox.active) {
  console.error(`[LOI] OPENDUET_SANDBOX=required nhưng ${sandbox.reason}.`);
  process.exit(1);
}
fs.mkdirSync(MEMORY_DIR, { recursive: true });

// ---------- Config & Auth ----------
function writeFileAtomic(file, text, mode) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
  fs.renameSync(tmp, file);
}

function loadConfig() {
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (_) {}
  if (!cfg || !cfg.pin || !cfg.sessionSecret) {
    cfg = { pin: String(crypto.randomInt(100000, 1000000)), sessionSecret: crypto.randomBytes(24).toString('hex') };
  }
  writeFileAtomic(CONFIG_FILE, JSON.stringify(cfg, null, 2), 0o600);
  // Biến môi trường luôn thắng, và không bị ghi xuống đĩa.
  return { ...cfg, pin: String(process.env.OPENDUET_PIN || cfg.pin).trim() };
}
const config = loadConfig();

const TRUST_LOCAL = process.env.OPENDUET_TRUST_LOCAL === '1';
const TRUST_PROXY = process.env.OPENDUET_TRUST_PROXY === '1';
// Chống dò PIN: chỉ bật khi đặt cả hai giá trị (chủ hệ thống tự quyết định).
// Bỏ trống hoặc 0 = tắt; giá trị sai thì không khởi động thay vì lặng lẽ tắt bảo vệ.
const loginEnv = (name) => (String(process.env[name] || '').trim() === '0' ? 0 : positiveIntEnv(name, 0));
const LOGIN_MAX_FAILS = loginEnv('OPENDUET_LOGIN_MAX_FAILS');
const LOGIN_LOCK_SEC = loginEnv('OPENDUET_LOGIN_LOCK_SEC');
const LOGIN_LIMIT_ON = LOGIN_MAX_FAILS > 0 && LOGIN_LOCK_SEC > 0;
const SESSION_SEC = 2592000;
const loginFails = new Map(); // ip -> { count, until }

function safeEqual(a, b) {
  const hash = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(hash(a), hash(b));
}

// Phiên tự ký nên sống qua khởi động lại; đổi PIN sẽ thu hồi mọi phiên cũ.
function signSession(body) {
  return crypto.createHmac('sha256', `${config.sessionSecret}:${config.pin}`).update(body).digest('hex');
}
function makeSessionToken() {
  const body = `${Math.floor(Date.now() / 1000) + SESSION_SEC}.${crypto.randomBytes(12).toString('hex')}`;
  return `${body}.${signSession(body)}`;
}
function isValidSession(token) {
  const at = token.lastIndexOf('.');
  if (at < 1) return false;
  const body = token.slice(0, at);
  return safeEqual(token.slice(at + 1), signSession(body)) && Number(body.split('.')[0]) > Date.now() / 1000;
}

function isLocked(ip) {
  const f = loginFails.get(ip);
  return Boolean(LOGIN_LIMIT_ON && f && f.count >= LOGIN_MAX_FAILS && f.until > Date.now());
}
function checkPin(req, pin) {
  const ip = req.socket.remoteAddress || '';
  if (isLocked(ip)) return false;
  if (safeEqual(String(pin).trim(), config.pin)) { loginFails.delete(ip); return true; }
  if (LOGIN_LIMIT_ON) {
    const now = Date.now();
    for (const [k, v] of loginFails) if (v.until <= now) loginFails.delete(k);
    loginFails.set(ip, { count: (loginFails.get(ip)?.count || 0) + 1, until: now + LOGIN_LOCK_SEC * 1000 });
  }
  return false;
}

function getCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return '';
}

// Trình duyệt mở thẳng trên máy này. Header proxy, Host lạ (DNS rebinding) hay Origin lạ (CSRF) đều bị loại.
function isLocalDirect(req) {
  const h = req.headers;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')) return false;
  if (h.forwarded || h['x-forwarded-for'] || h['x-forwarded-host'] || h['x-real-ip'] || h.via) return false;
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(h.host || '')) return false;
  if (h.origin && h.origin !== `http://${h.host}`) return false;
  return !['cross-site', 'same-site'].includes(h['sec-fetch-site']);
}

// Chống CSRF: cookie SameSite=Lax vẫn được gửi từ trang "same-site" (vd cổng khác trên cùng IP/host),
// và form POST text/plain hay fetch no-cors không cần preflight. Yêu cầu ghi từ trình duyệt phải cùng origin.
// Client không phải trình duyệt (không gửi Origin / Sec-Fetch-Site) không bị ảnh hưởng.
function isCrossOriginWrite(req) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return false;
  const h = req.headers;
  const site = h['sec-fetch-site'];
  if (site) return !['same-origin', 'none'].includes(site);
  if (!h.origin) return false;
  let host = '';
  try { host = new URL(h.origin).host; } catch { return true; }
  if (h.origin === 'null') return true;
  if (host === h.host) return false;
  // X-Forwarded-Host chỉ được tin khi chủ hệ thống khẳng định đứng sau reverse proxy tự đặt header này.
  const fwd = TRUST_PROXY ? String(h['x-forwarded-host'] || '').split(',')[0].trim() : '';
  return !(fwd && host === fwd);
}

function isAuthenticated(req) {
  if (isValidSession(getCookie(req, 'od_session'))) return true;
  if (TRUST_LOCAL && isLocalDirect(req)) return true;
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') && checkPin(req, auth.slice(7));
}

// ---------- API keys ----------
// Lưu riêng khỏi state.json; trình duyệt chỉ nhận bản đã che (publicConnection).
function loadConnections() {
  let raw = null;
  try { raw = fs.readFileSync(KEYS_FILE, 'utf8'); } catch { return []; }
  try {
    const list = JSON.parse(raw);
    if (Array.isArray(list)) return list.filter((c) => c && Object.hasOwn(PROVIDERS, c.provider));
  } catch (_) {}
  fs.renameSync(KEYS_FILE, `${KEYS_FILE}.corrupt-${Date.now()}`);
  console.error('[!] api-keys.json bị hỏng, đã giữ lại bản gốc.');
  return [];
}
let connections = loadConnections();
const getConnection = (id) => connections.find((c) => c.id === id);
function saveConnections(next) {
  writeFileAtomic(KEYS_FILE, JSON.stringify(next, null, 2), 0o600);
  connections = next;
  broadcast('connections', connections.map(publicConnection));
}

// Trả về { roles, models, apiMaxTurns } đã kiểm tra; ném lỗi 400 nếu cấu hình API chưa đủ.
function checkAgentConfig(dot, b) {
  const pick = (src, old, role, empty) => String((src && typeof src === 'object' ? src[role] : old?.[role]) || empty).trim();
  const roles = {};
  const models = {};
  for (const role of ['planner', 'coder', 'reviewer']) {
    roles[role] = pick(b.roles, dot.roles, role, 'auto');
    models[role] = pick(b.models, dot.models, role, '');
    if (!roles[role].startsWith('api:')) { models[role] = ''; continue; }
    if (!getConnection(roles[role].slice(4))) throw httpError(400, `API key chọn cho ${role} không tồn tại.`);
    if (!models[role]) throw httpError(400, `Chưa chọn model cho ${role}.`);
  }
  const turns = Math.trunc(Number(b.apiMaxTurns !== undefined ? b.apiMaxTurns : dot.apiMaxTurns)) || null;
  if (Object.values(roles).some((v) => v.startsWith('api:')) && !(turns > 0)) {
    throw httpError(400, 'Hãy nhập "Số lượt gọi API tối đa mỗi bước" để giới hạn chi phí.');
  }
  const daily = Math.trunc(Number(b.apiDailyTokens !== undefined ? b.apiDailyTokens : dot.apiDailyTokens)) || null;
  return { roles, models, apiMaxTurns: turns > 0 ? turns : null, apiDailyTokens: daily > 0 ? daily : null };
}

function getNetworkUrls() {
  const urls = { local: `http://127.0.0.1:${PORT}`, lan: [], tailscale: [] };
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (!list) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ip = info.address;
      const url = `http://${ip}:${PORT}`;
      const isTs = name.toLowerCase().includes('tailscale') || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
      if (isTs) urls.tailscale.push(url);
      else urls.lan.push(url);
    }
  }
  return urls;
}

// ---------- Memory ----------
function memoryPath(dotId) {
  return path.join(MEMORY_DIR, `${dotId.replace(/[^a-zA-Z0-9_-]/g, '')}.md`);
}
function readMemory(dotId) {
  const p = memoryPath(dotId);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}
function writeMemory(dotId, text) {
  fs.writeFileSync(memoryPath(dotId), String(text || ''), 'utf8');
}
function appendMemoryNote(dotId, line) {
  const existing = readMemory(dotId).trim();
  const stamp = new Date().toLocaleString('vi-VN', { hour12: false });
  const next = existing ? `${existing}\n- [${stamp}] ${line}` : `# Bộ nhớ Dot\n\n- [${stamp}] ${line}`;
  writeMemory(dotId, next + '\n');
}

// ---------- State ----------
function initialState() {
  const s = {
    dots: [
      {
        id: 'everything',
        name: 'Everything',
        color: '#f59e0b',
        persona: 'Tổng chỉ huy — nhận báo cáo quan trọng, duyệt kế hoạch và merge từ mọi Dot.',
        cwd: process.cwd(),
        defaultAgent: 'auto',
        roles: { planner: 'auto', coder: 'auto', reviewer: 'auto' },
        autonomyMode: 'ask_plan',
        useWorktree: true,
        testCmd: '',
        maxRetries: 2,
        createdAt: nowIso(),
      },
      {
        id: 'coder-dot',
        name: 'Coder Dot',
        color: '#38bdf8',
        persona: 'Chuyên sửa repo, tạo nhánh git worktree cô lập, chạy test & tự vá lỗi.',
        cwd: process.cwd(),
        defaultAgent: 'auto',
        roles: { planner: 'auto', coder: 'auto', reviewer: 'auto' },
        autonomyMode: 'ask_plan',
        useWorktree: true,
        testCmd: '',
        maxRetries: 2,
        createdAt: nowIso(),
      },
      {
        id: 'browser-dot',
        name: 'Browser Dot',
        color: '#a78bfa',
        persona: 'Chuyên lướt web, chụp ảnh màn hình live, kiểm tra trang & báo cáo định kỳ.',
        cwd: process.cwd(),
        defaultAgent: 'auto',
        roles: { planner: 'auto', coder: 'auto', reviewer: 'auto' },
        autonomyMode: 'full_auto',
        useWorktree: false,
        testCmd: '',
        maxRetries: 1,
        createdAt: nowIso(),
      },
    ],
    messages: [
      {
        id: uid('msg'),
        channelId: 'everything',
        role: 'secretary',
        text: 'Chào bạn! **OpenDuet Dots v3** đã sẵn sàng.\nMỗi mục bên trái là một **Dot riêng** (bộ nhớ riêng, trình duyệt riêng, lịch chạy nền riêng và pipeline sửa repo riêng).',
        createdAt: nowIso(),
      },
      {
        id: uid('msg'),
        channelId: 'coder-dot',
        role: 'secretary',
        text: 'Mình là **Coder Dot**. Nhắn *"fix bug API fail test"* (hoặc `/auto ...`) để chạy trọn luồng **Planner → Coder → Tester → Auto-Fix → Reviewer → Merge**.',
        createdAt: nowIso(),
      },
      {
        id: uid('msg'),
        channelId: 'browser-dot',
        role: 'secretary',
        text: 'Mình là **Browser Dot**. Mở tab **Trình duyệt** phía trên hoặc gõ `/browse https://example.com` để xem trình duyệt riêng của mình.',
        createdAt: nowIso(),
      },
    ],
    runs: [],
    approvals: [],
    routines: [
      {
        id: uid('rt'),
        dotId: 'coder-dot',
        title: 'Điểm danh trạng thái repo',
        type: 'repo_check',
        target: '',
        intervalMinutes: 60,
        enabled: false,
        lastRunAt: null,
        createdAt: nowIso(),
      },
    ],
  };
  writeMemory('everything', '# Bộ nhớ tổng\n\n- Gom báo cáo từ mọi Dot.\n');
  writeMemory('coder-dot', '# Bộ nhớ — Coder Dot\n\n- Ưu tiên sửa tối thiểu và chạy test trước khi merge.\n');
  writeMemory('browser-dot', '# Bộ nhớ — Browser Dot\n\n- Dùng trình duyệt riêng; mật khẩu chỉ nhập qua hộp che.\n');
  return s;
}

const ACTIVE = ['planning', 'running', 'await_approval', 'await_takeover', 'await_user']; // await_*: việc trên trình duyệt, vòng lặp còn sống trong tiến trình

function loadState() {
  let raw = null;
  try { raw = fs.readFileSync(STATE_FILE, 'utf8'); } catch (_) {}
  if (raw !== null) {
    try {
      const s = JSON.parse(raw);
      if (Array.isArray(s.dots) && Array.isArray(s.messages) && Array.isArray(s.runs)) {
        if (!Array.isArray(s.routines)) s.routines = [];
        if (!Array.isArray(s.approvals)) s.approvals = [];
        return recover(s);
      }
    } catch (_) {}
    const backup = `${STATE_FILE}.corrupt-${Date.now()}`;
    fs.renameSync(STATE_FILE, backup);
    console.error(`[!] state.json bị hỏng, đã giữ bản gốc tại ${backup}`);
  }
  return initialState();
}

// Tiến trình agent đã chết cùng server cũ: đưa run dở dang về trạng thái thao tác được.
function recover(s) {
  // Trang trình duyệt đã mất cùng server cũ nên phê duyệt cho nó không còn nghĩa. Phê duyệt không gắn trang thì giữ.
  for (const a of s.approvals) if (a.runId && a.status === 'pending') a.status = 'expired';
  for (const run of s.runs) {
    if (['merged', 'rejected'].includes(run.status)) run.worktreePath = null;
    if (!ACTIVE.includes(run.status)) continue;
    for (const step of run.steps) if (['running', 'waiting'].includes(step.status)) step.status = 'stopped';
    if (run.status === 'planning') {
      run.status = 'pending_start';
    } else {
      run.status = 'failed';
      run.finishedAt = nowIso();
      run.interrupted = true;
    }
    run.summary = 'Server khởi động lại khi pipeline đang chạy.';
  }
  return s;
}

// Gộp nhiều lần ghi sát nhau; ghi file tạm rồi rename để không bao giờ để lại JSON cụt.
let saveTimer = null;
function flushState() {
  clearTimeout(saveTimer);
  saveTimer = null;
  writeFileAtomic(STATE_FILE, JSON.stringify(state), 0o600);
}
function saveState() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    try { flushState(); } catch (err) { logSafe('[!] Không ghi được state.json:', err.message); }
  }, 200);
}

const detectedAgents = detectAgents();
const frameTimers = new Map();
const browserManager = new DotBrowserManager({
  port: PORT,
  onFrame: (dotId, at) => { // gộp khung hình: trình duyệt của người xem tự tải ảnh mới nhất
    if (!sseClients.size || frameTimers.has(dotId)) return;
    frameTimers.set(dotId, setTimeout(() => { frameTimers.delete(dotId); broadcast('browser_frame', { dotId, at }); }, 300));
  },
});
let state = loadState();
flushState();
const sseClients = new Set();

function broadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(frame); } catch (_) { sseClients.delete(res); }
  }
}

// Bản gọn gửi cho trình duyệt; log từng bước và diff tải riêng khi người dùng mở.
// Mọi thứ gửi ra trình duyệt (UI, thông báo Android) đi qua bản đã lọc bí mật. Bản gốc chỉ nằm phía server:
// data/state.json (quyền 0600, bị che khỏi agent trong sandbox), không API nào trả về nguyên văn.
const deepScrub = (v) => (typeof v === 'string' ? (/^[0-9a-f]{40,64}$/.test(v) ? v : scrubSecrets(v)) // mã băm / commit không phải bí mật
  : Array.isArray(v) ? v.map(deepScrub) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepScrub(x)])) : v);
function publicRun(run) {
  const { diffPreview, steps, answer, findings, todo, ...rest } = run;
  if (rest.graph) Object.assign(rest, { graph: deepScrub(rest.graph), verdict: deepScrub(rest.verdict) });
  return { ...rest, summary: scrubSecrets(rest.summary || ''), hasDiff: Boolean(diffPreview), steps: steps.map(({ output, prompt, cmd, undo, cwd, env, ...step }) => (typeof step.title === 'string' ? { ...step, title: scrubSecrets(step.title) } : step)) }; // tiêu đề bước do agent đặt (Planner, nhánh research)
}
const publicMessage = (m) => (m.role === 'user' ? m : { ...m, text: scrubSecrets(m.text) });
// Trạng thái trình duyệt Dot: URL/tiêu đề/lỗi có thể chứa token (vd trang đăng nhập, lỗi Playwright kèm URL).
const publicBrowserMeta = (meta) => {
  if (!meta || typeof meta !== 'object') return meta;
  const out = { ...meta };
  for (const k of Object.keys(out)) if (typeof out[k] === 'string') out[k] = scrubSecrets(out[k]);
  return out;
};

function updateRun(run) {
  if (!state.runs.includes(run)) return; // kênh đã bị xoá
  saveState();
  if (sseClients.size) broadcast('run', publicRun(run));
}

function addMessage(dotId, role, text, extra = {}) {
  const msg = { id: uid('msg'), channelId: dotId, role, text, ...extra, createdAt: nowIso() };
  state.messages.push(msg);
  if (state.messages.length > 700) state.messages = state.messages.slice(-700);
  saveState();
  broadcast('message', publicMessage(msg));
  return msg;
}

// ---------- Ngân sách token API theo ngày (giờ của máy chạy server) ----------
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function usageToday() {
  if (state.usage?.day !== today()) state.usage = { day: today(), dots: {} };
  return state.usage;
}
function budgetLeft(dotId) {
  const limit = state.dots.find((d) => d.id === dotId)?.apiDailyTokens;
  return limit ? limit - (usageToday().dots[dotId] || 0) : Infinity;
}
function addUsage(dotId, tokens) {
  const u = usageToday();
  u.dots[dotId] = (u.dots[dotId] || 0) + tokens;
  saveState();
  broadcast('usage', u);
}

// ---------- Wire Orchestrator ----------
const orchestrator = new Orchestrator({
  agents: detectedAgents,
  readMemory,
  getConnection,
  budgetLeft,
  addUsage,
  ledgerDir: path.join(DATA_DIR, 'ledger'),
  persist: () => flushState(),
  onAnswer: (run, text) => {
    if (state.runs.includes(run)) addMessage(run.channelId, 'secretary', text, { runId: run.id, notify: true });
  },
  appendMemory: appendMemoryNote,
  onRunUpdate: updateRun,
  onStepOutput: (runId, stepId, output) => {
    if (sseClients.size) broadcast('step_output', { runId, stepId, output: scrubSecrets(output) });
  },
  onNotify: (run, text) => {
    if (!state.runs.includes(run)) return;
    addMessage(run.channelId, 'secretary', text, { runId: run.id, notify: true });
    if (run.channelId !== 'everything') {
      const dot = state.dots.find((d) => d.id === run.channelId);
      addMessage('everything', 'secretary', `**[${dot ? dot.name : run.channelId}]** ${text}`, {
        runId: run.id,
        sourceChannelId: run.channelId,
        notify: true,
      });
    }
  },
});

// Tạo run và chặn trường hợp agent thật sửa thẳng mã nguồn của chính server này.
function createRun(dot, goal, mode) {
  let domain;
  if (mode === 'graph') { // "/graph #pdf-kicad mục tiêu"
    const m = goal.match(/^#(\S+)(?:\s+([\s\S]*))?$/);
    if (m) { domain = loadDomain(m[1]); goal = (m[2] || '').trim() || domain.label; }
    if (!isGitRepo(dot.cwd)) throw new Error('Chế độ Graph cần thư mục là git repo để cô lập từng agent.');
  }
  const ownDir = path.resolve(dot.cwd) === __dirname;
  if (['research', 'computer'].includes(mode) && ownDir) dot = { ...dot, cwd: scratchDir() }; // nghiên cứu không cần repo
  const run = orchestrator.createRun(dot, goal, mode === 'auto' ? 'work' : mode);
  if (Object.values(run.agents).some((a) => a !== 'mock') && path.resolve(dot.cwd) === __dirname && !(run.useWorktree && isGitRepo(dot.cwd))) {
    throw new Error('Dot đang trỏ vào chính thư mục cài OpenDuet. Hãy đặt đường dẫn repo của bạn ở ⚙ Cấu hình.');
  }
  if (mode === 'auto') run.autonomyMode = 'full_auto';
  if (domain) run.domain = domain.id;
  state.runs.push(run);
  updateRun(run);
  return run;
}

// ---------- Dot: một luồng chat, mọi hành động qua Gate ----------
const activityLedgers = new Map();
function activity(dotId) {
  if (!activityLedgers.has(dotId)) activityLedgers.set(dotId, new Ledger(path.join(DATA_DIR, 'ledger', `dot-${dotId}.jsonl`)));
  return activityLedgers.get(dotId);
}
function logActivity(dot, type, data) {
  activity(dot.id).append(type, deepScrub(data)); // ghi không được thì ném lỗi: không hành động khi không để lại dấu vết
  broadcast('activity', { dotId: dot.id });
}
const publicApproval = ({ action, ...a }) => ({ ...a, title: scrubSecrets(a.title), action: deepScrub({ kind: action.kind, label: KINDS[action.kind]?.label, target: action.target, summary: action.summary, detail: action.detail }) });
const gate = new Gate({
  uid,
  approvals: () => state.approvals,
  getRules: (dot) => dot.rules || [],
  log: logActivity,
  review: (dot, action, intent) => mind.review(dot, action, intent),
  changed: (a) => {
    const done = state.approvals.filter((x) => x.status !== 'pending');
    if (done.length > 200) state.approvals = state.approvals.filter((x) => x.status === 'pending' || done.indexOf(x) >= done.length - 200);
    saveState();
    broadcast('approval', publicApproval(a));
  },
});
const runsOf = (dot) => state.runs.filter((r) => dot.id === 'everything' || r.channelId === dot.id);

// Lái một việc bằng lời, dùng chung cho Dot và nút trên thẻ việc.
function steerRun(run, note) {
  const dot = state.dots.find((d) => d.id === run.channelId);
  if (['failed', 'stopped', 'await_merge'].includes(run.status)) { orchestrator.resume(run, dot, note); return 'đang chạy tiếp với ghi chú'; }
  if (run.kind === 'graph' && (ACTIVE.includes(run.status) || ['pending_plan_approval', 'await_gate'].includes(run.status))) return orchestrator.graph.steer(run, note);
  if (!ACTIVE.includes(run.status) && run.status !== 'pending_plan_approval') throw new Error(`việc đang ở trạng thái "${run.status}", không lái được`);
  run.notes = [...(run.notes || []), note];
  run.wake?.();
  updateRun(run);
  if (run.status === 'pending_plan_approval') { orchestrator.startPlanning(run); return 'đang lập lại kế hoạch'; }
  return 'đã ghi, áp dụng từ bước kế tiếp';
}

const mind = new DotMind({
  orch: orchestrator, gate, findJson, scratch: scratchDir, readMemory, log: logActivity,
  isOwnDir: (dot) => path.resolve(dot.cwd) === __dirname,
  messages: (dot) => state.messages.filter((m) => m.channelId === dot.id),
  runs: runsOf,
  dots: () => state.dots,
  say: (dot, text, extra) => addMessage(dot.id, 'secretary', text, extra),
  effects: {
    start: (dot, p) => {
      const to = state.dots.find((d) => d.id === p.dotId);
      if (!to) throw new Error('Dot nhận việc không còn tồn tại');
      const run = launch(to, p.how, p.goal);
      if (to.id !== dot.id) addMessage(dot.id, 'secretary', `↪ Đã giao cho **${to.name}**: ${run.title}`, { runId: run.id });
      return `đã mở việc ${run.id}`;
    },
    steer: (dot, p) => { const run = runsOf(dot).find((r) => r.id === p.runId); if (!run) throw new Error('việc không còn tồn tại'); return steerRun(run, p.note); },
    stop: (dot, p) => {
      const run = runsOf(dot).find((r) => r.id === p.runId);
      if (!run || !ALLOWED_FROM.stop.includes(run.status)) throw new Error('việc này không đang chạy');
      orchestrator.stopRun(run);
      return 'đã dừng';
    },
    remember: (dot, p) => { appendMemoryNote(dot.id, p.text); broadcast('memory_updated', { channelId: dot.id, content: readMemory(dot.id) }); return 'đã nhớ'; },
    schedule: (dot, p) => { addRoutine({ dotId: dot.id, title: p.title, type: p.type, target: p.target, at: p.at, intervalMinutes: p.every }); return 'đã tạo lịch'; },
  },
});
const operator = new Operator({
  orch: orchestrator, gate, browser: browserManager, findJson, scratch: scratchDir, log: logActivity, onChange: updateRun,
  notify: (run, text) => addMessage(run.channelId, 'secretary', text, { runId: run.id, notify: true }),
  onAnswer: (run, text) => { run.finishedAt = nowIso(); updateRun(run); addMessage(run.channelId, 'secretary', scrubSecrets(text), { runId: run.id, notify: true }); },
});
orchestrator.startComputer = (run) => operator.start(run, state.dots.find((d) => d.id === run.channelId));

// ---------- Execute Routine ----------
// Lịch pipeline không chạy chồng: lần trước phải xong và nhánh của nó đã được Merge / Dọn.
function blockingRun(routine) {
  if (!['pipeline', 'research'].includes(routine.type) || !routine.lastRunId) return null;
  const run = state.runs.find((r) => r.id === routine.lastRunId);
  const open = [...ACTIVE, 'pending_start', 'pending_plan_approval', 'await_gate'];
  return run && (open.includes(run.status) || run.worktreePath) ? run : null;
}

async function triggerRoutine(routine) {
  const dot = state.dots.find((d) => d.id === routine.dotId);
  if (!dot) return;
  const blocker = blockingRun(routine);
  if (blocker) {
    if (routine.blockedBy !== blocker.id && !ACTIVE.includes(blocker.status)) {
      routine.blockedBy = blocker.id;
      addMessage(dot.id, 'secretary', `🕒 **[Lịch nền]** Tạm hoãn **${routine.title}**: lần chạy trước chưa được Merge / Dọn nhánh.`, { runId: blocker.id, notify: true });
    }
    return;
  }
  const usesApi = Object.values(dot.roles || {}).some((v) => v.startsWith('api:'));
  if (['pipeline', 'research', 'checkin'].includes(routine.type) && usesApi && budgetLeft(dot.id) <= 0) {
    if (routine.budgetDay !== today()) {
      routine.budgetDay = today();
      addMessage(dot.id, 'secretary', `🕒 **[Lịch nền]** Tạm hoãn **${routine.title}**: đã hết ngân sách token API hôm nay.`, { notify: true });
    }
    return;
  }
  routine.lastRunAt = nowIso();
  saveState();
  broadcast('routine_updated', routine);

  if (routine.type === 'browse') {
    try {
      const meta = await browserManager.navigate(dot.id, dot.name, routine.target);
      broadcast('browser_updated', publicBrowserMeta(meta));
      addMessage(dot.id, 'secretary', `🕒 **[Lịch nền]** Đã kiểm tra URL \`${meta.url}\` (${meta.status}) — ${meta.title}`, { notify: true });
    } catch (err) {
      addMessage(dot.id, 'secretary', `🕒 **[Lịch nền lỗi]** Không mở được \`${routine.target}\`: ${errText(err)}`, { notify: true });
    }
    return;
  }

  if (routine.type === 'repo_check') {
    const snap = getRepoSnapshot(dot.cwd);
    const statusText = snap.isGit
      ? `Nhánh \`${snap.branch}\` · ${snap.status ? `thay đổi:\n\`${snap.status.slice(0, 300)}\`` : 'sạch (không có file thay đổi)'}`
      : `Không phải git repo (${snap.files.length} file gốc).`;
    addMessage(dot.id, 'secretary', `🕒 **[Điểm danh repo]** \`${dot.cwd}\`\n${statusText}`, { notify: true });
    return;
  }

  if (routine.type === 'checkin') {
    const snap = getRepoSnapshot(dot.cwd);
    try {
      const note = await mind.checkin(dot, routine, snap.isGit ? `nhánh ${snap.branch}\n${snap.status || 'sạch'}` : 'không phải git repo');
      if (note) { routine.lastNote = note; saveState(); }
      routine.failed = false;
    } catch (err) {
      logActivity(dot, 'failed', { kind: 'checkin', summary: routine.title, result: errText(err) });
      if (!routine.failed) addMessage(dot.id, 'secretary', `🕒 Không tự xem được **${routine.title}**: ${errText(err)}`, { notify: true }); // lỗi lặp lại chỉ báo một lần
      routine.failed = true;
    }
    return;
  }

  try {
    const research = routine.type === 'research';
    const run = createRun(dot, routine.target || routine.title, research ? 'research' : 'auto');
    routine.lastRunId = run.id;
    addMessage(dot.id, 'secretary', `🕒 **[Lịch nền]** Tự chạy: **${routine.title}**`, { runId: run.id, notify: true });
    if (research) orchestrator.startResearch(run); else orchestrator.startPlanning(run);
  } catch (err) {
    addMessage(dot.id, 'secretary', `🕒 **[Lịch nền lỗi]** ${routine.title}: ${errText(err)}`, { notify: true });
  }
}

function addRoutine(b) {
  const r = {
    id: uid('rt'),
    dotId: b.dotId,
    title: String(b.title || '').trim() || 'Lịch tự động',
    type: ['repo_check', 'browse', 'pipeline', 'research', 'checkin'].includes(b.type) ? b.type : 'repo_check',
    target: String(b.target || '').trim(),
    intervalMinutes: Math.max(1, Math.trunc(Number(b.intervalMinutes)) || 60),
    at: /^([01]\d|2[0-3]):[0-5]\d$/.test(b.at) ? b.at : null,
    enabled: b.enabled !== false,
    lastRunAt: null,
    createdAt: nowIso(),
  };
  state.routines.push(r);
  saveState();
  broadcast('routine_created', r);
  return r;
}

const scheduler = new BackgroundScheduler({
  getRoutines: () => state.routines,
  onTrigger: (r) => { triggerRoutine(r).catch((err) => logSafe('[lịch nền]', err)); },
});

// ---------- Dot Chat Handler ----------
async function handleDotMessage(dot, userText, uiMode) {
  const trimmed = userText.trim();
  const lower = trimmed.toLowerCase();

  if (trimmed === '/help') {
    addMessage(dot.id, 'secretary',
      '**Lệnh nhanh:**\n' +
      '- `/browse <url>` — mở trang web trong **Trình duyệt Dot**\n' +
      '- `/repo` — kiểm tra git status & file gốc\n' +
      '- `/agents` — xem CLI agent đã cài trên PC\n' +
      '- `/mem <ghi chú>` — lưu vào `MEMORY.md` của Dot này\n' +
      '- `/ask <câu hỏi>` — hỏi đáp về repo, chỉ đọc, không tạo pipeline\n' +
      '- `/research <câu hỏi>` — nhiều agent tìm web song song rồi tổng hợp (tốn nhiều token)\n' +
      `- \`/graph [#domain] <mục tiêu>\` — nhiều agent chạy theo đồ thị phụ thuộc, mỗi node một worktree, có kiểm chứng. Domain: ${listDomains().map((d) => `#${d.id}`).join(', ') || '(chưa có)'}\n` +
      '- `/computer <mục tiêu>` — Dot tự thao tác trình duyệt, bạn xem và giành quyền được\n' +
      '- `/fix <việc nhỏ>` — bỏ qua Planner, vào thẳng Coder\n' +
      '- `/auto <mục tiêu>` — chạy pipeline full_auto không dừng hỏi Plan\n' +
      '- Hoặc nhắn tự nhiên để giao việc cho Dot.'
    );
    return;
  }

  if (lower.startsWith('/browse ')) {
    const url = trimmed.slice(8).trim();
    try {
      const meta = await browserManager.navigate(dot.id, dot.name, url);
      broadcast('browser_updated', publicBrowserMeta(meta));
      addMessage(dot.id, 'secretary', `🌐 Đã mở \`${meta.url}\` (${meta.mode.toUpperCase()} — ${meta.title}). Chuyển qua tab **Trình duyệt** để xem ảnh trực tiếp.`);
    } catch (err) {
      addMessage(dot.id, 'secretary', `⚠️ Lỗi mở trình duyệt: ${errText(err)}`);
    }
    return;
  }

  if (trimmed === '/repo') {
    const snap = getRepoSnapshot(dot.cwd);
    if (!snap.exists) { addMessage(dot.id, 'secretary', `⚠️ Không tìm thấy thư mục: \`${dot.cwd}\``); return; }
    addMessage(dot.id, 'secretary', `**Repo:** \`${dot.cwd}\`\n- Git: **${snap.isGit ? 'Có' : 'Không'}** ${snap.branch ? `(\`${snap.branch}\`)` : ''}\n- Files: ${snap.files.slice(0, 12).map((f) => `\`${f}\``).join(', ') || '(trống)'}`);
    return;
  }

  if (trimmed === '/agents') {
    addMessage(dot.id, 'secretary', ['**Agent có thể dùng:**', ...detectedAgents.map((a) => `- ${a.installed ? '🟢' : '⚪'} **${a.label}** (\`${a.cmd}\`)`), ...connections.map((c) => `- 🔑 **${c.name}** (API ${PROVIDERS[c.provider].label})`)].join('\n'));
    return;
  }

  if (lower.startsWith('/mem ')) {
    const note = trimmed.slice(5).trim();
    if (note) {
      appendMemoryNote(dot.id, note);
      broadcast('memory_updated', { channelId: dot.id, content: readMemory(dot.id) });
      addMessage(dot.id, 'secretary', `Đã lưu vào bộ nhớ của **${dot.name}**: *${note}*`);
    }
    return;
  }

  if (/^\/[a-z]+$/.test(lower)) {
    const needsArg = ['/auto', '/ask', '/fix', '/research', '/graph', '/computer', '/mem', '/browse'].includes(lower);
    addMessage(dot.id, 'secretary', needsArg ? `Thiếu nội dung: \`${lower} <nội dung>\`` : `Không có lệnh \`${lower}\`. Gõ \`/help\` để xem danh sách.`);
    return;
  }
  const cmd = trimmed.match(/^\/(auto|ask|fix|research|graph|computer)\s+([\s\S]+)$/i); // lệnh gõ tay thắng chế độ chọn trên giao diện
  const mode = cmd ? cmd[1].toLowerCase() : (['ask', 'fix', 'research', 'graph', 'computer'].includes(uiMode) ? uiMode : 'work');
  if (!cmd && uiMode === 'dot' && mind.available(dot)) return mind.onMessage(dot);
  try { launch(dot, mode, cmd ? cmd[2].trim() : trimmed); } catch (err) { addMessage(dot.id, 'secretary', `⚠️ ${errText(err)}`); }
}

// Mở một việc theo cách làm đã chọn. Ném lỗi nếu không mở được.
function launch(dot, mode, goal) {
  const previous = state.runs.filter((r) => r.channelId === dot.id && ['ask', 'research'].includes(r.kind) && r.answer).pop();

  const run = createRun(dot, goal, mode);
  const say = (text, extra) => addMessage(dot.id, 'secretary', text, { runId: run.id, ...extra });

  if (mode === 'ask') {
    say(`💬 **${run.agentLabels.planner}** đang đọc repo để trả lời...`);
    orchestrator.startAsk(run, previous);
  } else if (mode === 'research') {
    const id = run.agents.coder;
    const web = id.startsWith('api:') ? Boolean(WEB_TOOLS[getConnection(id.slice(4)).provider]) : ['claude', 'codex', 'mock'].includes(id);
    say(`🔎 Trưởng nhóm **${run.agentLabels.planner}** chia việc cho các nhánh **${run.agentLabels.coder}**...${web ? '' : '\n⚠️ Agent chọn cho Coder chưa được xác nhận có tìm web, kết quả có thể chỉ dựa trên kiến thức sẵn có của model.'}`);
    orchestrator.startResearch(run);
  } else if (mode === 'computer') {
    say('🖥 Bắt đầu dùng trình duyệt. Xem trực tiếp hoặc giành quyền ở tab **Máy tính**.');
    orchestrator.startComputer(run);
  } else if (mode === 'fix') {
    say(`⚡ **${dot.name}** vào thẳng **Coder (${run.agentLabels.coder})**, bỏ qua Planner...`);
    orchestrator.startFix(run);
  } else if (run.autonomyMode === 'ask_each') {
    say(`Đã tạo pipeline cho **${dot.name}**. Bấm duyệt để bắt đầu lập kế hoạch:`, { notify: true });
  } else {
    say(`🚀 **${dot.name}** bắt đầu **Planner (${run.agentLabels.planner})**...`);
    orchestrator.startPlanning(run);
  }
  return run;
}

// ---------- HTTP Helpers ----------
function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(data));
}
function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        // Không đọc tiếp phần còn lại (có thể vô hạn): trả lỗi rồi đóng kết nối.
        chunks.length = 0;
        req.removeAllListeners('data');
        req.pause();
        reject(Object.assign(httpError(413, 'Payload quá lớn'), { close: true }));
      } else chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        const body = raw ? JSON.parse(raw) : {};
        resolve(body && typeof body === 'object' ? body : {});
      } catch { reject(httpError(400, 'JSON không hợp lệ')); }
    });
    req.on('error', reject);
    // Client ngắt giữa chừng: không để promise treo mãi.
    req.on('close', () => { if (!req.complete) reject(Object.assign(httpError(400, 'Kết nối bị ngắt giữa chừng'), { close: true })); });
  });
}

function checkCwd(cwd) {
  let ok = false;
  try { ok = fs.statSync(cwd).isDirectory(); } catch (_) {}
  if (!ok) throw httpError(400, `Thư mục không tồn tại trên PC: ${cwd}`);
  return path.resolve(cwd);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const safePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!safePath.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  if (!fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(PUBLIC_DIR, 'index.html')).pipe(res);
  }
  const ext = path.extname(safePath);
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(safePath).pipe(res);
}

// ---------- Run actions ----------
const ALLOWED_FROM = {
  start_plan: ['pending_start'],
  approve_plan: ['pending_plan_approval'],
  reject: ['pending_start', 'pending_plan_approval'],
  stop: [...ACTIVE, 'await_gate'],
  gate: ['await_gate', 'running'],
  steer: [...ACTIVE, 'pending_plan_approval', 'await_gate', 'failed', 'stopped', 'await_merge'],
  ack: ['done', 'merged', 'rejected', 'failed', 'stopped'],
  merge: ['await_merge'],
  discard: ['await_merge', 'failed', 'stopped'],
  resume: ['failed', 'stopped', 'await_merge'],
  rollback: ['await_merge', 'failed', 'stopped'],
  pr: ['await_merge'],
};

async function handleRunAction(res, run, action, body) {
  if (!ALLOWED_FROM[action].includes(run.status)) {
    return sendJson(res, 409, { error: `Không thể thực hiện khi pipeline ở trạng thái "${run.status}".` });
  }
  const say = (text) => addMessage(run.channelId, 'secretary', text);

  if (action === 'steer') {
    const note = String(body.note || '').trim();
    if (!note) return sendJson(res, 400, { error: 'Hãy ghi điều cần đổi.' });
    try { say(`🧭 **${run.title}**: ${steerRun(run, note)}`); } catch (err) { return sendJson(res, 409, { error: errText(err) }); }
  }
  // Chỉ người dùng đóng được việc. Agent báo xong không phải là xong.
  if (action === 'ack') { run.acked = nowIso(); updateRun(run); }
  if (action === 'start_plan') orchestrator.startPlanning(run);
  if (action === 'approve_plan') {
    if (run.kind === 'graph') {
      if (orchestrator.busy.has(run.id)) return sendJson(res, 409, { error: 'Tiến trình cũ chưa dừng hẳn, hãy thử lại sau vài giây.' });
      try { orchestrator.graph.approve(run, body.digest); } catch (err) { return sendJson(res, 409, { error: errText(err) }); }
    }
    orchestrator.executePlan(run);
  }
  if (action === 'gate') {
    if (run.kind !== 'graph') return sendJson(res, 409, { error: 'Run này không có điểm duyệt.' });
    try { orchestrator.graph.gate(run, String(body.nodeId || ''), body.decision, String(body.note || '').trim()); } catch (err) { return sendJson(res, 409, { error: errText(err) }); }
    if (!orchestrator.busy.has(run.id)) orchestrator.graph.start(run); // còn node đang chạy thì vòng lặp hiện tại tự nhận quyết định
  }
  if (action === 'resume') {
    const dot = state.dots.find((d) => d.id === run.channelId);
    const note = String(body.note || '').trim();
    if (run.status === 'await_merge' && !note && run.kind !== 'graph') return sendJson(res, 400, { error: 'Hãy ghi góp ý cho agent.' });
    try {
      orchestrator.resume(run, dot, note);
    } catch (err) {
      return sendJson(res, 409, { error: err.message });
    }
    say(`▶ Chạy tiếp: **${run.title}**${note ? `\nGhi chú: ${note}` : ''}`);
  }
  if (['discard', 'merge'].includes(action) && orchestrator.busy.has(run.id)) return sendJson(res, 409, { error: 'Tiến trình cũ chưa dừng hẳn, hãy thử lại sau vài giây.' });
  if (run.kind === 'graph' && ['merge', 'pr'].includes(action)) {
    try { orchestrator.graph.assertPromotable(run, body.accept); } catch (err) { return sendJson(res, 409, { error: errText(err), verdict: run.verdict?.status }); }
  }
  if (action === 'rollback') {
    try { orchestrator.rollback(run, String(body.stepId || '')); } catch (err) { return sendJson(res, 409, { error: err.message }); }
    say(`↩ ${run.summary} Bấm **Chạy tiếp** để làm lại từ đây.`);
  }
  if (action === 'pr') {
    try { await orchestrator.openPr(run); } catch (err) { return sendJson(res, 409, { error: `Tạo PR lỗi: ${errText(err)}` }); }
    run.status = 'done';
    say(`🔗 Đã tạo PR: ${run.prUrl || `nhánh \`${run.branchName}\``}`);
  }
  if (action === 'stop') {
    orchestrator.stopRun(run);
    say(`⏹ Đã dừng pipeline: **${run.title}**.`);
  }
  if (action === 'merge') {
    try {
      mergeRun(run);
    } catch (err) {
      return sendJson(res, 409, { error: `Merge lỗi: ${errText(err)}` });
    }
    run.status = 'merged';
    if (run.agents.coder !== 'mock') appendMemoryNote(run.channelId, `Đã merge: ${run.title}`);
    say(`🎉 Đã **Merge** \`${run.branchName}\` vào ${run.baseBranch ? `\`${run.baseBranch}\`` : 'nhánh hiện tại'} thành công!`);
  }
  if (action === 'discard') {
    cleanupWorktree(run);
    say(`🗑️ Đã huỷ và dọn dẹp nhánh cô lập \`${run.branchName || ''}\`.`);
  }
  if (action === 'reject') say(`🚫 Đã từ chối pipeline: **${run.title}**.`);
  if (action === 'discard' || action === 'reject') run.status = 'rejected';
  if (['merge', 'discard', 'reject', 'pr'].includes(action)) {
    run.finishedAt = nowIso();
    updateRun(run);
  }
  return sendJson(res, 200, publicRun(run));
}

// ---------- Routes ----------
const server = http.createServer(async (req, res) => {
  const pathname = req.url.split('?')[0];
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');

  try {
    if (pathname.startsWith('/api/') && isCrossOriginWrite(req)) {
      return sendJson(res, 403, { error: 'Yêu cầu từ trang khác bị chặn.' });
    }

    if (pathname === '/api/status' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, authenticated: isAuthenticated(req) });
    }

    if (pathname === '/api/login' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (isLocked(req.socket.remoteAddress || '')) return sendJson(res, 429, { error: 'Nhập sai quá nhiều lần, hãy thử lại sau.' });
      if (!checkPin(req, body.pin || '')) return sendJson(res, 401, { error: 'Mã PIN không đúng.' });
      const token = makeSessionToken();
      return sendJson(res, 200, { ok: true }, {
        'Set-Cookie': `od_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_SEC}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`,
      });
    }

    if (pathname.startsWith('/api/') && !isAuthenticated(req)) {
      return sendJson(res, 401, { error: 'Chưa xác thực.' });
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      sseClients.add(res);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { clearInterval(ping); sseClients.delete(res); } }, 25000);
      req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
      return;
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      return sendJson(res, 200, {
        dots: state.dots,
        messages: state.messages.map(publicMessage),
        runs: state.runs.map(publicRun),
        routines: state.routines,
        agents: detectedAgents,
        connections: connections.map(publicConnection),
        approvals: state.approvals.filter((a) => a.status === 'pending').map(publicApproval),
        kinds: KINDS,
        usage: usageToday(),
        sandbox,
        providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, base: p.base, keyOptional: Boolean(p.keyOptional) })),
        hasPlaywright: browserManager.hasPlaywright(),
        urls: getNetworkUrls(),
        pin: isLocalDirect(req) ? config.pin : undefined,
      });
    }

    // API keys
    if (pathname === '/api/connections' && req.method === 'POST') {
      const conn = { id: uid('key'), ...normalizeConnection(await readJsonBody(req)), createdAt: nowIso() };
      saveConnections([...connections, conn]);
      return sendJson(res, 201, publicConnection(conn));
    }
    const connMatch = pathname.match(/^\/api\/connections\/([^/]+?)(\/models)?$/);
    if (connMatch) {
      const conn = getConnection(connMatch[1]);
      if (!conn) return sendJson(res, 404, { error: 'Không tìm thấy API key.' });
      if (connMatch[2] && req.method === 'GET') return sendJson(res, 200, { models: await listModels(conn) });
      // Chỉ đổi được key. Đổi Base URL phải tạo mới, để key cũ không bao giờ bị gửi tới địa chỉ khác.
      if (!connMatch[2] && req.method === 'PATCH') {
        const key = checkKey(conn.provider, (await readJsonBody(req)).key);
        const next = { ...conn, ...normalizeConnection({ ...conn, key }) };
        saveConnections(connections.map((c) => (c.id === conn.id ? next : c)));
        return sendJson(res, 200, publicConnection(next));
      }
      if (!connMatch[2] && req.method === 'DELETE') {
        const ref = `api:${conn.id}`;
        const user = state.dots.find((d) => Object.values(d.roles || {}).includes(ref));
        if (user) return sendJson(res, 409, { error: `Dot "${user.name}" đang dùng key này. Hãy đổi agent của Dot trước.` });
        const open = [...ACTIVE, 'pending_start', 'pending_plan_approval', 'await_gate'];
        if (state.runs.some((r) => open.includes(r.status) && Object.values(r.agents).includes(ref))) return sendJson(res, 409, { error: 'Có pipeline chưa xong đang dùng key này.' });
        saveConnections(connections.filter((c) => c.id !== conn.id));
        return sendJson(res, 200, { ok: true });
      }
    }

    // Dots CRUD
    if (pathname === '/api/dots' && req.method === 'POST') {
      const b = await readJsonBody(req);
      const name = String(b.name || '').trim();
      if (!name) return sendJson(res, 400, { error: 'Tên Dot không được để trống.' });
      const dot = {
        id: uid('dot'),
        name,
        color: /^#[0-9a-f]{6}$/i.test(b.color) ? b.color : '#38bdf8',
        persona: String(b.persona || '').trim(),
        cwd: checkCwd(String(b.cwd || '').trim() || process.cwd()),
        defaultAgent: 'auto',
        roles: { planner: 'auto', coder: 'auto', reviewer: 'auto' },
        autonomyMode: ['ask_each', 'ask_plan', 'full_auto'].includes(b.autonomyMode) ? b.autonomyMode : 'ask_plan',
        useWorktree: b.useWorktree !== false,
        testCmd: String(b.testCmd || '').trim(),
        setupCmd: String(b.setupCmd || '').trim(),
        maxRetries: clampRetries(b.maxRetries),
        createdAt: nowIso(),
      };
      state.dots.push(dot);
      writeMemory(dot.id, `# Bộ nhớ — ${dot.name}\n\n${dot.persona ? `- Vai trò: ${dot.persona}\n` : ''}`);
      saveState();
      broadcast('dot_created', dot);
      addMessage(dot.id, 'secretary', `Dot **${dot.name}** đã khởi tạo với bộ nhớ, trình duyệt và lịch nền riêng.`);
      return sendJson(res, 201, dot);
    }

    const dotMatch = pathname.match(/^\/api\/dots\/([^/]+)$/);
    if (dotMatch && req.method === 'PATCH') {
      const dot = state.dots.find((d) => d.id === dotMatch[1]);
      if (!dot) return sendJson(res, 404, { error: 'Không tìm thấy Dot.' });
      const b = await readJsonBody(req);
      let rules;
      if (b.rules !== undefined) { try { rules = normalizeRules(b.rules); } catch (err) { throw httpError(400, err.message); } }
      const agentConfig = checkAgentConfig(dot, b); // kiểm tra hết trước khi đổi bất cứ thứ gì
      if (typeof b.cwd === 'string') dot.cwd = checkCwd(b.cwd.trim() || process.cwd());
      if (String(b.name || '').trim()) dot.name = String(b.name).trim();
      if (typeof b.persona === 'string') dot.persona = b.persona.trim();
      if (typeof b.testCmd === 'string') dot.testCmd = b.testCmd.trim();
      if (typeof b.setupCmd === 'string') dot.setupCmd = b.setupCmd.trim();
      if (b.researchRounds !== undefined) dot.researchRounds = Math.max(1, Math.trunc(Number(b.researchRounds)) || 1);
      if (typeof b.useWorktree === 'boolean') dot.useWorktree = b.useWorktree;
      if (b.maxRetries !== undefined) dot.maxRetries = clampRetries(b.maxRetries);
      if (['ask_each', 'ask_plan', 'full_auto'].includes(b.autonomyMode)) dot.autonomyMode = b.autonomyMode;
      Object.assign(dot, agentConfig);
      if (rules) { dot.rules = rules; logActivity(dot, 'rules', { rules, by: 'human' }); }
      saveState();
      broadcast('dot_updated', dot);
      return sendJson(res, 200, dot);
    }
    if (dotMatch && req.method === 'DELETE') {
      const id = dotMatch[1];
      if (id === 'everything') return sendJson(res, 400, { error: 'Không thể xoá Everything.' });
      if (!state.dots.some((d) => d.id === id)) return sendJson(res, 404, { error: 'Không tìm thấy Dot.' });
      if (state.runs.some((r) => r.channelId === id && (r.worktreePath || ACTIVE.includes(r.status)))) {
        return sendJson(res, 409, { error: 'Dot còn pipeline đang chạy hoặc nhánh chưa xử lý. Hãy Dừng / Merge / Huỷ nhánh trước.' });
      }
      state.dots = state.dots.filter((d) => d.id !== id);
      state.messages = state.messages.filter((m) => m.channelId !== id);
      state.runs = state.runs.filter((r) => r.channelId !== id);
      state.routines = state.routines.filter((r) => r.dotId !== id);
      state.approvals = state.approvals.filter((a) => a.dotId !== id);
      browserManager.closeSession(id);
      fs.rmSync(memoryPath(id), { force: true });
      saveState();
      broadcast('dot_deleted', { id });
      return sendJson(res, 200, { ok: true });
    }

    // Mọi route con của một Dot đều yêu cầu Dot tồn tại.
    const subMatch = pathname.match(/^\/api\/dots\/([^/]+)\//);
    if (subMatch && !state.dots.some((d) => d.id === subMatch[1])) return sendJson(res, 404, { error: 'Không tìm thấy Dot.' });

    // Memory
    const memMatch = pathname.match(/^\/api\/dots\/([^/]+)\/memory$/);
    if (memMatch && req.method === 'GET') return sendJson(res, 200, { content: readMemory(memMatch[1]) });
    if (memMatch && req.method === 'PUT') {
      const b = await readJsonBody(req);
      writeMemory(memMatch[1], String(b.content || ''));
      broadcast('memory_updated', { channelId: memMatch[1], content: readMemory(memMatch[1]) });
      return sendJson(res, 200, { ok: true });
    }

    // Messages
    const msgMatch = pathname.match(/^\/api\/dots\/([^/]+)\/messages$/);
    if (msgMatch && req.method === 'POST') {
      const dot = state.dots.find((d) => d.id === msgMatch[1]);
      if (!dot) return sendJson(res, 404, { error: 'Không tìm thấy Dot.' });
      const b = await readJsonBody(req);
      const text = String(b.text || '').trim();
      if (!text) return sendJson(res, 400, { error: 'Tin nhắn trống.' });
      addMessage(dot.id, 'user', text);
      handleDotMessage(dot, text, b.mode).catch((err) => { addMessage(dot.id, 'secretary', `⚠️ ${errText(err)}`); });
      return sendJson(res, 201, { ok: true });
    }

    // Phê duyệt và nhật ký hoạt động
    const apv = pathname.match(/^\/api\/dots\/([^/]+)\/approvals\/([^/]+)$/);
    if (apv && req.method === 'POST') {
      const dot = state.dots.find((d) => d.id === apv[1]);
      const b = await readJsonBody(req);
      let a;
      try { a = gate.resolve(dot, apv[2], b.decision, b.digest); } catch (err) { return sendJson(res, 409, { error: errText(err) }); }
      if (a.status === 'approved' && !a.runId) { // hành động của trình duyệt do vòng lặp đang chờ tự làm
        const r = await mind.execute(dot, a.action);
        if (!r.ok) addMessage(dot.id, 'secretary', `⚠️ ${a.title}: ${r.text}`);
      }
      return sendJson(res, 200, publicApproval(a));
    }
    const actLog = pathname.match(/^\/api\/dots\/([^/]+)\/activity$/);
    if (actLog && req.method === 'GET') {
      try { return sendJson(res, 200, { events: deepScrub(activity(actLog[1]).events.slice(-300).reverse()) }); } catch (err) { return sendJson(res, 409, { error: errText(err) }); }
    }

    // Dot Browser API
    const brMeta = pathname.match(/^\/api\/dots\/([^/]+)\/browser$/);
    if (brMeta && req.method === 'GET') {
      const dot = state.dots.find((d) => d.id === brMeta[1]);
      browserManager.ensureSession(brMeta[1], dot.name);
      return sendJson(res, 200, publicBrowserMeta(browserManager.getMeta(brMeta[1])));
    }
    const brShot = pathname.match(/^\/api\/dots\/([^/]+)\/browser\/screenshot$/);
    if (brShot && req.method === 'GET') {
      const dot = state.dots.find((d) => d.id === brShot[1]);
      const img = browserManager.getScreenshot(brShot[1], dot.name);
      res.writeHead(200, { 'Content-Type': img.mime, 'Cache-Control': 'no-store' });
      return res.end(img.buffer);
    }
    const brAct = pathname.match(/^\/api\/dots\/([^/]+)\/browser\/(navigate|refresh|click|fill|takeover|release|human)$/);
    if (brAct && req.method === 'POST') {
      const [, dotId, action] = brAct;
      const dot = state.dots.find((d) => d.id === dotId);
      const b = await readJsonBody(req);
      const selector = String(b.selector || '').trim();
      let meta;
      if (['click', 'fill'].includes(action)) browserManager.takeover(dot.id, dot.name);
      if (action === 'takeover') meta = browserManager.takeover(dot.id, dot.name);
      else if (action === 'release') meta = browserManager.release(dot.id, dot.name);
      else if (action === 'human') meta = await browserManager.human(dot.id, dot.name, b);
      else if (action === 'navigate') meta = await browserManager.navigate(dot.id, dot.name, b.url);
      else if (action === 'refresh') meta = await browserManager.refresh(dot.id, dot.name);
      else if (action === 'click') meta = await browserManager.click(dot.id, dot.name, selector);
      else meta = await browserManager.fill(dot.id, dot.name, selector, String(b.value ?? ''));
      broadcast('browser_updated', publicBrowserMeta(meta));
      return sendJson(res, 200, publicBrowserMeta(meta));
    }

    // Routines (Scheduler)
    if (pathname === '/api/routines' && req.method === 'POST') {
      const b = await readJsonBody(req);
      const dotId = String(b.dotId || '');
      if (!state.dots.some((d) => d.id === dotId)) return sendJson(res, 404, { error: 'Không tìm thấy Dot.' });
      if (b.type === 'browse' && !String(b.target || '').trim()) return sendJson(res, 400, { error: 'Lịch mở trang cần có URL.' });
      if (b.type === 'checkin' && !String(b.target || '').trim()) return sendJson(res, 400, { error: 'Hãy ghi Dot cần để mắt tới điều gì.' });
      return sendJson(res, 201, addRoutine(b));
    }
    const rtMatch = pathname.match(/^\/api\/routines\/([^/]+)(?:\/(run_now|toggle))?$/);
    if (rtMatch) {
      const [, rtId, act] = rtMatch;
      const r = state.routines.find((x) => x.id === rtId);
      if (!r) return sendJson(res, 404, { error: 'Không tìm thấy lịch.' });
      if (req.method === 'DELETE') {
        state.routines = state.routines.filter((x) => x.id !== rtId);
        saveState();
        broadcast('routine_deleted', { id: rtId });
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && act === 'toggle') {
        r.enabled = !r.enabled;
        saveState();
        broadcast('routine_updated', r);
        return sendJson(res, 200, r);
      }
      if (req.method === 'POST' && act === 'run_now') {
        if (blockingRun(r)) return sendJson(res, 409, { error: 'Lần chạy trước của lịch này chưa xong hoặc chưa Merge / Dọn nhánh.' });
        triggerRoutine(r).catch((err) => logSafe('[lịch nền]', err));
        return sendJson(res, 200, { ok: true, routine: r });
      }
    }

    // Orchestrator Runs
    const logMatch = pathname.match(/^\/api\/runs\/([^/]+)\/(?:diff|steps\/([^/]+))$/);
    if (logMatch && req.method === 'GET') {
      const run = state.runs.find((r) => r.id === logMatch[1]);
      const step = logMatch[2] && run?.steps.find((s) => s.id === logMatch[2]);
      if (!run || (logMatch[2] && !step)) return sendJson(res, 404, { error: 'Không tìm thấy log.' });
      // Log bước (output agent CLI / lệnh test) được lọc. Diff là chính mã nguồn của repo nên giữ nguyên văn.
      return sendJson(res, 200, { output: step ? scrubSecrets(step.output || '') : (run.diffPreview || run.diffStat) });
    }

    const evidenceMatch = pathname.match(/^\/api\/runs\/([^/]+)\/evidence$/);
    if (evidenceMatch && req.method === 'GET') {
      const run = state.runs.find((r) => r.id === evidenceMatch[1]);
      if (run?.kind !== 'graph') return sendJson(res, 404, { error: 'Không có bằng chứng graph cho run này.' });
      try { return sendJson(res, 200, deepScrub(orchestrator.graph.evidence(run))); } catch (err) { return sendJson(res, 409, { error: errText(err) }); }
    }

    const runAction = pathname.match(/^\/api\/runs\/([^/]+)\/(gate|steer|ack|start_plan|approve_plan|reject|stop|merge|discard|resume|rollback|pr)$/);
    if (runAction && req.method === 'POST') {
      const run = state.runs.find((r) => r.id === runAction[1]);
      if (!run) return sendJson(res, 404, { error: 'Không tìm thấy run.' });
      return handleRunAction(res, run, runAction[2], await readJsonBody(req));
    }

    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Không có API này.' });
    serveStatic(req, res, pathname);
  } catch (err) {
    if (res.headersSent) return res.destroy();
    if (!err.status) logSafe('[http]', err);
    sendJson(res, err.status || 500, { error: scrubSecrets(err.message) || 'Lỗi server nội bộ.' }, err.close ? { Connection: 'close' } : {});
    if (err.close) res.on('finish', () => req.destroy());
  }
});

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `[LOI] Cổng ${PORT} đang được dùng. Đặt PORT khác, vd: PORT=3457` : `[LOI] ${err.message}`);
  process.exit(1);
});

// Agent chạy ở nhóm tiến trình riêng nên phải tự diệt khi server tắt.
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  scheduler.stop();
  for (const run of state.runs) if (ACTIVE.includes(run.status)) run.summary = 'Server tắt khi pipeline đang chạy.';
  try { flushState(); } catch (err) { logSafe('[!] Không ghi được state.json:', err); }
  await Promise.all([orchestrator.shutdown(), browserManager.closeAll()]);
  process.exit(0);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, shutdown);

// Tự chạy tiếp graph bị ngắt bởi restart: mặc định TẮT vì có thể tự tiêu token. Mỗi lần bị ngắt vẫn trừ vào
// ngân sách thử lại của node nên crash lặp không chạy vô hạn.
function resumeInterrupted() {
  for (const run of state.runs) {
    if (!run.interrupted) continue;
    delete run.interrupted;
    if (process.env.OPENDUET_AUTO_RESUME !== '1' || run.kind !== 'graph' || run.status !== 'failed') continue;
    Object.assign(run, { status: 'running', summary: '', finishedAt: null });
    addMessage(run.channelId, 'secretary', `▶ Tự chạy tiếp sau khi khởi động lại: **${run.title}**`, { runId: run.id });
    orchestrator.graph.start(run);
  }
}

server.listen(PORT, HOST, () => {
  scheduler.start();
  resumeInterrupted();
  const urls = getNetworkUrls();
  console.log('\n=================================================');
  console.log('  OpenDuet Dots v3 (Multi-Dot + Browser + Cron)');
  console.log('=================================================');
  console.log(`  PC (local)   : ${urls.local}`);
  if (urls.tailscale.length) console.log(`  Tailscale    : ${urls.tailscale.join(', ')}`);
  if (urls.lan.length) console.log(`  LAN (Wi-Fi)  : ${urls.lan.join(', ')}`);
  console.log(`  Ma PIN ghep  : ${config.pin}`);
  console.log(`  Playwright   : ${browserManager.hasPlaywright() ? 'SAN SANG (Chromium)' : 'Che do Preview (chay npm run install:browser)'}`);
  console.log(`  Sandbox      : ${sandbox.active ? 'BAT (bubblewrap)' : `TAT - ${sandbox.reason}. Code do agent viet doc duoc API key va PIN!`}`);
  if (TRUST_LOCAL) console.log('  [!] OPENDUET_TRUST_LOCAL=1: moi tien trinh tren may nay, ke ca code agent chay, deu dieu khien duoc server');
  if (!LOGIN_LIMIT_ON && (LOGIN_MAX_FAILS || LOGIN_LOCK_SEC || !['127.0.0.1', 'localhost', '::1'].includes(HOST))) {
    console.log('  [!] CHUA BAT chong do PIN: dat OPENDUET_LOGIN_MAX_FAILS va OPENDUET_LOGIN_LOCK_SEC');
  }
  console.log('-------------------------------------------------');
  for (const a of detectedAgents) console.log(`   ${a.installed ? '[OK]' : '[--]'} ${a.label} (${a.cmd})`);
  console.log('=================================================\n');
});
