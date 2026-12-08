// Incremental file sync: client bucket  ->  <your bucket>/<client-slug>/files/<bucket>/<key>
//
// How it stays cheap:
//   * The list of what is already backed up lives in local SQLite, so "is this file new?" costs
//     nothing (no HEAD request per file). Only the source listing is paid for: 1 Class-A request
//     per 1,000 objects.
//   * A file is copied only when it is new, or its size/ETag changed.
//   * Files are stored byte-for-byte (images/videos are already compressed; re-compressing would
//     waste CPU and hurt quality without saving space).
//   * Files that vanish from the source are KEPT in the backup for `keep_deleted_days`, so an
//     accidental (or malicious) deletion at the client can be recovered.
import crypto from 'node:crypto';
import { Transform, pipeline } from 'node:stream';
import {
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { Pool, retry, stripQuotes, errMsg } from './util.js';
import { isNotFound, isAbort, isPermanent } from './s3.js';
import { tx } from './db.js';

const MB = 1024 * 1024;
const MAX_LOGGED_FILE_ERRORS = 100;

export const destKeyFor = (slug, bucket, key) => `${slug}/files/${bucket}/${key}`;

function throwIfAborted(signal) {
  if (signal?.aborted) throw new Error('Run cancelled');
}

/**
 * @param ctx { db, client, bucket, src, dest, destBucket, cfg, stats, log, signal }
 * @returns { anomaly: boolean }
 */
export async function syncBucket(ctx) {
  const { db, client, bucket, src, dest, destBucket, cfg, stats, log, signal } = ctx;
  const destPrefix = `${client.slug}/files/${bucket}/`;
  const storageClass = cfg.dest.storageClass === 'STANDARD' ? undefined : cfg.dest.storageClass;

  const q = {
    count: db.prepare('SELECT COUNT(*) AS n FROM objects WHERE client_id = ? AND bucket = ?'),
    rangeTo: db.prepare(
      'SELECT key, size, etag, status FROM objects WHERE client_id = ? AND bucket = ? AND key > ? AND key <= ?',
    ),
    rangeFrom: db.prepare('SELECT key, size, etag, status FROM objects WHERE client_id = ? AND bucket = ? AND key > ?'),
    markGone: db.prepare(
      "UPDATE objects SET status = 'deleted', deleted_at = ? WHERE client_id = ? AND bucket = ? AND key = ?",
    ),
    restore: db.prepare(
      "UPDATE objects SET status = 'ok', deleted_at = NULL WHERE client_id = ? AND bucket = ? AND key = ?",
    ),
    upsert: db.prepare(`
      INSERT INTO objects (client_id, bucket, key, size, etag, status, backed_up_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, 'ok', ?, NULL)
      ON CONFLICT (client_id, bucket, key) DO UPDATE SET
        size = excluded.size, etag = excluded.etag, status = 'ok',
        backed_up_at = excluded.backed_up_at, deleted_at = NULL`),
    due: db.prepare(
      "SELECT key FROM objects WHERE client_id = ? AND bucket = ? AND status = 'deleted' AND deleted_at < ? LIMIT 1000",
    ),
    forget: db.prepare('DELETE FROM objects WHERE client_id = ? AND bucket = ? AND key = ?'),
  };

  const existing = q.count.get(client.id, bucket).n;

  // If our index is empty but the destination already holds files (e.g. the state database was
  // lost), "adopt" same-size files instead of downloading everything again.
  let adopt = false;
  if (existing === 0) {
    const probe = await dest.send(new ListObjectsV2Command({ Bucket: destBucket, Prefix: destPrefix, MaxKeys: 1 }), {
      abortSignal: signal,
    });
    stats.opsList++;
    if ((probe.KeyCount ?? probe.Contents?.length ?? 0) > 0) {
      adopt = true;
      log('info', `[${bucket}] Backup folder already has files but the local index is empty — reconciling by size instead of re-copying.`);
    }
  }

  const smallPool = new Pool(cfg.copyConcurrency);
  const largePool = new Pool(cfg.largeFileConcurrency);
  const largeBytes = cfg.largeFileMB * MB;
  const inflight = new Set();
  let loggedFileErrors = 0;
  let scannedHere = 0;

  async function copyJob(o, etag) {
    const destKey = destKeyFor(client.slug, bucket, o.Key);
    stats.active.add(o.Key);
    try {
      const res = await retry(
        () => copyObject({ src, dest, bucket, destBucket, destKey, key: o.Key, listedSize: o.Size, adopt, cfg, storageClass, stats, signal }),
        { tries: 3, baseMs: 2000, signal, shouldRetry: (e) => !isPermanent(e) && !isAbort(e) },
      );
      if (res === 'gone') {
        stats.skipped++; // deleted between listing and download; next run marks it gone
        return;
      }
      q.upsert.run(client.id, bucket, o.Key, res.size, res.etag || etag, new Date().toISOString());
      if (res.adopted) {
        stats.adopted++;
      } else {
        stats.copied++;
        stats.bytesCopied += res.size;
      }
    } catch (e) {
      if (signal?.aborted || isAbort(e)) return;
      stats.failed++;
      if (loggedFileErrors < MAX_LOGGED_FILE_ERRORS) {
        loggedFileErrors++;
        log('error', `[${bucket}] Failed to copy "${o.Key}": ${errMsg(e)}`);
        if (loggedFileErrors === MAX_LOGGED_FILE_ERRORS) log('warn', 'Further per-file errors will be counted but not logged.');
      }
    } finally {
      stats.active.delete(o.Key);
    }
  }

  let token;
  let lo = '';
  let page = 0;
  let anomaly = false;

  do {
    throwIfAborted(signal);
    const res = await retry(
      () =>
        src.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token, MaxKeys: 1000 }), { abortSignal: signal }),
      { tries: 3, baseMs: 2000, signal, shouldRetry: (e) => !isPermanent(e) && !isAbort(e) },
    );
    stats.opsList++;
    page++;
    const items = res.Contents ?? [];
    const truncated = !!res.IsTruncated;

    if (page === 1 && items.length === 0 && !truncated && existing > 0) {
      // Source suddenly looks empty although we have backups of it. Don't mark everything as deleted.
      anomaly = true;
      log('warn', `[${bucket}] The source bucket returned 0 objects but ${existing} files were backed up before. Skipping deletion tracking — check the bucket and keys.`);
      break;
    }

    const hi = items.length ? items[items.length - 1].Key : null;
    // This page is a complete view of the key range (lo, hi]; the last page covers (lo, infinity).
    const rows = truncated && hi !== null
      ? q.rangeTo.all(client.id, bucket, lo, hi)
      : q.rangeFrom.all(client.id, bucket, lo);
    const known = new Map(rows.map((r) => [r.key, r]));

    const toCopy = [];
    const toRestore = [];
    for (const o of items) {
      scannedHere++;
      stats.scanned++;
      const etag = stripQuotes(o.ETag);
      const st = known.get(o.Key);
      known.delete(o.Key);
      if (st && st.size === o.Size && st.etag === etag) {
        if (st.status === 'deleted') toRestore.push(o.Key);
        else stats.skipped++;
        continue;
      }
      toCopy.push([o, etag]);
    }

    // Whatever is left in `known` was in our index but no longer in the source listing.
    const gone = [...known.values()].filter((r) => r.status === 'ok');
    if (gone.length || toRestore.length) {
      const now = new Date().toISOString();
      tx(db, () => {
        for (const r of gone) q.markGone.run(now, client.id, bucket, r.key);
        for (const k of toRestore) q.restore.run(client.id, bucket, k);
      });
      stats.gone += gone.length;
    }

    for (const [o, etag] of toCopy) {
      throwIfAborted(signal);
      const pool = o.Size > largeBytes ? largePool : smallPool;
      await pool.acquire(); // back-pressure: listing pauses while all copy slots are busy
      const job = copyJob(o, etag).finally(() => {
        pool.release();
        inflight.delete(job);
      });
      inflight.add(job);
    }

    if (page % 20 === 0) {
      log('info', `[${bucket}] Scanned ${scannedHere.toLocaleString()} objects so far — ${stats.copied.toLocaleString()} copied, ${stats.skipped.toLocaleString()} unchanged.`);
    }

    lo = hi ?? lo;
    token = truncated ? res.NextContinuationToken : undefined;
  } while (token);

  await Promise.allSettled([...inflight]);
  throwIfAborted(signal);

  if (!anomaly) {
    await pruneDeleted({ q, db, client, bucket, dest, destBucket, destPrefix, stats, log, signal });
  }
  return { anomaly };
}

/** Remove backup copies of files that have been gone from the source for longer than keep_deleted_days. */
async function pruneDeleted({ q, db, client, bucket, dest, destBucket, destPrefix, stats, log, signal }) {
  const days = client.keep_deleted_days;
  if (!days || days <= 0) return; // 0 = keep forever
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  let total = 0;
  for (;;) {
    throwIfAborted(signal);
    const due = q.due.all(client.id, bucket, cutoff);
    if (!due.length) break;
    const res = await dest.send(
      new DeleteObjectsCommand({
        Bucket: destBucket,
        Delete: { Objects: due.map((r) => ({ Key: destPrefix + r.key })), Quiet: true },
      }),
      { abortSignal: signal },
    );
    const failed = new Set((res.Errors ?? []).map((e) => e.Key));
    const done = due.filter((r) => !failed.has(destPrefix + r.key));
    tx(db, () => done.forEach((r) => q.forget.run(client.id, bucket, r.key)));
    total += done.length;
    if (failed.size) {
      log('warn', `[${bucket}] ${failed.size} expired files could not be removed from the backup (will retry next run).`);
      break;
    }
  }
  if (total) {
    stats.pruned += total;
    log('info', `[${bucket}] Removed ${total.toLocaleString()} backup copies of files deleted at the source more than ${days} days ago.`);
  }
}
async function copyObject({ src, dest, bucket, destBucket, destKey, key, listedSize, adopt, cfg, storageClass, stats, signal }) {
  if (adopt) {
    try {
      const head = await dest.send(new HeadObjectCommand({ Bucket: destBucket, Key: destKey }), { abortSignal: signal });
      stats.opsGet++;
      if (head.ContentLength === listedSize) return { size: listedSize, etag: '', adopted: true };
    } catch (e) {
      if (!isNotFound(e)) throw e;
    }
  }

  let got;
  try {
    got = await src.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
  } catch (e) {
    if (isNotFound(e)) return 'gone';
    throw e;
  }
  stats.opsGet++;

  const size = got.ContentLength ?? listedSize;
  const etag = stripQuotes(got.ETag);
  const common = {
    Bucket: destBucket,
    Key: destKey,
    ContentType: got.ContentType,
    CacheControl: got.CacheControl,
    ContentDisposition: got.ContentDisposition,
    ContentEncoding: got.ContentEncoding,
    ContentLanguage: got.ContentLanguage,
    Metadata: got.Metadata,
    StorageClass: storageClass,
  };

  try {
    if (size <= cfg.largeFileMB * MB) {
      // Small file (nearly all images): hold in memory, verify checksum, single PUT.
      const buf = Buffer.from(await got.Body.transformToByteArray());
      if (buf.length !== size) throw new Error(`Short read: expected ${size} bytes, got ${buf.length}`);
      const kms = String(got.ServerSideEncryption || '').startsWith('aws:kms');
      if (etag && !etag.includes('-') && !kms) {
        const md5 = crypto.createHash('md5').update(buf).digest('hex');
        if (md5 !== etag.toLowerCase()) throw new Error(`Checksum mismatch while downloading (expected ${etag}, got ${md5})`);
      }
      await dest.send(new PutObjectCommand({ ...common, Body: buf, ContentLength: buf.length }), { abortSignal: signal });
      stats.opsPut++;
    } else {
      // Large file (videos): stream straight through in multipart chunks, never touching disk.
      let seen = 0;
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          seen += chunk.length;
          cb(null, chunk);
        },
      });
      const body = pipeline(got.Body, counter, () => {});
      const partSize = Math.max(32 * MB, Math.ceil(size / 9000));
      const upload = new Upload({
        client: dest,
        params: { ...common, Body: body },
        partSize,
        queueSize: 2,
        leavePartsOnError: false,
      });
      const onAbort = () => upload.abort().catch(() => {});
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        await upload.done();
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
      const parts = Math.ceil(size / partSize);
      stats.opsPut += parts <= 1 ? 1 : parts + 2;
      if (seen !== size) {
        await dest.send(new DeleteObjectCommand({ Bucket: destBucket, Key: destKey })).catch(() => {});
        throw new Error(`Incomplete transfer: expected ${size} bytes, copied ${seen}`);
      }
    }
  } catch (e) {
    got.Body?.destroy?.();
    throw e;
  }
  return { size, etag };
}
