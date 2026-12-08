# Client Backup Service

Automatic **daily backups** of your clients' Cloudflare R2 buckets (images, videos, any files) and their
**Neon Postgres databases** into **your own R2 bucket** — with a web dashboard to see that everything worked.

- **Incremental.** The first run copies everything. Every later run copies only new or changed files.
- **Cheap.** Unchanged files cost nothing. Files are stored as-is (no re-compression, no duplicates).
- **Safe.** Client buckets are only ever *read*. Files deleted at the client stay in your backup for 30 days (configurable).
- **Visible.** Dashboard shows last backup time, files and GB stored, failures, and logs. Optional Slack/Discord alerts.

---

## How it works

```
 Client A bucket ─┐                         ┌─ <your bucket>/client-a/files/<bucket>/...   (mirror of their files)
 Client B bucket ─┼─►  this service  ─────► ├─ <your bucket>/client-a/db/2026/...dump       (daily database dumps)
 Client C Neon DB ┘   (runs at 12 AM)       └─ <your bucket>/client-b/...
```

**Files.** Every night the service lists each client bucket (1 request per 1,000 files), compares it with a local index
of what is already backed up, and downloads + uploads **only what is new or changed**. Videos are streamed in chunks, so
memory stays small and nothing touches the disk. Each file is verified (checksum / size) after the transfer.

**Databases.** `pg_dump` (compressed) is streamed straight into your bucket — no temp files. By default you keep the newest
dump of each of the last 14 days, 8 weeks and 6 months.

**Deleted files.** If a file disappears from the client's bucket it is **kept** in your backup for `Keep deleted files`
days (default 30), then removed. That protects you from accidental or malicious deletions.

## What it costs (Cloudflare R2)

R2 has **no egress fees**, so copying data around is free. You pay for storage and operations. Prices change, so confirm on
Cloudflare's R2 pricing page — at the time of writing: storage ≈ $0.015/GB-month, Class A (writes/lists) ≈ $4.50 per million,
Class B (reads) ≈ $0.36 per million, with a monthly free allowance.

| What | Why it stays small |
|---|---|
| **Listing** a client bucket | 1 operation per 1,000 files. 100,000 files ⇒ 100 ops/day ⇒ ~3,000/month ⇒ about **1.4 cents**. |
| **Unchanged files** | Cost **nothing** (the local index answers "do I already have it?"). |
| **New files** | 1 read on the client's bucket + 1 write on yours, only once per file. |
| **Storage** | Dominated by the size of the data itself. Images/videos are already compressed — re-compressing would not save space and would hurt quality, so they are stored byte-for-byte. |

Tips to lower the bill further:
- `STORAGE_CLASS=STANDARD_IA` (in `.env`) uses R2 *Infrequent Access* storage: cheaper per GB, but operations cost more and
  there is a 30-day minimum. Worth it when you have lots of data that rarely changes.
- Lower `Keep deleted files` (per client) so deleted files are purged sooner. Lower `DB_KEEP_*` for smaller dump history.
- In your backup bucket add a lifecycle rule: *abort incomplete multipart uploads after 1 day*.
- Neon: each database dump wakes the Neon compute for a few minutes. On Neon's free plan that is usually fine; check the
  client's compute-hour allowance if the database is large.

The run log in the dashboard shows the **list / read / write operations** every backup used, so you can see the real numbers.

---

## Setup — step by step

> Detailed click-by-click guide for creating your R2 bucket and onboarding each client: **[docs/ONBOARDING.md](docs/ONBOARDING.md)**

### 0. Where should this run?
It must be **on 24/7** (a backup that only runs when your laptop is open will miss nights). Best: a small Linux VPS
(a few dollars a month from Hetzner, DigitalOcean, Vultr, etc.) with Docker. For a quick trial you can run it on your
Windows PC (see "Run without Docker" below).

### 1. Your backup bucket (where everything is stored)
1. Cloudflare dashboard → **R2** → **Create bucket** (e.g. `my-client-backups`). Keep it private.
2. R2 overview page → copy your **Account ID** (right side).
3. **R2 → Manage API tokens → Create API token**
   - Permission: **Object Read & Write**
   - Scope: **only your backup bucket**
   - Copy the **Access Key ID** and **Secret Access Key** (shown once).

### 2. Read-only keys for each client
For each client's Cloudflare account (ask them to create it, or use access you've been given):
**R2 → Manage API tokens → Create API token → permission "Object Read only"**, scoped to their bucket(s).
You need: **Access Key ID**, **Secret Access Key**, **bucket name(s)**, and their **Account ID**
(the endpoint is `https://<their-account-id>.r2.cloudflarestorage.com`).

> Read-only is deliberate: the service can never modify or delete anything in a client's bucket, even by mistake.

### 3. Neon connection string (per client, optional)
Neon console → the project → **Connect** → switch **Connection pooling OFF** → copy the string
(`postgresql://user:pass@ep-xxxx.region.aws.neon.tech/dbname?sslmode=require`). The pooled string (host contains `-pooler`) does
not work with `pg_dump` — the dashboard warns you if you paste one. For least privilege, create a role that can only read:
`CREATE ROLE backup_ro LOGIN PASSWORD '…'; GRANT pg_read_all_data TO backup_ro;`

### 4. Install and configure (Docker)
```bash
# on your server (needs Docker + Docker Compose)
# copy this project folder to the server, then:
cd client-backup-service
cp .env.example .env
```
Edit `.env` and fill in:
```
ADMIN_PASSWORD=<choose a long password>          # dashboard login
SECRET_KEY=<run: openssl rand -hex 32>           # encrypts stored client keys — KEEP A PRIVATE COPY
R2_ACCOUNT_ID=...   R2_ACCESS_KEY_ID=...   R2_SECRET_ACCESS_KEY=...   R2_BUCKET=my-client-backups
TIMEZONE=Asia/Kolkata                            # your time zone — the schedule is read in this zone
DEFAULT_CRON=0 0 * * *                           # 12:00 AM daily (clients can override)
```
Start it:
```bash
docker compose up -d --build
docker compose logs -f backup        # should print "Dashboard on http://localhost:3000"
```
> **Back up `.env`, especially `SECRET_KEY`.** Without it the saved client keys cannot be decrypted (you would re-enter them).
> The `backup-data` Docker volume holds the state database; if it is lost the service recovers automatically
> (it re-learns which files already exist in your bucket by comparing sizes — no mass re-download).

### 5. Open the dashboard (with HTTPS)
The dashboard holds credentials, so don't expose it over plain HTTP. Choose one:
- **Easiest, no public port:** `ssh -L 3000:localhost:3000 user@your-server`, then open http://localhost:3000.
- **Public HTTPS with Caddy (included):** point a DNS record (e.g. `backups.yourdomain.com`) at the server, add
  `DOMAIN=backups.yourdomain.com` and `TRUST_PROXY=1` to `.env`, then `docker compose --profile https up -d`.
- **Cloudflare Tunnel / Tailscale** also work well (set `TRUST_PROXY=1` when behind a proxy).

Sign in with `ADMIN_PASSWORD`, open **System check → Run checks** to confirm your bucket works.

### 6. Add clients and run the first backup
**+ Add client** → name, endpoint, bucket(s), read-only keys, optional Neon string → **Test connections** → **Add client**
→ **Run now**. The first run copies everything (time depends on data size and the server's bandwidth; it is safe to stop and
resume). From then on it runs by itself every night and copies only what changed.

---

## Day to day
- **Dashboard** → each client shows *Healthy / Needs attention / Failed / Overdue*, last backup time, files, size, next run.
- A client turns **Overdue** if there is no successful backup in 36 hours (`OVERDUE_HOURS`).
- **Alerts:** set `ALERT_WEBHOOK_URL` (Slack or Discord incoming webhook) to get a message on failures.
- **Server-down alarm:** set `HEARTBEAT_URL` to a free healthchecks.io (or similar) check URL. The service pings it hourly while
  healthy; if the server dies, *that* service emails you.
- **Schedule per client:** Edit → *When to run*. Several clients at 12 AM are queued automatically (2 at a time by default).
- **Time zone:** the schedule uses `TIMEZONE`. Pick a quiet hour for each client's shop (their local night).

## Restoring

**Files** — they are a plain 1:1 mirror under `<client>/files/<bucket>/`, so any S3 tool works. With [rclone](https://rclone.org):
```bash
rclone copy backup:my-client-backups/client-a/files/their-bucket  clientdest:their-bucket --progress
# (configure remotes "backup" and "clientdest" as type s3, provider Cloudflare, with your endpoints/keys)
```
or `aws s3 sync s3://my-client-backups/client-a/files/their-bucket ./restore --endpoint-url https://<your-account-id>.r2.cloudflarestorage.com`.

**Database** — dashboard → client → *Database dumps* → **Download**, then:
```bash
pg_restore --no-owner --clean --if-exists -d "postgresql://…new-or-empty-database…" client-a-20261208-000012.dump
```
Tip: restore into a fresh Neon branch/database first, check it, then switch over.

## Security notes
- Client keys and database strings are stored **AES-256-GCM encrypted** (key derived from `SECRET_KEY`) and are never sent back to the browser.
- Dashboard login is rate-limited (5 wrong passwords ⇒ 15-minute lockout) and uses an HTTP-only, same-site cookie.
- Client buckets are accessed read-only. Use read-only tokens anyway, and a read-only database role.
- Run it behind HTTPS (see step 5). Don't expose port 3000 directly to the internet.
- Your backup bucket token should be limited to that one bucket. Don't use it anywhere else.

## Run without Docker (e.g. trying it on Windows)
Needs Node.js 22.13+ and PostgreSQL client tools (`pg_dump`) on the PATH.
```powershell
npm install
npm run init        # creates .env with a random SECRET_KEY + dashboard password and your time zone
# edit .env → fill in the R2_* lines
npm start           # http://localhost:3000
```
The PC must be on at backup time. For a permanent setup use the VPS + Docker route.

## Try it without any real keys
```powershell
npm install
npm run demo        # starts a fake S3 server with sample photos (terminal 1) and prints the .env values to use
npm start           # (terminal 2) then add the demo client shown in the demo output
```

## Tests
`npm test` runs the real sync/dump code against a local S3 emulator: first run, second run does no downloads,
changed/new/deleted files, restore of re-appearing files, 70 MB multipart upload, pagination, lost-state recovery,
`pg_dump` failures, retention, encryption.

## Good to know (limitations)
- If a client **overwrites** a file under the same name, the backup copy is overwritten too (old versions are not kept).
  Files that are *deleted* are kept for the retention period.
- Backups run on schedule only while the service is running. If the server was off at midnight, that night is skipped and the
  client shows **Overdue**; press *Run now* (or just wait for the next night — it catches up incrementally).
- The state index is ~100–150 bytes per file (1 million files ≈ 150 MB of disk).
- Settings in `.env` need a restart: `docker compose up -d`.
