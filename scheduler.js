'use strict';

class BackgroundScheduler {
  constructor({ getRoutines, onTrigger }) {
    this.getRoutines = getRoutines;
    this.onTrigger = onTrigger;
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    // Check every 30 seconds for due routines
    this.timer = setInterval(() => this.tick(), 30000);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // Lịch hàng ngày (at = "HH:MM", giờ của máy chạy server) hoặc lặp theo phút.
  isDue(r, now) {
    if (r.at) {
      const [h, m] = r.at.split(':').map(Number);
      const target = new Date(now).setHours(h, m, 0, 0);
      return now >= target && Math.max(Date.parse(r.lastRunAt) || 0, Date.parse(r.createdAt) || 0) < target;
    }
    const intervalMs = Math.max(1, Number(r.intervalMinutes || 60)) * 60 * 1000;
    return now - (Date.parse(r.lastRunAt) || 0) >= intervalMs;
  }

  tick(now = Date.now()) {
    const list = this.getRoutines();
    for (const r of list) {
      if (r.enabled && this.isDue(r, now)) this.onTrigger(r);
    }
  }
}

module.exports = { BackgroundScheduler };
