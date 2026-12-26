'use strict';
// Proactive (Dots proactive research read-only; Duet check-ins, morning brief).
// - Check-in: theo giờ bạn đặt, chỉ đọc qua connector, mỗi tín hiệu thành một gợi ý (task "proposed"). Gợi ý không tự chạy.
// - Brief: theo giờ bạn đặt, tính cục bộ.
// - Lịch việc: việc bạn đặt chạy định kỳ; chạy khi bạn vắng nên Gate chỉ cho làm việc đảo ngược được.
// Không đặt giờ = không chạy. Không có giờ mặc định.
// v5.1 (P0): Dừng tất cả là ranh giới cứng. Mỗi hành động (gợi ý, brief, chạy lịch) kiểm lại "đang dừng" và "thế hệ dừng"
// (epoch) ngay trước khi làm, kể cả sau mỗi await. Một check-in đã bắt đầu trước khi Dừng không thể tạo gì sau đó.
// v5.1 (P1): mỗi repo x connector chạy độc lập; một connector treo không chặn connector khác; mốc check-in kế tiếp huỷ lần cũ.

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function validTimes(list) {
  if (!Array.isArray(list)) throw Object.assign(new Error('Danh sách giờ phải là mảng "HH:MM".'), { status: 400 });
  const out = [...new Set(list.map((s) => String(s).trim()))];
  for (const t of out) if (!HHMM.test(t)) throw Object.assign(new Error(`Giờ không hợp lệ: ${t}`), { status: 400 });
  return out.sort();
}
const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const dayKey = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
function dueSlot(times, lastRun, now) {
  const cur = hhmm(now);
  const passed = (times || []).filter((t) => t <= cur);
  if (!passed.length) return null;
  const slot = `${dayKey(now)}|${passed[passed.length - 1]}`;
  return slot === lastRun ? null : slot;
}

class Proactive {
  // trustOk(repo): false khi repo không tin cậy mà sandbox không chạy -> không chạy lệnh nào trong repo đó.
  constructor({ connectors, getRepos, getSettings, saveSettings, propose, postBrief, startScheduled, isPaused, epoch, journal, timeoutMs = null, trustOk = () => true }) {
    Object.assign(this, { connectors, getRepos, getSettings, saveSettings, propose, postBrief, startScheduled, isPaused, epoch, journal, timeoutMs, trustOk });
    this.checking = null; // { ctrl, promise } của lần check-in đang chạy
  }

  live(gen) { return !this.isPaused() && this.epoch() === gen; }

  checkIn(origin = 'schedule') {
    if (this.checking) return this.checking.promise.then(() => ({ skipped: 'running' }));
    const ctrl = new AbortController();
    const gen = this.epoch();
    const promise = (async () => {
      let count = 0;
      const jobs = [];
      for (const repo of this.getRepos()) {
        if (!this.trustOk(repo)) { this.journal.append({ type: 'connector', repoId: repo.id, code: 'sandbox_required' }); continue; }
        for (const id of repo.connectors || ['git']) {
          const c = this.connectors[id];
          if (!c) continue;
          jobs.push((async () => {
            let res;
            try { res = await c.signals(repo, { signal: ctrl.signal, timeoutMs: this.timeoutMs }); } catch { res = { error: 'connector_failed', signals: [] }; }
            if (res.error) this.journal.append({ type: 'connector', repoId: repo.id, action: id, code: res.error });
            for (const s of res.signals) {
              if (ctrl.signal.aborted || !this.live(gen)) return; // ranh giới Dừng tất cả
              if (this.propose(repo, s, gen)) count++;
            }
          })());
        }
      }
      await Promise.all(jobs);
      const aborted = ctrl.signal.aborted || !this.live(gen);
      this.journal.append({ type: 'checkin', origin, count, code: aborted ? 'aborted' : null });
      return aborted ? { aborted: true, proposed: count } : { proposed: count };
    })().finally(() => { if (this.checking?.ctrl === ctrl) this.checking = null; });
    this.checking = { ctrl, promise };
    return promise;
  }

  // Trả promise của lần check-in bị huỷ (xong khi mọi tiến trình connector đã đóng), để Dừng tất cả chờ được.
  abort(reason = 'stop') {
    if (!this.checking) return null;
    const { ctrl, promise } = this.checking;
    this.journal.append({ type: 'checkin', code: reason === 'superseded' ? 'superseded' : 'aborted' });
    ctrl.abort();
    this.checking = null;
    return promise;
  }

  // Gọi định kỳ bởi server. Không chờ check-in xong: connector treo không làm chậm brief hay lịch.
  async tick(now = new Date()) {
    const gen = this.epoch();
    if (!this.live(gen)) return;
    const s = this.getSettings();
    const ci = dueSlot(s.checkins, s.lastCheckin, now);
    if (ci) {
      if (this.checking) this.abort('superseded'); // chặn trên khi không đặt timeout: mốc kế tiếp huỷ lần cũ
      this.saveSettings({ lastCheckin: ci });
      this.checkIn('schedule').catch(() => {});
    }
    const br = dueSlot(s.briefAt ? [s.briefAt] : [], s.lastBrief, now);
    if (br && this.live(gen)) { this.saveSettings({ lastBrief: br }); this.postBrief(gen); }
    for (const job of s.schedules || []) {
      const slot = dueSlot([job.at], job.lastRun, now);
      if (!slot || job.enabled === false) continue;
      if (!this.live(gen)) return;
      job.lastRun = slot;
      this.saveSettings({ schedules: s.schedules });
      this.startScheduled(job, gen);
    }
  }
}

module.exports = { Proactive, validTimes, dueSlot, HHMM };
