/**
 * F03 resumable upload sessions.
 *
 *   initiating -> receiving -> finalizing -> scan_pending      (F04 worker takes over)
 *        |            |            '-> receiving (retriable: bad receipts, uncertain storage)
 *        '------------+--> canceled | expired | rejected        (Library reservation released once)
 *
 * Intent is persisted before every side effect, transitions are compare-and-set, and
 * Library is rechecked before signing or finalizing.
 */
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { withTx } from "../../../internal/platform/db.ts";
import { ApiError, badRequest, conflict, notFound } from "../../../internal/platform/http.ts";
import { emitEvent, type EventActor } from "../../../internal/platform/outbox.ts";
import type { LibraryClient } from "./library.ts";
import { unquote, type ObjectStore } from "./storage.ts";

export const MAX_BYTES = 500_000_000;
export const PART_SIZE = 16 * 1024 * 1024;
const SESSION_HOURS = 24;
const PART_URL_SECONDS = 300;
const MAX_SIGN_BATCH = 20;
const ABANDONED_INITIATION_MINUTES = 60;

export type Caller = { principalId: string; requestId?: string };
export type CreateInput = {
  folderId?: string;
  fileId?: string;
  expectedEffectiveRevisionId?: string | null;
  name: string;
  byteSize: number;
  sha256: string;
};

type Session = {
  id: string;
  workspace_id: string;
  principal_id: string;
  request_fingerprint: string;
  target: CreateInput;
  byte_size: string;
  sha256: string;
  part_size: number;
  part_count: number;
  staging_key: string;
  candidate_id: string | null;
  document_id: string | null;
  provider_upload_id: string | null;
  state: string;
  state_reason: string | null;
  completion_fingerprint: string | null;
  library_synced: boolean;
  expires_at: Date;
};

const fingerprint = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const actorOf = (c: Caller): EventActor => ({ type: "employee", id: c.principalId, requestId: c.requestId });
const SERVICE: EventActor = { type: "service", id: "transfer" };

export function expectedPartSize(s: Pick<Session, "byte_size" | "part_size" | "part_count">, partNumber: number): number {
  return partNumber < s.part_count ? s.part_size : Number(s.byte_size) - s.part_size * (s.part_count - 1);
}

export function view(s: Session) {
  return {
    uploadId: s.id,
    workspaceId: s.workspace_id,
    state: s.state,
    reason: s.state_reason,
    name: s.target.name,
    byteSize: Number(s.byte_size),
    sha256: s.sha256,
    partSize: s.part_size,
    partCount: s.part_count,
    candidateId: s.candidate_id,
    documentId: s.document_id,
    expiresAt: s.expires_at.toISOString(),
  };
}

export function transferService(pool: pg.Pool, library: LibraryClient, store: ObjectStore | null) {
  function requireStore(): ObjectStore {
    if (!store) throw new ApiError(503, "storage_unavailable", "File storage is not configured for this installation.");
    return store;
  }

  async function load(uploadId: string, caller: Caller): Promise<Session> {
    const { rows } = await pool.query<Session>("SELECT * FROM upload_sessions WHERE id = $1 AND principal_id = $2", [uploadId, caller.principalId]);
    if (!rows[0]) throw notFound(); // other people's uploads are concealed (F03-A05)
    return rows[0];
  }

  /** Compare-and-set a state change; returns the updated row or null if another path won. */
  async function transition(id: string, from: string[], set: Record<string, unknown>): Promise<Session | null> {
    const cols = Object.keys(set);
    const { rows } = await pool.query<Session>(
      `UPDATE upload_sessions SET ${cols.map((c, i) => `${c} = $${i + 3}`).join(", ")}, updated_at = now()
        WHERE id = $1 AND state = ANY($2) RETURNING *`,
      [id, from, ...cols.map((c) => set[c])],
    );
    return rows[0] ?? null;
  }

  // ---------- create / initiate ----------

  async function create(workspaceId: string, input: CreateInput, caller: Caller, idempotencyKey: string | undefined) {
    if (!idempotencyKey || !/^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey)) throw badRequest("idempotency_key_required", "Send an Idempotency-Key header.");
    if (!Number.isInteger(input.byteSize) || input.byteSize < 1) throw badRequest("invalid_size");
    if (input.byteSize > MAX_BYTES) throw new ApiError(413, "file_too_large", "Files can be at most 500 MB.");
    if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw badRequest("invalid_sha256");
    if (!!input.folderId === !!input.fileId) throw badRequest("invalid_target", "Give either a folder (new document) or a file (new revision).");
    requireStore();

    const target: CreateInput = {
      ...(input.folderId ? { folderId: input.folderId } : { fileId: input.fileId, expectedEffectiveRevisionId: input.expectedEffectiveRevisionId ?? null }),
      name: input.name,
      byteSize: input.byteSize,
      sha256: input.sha256,
    };
    const fp = fingerprint({ workspaceId, ...target });
    const id = randomUUID();
    const { rows } = await pool.query<Session>(
      `INSERT INTO upload_sessions (id, workspace_id, principal_id, idempotency_key, request_fingerprint, target, byte_size, sha256,
                                    part_size, part_count, staging_key, state, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'initiating', now() + make_interval(hours => $12))
       ON CONFLICT (workspace_id, principal_id, idempotency_key) DO NOTHING RETURNING *`,
      [id, workspaceId, caller.principalId, idempotencyKey, fp, target, input.byteSize, input.sha256, PART_SIZE, Math.ceil(input.byteSize / PART_SIZE), `staging/${workspaceId}/${id}`, SESSION_HOURS],
    );
    let s = rows[0];
    if (!s) {
      const { rows: prior } = await pool.query<Session>(
        "SELECT * FROM upload_sessions WHERE workspace_id = $1 AND principal_id = $2 AND idempotency_key = $3",
        [workspaceId, caller.principalId, idempotencyKey],
      );
      s = prior[0]!;
      if (s.request_fingerprint !== fp) throw conflict("idempotency_conflict", "This key was used for a different upload.");
    }
    if (s.state === "initiating") s = await initiate(s, caller);
    if (s.state === "rejected") throw conflict(s.state_reason ?? "rejected", "This upload was rejected.");
    return view(s);
  }

  /** Continue an initiating session: reserve in Library (idempotent by upload ID), then open multipart. */
  async function initiate(s: Session, caller: Caller): Promise<Session> {
    let reservation;
    try {
      reservation = await library.reserve({ uploadId: s.id, workspaceId: s.workspace_id, ...s.target }, caller.principalId, caller.requestId);
    } catch (err) {
      if (err instanceof ApiError && err.status !== 503) {
        // Library said no (permission, name, quota, stale revision): nothing is reserved.
        await transition(s.id, ["initiating"], { state: "rejected", state_reason: err.code, library_synced: true });
        throw err;
      }
      throw err; // 503: intent stays durable; repeating the same request continues from here
    }
    const store = requireStore();
    const providerId = s.provider_upload_id ?? (await store.createMultipart(s.staging_key));
    const opened = await withTx(pool, async (tx) => {
      const { rows } = await tx.query<Session>(
        `UPDATE upload_sessions SET candidate_id = $2, document_id = $3, provider_upload_id = $4, state = 'receiving', updated_at = now()
          WHERE id = $1 AND state = 'initiating' RETURNING *`,
        [s.id, reservation.candidateId, reservation.documentId, providerId],
      );
      if (rows[0]) {
        await emitEvent(tx, "transfer", actorOf(caller), "upload.started", { uploadId: s.id, candidateId: reservation.candidateId, byteSize: Number(s.byte_size) }, s.workspace_id);
      }
      return rows[0];
    });
    if (opened) return opened;
    // A concurrent retry opened the session first: drop our surplus multipart handle.
    if (providerId !== s.provider_upload_id) await store.abort(s.staging_key, providerId).catch(() => {});
    const { rows } = await pool.query<Session>("SELECT * FROM upload_sessions WHERE id = $1", [s.id]);
    return rows[0]!;
  }

  // ---------- status / sign ----------

  async function status(uploadId: string, caller: Caller) {
    const s = await load(uploadId, caller);
    let acceptedParts: { partNumber: number; size: number }[] = [];
    if (s.state === "receiving") {
      // Provider receipts are the truth; client reports are only hints (F03 lifecycle 2).
      const parts = await requireStore().listParts(s.staging_key, s.provider_upload_id!);
      acceptedParts = parts
        .filter((p) => p.partNumber >= 1 && p.partNumber <= s.part_count && p.size === expectedPartSize(s, p.partNumber))
        .map((p) => ({ partNumber: p.partNumber, size: p.size, etag: p.etag }));
    }
    return { ...view(s), acceptedParts };
  }

  function assertReceiving(s: Session) {
    if (s.state !== "receiving") throw conflict("upload_not_receiving", `This upload is ${s.state}.`);
    if (s.expires_at.getTime() <= Date.now()) throw conflict("upload_expired", "This upload expired. Start it again.");
  }

  async function sign(uploadId: string, partNumbers: number[], caller: Caller) {
    const s = await load(uploadId, caller);
    assertReceiving(s);
    const unique = [...new Set(partNumbers)];
    if (unique.length === 0 || unique.length > MAX_SIGN_BATCH || unique.some((n) => !Number.isInteger(n) || n < 1 || n > s.part_count)) {
      throw badRequest("invalid_parts", `Sign between 1 and ${MAX_SIGN_BATCH} part numbers from 1 to ${s.part_count}.`);
    }
    await library.authorize(s.id, caller.principalId, caller.requestId); // fresh authority for every signature
    const ttl = Math.max(1, Math.min(PART_URL_SECONDS, Math.floor((s.expires_at.getTime() - Date.now()) / 1000)));
    const store = requireStore();
    const parts = await Promise.all(
      unique.map(async (n) => ({ partNumber: n, size: expectedPartSize(s, n), url: await store.signPart(s.staging_key, s.provider_upload_id!, n, ttl) })),
    );
    return { uploadId: s.id, expiresInSeconds: ttl, parts };
  }

  // ---------- complete ----------

  async function complete(uploadId: string, parts: { partNumber: number; etag: string }[], caller: Caller, idempotencyKey: string | undefined) {
    if (!idempotencyKey || !/^[A-Za-z0-9_-]{8,128}$/.test(idempotencyKey)) throw badRequest("idempotency_key_required", "Send an Idempotency-Key header.");
    const fp = fingerprint({ idempotencyKey, parts: parts.map((p) => [p.partNumber, unquote(String(p.etag))]) });
    let s = await load(uploadId, caller);

    // Duplicate or lost-response retry (F03-A03): same request returns the same operation status.
    if (s.state === "finalizing" || s.state === "scan_pending") {
      if (s.completion_fingerprint !== fp) throw conflict("idempotency_conflict", "This upload is already being completed with different parts.");
      return view(s);
    }
    assertReceiving(s);
    const valid =
      parts.length === s.part_count &&
      parts.every((p, i) => p.partNumber === i + 1 && typeof p.etag === "string" && p.etag.length > 0 && p.etag.length <= 200);
    if (!valid) throw badRequest("invalid_parts", `Send all ${s.part_count} parts in order with their receipts.`);

    await library.authorize(s.id, caller.principalId, caller.requestId);
    const claimed = await transition(s.id, ["receiving"], { state: "finalizing", completion_fingerprint: fp });
    if (!claimed) {
      s = await load(uploadId, caller); // cancel or a concurrent complete won (F03-A07)
      if ((s.state === "finalizing" || s.state === "scan_pending") && s.completion_fingerprint === fp) return view(s);
      throw conflict(s.state === "canceled" ? "upload_canceled" : "upload_not_receiving", `This upload is ${s.state}.`);
    }
    s = claimed;
    const store = requireStore();
    const backToReceiving = () => transition(s.id, ["finalizing"], { state: "receiving", completion_fingerprint: null });

    try {
      // Verify every receipt against the provider before asking it to assemble (F03-A09).
      const stored = new Map((await store.listParts(s.staging_key, s.provider_upload_id!)).map((p) => [p.partNumber, p]));
      const mismatch = parts.find((p) => {
        const got = stored.get(p.partNumber);
        return !got || got.etag !== unquote(p.etag) || got.size !== expectedPartSize(s, p.partNumber);
      });
      if (mismatch) {
        await backToReceiving();
        throw badRequest("invalid_parts", `Part ${mismatch.partNumber} is missing, stale or the wrong size. Upload it again.`);
      }

      try {
        await store.complete(s.staging_key, s.provider_upload_id!, parts);
      } catch {
        // Ambiguous outcome: the object may exist anyway. Decide from what is actually stored (F03-A10).
      }
      const head = await store.head(s.staging_key);
      if (!head) {
        await backToReceiving();
        throw new ApiError(503, "storage_uncertain", "Storage did not confirm the file. Try completing again.");
      }
      if (head.size !== Number(s.byte_size)) {
        // Wrong total size: the object stays quarantined in staging and never becomes a candidate (F03-A02).
        await transition(s.id, ["finalizing"], { state: "rejected", state_reason: "size_mismatch" });
        await releaseInLibrary(s.id, "rejected");
        throw conflict("size_mismatch", "The stored file size does not match the declared size.");
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      await backToReceiving();
      throw new ApiError(503, "storage_unavailable", "Storage is unavailable. Try completing again.");
    }

    // Commit the verified staging observation and exactly one scan job together (F03 FR3).
    const done = await withTx(pool, async (tx) => {
      const { rows } = await tx.query<Session>(
        "UPDATE upload_sessions SET state = 'scan_pending', updated_at = now() WHERE id = $1 AND state = 'finalizing' RETURNING *",
        [s.id],
      );
      if (!rows[0]) throw conflict("upload_not_receiving", "This upload changed state.");
      await tx.query(
        `INSERT INTO scan_jobs (candidate_id, upload_id, workspace_id, staging_key, byte_size, sha256)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (candidate_id) DO NOTHING`,
        [s.candidate_id, s.id, s.workspace_id, s.staging_key, s.byte_size, s.sha256],
      );
      await emitEvent(tx, "transfer", actorOf(caller), "upload.completed", { uploadId: s.id, candidateId: s.candidate_id, byteSize: Number(s.byte_size) }, s.workspace_id);
      return rows[0];
    });
    await syncReceived(done.id);
    return view(done);
  }

  // ---------- cancel / expire / Library sync ----------

  async function releaseInLibrary(uploadId: string, reason: "canceled" | "expired" | "rejected" | "abandoned") {
    try {
      await library.release(uploadId, reason);
    } catch (err) {
      // No reservation (initiation never reached Library) counts as released.
      if (!(err instanceof ApiError && err.status === 404)) return; // sweeper retries
    }
    await pool.query("UPDATE upload_sessions SET library_synced = true WHERE id = $1", [uploadId]);
  }

  async function syncReceived(uploadId: string) {
    try {
      await library.received(uploadId);
      await pool.query("UPDATE upload_sessions SET library_synced = true WHERE id = $1", [uploadId]);
    } catch {
      // sweeper retries
    }
  }

  async function closeAndRelease(s: Session, reason: "canceled" | "expired", actor: EventActor) {
    // Deny new signatures first (state already changed), then abort; a late signed part fails at the provider.
    if (s.provider_upload_id && store) await store.abort(s.staging_key, s.provider_upload_id).catch(() => {});
    await withTx(pool, (tx) => emitEvent(tx, "transfer", actor, `upload.${reason}`, { uploadId: s.id, candidateId: s.candidate_id }, s.workspace_id));
    await releaseInLibrary(s.id, reason);
  }

  async function cancel(uploadId: string, caller: Caller) {
    const s = await load(uploadId, caller);
    if (["canceled", "expired", "rejected"].includes(s.state)) return;
    const won = await transition(s.id, ["receiving", "initiating"], { state: "canceled", state_reason: "canceled" });
    if (!won) {
      const now = await load(uploadId, caller);
      if (now.state === "canceled") return;
      throw conflict("upload_finalized", "This upload is already being completed and can no longer be canceled.");
    }
    await closeAndRelease(won, "canceled", actorOf(caller));
  }

  /** Periodic housekeeping: expire stale sessions, retry Library notifications (F03-A04, A08). */
  async function sweep(): Promise<{ expired: number; synced: number }> {
    const { rows: stale } = await pool.query<Session>(
      `UPDATE upload_sessions SET state = 'expired', state_reason = 'expired', updated_at = now()
        WHERE (state = 'receiving' AND expires_at < now())
           OR (state = 'initiating' AND (expires_at < now() OR created_at < now() - make_interval(mins => $1)))
        RETURNING *`,
      [ABANDONED_INITIATION_MINUTES],
    );
    for (const s of stale) await closeAndRelease(s, "expired", SERVICE);

    const { rows: unsynced } = await pool.query<Session>(
      "SELECT * FROM upload_sessions WHERE NOT library_synced AND state IN ('scan_pending', 'canceled', 'expired', 'rejected') LIMIT 100",
    );
    for (const s of unsynced) {
      if (s.state === "scan_pending") await syncReceived(s.id);
      else await releaseInLibrary(s.id, s.state === "rejected" ? "rejected" : s.state === "canceled" ? "canceled" : "expired");
    }
    return { expired: stale.length, synced: unsynced.length };
  }

  return { create, status, sign, complete, cancel, sweep };
}
