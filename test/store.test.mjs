import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../dist/store.js';

const SCHEMA = `
  CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, avatar BLOB);
  CREATE TABLE todos(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE,
    title TEXT, done INTEGER DEFAULT 0, score REAL);
  CREATE TABLE tags(name TEXT, note TEXT);
  CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID;
  INSERT INTO users VALUES (1, 'ada', x'00ff10'), (2, 'bob', NULL);
  INSERT INTO todos(user_id, title, score) VALUES (1, 'write', 1.5), (2, 'ship', NULL);
  INSERT INTO tags VALUES ('x', '{"json":"text"}');`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'rewindb-test-'));
  const file = join(dir, 'app.sqlite');
  // The "app" connection: separate from rewindb's, with foreign keys on, like a real app.
  const app = new DatabaseSync(file);
  app.exec(SCHEMA);
  const store = new Store(file);
  store.install();
  const dump = () => ['users', 'todos', 'tags'].map(t => app.prepare(`SELECT rowid AS _r, * FROM ${t} ORDER BY rowid`).all());
  const done = () => { store.close(); app.close(); rmSync(dir, { recursive: true, force: true }); };
  return { app, store, dump, done };
}

test('rewind to start restores every table exactly, including cascades, blobs and rowid changes', () => {
  const { app, store, dump, done } = setup();
  try {
    const before = dump();
    assert.deepEqual(store.skipped, [{ name: 'kv', why: 'WITHOUT ROWID' }]);
    app.exec(`
      INSERT INTO users VALUES (3, 'cy', x'beef');
      INSERT INTO todos(user_id, title) VALUES (3, 'new');
      UPDATE todos SET done = 1, score = 9.25 WHERE id = 1;
      UPDATE users SET id = 10, avatar = NULL WHERE id = 2;
      DELETE FROM users WHERE id = 1;
      UPDATE tags SET note = NULL;
      DELETE FROM tags;`);
    assert.notDeepEqual(dump(), before);
    const undone = store.rewind(0);
    assert.ok(undone > 0);
    assert.deepEqual(dump(), before);
    assert.equal(store.changes(0, store.maxId()).every(c => c.undone === 1), true, 'all marked undone');
    assert.equal(store.maxId(), store.changes(0, store.maxId()).length, 'rewind itself logged nothing');
  } finally { done(); }
});

test('rewind to a middle point keeps earlier changes', () => {
  const { app, store, dump, done } = setup();
  try {
    app.exec(`INSERT INTO todos(user_id, title) VALUES (1, 'keep me')`);
    const mark = store.maxId();
    const middle = dump();
    app.exec(`DELETE FROM todos; DELETE FROM users;`);
    store.rewind(mark);
    assert.deepEqual(dump(), middle);
    assert.deepEqual(store.counts(0, mark), { ins: 1, upd: 0, del: 0, tables: ['todos'] });
  } finally { done(); }
});

test('new tables after a migration get tracked, uninstall leaves no trace', () => {
  const { app, store, done } = setup();
  try {
    app.exec('CREATE TABLE notes(body TEXT)');
    assert.equal(store.syncTriggers(), true);
    assert.ok(store.tracked.includes('notes'));
    app.exec(`INSERT INTO notes VALUES ('hi')`);
    store.rewind(0);
    assert.equal(app.prepare('SELECT count(*) AS n FROM notes').get().n, 0);
    store.uninstall();
    const left = app.prepare(`SELECT name FROM sqlite_schema WHERE name LIKE '%rewindb%'`).all();
    assert.deepEqual(left, []);
  } finally { done(); }
});
