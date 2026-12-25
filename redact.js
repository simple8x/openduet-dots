'use strict';

// Hai mức làm sạch văn bản lỗi. Log server (console.error qua logSafe) chỉ nhận bản đã lọc; bản gốc chỉ có trong data/state.json (0600).
//
// scrubSecrets: cho UI, thông báo Android, log bước và log test gửi cho agent Fixer.
//   Chỉ bỏ những gì chắc chắn là bí mật (mật khẩu trong URL, tham số token, Bearer, key=..., key có tiền tố quen thuộc).
//   Giữ đường dẫn, host, commit SHA, số dòng vì người dùng và agent cần chúng để sửa lỗi.
// safeReason: cho prompt gửi tới provider khi văn bản lỗi KHÔNG phải nội dung agent cần (vd lý do nhánh research lỗi).
//   Bỏ thêm URL, đường dẫn tuyệt đối, mọi chuỗi liền dài giống token, rồi cắt ngắn.

const KNOWN_TOKENS = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI / Anthropic / OpenRouter
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, // GitHub
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}/g, // Google API key
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
];

// Tên trường/biến/header thường chứa bí mật (so khớp cả dạng a_b, a-b, ab; không phân biệt hoa thường).
const LABELS = [
  'password', 'passwd', 'secret', 'token', 'apikey', 'api[_-]?key', 'authorization',
  'x-api-key', 'x-auth-token', 'auth[_-]?token', 'access[_-]?token', 'refresh[_-]?token', 'id[_-]?token',
  'session[_-]?token', 'client[_-]?secret', 'private[_-]?key', 'secret[_-]?key', 'access[_-]?key[_-]?secret',
].join('|');
// Giá trị sau nhãn: chuỗi trong nháy kép/đơn (che trọn, kể cả dấu cách, \" và \' bên trong; thiếu nháy đóng thì tới
// cuối dòng), chuỗi JSON bị mã hoá hai lần (\"...\"), hoặc một từ không nháy. Chỉ thay phần giá trị, giữ nhãn và phần sau.
const VALUE = String.raw`(?:\\"(?:(?!\\").)*(?:\\")?|"(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|(?:bearer\s+|basic\s+)?[^\s'",;&}\\]+)`;
const maskValue = (v) => {
  if (v.startsWith('\\"')) return v.endsWith('\\"') && v.length > 2 ? '\\"***\\"' : '\\"***';
  const q = v[0];
  if (q === '"' || q === "'") return v.length > 1 && v.endsWith(q) ? `${q}***${q}` : `${q}***`;
  return '***';
};
// key: value | key=value | "key": "value" | 'key' = 'value' | \"key\":\"value\"
const LABELED = new RegExp(`(^|[^A-Za-z0-9_-])((?:${LABELS}))(\\\\?["']?\\s*[:=]\\s*)(?!\\[REDACTED\\])(${VALUE})`, 'gi');
// Dòng YAML "key: giá trị nhiều từ" (nhãn ở đầu dòng, giá trị không nháy): che tới cuối dòng, giữ "# chú thích".
const YAML_LINE = new RegExp(`^([ \\t]*(?:-[ \\t]+)?)((?:${LABELS}))([ \\t]*:[ \\t]+)(?!["'\\s]|\\[REDACTED\\])([^\\r\\n]*?)([ \\t]+#[^\\r\\n]*)?$`, 'gim');
const QUERY = new RegExp(`([?&#](?:${LABELS}|auth|pwd|sig|signature|key|code)=)[^&\\s#'"]+`, 'gi');
// Biến môi trường viết HOA có chứa SECRET/TOKEN/PASSWORD/... (vd AWS_SECRET_ACCESS_KEY=...). Có thể che nhầm
// biến vô hại như MAX_TOKENS=1000; chấp nhận để thiên về an toàn.
// Lookahead chỉ dò từ khoá một lần mỗi từ: chuỗi dài kiểu SECRETSECRET... không làm regex chạy bậc hai.
const ENV_NAME = new RegExp(`\\b(?=[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY))([A-Z0-9_]+)(\\s*[:=]\\s*)(?!\\[REDACTED\\])(${VALUE})`, 'g');
const PEM = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g; // kể cả khi bị cắt mất phần END

// YAML nhiều dòng sau một nhãn bí mật, xử lý theo dòng trước khi chạy regex:
//  - block scalar | |- |+ > >- >+ (kèm chỉ số thụt 1-9): che cả dòng khai báo và mọi dòng nội dung thụt sâu hơn cột của nhãn;
//  - giá trị có nháy mở mà đóng ở dòng sau: che cả đoạn tới nháy đóng;
//  - nháy không đóng, hoặc giá trị thường có dòng nối tiếp thụt sâu hơn: che dòng đó và các dòng nối tiếp (an toàn hơn là để lộ).
// Dòng trống ở giữa khối bị bỏ cùng khối; dòng trống ở cuối khối được giữ để không đổi bố cục. Thay bằng "[REDACTED]".
const REDACTED = '[REDACTED]';
const YAML_KEY = new RegExp(`^([ \\t]*)(-[ \\t]+)?(["']?)((?:${LABELS}))\\3([ \\t]*:)(?:[ \\t]+(.*?))?[ \\t]*\\r?$`, 'i');
const BLOCK = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:[ \t]+#.*)?$/;
const indentOf = (line) => line.match(/^[ \t]*/)[0].length;
const isBlank = (line) => /^[ \t]*\r?$/.test(line);
function closesQuote(str, q, from) { // vị trí nháy đóng (bỏ qua \" và '' theo YAML), -1 nếu không có
  for (let i = from; i < str.length; i++) {
    if (q === '"' && str[i] === '\\') { i++; continue; }
    if (str[i] === q) { if (q === "'" && str[i + 1] === "'") { i++; continue; } return i; }
  }
  return -1;
}
function yamlMultiline(text) {
  if (!/[:]/.test(text) || !/\n/.test(text)) return text; // chỉ có ý nghĩa khi có nhiều dòng
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = YAML_KEY.exec(lines[i]);
    if (!m) { out.push(lines[i]); continue; }
    const [, ind, dash = '', kq, key, colon, rawVal = ''] = m;
    const col = ind.length + dash.length; // cột của nhãn; nội dung phải thụt sâu hơn
    const val = rawVal.trim();
    const cr = lines[i].endsWith('\r') ? '\r' : '';
    // các dòng tiếp theo thuộc giá trị: dòng trống hoặc thụt sâu hơn cột nhãn
    let j = i + 1;
    let lastContent = i;
    while (j < lines.length && (isBlank(lines[j]) || indentOf(lines[j]) > col)) { if (!isBlank(lines[j])) lastContent = j; j++; }
    const head = `${ind}${dash}${kq}${key}${kq}${colon} ${REDACTED}${cr}`;
    const q = val[0];
    if (BLOCK.test(val) || (!val && lastContent > i)) {
      out.push(head);
      i = lastContent; // bỏ nội dung khối; dòng trống cuối khối (nếu có) được giữ ở vòng sau
      continue;
    }
    if (q === '"' || q === "'") {
      const startAt = lines[i].indexOf(q, ind.length + dash.length + kq.length * 2 + key.length + colon.length);
      if (closesQuote(lines[i], q, startAt + 1) >= 0) { out.push(lines[i]); continue; } // đóng trên cùng dòng: để regex xử lý
      let k = i + 1;
      let end = -1;
      for (; k < lines.length; k++) { end = closesQuote(lines[k], q, 0); if (end >= 0) break; }
      if (end >= 0) { out.push(`${ind}${dash}${kq}${key}${kq}${colon} ${REDACTED}${lines[k].slice(end + 1)}`); i = k; continue; }
      out.push(head); // nháy không bao giờ đóng: che dòng này và các dòng nối tiếp thụt sâu hơn
      i = lastContent;
      continue;
    }
    if (val && lastContent > i) { out.push(head); i = lastContent; continue; } // giá trị thường kéo dài nhiều dòng
    out.push(lines[i]);
  }
  return out.join('\n');
}

function scrubSecrets(input) {
  let text = yamlMultiline(String(input ?? ''));
  text = text
    .replace(PEM, '-----BEGIN PRIVATE KEY-----***-----END PRIVATE KEY-----')
    .replace(/:\/\/[^\s/@:]+:[^\s/@]+@/g, '://***@') // https://user:pass@host; neo ở "://" để chạy tuyến tính
    .replace(QUERY, '$1***')
    .replace(/\b((?:set-)?cookie)(\s*:\s*)[^\r\n]+/gi, '$1$2***')
    .replace(YAML_LINE, (m, a, k, sep, v, c = '') => `${a}${k}${sep}***${c}`)
    .replace(LABELED, (m, a, k, sep, v) => `${a}${k}${sep}${maskValue(v)}`)
    .replace(ENV_NAME, (m, k, sep, v) => `${k}${sep}${maskValue(v)}`)
    .replace(/\bbearer\s+[^\s'",;]+/gi, 'Bearer ***');
  for (const re of KNOWN_TOKENS) text = text.replace(re, '***');
  return text;
}

const ERROR_CODES = { ENOENT: 'không tìm thấy file/thư mục', EACCES: 'không có quyền truy cập', EPERM: 'không có quyền truy cập', ETIMEDOUT: 'hết thời gian chờ', ECONNREFUSED: 'không kết nối được', ECONNRESET: 'kết nối bị ngắt', ENOTFOUND: 'không phân giải được tên máy' };

function safeReason(err) {
  if (err?.code && ERROR_CODES[err.code]) return ERROR_CODES[err.code];
  const text = scrubSecrets(err?.message ?? err ?? '')
    .replace(/(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/\S+/gi, '<url>') // chỉ bắt đầu ở đầu chuỗi liền: tuyến tính, không sót phần đầu
    .replace(/(?:[A-Za-z]:\\|\\\\)[^\s'"`]*/g, '<đường dẫn>')
    .replace(/(^|[\s'"`(=:])(?:~|\.{1,2})?\/[^\s'"`)]+/g, '$1<đường dẫn>')
    .replace(/\bkey\b(\s*[:=]\s*)\S+/gi, 'key$1***')
    .replace(/[A-Za-z0-9_\-.+/]{24,}={0,2}/g, '***')
    .replace(/\s+/g, ' ')
    .trim();
  const out = text || 'lỗi không rõ';
  return out.length > 200 ? `${out.slice(0, 199)}…` : out;
}

// Log server (journalctl, file log) cũng là nơi người khác có thể đọc: chỉ ghi bản đã lọc, kèm stack để debug.
// Bản gốc duy nhất của output nằm trong data/state.json (0600).
// Lọc cả nhãn: nhãn có thể chứa dữ liệu động (vd tiêu đề nhánh research do agent/người dùng đặt).
function logSafe(label, err) {
  const text = err instanceof Error ? (err.stack || err.message) : String(err ?? '');
  console.error(scrubSecrets(String(label ?? '')), scrubSecrets(text));
}

module.exports = { scrubSecrets, safeReason, logSafe };
