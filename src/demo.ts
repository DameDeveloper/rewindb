import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

/** A tiny todo API with a deliberate bug: POST /todos/cleanup deletes every todo, not just the done ones. */
export function startDemoApp(file: string): Promise<{ port: number; close(): void }> {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS todos(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
    INSERT OR IGNORE INTO users VALUES (1, 'ada'), (2, 'linus');
    INSERT OR IGNORE INTO todos VALUES (1, 1, 'Write the parser', 0), (2, 2, 'Review PR #42', 0), (3, 1, 'Ship v0.1', 0);`);

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      try {
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const url = req.url ?? '/';
        const id = Number(url.split('/')[2]);
        if (req.method === 'GET' && url === '/todos') {
          return send(200, db.prepare('SELECT todos.id, title, done, users.name AS owner FROM todos JOIN users ON users.id = user_id ORDER BY todos.id').all());
        }
        if (req.method === 'POST' && url === '/todos') {
          const r = db.prepare('INSERT INTO todos(user_id, title) VALUES (?, ?)').run(Number(body.user_id ?? 1), String(body.title ?? 'untitled'));
          return send(201, { id: Number(r.lastInsertRowid) });
        }
        if (req.method === 'PATCH' && url.startsWith('/todos/')) {
          db.prepare('UPDATE todos SET done = ? WHERE id = ?').run(body.done ? 1 : 0, id);
          return send(200, { ok: true });
        }
        if (req.method === 'POST' && url === '/todos/cleanup') {
          // The bug: forgot "WHERE done = 1".
          const r = db.prepare('DELETE FROM todos').run();
          return send(200, { deleted: Number(r.changes) });
        }
        if (req.method === 'DELETE' && url.startsWith('/users/')) {
          db.prepare('DELETE FROM users WHERE id = ?').run(id);
          return send(204, null);
        }
        send(404, { error: 'not found' });
      } catch (e) {
        send(400, { error: (e as Error).message });
      }
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: (server.address() as AddressInfo).port,
      close: () => { server.close(); db.close(); },
    }));
  });
}

export interface Step { method: string; path: string; body?: unknown; note?: string }

export const SCRIPT: Step[] = [
  { method: 'GET', path: '/todos' },
  { method: 'POST', path: '/todos', body: { title: 'Record the demo GIF', user_id: 2 } },
  { method: 'PATCH', path: '/todos/1', body: { done: true } },
  { method: 'POST', path: '/todos/cleanup', note: 'meant to delete done todos… deleted all of them' },
];
