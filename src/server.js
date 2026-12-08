// Web dashboard + JSON API (single admin login).
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ListObjectsV2Command, PutObjectCommand, DeleteObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  ValidationError, createClient, updateClient, deleteClient, getClient, listClientRows,
  toPublic, usageFor, parseBuckets,
} from './clients.js';
import { makeS3, friendlyS3Error } from './s3.js';
import { inspectDatabase, pgDumpVersion, checkUrl } from './dbdump.js';
import { destinationProblems } from './config.js';
import { errMsg, redact } from './util.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const COOKIE = 'bk_session';
const SESSION_MS = 7 * 24 * 3600 * 1000;

export function createServer({ db, cfg, crypto, runner, scheduler, dest }) {
  const app = express();
  app.disable('x-powered-by');
  if (cfg.trustProxy) app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
    next();
  });

  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.use(express.json({ limit: '100kb' }));

  // ---------- auth ----------
  const fails = new Map(); // ip -> { n, until }
  const cookieOpts = (req) => ({ httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/', maxAge: SESSION_MS });

  const parseCookies = (req) =>
    Object.fromEntries(
      (req.headers.cookie || '')
        .split(';')
        .map((c) => c.trim().split('='))
        .filter((p) => p.length >= 2)
        .map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]),
    );

  const authed = (req) => crypto.verifySession(parseCookies(req)[COOKIE]);

  app.post('/api/login', (req, res) => {
    const ip = req.ip;
    const f = fails.get(ip);
    if (f && f.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    const ok = typeof req.body?.password === 'string' && crypto.checkPassword(req.body.password, cfg.adminPassword);
    if (!ok) {
      const n = (f?.n ?? 0) + 1;
      fails.set(ip, { n, until: n >= 5 ? Date.now() + 15 * 60_000 : 0 });
      return res.status(401).json({ error: 'Wrong password.' });
    }
    fails.delete(ip);
    res.cookie(COOKIE, crypto.makeSession(SESSION_MS), cookieOpts(req));
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    res.clearCookie(COOKIE, { path: '/' });
    res.json({ ok: true });
  });

  app.get('/api/me', (req, res) => res.json({ authenticated: authed(req) }));

  // Everything below needs a valid session. Mutations also need the custom header (CSRF defence in depth).
  app.use('/api', (req, res, next) => {
    if (!authed(req)) return res.status(401).json({ error: 'Please sign in.' });
    if (req.method !== 'GET' && req.get('x-requested-with') !== 'backup-dashboard') return res.status(403).json({ error: 'Bad request.' });
    next();
  });

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const id = (req) => Number.parseInt(req.params.id, 10);

  // ---------- overview / settings ----------
  const lastRunStmt = db.prepare('SELECT * FROM runs WHERE client_id = ? ORDER BY id DESC LIMIT 1');
  const lastOkStmt = db.prepare("SELECT finished_at FROM runs WHERE client_id = ? AND status IN ('success','partial') ORDER BY id DESC LIMIT 1");

  function runView(r) {
    if (!r) return null;
    return {
      id: r.id, trigger: r.trigger, status: r.status, startedAt: r.started_at, finishedAt: r.finished_at,
      scanned: r.files_scanned, copied: r.files_copied, bytesCopied: r.bytes_copied, skipped: r.files_skipped,
      failed: r.files_failed, gone: r.files_gone, pruned: r.files_pruned,
      opsList: r.ops_list, opsGet: r.ops_get, opsPut: r.ops_put,
      dbStatus: r.db_status, dbBytes: r.db_bytes, error: r.error,
    };
  }

  function clientView(row, overdueIds = new Set(runner.overdueClients().map((o) => o.id))) {
    const last = lastRunStmt.get(row.id);
    const lastOk = lastOkStmt.get(row.id);
    const next = row.enabled ? scheduler.nextRun(row.id) : null;
    return {
      ...toPublic(row, crypto),
      lastRun: runView(last),
      lastSuccessAt: lastOk?.finished_at ?? null,
      overdue: overdueIds.has(row.id),
      progress: runner.progress(row.id),
      nextRun: next ? next.toISOString() : null,
      usage: usageFor(db, row.id),
    };
  }

  app.get('/api/overview', wrap(async (_req, res) => {
    const rows = listClientRows(db);
    const overdue = new Set(runner.overdueClients().map((o) => o.id));
    const clients = rows.map((r) => clientView(r, overdue));
    res.json({
      clients,
      busy: runner.anyBusy(),
      destinationReady: destinationProblems(cfg).length === 0,
      settings: {
        timezone: cfg.timezone, defaultCron: cfg.defaultCron, bucket: cfg.dest.bucket, storageClass: cfg.dest.storageClass,
        copyConcurrency: cfg.copyConcurrency, maxParallelClients: cfg.maxParallelClients,
        dbKeep: { daily: cfg.dbKeepDaily, weekly: cfg.dbKeepWeekly, monthly: cfg.dbKeepMonthly },
        alertsConfigured: !!cfg.alertWebhookUrl, heartbeatConfigured: !!cfg.heartbeatUrl, overdueHours: cfg.overdueHours,
      },
    });
  }));

  app.get('/api/destination/test', wrap(async (_req, res) => {
    const missing = destinationProblems(cfg);
    const out = { configured: missing.length === 0, missing, checks: [] };
    const add = (name, ok, detail) => out.checks.push({ name, ok, detail });
    if (missing.length) {
      add('Destination settings', false, `Missing in .env: ${missing.join(', ')}`);
      return res.json(out);
    }
    const key = `_meta/connection-test-${Date.now()}.txt`;
    try {
      await dest.send(new ListObjectsV2Command({ Bucket: cfg.dest.bucket, MaxKeys: 1 }));
      add('Can reach your backup bucket', true, cfg.dest.bucket);
      await dest.send(new PutObjectCommand({ Bucket: cfg.dest.bucket, Key: key, Body: Buffer.from('ok'), ContentLength: 2 }));
      await dest.send(new DeleteObjectCommand({ Bucket: cfg.dest.bucket, Key: key }));
      add('Can write and delete files', true, 'Write test passed');
    } catch (e) {
      add('Backup bucket access', false, friendlyS3Error(e));
    }
    const v = await pgDumpVersion(cfg.pgDump);
    add('pg_dump (database backups)', !!v, v ? v.text : 'Not installed. The Docker image includes it; on your own machine install PostgreSQL client tools.');
    res.json(out);
  }));

  // ---------- clients ----------
  const handleValidation = (fn) => wrap(async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e instanceof ValidationError) return res.status(400).json({ error: e.message });
      if (String(e?.message).includes('UNIQUE')) return res.status(400).json({ error: 'A client with that name already exists.' });
      throw e;
    }
  });

  app.post('/api/clients', handleValidation((req, res) => {
    const row = createClient(db, req.body || {}, crypto);
    scheduler.reload();
    res.status(201).json(clientView(row));
  }));

  app.get('/api/clients/:id', wrap((req, res) => {
    const row = getClient(db, id(req));
    if (!row) return res.status(404).json({ error: 'Client not found.' });
    res.json(clientView(row));
  }));

  app.put('/api/clients/:id', handleValidation((req, res) => {
    const row = updateClient(db, id(req), req.body || {}, crypto);
    if (!row) return res.status(404).json({ error: 'Client not found.' });
    scheduler.reload();
    res.json(clientView(row));
  }));

  app.delete('/api/clients/:id', wrap((req, res) => {
    const cid = id(req);
    if (!getClient(db, cid)) return res.status(404).json({ error: 'Client not found.' });
    runner.stop(cid);
    deleteClient(db, cid);
    scheduler.reload();
    res.json({ ok: true });
  }));

  app.post('/api/clients/:id/run', wrap((req, res) => {
    if (destinationProblems(cfg).length) return res.status(400).json({ error: 'Your backup bucket is not configured yet — fill in the R2_* settings in .env.' });
    const r = runner.enqueue(id(req), 'manual');
    res.status(r.ok ? 202 : 409).json(r.ok ? r : { error: r.reason });
  }));

  app.post('/api/clients/:id/stop', wrap((req, res) => res.json({ ok: runner.stop(id(req)) })));

  app.post('/api/run-all', wrap((req, res) => {
    if (destinationProblems(cfg).length) return res.status(400).json({ error: 'Your backup bucket is not configured yet.' });
    let started = 0;
    for (const c of listClientRows(db)) if (c.enabled && runner.enqueue(c.id, 'manual').ok) started++;
    res.json({ started });
  }));

  // Test a client's connections. Accepts unsaved form values (blank secrets fall back to the saved ones).
  app.post('/api/clients/test', wrap(async (req, res) => testClient(req, res, null)));
  app.post('/api/clients/:id/test', wrap(async (req, res) => testClient(req, res, getClient(db, id(req)))));

  async function testClient(req, res, existing) {
    const b = req.body || {};
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok, detail });

    const buckets = parseBuckets(b.buckets ?? (existing ? JSON.parse(existing.src_buckets) : []));
    if (buckets.length) {
      const endpoint = String(b.endpoint ?? existing?.src_endpoint ?? '').trim();
      const accessKeyId = String(b.accessKeyId || existing?.src_access_key || '').trim();
      let secret = String(b.secretAccessKey || '').trim();
      if (!secret && existing?.src_secret_enc) secret = crypto.decrypt(existing.src_secret_enc);
      if (!endpoint || !accessKeyId || !secret) {
        add('Bucket credentials', false, 'Endpoint, access key ID and secret are all required.');
      } else {
        const s3 = makeS3({ endpoint, region: b.region || existing?.src_region || 'auto', accessKeyId, secretAccessKey: secret, forcePathStyle: b.forcePathStyle ?? existing?.src_force_path_style });
        for (const bucket of buckets) {
          try {
            const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1000 }));
            const n = r.KeyCount ?? r.Contents?.length ?? 0;
            add(`Bucket "${bucket}"`, true, n === 0 ? 'Connected (bucket is empty).' : `Connected — read access works (${r.IsTruncated ? '1,000+' : n} files found).`);
          } catch (e) {
            add(`Bucket "${bucket}"`, false, friendlyS3Error(e));
          }
        }
        s3.destroy();
      }
    }

    let dbUrl = String(b.databaseUrl || '').trim();
    if (!dbUrl && existing?.db_url_enc && !b.clearDatabase) dbUrl = crypto.decrypt(existing.db_url_enc);
    if (dbUrl) {
      const problem = checkUrl(dbUrl);
      if (problem) add('Database', false, problem);
      else {
        try {
          const info = await inspectDatabase(dbUrl);
          const v = await pgDumpVersion(cfg.pgDump);
          const sizeMB = (info.bytes / 1048576).toFixed(1);
          if (!v) add('Database', false, `Connected to "${info.name}" (PostgreSQL ${info.major}), but pg_dump is not installed on this server.`);
          else if (v.major < info.major) add('Database', false, `Database is PostgreSQL ${info.major} but this server's pg_dump is version ${v.major}. Install a newer postgresql-client.`);
          else add('Database', true, `Connected to "${info.name}" (PostgreSQL ${info.major}, ${sizeMB} MB). pg_dump ${v.major} is compatible.`);
        } catch (e) {
          add('Database', false, redact(errMsg(e), [dbUrl]));
        }
      }
    }
    if (!checks.length) add('Nothing to test', false, 'Add a bucket or a database first.');
    res.json({ ok: checks.every((c) => c.ok), checks });
  }

  // ---------- history ----------
  app.get('/api/clients/:id/runs', wrap((req, res) => {
    const limit = Math.min(100, Number.parseInt(req.query.limit, 10) || 30);
    res.json(db.prepare('SELECT * FROM runs WHERE client_id = ? ORDER BY id DESC LIMIT ?').all(id(req), limit).map(runView));
  }));

  app.get('/api/runs/:id', wrap((req, res) => {
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(id(req));
    if (!run) return res.status(404).json({ error: 'Run not found.' });
    const logs = db.prepare('SELECT ts, level, msg FROM run_logs WHERE run_id = ? ORDER BY id').all(run.id);
    res.json({ ...runView(run), logs });
  }));

  // ---------- database dumps ----------
  app.get('/api/clients/:id/db-backups', wrap((req, res) => {
    const rows = db
      .prepare('SELECT id, dest_key, size, created_at FROM db_backups WHERE client_id = ? AND deleted = 0 ORDER BY created_at DESC LIMIT 100')
      .all(id(req));
    res.json(rows.map((r) => ({ id: r.id, key: r.dest_key, size: r.size, createdAt: r.created_at })));
  }));

  // Returns a short-lived download link (the browser then downloads straight from R2).
  app.get('/api/db-backups/:id/link', wrap(async (req, res) => {
    const row = db.prepare('SELECT dest_key FROM db_backups WHERE id = ? AND deleted = 0').get(id(req));
    if (!row) return res.status(404).json({ error: 'Not found.' });
    const url = await getSignedUrl(dest, new GetObjectCommand({ Bucket: cfg.dest.bucket, Key: row.dest_key }), { expiresIn: 900 });
    res.json({ url });
  }));

  // ---------- static dashboard ----------
  app.use(express.static(PUBLIC_DIR, { extensions: ['html'], maxAge: 0 }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    console.error('[api]', err);
    res.status(500).json({ error: 'Something went wrong on the server.' });
  });

  return app;
}
