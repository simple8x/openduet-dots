'use strict';
// v5.4 (Dots/Duet: mục tiêu, không phải lệnh): hiểu ý định từ hội thoại và dựng TaskSpec.
// Quy tắc tất định, không gọi model: đoán trước được, kiểm được, không tốn token. Model chỉ ĐỀ XUẤT kế hoạch về sau;
// quyền do Gate quyết.
//
// v5.4.2 (gốc lỗi ý định): quyền sửa code KHÔNG BAO GIỜ được suy từ lời tự do. Đoán "đây là lời sửa" bằng từ khoá là một
// danh sách chặn không bao giờ đủ (mỗi câu như "giải thích vì sao chức năng sửa file bị lỗi" là một lỗ mới). Bất biến:
//   Chỉ lệnh rõ /work hoặc /fix (hoặc bạn bấm một lựa chọn sửa code) mới mở writer. Mọi lời khác chỉ chọn GIỮA các
//   kiểu chỉ đọc (read | research | watch). /goal là mục tiêu nhiều phần chỉ đọc; "/work" kèm danh sách là mục tiêu sửa.
// Từ khoá chỉ còn dùng để chọn giữa các kiểu chỉ đọc, nên đoán sai không bao giờ thành sửa code.
//
// Ý định: read | research | watch (chỉ đọc) | work | fix (sửa, chỉ khi lệnh rõ) | goal (nhiều việc con; edit theo lệnh).

const RESEARCH = /(^|[^\p{L}])(nghiên cứu|tìm hiểu|so sánh|khảo sát|research|compare|survey|investigate)(?=[^\p{L}]|$)/iu;
const WATCH = /(^|[^\p{L}])(theo dõi|canh|giám sát|watch|monitor|keep an eye)(?=[^\p{L}]|$)/iu;
const ITEM = /^\s*(?:\d+[.)]|[-*•])\s+(.+)$/;
const DEP = /\((?:sau|after|phụ thuộc|depends on)\s*(?:việc|bước|task|step)?\s*([\d\s,]+)\)/i;
const KIND_OF = { read: 'ask', fix: 'fix', work: 'work', research: 'research', watch: 'ask', goal: 'goal' };

// -> { intent, kind, text, explicit, edit }. edit = true CHỈ khi có lệnh /work hoặc /fix.
function classify(raw) {
  let s = String(raw || '').trim();
  let m;
  if (s.startsWith('?')) return { intent: 'read', kind: 'ask', text: s.slice(1).trim(), explicit: true, edit: false };
  if ((m = /^\/(ask|research|fix|work|watch|goal)\b\s*/i.exec(s))) {
    s = s.slice(m[0].length).trim();
    const cmd = m[1].toLowerCase();
    const multi = s.split('\n').filter((l) => ITEM.test(l)).length >= 2;
    if (cmd === 'goal') return { intent: 'goal', kind: 'goal', text: s, explicit: true, edit: false };
    if (cmd === 'work' && multi) return { intent: 'goal', kind: 'goal', text: s, explicit: true, edit: true };
    const intent = cmd === 'ask' ? 'read' : cmd;
    return { intent, kind: KIND_OF[intent], text: s, explicit: true, edit: cmd === 'work' || cmd === 'fix' };
  }
  if (WATCH.test(s)) return { intent: 'watch', kind: 'ask', text: s, explicit: false, edit: false };
  if (RESEARCH.test(s)) return { intent: 'research', kind: 'research', text: s, explicit: false, edit: false };
  return { intent: 'read', kind: 'ask', text: s, explicit: false, edit: false };
}

// Đường dẫn file nhắc trong mục tiêu (phạm vi gợi ý, không phải quyền).
function pathsIn(s) {
  return [...new Set((String(s).match(/(?:^|\s|`)([\w.-]+(?:\/[\w.-]+)+|[\w-]+\.(?:js|ts|py|go|rs|md|json|yml|yaml|sh|css|html))(?=[\s`,.;:)]|$)/g) || [])
    .map((x) => x.replace(/^[\s`]+/, '').replace(/[.]+$/, '')))].slice(0, 20);
}

const sentences = (s) => String(s).split(/\n|(?<=[.;])\s+/).map((x) => x.replace(ITEM, '$1').trim()).filter(Boolean);

// TaskSpec: mục tiêu, phạm vi, ràng buộc, tiêu chí nghiệm thu, artifact mong đợi. Không chứa quyền.
function buildSpec({ text, intent, repoId = null, edit = null }) {
  const s = String(text || '').trim();
  const constraints = sentences(s).filter((x) => /(không được|đừng|không sửa|không đụng|chỉ được|must not|do not|don't|never|only)/i.test(x)).slice(0, 10);
  const accept = sentences(s).filter((x) => /(nghiệm thu|tiêu chí|acceptance|phải (pass|xanh|qua)|test .*(pass|xanh)|kết quả mong đợi)/i.test(x)).slice(0, 10);
  const edits = edit === null ? ['work', 'fix'].includes(intent) : edit === true;
  const acceptance = [...accept];
  if (edits) acceptance.push('Lệnh test của repo thoát 0 trên đúng tree được review', 'Reviewer độc lập trả ACCEPT cho đúng tree đó');
  const artifacts = edits ? ['branch', 'diff', 'test_log', 'review'] : intent === 'watch' ? ['signal'] : ['answer'];
  // v5.4.4 (GAP-A1): criteria = tiêu chí do bạn viết (reviewer chấm từng tiêu chí); hai tiêu chí mặc định do harness đo.
  return { objective: s, intent, scope: { repoId, paths: pathsIn(s) }, constraints, acceptance, criteria: accept, artifacts };
}

// Việc con của một mục tiêu: mỗi dòng liệt kê (1. ..., - ...) là một việc; "(sau 1)" là phụ thuộc vào việc số 1.
// Không có dòng liệt kê: một việc duy nhất. Không suy phụ thuộc ngầm.
function splitGoal(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = ITEM.exec(line);
    if (!m) continue;
    let t = m[1].trim();
    const d = DEP.exec(t);
    const deps = d ? d[1].split(/[\s,]+/).filter(Boolean).map((x) => Number(x) - 1).filter((n) => Number.isInteger(n) && n >= 0) : [];
    if (d) t = t.replace(DEP, '').trim();
    out.push({ text: t, deps });
  }
  // Phụ thuộc chỉ trỏ về việc đứng TRƯỚC (không vòng).
  return out.map((x, i) => ({ ...x, deps: [...new Set(x.deps.filter((n) => n < i))] }));
}

module.exports = { classify, buildSpec, splitGoal, pathsIn, KIND_OF };
