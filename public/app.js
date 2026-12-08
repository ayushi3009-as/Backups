// Backup Control dashboard — plain JavaScript, no build step. All text is inserted with
// textContent (never innerHTML), so nothing coming from the server can inject markup.

const app = document.getElementById('app');

// ───────────────────────── helpers ─────────────────────────
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

async function api(method, path, body) {
  const res = await fetch('/api' + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-requested-with': 'backup-dashboard' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && path !== '/login') { showLogin(); throw new ApiError('Signed out', 401); }
  if (!res.ok) throw new ApiError(data?.error || `Request failed (${res.status})`, res.status);
  return data;
}

function toast(msg, bad = false) {
  const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.remove(), bad ? 7000 : 3500);
}

const nf = new Intl.NumberFormat();
const fmtNum = (n) => nf.format(n ?? 0);
function fmtBytes(n) {
  n = Number(n) || 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i === 0 ? n : n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)} ${u[i]}`;
}
function rel(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 0) return 'in ' + relSpan(-s);
  if (s < 45) return 'just now';
  return relSpan(s) + ' ago';
}
function relSpan(s) {
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}
const fmtDate = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
function duration(a, b) {
  if (!a || !b) return '—';
  const s = Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** One status chip per client, in priority order. */
function statusOf(c) {
  if (c.progress?.state === 'running') return { cls: 'info', text: 'Running now' };
  if (c.progress?.state === 'queued') return { cls: 'info', text: 'Queued' };
  if (!c.enabled) return { cls: 'idle', text: 'Paused' };
  const r = c.lastRun;
  if (!r) return { cls: 'idle', text: 'Never run' };
  if (r.status === 'failed') return { cls: 'bad', text: 'Failed' };
  if (c.overdue) return { cls: 'bad', text: 'Overdue' };
  if (r.status === 'partial') return { cls: 'warn', text: 'Needs attention' };
  if (r.status === 'cancelled') return { cls: 'idle', text: 'Stopped' };
  return { cls: 'ok', text: 'Healthy' };
}
const runPill = (s) => {
  const map = { success: ['ok', 'Success'], partial: ['warn', 'Partial'], failed: ['bad', 'Failed'], running: ['info', 'Running'], queued: ['info', 'Queued'], cancelled: ['idle', 'Stopped'] };
  const [cls, text] = map[s] || ['idle', s];
  return h('span', { class: 'pill ' + cls }, text);
};

// ───────────────────────── state / routing ─────────────────────────
let pollTimer = null;
let overview = null;
let activeView = null; // { refresh?: fn }

function stopPolling() { clearInterval(pollTimer); pollTimer = null; }
function startPolling(refresh) {
  stopPolling();
  let last = Date.now();
  pollTimer = setInterval(() => {
    if (document.hidden) return;
    const busy = overview?.busy;
    if (busy || Date.now() - last > 20000) { last = Date.now(); refresh().catch(() => {}); }
  }, 3000);
}

window.addEventListener('hashchange', route);

function layout(active, ...content) {
  return h('div', {},
    h('header', { class: 'topbar' },
      h('div', { class: 'topbar-in' },
        h('a', { class: 'brand', href: '#/' }, logo(), 'Backup Control'),
        h('nav', { class: 'nav' },
          h('a', { href: '#/', class: active === 'dash' ? 'active' : '' }, 'Clients'),
          h('a', { href: '#/settings', class: active === 'settings' ? 'active' : '' }, 'System check')),
        h('button', { class: 'btn ghost sm', onclick: async () => { await api('POST', '/logout'); showLogin(); } }, 'Sign out'))),
    h('main', { class: 'page' }, ...content));
}
function logo() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 32 32');
  const r = document.createElementNS(ns, 'rect');
  for (const [k, v] of Object.entries({ width: 32, height: 32, rx: 8, fill: '#2563eb' })) r.setAttribute(k, v);
  const p = document.createElementNS(ns, 'path');
  for (const [k, v] of Object.entries({ d: 'M9 20a5 5 0 0 1 1-9.9A6 6 0 0 1 21.5 12 4.5 4.5 0 0 1 22 21H9z', fill: 'none', stroke: '#fff', 'stroke-width': 2, 'stroke-linejoin': 'round' })) p.setAttribute(k, v);
  svg.append(r, p);
  return svg;
}
function mount(node) { app.replaceChildren(node); }

async function route() {
  stopPolling();
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  try {
    if (!parts.length) return await viewDashboard();
    if (parts[0] === 'settings') return await viewSystem();
    if (parts[0] === 'client' && parts[1] === 'new') return await viewForm(null);
    if (parts[0] === 'client' && parts[2] === 'edit') return await viewForm(Number(parts[1]));
    if (parts[0] === 'client') return await viewClient(Number(parts[1]), parts[2]);
    location.hash = '#/';
  } catch (e) {
    if (e.status !== 401) mount(layout('', h('div', { class: 'notice bad' }, e.message)));
  }
}

// ───────────────────────── login ─────────────────────────
function showLogin(message) {
  stopPolling();
  const input = h('input', { type: 'password', placeholder: 'Password', autocomplete: 'current-password', required: true, autofocus: true });
  const err = h('div', { class: 'small', style: 'color:var(--bad)' }, message || '');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      try { await api('POST', '/login', { password: input.value }); route(); }
      catch (ex) { err.textContent = ex.message; input.select(); }
    },
  },
  h('div', { class: 'field' }, h('label', {}, 'Dashboard password'), input), err,
  h('button', { class: 'btn primary', style: 'margin-top:14px;justify-content:center;width:100%' }, 'Sign in'));
  mount(h('div', { class: 'login' }, h('div', { class: 'card' }, h('div', { class: 'brand' }, logo(), 'Backup Control'), form)));
  setTimeout(() => input.focus(), 30);
}

// ───────────────────────── dashboard ─────────────────────────
async function viewDashboard() {
  const root = h('div');
  mount(layout('dash', root));
  activeView = { root };
  async function refresh() {
    overview = await api('GET', '/overview');
    draw();
  }
  function draw() {
    const { clients, destinationReady, settings } = overview;
    const needs = clients.filter((c) => ['bad', 'warn'].includes(statusOf(c).cls)).length;
    const running = clients.filter((c) => c.progress).length;
    const stored = clients.reduce((a, c) => a + c.usage.fileBytes + c.usage.dumpBytes, 0);
    const nextRuns = clients.map((c) => c.nextRun).filter(Boolean).sort();

    root.replaceChildren(...[
      h('div', { class: 'page-head' },
        h('div', {}, h('h1', {}, 'Client backups'),
          h('div', { class: 'sub' }, `Runs automatically every night (${cronLabel(settings.defaultCron)}, ${settings.timezone}). Only new and changed files are copied.`)),
        h('div', { class: 'row' },
          clients.length ? h('button', { class: 'btn', onclick: runAll }, 'Run all now') : null,
          h('a', { class: 'btn primary', href: '#/client/new' }, '+ Add client'))),
      !destinationReady ? h('div', { class: 'notice warn' }, h('b', {}, 'Your backup bucket is not set up yet. '),
        'Fill in the R2_* lines in your .env file and restart — see the ', h('a', { href: '#/settings' }, 'System check'), ' page.') : null,
      clients.length ? h('div', { class: 'stats' },
        stat('Clients', clients.length, running ? `${running} running now` : 'all idle'),
        stat('Needs attention', needs, needs ? 'open the red/amber ones' : 'everything looks good'),
        stat('Stored in your bucket', fmtBytes(stored), 'files + database dumps'),
        stat('Next backup', nextRuns[0] ? rel(nextRuns[0]) : '—', nextRuns[0] ? fmtDate(nextRuns[0]) : 'no schedule')) : null,
      ...(clients.length ? clients.map(clientCard) : [emptyState()])].filter(Boolean));
  }
  const stat = (label, value, note) => h('div', { class: 'card stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), h('div', { class: 'note' }, note));
  const emptyState = () => h('div', { class: 'card empty' },
    h('h2', {}, 'No clients yet'),
    h('p', {}, 'Add your first client: paste the read-only keys for their bucket and (optionally) their Neon database connection string.'),
    h('a', { class: 'btn primary', href: '#/client/new' }, '+ Add your first client'));

  async function runAll() {
    try { const r = await api('POST', '/run-all'); toast(`Started ${r.started} backup(s).`); refresh(); } catch (e) { toast(e.message, true); }
  }

  await refresh();
  startPolling(refresh);
}

function clientCard(c) {
  const st = statusOf(c);
  const r = c.lastRun;
  const p = c.progress;
  return h('div', { class: 'card client' },
    h('div', { class: 'client-head' },
      h('a', { class: 'name', href: `#/client/${c.id}` }, c.name),
      h('span', { class: 'pill ' + st.cls }, st.text),
      h('span', { class: 'slug mono' }, c.slug + '/'),
      h('span', { class: 'grow' }),
      runButtons(c)),
    p?.state === 'running' ? progressBox(p) : null,
    h('div', { class: 'client-meta' },
      kv('Last backup', c.lastSuccessAt ? rel(c.lastSuccessAt) : 'never', r?.finishedAt ? `took ${duration(r.startedAt, r.finishedAt)}` : ''),
      kv('Files backed up', fmtNum(c.usage.files), fmtBytes(c.usage.fileBytes)),
      kv('Database dumps', c.hasDb ? fmtNum(c.usage.dumps) : 'not used', c.hasDb ? fmtBytes(c.usage.dumpBytes) : ''),
      kv('Last run copied', r ? `${fmtNum(r.copied)} new` : '—', r ? fmtBytes(r.bytesCopied) : ''),
      kv('Next backup', c.enabled && c.nextRun ? rel(c.nextRun) : '—', c.nextRun ? fmtDate(c.nextRun) : '')),
    !p && r && r.error && r.status !== 'success' ? h('div', { class: 'small', style: 'color:var(--bad)' }, r.error) : null);
}
const kv = (k, v, sub) => h('div', { class: 'kv' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v, sub ? h('small', {}, '  ' + sub) : null));

function progressBox(p) {
  return h('div', { class: 'progress' },
    h('div', { class: 'small' }, h('b', {}, p.phase === 'database' ? 'Dumping the database…' : 'Checking files…'),
      `  ${fmtNum(p.scanned)} checked · ${fmtNum(p.copied)} copied (${fmtBytes(p.bytesCopied)}) · ${fmtNum(p.skipped)} unchanged` + (p.failed ? ` · ${fmtNum(p.failed)} failed` : '')),
    h('div', { class: 'bar' }),
    p.activeFiles?.length ? h('div', { class: 'small faint mono', style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, 'Now copying: ' + p.activeFiles.join(', ')) : null);
}

function runButtons(c, onChange, { details = true } = {}) {
  const busy = !!c.progress;
  const done = () => { (onChange || (() => route()))(); };
  return h('div', { class: 'row' },
    busy
      ? h('button', { class: 'btn sm danger', onclick: async () => { await api('POST', `/clients/${c.id}/stop`); toast('Stopping…'); done(); } }, 'Stop')
      : h('button', { class: 'btn sm', onclick: async () => {
        try { await api('POST', `/clients/${c.id}/run`); toast(`Backup started for ${c.name}.`); done(); } catch (e) { toast(e.message, true); }
      } }, 'Run now'),
    details ? h('a', { class: 'btn sm', href: `#/client/${c.id}` }, 'Details') : null);
}

function cronLabel(expr) {
  const m = /^(\d+) (\d+) \* \* \*$/.exec(expr || '');
  if (!m) return `schedule "${expr}"`;
  const hh = Number(m[2]), mm = Number(m[1]);
  const ap = hh >= 12 ? 'PM' : 'AM';
  return `daily at ${hh % 12 || 12}:${String(mm).padStart(2, '0')} ${ap}`;
}

// ───────────────────────── client detail ─────────────────────────
async function viewClient(id, tab = 'overview') {
  const root = h('div');
  mount(layout('dash', root));
  let client;

  async function refresh() {
    client = await api('GET', `/clients/${id}`);
    overview = { ...(overview || {}), busy: !!client.progress };
    await draw();
  }

  async function draw() {
    const st = statusOf(client);
    const body = h('div');
    root.replaceChildren(
      h('div', { class: 'page-head' },
        h('div', {},
          h('div', { class: 'small' }, h('a', { href: '#/' }, '← All clients')),
          h('div', { class: 'row', style: 'margin-top:6px' }, h('h1', {}, client.name), h('span', { class: 'pill ' + st.cls }, st.text)),
          h('div', { class: 'sub small mono' }, `Stored at  ${client.slug}/`)),
        h('div', { class: 'row' }, runButtons(client, refresh, { details: false }), h('a', { class: 'btn sm', href: `#/client/${id}/edit` }, 'Edit'))),
      h('div', { class: 'tabs' },
        ...[['overview', 'Overview'], ['history', 'History'], ['database', 'Database dumps']].map(([k, label]) =>
          h('button', { class: 'tab' + (tab === k ? ' active' : ''), onclick: () => { tab = k; history.replaceState(null, '', `#/client/${id}/${k === 'overview' ? '' : k}`); draw(); } }, label))),
      body);
    if (tab === 'overview') body.append(overviewTab(client));
    else if (tab === 'history') body.append(await historyTab(id));
    else body.append(await dbTab(client));
  }

  await refresh();
  startPolling(refresh);
}

function overviewTab(c) {
  const r = c.lastRun;
  const tiles = h('div', { class: 'stats' },
    tile('Last successful backup', c.lastSuccessAt ? rel(c.lastSuccessAt) : 'never', c.lastSuccessAt ? fmtDate(c.lastSuccessAt) : 'run one with “Run now”'),
    tile('Files in backup', fmtNum(c.usage.files), fmtBytes(c.usage.fileBytes)),
    tile('Database dumps kept', c.hasDb ? fmtNum(c.usage.dumps) : '—', c.hasDb ? fmtBytes(c.usage.dumpBytes) + ' · ' + c.dbHost : 'no database configured'),
    tile('Next backup', c.enabled && c.nextRun ? rel(c.nextRun) : 'paused', c.nextRun ? fmtDate(c.nextRun) : (c.enabled ? '' : 'turned off in Edit')));
  const cfgCard = h('div', { class: 'card card-pad' },
    h('h2', { style: 'margin-bottom:10px' }, 'What is backed up'),
    h('div', { class: 'client-meta' },
      kv('Buckets', c.buckets.length ? c.buckets.join(', ') : 'none'),
      kv('Source endpoint', c.endpoint ? c.endpoint.replace(/^https?:\/\//, '') : '—'),
      kv('Database', c.hasDb ? 'yes' : 'no'),
      kv('Schedule', c.schedule ? c.schedule : 'default'),
      kv('Keep deleted files', c.keepDeletedDays ? `${c.keepDeletedDays} days` : 'forever')));
  if (c.notes) cfgCard.append(h('p', { class: 'muted small', style: 'margin:12px 0 0' }, c.notes));

  const lastCard = h('div', { class: 'card card-pad', style: 'margin-top:14px' },
    h('div', { class: 'row', style: 'margin-bottom:10px' }, h('h2', {}, 'Last run'), r ? runPill(r.status) : null, h('span', { class: 'grow' }),
      r ? h('button', { class: 'btn sm', onclick: () => openRun(r.id) }, 'View log') : null));
  if (!r) lastCard.append(h('p', { class: 'muted' }, 'This client has not been backed up yet. Press “Run now” — the first run copies everything, later runs only copy what changed.'));
  else {
    lastCard.append(
      h('div', { class: 'client-meta' },
        kv('Started', fmtDate(r.startedAt), r.finishedAt ? `took ${duration(r.startedAt, r.finishedAt)}` : ''),
        kv('New / changed files copied', fmtNum(r.copied), fmtBytes(r.bytesCopied)),
        kv('Unchanged (skipped)', fmtNum(r.skipped)),
        kv('Newly missing at source', fmtNum(r.gone), r.gone ? 'kept in backup' : ''),
        kv('Failed files', fmtNum(r.failed)),
        kv('Database dump', r.dbStatus === 'none' ? '—' : r.dbStatus === 'ok' ? 'saved' : 'failed', r.dbStatus === 'ok' ? fmtBytes(r.dbBytes) : '')),
      h('p', { class: 'muted small', style: 'margin:14px 0 0' },
        `Cloudflare operations used (approx.): ${fmtNum(r.opsList)} list · ${fmtNum(r.opsGet)} read · ${fmtNum(r.opsPut)} write. `,
        'Listing costs 1 operation per 1,000 files; unchanged files cost nothing beyond that.'));
    if (r.error && r.status !== 'success') lastCard.append(h('div', { class: 'notice bad', style: 'margin:14px 0 0' }, r.error));
  }
  return h('div', {}, c.progress?.state === 'running' ? h('div', { style: 'margin-bottom:16px' }, progressBox(c.progress)) : null, tiles, cfgCard, lastCard);
}
const tile = (label, value, note) => h('div', { class: 'card stat' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), h('div', { class: 'note' }, note));

async function historyTab(id) {
  const runs = await api('GET', `/clients/${id}/runs?limit=40`);
  if (!runs.length) return h('div', { class: 'card empty' }, 'No backups have run yet.');
  return h('div', { class: 'card table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, ['When', 'Trigger', 'Result', 'Copied', 'Size', 'Unchanged', 'Failed', 'Took', 'Database'].map((t, i) => h('th', { class: i >= 3 && i <= 6 ? 'num' : '' }, t)))),
    h('tbody', {}, runs.map((r) => h('tr', { class: 'click', onclick: () => openRun(r.id) },
      h('td', {}, fmtDate(r.startedAt)), h('td', { class: 'muted' }, r.trigger === 'schedule' ? 'Scheduled' : 'Manual'), h('td', {}, runPill(r.status)),
      h('td', { class: 'num' }, fmtNum(r.copied)), h('td', { class: 'num' }, fmtBytes(r.bytesCopied)), h('td', { class: 'num' }, fmtNum(r.skipped)),
      h('td', { class: 'num' }, r.failed ? h('b', { style: 'color:var(--bad)' }, fmtNum(r.failed)) : '0'),
      h('td', {}, duration(r.startedAt, r.finishedAt)),
      h('td', {}, r.dbStatus === 'none' ? '—' : r.dbStatus === 'ok' ? fmtBytes(r.dbBytes) : h('span', { style: 'color:var(--bad)' }, 'failed')))))));
}

async function dbTab(c) {
  if (!c.hasDb) return h('div', { class: 'card empty' }, h('h2', {}, 'No database configured'), h('p', {}, 'Edit this client and paste a Neon connection string to back up its database too.'));
  const rows = await api('GET', `/clients/${c.id}/db-backups`);
  if (!rows.length) return h('div', { class: 'card empty' }, 'No database dumps yet — they appear after the first backup.');
  const s = (await api('GET', '/overview')).settings.dbKeep;
  return h('div', {},
    h('p', { class: 'muted small', style: 'margin-top:0' }, `Kept: the newest dump from each of the last ${s.daily} days, ${s.weekly} weeks and ${s.monthly} months. Restore with pg_restore (see README).`),
    h('div', { class: 'card table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Taken'), h('th', {}, 'File'), h('th', { class: 'num' }, 'Size'), h('th', {}, ''))),
      h('tbody', {}, rows.map((d) => h('tr', {},
        h('td', {}, fmtDate(d.createdAt)), h('td', { class: 'mono small muted' }, d.key.split('/').pop()), h('td', { class: 'num' }, fmtBytes(d.size)),
        h('td', { class: 'num' }, h('button', { class: 'btn sm', onclick: async () => {
          try { const { url } = await api('GET', `/db-backups/${d.id}/link`); window.location.assign(url); } catch (e) { toast(e.message, true); }
        } }, 'Download'))))))));
}

async function openRun(runId) {
  const r = await api('GET', `/runs/${runId}`);
  const dlg = h('dialog', {},
    h('div', { class: 'dlg-head' }, h('div', { class: 'row' }, h('h2', {}, `Backup #${r.id}`), runPill(r.status)), h('button', { class: 'btn sm', onclick: () => dlg.close() }, 'Close')),
    h('div', { class: 'dlg-body' },
      h('div', { class: 'client-meta' },
        kv('Started', fmtDate(r.startedAt)), kv('Took', duration(r.startedAt, r.finishedAt)),
        kv('Copied', fmtNum(r.copied), fmtBytes(r.bytesCopied)), kv('Unchanged', fmtNum(r.skipped)),
        kv('Failed', fmtNum(r.failed)), kv('Pruned from backup', fmtNum(r.pruned)),
        kv('List ops', fmtNum(r.opsList)), kv('Read ops', fmtNum(r.opsGet)), kv('Write ops', fmtNum(r.opsPut))),
      r.error ? h('div', { class: 'notice bad', style: 'margin:0' }, r.error) : null,
      h('div', { class: 'log' }, r.logs.length ? r.logs.map((l) => h('div', { class: l.level },
        h('span', { class: 'ts' }, new Date(l.ts).toLocaleTimeString() + '  '), l.msg)) : h('div', { class: 'muted' }, 'No log lines yet.'))));
  dlg.addEventListener('close', () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
}

// ───────────────────────── add / edit form ─────────────────────────
const SCHEDULES = [
  ['', 'Use the default (set in .env, normally 12:00 AM)'],
  ['0 1 * * *', 'Every day at 1:00 AM'], ['0 2 * * *', 'Every day at 2:00 AM'], ['0 3 * * *', 'Every day at 3:00 AM'],
  ['0 4 * * *', 'Every day at 4:00 AM'], ['__custom', 'Custom (cron expression)…'],
];

async function viewForm(id) {
  const editing = id != null;
  const c = editing ? await api('GET', `/clients/${id}`) : null;
  const ov = overview || (await api('GET', '/overview'));

  const inp = (name, props = {}) => h('input', { type: 'text', name, autocomplete: 'off', spellcheck: 'false', ...props });
  const f = {
    name: inp('name', { value: c?.name || '', required: true, placeholder: 'e.g. Sharma Fashion Store', maxlength: 80 }),
    notes: inp('notes', { value: c?.notes || '', placeholder: 'Optional — anything you want to remember' }),
    endpoint: inp('endpoint', { value: c?.endpoint || '', placeholder: 'https://<account-id>.r2.cloudflarestorage.com' }),
    region: inp('region', { value: c?.region || 'auto' }),
    buckets: h('textarea', { name: 'buckets', placeholder: 'one bucket name per line', spellcheck: 'false' }, (c?.buckets || []).join('\n')),
    accessKeyId: inp('accessKeyId', { placeholder: c?.accessKey ? `${c.accessKey} (saved — leave blank to keep)` : 'Access Key ID' }),
    secretAccessKey: h('input', { type: 'password', name: 'secretAccessKey', autocomplete: 'new-password', placeholder: c?.hasSecret ? '•••••••• saved — leave blank to keep' : 'Secret Access Key' }),
    databaseUrl: h('input', { type: 'password', name: 'databaseUrl', autocomplete: 'new-password', placeholder: c?.hasDb ? `saved (${c.dbHost}) — leave blank to keep` : 'postgresql://user:password@ep-xxxx.region.aws.neon.tech/dbname?sslmode=require' }),
    clearDatabase: h('input', { type: 'checkbox', name: 'clearDatabase' }),
    keepDeletedDays: h('input', { type: 'number', name: 'keepDeletedDays', min: 0, max: 3650, value: c ? c.keepDeletedDays : 30 }),
    enabled: h('input', { type: 'checkbox', name: 'enabled', checked: c ? c.enabled : true }),
    cron: inp('cron', { placeholder: 'minute hour day month weekday   e.g.  30 1 * * *' }),
  };
  const preset = h('select', { name: 'preset' }, SCHEDULES.map(([v, label]) => h('option', { value: v }, label)));
  const sched = c?.schedule || '';
  if (SCHEDULES.some(([v]) => v === sched)) preset.value = sched;
  else { preset.value = '__custom'; f.cron.value = sched; }
  const cronField = h('div', { class: 'field' }, h('label', {}, 'Custom schedule'), f.cron,
    h('div', { class: 'hint' }, `Read in the ${ov.settings.timezone} time zone. Example: “30 1 * * *” = 1:30 AM daily. “0 */12 * * *” = every 12 hours.`));
  const syncCron = () => { cronField.style.display = preset.value === '__custom' ? '' : 'none'; };
  preset.addEventListener('change', syncCron);
  syncCron();

  const testBox = h('div', { class: 'testbox' });
  const value = () => ({
    name: f.name.value.trim(), notes: f.notes.value.trim(), endpoint: f.endpoint.value.trim(), region: f.region.value.trim() || 'auto',
    buckets: f.buckets.value, accessKeyId: f.accessKeyId.value.trim(), secretAccessKey: f.secretAccessKey.value.trim(),
    databaseUrl: f.databaseUrl.value.trim(), clearDatabase: f.clearDatabase.checked,
    keepDeletedDays: Number(f.keepDeletedDays.value), enabled: f.enabled.checked,
    schedule: preset.value === '__custom' ? f.cron.value.trim() : preset.value,
  });

  const testBtn = h('button', { type: 'button', class: 'btn', onclick: async () => {
    testBtn.disabled = true; testBtn.textContent = 'Testing…';
    testBox.replaceChildren();
    try {
      const res = await api('POST', editing ? `/clients/${id}/test` : '/clients/test', value());
      testBox.replaceChildren(...res.checks.map((k) => h('div', { class: 'testrow ' + (k.ok ? 'ok' : 'bad') },
        h('span', { class: 'ic' }, k.ok ? '✓' : '✕'), h('div', {}, h('b', {}, k.name), h('div', { class: 'small' }, k.detail)))));
    } catch (e) { testBox.replaceChildren(h('div', { class: 'testrow bad' }, h('span', { class: 'ic' }, '✕'), e.message)); }
    testBtn.disabled = false; testBtn.textContent = 'Test connections';
  } }, 'Test connections');

  const saveBtn = h('button', { class: 'btn primary', type: 'submit' }, editing ? 'Save changes' : 'Add client');
  const form = h('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    saveBtn.disabled = true;
    try {
      const saved = await api(editing ? 'PUT' : 'POST', editing ? `/clients/${id}` : '/clients', value());
      toast(editing ? 'Saved.' : 'Client added. Press “Run now” for the first backup.');
      location.hash = `#/client/${saved.id}`;
    } catch (ex) { toast(ex.message, true); saveBtn.disabled = false; }
  } },
  h('fieldset', {}, h('legend', {}, 'Client'),
    field('Client name', f.name), field('Notes', f.notes)),
  h('fieldset', {}, h('legend', {}, 'Images & videos (their R2 / S3 bucket)'),
    h('div', { class: 'notice info', style: 'margin:0' }, h('b', {}, 'Use read-only keys. '), 'In their Cloudflare dashboard: R2 → Manage API tokens → permission “Object Read only”. The backup tool never writes to or deletes from a client\'s bucket.'),
    field('Endpoint', f.endpoint, 'For Cloudflare R2: https://<their-account-id>.r2.cloudflarestorage.com (EU buckets: …<id>.eu.r2.cloudflarestorage.com). Any S3-compatible service works too.'),
    field('Bucket name(s)', f.buckets, 'Leave empty if you only want to back up a database.'),
    h('div', { class: 'two' }, field('Access Key ID', f.accessKeyId), field('Secret Access Key', f.secretAccessKey)),
    h('div', { style: 'max-width:240px' }, field('Region', f.region, 'Use “auto” for R2.'))),
  h('fieldset', {}, h('legend', {}, 'Database (Neon / PostgreSQL) — optional'),
    field('Connection string', f.databaseUrl, 'In Neon: Connect → turn OFF “Connection pooling” → copy the string. A dedicated read-only role is safest.'),
    editing && c.hasDb ? h('label', { class: 'check' }, f.clearDatabase, 'Stop backing up the database (remove saved connection string)') : null),
  h('fieldset', {}, h('legend', {}, 'Schedule & retention'),
    field('When to run', preset), cronField,
    field('Keep files deleted at the source for (days)', f.keepDeletedDays, 'Protects against accidental deletion at the client. After this many days the backup copy is removed too. 0 = keep forever (storage grows).'),
    h('label', { class: 'check' }, f.enabled, 'Backups enabled for this client')),
  h('div', { class: 'row' }, saveBtn, testBtn, h('a', { class: 'btn ghost', href: editing ? `#/client/${id}` : '#/' }, 'Cancel'), h('span', { class: 'grow' }),
    editing ? h('button', { type: 'button', class: 'btn danger', onclick: async () => {
      if (!confirm(`Remove "${c.name}" from the dashboard?\n\nIts saved keys and history are deleted. Files already backed up in your R2 bucket are NOT deleted.`)) return;
      await api('DELETE', `/clients/${id}`); toast('Client removed.'); location.hash = '#/';
    } }, 'Remove client') : null),
  testBox);

  mount(layout('dash',
    h('div', { class: 'page-head' }, h('div', {}, h('div', { class: 'small' }, h('a', { href: editing ? `#/client/${id}` : '#/' }, '← Back')), h('h1', { style: 'margin-top:6px' }, editing ? `Edit ${c.name}` : 'Add a client'))),
    form));
}
const field = (label, input, hint) => h('div', { class: 'field' }, h('label', {}, label), input, hint ? h('div', { class: 'hint' }, hint) : null);

// ───────────────────────── system check ─────────────────────────
async function viewSystem() {
  const ov = await api('GET', '/overview');
  const s = ov.settings;
  const out = h('div', { class: 'testbox' });
  const btn = h('button', { class: 'btn primary', onclick: async () => {
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      const r = await api('GET', '/destination/test');
      out.replaceChildren(...r.checks.map((k) => h('div', { class: 'testrow ' + (k.ok ? 'ok' : 'bad') },
        h('span', { class: 'ic' }, k.ok ? '✓' : '✕'), h('div', {}, h('b', {}, k.name), h('div', { class: 'small' }, k.detail)))));
    } catch (e) { toast(e.message, true); }
    btn.disabled = false; btn.textContent = 'Run checks';
  } }, 'Run checks');

  const row = (k, v) => h('tr', {}, h('td', { class: 'muted', style: 'width:42%' }, k), h('td', {}, v));
  mount(layout('settings',
    h('div', { class: 'page-head' }, h('div', {}, h('h1', {}, 'System check'), h('div', { class: 'sub' }, 'Verify your own backup bucket and the tools this server needs.'))),
    h('div', { class: 'card card-pad', style: 'margin-bottom:16px' },
      h('div', { class: 'row', style: 'margin-bottom:12px' }, h('h2', {}, 'Backup destination (your R2 bucket)'), h('span', { class: 'grow' }), btn),
      ov.destinationReady ? out : h('div', { class: 'notice warn', style: 'margin:0' }, 'Not configured. Add R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET to .env and restart.'),
      ov.destinationReady ? null : out),
    h('div', { class: 'card' }, h('table', {}, h('tbody', {},
      row('Your backup bucket', s.bucket || '— not set —'),
      row('Daily schedule (default)', `${s.defaultCron}  →  ${cronLabel(s.defaultCron)}`),
      row('Time zone', s.timezone),
      row('Storage class', s.storageClass === 'STANDARD' ? 'Standard' : 'Infrequent Access (cheaper storage, costlier operations)'),
      row('Parallel file copies', `${s.copyConcurrency} per client, ${s.maxParallelClients} client(s) at a time`),
      row('Database dumps kept', `${s.dbKeep.daily} daily · ${s.dbKeep.weekly} weekly · ${s.dbKeep.monthly} monthly`),
      row('Failure alerts', s.alertsConfigured ? 'Webhook configured' : 'Not configured (set ALERT_WEBHOOK_URL)'),
      row('Dead-man\'s-switch ping', s.heartbeatConfigured ? 'Configured' : 'Not configured (set HEARTBEAT_URL)'),
      row('Overdue warning after', `${s.overdueHours} hours without a successful backup`)))),
    h('p', { class: 'muted small' }, 'These values come from the .env file on the server. Edit that file and restart the service to change them.')));
}

// ───────────────────────── boot ─────────────────────────
(async () => {
  try {
    const me = await fetch('/api/me').then((r) => r.json());
    if (me.authenticated) route(); else showLogin();
  } catch {
    mount(h('div', { class: 'page' }, h('div', { class: 'notice bad' }, 'Cannot reach the backup service.')));
  }
})();
