import { existsSync, mkdtempSync, openSync, readSync, closeSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs, styleText } from 'node:util';
import { Store } from './store.js';
import { Proxy, type Entry } from './proxy.js';
import { startDemoApp, SCRIPT } from './demo.js';

const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
type Fmt = Parameters<typeof styleText>[0];
const c = (fmt: Fmt, s: string) => (COLOR ? styleText(fmt, s) : s);
const out = (s = ""): void => { process.stdout.write(s + "\n"); };

class CliError extends Error {
  constructor(message: string, readonly hints: string[] = []) { super(message); }
}

const HELP = `
  ${c('bold', '⏪ rewindb')} ${c('dim', VERSION)}  Ctrl+Z for your dev database.

  ${c('bold', 'Usage')}
    npx rewindb                       auto-detect the SQLite file, proxy :4000 → :3000
    npx rewindb --db ./dev.sqlite --to 8000 --port 4000
    npx rewindb --demo                try it on a built-in todo API
    npx rewindb clean --db ./dev.sqlite   remove triggers left by a crashed run

  ${c('bold', 'Options')}
    --db <file>     SQLite file your app uses (auto-detected if omitted)
    --to <port|url> where your app listens (default 3000)
    --port <port>   where rewindb listens (default 4000)
    --demo          run the demo
    -h, --help      show this help
    -v, --version   show the version
`;

const KNOWN_DBS = [
  'database/database.sqlite', // Laravel
  'storage/development.sqlite3', // Rails 8
  'db/development.sqlite3', // Rails < 8
  'db.sqlite3', // Django
  'prisma/dev.db', // Prisma
  'dev.db', 'dev.sqlite', 'data.db', 'database.sqlite',
];

function isSqlite(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (statSync(file).size === 0) return true; // Laravel ships an empty database.sqlite
    const fd = openSync(file, 'r');
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, 16, 0);
    closeSync(fd);
    return head.toString('latin1') === 'SQLite format 3\0';
  } catch {
    return false;
  }
}

/** The path relative to cwd, or the absolute path when the file is outside it. */
function shown(cwd: string, file: string): string {
  const rel = relative(cwd, file);
  return !rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) ? file : rel;
}

function findDb(cwd: string): string {
  const top = readdirSync(cwd).filter(f => /\.(sqlite3?|db)$/i.test(f));
  const found = [...new Set([...KNOWN_DBS, ...top])].map(f => resolve(cwd, f)).filter(isSqlite);
  if (found.length === 1) return found[0];
  if (!found.length) throw new CliError('No SQLite database found in this folder.', [
    `Looked for ${KNOWN_DBS.slice(0, 5).join(', ')} and *.sqlite / *.db.`,
    'Point at it:  npx rewindb --db ./path/to/app.sqlite',
    'Or try the demo:  npx rewindb --demo',
  ]);
  throw new CliError('Found more than one SQLite database.', [
    ...found.map(f => '• ' + relative(cwd, f)),
    'Pick one:  npx rewindb --db <file>',
  ]);
}

function parseTarget(v: string): URL {
  const url = new URL(/^\d+$/.test(v) ? `http://127.0.0.1:${v}` : v.includes('://') ? v : `http://${v}`);
  if (url.protocol !== 'http:') throw new CliError(`--to must be an http:// address (got ${v}).`, ['rewindb runs next to your dev server, which speaks plain http.']);
  return url;
}

function parsePort(v: string): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new CliError(`--port must be a port number (got ${v}).`);
  return n;
}

function reachable(url: URL): Promise<boolean> {
  return new Promise(done => {
    const s = net.connect(Number(url.port) || 80, url.hostname);
    s.setTimeout(500);
    s.once('connect', () => { s.destroy(); done(true); });
    s.once('timeout', () => { s.destroy(); done(false); });
    s.once('error', () => done(false));
  });
}

function statusColor(s: number): Fmt {
  return s >= 500 || s === 0 ? 'red' : s >= 400 ? 'yellow' : s >= 300 ? 'cyan' : 'green';
}

function counts(e: Entry): string {
  const parts = [e.counts.ins ? c('green', `+${e.counts.ins}`) : '', e.counts.upd ? c('yellow', `~${e.counts.upd}`) : '', e.counts.del ? c('red', `−${e.counts.del}`) : ''].filter(Boolean);
  return parts.length ? parts.join(' ') + '  ' + c('dim', e.counts.tables.join(', ')) : c('dim', 'no changes');
}

function printEntry(e: Entry): void {
  const time = c('dim', new Date(e.at).toLocaleTimeString('en-GB'));
  const seq = c('dim', `#${String(e.seq).padEnd(3)}`);
  if (e.kind === 'external') return out(`  ${time} ${seq} ${c('magenta', 'BG     ')} ${'changes outside a request'.padEnd(34)} ${counts(e)}`);
  const changed = e.counts.ins + e.counts.upd + e.counts.del > 0;
  const path = e.path.length > 34 ? e.path.slice(0, 33) + '…' : e.path.padEnd(34);
  const line = `${e.method.padEnd(7)} ${path} ${c(statusColor(e.status), String(e.status))} ${c('dim', `${e.ms}ms`.padStart(6))}  ${counts(e)}`;
  out(`  ${time} ${seq} ${changed ? c('bold', line.slice(0, 8)) + line.slice(8) : c('dim', line)}`);
}

function request(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
  const data = body === undefined ? '' : JSON.stringify(body);
  return new Promise((ok, fail) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, res => {
      let raw = '';
      res.on('data', d => (raw += d));
      res.on('end', () => ok({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : null }));
    });
    r.on('error', fail);
    r.end(data);
  });
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function runDemo(proxy: Proxy, port: number): Promise<void> {
  out(c('dim', '  ▶ demo: a todo API with a bug in it. Watch what each request does to SQLite.\n'));
  await sleep(600);
  let good = 0;
  for (const step of SCRIPT) {
    await request(port, step.method, step.path, step.body);
    if (step.note) out(c('red', `\n  ✗ ${step.method} ${step.path}: ${step.note}.`));
    else good = proxy.entries.at(-1)!.seq;
    await sleep(700);
  }
  await sleep(500);
  await proxy.rewind(good);
  const list = (await request(port, 'GET', '/todos')).json as unknown[];
  out(c('green', `  ✓ GET /todos → all ${list.length} todos are back, including the one added in #2.\n`));
  out(`  Your turn: open ${c('cyan', `http://localhost:${port}/__rewindb`)}, replay ${c('bold', 'POST /todos/cleanup')}, then rewind it.`);
  out(c('dim', `  Or:  curl -X POST localhost:${port}/todos -d '{"title":"hi"}'   ·   Ctrl+C to quit\n`));
}

export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: 'string' }, to: { type: 'string' }, port: { type: 'string' },
      demo: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    },
  });
  if (values.help) return out(HELP);
  if (values.version) return out(VERSION);
  const cwd = process.cwd();

  if (positionals[0] === 'clean') {
    const db = values.db ? resolve(values.db) : findDb(cwd);
    const store = new Store(db);
    store.uninstall();
    store.close();
    return out(`  ${c('green', '✓')} removed rewindb triggers and tables from ${shown(cwd, db)}`);
  }
  if (positionals.length) throw new CliError(`Unknown command "${positionals[0]}".`, ['Run  npx rewindb --help']);

  let db: string;
  let target: URL;
  let demo: { close(): void; dir: string } | undefined;
  if (values.demo) {
    const dir = mkdtempSync(join(tmpdir(), 'rewindb-demo-'));
    db = join(dir, 'todos.sqlite');
    const app = await startDemoApp(db);
    demo = { close: app.close, dir };
    target = new URL(`http://127.0.0.1:${app.port}`);
  } else {
    db = values.db ? resolve(values.db) : findDb(cwd);
    if (!existsSync(db)) throw new CliError(`Database file not found: ${values.db}`, ['Check the path, or run from your project folder.']);
    if (!isSqlite(db)) throw new CliError(`${values.db ?? db} is not a SQLite database.`);
    target = parseTarget(values.to ?? '3000');
  }
  const port = parsePort(values.port ?? '4000');

  const store = new Store(db);
  store.install();
  let lastDown = 0;
  const proxy = new Proxy(store, target, demo ? 'demo: todos.sqlite' : shown(cwd, db), {
    entry: printEntry,
    rewound: (e, n) => out(`  ${c('dim', new Date(e.at).toLocaleTimeString('en-GB'))} ${c('dim', `#${String(e.seq).padEnd(3)}`)} ${c('cyan', `⏪ rewound to ${e.target ? '#' + e.target : 'start'} · ${n} change${n === 1 ? '' : 's'} undone`)}`),
    appDown: (t, err) => {
      if (Date.now() - lastDown < 5000) return;
      lastDown = Date.now();
      out(c('red', `  ✗ can't reach your app at ${t.origin} (${(err as NodeJS.ErrnoException).code ?? err.message}). Is it running?`));
    },
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await proxy.close();
    try {
      store.uninstall();
      store.close();
      out(`\n  ${c('green', '✓')} removed rewindb triggers from ${demo ? 'the demo database' : shown(cwd, db)}. Bye.`);
    } catch (e) {
      out(c('red', `\n  ✗ couldn't remove triggers: ${(e as Error).message}`));
      out(`    Run  npx rewindb clean --db ${shown(cwd, db)}`);
    }
    if (demo) { demo.close(); rmSync(demo.dir, { recursive: true, force: true }); }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);

  let bound: number;
  try {
    bound = await proxy.listen(port);
  } catch (e) {
    store.uninstall();
    store.close();
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new CliError(`Port ${port} is already in use.`, [`Pick another:  npx rewindb --port ${port + 1}`]);
    throw e;
  }

  out(`\n  ${c('bold', '⏪ rewindb')} ${c('dim', VERSION)}\n`);
  out(`  ${c('dim', '➜')} App       ${c('cyan', `http://localhost:${bound}`)}  ${c('dim', `→ ${target.origin}`)}`);
  out(`  ${c('dim', '➜')} Timeline  ${c('cyan', `http://localhost:${bound}/__rewindb`)}`);
  const skipped = store.skipped.length ? c('yellow', `  (skipped: ${store.skipped.map(s => `${s.name} ${s.why}`).join(', ')})`) : '';
  out(`  ${c('dim', '➜')} Database  ${demo ? 'demo todos.sqlite' : shown(cwd, db)} ${c('dim', `· tracking ${store.tracked.length} table${store.tracked.length === 1 ? '' : 's'}`)}${skipped}\n`);
  if (!store.tracked.length) out(c('yellow', '  ! No tables yet. Run your migrations; rewindb picks new tables up on the next request.\n'));
  if (!demo && !(await reachable(target))) out(c('yellow', `  ! Nothing is listening on ${target.origin} yet. Start your app (or pass --to <port>).\n`));

  if (demo) await runDemo(proxy, bound);
}

export async function run(): Promise<void> {
  try {
    await main(process.argv.slice(2));
  } catch (e) {
    if (e instanceof CliError) {
      out(`\n  ${c('red', '✗')} ${c('bold', e.message)}`);
      for (const h of e.hints) out(`    ${h}`);
      out();
    } else {
      const msg = (e as Error).message ?? String(e);
      out(`\n  ${c('red', '✗')} ${c('bold', msg)}`);
      if (/database is locked|SQLITE_BUSY/i.test(msg)) out('    Another process holds a write lock. Stop long-running writers and retry.');
      if (/not a database|malformed/i.test(msg)) out('    That file is not a readable SQLite database.');
      out();
    }
    process.exit(1);
  }
}
