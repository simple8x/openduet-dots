'use strict';

// Chạy một lô việc độc lập: kết quả giữ đúng thứ tự đầu vào, việc lỗi không kéo việc khác,
// giới hạn số việc chạy cùng lúc (limit), và dừng nhận việc mới khi signal bị huỷ.
// Trả về [{ ok: true, value } | { ok: false, error }] theo thứ tự của items.
async function runBatch(items, worker, { limit = Infinity, signal } = {}) {
  const list = Array.from(items || []);
  const results = new Array(list.length);
  const max = Math.max(1, Math.trunc(Number(limit)) || Infinity);
  let next = 0;
  const lane = async () => {
    while (next < list.length) {
      const i = next++;
      if (signal?.aborted) { results[i] = { ok: false, error: signal.reason || new Error('Đã huỷ') }; continue; }
      try {
        results[i] = { ok: true, value: await worker(list[i], i) };
      } catch (error) {
        results[i] = { ok: false, error };
      }
    }
  };
  const lanes = Math.min(list.length, max === Infinity ? list.length : max);
  await Promise.all(Array.from({ length: lanes }, lane));
  return results;
}

module.exports = { runBatch };
