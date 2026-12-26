'use strict';
// Journal (Dots Activity View, DeskDive SessionEventStream): append-only JSONL, seq tăng dần qua khởi động lại,
// đọc tiếp bằng con trỏ after. Chỉ ghi các trường cố định; nội dung (prompt, output, tin nhắn, mục tiêu, đường dẫn) bị bỏ
// trước khi ghi, theo kiểu "privacy exclusions" của DeskDive.
const fs = require('fs');

const FIELDS = new Set(['type', 'taskId', 'repoId', 'questionId', 'action', 'class', 'state', 'from', 'by', 'decision', 'code', 'count', 'origin']);

// v5.2 (P1/P2): mở file chỉ đọc phần đuôi (không đọc cả file); đọc tiếp bằng tìm nhị phân theo seq trên vị trí byte.
const CHUNK = 64 * 1024; // kích thước khối đọc (kỹ thuật, không phải chính sách)

function lastSeqOf(file, stats) {
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return 0; }
  try {
    const size = fs.fstatSync(fd).size;
    let pos = size; let tail = '';
    while (pos > 0) {
      const n = Math.min(CHUNK, pos);
      pos -= n;
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, pos);
      stats.bytesRead += n;
      tail = buf.toString('utf8') + tail;
      const lines = tail.split('\n');
      for (let i = lines.length - 1; i >= (pos > 0 ? 1 : 0); i--) { try { const seq = Number(JSON.parse(lines[i]).seq); if (seq) return seq; } catch { /* dòng hỏng hoặc chưa trọn */ } }
    }
    return 0;
  } finally { fs.closeSync(fd); }
}

// Đọc dòng trọn vẹn bắt đầu sau vị trí pos (bỏ phần dòng dở). Trả { seq, start, end } hoặc null.
function lineAt(fd, pos, size, stats) {
  let start = pos;
  if (pos > 0) {
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, pos - 1); stats.bytesRead += 1;
    if (b[0] !== 10) { // tìm '\n' kế tiếp
      let p = pos; let found = -1;
      while (p < size && found < 0) { const n = Math.min(4096, size - p); const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, p); stats.bytesRead += n; const i = buf.indexOf(10); if (i >= 0) found = p + i; p += n; }
      if (found < 0) return null;
      start = found + 1;
    }
  }
  let p = start; const parts = [];
  while (p < size) { const n = Math.min(4096, size - p); const buf = Buffer.alloc(n); fs.readSync(fd, buf, 0, n, p); stats.bytesRead += n; const i = buf.indexOf(10); if (i >= 0) { parts.push(buf.subarray(0, i)); p += i + 1; break; } parts.push(buf); p += n; }
  if (start >= size) return null;
  let seq = null;
  try { seq = Number(JSON.parse(Buffer.concat(parts).toString('utf8')).seq) || null; } catch { seq = null; }
  return { seq, start, end: p };
}

// v5.3 (P1 journal): lưu trữ theo phân đoạn (segment) có manifest + sha256, xử lý theo khối (bộ nhớ có chặn), đồng bộ
// (không xen với append, vì append cũng đồng bộ trong cùng tiến trình). Không dùng "seq cao nhất" làm bằng chứng đã lưu:
//  - Phần đầu file chính (mọi byte trước sự kiện đầu tiên còn trong hạn giữ) được chép NGUYÊN VĂN sang segment mới, kể cả
//    dòng hỏng, seq trùng, seq lùi; bất thường được ghi vào manifest, không dòng nào bị bỏ.
//  - Thứ tự commit: ghi segment, fsync, đọc lại kiểm sha256 -> ghi manifest (kèm "pending" = số byte + sha256 phần đầu
//    file chính sẽ cắt) -> ghi file chính mới (phần còn lại), fsync, rename -> xoá pending.
//  - Khởi động lại sau crash: segment không có trong manifest = mồ côi, đổi tên .orphan (giữ làm bằng chứng, không tính);
//    pending còn và phần đầu file chính khớp sha256 -> cắt nốt; không khớp -> file chính đã được cắt -> xoá pending.
//  - Manifest hỏng, segment thiếu/sai kích thước/sai sha256, hoặc còn file lưu trữ kiểu v5.2: KHÔNG lưu trữ, không cắt
//    file chính (trả ok:false + mã lý do).
const crypto = require('crypto');
const path = require('path');

function fsyncDir(dir) { try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* một số FS không hỗ trợ */ } }

// Gọi fn(buf) cho từng khối của [from, to) trong file. Trả số byte.
function eachChunk(fd, from, to, stats, fn) {
  const buf = Buffer.alloc(CHUNK);
  let pos = from;
  while (pos < to) {
    const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, to - pos), pos);
    if (n <= 0) break;
    stats.bytesRead += n;
    stats.peakHeld = Math.max(stats.peakHeld || 0, CHUNK);
    fn(buf.subarray(0, n));
    pos += n;
  }
  return pos - from;
}

function sha256Range(file, from, to, stats) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try { eachChunk(fd, from, to, stats, (b) => h.update(b)); } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function copyRange(srcFd, from, to, destFile, stats) {
  const h = crypto.createHash('sha256');
  const out = fs.openSync(destFile, 'wx', 0o600);
  try {
    eachChunk(srcFd, from, to, stats, (b) => { h.update(b); let off = 0; while (off < b.length) off += fs.writeSync(out, b, off, b.length - off); });
    fs.fsyncSync(out);
  } finally { fs.closeSync(out); }
  return h.digest('hex');
}

class Journal {
  constructor(file) {
    this.file = file;
    this.legacyArchive = file.replace(/\.jsonl$/, '') + '.archive.jsonl'; // định dạng v5.2: không dùng nữa
    this.archiveDir = file.replace(/\.jsonl$/, '') + '.archive';
    this.manifestFile = path.join(this.archiveDir, 'manifest.json');
    this.stats = { bytesRead: 0, peakHeld: 0 };
    const m = this.loadManifest();
    this.seq = Math.max(lastSeqOf(file, this.stats), m.ok ? m.manifest.lastSeq || 0 : 0, lastSeqOf(this.legacyArchive, this.stats));
    this.listeners = new Set();
    this.crashAt = null; // chỉ dùng trong test: tên bước để giả lập crash
  }

  append(fact) {
    const ev = { seq: ++this.seq, at: new Date().toISOString() };
    for (const [k, v] of Object.entries(fact || {})) {
      if (FIELDS.has(k) && v !== undefined && v !== null) ev[k] = typeof v === 'number' ? v : String(v).slice(0, 64);
    }
    fs.appendFileSync(this.file, `${JSON.stringify(ev)}\n`, { mode: 0o600 });
    for (const fn of this.listeners) fn(ev);
    return ev;
  }

  // Sự kiện có seq > after, tối đa limit (0 = không giới hạn). Tìm nhị phân vị trí bắt đầu: số byte đọc ~ log(kích thước) + kết quả.
  read(after = 0, limit = 0) {
    let fd;
    try { fd = fs.openSync(this.file, 'r'); } catch { return { events: [], last: this.seq }; }
    try {
      const size = fs.fstatSync(fd).size;
      let lo = 0; let hi = size;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        const l = lineAt(fd, mid, size, this.stats);
        if (!l) { hi = mid; continue; }
        if (l.seq !== null && l.seq <= after) lo = l.end; else hi = mid;
      }
      const events = [];
      let pos = lo;
      while (pos < size) {
        const l = lineAt(fd, pos, size, this.stats);
        if (!l) break;
        if (l.seq !== null && l.seq > after) {
          const buf = Buffer.alloc(l.end - l.start); fs.readSync(fd, buf, 0, buf.length, l.start); this.stats.bytesRead += buf.length;
          try { events.push(JSON.parse(buf.toString('utf8'))); } catch { /* bỏ dòng hỏng */ }
          if (limit > 0 && events.length >= limit) break;
        }
        pos = l.end;
      }
      return { events, last: this.seq };
    } finally { fs.closeSync(fd); }
  }

  loadManifest() {
    let raw;
    try { raw = fs.readFileSync(this.manifestFile, 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return { ok: true, manifest: { version: 1, segments: [], lastSeq: 0, pending: null } };
      return { ok: false, code: 'manifest_unreadable' };
    }
    try {
      const m = JSON.parse(raw);
      if (!m || m.version !== 1 || !Array.isArray(m.segments) || !Number.isInteger(m.lastSeq)) return { ok: false, code: 'manifest_invalid' };
      for (const s of m.segments) if (!s || !/^seg-\d{6}\.jsonl$/.test(s.name) || !Number.isInteger(s.bytes) || !/^[0-9a-f]{64}$/.test(s.sha256)) return { ok: false, code: 'manifest_invalid' };
      return { ok: true, manifest: m };
    } catch { return { ok: false, code: 'manifest_invalid' }; }
  }

  saveManifest(m) {
    const tmp = `${this.manifestFile}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(m, null, 1)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.manifestFile);
    fsyncDir(this.archiveDir);
  }

  // Kiểm toàn bộ lưu trữ: mỗi segment trong manifest có đủ, đúng kích thước; full=true thì kiểm cả sha256 từng segment.
  verifyArchive({ full = false } = {}) {
    if (fs.existsSync(this.legacyArchive)) return { ok: false, code: 'legacy_archive_present' };
    const lm = this.loadManifest();
    if (!lm.ok) return lm;
    const m = lm.manifest;
    for (let i = 0; i < m.segments.length; i++) {
      const s = m.segments[i];
      const f = path.join(this.archiveDir, s.name);
      let st; try { st = fs.statSync(f); } catch { return { ok: false, code: 'segment_missing', segment: s.name }; }
      if (st.size !== s.bytes) return { ok: false, code: 'segment_size_mismatch', segment: s.name };
      if ((full || i === m.segments.length - 1) && sha256Range(f, 0, s.bytes, this.stats) !== s.sha256) return { ok: false, code: 'segment_checksum_mismatch', segment: s.name };
    }
    return { ok: true, manifest: m };
  }

  crash(step) { if (this.crashAt === step) throw Object.assign(new Error(`crash giả lập: ${step}`), { code: 'test_crash' }); }

  // Ghi lại file chính bỏ `bytes` byte đầu (đồng bộ, theo khối).
  cutMain(bytes) {
    const fd = fs.openSync(this.file, 'r');
    const tmp = `${this.file}.tmp-${process.pid}`;
    try {
      const size = fs.fstatSync(fd).size;
      try { fs.rmSync(tmp, { force: true }); } catch { /* */ }
      copyRange(fd, bytes, size, tmp, this.stats);
    } finally { fs.closeSync(fd); }
    this.crash('main_tmp');
    fs.renameSync(tmp, this.file);
    fsyncDir(path.dirname(this.file));
    this.crash('main_renamed');
  }

  // Chuyển sự kiện có at < cutoffIso (phần đầu liên tục của file chính) sang segment mới. Trả { ok, moved, bytes, code }.
  archive(cutoffIso) {
    const v = this.verifyArchive();
    if (!v.ok) return { ok: false, moved: 0, code: v.code, segment: v.segment };
    const m = v.manifest;
    fs.mkdirSync(this.archiveDir, { recursive: true, mode: 0o700 });
    // Dọn file tạm của lần chạy trước (bản chép dở do crash; file chính chưa bị thay).
    for (const f of fs.readdirSync(path.dirname(this.file))) if (f.startsWith(`${path.basename(this.file)}.tmp-`)) fs.rmSync(path.join(path.dirname(this.file), f), { force: true });
    // Segment mồ côi (ghi xong nhưng manifest chưa nhận): đổi tên, không tính.
    const listed = new Set(m.segments.map((s) => s.name));
    for (const f of fs.readdirSync(this.archiveDir)) if (/^seg-\d{6}\.jsonl$/.test(f) && !listed.has(f)) fs.renameSync(path.join(this.archiveDir, f), path.join(this.archiveDir, `${f}.orphan-${Date.now()}`));
    // Hoàn tất lần cắt dở.
    if (m.pending) {
      let size = 0; try { size = fs.statSync(this.file).size; } catch { /* */ }
      if (size >= m.pending.bytes && sha256Range(this.file, 0, m.pending.bytes, this.stats) === m.pending.sha256) this.cutMain(m.pending.bytes);
      m.pending = null;
      this.saveManifest(m);
    }
    let fd;
    try { fd = fs.openSync(this.file, 'r'); } catch { return { ok: true, moved: 0 }; }
    let cut = 0; let lines = 0; const an = { corrupt: 0, gaps: 0, duplicates: 0, outOfOrder: 0 };
    let firstSeq = null; let maxSeq = m.lastSeq; let prev = m.lastSeq;
    try {
      const size = fs.fstatSync(fd).size;
      let carry = Buffer.alloc(0); let pos = 0; let stop = false;
      const buf = Buffer.alloc(CHUNK);
      while (pos < size && !stop) {
        const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
        if (n <= 0) break;
        this.stats.bytesRead += n;
        let data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
        const lineStartBase = pos - carry.length;
        pos += n;
        let off = 0;
        for (;;) {
          const i = data.indexOf(10, off);
          if (i < 0) break;
          const line = data.subarray(off, i).toString('utf8');
          let ev = null; try { ev = JSON.parse(line); } catch { ev = null; }
          if (ev && typeof ev.at === 'string' && ev.at >= cutoffIso) { stop = true; break; }
          if (!ev || !Number.isInteger(ev.seq)) an.corrupt++;
          else {
            if (firstSeq === null) firstSeq = ev.seq;
            if (ev.seq === prev) an.duplicates++; else if (ev.seq < prev) an.outOfOrder++; else if (ev.seq > prev + 1) an.gaps++;
            prev = ev.seq; maxSeq = Math.max(maxSeq, ev.seq);
          }
          lines++;
          off = i + 1;
          cut = lineStartBase + off;
        }
        carry = Buffer.from(data.subarray(off)); // dòng chưa trọn (hoặc dòng cuối chưa có '\n': không lưu trữ)
        this.stats.peakHeld = Math.max(this.stats.peakHeld, CHUNK + carry.length);
      }
      if (!cut) return { ok: true, moved: 0 };
      const name = `seg-${String(m.segments.length + 1).padStart(6, '0')}.jsonl`;
      const segFile = path.join(this.archiveDir, name);
      const sha256 = copyRange(fd, 0, cut, segFile, this.stats);
      fsyncDir(this.archiveDir);
      this.crash('segment_written');
      if (sha256Range(segFile, 0, cut, this.stats) !== sha256) { fs.renameSync(segFile, `${segFile}.bad-${Date.now()}`); return { ok: false, moved: 0, code: 'segment_verify_failed' }; }
      m.segments.push({ name, bytes: cut, sha256, lines, firstSeq, lastSeq: maxSeq, cutoff: cutoffIso, at: new Date().toISOString(), anomalies: an });
      m.lastSeq = maxSeq;
      m.pending = { segment: name, bytes: cut, sha256 };
      this.saveManifest(m);
      this.crash('manifest_written');
    } finally { fs.closeSync(fd); }
    this.cutMain(cut);
    m.pending = null;
    this.saveManifest(m);
    return { ok: true, moved: lines, bytes: cut, anomalies: an };
  }
}

// Chống bấm trùng (DeskDive canonical mutation idempotency). Định dạng khoá: PROPOSED.
const IDEM_KEY = /^[A-Za-z0-9_-]{8,128}$/;
function idempotent(store, key, op) {
  if (key == null || key === '') return { kind: 'none' };
  if (!IDEM_KEY.test(String(key))) return { kind: 'invalid' };
  const hit = store[key];
  if (!hit) return { kind: 'new' };
  return hit.op === op ? { kind: 'replay', status: hit.status, body: hit.body } : { kind: 'conflict' };
}

// v5.1 (P0): kho idempotency cho MỌI lệnh ghi.
//  - Khoá được giữ chỗ đồng bộ (trước mọi await): yêu cầu thứ hai cùng khoá + cùng lệnh chờ và nhận đúng kết quả lần đầu;
//    cùng khoá + lệnh khác -> 409 idempotency_conflict, kể cả khi lần đầu đang chạy.
//  - Ghi đĩa (persist) ngay khi giữ chỗ và ngay khi có kết quả. Sau khởi động lại: khoá đã xong -> phát lại;
//    khoá đang chạy dở lúc server dừng -> 409 idempotency_unknown (không chạy lại, vì không biết lệnh đã làm tới đâu).
class IdemStore {
  constructor(records, persist) { this.records = records; this.persist = persist; this.inflight = new Map(); }

  // v5.2: bỏ bản ghi ĐÃ XONG cũ hơn mốc giữ lại (chủ hệ thống chọn). Bản ghi đang dở và đang chạy không bao giờ bị bỏ.
  // v5.3.1 (quyết định: tombstone giữ vô thời hạn, không xoá danh tính chống trùng khi compact): bản ghi đã xong cũ hơn mốc
  // KHÔNG bị xoá; chỉ bỏ phần thân kết quả, giữ khoá, lệnh, mã trạng thái, thời điểm (tombstone). Gửi lại khoá đó không bao giờ
  // chạy lại lệnh: trả 409 idempotency_compacted.
  prune(cutoffIso) {
    let n = 0;
    for (const [k, r] of Object.entries(this.records)) if (!r.pending && !r.tombstone && !this.inflight.has(k) && r.at < cutoffIso) { this.records[k] = { op: r.op, status: r.status, at: r.at, tombstone: true }; n++; }
    if (n) this.persist();
    return n;
  }

  run(key, op, fn) {
    const conflict = { status: 409, body: { error: 'Idempotency-Key đã dùng cho lệnh khác.', code: 'idempotency_conflict' } };
    if (!IDEM_KEY.test(String(key))) return Promise.resolve({ status: 400, body: { error: 'Idempotency-Key không hợp lệ.', code: 'idempotency_invalid' } });
    const live = this.inflight.get(key);
    if (live) return live.op === op ? live.promise.then((r) => ({ ...r, replay: true })) : Promise.resolve(conflict);
    const rec = this.records[key];
    if (rec) {
      if (rec.op !== op) return Promise.resolve(conflict);
      if (rec.tombstone) return Promise.resolve({ status: 409, body: { error: 'Khoá này đã dùng (kết quả cũ đã được thu gọn); lệnh không chạy lại. Kiểm tra trạng thái rồi gửi lệnh mới với khoá mới.', code: 'idempotency_compacted', originalStatus: rec.status } });
      if (rec.pending) return Promise.resolve({ status: 409, body: { error: 'Lệnh với khoá này đang chạy dở khi server dừng; kết quả không rõ. Kiểm tra trạng thái rồi gửi lệnh mới với khoá mới.', code: 'idempotency_unknown' } });
      return Promise.resolve({ status: rec.status, body: rec.body, replay: true });
    }
    this.records[key] = { op, pending: true, at: new Date().toISOString() };
    const promise = (async () => {
      this.persist();
      let r;
      try { r = await fn(); } catch (err) { r = err.status ? { status: err.status, body: { error: err.publicMessage || err.message, code: err.code } } : { status: 500, body: { error: 'Lỗi server nội bộ.' }, error: err }; }
      this.records[key] = { op, status: r.status, body: r.body, at: new Date().toISOString() };
      this.inflight.delete(key);
      this.persist();
      return r;
    })();
    this.inflight.set(key, { op, promise });
    // Không ghi được đĩa: bỏ giữ chỗ trong bộ nhớ để khoá không treo mãi; lỗi lan lên thành 500.
    promise.catch(() => { this.inflight.delete(key); if (this.records[key]?.pending) delete this.records[key]; });
    return promise;
  }
}

module.exports = { Journal, idempotent, IdemStore, IDEM_KEY };
