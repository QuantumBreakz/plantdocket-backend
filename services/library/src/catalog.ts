/**
 * F02 folders, browse and metadata search; F08 folder permission administration.
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { decodeCursor, encodeCursor, type CursorScope } from "../../../internal/platform/cursor.ts";
import { withTx, type Tx } from "../../../internal/platform/db.ts";
import { badRequest, conflict, notFound } from "../../../internal/platform/http.ts";
import {
  ceilingOf,
  loadAccess,
  readableFolders,
  requireAdmin,
  requireRole,
  roleIn,
  visibleTrail,
  type Access,
  type ContentRole,
} from "./policy.ts";
import { emit, type Actor, type Role } from "./store.ts";

export type Employee = Actor & { type: "employee"; id: string };
const PAGE_DEFAULT = 50;
const PAGE_MAX = 100;

// ---------- names ----------

/** 1–255 chars after trim/NFKC; no separators or control characters. Key is case-folded. */
export function normalizeName(raw: string): { name: string; key: string } {
  const name = raw.normalize("NFKC").trim();
  if (name.length < 1 || name.length > 255 || /[/\\\p{Cc}]/u.test(name) || name === "." || name === "..") {
    throw badRequest("invalid_name", "Names need 1-255 characters and cannot contain / \\ or control characters.");
  }
  return { name, key: name.toLowerCase() };
}

const isNameClaim = (err: unknown) =>
  (err as { code?: string; constraint?: string }).code === "23505" &&
  (err as { constraint?: string }).constraint === "nodes_name_claim";

export const nameConflict = () => conflict("name_conflict", "That name is already in use in this folder.");

/** Run a write; map a lost name-claim race to the stable 409. */
export async function claimingName<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isNameClaim(err)) throw nameConflict();
    throw err;
  }
}

// ---------- idempotency (00-service-contracts) ----------

export async function idempotent<T extends object>(
  tx: Tx,
  scope: string,
  key: string | undefined,
  request: unknown,
  run: () => Promise<T>,
): Promise<T> {
  if (!key) return run();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) throw badRequest("invalid_idempotency_key");
  const fingerprint = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  // Serializes competing claims for the same key.
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1 || '/' || $2))", [scope, key]);
  const {
    rows: [prior],
  } = await tx.query<{ fingerprint: string; response: T }>(
    "SELECT fingerprint, response FROM idempotency_keys WHERE scope = $1 AND key = $2",
    [scope, key],
  );
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw conflict("idempotency_conflict", "This key was used with a different request.");
    return prior.response;
  }
  const result = await run();
  await tx.query("INSERT INTO idempotency_keys (scope, key, fingerprint, response) VALUES ($1, $2, $3, $4)", [
    scope,
    key,
    fingerprint,
    result,
  ]);
  return result;
}

// ---------- workspace and folders ----------

type FolderNode = { id: string; workspace_id: string; kind: string; name: string; record_version: number; parent_id: string | null; ancestors: string[]; restricted: boolean; policy_revision: number };

async function folderIn(db: pg.Pool | Tx, workspaceId: string, folderId: string, lock = ""): Promise<FolderNode> {
  const {
    rows: [f],
  } = await db.query<FolderNode>(
    `SELECT id, workspace_id, kind, name, record_version, parent_id, ancestors, restricted, policy_revision
       FROM nodes WHERE id = $1 AND workspace_id = $2 AND kind = 'folder' AND state <> 'trashed' ${lock}`,
    [folderId, workspaceId],
  );
  if (!f) throw notFound();
  return f;
}

function abilities(access: Access, folderId: string) {
  const role = roleIn(access, folderId);
  return { role, canWrite: role === "contributor", canAdmin: access.workspaceRole === "admin" };
}

export async function getWorkspace(pool: pg.Pool, workspaceId: string, caller: Employee) {
  const access = await loadAccess(pool, workspaceId, caller.id);
  const {
    rows: [w],
  } = await pool.query<{ name: string }>("SELECT name FROM workspaces WHERE id = $1", [workspaceId]);
  return { id: workspaceId, name: w!.name, rootFolderId: access.rootFolderId, role: access.workspaceRole };
}

export async function getFolder(pool: pg.Pool, workspaceId: string, folderId: string, caller: Employee) {
  const access = await loadAccess(pool, workspaceId, caller.id);
  const f = await folderIn(pool, workspaceId, folderId);
  requireRole(access, folderId, "viewer");
  return {
    id: f.id,
    name: f.name,
    recordVersion: f.record_version,
    isRoot: f.parent_id === null,
    restricted: f.restricted,
    breadcrumbs: visibleTrail(access, folderId),
    access: abilities(access, folderId),
  };
}

export async function createFolder(
  pool: pg.Pool,
  workspaceId: string,
  input: { parentId: string; name: string },
  caller: Employee,
  idempotencyKey?: string,
) {
  const { name, key } = normalizeName(input.name);
  return claimingName(() =>
    withTx(pool, async (tx) => {
      // Shared lock: waits for an in-flight policy or membership change (they take FOR UPDATE).
      await tx.query("SELECT 1 FROM workspaces WHERE id = $1 FOR SHARE", [workspaceId]);
      const access = await loadAccess(tx, workspaceId, caller.id);
      const parent = await folderIn(tx, workspaceId, input.parentId);
      requireRole(access, parent.id, "contributor");
      return idempotent(tx, `${workspaceId}/${caller.id}/folder.create`, idempotencyKey, { parentId: parent.id, name }, async () => {
        const {
          rows: [row],
        } = await tx.query<{ id: string; record_version: number }>(
          `INSERT INTO nodes (workspace_id, parent_id, kind, name, name_key, ancestors, created_by)
           VALUES ($1, $2, 'folder', $3, $4, $5, $6) RETURNING id, record_version`,
          [workspaceId, parent.id, name, key, [...parent.ancestors, parent.id], caller.id],
        );
        await emit(tx, caller, "folder.created", { folderId: row!.id, parentId: parent.id }, workspaceId);
        return { id: row!.id, parentId: parent.id, name, recordVersion: row!.record_version };
      });
    }),
  );
}

export async function renameFolder(
  pool: pg.Pool,
  workspaceId: string,
  folderId: string,
  input: { name: string; recordVersion: number },
  caller: Employee,
) {
  const { name, key } = normalizeName(input.name);
  return claimingName(() =>
    withTx(pool, async (tx) => {
      await tx.query("SELECT 1 FROM workspaces WHERE id = $1 FOR SHARE", [workspaceId]);
      const access = await loadAccess(tx, workspaceId, caller.id);
      const f = await folderIn(tx, workspaceId, folderId, "FOR UPDATE");
      requireRole(access, folderId, "contributor");
      if (f.parent_id === null) throw badRequest("root_rename", "The workspace root folder cannot be renamed.");
      const result = { id: f.id, name, recordVersion: f.record_version };
      if (f.name === name && f.record_version === input.recordVersion) return result; // identical repeat
      if (f.record_version !== input.recordVersion) throw conflict("version_conflict", "This folder changed. Refresh and try again.");
      await tx.query("UPDATE nodes SET name = $2, name_key = $3, record_version = record_version + 1, updated_at = now() WHERE id = $1", [
        f.id,
        name,
        key,
      ]);
      await emit(tx, caller, "folder.renamed", { folderId: f.id }, workspaceId);
      return { ...result, recordVersion: f.record_version + 1 };
    }),
  );
}

// ---------- listing and search ----------

type Row = {
  id: string;
  kind: "folder" | "document";
  name: string;
  name_key: string;
  state: string;
  category: string | null;
  site_reference: string | null;
  updated_at: Date;
  record_version: number;
  rev_id: string | null;
  rev_number: number | null;
  byte_size: string | null;
  media_type: string | null;
  approved_at: Date | null;
  parent_id: string | null;
  has_draft: boolean;
};

const ROW_SELECT = `
  n.id, n.kind, n.name, n.name_key, n.state, n.category, n.site_reference, n.updated_at, n.record_version, n.parent_id,
  r.id AS rev_id, r.number AS rev_number, r.byte_size, r.media_type, r.approved_at,
  EXISTS (SELECT 1 FROM revisions d WHERE d.document_id = n.id AND d.state IN ('draft', 'in_review', 'returned')) AS has_draft`;

function toItem(r: Row) {
  return r.kind === "folder"
    ? { kind: "folder" as const, id: r.id, name: r.name, recordVersion: r.record_version, updatedAt: r.updated_at.toISOString() }
    : {
        kind: "document" as const,
        id: r.id,
        folderId: r.parent_id!,
        name: r.name,
        // approved: has an effective revision; draft: only unapproved clean revisions; pending: still uploading or scanning
        status: r.rev_id ? ("approved" as const) : r.has_draft ? ("draft" as const) : ("pending" as const),
        category: r.category,
        siteReference: r.site_reference,
        effectiveRevision: r.rev_id
          ? { id: r.rev_id, number: r.rev_number, byteSize: Number(r.byte_size), mediaType: r.media_type, approvedAt: r.approved_at!.toISOString() }
          : null,
        updatedAt: r.updated_at.toISOString(),
      };
}

function pageSize(limit: number | undefined): number {
  return Math.min(Math.max(limit ?? PAGE_DEFAULT, 1), PAGE_MAX);
}

function seek(cursorKey: string, cursor: string | undefined, scope: CursorScope): { k: string; id: string } {
  if (!cursor) return { k: "", id: "00000000-0000-0000-0000-000000000000" };
  const c = decodeCursor(cursorKey, cursor, scope);
  if (!c) throw badRequest("invalid_cursor", "This page link expired or does not match. Start from the first page.");
  return c;
}

function page(rows: Row[], size: number, cursorKey: string, scope: CursorScope) {
  const items = rows.slice(0, size);
  const last = items.at(-1);
  return {
    items: items.map(toItem),
    nextCursor: rows.length > size && last ? encodeCursor(cursorKey, scope, { k: last.name_key, id: last.id }) : null,
  };
}

export async function listChildren(
  pool: pg.Pool,
  cursorKey: string,
  workspaceId: string,
  folderId: string,
  q: { cursor?: string; limit?: number },
  caller: Employee,
) {
  const access = await loadAccess(pool, workspaceId, caller.id);
  await folderIn(pool, workspaceId, folderId);
  requireRole(access, folderId, "viewer");
  const scope = { ws: workspaceId, sub: caller.id, fp: `children:${folderId}` };
  const after = seek(cursorKey, q.cursor, scope);
  const size = pageSize(q.limit);
  const { rows } = await pool.query<Row>(
    `SELECT ${ROW_SELECT}
       FROM nodes n LEFT JOIN revisions r ON r.id = n.effective_revision_id
      WHERE n.parent_id = $1 AND n.state IN ('active', 'pending')
        AND (n.kind = 'document' OR n.id = ANY($2::uuid[]))
        AND (n.kind = 'folder' OR n.effective_revision_id IS NOT NULL OR $3)
        AND (n.name_key, n.id) > ($4, $5::uuid)
      ORDER BY n.name_key, n.id
      LIMIT $6`,
    [folderId, readableFolders(access), roleIn(access, folderId) === "contributor", after.k, after.id, size + 1],
  );
  return page(rows, size, cursorKey, scope);
}

export type SearchQuery = { q?: string; type?: string; from?: string; to?: string; cursor?: string; limit?: number };

export async function search(pool: pg.Pool, cursorKey: string, workspaceId: string, query: SearchQuery, caller: Employee) {
  const access = await loadAccess(pool, workspaceId, caller.id);
  const term = query.q ? query.q.normalize("NFKC").trim().toLowerCase().slice(0, 200) : "";
  const parseDate = (v?: string) => {
    if (!v) return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw badRequest("invalid_date", "Dates must be ISO 8601.");
    return d.toISOString();
  };
  const from = parseDate(query.from);
  const to = parseDate(query.to);
  const filters = { q: term, type: query.type ?? null, from, to };
  const scope = { ws: workspaceId, sub: caller.id, fp: createHash("sha256").update(JSON.stringify(filters)).digest("base64url") };
  const after = seek(cursorKey, query.cursor, scope);
  const size = pageSize(query.limit);
  const like = term ? `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const { rows } = await pool.query<Row>(
    `SELECT ${ROW_SELECT}
       FROM nodes n JOIN revisions r ON r.id = n.effective_revision_id
      WHERE n.workspace_id = $1 AND n.kind = 'document' AND n.state = 'active'
        AND n.parent_id = ANY($2::uuid[])
        AND ($3::text IS NULL OR n.name_key LIKE $3 ESCAPE '\\')
        AND ($4::text IS NULL OR r.media_type = $4)
        AND ($5::timestamptz IS NULL OR r.approved_at >= $5)
        AND ($6::timestamptz IS NULL OR r.approved_at < $6)
        AND (n.name_key, n.id) > ($7, $8::uuid)
      ORDER BY n.name_key, n.id
      LIMIT $9`,
    [workspaceId, readableFolders(access), like, filters.type, from, to, after.k, after.id, size + 1],
  );
  return page(rows, size, cursorKey, scope);
}

// ---------- folder permissions (admins) ----------

export async function getPermissions(pool: pg.Pool | Tx, workspaceId: string, folderId: string, caller: Employee) {
  const access = await loadAccess(pool, workspaceId, caller.id);
  requireAdmin(access);
  const f = await folderIn(pool, workspaceId, folderId);
  const { rows } = await pool.query<{ principal_id: string; display_name: string; role: ContentRole }>(
    `SELECT g.principal_id, p.display_name, g.role FROM folder_grants g JOIN principals p ON p.id = g.principal_id
      WHERE g.folder_id = $1 ORDER BY p.display_name, p.id`,
    [folderId],
  );
  return {
    folderId,
    name: f.name,
    isRoot: f.parent_id === null,
    policyRevision: f.policy_revision,
    restricted: f.restricted,
    grants: rows.map((r) => ({ principalId: r.principal_id, displayName: r.display_name, role: r.role })),
  };
}

export async function setPermissions(
  pool: pg.Pool,
  workspaceId: string,
  folderId: string,
  input: { policyRevision: number; restricted: boolean; grants: { principalId: string; role: ContentRole }[]; reason?: string },
  caller: Employee,
) {
  return withTx(pool, async (tx) => {
    // Exclusive: serializes with membership changes and every permission-dependent write.
    await tx.query("SELECT 1 FROM workspaces WHERE id = $1 FOR UPDATE", [workspaceId]);
    const access = await loadAccess(tx, workspaceId, caller.id);
    requireAdmin(access);
    const f = await folderIn(tx, workspaceId, folderId, "FOR UPDATE");
    if (f.policy_revision !== input.policyRevision) throw conflict("stale_policy", "Permissions changed since you loaded them. Refresh and try again.");
    if (f.parent_id === null && input.restricted) throw badRequest("root_restricted", "The workspace root cannot be restricted.");

    const ids = input.grants.map((g) => g.principalId);
    if (new Set(ids).size !== ids.length) throw badRequest("duplicate_grant", "Each person can appear once.");
    const { rows: members } = await tx.query<{ principal_id: string; role: Role }>(
      `SELECT m.principal_id, m.role FROM memberships m JOIN principals p ON p.id = m.principal_id
        WHERE m.workspace_id = $1 AND m.principal_id = ANY($2::uuid[]) AND p.status = 'active'`,
      [workspaceId, ids],
    );
    const ceiling = new Map(members.map((m) => [m.principal_id, ceilingOf(m.role)]));
    for (const g of input.grants) {
      const max = ceiling.get(g.principalId);
      if (!max) throw badRequest("invalid_principal", "Grants can only name active members of this workspace.");
      if (g.role === "contributor" && max !== "contributor") {
        throw badRequest("grant_exceeds_role", "A grant cannot exceed the person's workspace role.");
      }
    }

    await tx.query("DELETE FROM folder_grants WHERE folder_id = $1", [folderId]);
    for (const g of input.grants) {
      await tx.query("INSERT INTO folder_grants (folder_id, principal_id, role) VALUES ($1, $2, $3)", [folderId, g.principalId, g.role]);
    }
    await tx.query("UPDATE nodes SET restricted = $2, policy_revision = policy_revision + 1, updated_at = now() WHERE id = $1", [
      folderId,
      input.restricted,
    ]);
    await emit(
      tx,
      caller,
      "folder.policy_changed",
      { folderId, restricted: input.restricted, grants: input.grants, reason: input.reason ?? null, policyRevision: f.policy_revision + 1 },
      workspaceId,
    );
    return getPermissions(tx, workspaceId, folderId, caller);
  });
}

// ---------- members (admins) ----------

export async function listMembers(pool: pg.Pool, workspaceId: string, caller: Employee) {
  requireAdmin(await loadAccess(pool, workspaceId, caller.id));
  const { rows } = await pool.query<{ principal_id: string; display_name: string; email: string; role: Role; status: string }>(
    `SELECT m.principal_id, p.display_name, p.email, m.role, p.status FROM memberships m JOIN principals p ON p.id = m.principal_id
      WHERE m.workspace_id = $1 ORDER BY p.display_name, p.id`,
    [workspaceId],
  );
  return {
    items: rows.map((r) => ({ principalId: r.principal_id, displayName: r.display_name, email: r.email, role: r.role, status: r.status })),
  };
}

/** Exact-email lookup for admins adding a member. No partial matching, so no directory enumeration. */
export async function findPrincipal(pool: pg.Pool, workspaceId: string, email: string, caller: Employee) {
  requireAdmin(await loadAccess(pool, workspaceId, caller.id));
  const {
    rows: [p],
  } = await pool.query<{ id: string; display_name: string }>(
    "SELECT id, display_name FROM principals WHERE email = $1 AND status <> 'disabled'",
    [email.trim().toLowerCase()],
  );
  if (!p) throw notFound();
  return { principalId: p.id, displayName: p.display_name };
}
