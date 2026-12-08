export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

export function slugify(s) {
  return String(s)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

/** Counting semaphore. acquire() resolves when a slot is free (gives natural back-pressure). */
export class Pool {
  constructor(size) {
    this.size = size;
    this.active = 0;
    this.waiters = [];
  }
  acquire() {
    if (this.active < this.size) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  release() {
    const next = this.waiters.shift();
    if (next) next(); // hand the slot straight to the next waiter
    else this.active--;
  }
}

/** Retry an async fn with exponential backoff. */
export async function retry(fn, { tries = 3, baseMs = 1500, shouldRetry = () => true, signal } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (signal?.aborted || attempt === tries || !shouldRetry(err)) break;
      await sleep(baseMs * 2 ** (attempt - 1));
    }
  }
  throw lastErr;
}

export const stripQuotes = (s) => (s ? String(s).replace(/^"+|"+$/g, '') : '');

export function errMsg(err) {
  if (!err) return 'Unknown error';
  const code = err.name && err.name !== 'Error' ? `${err.name}: ` : '';
  return `${code}${err.message || String(err)}`.slice(0, 500);
}

/** Hide credentials inside connection strings / messages before they reach logs. */
export function redact(text, secrets = []) {
  let out = String(text);
  for (const s of secrets) if (s && s.length > 3) out = out.split(s).join('***');
  return out.replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/gi, '$1***@');
}
