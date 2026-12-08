// Integration tests: the real sync/dump code against a local S3 emulator (s3rver).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import S3rver from 's3rver';
import crypto from 'node:crypto';
import { ListObjectsV2Command, PutObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { openDb } from '../src/db.js';
import { makeS3 } from '../src/s3.js';
import { syncBucket } from '../src/sync.js';
import { newStats } from '../src/runner.js';
import { backupDatabase, pickDumpsToDelete, applyDumpRetention } from '../src/dbdump.js';
import { makeCrypto } from '../src/crypto.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = 4569;
let server, tmp, src, dest;
const cfg = {
  copyConcurrency: 4, largeFileConcurrency: 1, largeFileMB: 1,
  dest: { storageClass: 'STANDARD' },
  dbKeepDaily: 2, dbKeepWeekly: 0, dbKeepMonthly: 0,
  pgDump: { cmd: process.execPath, prefixArgs: [path.join(here, 'fake-pg-dump.mjs')] },
};
const client = { id: 1, slug: 'acme', keep_deleted_days: 30 };
// s3rver (the emulator) returns HTTP 500 for any *truncated* listing; real R2/S3 does not.
// The engine's "anything already here?" probe uses MaxKeys=1, so answer it with a full page.
const shim = (c) =>
  Object.create(c, {
    send: {
      value: (cmd, o) =>
        cmd instanceof ListObjectsV2Command && cmd.input.MaxKeys === 1
          ? c.send(new ListObjectsV2Command({ ...cmd.input, MaxKeys: 1000 }), o)
          : c.send(cmd, o),
    },
  });
const mk = () => makeS3({ endpoint: `http://127.0.0.1:${PORT}`, accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER', forcePathStyle: true });

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-test-'));
  server = new S3rver({
    port: PORT, address: '127.0.0.1', silent: true, directory: path.join(tmp, 's3'),
    configureBuckets: [{ name: 'client-bucket' }, { name: 'backup-bucket' }],
    allowMismatchedSignatures: true,
  });
  await server.run();
  src = mk();
  dest = mk();
});
after(async () => {
  src.destroy();
  dest.destroy();
  await server.close();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows keeps emulator files locked briefly */ }
});

const put = (key, body, type = 'image/jpeg') =>
  src.send(new PutObjectCommand({ Bucket: 'client-bucket', Key: key, Body: body, ContentType: type, ContentLength: Buffer.byteLength(body) }));

async function listAll(bucket, prefix) {
  const out = [];
  let token;
  do {
    const r = await dest.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    out.push(...(r.Contents ?? []));
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return out;
}

async function run(db) {
  const stats = newStats();
  const logs = [];
  const r = await syncBucket({
    db, client, bucket: 'client-bucket', src, dest: shim(dest), destBucket: 'backup-bucket', cfg, stats,
    log: (l, m) => logs.push(`${l}: ${m}`), signal: new AbortController().signal,
  });
  return { stats, logs, ...r };
}

test('incremental file sync', async (t) => {
  const db = openDb(path.join(tmp, 'state1'));

  // 25 small images, one nested key with odd characters, one 70 MB "video" (multipart path)
  for (let i = 0; i < 25; i++) await put(`products/img-${String(i).padStart(3, '0')}.jpg`, `image-bytes-${i}`);
  await put('weird/ünï cödé + spaces.png', 'png!', 'image/png');
  const video = crypto.randomBytes(70 * 1024 * 1024);
  await src.send(new PutObjectCommand({ Bucket: 'client-bucket', Key: 'videos/promo.mp4', Body: video, ContentType: 'video/mp4', ContentLength: video.length }));

  await t.test('first run copies everything', async () => {
    const { stats, logs } = await run(db);
    assert.deepEqual(logs.filter((l) => l.startsWith('error')), []);
    assert.equal(stats.scanned, 27);
    assert.equal(stats.copied, 27);
    assert.equal(stats.failed, 0);
    assert.equal(stats.bytesCopied, video.length + 25 * 12 + 10 + 30 + 4);
    const objs = await listAll('backup-bucket', 'acme/files/client-bucket/');
    assert.equal(objs.length, 27);
    const head = await dest.send(new HeadObjectCommand({ Bucket: 'backup-bucket', Key: 'acme/files/client-bucket/videos/promo.mp4' }));
    assert.equal(head.ContentLength, video.length);
    assert.equal(head.ContentType, 'video/mp4');
    const img = await dest.send(new GetObjectCommand({ Bucket: 'backup-bucket', Key: 'acme/files/client-bucket/weird/ünï cödé + spaces.png' }));
    assert.equal(await img.Body.transformToString(), 'png!');
    assert.ok(stats.opsPut >= 27 + 3, 'multipart parts counted');
  });

  await t.test('second run copies nothing and does no downloads', async () => {
    const { stats } = await run(db);
    assert.equal(stats.copied, 0);
    assert.equal(stats.skipped, 27);
    assert.equal(stats.opsGet, 0);
    assert.equal(stats.opsPut, 0);
  });

  await t.test('only new / changed files are copied; deletions are kept', async () => {
    await put('products/img-new.jpg', 'brand new');
    await put('products/img-003.jpg', 'CHANGED CONTENT');
    await src.send(new DeleteObjectCommand({ Bucket: 'client-bucket', Key: 'products/img-004.jpg' }));
    const { stats } = await run(db);
    assert.equal(stats.copied, 2);
    assert.equal(stats.gone, 1);
    assert.equal(stats.failed, 0);
    // changed content arrived
    const g = await dest.send(new GetObjectCommand({ Bucket: 'backup-bucket', Key: 'acme/files/client-bucket/products/img-003.jpg' }));
    assert.equal(await g.Body.transformToString(), 'CHANGED CONTENT');
    // deleted file is still in the backup
    const objs = await listAll('backup-bucket', 'acme/files/client-bucket/');
    assert.ok(objs.some((o) => o.Key.endsWith('img-004.jpg')));
    assert.equal(objs.length, 28);
    const row = db.prepare("SELECT status FROM objects WHERE key = 'products/img-004.jpg'").get();
    assert.equal(row.status, 'deleted');
  });

  await t.test('a file that comes back is restored without re-copying', async () => {
    await put('products/img-004.jpg', 'image-bytes-4');
    const { stats } = await run(db);
    assert.equal(stats.copied, 0);
    assert.equal(db.prepare("SELECT status FROM objects WHERE key = 'products/img-004.jpg'").get().status, 'ok');
  });

  await t.test('expired deletions are pruned from the backup after the retention period', async () => {
    await src.send(new DeleteObjectCommand({ Bucket: 'client-bucket', Key: 'products/img-005.jpg' }));
    await run(db); // marks gone
    let objs = await listAll('backup-bucket', 'acme/files/client-bucket/');
    assert.ok(objs.some((o) => o.Key.endsWith('img-005.jpg')), 'still kept right after deletion');
    db.prepare("UPDATE objects SET deleted_at = '2000-01-01T00:00:00.000Z' WHERE key = 'products/img-005.jpg'").run();
    const { stats } = await run(db);
    assert.equal(stats.pruned, 1);
    objs = await listAll('backup-bucket', 'acme/files/client-bucket/');
    assert.ok(!objs.some((o) => o.Key.endsWith('img-005.jpg')));
    assert.equal(db.prepare("SELECT COUNT(*) n FROM objects WHERE key = 'products/img-005.jpg'").get().n, 0);
  });

  await t.test('lost state database: existing backup files are adopted, not re-downloaded', async () => {
    const fresh = openDb(path.join(tmp, 'state-fresh'));
    const { stats } = await run(fresh);
    assert.equal(stats.copied, 0, 'nothing re-copied');
    assert.ok(stats.adopted >= 26, `adopted ${stats.adopted}`);
    // the changed file (different size than the original upload doesn't matter here: it was re-copied earlier)
    const again = await run(fresh);
    assert.equal(again.stats.skipped, again.stats.scanned);
  });

  await t.test('empty-looking source does not wipe deletion tracking', async () => {
    const emptyDb = openDb(path.join(tmp, 'state2'));
    await run(emptyDb);
    // point at an emptied copy of the bucket by listing a different, empty bucket name
    const stats = newStats();
    const logs = [];
    const r = await syncBucket({
      db: emptyDb, client, bucket: 'client-bucket', src: {
        send: async (cmd, opts) => (cmd.constructor.name === 'ListObjectsV2Command' ? { Contents: [], IsTruncated: false } : src.send(cmd, opts)),
      },
      dest: shim(dest), destBucket: 'backup-bucket', cfg, stats, log: (l, m) => logs.push(m), signal: new AbortController().signal,
    });
    assert.equal(r.anomaly, true);
    assert.equal(emptyDb.prepare("SELECT COUNT(*) n FROM objects WHERE status = 'deleted'").get().n, 0);
  });

  await t.test('pagination: >1000 objects tracked correctly across pages', async () => {
    const db2 = openDb(path.join(tmp, 'state3'));
    const c2 = { id: 2, slug: 'bulk', keep_deleted_days: 30 };
    const keys = new Set();
    for (let i = 0; i < 2105; i++) keys.add(`bulk/${String(i).padStart(5, '0')}`);
    const etag = '"' + crypto.createHash('md5').update('x').digest('hex') + '"';
    const calls = { list: 0, get: 0 };
    const memSrc = {
      send: async (cmd) => {
        if (cmd instanceof ListObjectsV2Command) {
          calls.list++;
          const all = [...keys].sort();
          const from = cmd.input.ContinuationToken ? Number(cmd.input.ContinuationToken) : 0;
          const page = all.slice(from, from + 1000);
          const more = from + 1000 < all.length;
          return { Contents: page.map((Key) => ({ Key, Size: 1, ETag: etag })), IsTruncated: more, NextContinuationToken: more ? String(from + 1000) : undefined };
        }
        if (cmd instanceof GetObjectCommand) {
          calls.get++;
          return { ContentLength: 1, ETag: etag, ContentType: 'text/plain', Body: { transformToByteArray: async () => new Uint8Array([120]) } };
        }
        throw new Error('unexpected ' + cmd.constructor.name);
      },
    };
    const go = async () => {
      const stats = newStats();
      await syncBucket({ db: db2, client: c2, bucket: 'client-bucket', src: memSrc, dest: shim(dest), destBucket: 'backup-bucket', cfg, stats, log() {}, signal: new AbortController().signal });
      return stats;
    };
    const s1 = await go();
    assert.equal(s1.copied, 2105);
    assert.equal(s1.opsList, 3 + 1, '3 source pages + 1 destination probe');
    assert.equal(db2.prepare('SELECT COUNT(*) n FROM objects').get().n, 2105);
    // delete one key on each of the three pages
    for (const k of ['bulk/00010', 'bulk/01500', 'bulk/02100']) keys.delete(k);
    const s2 = await go();
    assert.equal(s2.gone, 3);
    assert.equal(s2.copied, 0);
    assert.equal(s2.skipped, 2102);
    assert.equal(db2.prepare("SELECT COUNT(*) n FROM objects WHERE status = 'deleted'").get().n, 3);
    // a key inserted exactly at a page boundary is picked up, nothing else is re-copied
    keys.add('bulk/00999a');
    const s3 = await go();
    assert.equal(s3.copied, 1);
    assert.equal(s3.gone, 0);
  });
});

test('database dump streams to storage and passes validity checks', async () => {
  const db = openDb(path.join(tmp, 'state-db'));
  const stats = newStats();
  const logs = [];
  const r = await backupDatabase({
    client, dbUrl: 'postgresql://u:p@localhost/db', dest, destBucket: 'backup-bucket', cfg, stats,
    log: (l, m) => logs.push(m), signal: new AbortController().signal,
  });
  assert.match(r.key, /^acme\/db\/\d{4}\/acme-\d{8}-\d{6}\.dump$/);
  assert.equal(r.size, 3 * 1024 * 1024 + 5);
  const head = await dest.send(new HeadObjectCommand({ Bucket: 'backup-bucket', Key: r.key }));
  assert.equal(head.ContentLength, r.size);
});

test('a failing pg_dump leaves no partial file behind and hides the password', async () => {
  await new Promise((r) => setTimeout(r, 1100)); // dump file names are per-second
  const stats = newStats();
  const before = (await listAll('backup-bucket', 'acme/db/')).length;
  process.env.FAKE_PGDUMP_FAIL = '1';
  try {
    await assert.rejects(
      backupDatabase({
        client, dbUrl: 'postgresql://user:supersecret@localhost/db', dest, destBucket: 'backup-bucket', cfg, stats,
        log() {}, signal: new AbortController().signal,
      }),
      (e) => /password authentication failed/.test(e.message) && !e.message.includes('supersecret'),
    );
  } finally {
    delete process.env.FAKE_PGDUMP_FAIL;
  }
  assert.equal((await listAll('backup-bucket', 'acme/db/')).length, before);
});

test('dump retention keeps newest per day/week/month', () => {
  const rows = [];
  for (let d = 0; d < 40; d++) rows.push({ id: d, created_at: new Date(Date.UTC(2026, 10, 30) - d * 86_400_000).toISOString() });
  rows.push({ id: 100, created_at: new Date(Date.UTC(2026, 10, 30, 5)).toISOString() }); // 2nd dump same day
  const doomed = new Set(pickDumpsToDelete(rows, { daily: 14, weekly: 0, monthly: 0 }));
  const kept = rows.filter((r) => !doomed.has(r.id));
  assert.equal(kept.length, 14);
  assert.ok(kept.some((r) => r.id === 100), 'newest of the day wins');
  assert.ok(!kept.some((r) => r.id === 0), 'older duplicate of that day is dropped');
  const gfs = pickDumpsToDelete(rows, { daily: 7, weekly: 4, monthly: 2 });
  assert.ok(rows.length - gfs.length > 7, 'weekly/monthly keepers add to the dailies');
});

test('dump retention deletes old dumps from storage', async () => {
  const db = openDb(path.join(tmp, 'state-ret'));
  for (let d = 0; d < 4; d++) {
    const key = `acme/db/2026/old-${d}.dump`;
    await dest.send(new PutObjectCommand({ Bucket: 'backup-bucket', Key: key, Body: Buffer.from('PGDMPx'), ContentLength: 6 }));
    db.prepare('INSERT INTO db_backups (client_id, dest_key, size, created_at) VALUES (1, ?, 6, ?)').run(key, new Date(Date.UTC(2026, 0, 10 - d)).toISOString());
  }
  await applyDumpRetention({ db, client, dest, destBucket: 'backup-bucket', cfg, stats: newStats(), log() {} });
  const left = (await listAll('backup-bucket', 'acme/db/2026/old-')).map((o) => o.Key).sort();
  assert.deepEqual(left, ['acme/db/2026/old-0.dump', 'acme/db/2026/old-1.dump']);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM db_backups WHERE deleted = 0').get().n, 2);
});

test('credential encryption and session tokens', () => {
  const c = makeCrypto('x'.repeat(40));
  const enc = c.encrypt('super-secret-key');
  assert.notEqual(enc, 'super-secret-key');
  assert.equal(c.decrypt(enc), 'super-secret-key');
  assert.throws(() => makeCrypto('y'.repeat(40)).decrypt(enc), /SECRET_KEY/);
  const tok = c.makeSession(10_000);
  assert.ok(c.verifySession(tok));
  assert.ok(!c.verifySession(tok + 'x'));
  assert.ok(!c.verifySession(c.makeSession(-1)));
  assert.ok(c.checkPassword('abc', 'abc'));
  assert.ok(!c.checkPassword('abc', 'abd'));
});
