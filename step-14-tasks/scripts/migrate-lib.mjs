// The migration runner itself, shared by `npm run migrate` and the test setup.
// Applies db/migrations/*.sql in name order, once each. Each file runs inside
// its own transaction and is recorded in schema_migrations, so a re-run skips
// what already ran and a failed file leaves no half-applied changes.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";

export const MIGRATIONS_DIR = join(import.meta.dirname, "..", "db", "migrations");

export async function runMigrations(connectionString, log = console.log) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query(`create table if not exists schema_migrations (
      name       text primary key,
      applied_at timestamptz not null default now()
    )`);
    const done = new Set((await client.query("select name from schema_migrations")).rows.map((r) => r.name));
    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (done.has(file)) {
        log(`skip  ${file} (already applied)`);
        continue;
      }
      const sql = await readFile(join(MIGRATIONS_DIR, file), "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [file]);
        await client.query("commit");
        log(`apply ${file}`);
      } catch (err) {
        await client.query("rollback");
        throw new Error(`${file} failed: ${err.message}`);
      }
    }
  } finally {
    await client.end();
  }
}
