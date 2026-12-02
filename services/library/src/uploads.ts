/**
 * F03 Library side: upload reservations. Library arbitrates authorization, the
 * destination name claim and quota; Transfer owns bytes and multipart state.
 * One candidate revision per upload ID; every transition is idempotent.
 */
import type pg from "pg";
import { withTx, type Tx } from "../../../internal/platform/db.ts";
import { ApiError, conflict, notFound } from "../../../internal/platform/http.ts";
import { claimingName, normalizeName, type Employee } from "./catalog.ts";
import { loadAccess, requireRole } from "./policy.ts";
import { emit } from "./store.ts";

export const MAX_BYTES = 500_000_000;
// Transfer's receiving window is 24 h; Library keeps the reservation a little longer
// so Transfer can finish cleanup before Library reclaims on its own.
const RESERVATION_HOURS = 26;

export type ReserveInput = {
  uploadId: string;
  workspaceId: string;
  folderId?: string;
  fileId?: string;
  expectedEffectiveRevisionId?: string | null;
  name: string;
  byteSize: number;
  sha256: string;
};

export type Reservation = { uploadId: string; candidateId: string; documentId: string; folderId: string; reservedUntil: string; state: string };

type Candidate = { id: string; document_id: string; state: string; author_id: string; workspace_id: string; reserved_until: Date; parent_id: string; node_state: string };

async function candidateFor(db: pg.Pool | Tx, uploadId: string, lock = ""): Promise<Candidate | undefined> {
  const { rows } = await db.query<Candidate>(
    `SELECT r.id, r.document_id, r.state, r.author_id, r.workspace_id, r.reserved_until, n.parent_id, n.state AS node_state
       FROM revisions r JOIN nodes n ON n.id = r.document_id WHERE r.upload_id = $1 ${lock}`,
    [uploadId],
  );
  return rows[0];
}

const view = (c: Candidate, uploadId: string): Reservation => ({
  uploadId,
  candidateId: c.id,
  documentId: c.document_id,
  folderId: c.parent_id,
  reservedUntil: c.reserved_until.toISOString(),
  state: c.state,
});

export async function reserve(pool: pg.Pool, input: ReserveInput, caller: Employee): Promise<Reservation> {
  if (!Number.isInteger(input.byteSize) || input.byteSize < 1) throw new ApiError(400, "invalid_size");
  if (input.byteSize > MAX_BYTES) throw new ApiError(413, "file_too_large", "Files can be at most 500 MB.");
  if (!/^[0-9a-f]{64}$/.test(input.sha256)) throw new ApiError(400, "invalid_sha256");
  if (!!input.folderId === !!input.fileId) throw new ApiError(400, "invalid_target", "Give either a folder (new document) or a file (new revision).");

  return claimingName(() =>
    withTx(pool, async (tx) => {
      // Exclusive per workspace: quota check and reservation must not interleave (F03-A06).
      await tx.query("SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE", [input.workspaceId]);
      const existing = await candidateFor(tx, input.uploadId);
      if (existing) {
        // Lost-response retry (F03-A08): same upload ID recovers the same reservation.
        if (existing.author_id !== caller.id || existing.workspace_id !== input.workspaceId) throw notFound();
        return view(existing, input.uploadId);
      }
      const access = await loadAccess(tx, input.workspaceId, caller.id);

      let documentId: string;
      let folderId: string;
      if (input.fileId) {
        const {
          rows: [doc],
        } = await tx.query<{ id: string; parent_id: string; effective_revision_id: string | null; state: string }>(
          "SELECT id, parent_id, effective_revision_id, state FROM nodes WHERE id = $1 AND workspace_id = $2 AND kind = 'document' FOR UPDATE",
          [input.fileId, input.workspaceId],
        );
        if (!doc || doc.state === "trashed") throw notFound();
        requireRole(access, doc.parent_id, "contributor");
        if ((input.expectedEffectiveRevisionId ?? null) !== doc.effective_revision_id) {
          throw conflict("stale_effective_revision", "This document has a newer approved revision. Refresh and try again.");
        }
        documentId = doc.id;
        folderId = doc.parent_id;
      } else {
        const {
          rows: [folder],
        } = await tx.query<{ id: string; ancestors: string[] }>(
          "SELECT id, ancestors FROM nodes WHERE id = $1 AND workspace_id = $2 AND kind = 'folder' AND state <> 'trashed'",
          [input.folderId, input.workspaceId],
        );
        if (!folder) throw notFound();
        requireRole(access, folder.id, "contributor");
        const { name, key } = normalizeName(input.name);
        // The pending document holds the destination name claim until a draft lands or the upload is released.
        const {
          rows: [doc],
        } = await tx.query<{ id: string }>(
          `INSERT INTO nodes (workspace_id, parent_id, kind, name, name_key, ancestors, state, created_by)
           VALUES ($1, $2, 'document', $3, $4, $5, 'pending', $6) RETURNING id`,
          [input.workspaceId, folder.id, name, key, [...folder.ancestors, folder.id], caller.id],
        );
        documentId = doc!.id;
        folderId = folder.id;
      }

      const {
        rows: [q],
      } = await tx.query<{ quota_bytes: string; charged_bytes: string; reserved: string }>(
        `SELECT w.quota_bytes, w.charged_bytes,
                coalesce((SELECT sum(byte_size) FROM revisions WHERE workspace_id = w.id AND state IN ('reserved', 'pending_registration')), 0) AS reserved
           FROM workspaces w WHERE w.id = $1`,
        [input.workspaceId],
      );
      if (Number(q!.charged_bytes) + Number(q!.reserved) + input.byteSize > Number(q!.quota_bytes)) {
        throw conflict("quota_exceeded", "This workspace does not have enough storage left for this file.");
      }

      const {
        rows: [rev],
      } = await tx.query<{ id: string; reserved_until: Date }>(
        `INSERT INTO revisions (workspace_id, document_id, state, byte_size, sha256, author_id, upload_id, reserved_until, expected_effective_revision_id)
         VALUES ($1, $2, 'reserved', $3, $4, $5, $6, now() + make_interval(hours => $7), $8) RETURNING id, reserved_until`,
        [input.workspaceId, documentId, input.byteSize, input.sha256, caller.id, input.uploadId, RESERVATION_HOURS, input.expectedEffectiveRevisionId ?? null],
      );
      await emit(tx, caller, "upload.reserved", { uploadId: input.uploadId, candidateId: rev!.id, documentId, byteSize: input.byteSize }, input.workspaceId);
      return { uploadId: input.uploadId, candidateId: rev!.id, documentId, folderId, reservedUntil: rev!.reserved_until.toISOString(), state: "reserved" };
    }),
  );
}

/**
 * Fresh authority check before Transfer signs parts or finalizes (00-service-contracts:
 * cached decisions never authorize a signature). Only the uploader, still a
 * contributor on the destination, with a live reservation.
 */
export async function authorize(pool: pg.Pool, uploadId: string, caller: Employee): Promise<Reservation> {
  const c = await candidateFor(pool, uploadId);
  if (!c || c.author_id !== caller.id) throw notFound();
  const access = await loadAccess(pool, c.workspace_id, caller.id);
  requireRole(access, c.parent_id, "contributor");
  if (c.node_state === "trashed") throw notFound();
  if (c.state !== "reserved") throw conflict("reservation_closed", "This upload can no longer receive data.");
  return view(c, uploadId);
}

/** Transfer verified the staged object: hold the bytes as pending draft registration (F04 charges them). */
export async function markReceived(pool: pg.Pool, uploadId: string, actor: Employee | { type: "service"; id: string }): Promise<Reservation> {
  return withTx(pool, async (tx) => {
    const c = await candidateFor(tx, uploadId, "FOR UPDATE OF r");
    if (!c) throw notFound();
    if (c.state === "reserved") {
      await tx.query("UPDATE revisions SET state = 'pending_registration' WHERE id = $1", [c.id]);
      await emit(tx, actor, "upload.received", { uploadId, candidateId: c.id }, c.workspace_id);
      return view({ ...c, state: "pending_registration" }, uploadId);
    }
    if (c.state === "pending_registration") return view(c, uploadId);
    throw conflict("reservation_closed", "This upload was released.");
  });
}

/**
 * Release an unregistered candidate once (cancel, expiry, rejection). Frees quota and,
 * for a new document that never got a draft, its name claim. A registered draft is never released.
 */
export async function release(pool: pg.Pool, uploadId: string, reason: string, actor: Employee | { type: "service"; id: string }): Promise<Reservation> {
  return withTx(pool, async (tx) => {
    const c = await candidateFor(tx, uploadId, "FOR UPDATE OF r");
    if (!c) throw notFound();
    if (c.state === "released") return view(c, uploadId);
    if (c.state !== "reserved" && c.state !== "pending_registration") {
      throw conflict("already_registered", "A registered draft cannot be released by upload cleanup.");
    }
    await tx.query("UPDATE revisions SET state = 'released' WHERE id = $1", [c.id]);
    if (c.node_state === "pending") {
      const { rows } = await tx.query(
        "SELECT 1 FROM revisions WHERE document_id = $1 AND state NOT IN ('released') LIMIT 1",
        [c.document_id],
      );
      if (!rows[0]) await tx.query("UPDATE nodes SET state = 'trashed', updated_at = now() WHERE id = $1", [c.document_id]);
    }
    await emit(tx, actor, "upload.released", { uploadId, candidateId: c.id, reason }, c.workspace_id);
    return view({ ...c, state: "released" }, uploadId);
  });
}
