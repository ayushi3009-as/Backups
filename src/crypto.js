// Encryption of stored credentials (AES-256-GCM) + signed session tokens (HMAC-SHA256).
import crypto from 'node:crypto';

export function makeCrypto(secretKey) {
  const derive = (info) =>
    Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secretKey), Buffer.from('client-backup-service'), info, 32));
  const encKey = derive('enc-v1');
  const sessKey = derive('session-v1');

  function encrypt(plain) {
    if (plain === null || plain === undefined || plain === '') return null;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
    const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
    return 'v1:' + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
  }

  function decrypt(blob) {
    if (!blob) return '';
    if (!blob.startsWith('v1:')) throw new Error('Unknown secret format');
    const buf = Buffer.from(blob.slice(3), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    try {
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('Could not decrypt stored credentials — was SECRET_KEY changed?');
    }
  }

  const b64u = (b) => Buffer.from(b).toString('base64url');
  const sign = (data) => crypto.createHmac('sha256', sessKey).update(data).digest('base64url');

  function makeSession(ttlMs) {
    const payload = b64u(JSON.stringify({ exp: Date.now() + ttlMs, n: crypto.randomBytes(8).toString('hex') }));
    return `${payload}.${sign(payload)}`;
  }

  function verifySession(token) {
    if (!token || typeof token !== 'string') return false;
    const [payload, sig] = token.split('.');
    if (!payload || !sig) return false;
    const expected = sign(payload);
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now();
    } catch {
      return false;
    }
  }

  /** Constant-time password comparison (hashes first so lengths never leak). */
  function checkPassword(given, actual) {
    const h = (s) => crypto.createHash('sha256').update(String(s)).digest();
    return crypto.timingSafeEqual(h(given), h(actual));
  }

  return { encrypt, decrypt, makeSession, verifySession, checkPassword };
}
