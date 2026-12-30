import type { SqlAdapter, SqlParam, SqlRunResult, SqlStatement } from './adapter.js';

export interface CloudflareD1PreparedStatement {
  bind(...values: unknown[]): CloudflareD1PreparedStatement;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta?: { changes?: number; last_row_id?: number } }>;
}

export interface CloudflareD1Database {
  prepare(query: string): CloudflareD1PreparedStatement;
  batch<T = unknown>(statements: CloudflareD1PreparedStatement[]): Promise<Array<{ meta?: { changes?: number; last_row_id?: number }; results?: T[] }>>;
  exec(query: string): Promise<unknown>;
}

/**
 * Cloudflare D1 adapter implementing the portable SqlAdapter contract.
 * Uses `env.DB.batch([...])` for atomic multi-statement writes (since D1 forbids interactive BEGIN).
 */
export class CloudflareD1Adapter implements SqlAdapter {
  readonly dialect = 'cloudflare-d1' as const;
  private readonly db: CloudflareD1Database;

  constructor(db: CloudflareD1Database) {
    this.db = db;
  }

  async all<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const res = await stmt.all<T>();
    return res.results ?? [];
  }

  async get<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const row = await stmt.first<T>();
    return row ?? null;
  }

  async run(sql: string, params: SqlParam[] = []): Promise<SqlRunResult> {
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const res = await stmt.run();
    return {
      changes: Number(res.meta?.changes ?? 0),
      lastInsertRowid: Number(res.meta?.last_row_id ?? 0),
    };
  }

  async batch(statements: SqlStatement[]): Promise<SqlRunResult[]> {
    if (statements.length === 0) return [];
    const prepared = statements.map((s) =>
      s.params && s.params.length > 0 ? this.db.prepare(s.sql).bind(...s.params) : this.db.prepare(s.sql)
    );
    const results = await this.db.batch(prepared);
    return results.map((r) => ({
      changes: Number(r.meta?.changes ?? 0),
      lastInsertRowid: Number(r.meta?.last_row_id ?? 0),
    }));
  }

  async exec(sql: string): Promise<void> {
    // D1's db.exec() splits by newline and fails on multi-line CREATE TABLE / CREATE TRIGGER DDL.
    // Single DDL statements execute cleanly through prepare(sql).run().
    await this.db.prepare(sql).run();
  }
}
