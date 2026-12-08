// Client records: validation, create/update (secrets encrypted), and public (masked) views.
import cron from 'node-cron';
import { slugify } from './util.js';
import { checkUrl } from './dbdump.js';

const BUCKET_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,62}$/;

export class ValidationError extends Error {}

export function parseBuckets(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/);
  return [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];
}

export const getClient = (db, id) => db.prepare('SELECT * FROM clients WHERE id = ?').get(id);
export const listClientRows = (db) => db.prepare('SELECT * FROM clients ORDER BY name COLLATE NOCASE').all();

export function toPublic(row, crypto) {
  let dbHost = '';
  if (row.db_url_enc && crypto) {
    try {
      dbHost = new URL(crypto.decrypt(row.db_url_enc)).hostname;
    } catch {
      dbHost = '(unreadable)';
    }
  }
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    enabled: !!row.enabled,
    endpoint: row.src_endpoint || '',
    region: row.src_region,
    accessKey: row.src_access_key ? row.src_access_key.slice(0, 4) + '••••••••' : '',
    hasSecret: !!row.src_secret_enc,
    buckets: JSON.parse(row.src_buckets || '[]'),
    forcePathStyle: !!row.src_force_path_style,
    hasDb: !!row.db_url_enc,
    dbHost,
    schedule: row.schedule || '',
    keepDeletedDays: row.keep_deleted_days,
    notes: row.notes || '',
    createdAt: row.created_at,
  };
}

function clean(input, existing, crypto) {
  const out = {};
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name || name.length > 80) throw new ValidationError('Please give the client a name (up to 80 characters).');
  out.name = name;

  const buckets = parseBuckets(input.buckets ?? (existing ? JSON.parse(existing.src_buckets) : []));
  for (const b of buckets) if (!BUCKET_RE.test(b)) throw new ValidationError(`"${b}" is not a valid bucket name.`);
  out.src_buckets = JSON.stringify(buckets);

  out.src_endpoint = String(input.endpoint ?? existing?.src_endpoint ?? '').trim().replace(/\/+$/, '');
  if (out.src_endpoint && !/^https?:\/\/[^\s/]+/.test(out.src_endpoint))
    throw new ValidationError('The endpoint must be a URL like https://<account-id>.r2.cloudflarestorage.com');
  out.src_region = String(input.region ?? existing?.src_region ?? 'auto').trim() || 'auto';
  out.src_force_path_style = input.forcePathStyle !== undefined ? (input.forcePathStyle ? 1 : 0) : (existing?.src_force_path_style ?? 0);

  out.src_access_key = String(input.accessKeyId ?? '').trim() || existing?.src_access_key || '';
  const newSecret = String(input.secretAccessKey ?? '').trim();
  out.src_secret_enc = newSecret ? crypto.encrypt(newSecret) : existing?.src_secret_enc || null;

  if (buckets.length) {
    if (!out.src_endpoint) throw new ValidationError('Enter the S3 endpoint of the client\'s bucket (for R2: https://<account-id>.r2.cloudflarestorage.com).');
    if (!out.src_access_key || !out.src_secret_enc) throw new ValidationError('Enter the access key ID and secret for the client\'s bucket.');
  }

  const newDb = String(input.databaseUrl ?? '').trim();
  if (input.clearDatabase) out.db_url_enc = null;
  else if (newDb) {
    const problem = checkUrl(newDb);
    if (problem) throw new ValidationError(problem);
    out.db_url_enc = crypto.encrypt(newDb);
  } else out.db_url_enc = existing?.db_url_enc || null;

  if (!buckets.length && !out.db_url_enc) throw new ValidationError('Add at least one bucket or a database to back up.');

  const schedule = String(input.schedule ?? existing?.schedule ?? '').trim();
  if (schedule && !cron.validate(schedule))
    throw new ValidationError('That schedule is not a valid cron expression. Example: "0 0 * * *" = every day at 12:00 AM.');
  out.schedule = schedule || null;

  const keep = input.keepDeletedDays ?? existing?.keep_deleted_days ?? 30;
  const keepN = Number.parseInt(keep, 10);
  if (!Number.isInteger(keepN) || keepN < 0 || keepN > 3650) throw new ValidationError('"Keep deleted files" must be a number of days between 0 and 3650 (0 = forever).');
  out.keep_deleted_days = keepN;

  out.enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1);
  out.notes = String(input.notes ?? existing?.notes ?? '').slice(0, 1000);
  return out;
}

export function createClient(db, input, crypto) {
  const v = clean(input, null, crypto);
  let slug = slugify(v.name) || 'client';
  const taken = (s) => db.prepare('SELECT 1 FROM clients WHERE slug = ?').get(s);
  for (let i = 2; taken(slug); i++) slug = `${slugify(v.name) || 'client'}-${i}`;
  const now = new Date().toISOString();
  const r = db
    .prepare(
      `INSERT INTO clients (name, slug, enabled, src_endpoint, src_region, src_access_key, src_secret_enc, src_buckets,
         src_force_path_style, db_url_enc, schedule, keep_deleted_days, notes, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(v.name, slug, v.enabled, v.src_endpoint, v.src_region, v.src_access_key, v.src_secret_enc, v.src_buckets,
      v.src_force_path_style, v.db_url_enc, v.schedule, v.keep_deleted_days, v.notes, now, now);
  return getClient(db, Number(r.lastInsertRowid));
}

export function updateClient(db, id, input, crypto) {
  const existing = getClient(db, id);
  if (!existing) return null;
  const v = clean(input, existing, crypto);
  db.prepare(
    `UPDATE clients SET name=?, enabled=?, src_endpoint=?, src_region=?, src_access_key=?, src_secret_enc=?, src_buckets=?,
       src_force_path_style=?, db_url_enc=?, schedule=?, keep_deleted_days=?, notes=?, updated_at=? WHERE id=?`,
  ).run(v.name, v.enabled, v.src_endpoint, v.src_region, v.src_access_key, v.src_secret_enc, v.src_buckets,
    v.src_force_path_style, v.db_url_enc, v.schedule, v.keep_deleted_days, v.notes, new Date().toISOString(), id);
  return getClient(db, id);
}

/** Remove a client's configuration and history. Backed-up data in R2 is NOT touched. */
export function deleteClient(db, id) {
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM run_logs WHERE run_id IN (SELECT id FROM runs WHERE client_id = ?)').run(id);
    for (const t of ['runs', 'objects', 'db_backups']) db.prepare(`DELETE FROM ${t} WHERE client_id = ?`).run(id);
    db.prepare('DELETE FROM clients WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Storage totals are cached briefly: counting millions of rows on every dashboard refresh would be wasteful.
const usageCache = new Map();
export function usageFor(db, clientId, { fresh = false } = {}) {
  const hit = usageCache.get(clientId);
  if (!fresh && hit && Date.now() - hit.at < 60_000) return hit.value;
  const f = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes FROM objects WHERE client_id = ?').get(clientId);
  const d = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS bytes FROM db_backups WHERE client_id = ? AND deleted = 0').get(clientId);
  const value = { files: f.n, fileBytes: Number(f.bytes), dumps: d.n, dumpBytes: Number(d.bytes) };
  usageCache.set(clientId, { at: Date.now(), value });
  return value;
}
export const invalidateUsage = (clientId) => usageCache.delete(clientId);
