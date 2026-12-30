export type SqlParam = string | number | null | Uint8Array;

export interface SqlStatement {
  sql: string;
  params?: SqlParam[];
}

export interface SqlRunResult {
  changes: number;
  lastInsertRowid: number;
}

/**
 * Minimal portable SQLite adapter interface shared by:
 * - Node 24 built-in `node:sqlite` (local/self-hosted WAL)
 * - Cloudflare D1 (`env.DB.batch(...)`)
 * - Cloudflare SQLite-backed Durable Objects
 */
export interface SqlAdapter {
  readonly dialect: 'node-sqlite' | 'cloudflare-d1';
  all<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T | null>;
  run(sql: string, params?: SqlParam[]): Promise<SqlRunResult>;
  batch(statements: SqlStatement[]): Promise<SqlRunResult[]>;
  exec(sql: string): Promise<void>;
  close?(): Promise<void>;
}
