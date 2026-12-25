'use strict';

// Cổng hành động: nằm NGOÀI model. Model chỉ đề nghị; code này quyết định cho chạy, hỏi người, bắt người tự làm hay chặn.
// allow < review (hỏi thêm Auto-review) < ask (người duyệt) < takeover (người tự làm) < block
const { sha256 } = require('./ledger');

const LEVELS = ['allow', 'review', 'ask', 'takeover', 'block'];
// base: mức khi chủ Dot chưa đặt luật. floor: luật riêng hay phê duyệt không hạ xuống dưới được.
const KINDS = {
  'task.read': { base: 'allow', floor: 'allow', label: 'Hỏi đáp / nghiên cứu (chỉ đọc)' },
  'task.write': { base: 'allow', floor: 'allow', label: 'Việc sửa repo (nhánh cô lập, vẫn duyệt kế hoạch và merge)' },
  'task.computer': { base: 'allow', floor: 'allow', label: 'Dùng trình duyệt (từng thao tác vẫn qua cổng)' },
  'task.control': { base: 'allow', floor: 'allow', label: 'Lái hoặc dừng việc đang chạy' },
  'memory.write': { base: 'allow', floor: 'allow', label: 'Ghi bộ nhớ' },
  'routine.create': { base: 'ask', floor: 'allow', label: 'Tạo lịch nền' },
  'browser.view': { base: 'allow', floor: 'allow', label: 'Cuộn, quay lại' },
  'browser.open': { base: 'allow', floor: 'allow', label: 'Mở trang công khai' },
  'browser.link': { base: 'allow', floor: 'allow', label: 'Bấm liên kết' },
  'browser.open_private': { base: 'ask', floor: 'ask', label: 'Mở địa chỉ mạng nội bộ' },
  'browser.button': { base: 'review', floor: 'review', label: 'Bấm nút' },
  'browser.type': { base: 'review', floor: 'review', label: 'Nhập chữ vào trang' },
  'browser.submit': { base: 'ask', floor: 'ask', label: 'Gửi / thanh toán / xoá / xác nhận' },
  'browser.credential': { base: 'takeover', floor: 'takeover', label: 'Mật khẩu, OTP, thẻ' },
  'browser.self': { base: 'block', floor: 'block', label: 'Điều khiển chính OpenDuet' },
  'secret.share': { base: 'block', floor: 'block', label: 'Đưa key/token ra ngoài' },
};
const max = (a, b) => (LEVELS.indexOf(a) >= LEVELS.indexOf(b) ? a : b);

function normalizeRules(list) {
  if (!Array.isArray(list)) throw new Error('rules phải là mảng');
  return list.map((r) => {
    const kind = String(r?.kind || '');
    if (!Object.prototype.hasOwnProperty.call(KINDS, kind) && !['browser.*', 'task.*'].includes(kind)) throw new Error(`Loại hành động không hợp lệ: ${kind}`);
    if (!['allow', 'ask', 'block'].includes(r.level)) throw new Error('Mức phải là allow, ask hoặc block');
    return { kind, contains: String(r.contains || '').trim(), level: r.level };
  });
}

// origin 'proactive': Dot tự chạy theo lịch, không có ai vừa yêu cầu. Chỉ được đọc và đề xuất.
function evaluate(action, { rules = [], origin = 'user' } = {}) {
  const k = Object.prototype.hasOwnProperty.call(KINDS, action.kind) ? KINDS[action.kind] : null;
  if (!k) return { level: 'block', why: 'loại hành động không được khai báo' };
  if (origin === 'proactive') return { level: 'block', why: 'khi chủ động, Dot chỉ được đọc và đề xuất' };
  const text = `${action.target || ''} ${action.summary || ''}`.toLowerCase();
  const hit = rules.filter((r) => (r.kind === action.kind || (r.kind.endsWith('.*') && action.kind.startsWith(r.kind.slice(0, -1)))) && (!r.contains || text.includes(r.contains.toLowerCase())));
  if (!hit.length) return { level: k.base, why: k.label };
  const wanted = hit.map((r) => r.level).reduce(max); // nhiều luật khớp: lấy mức chặt nhất
  const level = max(wanted, k.floor);
  return { level, why: level === wanted ? 'theo luật riêng của Dot' : `${k.label}: luật riêng không hạ được mức này` };
}

const digestAction = (a) => sha256(JSON.stringify([a.kind, a.target || '', a.summary || '', a.detail || null, a.payload || null]));

class Gate {
  // review(dot, action, intent) -> { level, why }: một lượt agent riêng, chỉ thấy lời người dùng và hành động.
  constructor({ approvals, getRules, log, review, changed, uid }) {
    Object.assign(this, { approvals, getRules, log, review, changed, uid });
    this.waiting = new Map();
  }

  async decide(dot, action, { origin, intent = '', runId } = {}) {
    let d = evaluate(action, { rules: this.getRules(dot), origin });
    if (d.level === 'review') {
      let r;
      try { r = await this.review(dot, action, intent); } catch (err) { r = { level: 'ask', why: `Auto-review lỗi: ${err.message}` }; }
      // Auto-review chỉ có quyền giữ hoặc siết. Trả lời lạ = hỏi người.
      d = ['allow', 'ask', 'block'].includes(r?.level) ? r : { level: 'ask', why: 'Auto-review không cho kết luận rõ' };
      d = { ...d, reviewed: true };
    }
    this.log(dot, 'decided', { action, digest: digestAction(action), ...d, origin: origin || 'user', runId });
    return d;
  }

  request(dot, action, { why, runId, title } = {}) {
    const a = { id: this.uid('apv'), dotId: dot.id, runId: runId || null, title: title || action.summary, action, digest: digestAction(action), why: why || '', status: 'pending', createdAt: new Date().toISOString() };
    this.approvals().push(a);
    this.log(dot, 'asked', { summary: a.title, approval: a.id, digest: a.digest, runId });
    this.changed(a);
    return a;
  }

  // Phê duyệt gắn với đúng nội dung người đã thấy, dùng một lần.
  resolve(dot, id, decision, digest) {
    const a = this.approvals().find((x) => x.id === id && x.dotId === dot.id);
    if (!a || a.status !== 'pending') throw new Error('Yêu cầu này không còn chờ duyệt.');
    if (!['approve', 'deny'].includes(decision)) throw new Error('Quyết định phải là approve hoặc deny.');
    if (digest !== a.digest || digestAction(a.action) !== a.digest) throw new Error('Nội dung đã đổi so với bản bạn xem. Tải lại rồi quyết định.');
    a.status = decision === 'approve' ? 'approved' : 'denied';
    a.decidedAt = new Date().toISOString();
    this.log(dot, a.status, { summary: a.title, approval: a.id, digest: a.digest, by: 'human' });
    this.changed(a);
    this.waiting.get(a.id)?.(a.status);
    return a;
  }

  expire(a) {
    if (a.status !== 'pending') return;
    a.status = 'expired';
    this.changed(a);
    this.waiting.get(a.id)?.('expired');
  }

  wait(a) {
    if (a.status !== 'pending') return Promise.resolve(a.status);
    return new Promise((r) => this.waiting.set(a.id, r)).finally(() => this.waiting.delete(a.id));
  }
}

module.exports = { Gate, KINDS, LEVELS, evaluate, normalizeRules, digestAction };
