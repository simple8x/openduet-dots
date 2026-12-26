'use strict';
// v5.4 (Dots/Duet: mục tiêu, không phải lệnh): hiểu ý định từ hội thoại và dựng TaskSpec.
// Quy tắc tất định, không gọi model: đoán trước được, kiểm được, không tốn token. Model chỉ ĐỀ XUẤT kế hoạch về sau;
// quyền do Gate quyết. Ý định mơ hồ KHÔNG BAO GIỜ được coi là sửa code: thành câu hỏi cho bạn.
//
// Ý định: read (đọc/trả lời) | fix (sửa nhanh) | work (sửa có kế hoạch) | research (nghiên cứu) | watch (theo dõi) |
//         goal (mục tiêu nhiều việc con) | ambiguous (mơ hồ).

const EDIT = /(^|[^\p{L}])(sửa|fix|thêm|tạo|ghi|viết|cập nhật|đổi|xoá|xóa|bỏ|implement|refactor|add|create|write|update|change|remove|delete|rename|patch|vá|chữa|nâng cấp|upgrade|migrate)(?=[^\p{L}]|$)/iu;
const READ = /(^|[^\p{L}])(hỏi|là gì|tại sao|vì sao|giải thích|như thế nào|thế nào|ở đâu|có phải|đọc|xem|kiểm tra xem|explain|what|why|how|where|which|show|list|liệt kê|cho biết)(?=[^\p{L}]|$)/iu;
const RESEARCH = /(^|[^\p{L}])(nghiên cứu|tìm hiểu|so sánh|khảo sát|research|compare|survey|investigate)(?=[^\p{L}]|$)/iu;
const WATCH = /(^|[^\p{L}])(theo dõi|canh|giám sát|watch|monitor|keep an eye)(?=[^\p{L}]|$)/iu;
// v5.4.1: động từ sửa bị phủ định ("không sửa code", "đừng đổi file", "don't change") không phải ý định sửa.
const NEG_EDIT = new RegExp(`(^|[^\\p{L}])(không được|không|đừng|chớ|cấm|do not|don't|dont|never|no)\\s+(?:${EDIT.source.match(/\(sửa[^)]*\)/)[0].slice(1, -1)})(?=[^\\p{L}]|$)`, 'giu');
// "hỏi thêm", "giải thích thêm", "xem thêm": "thêm" ở đây không phải động từ sửa.
const READ_MORE = /(^|[^\p{L}])(hỏi|nói|giải thích|xem|đọc|tìm hiểu|cho biết|kể|liệt kê)\s+thêm(?=[^\p{L}]|$)/giu;
const ITEM = /^\s*(?:\d+[.)]|[-*•])\s+(.+)$/;
const DEP = /\((?:sau|after|phụ thuộc|depends on)\s*(?:việc|bước|task|step)?\s*([\d\s,]+)\)/i;

const KIND_OF = { read: 'ask', fix: 'fix', work: 'work', research: 'research', watch: 'ask', goal: 'work' };

// Trả { intent, kind, text, explicit }. explicit = người dùng ghi rõ bằng cú pháp (?, /ask, /fix...).
function classify(raw) {
  let s = String(raw || '').trim();
  let m;
  if (s.startsWith('?')) return { intent: 'read', kind: 'ask', text: s.slice(1).trim(), explicit: true };
  if ((m = /^\/(ask|research|fix|work|watch|goal)\b\s*/.exec(s))) {
    s = s.slice(m[0].length).trim();
    const intent = m[1] === 'ask' ? 'read' : m[1];
    return { intent, kind: KIND_OF[intent], text: s, explicit: true };
  }
  const lines = s.split('\n');
  const items = lines.filter((l) => ITEM.test(l));
  const edit = EDIT.test(s.replace(NEG_EDIT, ' ').replace(READ_MORE, ' $2 '));
  if (items.length >= 2 && edit) return { intent: 'goal', kind: 'work', text: s, explicit: false };
  if (WATCH.test(s) && !edit) return { intent: 'watch', kind: 'ask', text: s, explicit: false };
  if (RESEARCH.test(s) && !edit) return { intent: 'research', kind: 'research', text: s, explicit: false };
  if (edit) return { intent: 'work', kind: 'work', text: s, explicit: false };
  if (READ.test(s) || /\?\s*$/.test(s)) return { intent: 'read', kind: 'ask', text: s, explicit: false };
  return { intent: 'ambiguous', kind: null, text: s, explicit: false };
}

// Đường dẫn file nhắc trong mục tiêu (phạm vi gợi ý, không phải quyền).
function pathsIn(s) {
  return [...new Set((String(s).match(/(?:^|\s|`)([\w.-]+(?:\/[\w.-]+)+|[\w-]+\.(?:js|ts|py|go|rs|md|json|yml|yaml|sh|css|html))(?=[\s`,.;:)]|$)/g) || [])
    .map((x) => x.replace(/^[\s`]+/, '').replace(/[.]+$/, '')))].slice(0, 20);
}

const sentences = (s) => String(s).split(/\n|(?<=[.;])\s+/).map((x) => x.replace(ITEM, '$1').trim()).filter(Boolean);

// TaskSpec: mục tiêu, phạm vi, ràng buộc, tiêu chí nghiệm thu, artifact mong đợi. Không chứa quyền.
function buildSpec({ text, intent, repoId = null }) {
  const s = String(text || '').trim();
  const constraints = sentences(s).filter((x) => /(không được|đừng|không sửa|không đụng|chỉ được|must not|do not|don't|never|only)/i.test(x)).slice(0, 10);
  const accept = sentences(s).filter((x) => /(nghiệm thu|tiêu chí|acceptance|phải (pass|xanh|qua)|test .*(pass|xanh)|kết quả mong đợi)/i.test(x)).slice(0, 10);
  const edits = ['work', 'fix', 'goal'].includes(intent);
  const acceptance = [...accept];
  if (edits) acceptance.push('Lệnh test của repo thoát 0 trên đúng tree được review', 'Reviewer độc lập trả ACCEPT cho đúng tree đó');
  const artifacts = edits ? ['branch', 'diff', 'test_log', 'review'] : intent === 'watch' ? ['signal'] : ['answer'];
  return { objective: s, intent, scope: { repoId, paths: pathsIn(s) }, constraints, acceptance, artifacts };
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
