'use strict';
// Lưu trạng thái JSON nguyên tử (ghi file tạm, fsync, rename), quyền 0600.
// v5.2 (P1): trạng thái quan trọng hỏng thì KHÔNG thay bằng trạng thái rỗng. loadCritical ném StateCorruptError, giữ
// nguyên file gốc (không đổi tên, không ghi đè) để server vào chế độ phục hồi. Chỉ "chưa có file" (cài mới) mới dùng mặc định.
// v5.3 (P1): validate trả mảng lỗi schema (core/schema.js), không chỉ kiểm kiểu ngoài cùng. Vào phục hồi thì sao lưu
// (chép, không di chuyển) file hỏng vào data/recovery/ trước mọi thao tác.
const fs = require('fs');
const path = require('path');

function writeFileAtomic(file, text, mode = 0o600) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', mode);
  try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  // Linux production: commit the rename too, not just the temporary file,
  // before authorizing an irreversible effect from persisted state.
  if (process.platform === 'linux') {
    const dir = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
}

const REASONS = { unreadable: 'không đọc được', json: 'không phải JSON hợp lệ', schema: 'sai schema', missing: 'bị thiếu trong khi bản cài đã có dữ liệu' };
class StateCorruptError extends Error {
  constructor(store, file, reason, details = []) {
    super(`Trạng thái "${store}" (${file}) ${REASONS[reason] || reason}${details.length ? `: ${details.slice(0, 5).join('; ')}` : ''}.`);
    Object.assign(this, { store, file, reason, details: details.slice(0, 20) });
  }
}

// validate(v) -> mảng lỗi (rỗng = hợp lệ). Hàm trả boolean vẫn được nhận (tương thích v5.2).
function loadCritical(store, file, fallback, validate = () => []) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return fallback();
    throw new StateCorruptError(store, file, 'unreadable');
  }
  let v;
  try { v = JSON.parse(raw); } catch { throw new StateCorruptError(store, file, 'json'); }
  const r = validate(v);
  const errs = Array.isArray(r) ? r : (r ? [] : ['kiểu ngoài cùng sai']);
  if (errs.length) throw new StateCorruptError(store, file, 'schema', errs);
  return v;
}

// Chép file vào data/recovery/<tên>.<thời điểm>.bak (không ghi đè bản đã có). Trả đường dẫn hoặc null.
function backupForRecovery(file, dataDir) {
  try {
    if (!fs.existsSync(file)) return null;
    const dir = path.join(dataDir, 'recovery');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dest = path.join(dir, `${path.basename(file)}.${new Date().toISOString().replace(/[:.]/g, '-')}.bak`);
    fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(dest, 0o600);
    return dest;
  } catch { return null; }
}

module.exports = { writeFileAtomic, loadCritical, StateCorruptError, backupForRecovery };
