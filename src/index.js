import { loadConfig, destinationProblems } from './config.js';
import { openDb } from './db.js';
import { makeCrypto } from './crypto.js';
import { makeDestClient } from './s3.js';
import { makeAlerts } from './alerts.js';
import { Runner } from './runner.js';
import { Scheduler } from './scheduler.js';
import { createServer } from './server.js';

let cfg;
try {
  cfg = loadConfig();
} catch (e) {
  console.error('\n' + e.message + '\n\nCopy .env.example to .env (or run `npm run init`) and fill it in.\n');
  process.exit(1);
}

const db = openDb(cfg.dataDir);
const crypto = makeCrypto(cfg.secretKey);
const dest = makeDestClient(cfg);
const alerts = makeAlerts(cfg);
const runner = new Runner({ db, cfg, crypto, dest, alerts });
const scheduler = new Scheduler({ db, cfg, runner, alerts });
const app = createServer({ db, cfg, crypto, runner, scheduler, dest });

const missing = destinationProblems(cfg);
if (missing.length) console.warn(`[setup] Backup destination not configured yet (missing ${missing.join(', ')}). The dashboard will still open.`);

scheduler.start();
const server = app.listen(cfg.port, cfg.host, () => {
  console.log(`[server] Dashboard on http://${cfg.host === '0.0.0.0' ? 'localhost' : cfg.host}:${cfg.port}`);
});

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  console.log(`[server] ${sig} received — stopping running backups (they resume incrementally next time)…`);
  scheduler.stop();
  for (const clientId of [...runner.active.keys()]) runner.stop(clientId);
  server.close();
  // give in-flight runs a few seconds to record their "cancelled" state
  const deadline = Date.now() + 15_000;
  while (runner.active.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
