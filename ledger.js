'use strict';

// L5 — sổ sự kiện chỉ ghi thêm, mỗi run một file JSONL, có chuỗi băm.
// Đây là nguồn sự thật của graph: trạng thái luôn tính lại từ sổ, không đọc từ bộ nhớ hay lời agent.
// Chuỗi băm KHÔNG có khoá: phát hiện hỏng file và sửa giữa chừng, không chống được kẻ có quyền ghi data/
// viết lại toàn bộ sổ. Muốn chống phải có khoá/neo bên ngoài (chưa quyết, xem docs).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const GENESIS = '0'.repeat(64);
const hashOf = ({ seq, ts, type, data, prev }) => sha256(JSON.stringify([seq, ts, type, data, prev]));

class LedgerError extends Error {}

class Ledger {
  constructor(file) {
    this.file = file;
    this.events = [];
    this.torn = false;
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (!text) return;
    // Mất điện giữa lúc ghi chỉ có thể để lại dòng cuối thiếu "\n". Dòng đó chưa từng được xác nhận nên bỏ được.
    const end = text.lastIndexOf('\n') + 1;
    this.torn = end < text.length;
    for (const line of text.slice(0, end).split('\n').slice(0, -1)) {
      let e;
      try { e = JSON.parse(line); } catch { throw new LedgerError(`Sổ sự kiện hỏng ở dòng ${this.events.length + 1}.`); }
      if (e.seq !== this.events.length + 1 || e.prev !== this.head.hash || e.hash !== hashOf(e)) {
        throw new LedgerError(`Sổ sự kiện bị sửa hoặc hỏng ở dòng ${this.events.length + 1}.`);
      }
      this.events.push(e);
    }
    if (this.torn) fs.truncateSync(file, Buffer.byteLength(text.slice(0, end)));
  }

  get head() {
    const e = this.events[this.events.length - 1];
    return e ? { seq: e.seq, hash: e.hash } : { seq: 0, hash: GENESIS };
  }

  // mark = đầu sổ mà state.json từng thấy. Sổ ngắn hơn hoặc khác băm nghĩa là đã bị cắt/thay.
  assertExtends(mark) {
    if (!mark?.seq) return;
    if (this.events[mark.seq - 1]?.hash !== mark.hash) throw new LedgerError('Sổ sự kiện bị cắt ngắn hoặc thay thế so với state.json.');
  }

  // Chỉ trả về sau fsync: sự kiện đã trả về là chắc chắn còn sau khi crash.
  append(type, data = {}) {
    const e = { seq: this.head.seq + 1, ts: new Date().toISOString(), type, data: JSON.parse(JSON.stringify(data)), prev: this.head.hash };
    e.hash = hashOf(e);
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const before = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
    const fd = fs.openSync(this.file, 'a', 0o600);
    try {
      const buf = Buffer.from(JSON.stringify(e) + '\n');
      for (let at = 0; at < buf.length;) at += fs.writeSync(fd, buf, at);
      fs.fsyncSync(fd);
    } catch (err) {
      try { fs.ftruncateSync(fd, before); } catch (_) {} // đĩa đầy: không để lại nửa dòng chặn lần ghi sau
      throw err;
    } finally { fs.closeSync(fd); }
    this.events.push(e);
    return e;
  }
}

module.exports = { Ledger, LedgerError, sha256 };
