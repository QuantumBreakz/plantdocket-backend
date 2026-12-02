/**
 * F04 scan worker: lease a job, scan the exact staged bytes while counting and hashing them,
 * prepare a verified immutable clean copy, and register one draft in Library. Unsafe,
 * unreadable, stale or inconsistent input is held. Every state write is guarded by the
 * lease generation, so a worker that lost its lease cannot overwrite a newer outcome (F04-A07).
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { withTx } from "../../../internal/platform/db.ts";
import { ApiError } from "../../../internal/platform/http.ts";
import { emitEvent } from "../../../internal/platform/outbox.ts";
import type { LibraryClient } from "./library.ts";
import type { Scanner } from "./scanner.ts";
import type { ObjectStore } from "./storage.ts";

export type WorkerOptions = {
  owner: string;
  leaseSeconds?: number;
  /** Delays after the 1st, 2nd and 3rd transient failure (F04 initial schedule). */
  retryDelaysSeconds?: number[];
  maxSignatureAgeHours?: number;
  /** clamd StreamMaxLength; larger files are held as scan_limit without streaming them. */
  maxScanBytes?: number;
  policyVersion?: string;
  now?: () => Date;
};

type Job = {
  candidate_id: string;
  upload_id: string;
  workspace_id: string;
  staging_key: string;
  byte_size: string;
  sha256: string;
  state: string;
  attempt: number;
  lease_generation: number;
  clean_key: string | null;
  verdict: Record<string, unknown> | null;
};

const SERVICE = { type: "service" as const, id: "transfer-worker" };

class Hold extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** Stream bytes through while counting and hashing them. */
async function* measured(source: AsyncIterable<Uint8Array>, tally: { bytes: number; hash: ReturnType<typeof createHash> }) {
  for await (const chunk of source) {
    tally.bytes += chunk.length;
    tally.hash.update(chunk);
    yield chunk;
  }
}

async function digestOf(source: AsyncIterable<Uint8Array>): Promise<{ bytes: number; sha256: string }> {
  const tally = { bytes: 0, hash: createHash("sha256") };
  for await (const _ of measured(source, tally));
  return { bytes: tally.bytes, sha256: tally.hash.digest("hex") };
}

export function scanWorker(pool: pg.Pool, library: LibraryClient, store: ObjectStore, scanner: Scanner, opts: WorkerOptions) {
  const leaseSeconds = opts.leaseSeconds ?? 300;
  const delays = opts.retryDelaysSeconds ?? [30, 120, 300];
  const maxAgeMs = (opts.maxSignatureAgeHours ?? 24) * 3_600_000;
  const policy = opts.policyVersion ?? "scan-policy-1";
  const maxScanBytes = opts.maxScanBytes ?? 600 * 1024 * 1024;
  const now = opts.now ?? (() => new Date());

  async function lease(): Promise<Job | null> {
    const { rows } = await pool.query<Job>(
      `UPDATE scan_jobs j SET
          lease_generation = j.lease_generation + 1, lease_owner = $1, lease_until = now() + make_interval(secs => $2),
          state = CASE WHEN j.state = 'clean_copy_verified' THEN 'clean_copy_verified' ELSE 'scanning' END,
          attempt = CASE WHEN j.state = 'clean_copy_verified' THEN j.attempt ELSE j.attempt + 1 END,
          updated_at = now()
        WHERE j.candidate_id = (
          SELECT candidate_id FROM scan_jobs
           WHERE (state IN ('queued', 'retry_wait') AND next_attempt_at <= now())
              OR (state IN ('scanning', 'clean_copy_verified') AND (lease_until IS NULL OR lease_until < now()))
           ORDER BY next_attempt_at, created_at
           LIMIT 1 FOR UPDATE SKIP LOCKED)
        RETURNING *`,
      [opts.owner, leaseSeconds],
    );
    return rows[0] ?? null;
  }

  /** Guarded write: only the current lease holder may change the job. */
  async function save(job: Job, set: Record<string, unknown>): Promise<boolean> {
    const cols = Object.keys(set);
    const { rowCount } = await pool.query(
      `UPDATE scan_jobs SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(", ")}, updated_at = now()
        WHERE candidate_id = $1 AND lease_generation = $2`,
      [job.candidate_id, job.lease_generation, ...cols.map((c) => set[c])],
    );
    return rowCount === 1;
  }

  async function hold(job: Job, reason: string, alreadyHeldInLibrary = false) {
    if (!alreadyHeldInLibrary) {
      try {
        await library.hold(job.candidate_id, reason);
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 409)) throw err; // retried as transient
      }
    }
    if (await save(job, { state: "held", hold_reason: reason, lease_owner: null, lease_until: null })) {
      await withTx(pool, (tx) =>
        emitEvent(tx, "transfer", SERVICE, "scan.held", { candidateId: job.candidate_id, uploadId: job.upload_id, reason, attempt: job.attempt }, job.workspace_id, "denied"),
      );
    }
  }

  async function retryLater(job: Job, detail: string) {
    if (job.attempt > delays.length) return hold(job, "scanner_unavailable");
    const delay = delays[job.attempt - 1]!;
    // A verified clean copy is kept; only registration is retried (F04 "Library request outcome is unknown").
    if (job.state === "clean_copy_verified") {
      await save(job, { lease_owner: null, lease_until: new Date(now().getTime() + delay * 1000), verdict: { ...job.verdict, lastError: detail } });
    } else {
      await save(job, { state: "retry_wait", lease_owner: null, lease_until: null, next_attempt_at: new Date(now().getTime() + delay * 1000) });
    }
  }

  async function scanAndCopy(job: Job): Promise<Job> {
    if (Number(job.byte_size) > maxScanBytes) throw new Hold("scan_limit");
    const version = await scanner.version();
    const age = version.signatureTime ? now().getTime() - version.signatureTime.getTime() : Infinity;
    if (age > maxAgeMs) throw new Hold("stale_signatures");

    const tally = { bytes: 0, hash: createHash("sha256") };
    const startedAt = now().toISOString();
    const result = await scanner.scan(measured(await store.read(job.staging_key), tally));
    if (result.verdict === "infected") throw new Hold("malware_detected");
    if (result.verdict === "unreadable") throw new Hold("unreadable_content");
    if (result.verdict === "limit") throw new Hold("scan_limit");
    if (result.verdict === "error") throw new Error(`scanner error: ${result.detail ?? "unknown"}`);
    // Clean only counts with complete coverage of exactly the declared bytes (F04-A05, A02).
    const sha256 = tally.hash.digest("hex");
    if (tally.bytes !== Number(job.byte_size) || sha256 !== job.sha256) throw new Hold("digest_mismatch");

    const cleanKey = `clean/${job.workspace_id}/${job.candidate_id}`;
    await store.copy(job.staging_key, cleanKey);
    const copied = await digestOf(await store.read(cleanKey));
    if (copied.bytes !== tally.bytes || copied.sha256 !== sha256) throw new Hold("copy_mismatch");

    const verdict = {
      verdict: "clean",
      engine: version.engine,
      signatures: version.signatures,
      signatureTime: version.signatureTime?.toISOString() ?? null,
      policyVersion: policy,
      startedAt,
      finishedAt: now().toISOString(),
      bytes: tally.bytes,
      attempt: job.attempt,
    };
    if (!(await save(job, { state: "clean_copy_verified", clean_key: cleanKey, verdict }))) throw new LostLease();
    return { ...job, state: "clean_copy_verified", clean_key: cleanKey, verdict };
  }

  async function register(job: Job) {
    try {
      await library.registerDraft(job.candidate_id, { objectKey: job.clean_key!, byteSize: Number(job.byte_size), sha256: job.sha256, scan: job.verdict ?? {} });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Library refused and recorded the hold itself (trashed destination, revoked uploader, closed reservation).
        return hold(job, err.code, true);
      }
      throw err;
    }
    if (await save(job, { state: "draft_recorded", lease_owner: null, lease_until: null })) {
      await withTx(pool, (tx) =>
        emitEvent(tx, "transfer", SERVICE, "scan.completed", { candidateId: job.candidate_id, uploadId: job.upload_id, verdict: job.verdict }, job.workspace_id),
      );
      await store.remove(job.staging_key).catch(() => {}); // the clean copy is now the only referenced object
    }
  }

  /** Process at most one job. Returns false when nothing is ready. */
  async function runOnce(): Promise<boolean> {
    let job = await lease();
    if (!job) return false;
    try {
      if (job.state === "scanning") job = await scanAndCopy(job);
      await register(job);
    } catch (err) {
      if (err instanceof LostLease) return true;
      if (err instanceof Hold) await hold(job, err.reason);
      else await retryLater(job, (err as Error).message.slice(0, 200));
    }
    return true;
  }

  /** Oldest waiting job in seconds, for the queue-age alert (F04 NFR1, F04-A04). */
  async function oldestQueuedSeconds(): Promise<number> {
    const { rows } = await pool.query<{ age: number | null }>(
      "SELECT extract(epoch FROM now() - min(created_at))::float AS age FROM scan_jobs WHERE state IN ('queued', 'retry_wait', 'scanning', 'clean_copy_verified')",
    );
    return rows[0]?.age ?? 0;
  }

  /** Delete objects Library released after trash retention (F05-A04). */
  async function runPurges(limit = 20): Promise<number> {
    const { items } = await library.claimPurges(limit);
    for (const p of items) {
      await store.remove(p.objectKey);
      await library.completePurge(p.id);
    }
    return items.length;
  }

  return { runOnce, oldestQueuedSeconds, runPurges };
}

class LostLease extends Error {}
