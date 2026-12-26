'use strict';
// Gate: luật nằm ngoài model (Dots Custom Rules, Duet standing rules, DeskDive PolicyGate).
// Mọi hành động có hậu quả của worker đi qua decide(). Thứ tự: luật cứng > Chặn > Hỏi > Cho phép.

// Loại hành động theo hậu quả (ai thấy, sửa lại có dễ không).
const CLASSES = ['read', 'local', 'shared', 'outbound', 'destructive'];
const ACTIONS = {
  answer: 'read', //        trả lời câu hỏi, chỉ đọc repo
  research: 'read', //      nghiên cứu web, chỉ đọc
  work: 'local', //         code trong worktree cô lập + test trong sandbox: đảo ngược được (huỷ nhánh)
  work_in_place: 'shared', // sửa thẳng thư mục repo (không có worktree): người khác thấy ngay
  merge: 'shared', //       merge vào nhánh gốc của bạn
  pr: 'outbound', //        push + tạo PR: ra ngoài máy, không rút lại hoàn toàn được
  discard: 'destructive', // xoá nhánh/worktree còn code chưa merge
};
// Chế độ hợp lệ theo loại. outbound không có "allow": luật cứng.
const MODES = { read: ['allow'], local: ['allow', 'ask', 'block'], shared: ['allow', 'ask', 'block'], outbound: ['ask', 'block'], destructive: ['ask', 'block'] };
// Mặc định: trong việc bạn giao, việc đảo ngược được thì làm luôn; việc có hậu quả thì hỏi (Duet: "lean forward inside an ask").
const DEFAULTS = { read: 'allow', local: 'allow', shared: 'ask', outbound: 'ask', destructive: 'ask' };

function bad(msg) { return Object.assign(new Error(msg), { status: 400 }); }

// Luật chỉ được tạo từ lời của bạn (memory.addRule kiểm tra source). Đây chỉ kiểm định dạng.
function validateRule(r) {
  if (!r || typeof r !== 'object') throw bad('Luật phải là object.');
  if (!CLASSES.includes(r.class)) throw bad(`class phải là một trong: ${CLASSES.join(', ')}.`);
  if (!MODES[r.class].includes(r.mode)) throw bad(`class ${r.class} chỉ nhận: ${MODES[r.class].join(', ')}.`);
  if (r.repoId != null && typeof r.repoId !== 'string') throw bad('repoId không hợp lệ.');
  return { class: r.class, mode: r.mode, repoId: r.repoId || null };
}

// Gộp các luật khớp (toàn cục + theo repo) theo thứ tự DeskDive: block > ask > allow.
function effectiveMode(cls, rules, repoId) {
  const hit = (rules || []).filter((r) => r.class === cls && (!r.repoId || r.repoId === repoId)).map((r) => r.mode);
  if (!hit.length) return { mode: DEFAULTS[cls], fromRule: false };
  if (hit.includes('block')) return { mode: 'block', fromRule: true };
  if (hit.includes('ask')) return { mode: 'ask', fromRule: true };
  return { mode: 'allow', fromRule: true };
}

// ctx: { action, task, by: 'user'|'agent', rules, target: { repoId, baseBranch } }
// task.origin: 'user' (bạn giao hoặc bạn đã nhận gợi ý), 'schedule' (lịch bạn đặt, chạy khi bạn vắng), 'checkin' (tự phát hiện)
// Trả { decision: 'pass'|'review'|'deny', code, reason, class }.
function decide({ action, task, by = 'agent', rules = [], target = null }) {
  const cls = ACTIONS[action];
  const out = (decision, code, reason) => ({ decision, code, reason, class: cls || null });
  if (!cls) return out('deny', 'unknown_action', `Không có hành động "${action}".`);
  // Phạm vi (thay cho bộ phân loại "hành động có khớp yêu cầu không"). v5.1: target do worker đo từ repo THẬT ngay lúc
  // hành động (đường dẫn thật, danh tính repo, nhánh hiện tại), không lấy từ dữ liệu đã lưu. Khoá có mặt trong target là
  // phải khớp; giá trị null (không đo được) là không khớp.
  if (task && target) {
    const deny = (why) => out('deny', 'out_of_scope', why);
    if (target.repoId !== task.repoId) return deny('Hành động nhắm repo khác repo của task.');
    if (task.repoCwd && 'cwd' in target && target.cwd !== task.repoCwd) return deny('Thư mục repo đã đổi so với lúc giao việc.');
    if (task.repoCwd && 'runCwd' in target && target.runCwd !== task.repoCwd) return deny('Run nhắm thư mục khác thư mục của task.');
    if (task.repoIdentity && 'identity' in target && target.identity !== task.repoIdentity) return deny('Repo ở đường dẫn này không còn là repo lúc giao việc.');
    if (task.baseBranch && 'baseBranch' in target && target.baseBranch !== task.baseBranch) return deny('Repo đang ở nhánh khác nhánh gốc của task.');
    if (task.baseBranch && 'runBase' in target && target.runBase !== task.baseBranch) return deny('Nhánh đích của run khác nhánh gốc của task.');
  }
  const { mode, fromRule } = effectiveMode(cls, rules, task?.repoId);
  if (mode === 'block') return out('deny', 'rule_block', `Luật của bạn chặn loại "${cls}".`);
  if (cls === 'read') return out('pass', null, '');
  if (by === 'user') return out('pass', null, ''); // bạn vừa trả lời đúng câu hỏi hiện tại (worker kiểm câu hỏi còn mới)
  // Luật cứng, không luật nào nới được:
  if (task?.origin === 'checkin') return out('review', 'unasked', 'Việc tự phát hiện chỉ được đọc và gợi ý.');
  if (task?.origin === 'schedule' && cls !== 'local') return out('review', 'unattended', 'Việc chạy theo lịch khi bạn vắng: không làm hành động có hậu quả.');
  if (task?.origin === 'ci' && cls !== 'local') return out('review', 'unattended', 'Việc tự sửa CI: chỉ sửa trong nhánh riêng và chạy test; merge/PR luôn chờ bạn.');
  if (cls === 'outbound') return out('review', 'outbound', 'Đẩy ra ngoài máy luôn chờ bạn.');
  if (mode === 'allow') return out('pass', null, '');
  return fromRule ? out('review', 'rule_ask', `Luật của bạn: hỏi trước với loại "${cls}".`) : out('review', 'default_ask', `Loại "${cls}" mặc định hỏi trước.`);
}

module.exports = { CLASSES, ACTIONS, MODES, DEFAULTS, validateRule, effectiveMode, decide };
