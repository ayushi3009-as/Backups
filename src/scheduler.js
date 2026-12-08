// Nightly scheduling (per-client cron, default 12:00 AM) + hourly housekeeping.
import cron from 'node-cron';
import { listClientRows } from './clients.js';

export class Scheduler {
  constructor({ db, cfg, runner, alerts }) {
    this.db = db;
    this.cfg = cfg;
    this.runner = runner;
    this.alerts = alerts;
    this.tasks = new Map(); // clientId -> ScheduledTask
    this.overdueNotified = new Map(); // clientId -> ms timestamp of last overdue alert
    this.timer = null;
  }

  start() {
    this.reload();
    this.timer = setInterval(() => this.housekeeping().catch((e) => console.error('[housekeeping]', e)), 60 * 60 * 1000);
    this.timer.unref?.();
    setTimeout(() => this.housekeeping().catch(() => {}), 30_000).unref?.();
  }

  stop() {
    clearInterval(this.timer);
    for (const t of this.tasks.values()) t.destroy();
    this.tasks.clear();
  }

  /** (Re)create one cron job per enabled client. Call after any client change. */
  reload() {
    for (const t of this.tasks.values()) t.destroy();
    this.tasks.clear();
    for (const c of listClientRows(this.db)) {
      if (!c.enabled) continue;
      const expr = c.schedule || this.cfg.defaultCron;
      if (!cron.validate(expr)) {
        console.warn(`[scheduler] "${c.name}" has an invalid schedule "${expr}" — skipped.`);
        continue;
      }
      const task = cron.schedule(
        expr,
        () => {
          const r = this.runner.enqueue(c.id, 'schedule');
          if (!r.ok) console.warn(`[scheduler] ${c.name}: ${r.reason}`);
        },
        { timezone: this.cfg.timezone, name: `client-${c.id}` },
      );
      this.tasks.set(c.id, task);
    }
    console.log(`[scheduler] ${this.tasks.size} client(s) scheduled (default "${this.cfg.defaultCron}", timezone ${this.cfg.timezone}).`);
  }

  nextRun(clientId) {
    return this.tasks.get(clientId)?.getNextRun?.() ?? null;
  }

  async housekeeping() {
    this.runner.purgeHistory();
    const overdue = this.runner.overdueClients();
    const now = Date.now();
    for (const c of overdue) {
      const last = this.overdueNotified.get(c.id) ?? 0;
      if (now - last > 24 * 3_600_000 && !this.runner.isBusy(c.id)) {
        this.overdueNotified.set(c.id, now);
        await this.alerts.send(`⏰ Backup overdue: ${c.name}`, `No successful backup in the last ${this.cfg.overdueHours} hours.`);
      }
    }
    // Only ping the dead-man's-switch when everything looks healthy.
    if (overdue.length === 0) await this.alerts.heartbeat();
  }
}
