import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Proxy } from './proxy.js';

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

// Only loopback names: another site's domain re-pointed at 127.0.0.1 (DNS rebinding) must not reach the API.
const LOCAL_HOST = /^((?:[a-z0-9-]+\.)*localhost\.?|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

export async function handleUi(req: IncomingMessage, res: ServerResponse, proxy: Proxy): Promise<void> {
  if (!LOCAL_HOST.test(req.headers.host ?? '')) return json(res, 403, { error: 'open the timeline via localhost or 127.0.0.1' });
  const url = new URL(req.url ?? '/', 'http://x');
  const p = url.pathname.replace(/\/+$/, '');
  if (req.method === 'GET' && p === '/__rewindb') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(PAGE);
    return;
  }
  if (req.method === 'GET' && p === '/__rewindb/api/state') {
    await proxy.refresh();
    return json(res, 200, {
      db: proxy.db,
      target: proxy.target.origin,
      tracked: proxy.store.tracked,
      skipped: proxy.store.skipped,
      entries: proxy.entries.map(e => ({ ...e, replayable: proxy.hasReplay(e.seq) })),
    });
  }
  const changes = p.match(/^\/__rewindb\/api\/entries\/(\d+)\/changes$/);
  if (req.method === 'GET' && changes) {
    const e = proxy.entries.find(x => x.seq === Number(changes[1]));
    if (!e) return json(res, 404, { error: 'no such entry' });
    if (e.lost) return json(res, 410, { error: 'recorded before the tables were dropped; its rows are gone' });
    return json(res, 200, proxy.store.changes(e.from, e.to));
  }
  const action = p.match(/^\/__rewindb\/api\/(rewind|replay)\/(\d+)$/);
  if (req.method === 'POST' && action) {
    // A custom header forces a CORS preflight we never answer, so other sites can't trigger this.
    if (req.headers['x-rewindb'] !== '1') return json(res, 403, { error: 'missing x-rewindb header' });
    try {
      const seq = Number(action[2]);
      if (action[1] === 'rewind') return json(res, 200, { undone: await proxy.rewind(seq) });
      return json(res, 200, { status: await proxy.replay(seq) });
    } catch (e) {
      return json(res, 409, { error: (e as Error).message });
    }
  }
  json(res, 404, { error: 'not found' });
}

const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>rewindb timeline</title>
<meta name="description" content="Every request through rewindb, the rows it changed, and a rewind to any of them.">
<style>
/* Hallmark · shape: app screen · genre: modern-minimal · theme: Console (deal 2/3, seed local-dev-proxy-records-2f1a·fe48d7c1·2026-12-18·r0) · redesign: full
 * nav: kept, one top bar · signature: the request trail, each request a stop on one spine with its row counts, the rewind marked where it happened · states: empty, loading, error, full · console: graphite
 * axes: dark/grotesk-sans/chromatic-amber · posture: restrained · contrast: pass · v2.0.0 */
/* Hallmark · pre-emit critique: P4 H4 E4 S5 R4 V3 · weakest: V, the two-pane list and detail is the category's own shape; kept it and moved the variety into the trail spine and the diff gutter */
/* Hallmark · reworded "⏪ rewindb" to "rewindb timeline" · 30a named the emoji in the old head; the head now names the screen it heads */
:root {
  color-scheme: dark;
  --space-3xs: 2px; --space-2xs: 4px; --space-xs: 8px; --space-sm: 12px; --space-md: 16px; --space-lg: 24px; --space-xl: 40px; --space-2xl: 64px; --space-3xl: 96px; --space-4xl: 144px;
  --text-xs: 0.75rem; --text-sm: 0.875rem; --text-md: 1rem; --text-lg: 1.2rem; --text-xl: 1.44rem; --text-2xl: 1.728rem;
  --text-display: 1.728rem; --text-section: 1.2rem; --text-title: 1rem;
  --ease-out: cubic-bezier(0.16, 1, 0.3, 1); --dur-micro: 120ms; --dur-short: 220ms;
  --z-sticky: 200; --z-toast: 500;
  --color-paper: oklch(17% 0.008 250); --color-paper-2: oklch(21% 0.009 250); --color-paper-3: oklch(13.5% 0.007 250);
  --color-ink: oklch(95% 0.005 250); --color-ink-2: oklch(83% 0.008 250); --color-muted: oklch(71% 0.01 250);
  --color-rule: oklch(31% 0.01 250); --color-rule-2: oklch(42% 0.012 250);
  --color-accent: oklch(82% 0.15 80); --color-accent-ink: oklch(18% 0.04 75); --color-accent-soft: oklch(29% 0.05 80); --color-focus: oklch(82% 0.15 80);
  --color-cool: oklch(77% 0.12 245); --color-cool-soft: oklch(29% 0.05 245);
  --color-ok: oklch(76% 0.15 150); --color-ok-soft: oklch(24.5% 0.03 150); --color-bad: oklch(70% 0.17 25); --color-bad-soft: oklch(24.5% 0.035 25);
  --font-display: ui-sans-serif, system-ui, "Segoe UI", sans-serif; --font-body: var(--font-display);
  --font-outlier: ui-monospace, "Cascadia Mono", "SF Mono", Menlo, Consolas, monospace;
  --radius-card: 10px; --radius-pill: 6px; --radius-chip: 4px; --rule-hair: 1px;
  --tracking-display: -0.02em; --display-weight: 500;
  --bar-h: 64px;
}
*, *::before, *::after { box-sizing: border-box; }
html, body { overflow-x: clip; }
html { scrollbar-color: var(--color-muted) var(--color-paper); }
body { margin: 0; background: var(--color-paper); color: var(--color-ink); font-family: var(--font-body); font-size: var(--text-md); line-height: 1.55; -webkit-font-smoothing: antialiased; caret-color: var(--color-accent); }
::selection { background: color-mix(in oklab, var(--color-accent) 25%, transparent); }
:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }
h1, h2, h3 { margin: 0; font-family: var(--font-display); font-weight: var(--display-weight); font-synthesis: none; letter-spacing: var(--tracking-display); line-height: 1.15; overflow-wrap: break-word; min-width: 0; text-wrap: balance; }
h2 { font-size: var(--text-display); }
p { margin: 0; text-wrap: pretty; }
dl, dd, ol { margin: 0; padding: 0; }
[hidden] { display: none !important; }
button, input { font: inherit; }
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.m { font-family: var(--font-outlier); font-variant-numeric: tabular-nums slashed-zero; }
.muted { color: var(--color-muted); }

/* the bar */
.bar { position: sticky; top: 0; z-index: var(--z-sticky); display: flex; align-items: center; gap: var(--space-xl); min-height: var(--bar-h); padding: var(--space-sm) var(--space-lg); background: var(--color-paper-3); border-bottom: var(--rule-hair) solid var(--color-rule); }
.wordmark { font-weight: 600; font-size: var(--text-lg); letter-spacing: var(--tracking-display); }
.facts { display: flex; gap: var(--space-xl); min-width: 0; flex: 1; }
.facts > div { display: grid; min-width: 0; }
.facts dt { font-size: var(--text-xs); color: var(--color-muted); }
.facts dd { font-size: var(--text-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.facts dd.m { color: var(--color-cool); }
.link-status { font-size: var(--text-sm); color: var(--color-bad); }

/* controls, eight states */
.btn { position: relative; display: inline-flex; align-items: center; min-height: 40px; padding: 0 var(--space-md); border: var(--rule-hair) solid var(--color-rule-2); border-radius: var(--radius-pill); background: var(--color-paper-2); color: var(--color-ink); font-weight: 500; font-size: var(--text-sm); white-space: nowrap; cursor: pointer; transition: background-color var(--dur-short) var(--ease-out), transform var(--dur-micro) var(--ease-out); }
.btn::after { content: ""; position: absolute; inset: calc(var(--space-2xs) * -1) 0; }
.btn:hover { background: var(--color-rule); }
.btn:active { transform: translateY(1px); }
.btn:focus-visible { outline: 2px solid var(--color-focus); outline-offset: 2px; }
.btn:disabled { opacity: 0.55; cursor: not-allowed; transform: none; }
.btn[aria-busy="true"] { cursor: progress; }
.btn--primary { background: var(--color-accent); border-color: var(--color-accent); color: var(--color-accent-ink); }
.btn--primary:hover { background: var(--color-ink); border-color: var(--color-ink); color: var(--color-paper); }
.btn.is-error { border-color: var(--color-bad); }
.btn.is-success { border-color: var(--color-ok); }

/* the work area */
.work { display: grid; grid-template-columns: minmax(20rem, 26rem) minmax(0, 1fr); min-height: calc(100dvh - var(--bar-h)); }
.list { border-right: var(--rule-hair) solid var(--color-rule); min-width: 0; }
.list-head { position: sticky; top: var(--bar-h); z-index: var(--z-sticky); display: flex; justify-content: space-between; align-items: baseline; gap: var(--space-md); padding: var(--space-md) var(--space-lg); background: var(--color-paper); border-bottom: var(--rule-hair) solid var(--color-rule); }
.list-head h2 { font-size: var(--text-section); }
.toggle { display: flex; align-items: center; gap: var(--space-xs); font-size: var(--text-sm); color: var(--color-muted); cursor: pointer; }
.toggle input { accent-color: var(--color-accent); width: var(--space-md); height: var(--space-md); }

/* the signature: the trail */
.trail { list-style: none; position: relative; padding: var(--space-xs) 0; }
.trail::before { content: ""; position: absolute; top: 0; bottom: 0; left: calc(var(--space-lg) + var(--space-xl)); border-left: var(--rule-hair) solid var(--color-rule-2); }
.row { display: grid; grid-template-columns: var(--space-xl) minmax(0, 1fr) auto; gap: var(--space-lg); align-items: center; width: 100%; padding: var(--space-sm) var(--space-lg); background: none; border: 0; color: inherit; text-align: left; cursor: pointer; transition: background-color var(--dur-short) var(--ease-out); }
.row:hover { background: var(--color-paper-2); }
.row:active { background: var(--color-rule); }
.row:focus-visible { outline: 2px solid var(--color-focus); outline-offset: -2px; }
.row[aria-current="true"] { background: var(--color-paper-2); box-shadow: inset 2px 0 0 var(--color-accent); }
.row .seq { font-size: var(--text-sm); color: var(--color-cool); }
.what { display: grid; min-width: 0; }
.what .method { font-size: var(--text-xs); font-weight: 600; color: var(--color-muted); }
.what .chip { margin-left: var(--space-xs); font-weight: 400; }
.what .path { font-size: var(--text-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.counts { display: flex; gap: var(--space-xs); font-size: var(--text-sm); }
.c-ins { color: var(--color-ok); } .c-upd { color: var(--color-cool); } .c-del { color: var(--color-bad); }
.c-none { color: var(--color-muted); font-family: var(--font-body); font-size: var(--text-xs); }
.row.is-undone .path { text-decoration: line-through; text-decoration-color: var(--color-muted); color: var(--color-muted); }
.row.is-undone .counts, .row.is-undone .seq { opacity: 0.55; }
.mark { padding: var(--space-xs) var(--space-lg) var(--space-xs) calc(var(--space-lg) + var(--space-xl) + var(--space-lg)); font-size: var(--text-sm); color: var(--color-accent); }
.empty { padding: var(--space-xl) var(--space-lg); color: var(--color-muted); max-width: 44ch; }
.empty strong { display: block; color: var(--color-ink); font-weight: 500; margin-bottom: var(--space-2xs); }

/* the detail */
.detail { min-width: 0; padding: var(--space-xl) var(--space-2xl) var(--space-2xl); }
.d-head { display: grid; gap: var(--space-md); padding-bottom: var(--space-lg); border-bottom: var(--rule-hair) solid var(--color-rule); }
.d-facts { display: flex; flex-wrap: wrap; gap: var(--space-xl); }
.d-facts dt { font-size: var(--text-xs); color: var(--color-muted); }
.d-facts dd { font-size: var(--text-sm); }
.d-facts .st-ok { color: var(--color-ok); } .d-facts .st-bad { color: var(--color-bad); } .d-facts .st-warn { color: var(--color-accent); }
.chip { display: inline-flex; align-items: center; padding: 0 var(--space-xs); border: var(--rule-hair) solid var(--color-rule-2); border-radius: var(--radius-chip); font-size: var(--text-xs); font-weight: 500; }
.chip--person { background: var(--color-accent-soft); color: var(--color-accent); border-color: var(--color-accent-soft); }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-sm); padding: var(--space-lg) 0; }
.actions .hint { font-size: var(--text-sm); color: var(--color-muted); }
.diffs { display: grid; gap: var(--rule-hair); background: var(--color-rule); border: var(--rule-hair) solid var(--color-rule); border-radius: var(--radius-card); overflow: hidden; }
.change { background: var(--color-paper-2); }
.diff { width: 100%; border-collapse: collapse; font-size: var(--text-sm); }
.diff caption { caption-side: top; text-align: left; padding: var(--space-sm) var(--space-md); border-bottom: var(--rule-hair) solid var(--color-rule); font-size: var(--text-sm); color: var(--color-muted); }
.diff caption .op { font-weight: 600; color: var(--color-ink); margin-right: var(--space-xs); }
.diff caption .m { color: var(--color-cool); }
.diff th, .diff td { padding: var(--space-xs) var(--space-md); text-align: left; vertical-align: top; border-top: var(--rule-hair) solid var(--color-paper-3); }
.diff thead th { font-size: var(--text-xs); font-weight: 500; color: var(--color-muted); border-top: 0; white-space: nowrap; }
.diff tbody th { font-weight: 500; color: var(--color-ink-2); width: 12rem; }
.diff td { word-break: break-word; }
.diff .gut { width: var(--space-xl); text-align: center; font-family: var(--font-outlier); }
.row--minus { background: var(--color-bad-soft); } .row--plus { background: var(--color-ok-soft); }
.row--minus .gut, td.was { color: var(--color-bad); } .row--plus .gut, td.now { color: var(--color-ok); }
.diff td.null { color: var(--color-muted); font-style: normal; }
.change.is-undone { opacity: 0.6; }
.note { padding: var(--space-xl) 0; color: var(--color-muted); max-width: 52ch; }
.note strong { display: block; color: var(--color-ink); font-weight: 500; margin-bottom: var(--space-2xs); }
.toast { position: fixed; right: var(--space-lg); bottom: var(--space-lg); z-index: var(--z-toast); max-width: 28rem; padding: var(--space-sm) var(--space-md); background: var(--color-paper-2); border: var(--rule-hair) solid var(--color-rule-2); border-radius: var(--radius-pill); font-size: var(--text-sm); }
.toast.is-error { border-color: var(--color-bad); }

@media (max-width: 60rem) {
  .bar { flex-wrap: wrap; gap: var(--space-sm) var(--space-lg); }
  .facts { order: 3; flex-basis: 100%; gap: var(--space-lg); }
  .work { grid-template-columns: minmax(0, 1fr); min-height: 0; align-content: start; }
  .list { border-right: 0; border-bottom: var(--rule-hair) solid var(--color-rule); }
  .list-head { position: static; flex-wrap: wrap; }
  .detail { padding: var(--space-lg); }
  .diff tbody th { width: auto; }
}
@media (max-width: 40rem) {
  .facts { flex-direction: column; gap: var(--space-xs); }
  .facts > div { grid-template-columns: 6rem minmax(0, 1fr); }
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { transition-duration: 0.01ms !important; } }
</style>
</head>
<body>
<h1 class="visually-hidden">rewindb timeline</h1>
<header class="bar">
  <span class="wordmark">rewindb</span>
  <dl class="facts">
    <div><dt>App</dt><dd class="m" id="fTarget"></dd></div>
    <div><dt>Database</dt><dd class="m" id="fDb"></dd></div>
    <div><dt>Tracking</dt><dd id="fTables"></dd></div>
  </dl>
  <span id="meta" class="link-status" role="status"></span>
  <button type="button" class="btn" id="toStart">Rewind to start</button>
</header>
<main class="work">
  <nav id="list" class="list" aria-label="Request timeline">
    <div class="list-head">
      <h2>Requests</h2>
      <label class="toggle"><input type="checkbox" id="all"> Show ones that changed nothing</label>
    </div>
    <ol id="rows" class="trail"></ol>
  </nav>
  <section id="detail" class="detail" aria-live="polite">
    <p class="note"><strong>Pick a request</strong>You will see every row it inserted, updated or deleted, and you can rewind the database to right after it.</p>
  </section>
</main>
<div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
<script>
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let state = { entries: [], tracked: [], skipped: [] }, selected = null, lastSig = '', online = true;

function toast(msg, isError) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('is-error', !!isError);
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, 3200);
}
function counts(c) {
  const parts = [];
  if (c.ins) parts.push('<span class="m c-ins" title="rows inserted">+' + c.ins + '</span>');
  if (c.upd) parts.push('<span class="m c-upd" title="rows updated">~' + c.upd + '</span>');
  if (c.del) parts.push('<span class="m c-del" title="rows deleted">−' + c.del + '</span>');
  return '<span class="counts">' + (parts.join('') || '<span class="c-none">no changes</span>') + '</span>';
}
function show(v) {
  if (v && typeof v === 'object' && '$blob' in v) return { text: 'blob, ' + v.$blob.length / 2 + ' bytes', cls: 'm null' };
  if (v === null || v === undefined) return { text: 'NULL', cls: 'm null' };
  return { text: typeof v === 'string' ? JSON.stringify(v) : String(v), cls: 'm' };
}
function cell(v, cls) { const s = show(v); return '<td class="' + s.cls + (cls ? ' ' + cls : '') + '">' + esc(s.text) + '</td>'; }
function statusClass(s) { return s >= 500 || s === 0 ? 'st-bad' : s >= 400 ? 'st-warn' : 'st-ok'; }

async function post(path) {
  const r = await fetch(path, { method: 'POST', headers: { 'x-rewindb': '1' } });
  const body = await r.json();
  if (!r.ok) throw new Error(body.error || r.statusText);
  return body;
}

async function load() {
  try {
    const r = await fetch('/__rewindb/api/state');
    state = await r.json();
    if (!online) { online = true; $('#meta').textContent = ''; }
  } catch {
    online = false;
    $('#meta').textContent = 'Lost contact with rewindb. Is it still running in your terminal?';
    return;
  }
  $('#fTarget').textContent = state.target;
  $('#fDb').textContent = state.db;
  $('#fTables').textContent = state.tracked.length + (state.tracked.length === 1 ? ' table' : ' tables') + (state.skipped.length ? ', ' + state.skipped.length + ' skipped' : '');
  const all = $('#all').checked;
  const sig = JSON.stringify([all, selected, state.entries.map(e => [e.seq, e.undone, e.lost])]);
  if (sig === lastSig) return;
  lastSig = sig;
  const changed = e => e.counts.ins + e.counts.upd + e.counts.del > 0;
  const html = state.entries.slice().reverse().map(e => {
    if (e.kind === 'rewind') return '<li class="mark">Rewound to ' + (e.target ? '#' + e.target : 'the start') + '</li>';
    if (!all && !changed(e) && e.seq !== selected) return '';
    const tag = e.lost ? '<span class="chip">Dropped</span>' : '';
    const what = e.kind === 'external'
      ? '<span class="what"><span class="method">Background' + tag + '</span><span class="path">Writes outside a request</span></span>'
      : '<span class="what"><span class="method">' + esc(e.method) + tag + '</span><span class="path m">' + esc(e.path) + '</span></span>';
    return '<li><button type="button" class="row' + (e.undone || e.lost ? ' is-undone' : '') + '" data-seq="' + e.seq + '" aria-current="' + (e.seq === selected) + '">' +
      '<span class="seq m">#' + e.seq + '</span>' + what + counts(e.counts) + '</button></li>';
  }).join('');
  $('#rows').innerHTML = html || '<li class="empty"><strong>No requests yet</strong>Send one through ' + esc(location.origin) + ' instead of your app’s own port, and it shows up here.</li>';
}

async function pick(seq) {
  selected = seq; lastSig = ''; history.replaceState(null, '', '#' + seq); await load();
  const e = state.entries.find(x => x.seq === seq);
  if (!e) return;
  const d = $('#detail');
  const slow = setTimeout(() => { d.setAttribute('aria-busy', 'true'); d.innerHTML = '<p class="note">Loading the rows this request changed…</p>'; }, 150);
  let list = [];
  if (!e.lost) try {
    const r = await fetch('/__rewindb/api/entries/' + seq + '/changes');
    if (!r.ok) throw new Error((await r.json()).error || r.statusText);
    list = await r.json();
  } catch (err) {
    clearTimeout(slow);
    d.removeAttribute('aria-busy');
    d.innerHTML = '<p class="note"><strong>Couldn’t load this request’s changes</strong>' + esc(err.message) + '</p><button type="button" class="btn" id="retry">Try again</button>';
    $('#retry').onclick = () => pick(seq);
    return;
  }
  clearTimeout(slow);
  d.removeAttribute('aria-busy');
  const external = e.kind === 'external';
  const title = external ? 'Writes outside a request' : esc(e.method + ' ' + e.path);
  let html = '<header class="d-head"><h2>' + title + '</h2><dl class="d-facts">' +
    '<div><dt>Request</dt><dd class="m">#' + e.seq + '</dd></div>' +
    (external ? '<div><dt>From</dt><dd>Jobs, seeders or a DB tool</dd></div>' :
      '<div><dt>Status</dt><dd class="m ' + statusClass(e.status) + '">' + e.status + '</dd></div><div><dt>Took</dt><dd class="m">' + e.ms + ' ms</dd></div>') +
    '<div><dt>At</dt><dd class="m">' + new Date(e.at).toTimeString().slice(0, 8) + '</dd></div>' +
    (e.lost ? '<div><dt>State</dt><dd><span class="chip">Dropped</span></dd></div>' : e.undone ? '<div><dt>State</dt><dd><span class="chip chip--person">Rewound</span></dd></div>' : '') +
    '</dl></header>';
  html += '<div class="actions"><button type="button" class="btn btn--primary" id="rw"' + (e.undone || e.lost ? ' disabled' : '') + '>Rewind to here</button>' +
    '<button type="button" class="btn" id="rp"' + (e.replayable ? '' : ' disabled') + '>Replay request</button>' +
    '<span class="hint">' + (e.lost ? 'Recorded before the tables were dropped, so it can\u2019t be rewound to.' : !e.undone ? 'Rewinding undoes every change after this request.' : e.replayable ? 'Already rewound. Replay it to run it again.' : 'Already rewound, and it can no longer be replayed.') + '</span></div>';
  if (e.lost) html += '<p class="note"><strong>Rows not available</strong>The tables were dropped and recreated after this request, and its recorded rows went with them.</p>';
  else if (!list.length) html += '<p class="note"><strong>No rows changed</strong>This request read the database without writing to it.</p>';
  else html += '<div class="diffs">' + list.map(c => {
    const o = c.old ? JSON.parse(c.old) : {}, n = c.new ? JSON.parse(c.new) : {};
    const keys = [...new Set([...Object.keys(o), ...Object.keys(n)])];
    const op = c.op === 'INSERT' ? 'Inserted' : c.op === 'DELETE' ? 'Deleted' : 'Updated';
    const cap = '<caption><span class="op">' + op + '</span> <span class="m">' + esc(c.tbl) + '</span>, rowid <span class="m">' + (c.ridOld ?? c.ridNew) + '</span>' + (c.undone ? ' <span class="chip chip--person">Rewound</span>' : '') + '</caption>';
    let rows;
    if (c.op === 'UPDATE') {
      rows = '<thead><tr><th scope="col" class="gut"><span class="visually-hidden">Change</span></th><th scope="col">Column</th><th scope="col">Before</th><th scope="col">After</th></tr></thead><tbody>' +
        keys.filter(k => JSON.stringify(o[k]) !== JSON.stringify(n[k])).map(k => '<tr><td class="gut">~</td><th scope="row">' + esc(k) + '</th>' + cell(o[k], 'was') + cell(n[k], 'now') + '</tr>').join('') + '</tbody>';
    } else {
      const plus = c.op === 'INSERT', src = plus ? n : o;
      rows = '<thead><tr><th scope="col" class="gut"><span class="visually-hidden">Change</span></th><th scope="col">Column</th><th scope="col">' + (plus ? 'Value' : 'Value before') + '</th></tr></thead><tbody>' +
        keys.map(k => '<tr class="' + (plus ? 'row--plus' : 'row--minus') + '"><td class="gut">' + (plus ? '+' : '−') + '</td><th scope="row">' + esc(k) + '</th>' + cell(src[k]) + '</tr>').join('') + '</tbody>';
    }
    return '<section class="change' + (c.undone ? ' is-undone' : '') + '"><table class="diff">' + cap + rows + '</table></section>';
  }).join('') + '</div>';
  d.innerHTML = html;
  $('#rw').onclick = () => rewind(seq);
  $('#rp').onclick = async () => {
    const b = $('#rp');
    b.setAttribute('aria-busy', 'true');
    try { const r = await post('/__rewindb/api/replay/' + seq); toast('Replayed. Your app answered HTTP ' + r.status + '.'); lastSig = ''; load(); }
    catch (err) { toast(err.message, true); }
    finally { b.removeAttribute('aria-busy'); }
  };
  if (matchMedia('(max-width: 60rem)').matches) d.scrollIntoView({ block: 'start' });
}

async function rewind(seq) {
  const what = seq ? 'the moment right after #' + seq : 'the moment rewindb started';
  if (!confirm('Rewind the database to ' + what + '? Every later change is undone.')) return;
  try {
    const r = await post('/__rewindb/api/rewind/' + seq);
    toast('Rewound. ' + r.undone + (r.undone === 1 ? ' change' : ' changes') + ' undone.');
    lastSig = '';
    if (selected) pick(selected); else load();
  } catch (err) { toast(err.message, true); }
}

$('#rows').addEventListener('click', ev => { const b = ev.target.closest('.row'); if (b) pick(Number(b.dataset.seq)); });
$('#all').onchange = () => { lastSig = ''; load(); };
$('#toStart').onclick = () => rewind(0);
const fromUrl = Number(location.hash.slice(1));
if (fromUrl) pick(fromUrl); else load();
addEventListener('hashchange', () => { const n = Number(location.hash.slice(1)); if (n && n !== selected) pick(n); });
setInterval(load, 1000);
</script>
</body>
</html>`;
