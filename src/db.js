// Local state: client configs (secrets encrypted), the "what is already backed up" index,
// run history and logs. Uses Node's built-in SQLite — no native modules to compile.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS = [
  `
  CREATE TABLE clients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    enabled INTEGER NOT NULL DEFAULT 1,
    src_endpoint TEXT,
    src_region TEXT NOT NULL DEFAULT 'auto',
    src_access_key TEXT,
    src_secret_enc TEXT,
    src_buckets TEXT NOT NULL DEFAULT '[]',
    src_force_path_style INTEGER NOT NULL DEFAULT 0,
    db_url_enc TEXT,
    schedule TEXT,
    keep_deleted_days INTEGER NOT NULL DEFAULT 30,
    notes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- Index of everything already copied. A file is re-copied only if its size or ETag changes.
  CREATE TABLE objects (
    client_id INTEGER NOT NULL,
    bucket TEXT NOT NULL,
    key TEXT NOT NULL,
    size INTEGER NOT NULL,
    etag TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ok',      -- ok | deleted (gone from source, kept in backup)
    backed_up_at TEXT NOT NULL,
    deleted_at TEXT,
    PRIMARY KEY (client_id, bucket, key)
  ) WITHOUT ROWID;
  CREATE INDEX idx_objects_deleted ON objects (client_id, status, deleted_at);

  CREATE TABLE runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL,
    trigger TEXT NOT NULL,                  -- schedule | manual
    status TEXT NOT NULL,                   -- queued | running | success | partial | failed | cancelled
    started_at TEXT NOT NULL,
    finished_at TEXT,
    files_scanned INTEGER NOT NULL DEFAULT 0,
    files_copied INTEGER NOT NULL DEFAULT 0,
    bytes_copied INTEGER NOT NULL DEFAULT 0,
    files_skipped INTEGER NOT NULL DEFAULT 0,
    files_failed INTEGER NOT NULL DEFAULT 0,
    files_gone INTEGER NOT NULL DEFAULT 0,
    files_pruned INTEGER NOT NULL DEFAULT 0,
    ops_list INTEGER NOT NULL DEFAULT 0,
    ops_get INTEGER NOT NULL DEFAULT 0,
    ops_put INTEGER NOT NULL DEFAULT 0,
    db_status TEXT NOT NULL DEFAULT 'none', -- none | ok | failed
    db_bytes INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );
  CREATE INDEX idx_runs_client ON runs (client_id, id DESC);

  CREATE TABLE run_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL,
    ts TEXT NOT NULL,
    level TEXT NOT NULL,
    msg TEXT NOT NULL
  );
  CREATE INDEX idx_run_logs_run ON run_logs (run_id, id);

  CREATE TABLE db_backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id INTEGER NOT NULL,
    run_id INTEGER,
    dest_key TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_db_backups_client ON db_backups (client_id, created_at DESC);
  `,
];

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'backup-state.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');

  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return db;
}

/** Run fn inside a transaction. */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
