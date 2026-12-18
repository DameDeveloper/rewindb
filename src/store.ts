import { DatabaseSync } from 'node:sqlite';

export type Op = 'INSERT' | 'UPDATE' | 'DELETE';

export interface Change {
  id: number;
  tbl: string;
  op: Op;
  ridOld: number | null;
  ridNew: number | null;
  old: string | null;
  new: string | null;
  undone: number;
}

export interface Counts { ins: number; upd: number; del: number; tables: string[] }

interface LogRow { id: number; tbl: string; op: Op; rid_old: number | null; rid_new: number | null; old: string | null; new: string | null; undone: number }

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const path = (col: string) => lit(`$."${col}"`);

export class Store {
  readonly db: DatabaseSync;
  readonly tracked: string[] = [];
  readonly skipped: { name: string; why: string }[] = [];
  private schemaVersion = -1;
  /** Bumped when our log was found dropped (e.g. migrate:fresh) and had to be recreated. */
  resets = 0;

  constructor(file: string) {
    // FKs off on our connection: undo replays logged rows in reverse, so cascades must not fire twice.
    this.db = new DatabaseSync(file, { enableForeignKeyConstraints: false });
    this.db.exec('PRAGMA busy_timeout = 5000');
  }

  /** Create log tables and triggers. Clears any log left by a crashed run. */
  install(): void {
    this.db.exec(`
      DROP TABLE IF EXISTS _rewindb_log;
      DROP TABLE IF EXISTS _rewindb_state;`);
    this.syncTriggers();
  }

  /** Our own tables, created if missing: install, or a migration that dropped every table. */
  private ensureTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS _rewindb_log(id INTEGER PRIMARY KEY, tbl TEXT NOT NULL, op TEXT NOT NULL,
        rid_old INTEGER, rid_new INTEGER, old TEXT, new TEXT, undone INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS _rewindb_state(paused INTEGER NOT NULL);
      INSERT INTO _rewindb_state SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM _rewindb_state);`);
  }

  /** Re-create triggers when the schema changed (e.g. a migration ran). Cheap no-op otherwise. */
  syncTriggers(): boolean {
    const v = this.version();
    if (v === this.schemaVersion) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const hadLog = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = '_rewindb_log'").get();
      if (!hadLog && this.schemaVersion !== -1) this.resets++;
      this.ensureTables();
      this.dropTriggers();
      this.tracked.length = 0;
      this.skipped.length = 0;
      const tables = this.db.prepare("PRAGMA main.table_list").all() as { name: string; type: string; wr: number }[];
      for (const t of tables) {
        if (t.type !== 'table' || t.name.startsWith('sqlite_') || t.name.startsWith('_rewindb_')) continue;
        if (t.wr) { this.skipped.push({ name: t.name, why: 'WITHOUT ROWID' }); continue; }
        const cols = this.columns(t.name);
        const obj = (ref: 'NEW' | 'OLD') => `json_object(${cols.map(c =>
          `${lit(c)}, CASE WHEN typeof(${ref}.${q(c)})='blob' THEN json_object('$blob', hex(${ref}.${q(c)})) ELSE ${ref}.${q(c)} END`).join(', ')})`;
        const when = 'WHEN (SELECT paused FROM _rewindb_state) = 0';
        const ins = `INSERT INTO _rewindb_log(tbl, op, rid_old, rid_new, old, new) VALUES (${lit(t.name)}`;
        this.db.exec(`
          CREATE TRIGGER ${q('_rewindb_i_' + t.name)} AFTER INSERT ON ${q(t.name)} ${when}
          BEGIN ${ins}, 'INSERT', NULL, NEW.rowid, NULL, ${obj('NEW')}); END;
          CREATE TRIGGER ${q('_rewindb_u_' + t.name)} AFTER UPDATE ON ${q(t.name)} ${when}
          BEGIN ${ins}, 'UPDATE', OLD.rowid, NEW.rowid, ${obj('OLD')}, ${obj('NEW')}); END;
          CREATE TRIGGER ${q('_rewindb_d_' + t.name)} AFTER DELETE ON ${q(t.name)} ${when}
          BEGIN ${ins}, 'DELETE', OLD.rowid, NULL, ${obj('OLD')}, NULL); END;`);
        this.tracked.push(t.name);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.schemaVersion = this.version();
    return true;
  }

  /** Remove everything rewindb added to the database. */
  uninstall(): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.dropTriggers();
      this.db.exec('DROP TABLE IF EXISTS _rewindb_log; DROP TABLE IF EXISTS _rewindb_state;');
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  maxId(): number {
    return (this.db.prepare('SELECT coalesce(max(id), 0) AS m FROM _rewindb_log').get() as { m: number }).m;
  }

  changes(from: number, to: number): Change[] {
    const rows = this.db.prepare('SELECT * FROM _rewindb_log WHERE id > ? AND id <= ? ORDER BY id').all(from, to) as unknown as LogRow[];
    return rows.map(r => ({ id: r.id, tbl: r.tbl, op: r.op, ridOld: r.rid_old, ridNew: r.rid_new, old: r.old, new: r.new, undone: r.undone }));
  }

  counts(from: number, to: number): Counts {
    const rows = this.db.prepare('SELECT op, tbl, count(*) AS n FROM _rewindb_log WHERE id > ? AND id <= ? GROUP BY op, tbl').all(from, to) as { op: Op; tbl: string; n: number }[];
    const c: Counts = { ins: 0, upd: 0, del: 0, tables: [] };
    for (const r of rows) {
      if (r.op === 'INSERT') c.ins += r.n; else if (r.op === 'UPDATE') c.upd += r.n; else c.del += r.n;
      if (!c.tables.includes(r.tbl)) c.tables.push(r.tbl);
    }
    return c;
  }

  /** Undo every live change with id > target, newest first, in one transaction. Returns how many rows were undone. */
  rewind(target: number): number {
    const rows = this.db.prepare('SELECT * FROM _rewindb_log WHERE id > ? AND undone = 0 ORDER BY id DESC').all(target) as unknown as LogRow[];
    if (!rows.length) return 0;
    const colsCache = new Map<string, string[]>();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('UPDATE _rewindb_state SET paused = 1');
      for (const r of rows) {
        let cols = colsCache.get(r.tbl);
        if (!cols) { cols = this.columns(r.tbl); colsCache.set(r.tbl, cols); }
        const val = (c: string) => `CASE json_type(:j, ${path(c)}) WHEN 'object' THEN unhex(json_extract(:j, ${lit(`$."${c}"."$blob"`)})) ELSE json_extract(:j, ${path(c)}) END`;
        const t = q(r.tbl);
        if (r.op === 'INSERT') {
          this.db.prepare(`DELETE FROM ${t} WHERE rowid = :rid`).run({ rid: r.rid_new });
        } else if (r.op === 'DELETE') {
          this.db.prepare(`INSERT INTO ${t}(rowid, ${cols.map(q).join(', ')}) VALUES (:rid, ${cols.map(val).join(', ')})`)
            .run({ rid: r.rid_old, j: r.old });
        } else {
          this.db.prepare(`UPDATE ${t} SET rowid = :rid, ${cols.map(c => `${q(c)} = ${val(c)}`).join(', ')} WHERE rowid = :cur`)
            .run({ rid: r.rid_old, cur: r.rid_new, j: r.old });
        }
      }
      const broken = this.db.prepare('PRAGMA foreign_key_check').all();
      if (broken.length) throw new RewindError(`rewinding would break ${broken.length} foreign key reference(s); nothing was changed`);
      this.db.prepare('UPDATE _rewindb_log SET undone = 1 WHERE id > ? AND undone = 0').run(target);
      this.db.exec('UPDATE _rewindb_state SET paused = 0');
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return rows.length;
  }

  close(): void {
    this.db.close();
  }

  private columns(table: string): string[] {
    const cols = this.db.prepare(`PRAGMA main.table_xinfo(${q(table)})`).all() as { name: string; hidden: number }[];
    return cols.filter(c => c.hidden === 0).map(c => c.name);
  }

  private dropTriggers(): void {
    const names = this.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE '\\_rewindb\\_%' ESCAPE '\\'").all() as { name: string }[];
    for (const { name } of names) this.db.exec(`DROP TRIGGER IF EXISTS ${q(name)}`);
  }

  private version(): number {
    return (this.db.prepare('PRAGMA schema_version').get() as { schema_version: number }).schema_version;
  }
}

export class RewindError extends Error {}
