/**
 * Library side of F04 (draft registration and holds), F05 (history, restore, trash,
 * purge) and F06 (download decisions). Library is the only authority over which exact
 * revision a person may see; Transfer only handles bytes.
 */
import type pg from "pg";
import { withTx, type Tx } from "../../../internal/platform/db.ts";
import { ApiError, badRequest, conflict, notFound } from "../../../internal/platform/http.ts";
import { claimingName, idempotent, type Employee } from "./catalog.ts";
import { loadAccess, requireRole, roleIn, visibleTrail, type Access } from "./policy.ts";
import { emit } from "./store.ts";

type Actor = Employee | { type: "service"; id: string; requestId?: string };

/** Revisions with verified clean bytes that someone may download, by content role. */
export const CLEAN_FOR_VIEWERS = ["effective", "superseded"];
export const CLEAN_FOR_CONTRIBUTORS = ["effective", "superseded", "draft", "in_review", "returned"];
/** States that exist only as processing evidence (no clean bytes). */
const PROCESSING = ["reserved", "pending_registration", "held"];

export type Doc = {
  id: string;
  workspace_id: string;
  parent_id: string;
  name: string;
  state: string;
  effective_revision_id: string | null;
  record_version: number;
  share_generation: number;
  trashed_at: Date | null;
};

export async function docFor(db: pg.Pool | Tx, fileId: string, lock = ""): Promise<Doc | undefined> {
  const { rows } = await db.query<Doc>(
    `SELECT id, workspace_id, parent_id, name, state, effective_revision_id, record_version, share_generation, trashed_at
       FROM nodes WHERE id = $1 AND kind = 'document' ${lock}`,
    [fileId],
  );
  return rows[0];
}

export type Visible = { doc: Doc; access: Access; contributor: boolean; reviewing: string | null };

/**
 * The revision the caller is an eligible approver for on the active review step (F12),
 * which they may inspect even with read-only folder access. Never the submitter's own.
 */
async function reviewingRevision(db: pg.Pool | Tx, documentId: string, principalId: string): Promise<string | null> {
  const { rows } = await db.query<{ revision_id: string }>(
    `SELECT revision_id FROM reviews
      WHERE document_id = $1 AND state = 'active' AND submitter_id <> $2
        AND steps -> (current_step - 1) -> 'approvers' ? $2::text`,
    [documentId, principalId],
  );
  return rows[0]?.revision_id ?? null;
}

/** Resolve a live document the caller can see. Trashed, purged or invisible documents are concealed. */
export async function visibleDoc(db: pg.Pool | Tx, fileId: string, caller: Employee, lock = ""): Promise<Visible> {
  const doc = await docFor(db, fileId, lock);
  if (!doc || (doc.state !== "active" && doc.state !== "pending")) throw notFound();
  const access = await loadAccess(db, doc.workspace_id, caller.id);
  const role = roleIn(access, doc.parent_id);
  if (role === "none") throw notFound();
  const reviewing = await reviewingRevision(db, doc.id, caller.id);
  // Viewers only know documents with an effective revision, unless they review its active step (F02 FR3, F12).
  if (role === "viewer" && !doc.effective_revision_id && !reviewing) throw notFound();
  return { doc, access, contributor: role === "contributor", reviewing };
}

/** May the caller see this clean revision's bytes, remarks and history entry? */
export function canReadRevision(v: Visible, revision: { id: string; state: string }): boolean {
  return (v.contributor ? CLEAN_FOR_CONTRIBUTORS : CLEAN_FOR_VIEWERS).includes(revision.state) || revision.id === v.reviewing;
}

// ---------- F04: draft registration and holds (Transfer only) ----------

export type DraftInput = { objectKey: string; byteSize: number; sha256: string; scan: Record<string, unknown> };

type Candidate = {
  id: string;
  workspace_id: string;
  document_id: string;
  upload_id: string | null;
  author_id: string;
  state: string;
  byte_size: string;
  sha256: string;
  object_key: string | null;
  number: number | null;
  node_state: string;
  parent_id: string;
};

async function candidate(tx: Tx, candidateId: string): Promise<Candidate | undefined> {
  const { rows } = await tx.query<Candidate>(
    `SELECT r.id, r.workspace_id, r.document_id, r.upload_id, r.author_id, r.state, r.byte_size, r.sha256, r.object_key, r.number,
            n.state AS node_state, n.parent_id
       FROM revisions r JOIN nodes n ON n.id = r.document_id
      WHERE r.id = $1 FOR UPDATE OF r, n`,
    [candidateId],
  );
  return rows[0];
}

async function holdLocked(tx: Tx, c: Candidate, reason: string, actor: Actor) {
  await tx.query("UPDATE revisions SET state = 'held', hold_reason = $2 WHERE id = $1", [c.id, reason]);
  if (c.node_state === "pending") {
    // A new document that never got a draft gives its name back.
    const { rows } = await tx.query("SELECT 1 FROM revisions WHERE document_id = $1 AND state NOT IN ('released', 'held') LIMIT 1", [c.document_id]);
    if (!rows[0]) await tx.query("UPDATE nodes SET state = 'trashed', updated_at = now() WHERE id = $1", [c.document_id]);
  }
  await emit(tx, actor, "candidate.held", { candidateId: c.id, documentId: c.document_id, uploadId: c.upload_id, reason }, c.workspace_id, "denied");
}

/**
 * Record one immutable draft for a scanned candidate (F04 FR2). Idempotent by candidate and
 * clean locator (F04-A03, A06). Rechecks the uploader's current permission and the live
 * destination inside the transaction (F04-A08, F08-A03, F05-A08). Never touches the effective pointer.
 */
export async function registerDraft(pool: pg.Pool, candidateId: string, input: DraftInput, actor: Actor) {
  const outcome = await withTx(pool, async (tx) => {
    const c = await candidate(tx, candidateId);
    if (!c) throw notFound();
    if (c.object_key === input.objectKey && c.number !== null) return { ok: true as const, c };
    if (c.state !== "pending_registration") return { ok: false as const, code: "reservation_closed", c };
    if (Number(c.byte_size) !== input.byteSize || c.sha256 !== input.sha256) return { ok: false as const, code: "digest_mismatch", c };

    let reason: string | null = null;
    if (c.node_state !== "active" && c.node_state !== "pending") reason = "document_trashed";
    else {
      try {
        const access = await loadAccess(tx, c.workspace_id, c.author_id);
        if (roleIn(access, c.parent_id) !== "contributor") reason = "uploader_access_revoked";
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) reason = "uploader_access_revoked";
        else throw err;
      }
      const { rows: active } = await tx.query("SELECT 1 FROM principals WHERE id = $1 AND status = 'active'", [c.author_id]);
      if (!active[0]) reason = "uploader_access_revoked";
    }
    if (reason) {
      await holdLocked(tx, c, reason, actor);
      return { ok: false as const, code: reason, c };
    }

    const {
      rows: [n],
    } = await tx.query<{ next: number }>("SELECT coalesce(max(number), 0) + 1 AS next FROM revisions WHERE document_id = $1", [c.document_id]);
    await tx.query(
      `UPDATE revisions SET state = 'draft', number = $2, object_key = $3, scan = $4, registered_at = now(), reserved_until = NULL
        WHERE id = $1`,
      [c.id, n!.next, input.objectKey, input.scan],
    );
    await tx.query("UPDATE workspaces SET charged_bytes = charged_bytes + $2 WHERE id = $1", [c.workspace_id, c.byte_size]);
    if (c.node_state === "pending") await tx.query("UPDATE nodes SET state = 'active', updated_at = now() WHERE id = $1", [c.document_id]);
    await emit(tx, actor, "draft.registered", { candidateId: c.id, documentId: c.document_id, number: n!.next, byteSize: Number(c.byte_size), scan: input.scan }, c.workspace_id);
    return { ok: true as const, c: { ...c, number: n!.next } };
  });
  if (!outcome.ok) throw conflict(outcome.code, "The candidate cannot become a draft.");
  return { candidateId, documentId: outcome.c.document_id, number: outcome.c.number, state: "draft" };
}

/** Hold an unregistered candidate (unsafe, unreadable, stale or inconsistent input). Releases its quota reservation. */
export async function holdCandidate(pool: pg.Pool, candidateId: string, reason: string, actor: Actor) {
  return withTx(pool, async (tx) => {
    const c = await candidate(tx, candidateId);
    if (!c) throw notFound();
    if (c.state === "held") return { candidateId, state: "held" };
    if (c.state !== "reserved" && c.state !== "pending_registration") throw conflict("already_registered", "A registered draft cannot be held.");
    await holdLocked(tx, c, reason, actor);
    return { candidateId, state: "held" };
  });
}

// ---------- F05: document view and version history ----------

function abilities(access: Access, doc: Doc) {
  const role = roleIn(access, doc.parent_id);
  return { role, canWrite: role === "contributor", canAdmin: access.workspaceRole === "admin" };
}

export async function getDocument(pool: pg.Pool, fileId: string, caller: Employee) {
  const { doc, access, reviewing } = await visibleDoc(pool, fileId, caller);
  const { rows } = await pool.query<{ number: number; byte_size: string; media_type: string | null; approved_at: Date | null; sha256: string }>(
    "SELECT number, byte_size, media_type, approved_at, sha256 FROM revisions WHERE id = $1",
    [doc.effective_revision_id],
  );
  const eff = rows[0];
  return {
    id: doc.id,
    workspaceId: doc.workspace_id,
    folderId: doc.parent_id,
    name: doc.name,
    recordVersion: doc.record_version,
    effectiveRevision: eff
      ? { id: doc.effective_revision_id!, number: eff.number, byteSize: Number(eff.byte_size), mediaType: eff.media_type, sha256: eff.sha256, approvedAt: eff.approved_at?.toISOString() ?? null }
      : null,
    breadcrumbs: visibleTrail(access, doc.parent_id),
    access: { ...abilities(access, doc), reviewingRevisionId: reviewing },
  };
}

type VersionRow = {
  id: string;
  number: number | null;
  state: string;
  byte_size: string;
  sha256: string;
  media_type: string | null;
  author_id: string;
  author_name: string;
  created_at: Date;
  registered_at: Date | null;
  approved_at: Date | null;
  restored_from_revision_id: string | null;
  restored_from_number: number | null;
  hold_reason: string | null;
};

export async function listVersions(pool: pg.Pool, fileId: string, caller: Employee) {
  const v = await visibleDoc(pool, fileId, caller);
  const { doc, contributor } = v;
  const states = contributor ? [...CLEAN_FOR_CONTRIBUTORS, ...PROCESSING] : [...CLEAN_FOR_VIEWERS, "in_review"];
  const { rows } = await pool.query<VersionRow>(
    `SELECT r.id, r.number, r.state, r.byte_size, r.sha256, r.media_type, r.author_id, p.display_name AS author_name,
            r.created_at, r.registered_at, r.approved_at, r.restored_from_revision_id, src.number AS restored_from_number, r.hold_reason
       FROM revisions r
       JOIN principals p ON p.id = r.author_id
       LEFT JOIN revisions src ON src.id = r.restored_from_revision_id
      WHERE r.document_id = $1 AND r.state = ANY($2)
      ORDER BY r.number DESC NULLS FIRST, r.created_at DESC`,
    [doc.id, states],
  );
  return {
    documentId: doc.id,
    effectiveRevisionId: doc.effective_revision_id,
    items: rows.filter((r) => contributor || canReadRevision(v, r)).map((r) => ({
      id: r.id,
      number: r.number,
      state: r.state,
      isEffective: r.id === doc.effective_revision_id,
      byteSize: Number(r.byte_size),
      sha256: r.sha256,
      mediaType: r.media_type,
      author: { id: r.author_id, displayName: r.author_name },
      createdAt: r.created_at.toISOString(),
      registeredAt: r.registered_at?.toISOString() ?? null,
      approvedAt: r.approved_at?.toISOString() ?? null,
      restoredFrom: r.restored_from_revision_id ? { id: r.restored_from_revision_id, number: r.restored_from_number } : null,
      holdReason: r.hold_reason,
      downloadable: canReadRevision(v, r),
    })),
  };
}

// ---------- F05: restore earlier bytes, trash, restore from trash ----------

/** Earlier bytes become a fresh draft; nothing inherits approval (F05-A02, F12-A07). */
export async function restoreVersion(
  pool: pg.Pool,
  fileId: string,
  versionId: string,
  input: { expectedEffectiveRevisionId: string | null },
  caller: Employee,
  idempotencyKey?: string,
) {
  return withTx(pool, async (tx) => {
    const { doc, access } = await visibleDoc(tx, fileId, caller, "FOR UPDATE");
    requireRole(access, doc.parent_id, "contributor");
    return idempotent(tx, `${doc.workspace_id}/${caller.id}/version.restore`, idempotencyKey, { fileId, versionId, expected: input.expectedEffectiveRevisionId }, async () => {
      if ((input.expectedEffectiveRevisionId ?? null) !== doc.effective_revision_id) {
        throw conflict("stale_effective_revision", "This document has a newer approved revision. Refresh and try again.");
      }
      const {
        rows: [src],
      } = await tx.query<{ id: string; number: number; state: string; object_key: string | null; byte_size: string; sha256: string; media_type: string | null }>(
        "SELECT id, number, state, object_key, byte_size, sha256, media_type FROM revisions WHERE id = $1 AND document_id = $2",
        [versionId, doc.id],
      );
      if (!src || !CLEAN_FOR_CONTRIBUTORS.includes(src.state) || !src.object_key) throw notFound();
      const {
        rows: [n],
      } = await tx.query<{ next: number }>("SELECT coalesce(max(number), 0) + 1 AS next FROM revisions WHERE document_id = $1", [doc.id]);
      // Shares the immutable object: no second storage charge (F05-A07).
      const {
        rows: [rev],
      } = await tx.query<{ id: string }>(
        `INSERT INTO revisions (workspace_id, document_id, number, state, byte_size, sha256, media_type, object_key, author_id,
                                restored_from_revision_id, registered_at)
         VALUES ($1, $2, $3, 'draft', $4, $5, $6, $7, $8, $9, now()) RETURNING id`,
        [doc.workspace_id, doc.id, n!.next, src.byte_size, src.sha256, src.media_type, src.object_key, caller.id, src.id],
      );
      await emit(tx, caller, "version.restored", { documentId: doc.id, revisionId: rev!.id, number: n!.next, restoredFrom: src.id }, doc.workspace_id);
      return { id: rev!.id, documentId: doc.id, number: n!.next, state: "draft", restoredFrom: { id: src.id, number: src.number } };
    });
  });
}

/** Hide the document, release its name, close old guest grants (share generation). Recoverable within retention. */
export async function trashDocument(pool: pg.Pool, fileId: string, caller: Employee) {
  return withTx(pool, async (tx) => {
    const doc = await docFor(tx, fileId, "FOR UPDATE");
    if (!doc || doc.state === "purged") throw notFound();
    const access = await loadAccess(tx, doc.workspace_id, caller.id);
    if (roleIn(access, doc.parent_id) === "none") throw notFound();
    requireRole(access, doc.parent_id, "contributor");
    if (doc.state === "trashed") return { id: doc.id, state: "trashed" };
    if (doc.state !== "active") throw conflict("not_trashable", "This document is still being uploaded.");
    // Trash ends any active review; a late decision can never revive it (F05 FR3, F12-A06).
    const { rows: closed } = await tx.query<{ revision_id: string }>(
      `UPDATE reviews SET state = 'canceled', cancel_reason = 'document_trashed', closed_at = now(), record_version = record_version + 1
        WHERE document_id = $1 AND state = 'active' RETURNING revision_id`,
      [doc.id],
    );
    for (const c of closed) await tx.query("UPDATE revisions SET state = 'draft' WHERE id = $1 AND state = 'in_review'", [c.revision_id]);
    await tx.query(
      `UPDATE nodes SET state = 'trashed', trashed_at = now(), trashed_by = $2, share_generation = share_generation + 1,
              record_version = record_version + 1, updated_at = now() WHERE id = $1`,
      [doc.id, caller.id],
    );
    await emit(tx, caller, "document.trashed", { documentId: doc.id, shareGeneration: doc.share_generation + 1 }, doc.workspace_id);
    return { id: doc.id, state: "trashed" };
  });
}

export async function restoreFromTrash(pool: pg.Pool, fileId: string, input: { folderId?: string }, caller: Employee) {
  return claimingName(() =>
    withTx(pool, async (tx) => {
      const doc = await docFor(tx, fileId, "FOR UPDATE");
      if (!doc || doc.state === "active" || doc.state === "pending") throw notFound();
      const access = await loadAccess(tx, doc.workspace_id, caller.id);
      if (doc.state === "purged") throw notFound();
      const {
        rows: [w],
      } = await tx.query<{ expired: boolean }>(
        "SELECT $2::timestamptz + make_interval(days => trash_retention_days) <= now() AS expired FROM workspaces WHERE id = $1",
        [doc.workspace_id, doc.trashed_at],
      );
      if (w!.expired) throw conflict("retention_expired", "This document is past its trash retention period.");
      requireRole(access, doc.parent_id, "contributor"); // authority on the trash item
      let parent = doc.parent_id;
      let ancestors: string[] | null = null;
      if (input.folderId && input.folderId !== doc.parent_id) {
        const dest = access.folders.get(input.folderId);
        if (!dest) throw notFound();
        requireRole(access, dest.id, "contributor"); // and on the destination
        parent = dest.id;
        ancestors = [...dest.ancestors, dest.id];
      }
      // Reinstates the previously effective revision; old grants and reviews stay closed (F05-A03).
      await tx.query(
        `UPDATE nodes SET state = 'active', trashed_at = NULL, trashed_by = NULL, parent_id = $2, ancestors = coalesce($3, ancestors),
                record_version = record_version + 1, updated_at = now() WHERE id = $1`,
        [doc.id, parent, ancestors],
      );
      await emit(tx, caller, "document.restored_from_trash", { documentId: doc.id, folderId: parent }, doc.workspace_id);
      return { id: doc.id, folderId: parent, state: "active" };
    }),
  );
}

export async function listTrash(pool: pg.Pool, workspaceId: string, caller: Employee) {
  const access = await loadAccess(pool, workspaceId, caller.id);
  const contributorFolders = [...access.roles].filter(([, r]) => r === "contributor").map(([id]) => id);
  const { rows } = await pool.query<{ id: string; name: string; parent_id: string; trashed_at: Date; trashed_by_name: string | null; purge_after: Date }>(
    `SELECT n.id, n.name, n.parent_id, n.trashed_at, p.display_name AS trashed_by_name,
            n.trashed_at + make_interval(days => w.trash_retention_days) AS purge_after
       FROM nodes n JOIN workspaces w ON w.id = n.workspace_id LEFT JOIN principals p ON p.id = n.trashed_by
      WHERE n.workspace_id = $1 AND n.kind = 'document' AND n.state = 'trashed' AND n.trashed_at IS NOT NULL
        AND n.parent_id = ANY($2::uuid[])
      ORDER BY n.trashed_at DESC, n.id LIMIT 200`,
    [workspaceId, contributorFolders],
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      name: r.name,
      folderId: r.parent_id,
      trashedAt: r.trashed_at.toISOString(),
      trashedBy: r.trashed_by_name,
      purgeAfter: r.purge_after.toISOString(),
    })),
  };
}

// ---------- F05: purge after retention ----------

/**
 * Move documents past retention to 'purged' and queue each exact object no live revision
 * references (F05-A04). Serialized with restore-from-trash by the node row lock (F05-A06).
 * Revision rows and decision evidence stay.
 */
export async function queuePurges(pool: pg.Pool, actor: Actor, limit = 100): Promise<{ documents: number; objects: number }> {
  const { rows: due } = await pool.query<{ id: string }>(
    `SELECT n.id FROM nodes n JOIN workspaces w ON w.id = n.workspace_id
      WHERE n.kind = 'document' AND n.state = 'trashed' AND n.trashed_at IS NOT NULL
        AND n.trashed_at + make_interval(days => w.trash_retention_days) <= now()
      LIMIT $1`,
    [limit],
  );
  let objects = 0;
  for (const { id } of due) {
    objects += await withTx(pool, async (tx) => {
      const doc = await docFor(tx, id, "FOR UPDATE");
      if (!doc || doc.state !== "trashed") return 0; // a restore won the race
      await tx.query("UPDATE nodes SET state = 'purged', updated_at = now() WHERE id = $1", [id]);
      const { rows: keys } = await tx.query<{ object_key: string }>(
        `INSERT INTO purge_intents (workspace_id, document_id, object_key)
         SELECT DISTINCT $2::uuid, $1::uuid, r.object_key FROM revisions r
          WHERE r.document_id = $1 AND r.object_key IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM revisions o JOIN nodes on2 ON on2.id = o.document_id
                             WHERE o.object_key = r.object_key AND on2.state IN ('active', 'pending', 'trashed'))
         ON CONFLICT (object_key) DO NOTHING RETURNING object_key`,
        [id, doc.workspace_id],
      );
      await emit(tx, actor, "document.purged", { documentId: id, objects: keys.length }, doc.workspace_id);
      return keys.length;
    });
  }
  return { documents: due.length, objects };
}

export async function claimPurges(pool: pg.Pool, limit: number) {
  const { rows } = await pool.query<{ id: string; object_key: string }>(
    `UPDATE purge_intents SET state = 'claimed', claimed_until = now() + interval '5 minutes'
      WHERE id IN (SELECT id FROM purge_intents
                    WHERE state = 'queued' OR (state = 'claimed' AND claimed_until < now())
                    ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING id, object_key`,
    [limit],
  );
  return { items: rows.map((r) => ({ id: r.id, objectKey: r.object_key })) };
}

export async function completePurge(pool: pg.Pool, id: string, actor: Actor) {
  await withTx(pool, async (tx) => {
    const { rows } = await tx.query<{ workspace_id: string; object_key: string }>(
      "UPDATE purge_intents SET state = 'done', done_at = now() WHERE id = $1 AND state <> 'done' RETURNING workspace_id, object_key",
      [id],
    );
    if (rows[0]) await emit(tx, actor, "object.purged", { purgeId: id }, rows[0].workspace_id);
  });
}

// ---------- F06: download decisions (Transfer only) ----------

/**
 * Decide one exact downloadable revision for the caller (F06 FR1). An omitted version resolves
 * to the effective revision once; the caller pins that ID for retries (F06-A02).
 */
export async function authorizeDownload(pool: pg.Pool, input: { fileId: string; versionId?: string }, caller: Employee) {
  const v = await visibleDoc(pool, input.fileId, caller);
  const { doc } = v;
  const versionId = input.versionId ?? doc.effective_revision_id;
  if (!versionId) throw notFound();
  const { rows } = await pool.query<{ id: string; number: number; state: string; object_key: string | null; byte_size: string; sha256: string; media_type: string | null }>(
    "SELECT id, number, state, object_key, byte_size, sha256, media_type FROM revisions WHERE id = $1 AND document_id = $2",
    [versionId, doc.id],
  );
  const r = rows[0];
  if (!r || !canReadRevision(v, r) || !r.object_key) throw notFound();
  return {
    workspaceId: doc.workspace_id,
    fileId: doc.id,
    versionId: r.id,
    number: r.number,
    name: doc.name,
    objectKey: r.object_key,
    byteSize: Number(r.byte_size),
    sha256: r.sha256,
    mediaType: r.media_type,
  };
}

export function validateHoldReason(reason: string): string {
  if (!/^[a-z_]{3,40}$/.test(reason)) throw badRequest("invalid_reason");
  return reason;
}
