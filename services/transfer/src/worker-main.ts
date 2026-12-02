/**
 * Transfer worker deployable (F04 scan + draft registration, F05 purge).
 * Runs separately from the Transfer API with its own identity and scratch limits.
 */
import { hostname } from "node:os";
import { assertEnvironment, createPool, env } from "../../../internal/platform/db.ts";
import { libraryClient } from "./library.ts";
import { clamdScanner } from "./scanner.ts";
import { s3ConfigFromEnv, s3Store } from "./storage.ts";
import { scanWorker } from "./worker.ts";

const IDLE_MS = 2_000;
const HOUSEKEEPING_MS = 60_000;
const QUEUE_ALERT_SECONDS = Number(env("PD_SCAN_QUEUE_ALERT_SECONDS", "300"));

const pool = createPool(env("PD_TRANSFER_DB_URL"));
await assertEnvironment(pool, { environment: env("PD_ENVIRONMENT"), installationId: env("PD_INSTALLATION_ID") });
const s3 = s3ConfigFromEnv(process.env);
if (!s3) throw new Error("the worker needs PD_S3_* storage settings");

const worker = scanWorker(
  pool,
  libraryClient(env("PD_LIBRARY_URL", "http://127.0.0.1:8081"), env("PD_TRANSFER_KEY")),
  s3Store(s3),
  clamdScanner(env("PD_CLAMD_HOST", "127.0.0.1"), Number(env("PD_CLAMD_PORT", "3310"))),
  {
    owner: `${hostname()}:${process.pid}`,
    maxSignatureAgeHours: Number(env("PD_SCAN_MAX_SIGNATURE_AGE_HOURS", "24")),
    maxScanBytes: Number(env("PD_CLAMD_STREAM_MAX_BYTES", String(600 * 1024 * 1024))),
  },
);
const log = (level: string, msg: string, extra: object = {}) => console.log(JSON.stringify({ level, service: "transfer-worker", msg, ...extra }));

let running = true;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => (running = false));

let lastHousekeeping = 0;
while (running) {
  try {
    const worked = await worker.runOnce();
    if (Date.now() - lastHousekeeping > HOUSEKEEPING_MS) {
      lastHousekeeping = Date.now();
      const age = await worker.oldestQueuedSeconds();
      if (age > QUEUE_ALERT_SECONDS) log("warn", "scan queue age above threshold", { oldestQueuedSeconds: Math.round(age), threshold: QUEUE_ALERT_SECONDS });
      const purged = await worker.runPurges();
      if (purged) log("info", "purged objects", { count: purged });
    }
    if (!worked) await new Promise((r) => setTimeout(r, IDLE_MS));
  } catch (err) {
    log("error", "worker loop failed", { error: (err as Error).message });
    await new Promise((r) => setTimeout(r, IDLE_MS));
  }
}
await pool.end();
