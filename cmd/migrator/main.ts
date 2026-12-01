/**
 * One-shot, service-scoped migrator.
 *
 *   PD_ENVIRONMENT=dev PD_INSTALLATION_ID=local-dev \
 *   PD_MIGRATE_URL=postgres://library_migrator:...@host/library \
 *   tsx cmd/migrator/main.ts library
 *
 * Verifies the database's environment marker before any write, serializes on an
 * advisory lock, applies services/<service>/migrations/*.sql in order (each in its
 * own transaction), and refuses to continue if an applied file was edited.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { assertEnvironment, env } from "../../internal/platform/db.ts";

const service = process.argv[2];
if (!service || !/^[a-z]+$/.test(service)) {
  console.error("usage: migrator <service>");
  process.exit(2);
}

const dir = join(import.meta.dirname, "../../services", service, "migrations");
const client = new pg.Client({ connectionString: env("PD_MIGRATE_URL") });
await client.connect();
try {
  await assertEnvironment(client, {
    environment: env("PD_ENVIRONMENT"),
    installationId: env("PD_INSTALLATION_ID"),
  });
  await client.query("SELECT pg_advisory_lock(hashtext('pd_migrate_' || $1))", [service]);
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied = new Map(
    (await client.query<{ name: string; sha256: string }>("SELECT name, sha256 FROM schema_migrations")).rows.map(
      (r) => [r.name, r.sha256],
    ),
  );

  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const name of files) {
    const sql = await readFile(join(dir, name), "utf8");
    const sha = createHash("sha256").update(sql).digest("hex");
    const prior = applied.get(name);
    if (prior === sha) continue;
    if (prior) throw new Error(`${name} changed after it was applied; add a new migration instead`);
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)", [name, sha]);
      await client.query("COMMIT");
      console.log(JSON.stringify({ service, migration: name, result: "applied" }));
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
  console.log(JSON.stringify({ service, result: "up_to_date", count: files.length }));
} catch (err) {
  console.error(JSON.stringify({ service, result: "failed", error: (err as Error).message }));
  process.exitCode = 1;
} finally {
  await client.end();
}
