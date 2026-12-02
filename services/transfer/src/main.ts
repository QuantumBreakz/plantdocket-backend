import { assertEnvironment, createPool, env } from "../../../internal/platform/db.ts";
import { parseServiceKeys } from "../../../internal/platform/identity.ts";
import { buildTransfer } from "./app.ts";
import { libraryClient } from "./library.ts";
import { s3ConfigFromEnv, s3Store } from "./storage.ts";

const SWEEP_MS = 60_000;

const pool = createPool(env("PD_TRANSFER_DB_URL"));
await assertEnvironment(pool, { environment: env("PD_ENVIRONMENT"), installationId: env("PD_INSTALLATION_ID") });

const s3 = s3ConfigFromEnv(process.env);
const { app, sweep } = buildTransfer(pool, {
  serviceKeys: parseServiceKeys(env("PD_SERVICE_KEYS")),
  library: libraryClient(env("PD_LIBRARY_URL", "http://127.0.0.1:8081"), env("PD_TRANSFER_KEY")),
  store: s3 ? s3Store(s3) : null,
});
if (!s3) app.log.warn("PD_S3_* not set: uploads return 503 storage_unavailable until R2 credentials are configured");

await app.listen({ host: env("PD_TRANSFER_HOST", "127.0.0.1"), port: Number(env("PD_TRANSFER_PORT", "8082")) });

// ponytail: in-process sweeper guarded by an advisory lock; move to the worker deployable with F04.
const timer = setInterval(async () => {
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext('pd_transfer_sweep')) AS ok");
    if (!rows[0]?.ok) return;
    try {
      const r = await sweep();
      if (r.expired || r.synced) app.log.info(r, "upload sweep");
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext('pd_transfer_sweep'))");
    }
  } catch (err) {
    app.log.error({ err }, "upload sweep failed");
  } finally {
    client.release();
  }
}, SWEEP_MS);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    clearInterval(timer);
    await app.close();
    await pool.end();
  });
}
