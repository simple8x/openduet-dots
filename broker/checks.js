'use strict';
// v5.5: kiểm ranh giới lúc khởi động (broker và controller dùng chung). Mọi kiểm fail -> từ chối (fail closed).
const fs = require('fs');
const path = require('path');

// Một đường dẫn (và MỌI thư mục cha, cả theo đường dẫn gốc lẫn realpath) chỉ do `owners` sở hữu và không ghi được bởi
// nhóm/người khác. Dùng cho binary (git, gh, setpriv, bwrap), file cấu hình, thư mục trạng thái của broker.
function trustedPath(p, owners) {
  if (!path.isAbsolute(String(p || ''))) return `không phải đường dẫn tuyệt đối: ${p}`;
  const chains = new Set();
  let real;
  try { real = fs.realpathSync(p); } catch { return `không có: ${p}`; }
  for (const start of [path.resolve(p), real]) {
    for (let d = start; ; d = path.dirname(d)) { chains.add(d); if (d === path.dirname(d)) break; }
  }
  for (const d of chains) {
    let st;
    try { st = fs.lstatSync(d); } catch { continue; } // phần tử chỉ có ở đường dẫn gốc đã được realpath thay thế
    if (st.isSymbolicLink()) { try { st = fs.statSync(d); } catch { return `liên kết hỏng: ${d}`; } }
    if (!owners.includes(st.uid)) return `${d} thuộc uid ${st.uid} (chỉ chấp nhận ${owners.join(',')})`;
    if (st.mode & 0o022) return `${d} ghi được bởi nhóm/người khác (mode ${(st.mode & 0o777).toString(8)})`;
  }
  return null;
}

// Chọn binary đầu tiên trong danh sách tuyệt đối thoả trustedPath. Không bao giờ tìm theo PATH.
function pinBin(candidates, owners, { check = true } = {}) {
  const tried = [];
  for (const c of candidates.filter(Boolean)) {
    if (!path.isAbsolute(c)) { tried.push(`${c}: không tuyệt đối`); continue; }
    let st; try { st = fs.statSync(c); } catch { tried.push(`${c}: không có`); continue; }
    if (!st.isFile() || !(st.mode & 0o111)) { tried.push(`${c}: không chạy được`); continue; }
    const why = check ? trustedPath(c, owners) : null;
    if (why) { tried.push(why); continue; }
    return { bin: c, tried };
  }
  return { bin: null, tried };
}

// Thư mục chỉ của chủ (không cho nhóm/người khác quyền gì): trạng thái, home của broker.
function privateDir(d, uid) {
  let st; try { st = fs.statSync(d); } catch { return `không có: ${d}`; }
  if (!st.isDirectory()) return `không phải thư mục: ${d}`;
  if (st.uid !== uid) return `${d} thuộc uid ${st.uid}, cần ${uid}`;
  if (st.mode & 0o077) return `${d} mở cho nhóm/người khác (mode ${(st.mode & 0o777).toString(8)})`;
  return null;
}
// Thư mục socket / khoá: chủ = broker, nhóm (controller) được đọc, người khác không có quyền.
function groupDir(d, uid) {
  let st; try { st = fs.statSync(d); } catch { return `không có: ${d}`; }
  if (st.uid !== uid) return `${d} thuộc uid ${st.uid}, cần ${uid}`;
  if (st.mode & 0o007) return `${d} mở cho người khác (mode ${(st.mode & 0o777).toString(8)})`;
  if (st.mode & 0o020) return `${d} nhóm ghi được`;
  return null;
}
// Thời điểm khởi động (trường 22 của /proc/<pid>/stat) của tiến trình CÒN SỐNG; tiến trình đã chết (zombie, chưa được thu) = null.
function procStart(pid) {
  try {
    const st = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); const f = st.slice(st.lastIndexOf(')') + 2).split(' ');
    if (f[0] === 'Z' || f[0] === 'X') return null;
    return f[19] || null;
  } catch { return null; }
}
// Shim strict do chính server tạo trong data/launcher (0700): file thường, không symlink, chủ = uid server, không ai khác ghi;
// thư mục chứa là của uid server và 0700 (agent không thấy data/ trong sandbox). Không dùng PATH.
function ownShim(p, uid) {
  if (!p || !path.isAbsolute(p)) return null;
  try {
    const st = fs.lstatSync(p); const dst = fs.lstatSync(path.dirname(p));
    if (!st.isFile() || st.uid !== uid || (st.mode & 0o022) || !(st.mode & 0o100)) return null;
    if (!dst.isDirectory() || dst.uid !== uid || (dst.mode & 0o077)) return null;
    return p;
  } catch { return null; }
}
module.exports = { ownShim, trustedPath, pinBin, privateDir, groupDir, procStart };
