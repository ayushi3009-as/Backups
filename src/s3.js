import { S3Client } from '@aws-sdk/client-s3';

/**
 * Build an S3 client that works with Cloudflare R2 (and any other S3-compatible store).
 *
 * `WHEN_REQUIRED` checksums matter: newer AWS SDK versions add CRC32 checksums to every
 * request by default, which R2-compatible endpoints can reject.
 */
export function makeS3({ endpoint, region, accessKeyId, secretAccessKey, forcePathStyle }) {
  return new S3Client({
    endpoint: endpoint || undefined,
    region: region || 'auto',
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: !!forcePathStyle,
    maxAttempts: 5,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: 20_000, requestTimeout: 300_000 },
  });
}

export function makeDestClient(cfg) {
  const d = cfg.dest;
  return makeS3({
    endpoint: d.endpoint,
    region: d.region,
    accessKeyId: d.accessKeyId,
    secretAccessKey: d.secretAccessKey,
    forcePathStyle: d.forcePathStyle,
  });
}

export function makeSourceClient(client, crypto) {
  return makeS3({
    endpoint: client.src_endpoint,
    region: client.src_region,
    accessKeyId: client.src_access_key,
    secretAccessKey: crypto.decrypt(client.src_secret_enc),
    forcePathStyle: !!client.src_force_path_style,
  });
}

export const isNotFound = (e) =>
  e?.name === 'NoSuchKey' || e?.name === 'NotFound' || e?.$metadata?.httpStatusCode === 404;

export const isAbort = (e) => e?.name === 'AbortError' || e?.code === 'ABORT_ERR' || e?.message === 'Run cancelled';

/** Errors where retrying cannot help (bad credentials, missing bucket, ...). */
export const isPermanent = (e) => [400, 401, 403, 404].includes(e?.$metadata?.httpStatusCode);

export function friendlyS3Error(e) {
  const status = e?.$metadata?.httpStatusCode;
  if (e?.name === 'NoSuchBucket') return 'Bucket not found — check the bucket name (and the endpoint/jurisdiction).';
  if (status === 403 || e?.name === 'AccessDenied') return 'Access denied — the keys are wrong or lack permission for this bucket.';
  if (status === 401 || e?.name === 'InvalidAccessKeyId' || e?.name === 'SignatureDoesNotMatch')
    return 'The access key ID or secret is wrong.';
  if (e?.code === 'ENOTFOUND') return 'The endpoint address could not be found — check the endpoint URL.';
  if (e?.code === 'ECONNREFUSED' || e?.code === 'ETIMEDOUT') return 'Could not connect to the endpoint.';
  return `${e?.name || 'Error'}: ${e?.message || e}`.slice(0, 300);
}
