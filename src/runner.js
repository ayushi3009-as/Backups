// Runs backups: a small queue (a few clients at a time), live progress, logging, alerts.
import { getClient, invalidateUsage } from './clients.js';
import { makeSourceClient, friendlyS3Error, isAbort } from './s3.js';
import { syncBucket } from './sync.js';
import { backupDatabase, applyDumpRetention } from './dbdump.js';
import { formatBytes, errMsg, redact } from './util.js';

const MAX_LOG_ROWS = 1500;

export function newStats() {
  return {
    scanned: 0, copied: 0, bytesCopied: 0, skipped: 0, failed: 0, gone: 0, pruned: 0, adopted: 0,
    opsList: 0, opsGet: 0, opsPut: 0, dumpsPruned: 0,
    active: new Set(),
  };
}

export class Runner {
  constructor({ db, cfg, crypto, dest, alerts }) {
    this.db = db;
    this.cfg = cfg;
    this.crypto = crypto;
    this.dest = dest;
    this.alerts = alerts;
    this.queue = []; // [{ clientId, runId }]
    this.active = new Map(); // clientId -> { runId, ctrl, stats, phase }

    // A run that was in progress when the process died can never finish — close it out.
    db.prepare("UPDATE runs SET status = 'failed', finished_at = ?, error = 'Interrupted: the service was restarted while this backup was running.' WHERE status IN ('running','queued')")
      .run(new Date().toISOString());
  }

  isBusy(clientId) {
    return this.active.has(clientId) || this.queue.some((q) => q.clientId === clientId);
  }

  enqueue(clientId, trigger = 'manual') {
    if (!getClient(this.db, clientId)) return { ok: false, reason: 'Client not found.' };
    if (this.isBusy(clientId)) return { ok: false, reason: 'A backup for this client is already queued or running.' };
    const r = this.db
      .prepare("INSERT INTO runs (client_id, trigger, status, started_at) VALUES (?, ?, 'queued', ?)")
      .run(clientId, trigger, new Date().toISOString());
    const runId = Number(r.lastInsertRowid);
    this.queue.push({ clientId, runId });
    queueMicrotask(() => this.pump());
    return { ok: true, runId };
  }

  stop(clientId) {
    const act = this.active.get(clientId);
    if (act) {
      act.ctrl.abort();
      return true;
    }
    const idx = this.queue.findIndex((q) => q.clientId === clientId);
    if (idx >= 0) {
      const [q] = this.queue.splice(idx, 1);
      this.db.prepare("UPDATE runs SET status = 'cancelled', finished_at = ? WHERE id = ?").run(new Date().toISOString(), q.runId);
      return true;
    }
    return false;
  }

  /** Live numbers for the dashboard. */
  progress(clientId) {
    const act = this.active.get(clientId);
    if (act) {
      const s = act.stats;
      return {
        state: 'running',
        runId: act.runId,
        phase: act.phase,
        scanned: s.scanned, copied: s.copied, bytesCopied: s.bytesCopied, skipped: s.skipped, failed: s.failed,
        activeFiles: [...s.active].slice(0, 4),
        activeCount: s.active.size,
      };
    }
    const q = this.queue.find((x) => x.clientId === clientId);
    return q ? { state: 'queued', runId: q.runId } : null;
  }

  anyBusy() {
    return this.active.size > 0 || this.queue.length > 0;
  }

  pump() {
    while (this.active.size < this.cfg.maxParallelClients && this.queue.length) {
      const next = this.queue.shift();
      const ctrl = new AbortController();
      const entry = { runId: next.runId, ctrl, stats: newStats(), phase: 'starting' };
      this.active.set(next.clientId, entry);
      this.execute(next.clientId, entry)
        .catch((e) => console.error('[runner] unexpected error', e))
        .finally(() => {
          this.active.delete(next.clientId);
          invalidateUsage(next.clientId);
          this.pump();
        });
    }
  }

  async execute(clientId, entry) {
    const { db, cfg, crypto, dest } = this;
    const { runId, ctrl, stats } = entry;
    const signal = ctrl.signal;
    const client = getClient(db, clientId);
    const destBucket = cfg.dest.bucket;
    const insertLog = db.prepare('INSERT INTO run_logs (run_id, ts, level, msg) VALUES (?,?,?,?)');
    let logged = 0;
    const secrets = [];
    const log = (level, msg) => {
      if (logged >= MAX_LOG_ROWS && level === 'info') return;
      logged++;
      insertLog.run(runId, new Date().toISOString(), level, redact(msg, secrets));
    };

    db.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ?").run(new Date().toISOString(), runId);

    const save = (extra = {}) => {
      const set = {
        files_scanned: stats.scanned, files_copied: stats.copied, bytes_copied: stats.bytesCopied,
        files_skipped: stats.skipped, files_failed: stats.failed, files_gone: stats.gone, files_pruned: stats.pruned,
        ops_list: stats.opsList, ops_get: stats.opsGet, ops_put: stats.opsPut, ...extra,
      };
      const cols = Object.keys(set);
      db.prepare(`UPDATE runs SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => set[c]), runId);
    };
    const ticker = setInterval(() => {
      try { save(); } catch { /* db busy — next tick */ }
    }, 5000);

    let failures = 0;
    let successes = 0;
    let warned = false;
    let firstError = null;
    let dbStatus = 'none';
    let dbBytes = 0;
    const fail = (msg) => {
      failures++;
      firstError ??= msg;
    };

    try {
      log('info', `Backup started for "${client.name}".`);
      const buckets = JSON.parse(client.src_buckets || '[]');

      if (buckets.length) {
        let src;
        try {
          secrets.push(crypto.decrypt(client.src_secret_enc));
          src = makeSourceClient(client, crypto);
        } catch (e) {
          fail(errMsg(e));
          log('error', errMsg(e));
        }
        if (src) {
          entry.phase = 'files';
          for (const bucket of buckets) {
            if (signal.aborted) break;
            const before = { ...stats, active: undefined };
            try {
              log('info', `[${bucket}] Scanning for new and changed files…`);
              const r = await syncBucket({ db, client, bucket, src, dest, destBucket, cfg, stats, log, signal });
              if (r.anomaly) warned = true;
              successes++;
              log('info', `[${bucket}] Done: ${stats.copied - before.copied} copied (${formatBytes(stats.bytesCopied - before.bytesCopied)}), ${stats.skipped - before.skipped} unchanged, ${stats.gone - before.gone} newly missing at source, ${stats.failed - before.failed} failed.`);
            } catch (e) {
              if (signal.aborted || isAbort(e)) break;
              const msg = `[${bucket}] ${friendlyS3Error(e)}`;
              log('error', msg);
              fail(msg);
            }
          }
          src.destroy?.();
        }
      }

      if (client.db_url_enc && !signal.aborted) {
        entry.phase = 'database';
        let dbUrl = '';
        try {
          dbUrl = crypto.decrypt(client.db_url_enc);
          secrets.push(dbUrl);
          try { secrets.push(new URL(dbUrl).password); } catch { /* ignore */ }
          const r = await backupDatabase({ client, dbUrl, dest, destBucket, cfg, stats, log, signal });
          db.prepare('INSERT INTO db_backups (client_id, run_id, dest_key, size, created_at) VALUES (?,?,?,?,?)')
            .run(client.id, runId, r.key, r.size, new Date().toISOString());
          dbStatus = 'ok';
          dbBytes = r.size;
          successes++;
          log('info', `Database backup saved (${formatBytes(r.size)}).`);
          await applyDumpRetention({ db, client, dest, destBucket, cfg, stats, log });
        } catch (e) {
          if (signal.aborted) {
            dbStatus = 'failed';
          } else {
            dbStatus = 'failed';
            const msg = `Database backup failed: ${errMsg(e)}`;
            log('error', msg);
            fail(msg);
          }
        }
      }

      let status;
      if (signal.aborted) {
        status = 'cancelled';
        log('warn', 'Backup was stopped manually. Already-copied files are safe; the next run continues where this one left off.');
      } else if (failures === 0 && stats.failed === 0 && !warned) status = 'success';
      else if (successes > 0) status = 'partial';
      else status = 'failed';
      if (!firstError && stats.failed > 0) firstError = `${stats.failed} file(s) could not be copied.`;
      if (!firstError && warned) firstError = 'Source bucket looked empty — see log.';

      clearInterval(ticker);
      save({ status, finished_at: new Date().toISOString(), db_status: dbStatus, db_bytes: dbBytes, error: firstError });
      log(status === 'success' ? 'info' : 'warn', `Backup finished: ${status}. API operations used — list ${stats.opsList}, read ${stats.opsGet}, write ${stats.opsPut}.`);

      if (status === 'partial' || status === 'failed') {
        await this.alerts.send(`⚠️ Backup ${status.toUpperCase()}: ${client.name}`, firstError || 'See the dashboard for details.');
      }
    } catch (e) {
      clearInterval(ticker);
      const cancelled = signal.aborted;
      log(cancelled ? 'warn' : 'error', cancelled ? 'Backup stopped.' : `Backup crashed: ${errMsg(e)}`);
      save({ status: cancelled ? 'cancelled' : 'failed', finished_at: new Date().toISOString(), db_status: dbStatus, db_bytes: dbBytes, error: cancelled ? null : errMsg(e) });
      if (!cancelled) await this.alerts.send(`❌ Backup FAILED: ${client.name}`, errMsg(e));
    } finally {
      clearInterval(ticker);
    }
  }

  /** Delete old run history so the local database stays small. */
  purgeHistory() {
    const cutoff = new Date(Date.now() - this.cfg.runHistoryDays * 86_400_000).toISOString();
    this.db.prepare('DELETE FROM run_logs WHERE run_id IN (SELECT id FROM runs WHERE started_at < ?)').run(cutoff);
    this.db.prepare("DELETE FROM runs WHERE started_at < ? AND status NOT IN ('running','queued')").run(cutoff);
  }

  /** Clients that are enabled but haven't had a successful backup recently. */
  overdueClients() {
    const cutoff = new Date(Date.now() - this.cfg.overdueHours * 3_600_000).toISOString();
    const rows = this.db
      .prepare(`SELECT c.id, c.name, c.created_at,
                  (SELECT MAX(finished_at) FROM runs r WHERE r.client_id = c.id AND r.status IN ('success','partial')) AS last_ok
                FROM clients c WHERE c.enabled = 1`)
      .all();
    return rows.filter((r) => (r.last_ok ? r.last_ok < cutoff : r.created_at < cutoff));
  }
}
