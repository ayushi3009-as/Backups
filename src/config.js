// Central configuration. Everything comes from environment variables (see .env.example).
import path from 'node:path';

try {
  // Node >= 20.12 — loads ./.env if present (Docker passes real env vars instead).
  process.loadEnvFile?.('.env');
} catch {
  /* no .env file — fine */
}

const env = process.env;
const int = (name, def, { min = -Infinity, max = Infinity } = {}) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number (got "${raw}")`);
  return Math.min(max, Math.max(min, n));
};

export function loadConfig({ requireSecrets = true } = {}) {
  const cfg = {
    port: int('PORT', 3000),
    host: env.HOST || '0.0.0.0',
    trustProxy: env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true',
    dataDir: path.resolve(env.DATA_DIR || './data'),

    secretKey: env.SECRET_KEY || '',
    adminPassword: env.ADMIN_PASSWORD || '',

    timezone: env.TIMEZONE || env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    defaultCron: env.DEFAULT_CRON || '0 0 * * *', // 12:00 AM every night

    dest: {
      accountId: env.R2_ACCOUNT_ID || '',
      endpoint: env.R2_ENDPOINT || (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : ''),
      accessKeyId: env.R2_ACCESS_KEY_ID || '',
      secretAccessKey: env.R2_SECRET_ACCESS_KEY || '',
      bucket: env.R2_BUCKET || '',
      region: 'auto',
      forcePathStyle: env.R2_FORCE_PATH_STYLE === '1', // only for local emulators
      // STANDARD or STANDARD_IA (R2 "Infrequent Access": cheaper storage, pricier operations)
      storageClass: (env.STORAGE_CLASS || 'STANDARD').toUpperCase(),
    },

    // How the file copier behaves
    copyConcurrency: int('COPY_CONCURRENCY', 8, { min: 1, max: 64 }),
    largeFileConcurrency: int('LARGE_FILE_CONCURRENCY', 2, { min: 1, max: 8 }),
    largeFileMB: int('LARGE_FILE_MB', 16, { min: 1, max: 512 }), // above this -> streamed multipart
    maxParallelClients: int('MAX_PARALLEL_CLIENTS', 2, { min: 1, max: 10 }),

    // Database dump retention (grandfather-father-son style)
    dbKeepDaily: int('DB_KEEP_DAILY', 14, { min: 1 }),
    dbKeepWeekly: int('DB_KEEP_WEEKLY', 8, { min: 0 }),
    dbKeepMonthly: int('DB_KEEP_MONTHLY', 6, { min: 0 }),

    pgDump: { cmd: env.PG_DUMP_PATH || 'pg_dump', prefixArgs: [] },

    alertWebhookUrl: env.ALERT_WEBHOOK_URL || '',
    heartbeatUrl: env.HEARTBEAT_URL || '',
    overdueHours: int('OVERDUE_HOURS', 36, { min: 1 }),
    runHistoryDays: int('RUN_HISTORY_DAYS', 120, { min: 7 }),
  };

  const problems = [];
  if (requireSecrets) {
    if (cfg.secretKey.length < 32) problems.push('SECRET_KEY must be at least 32 characters (run `npm run init` to generate one).');
    if (cfg.adminPassword.length < 10) problems.push('ADMIN_PASSWORD must be at least 10 characters.');
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: cfg.timezone });
  } catch {
    problems.push(`TIMEZONE "${cfg.timezone}" is not a valid time zone name (examples: Asia/Kolkata, America/New_York, Europe/London, UTC).`);
  }
  if (!['STANDARD', 'STANDARD_IA'].includes(cfg.dest.storageClass)) {
    problems.push('STORAGE_CLASS must be STANDARD or STANDARD_IA.');
  }
  if (problems.length) {
    const err = new Error('Configuration problems:\n - ' + problems.join('\n - '));
    err.configProblems = problems;
    throw err;
  }
  return cfg;
}

/** Returns a list of missing destination settings (empty = ready). */
export function destinationProblems(cfg) {
  const d = cfg.dest;
  const missing = [];
  if (!d.endpoint) missing.push('R2_ACCOUNT_ID');
  if (!d.accessKeyId) missing.push('R2_ACCESS_KEY_ID');
  if (!d.secretAccessKey) missing.push('R2_SECRET_ACCESS_KEY');
  if (!d.bucket) missing.push('R2_BUCKET');
  return missing;
}
