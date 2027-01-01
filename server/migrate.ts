import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export function applyMigrations(db: DatabaseSync, migrationsDir: string): void {
  db.exec("CREATE TABLE IF NOT EXISTS _tg_faka_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
  const applied = new Set((db.prepare("SELECT name FROM _tg_faka_migrations").all() as Array<{ name: string }>).map((row) => row.name));
  const files = fs.readdirSync(migrationsDir).filter((name) => /^\d+_.*\.sql$/.test(name)).sort();
  for (const name of files) {
    if (applied.has(name)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, name), "utf8");
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO _tg_faka_migrations (name, applied_at) VALUES (?, ?)").run(name, Math.floor(Date.now() / 1000));
      db.exec("COMMIT");
      console.log(`applied ${name}`);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
