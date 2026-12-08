# Setup guide: your R2 bucket and onboarding clients

Cloudflare occasionally renames buttons; the flow below stays the same.

---

## Part 1 — Create YOUR backup bucket (one time)

This is the bucket where every client's backup is stored.

### 1. Create the bucket
1. Sign in at <https://dash.cloudflare.com> with **your** Cloudflare account.
2. Left menu → **Storage & databases → R2 object storage** (older UI: **R2**). If asked, add a payment method
   (R2 has a free monthly allowance, but Cloudflare requires a card on file to enable R2).
3. Click **Create bucket**.
4. **Bucket name:** something like `client-backups` (lowercase letters, numbers, hyphens; must be unique in your account).
5. **Location:** leave on *Automatic* (or pick the region closest to your server). Pick a jurisdiction (EU / FedRAMP) **only** if a
   client's contract requires it — it changes the endpoint URL (see note in step 3).
6. **Default storage class:** *Standard*. Click **Create bucket**.
7. Leave the bucket **private** (do not enable the public `r2.dev` URL or a custom public domain).

### 2. (Recommended) Clean up unfinished uploads automatically
Bucket → **Settings → Object lifecycle rules → Add rule**
- Name: `abort-incomplete-uploads`
- Action: **Abort incomplete multipart uploads** after **1 day**. Save.

### 3. Note your Account ID and endpoint
R2 overview page → on the right, **Account ID** (32 characters). Your endpoint is
`https://<ACCOUNT_ID>.r2.cloudflarestorage.com` (EU jurisdiction: `https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com`, then put that
full URL in `R2_ENDPOINT` in `.env`).

### 4. Create the API token for the service
1. R2 overview page → **Manage** next to *API Tokens* (or **Manage R2 API Tokens**) → **Create API token**.
2. **Token name:** `backup-service-write`.
3. **Permissions:** **Object Read & Write**.
4. **Specify bucket(s):** *Apply to specific buckets only* → choose your backup bucket. (Never "all buckets".)
5. **TTL:** *Forever* (or set a long expiry and put a renewal reminder in your calendar).
6. Click **Create API Token**. Copy **Access Key ID** and **Secret Access Key** now — the secret is shown only once.
   (Ignore the "Token value"; the service needs the Access Key ID + Secret.)

### 5. Put it in `.env`
```
R2_ACCOUNT_ID=<Account ID>
R2_ACCESS_KEY_ID=<Access Key ID>
R2_SECRET_ACCESS_KEY=<Secret Access Key>
R2_BUCKET=client-backups
```
Start the service, sign in, open **System check → Run checks**. You should see green ticks for "Can reach your backup bucket"
and "Can write and delete files".

---

## Part 2 — Onboard a client

Per client you need up to three things: **(A)** read-only access to their R2 bucket, **(B)** read-only access to their Neon
database (optional), **(C)** an entry in the dashboard.

> **Before you start:** get the client's written OK that you will copy their data to your storage (put it in your service
> agreement). Send secrets through a password manager or a one-time-secret link — not plain chat/email.

### A. Read-only access to the client's R2 bucket

The person with access to the **client's** Cloudflare account does this (you, if they gave you access, otherwise send them
these steps):

1. Sign in to the client's Cloudflare dashboard → **R2 object storage**.
2. Write down the **bucket name(s)** you want backed up (e.g. `shop-images`, `shop-videos`).
3. Copy the **Account ID** (right side of the R2 page).
4. **Manage API tokens → Create API token**
   - Token name: `backup-readonly-<yourcompany>`
   - Permissions: **Object Read only**
   - Specify bucket(s): *Apply to specific buckets only* → select their bucket(s)
   - TTL: Forever
5. Click **Create API Token** and copy the **Access Key ID** and **Secret Access Key** (shown once).
6. Send you these four things: **Account ID, bucket name(s), Access Key ID, Secret Access Key.**

Why read-only: the service can then never change or delete anything in the client's bucket, even by mistake or if your server
is compromised. The client can revoke the token any time in the same screen.

If the client's files are not on R2 (e.g. AWS S3, Backblaze B2), any S3-compatible bucket works: use that provider's S3
endpoint URL and a read-only key.

### B. Read-only access to the client's Neon database (optional)

Do this in the client's Neon console (or ask them to run it):

1. Open the project → **SQL Editor** (select the right branch and database) and run:
   ```sql
   CREATE ROLE backup_ro LOGIN PASSWORD 'use-a-long-random-password-here';
   GRANT pg_read_all_data TO backup_ro;
   ```
   This role can read everything but change nothing.
2. Click **Connect** on the project dashboard. Select the branch, database, and the role **`backup_ro`**.
3. **Turn OFF "Connection pooling"** (the host must *not* contain `-pooler`). Pooled connections are unreliable for `pg_dump`.
4. Copy the connection string. It looks like
   `postgresql://backup_ro:PASSWORD@ep-cool-name-123456.us-east-2.aws.neon.tech/dbname?sslmode=require`

Notes:
- Each backup wakes the Neon compute for a few minutes (it auto-suspends again). Schedule it for the shop's quiet hours.
- If the client has several databases, add the client twice in the dashboard (e.g. "Acme — shop DB", "Acme — CRM DB").
- If you can't create a role, using their normal owner connection string also works — but ask for the read-only role when you can.

### C. Add the client in the dashboard
1. Dashboard → **+ Add client**.
2. **Client name:** e.g. `Sharma Fashion Store`. (This becomes the folder name `sharma-fashion-store/` in your bucket.)
3. **Endpoint:** `https://<CLIENT_ACCOUNT_ID>.r2.cloudflarestorage.com`
4. **Bucket name(s):** one per line.
5. **Access Key ID / Secret Access Key:** from step A.
6. **Region:** leave `auto`.
7. **Connection string:** from step B (leave empty if you only back up files).
8. **When to run:** pick a quiet hour for *their* shop (remember the schedule uses the server's `TIMEZONE`).
9. **Keep files deleted at the source for:** `30` days is a good default (0 = keep forever, storage grows).
10. Click **Test connections** — every line must show a green tick. Fix any red line (see Troubleshooting) and test again.
11. Click **Add client**, then **Run now**.

### D. The first backup and how to verify it
- The first run copies **everything** — for hundreds of GB expect hours. You can watch the live counter, press **Stop** and
  **Run now** again later (it resumes; finished files are never re-copied).
- When it shows **Healthy**, verify once:
  1. In the client's Cloudflare R2 bucket **Metrics**, compare the object count and size with **Files backed up** in the dashboard.
  2. In your R2 bucket open `<client-name>/files/<bucket>/…` and open a few images/videos.
  3. For databases: dashboard → client → **Database dumps → Download**, then restore it to a scratch database:
     `pg_restore --no-owner -d "postgresql://…scratch-db…" file.dump` and check a few tables.
- From the next night on it runs by itself and copies only new/changed files. The **second** run should show
  "Copied 0 / Unchanged N" for a quiet bucket — that's the proof that incremental works.

### E. Day-to-day checks per client
| You see | Meaning | Do |
|---|---|---|
| Healthy | Last run succeeded | Nothing |
| Needs attention | Partial: some files or the DB failed | Open **History** → click the run → read the red lines |
| Failed | Nothing succeeded | Usually revoked/expired keys — ask the client for new ones, **Edit** client, paste them |
| Overdue | No success in 36 h | Server off? Check the server, then **Run now** |

### F. Off-boarding a client
Dashboard → client → **Edit → Remove client**. This deletes the saved keys and history from the dashboard. It does **not**
delete the backed-up data in your bucket — delete the `<client-name>/` folder in R2 yourself if the contract says so
(R2 → your bucket → select the folder → Delete). Ask the client to revoke the read-only API token.

---

## Troubleshooting

| Message | Fix |
|---|---|
| *Access denied* | Wrong key/secret, or the token is not scoped to that bucket. Recreate the token with **Object Read only** on the bucket. |
| *Bucket not found* | Typo in the bucket name, or the bucket is in an EU/FedRAMP jurisdiction — use the `…eu.r2.cloudflarestorage.com` endpoint. |
| *The endpoint address could not be found* | The Account ID in the endpoint URL is wrong. |
| *Neon pooled connection* warning | Turn off *Connection pooling* in Neon's Connect dialog and copy the string again. |
| *pg_dump version* error | Neon's PostgreSQL version is newer than the server's `pg_dump`. Rebuild the Docker image with `--build-arg PG_VERSION=<newer>`. |
| *The source bucket returned 0 objects but N files were backed up before* | The client emptied the bucket or the key lost access. Nothing is deleted from your backup; investigate with the client. |
| `password authentication failed` (database) | The role password changed — **Edit** client and paste the new connection string. |
