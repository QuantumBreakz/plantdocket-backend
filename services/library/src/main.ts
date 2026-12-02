import { assertEnvironment, createPool, env } from "../../../internal/platform/db.ts";
import { parseServiceKeys } from "../../../internal/platform/identity.ts";
import { buildLibrary } from "./app.ts";

const pool = createPool(env("PD_LIBRARY_DB_URL"));
await assertEnvironment(pool, { environment: env("PD_ENVIRONMENT"), installationId: env("PD_INSTALLATION_ID") });

const app = buildLibrary(pool, { serviceKeys: parseServiceKeys(env("PD_SERVICE_KEYS")), cursorKey: env("PD_CURSOR_KEY") });
await app.listen({ host: env("PD_LIBRARY_HOST", "127.0.0.1"), port: Number(env("PD_LIBRARY_PORT", "8081")) });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
  });
}
