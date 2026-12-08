// Neon / PostgreSQL backup: pg_dump (compressed custom format) streamed straight into R2.
// No temp files on disk, so even a large database needs very little memory or disk space.
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import { DeleteObjectCommand } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import pg from 'pg';
import { redact, errMsg } from './util.js';

const MB = 1024 * 1024;

const pad = (n) => String(n).padStart(2, '0');
export function stamp(d = new Date()) {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

/** Spawn `pg_dump --version` -> major version number (or null if not installed). */
export async function pgDumpVersion(pgDump) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(pgDump.cmd, [...pgDump.prefixArgs, '--version']);
    } catch {
      return resolve(null);
    }
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolve(null));
    child.on('close', () => {
      const m = out.match(/(\d+)(?:\.(\d+))?/);
      resolve(m ? { text: out.trim(), major: Number(m[1]) } : null);
    });
  });
}

/** Connect and read basic facts about the database (used by "Test connection"). */
export async function inspectDatabase(connectionString) {
  const c = new pg.Client({ connectionString, connectionTimeoutMillis: 20_000, statement_timeout: 20_000 });
  await c.connect();
  try {
    const r = await c.query(
      "select current_database() as name, current_setting('server_version_num')::int / 10000 as major, pg_database_size(current_database()) as bytes",
    );
    return { name: r.rows[0].name, major: r.rows[0].major, bytes: Number(r.rows[0].bytes) };
  } finally {
    await c.end().catch(() => {});
  }
}

export function checkUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'This does not look like a valid connection string.';
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return 'The connection string must start with postgresql://';
  if (u.hostname.includes('-pooler')) {
    return 'This is a Neon *pooled* connection (host contains "-pooler"). Use the direct connection string instead — pooled connections do not work reliably with pg_dump.';
  }
  return null;
}

/**
 * Dump the database into the destination bucket.
 * @returns {{ key: string, size: number }}
 */
export async function backupDatabase({ client, dbUrl, dest, destBucket, cfg, stats, log, signal }) {
  const key = `${client.slug}/db/${new Date().getUTCFullYear()}/${client.slug}-${stamp()}.dump`;
  const args = [
    ...cfg.pgDump.prefixArgs,
    '--dbname', dbUrl,
    '--format=custom',
    '--compress=6',
    '--no-owner',
    '--no-acl',
    '--no-password',
  ];

  log('info', 'Starting database dump (pg_dump → R2, streamed).');
  const child = spawn(cfg.pgDump.cmd, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PGCONNECT_TIMEOUT: '30', PGAPPNAME: 'client-backup-service' },
  });

  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-4000);
  });

  let size = 0;
  let header = Buffer.alloc(0);
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      if (header.length < 5) header = Buffer.concat([header, chunk.subarray(0, 5 - header.length)]);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  child.stdout.pipe(counter);

  const exited = new Promise((resolve, reject) => {
    child.on('error', (e) => reject(new Error(e.code === 'ENOENT' ? `pg_dump was not found (looked for "${cfg.pgDump.cmd}"). Install PostgreSQL client tools or use the Docker image.` : e.message)));
    child.on('close', (code, sig) => resolve({ code, sig }));
  });
  exited.catch(() => {});

  const partSize = 16 * MB;
  const upload = new Upload({
    client: dest,
    params: {
      Bucket: destBucket,
      Key: key,
      Body: counter,
      ContentType: 'application/octet-stream',
      StorageClass: cfg.dest.storageClass === 'STANDARD' ? undefined : cfg.dest.storageClass,
    },
    partSize,
    queueSize: 2,
    leavePartsOnError: false,
  });
  const uploaded = upload.done();
  uploaded.catch(() => {});

  const onAbort = () => {
    child.kill('SIGTERM');
    upload.abort().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const cleanup = () => dest.send(new DeleteObjectCommand({ Bucket: destBucket, Key: key })).catch(() => {});

  try {
    const { code, sig } = await exited;
    if (signal?.aborted) throw new Error('Run cancelled');
    if (code !== 0) {
      child.stdout.destroy();
      await upload.abort().catch(() => {});
      throw new Error(`pg_dump failed (${sig || 'exit ' + code}): ${redact(stderr, [dbUrl]).trim().split('\n').slice(-4).join(' | ')}`);
    }
    await uploaded;
    if (size === 0 || header.toString() !== 'PGDMP') {
      await cleanup();
      throw new Error('pg_dump produced no valid output.');
    }
  } catch (e) {
    await upload.abort().catch(() => {});
    await cleanup();
    throw new Error(redact(errMsg(e), [dbUrl]));
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }

  const parts = Math.ceil(size / partSize);
  stats.opsPut += parts <= 1 ? 1 : parts + 2;
  return { key, size };
}

/**
 * Grandfather-father-son retention. Keeps the newest dump of each of the last N distinct
 * days / ISO weeks / months. Pure function: returns the ids to delete.
 * @param rows [{ id, created_at }]  (ISO timestamps)
 */
export function pickDumpsToDelete(rows, { daily, weekly, monthly }) {
  const sorted = [...rows].sort((a, b) => (a.created_at < b.created_at ? 1 : -1)); // newest first
  const keep = new Set();
  const take = (keyFn, limit) => {
    const seen = new Set();
    for (const r of sorted) {
      if (seen.size >= limit) break;
      const k = keyFn(new Date(r.created_at));
      if (!seen.has(k)) {
        seen.add(k);
        keep.add(r.id);
      }
    }
  };
  const dayKey = (d) => d.toISOString().slice(0, 10);
  const weekKey = (d) => {
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const dayNum = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return `${t.getUTCFullYear()}-W${Math.ceil(((t - yearStart) / 86_400_000 + 1) / 7)}`;
  };
  const monthKey = (d) => d.toISOString().slice(0, 7);
  take(dayKey, daily);
  if (weekly > 0) take(weekKey, weekly);
  if (monthly > 0) take(monthKey, monthly);
  return sorted.filter((r) => !keep.has(r.id)).map((r) => r.id);
}

export async function applyDumpRetention({ db, client, dest, destBucket, cfg, stats, log }) {
  const rows = db.prepare('SELECT id, dest_key, created_at FROM db_backups WHERE client_id = ? AND deleted = 0').all(client.id);
  const doomed = new Set(pickDumpsToDelete(rows, { daily: cfg.dbKeepDaily, weekly: cfg.dbKeepWeekly, monthly: cfg.dbKeepMonthly }));
  let removed = 0;
  for (const r of rows) {
    if (!doomed.has(r.id)) continue;
    try {
      await dest.send(new DeleteObjectCommand({ Bucket: destBucket, Key: r.dest_key }));
      db.prepare('UPDATE db_backups SET deleted = 1 WHERE id = ?').run(r.id);
      removed++;
    } catch (e) {
      log('warn', `Could not remove old database dump ${r.dest_key}: ${errMsg(e)}`);
    }
  }
  if (removed) log('info', `Removed ${removed} old database dump(s) beyond the retention policy.`);
  stats.dumpsPruned = (stats.dumpsPruned || 0) + removed;
}
