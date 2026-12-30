import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SqlAdapter, SqlParam, SqlRunResult, SqlStatement } from './adapter.js';

export class NodeSqliteAdapter implements SqlAdapter {
  readonly dialect = 'node-sqlite' as const;
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    if (filePath !== ':memory:') {
      mkdirSync(dirname(filePath), { recursive: true });
    }
    this.db = new DatabaseSync(filePath);
    if (filePath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA recursive_triggers = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  async all<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const rows = stmt.all(...params);
    return rows.map((r) => ({ ...(r as Record<string, unknown>) })) as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    const stmt = this.db.prepare(sql);
    const row = stmt.get(...params);
    return row ? ({ ...(row as Record<string, unknown>) } as T) : null;
  }

  async run(sql: string, params: SqlParam[] = []): Promise<SqlRunResult> {
    const stmt = this.db.prepare(sql);
    const res = stmt.run(...params);
    return {
      changes: Number(res.changes ?? 0),
      lastInsertRowid: Number(res.lastInsertRowid ?? 0),
    };
  }

  async batch(statements: SqlStatement[]): Promise<SqlRunResult[]> {
    if (statements.length === 0) return [];
    const results: SqlRunResult[] = [];
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      for (const s of statements) {
        const stmt = this.db.prepare(s.sql);
        const res = stmt.run(...(s.params ?? []));
        results.push({
          changes: Number(res.changes ?? 0),
          lastInsertRowid: Number(res.lastInsertRowid ?? 0),
        });
      }
      this.db.exec('COMMIT;');
      return results;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
