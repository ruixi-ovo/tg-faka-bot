import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const wrap = (value: unknown): unknown => (typeof value === "bigint" ? Number(value) : value);
const rows = (value: Array<Record<string, unknown>>): Array<Record<string, unknown>> => value.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, wrap(v)])));

class Statement {
  private readonly db: DatabaseSync;
  private readonly sql: string;
  private readonly values: SQLInputValue[];

  constructor(db: DatabaseSync, sql: string, values: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.values = values;
  }

  bind(...values: SQLInputValue[]): Statement {
    return new Statement(this.db, this.sql, values);
  }

  all<T = Record<string, unknown>>(): Promise<{ results: T[]; meta: { rows_read: number; rows_written: number } }> {
    const statement = this.db.prepare(this.sql);
    const result = rows(statement.all(...this.values) as Array<Record<string, unknown>>) as T[];
    return Promise.resolve({ results: result, meta: { rows_read: result.length, rows_written: 0 } });
  }

  raw<T = unknown[]>(): Promise<T[]> {
    const statement = this.db.prepare(this.sql, { returnArrays: true });
    return Promise.resolve(statement.all(...this.values) as T[]);
  }

  first<T = Record<string, unknown>>(): Promise<T | null> {
    return this.all<T>().then((result) => result.results[0] ?? null);
  }

  run(): Promise<{ meta: { rows_read: number; rows_written: number }; success: boolean }> {
    const statement = this.db.prepare(this.sql);
    const result = statement.run(...this.values);
    return Promise.resolve({ success: true, meta: { rows_read: 0, rows_written: Number(result.changes ?? 0) } });
  }
}

export class SqliteD1 {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  prepare(sql: string): Statement {
    return new Statement(this.db, sql);
  }

  async batch(statements: Statement[]): Promise<Array<{ results: unknown[]; meta: { rows_read: number; rows_written: number }; success: boolean }>> {
    this.db.exec("BEGIN");
    try {
      const result = [];
      for (const statement of statements) result.push(await statement.run().then((item) => ({ results: [], ...item })));
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }
}
