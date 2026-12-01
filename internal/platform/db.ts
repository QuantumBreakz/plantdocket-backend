import pg from "pg";

export type Tx = pg.PoolClient;

export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`missing required environment variable ${name}`);
  return v;
}

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function withTx<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    const out = await fn(tx);
    await tx.query("COMMIT");
    return out;
  } catch (err) {
    await tx.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}

/**
 * Refuse to run against a database whose provisioning marker does not match the
 * expected environment and installation. An absent marker is an error too.
 */
export async function assertEnvironment(
  db: pg.Pool | pg.ClientBase,
  expected: { environment: string; installationId: string },
): Promise<void> {
  let row: { environment: string; installation_id: string } | undefined;
  try {
    ({ rows: [row] } = await db.query("SELECT environment, installation_id FROM pd_meta.environment"));
  } catch {
    throw new Error("environment marker missing: refusing to touch this database");
  }
  if (!row || row.environment !== expected.environment || row.installation_id !== expected.installationId) {
    throw new Error(
      `environment marker mismatch: expected ${expected.environment}/${expected.installationId}, ` +
        `found ${row ? `${row.environment}/${row.installation_id}` : "none"}`,
    );
  }
}
