// Try the whole system WITHOUT real credentials: starts a local fake S3 server containing a pretend
// client bucket (with sample images) and an empty "backup" bucket.   Usage: npm run demo
// Not for production use.
import S3rver from 's3rver';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

const port = Number(process.env.EMULATOR_PORT || 4570);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-demo-'));
const server = new S3rver({
  port, address: '127.0.0.1', silent: true, directory: dir,
  configureBuckets: [{ name: 'demo-client-bucket' }, { name: 'my-backup-bucket' }],
  allowMismatchedSignatures: true,
});
await server.run();
const s3 = new S3Client({
  endpoint: `http://127.0.0.1:${port}`, region: 'auto', forcePathStyle: true,
  credentials: { accessKeyId: 'S3RVER', secretAccessKey: 'S3RVER' },
  requestChecksumCalculation: 'WHEN_REQUIRED',
});
const put = (Key, Body, ContentType) =>
  s3.send(new PutObjectCommand({ Bucket: 'demo-client-bucket', Key, Body, ContentType, ContentLength: Body.length }));
for (let i = 1; i <= 40; i++) await put(`products/photo-${i}.jpg`, crypto.randomBytes(30_000 + i * 997), 'image/jpeg');
await put('videos/intro.mp4', crypto.randomBytes(20 * 1024 * 1024), 'video/mp4');

console.log(`
Demo storage running at  http://127.0.0.1:${port}   (Ctrl+C to stop)

Use these in .env for the demo "backup bucket":
  R2_ENDPOINT=http://127.0.0.1:${port}
  R2_FORCE_PATH_STYLE=1
  R2_ACCOUNT_ID=demo
  R2_ACCESS_KEY_ID=S3RVER
  R2_SECRET_ACCESS_KEY=S3RVER
  R2_BUCKET=my-backup-bucket

When adding a demo client in the dashboard use:
  Endpoint: http://127.0.0.1:${port}   Bucket: demo-client-bucket
  Access key: S3RVER   Secret: S3RVER
`);
process.on('SIGINT', async () => { await server.close(); process.exit(0); });
