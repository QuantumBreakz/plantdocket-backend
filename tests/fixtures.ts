// Shared synthetic fixtures for integration tests (real PostgreSQL, random names per run).
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { AUTH_HEADER, signCaller } from "../internal/platform/identity.ts";
import * as store from "../services/library/src/store.ts";

export const PASSWORD = "correct horse battery staple";
export const op: store.Actor = { type: "operator", id: "test" };

export function fixtures(pool: pg.Pool, webKey: string) {
  const run = randomUUID().slice(0, 8);

  async function person(name: string): Promise<string> {
    const { activationToken } = await store.provisionAccount(pool, { email: `${name}-${run}@t.test`, displayName: `${name} ${run}` }, op);
    return store.redeemSecret(pool, activationToken, PASSWORD, op);
  }

  const as = (principalId: string | null, service = "web") => ({ [AUTH_HEADER]: signCaller(service, webKey, principalId) });

  async function workspace(name: string, adminId: string, members: Record<string, store.Role> = {}) {
    const { rows } = await pool.query<{ email: string }>("SELECT email FROM principals WHERE id = $1", [adminId]);
    const ws = await store.createWorkspace(pool, `${name}-${run}`, rows[0]!.email, op);
    for (const [id, role] of Object.entries(members)) {
      await store.setMembership(pool, ws, id, role, { ...op, type: "employee", id: adminId });
    }
    const { rows: w } = await pool.query<{ root_folder_id: string }>("SELECT root_folder_id FROM workspaces WHERE id = $1", [ws]);
    return { id: ws, root: w[0]!.root_folder_id };
  }

  /** A document with an effective approved revision, inserted directly (approval arrives in Phase 4). */
  async function approvedDoc(ws: string, parentId: string, name: string, authorId: string, opts: { mediaType?: string; approvedAt?: string; state?: string } = {}) {
    const { rows: p } = await pool.query<{ ancestors: string[] }>("SELECT ancestors FROM nodes WHERE id = $1", [parentId]);
    const { rows: n } = await pool.query<{ id: string }>(
      `INSERT INTO nodes (workspace_id, parent_id, kind, name, name_key, ancestors, created_by, state)
       VALUES ($1, $2, 'document', $3, lower($3), $4, $5, $6) RETURNING id`,
      [ws, parentId, name, [...p[0]!.ancestors, parentId], authorId, opts.state ?? "active"],
    );
    const docId = n[0]!.id;
    const { rows: r } = await pool.query<{ id: string }>(
      `INSERT INTO revisions (workspace_id, document_id, number, state, byte_size, sha256, media_type, author_id, approved_at)
       VALUES ($1, $2, 1, 'effective', 1024, $3, $4, $5, $6) RETURNING id`,
      [ws, docId, createHash("sha256").update(name).digest("hex"), opts.mediaType ?? "application/pdf", authorId, opts.approvedAt ?? new Date().toISOString()],
    );
    await pool.query("UPDATE nodes SET effective_revision_id = $2 WHERE id = $1", [docId, r[0]!.id]);
    return { docId, revisionId: r[0]!.id };
  }

  /** A document whose only revision is in the given non-effective state (pending/draft fixtures). */
  async function unapprovedDoc(ws: string, parentId: string, name: string, authorId: string, revisionState: string, nodeState = "active") {
    const { rows: p } = await pool.query<{ ancestors: string[] }>("SELECT ancestors FROM nodes WHERE id = $1", [parentId]);
    const { rows: n } = await pool.query<{ id: string }>(
      `INSERT INTO nodes (workspace_id, parent_id, kind, name, name_key, ancestors, created_by, state)
       VALUES ($1, $2, 'document', $3, lower($3), $4, $5, $6) RETURNING id`,
      [ws, parentId, name, [...p[0]!.ancestors, parentId], authorId, nodeState],
    );
    await pool.query(
      `INSERT INTO revisions (workspace_id, document_id, state, byte_size, sha256, author_id) VALUES ($1, $2, $3, 10, $4, $5)`,
      [ws, n[0]!.id, revisionState, "0".repeat(64), authorId],
    );
    return n[0]!.id;
  }

  return { run, person, as, workspace, approvedDoc, unapprovedDoc };
}
