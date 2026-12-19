<div align="center">

# ⏪ rewindb

**Ctrl+Z for your dev database.**
See exactly what every API request changed in SQLite, and rewind to any request with one click.

[![npm](https://img.shields.io/npm/v/rewindb?color=7cc4ff)](https://www.npmjs.com/package/rewindb)
[![CI](https://github.com/DameDeveloper/rewindb/actions/workflows/ci.yml/badge.svg)](https://github.com/DameDeveloper/rewindb/actions/workflows/ci.yml)
[![node](https://img.shields.io/badge/node-%E2%89%A522.13-4ade80)](https://nodejs.org)
[![deps](https://img.shields.io/badge/dependencies-0-4ade80)](./package.json)
[![license](https://img.shields.io/badge/license-MIT-facc15)](./LICENSE)

**English** · [한국어](./README_KR.md)

![rewindb demo](./demo.gif)

```bash
npx rewindb --demo
```

</div>

---

## Why this exists

You hit an endpoint while debugging, and it trashes your local data. Now you re-seed, re-click through the signup flow, re-create the test order… just to try the same request again.

rewindb sits in front of your dev server and records which rows each request changed. When something goes wrong, you pick the last good request and rewind. Your data is back, and you can replay the broken request as many times as you like.

![The rewindb timeline: pick the cleanup request, see the rows it deleted, rewind to #3](./timeline.gif)

| | rewindb | `cp dev.sqlite backup` | re-seed / migrate:fresh | DB branching (Dolt, Neon) |
|---|---|---|---|---|
| Per request, automatic | ✅ | ❌ manual | ❌ | ❌ per branch |
| Shows which rows a request changed | ✅ | ❌ | ❌ | diff between branches |
| Works on your existing dev DB file | ✅ | ✅ | ✅ | ❌ different database |
| Keeps the data you built up by hand | ✅ | ✅ | ❌ | ✅ |
| Setup | one command | none | none | new database |

## Quick Start

```bash
# 1. Try it in 10 seconds on a built-in todo API with a bug in it
npx rewindb --demo

# 2. Use it on your app (it finds the SQLite file in common places)
npx rewindb --to 8000          # Laravel: php artisan serve
npx rewindb --to 3000          # Rails 8, Express, Hono…
npx rewindb --db ./prisma/dev.db --to 3000
```

Then send your requests to **`http://localhost:4000`** instead of your app's port, and open **`http://localhost:4000/__rewindb`**.

```
  ⏪ rewindb 0.1.0

  ➜ App       http://localhost:4000  → http://127.0.0.1:8000
  ➜ Timeline  http://localhost:4000/__rewindb
  ➜ Database  database/database.sqlite · tracking 12 tables

  09:27:09 #1   GET     /todos                  200   14ms  no changes
  09:27:09 #2   POST    /todos                  201   18ms  +1  todos
  09:27:10 #3   PATCH   /todos/1                200   21ms  ~1  todos
  09:27:11 #4   POST    /todos/cleanup          200   15ms  −4  todos
  09:27:12 #5   ⏪ rewound to #3 · 4 changes undone
```

Press `Ctrl+C` to stop. rewindb removes everything it added to your database.

## Features

- **Per-request timeline.** Every request through the proxy shows its method, path, status, time, and `+inserted ~updated −deleted` rows.
- **Row-level diffs.** Click a request to see each changed row, with old → new values.
- **Rewind to any point.** Undo everything after a request in one transaction. Cascaded deletes, foreign keys, BLOBs and rowid changes come back exactly.
- **Replay.** Send a recorded request again (same method, headers and body) to reproduce a bug against restored data.
- **Background writes are caught too.** Writes that land between requests (queue workers, a DB GUI, a seeder) show up as `BG` entries, so nothing is rewound silently. Writes that land *during* a request are counted with that request.
- **Migrations are picked up.** New tables and columns are tracked from the next request on.
- **Zero dependencies.** Built on Node's own `node:sqlite` and `node:http`. Nothing to compile, nothing to install.
- **Leaves no trace.** It adds three triggers per table and two `_rewindb_*` tables while running, and removes them when you quit. After a crash, run `npx rewindb clean`.

## How it works

```
browser / curl ──▶ rewindb :4000 ──▶ your app :8000 ──▶ dev.sqlite
                       │                                   ▲
                       └── reads the change log ◀── triggers write old/new rows
```

1. On start, rewindb adds `AFTER INSERT/UPDATE/DELETE` triggers to each table. They write the old and new row as JSON into `_rewindb_log`.
2. The proxy handles one request at a time and notes which log ids each request produced.
3. To rewind, it applies the inverse of each logged change, newest first, in a single transaction. Logging is paused while it does that. Then it runs `PRAGMA foreign_key_check` and rolls everything back if anything would break.

## Options

| Flag | Default | |
|---|---|---|
| `--db <file>` | auto-detect | Your SQLite file. Looks for `database/database.sqlite`, `storage/development.sqlite3`, `db/development.sqlite3`, `db.sqlite3`, `prisma/dev.db`, `*.sqlite`, `*.db` |
| `--to <port\|url>` | `3000` | Where your app listens |
| `--port <port>` | `4000` | Where rewindb listens (localhost only) |
| `--demo` | | Run the built-in demo |
| `clean` | | Remove triggers left by a crashed run |

## Limits (read before you rely on it)

- **Dev only.** It adds triggers to your database while it runs. Don't point it at production.
- **SQLite only**, for now. Postgres is the most requested next step.
- **One request at a time.** Requests are queued so each change is attributed correctly. WebSocket upgrades and `text/event-stream` requests skip the queue and aren't recorded; their writes show up as `BG`.
- **In-memory caches aren't rewound.** If your app caches rows, clear the cache after a rewind.
- **`WITHOUT ROWID` tables** and virtual tables are skipped, with a warning.
- **Rewind is not redo.** Rewound requests stay in the timeline, greyed out. Use Replay to run them again.
- **Don't rewind past a migration.** A rewind deletes the row in `migrations` / `schema_migrations` but leaves the new table, so the next migrate fails with "table already exists". Rewind to a request after the migration instead.
- **Migration tools can see rewindb's tables while it runs.** Rails' `db:migrate` would dump `_rewindb_log` / `_rewindb_state` into `schema.rb`: stop rewindb first, or add them to `ActiveRecord::SchemaDumper.ignore_tables`. Prisma's `migrate dev` may report drift for the same reason: stop rewindb before migrating.
- **If rewindb is killed** (not stopped with Ctrl+C), its triggers stay in the database. The next start replaces them, or run `npx rewindb clean`.
- Your app's SQLite needs the JSON functions, which are built in since SQLite 3.38 (2022).

## Contributing

Issues and PRs welcome. `npm test` builds and runs the self-check suite (Node's built-in test runner, no extra tools).

## License

MIT
