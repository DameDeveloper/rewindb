import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../dist/store.js';
import { Proxy } from '../dist/proxy.js';

// A tiny app: POST /add inserts a row, /slow?ms=N answers after N ms (300 by default). Its own connection, like a real app.
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'rewindb-proxy-'));
  const file = join(dir, 'app.sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE todos(id INTEGER PRIMARY KEY, title TEXT)');
  const app = http.createServer((req, res) => {
    if (req.url.startsWith('/slow')) return setTimeout(() => res.end('late'), Number(new URL(req.url, 'http://x').searchParams.get('ms') ?? 300));
    try {
      db.prepare('INSERT INTO todos(title) VALUES (?)').run('x');
      res.end('ok');
    } catch (e) {
      res.writeHead(500).end(e.message);
    }
  });
  await new Promise(r => app.listen(0, '127.0.0.1', r));
  const store = new Store(file);
  store.install();
  const proxy = new Proxy(store, new URL(`http://127.0.0.1:${app.address().port}`), 'test', { entry() {}, rewound() {}, appDown() {} });
  const port = await proxy.listen(0);
  const send = (path, opts = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: opts.headers }, res => {
      let body = '';
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    r.on('error', reject);
    r.end(opts.body);
  });
  const done = async () => {
    await proxy.close();
    app.close();
    store.uninstall();
    store.db.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { db, proxy, port, send, done };
}

test('a client that hangs up mid-request does not freeze the queue', async () => {
  const { port, send, done } = await setup();
  const r = http.request({ host: '127.0.0.1', port, path: '/slow' });
  r.on('error', () => {});
  r.end();
  await new Promise(res => setTimeout(res, 50));
  r.destroy();
  const next = await Promise.race([send('/add', { method: 'POST' }), new Promise(res => setTimeout(() => res('timeout'), 2000))]);
  assert.notEqual(next, 'timeout');
  assert.equal(next.status, 200);
  await done();
});

test('dropping every table (migrate:fresh) does not break the app, and old entries are marked lost', async () => {
  const { db, proxy, send, done } = await setup();
  await send('/add', { method: 'POST' });
  db.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE todos; DROP TABLE _rewindb_log; DROP TABLE _rewindb_state;
    CREATE TABLE todos(id INTEGER PRIMARY KEY, title TEXT);`);
  const after = await send('/add', { method: 'POST' });
  assert.equal(after.status, 200, after.body);
  const reqs = proxy.entries.filter(e => e.kind === 'request');
  assert.equal(reqs[0].lost, true);
  assert.equal(reqs[0].undone, false);
  assert.equal((await send(`/__rewindb/api/entries/${reqs[0].seq}/changes`, { headers: { host: 'localhost' } })).status, 410);
  assert.equal(reqs[1].counts.ins, 1);
  await assert.rejects(proxy.rewind(reqs[0].seq), /before the tables were dropped/);
  assert.equal(await proxy.rewind(0), 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM todos').get().n, 0);
  await done();
});

test('the timeline API answers only to loopback host names', async () => {
  const { send, done } = await setup();
  assert.equal((await send('/__rewindb/api/state', { headers: { host: 'evil.example:4000' } })).status, 403);
  assert.equal((await send('/__rewindb/api/state', { headers: { host: 'localhost:4000' } })).status, 200);
  assert.equal((await send('/__rewindb', { headers: { host: '127.0.0.1:4000' } })).status, 200);
  assert.equal((await send('/__rewindb', { headers: { host: 'myapp.localhost:4000' } })).status, 200);
  assert.equal((await send('/__rewindb', { headers: { host: 'localhost.evil.example' } })).status, 403);
  await done();
});

test('the timeline answers while a slow request is still running', async () => {
  const { send, done } = await setup();
  const slow = send('/slow?ms=2000');
  await new Promise(res => setTimeout(res, 50));
  const first = await Promise.race([send('/__rewindb/api/state', { headers: { host: 'localhost' } }), slow.then(() => 'slow')]);
  assert.notEqual(first, 'slow', 'state waited for the slow request');
  assert.equal(first.status, 200);
  await slow;
  await done();
});

test('replay bodies stop at 50 MB in total, oldest dropped first', async () => {
  const { proxy, send, done } = await setup();
  const mb = Buffer.alloc(1024 * 1024, 97);
  for (let i = 0; i < 51; i++) await send('/add', { method: 'POST', body: mb });
  const reqs = proxy.entries.filter(e => e.kind === 'request');
  assert.equal(proxy.hasReplay(reqs[0].seq), false);
  assert.equal(proxy.hasReplay(reqs[50].seq), true);
  assert.equal(reqs.filter(e => proxy.hasReplay(e.seq)).length, 50);
  await done();
});

test('a reset is noticed even when nothing had been logged yet', async () => {
  const { db, proxy, send, done } = await setup();
  await send('/slow?ms=1');
  db.exec('DROP TABLE todos; DROP TABLE _rewindb_log; DROP TABLE _rewindb_state; CREATE TABLE todos(id INTEGER PRIMARY KEY, title TEXT);');
  await send('/add', { method: 'POST' });
  const reqs = proxy.entries.filter(e => e.kind === 'request');
  assert.equal(reqs[0].lost, true);
  assert.equal(reqs[1].lost, undefined);
  await assert.rejects(proxy.rewind(reqs[0].seq), /before the tables were dropped/);
  await done();
});
