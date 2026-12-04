/**
 * F11 document remarks: append-only, document-wide or bound to one exact revision.
 * Visibility follows the revision a remark is attached to; a document-wide remark
 * follows the document. Remark text never goes into events or logs.
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { decodeCursor, encodeCursor } from "../../../internal/platform/cursor.ts";
import { withTx } from "../../../internal/platform/db.ts";
import { badRequest, notFound } from "../../../internal/platform/http.ts";
import { idempotent, type Employee } from "./catalog.ts";
import { canReadRevision, visibleDoc, type Visible } from "./revisions.ts";
import { emit } from "./store.ts";

const PAGE = 50;

export type RemarkInput = { text: string; scope: "document" | "revision"; revisionId?: string; correctsRemarkId?: string };

type Row = {
  id: string;
  revision_id: string | null;
  revision_number: number | null;
  revision_state: string | null;
  author_id: string;
  author_name: string;
  body: string;
  corrects_remark_id: string | null;
  created_at: Date;
  ts: string; // full-precision sort key for cursors
};

const visible = (v: Visible, r: Row) => r.revision_id === null || canReadRevision(v, { id: r.revision_id, state: r.revision_state! });

function toRemark(r: Row) {
  return {
    id: r.id,
    scope: r.revision_id ? ("revision" as const) : ("document" as const),
    revision: r.revision_id ? { id: r.revision_id, number: r.revision_number } : null,
    author: { id: r.author_id, displayName: r.author_name },
    text: r.body,
    correctsRemarkId: r.corrects_remark_id,
    createdAt: r.created_at.toISOString(),
  };
}

const SELECT = `SELECT m.id, m.revision_id, r.number AS revision_number, r.state AS revision_state, m.author_id,
                       p.display_name AS author_name, m.body, m.corrects_remark_id, m.created_at,
                       to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts
                  FROM remarks m JOIN principals p ON p.id = m.author_id LEFT JOIN revisions r ON r.id = m.revision_id`;

/** Oldest first, ordered by server time and ID. Optional filter to one revision's thread. */
export async function listRemarks(
  pool: pg.Pool,
  cursorKey: string,
  fileId: string,
  query: { revisionId?: string; cursor?: string },
  caller: Employee,
) {
  const v = await visibleDoc(pool, fileId, caller);
  const scope = { ws: v.doc.workspace_id, sub: caller.id, fp: createHash("sha256").update(`${fileId}/${query.revisionId ?? ""}`).digest("hex").slice(0, 16) };
  let after = { k: "", id: "00000000-0000-0000-0000-000000000000" };
  if (query.cursor) {
    const c = decodeCursor(cursorKey, query.cursor, scope);
    if (!c) throw badRequest("invalid_cursor");
    after = c;
  }
  // ponytail: filters visibility after the page query; a document with thousands of
  // remarks on drafts a reader cannot see could return short pages. Filter in SQL if it shows.
  const { rows } = await pool.query<Row>(
    `${SELECT}
      WHERE m.document_id = $1 AND ($2::uuid IS NULL OR m.revision_id = $2)
        AND (m.created_at, m.id) > (coalesce(nullif($3, '')::timestamptz, '-infinity'), $4::uuid)
      ORDER BY m.created_at, m.id LIMIT ${PAGE + 1}`,
    [v.doc.id, query.revisionId ?? null, after.k, after.id],
  );
  const more = rows.length > PAGE;
  const pageRows = rows.slice(0, PAGE);
  const last = pageRows.at(-1);
  return {
    items: pageRows.filter((r) => visible(v, r)).map(toRemark),
    nextCursor: more && last ? encodeCursor(cursorKey, scope, { k: last.ts, id: last.id }) : null,
  };
}

export async function addRemark(pool: pg.Pool, fileId: string, input: RemarkInput, caller: Employee, idempotencyKey?: string) {
  const text = input.text.trim();
  if (text.length < 1 || text.length > 4000) throw badRequest("invalid_text", "Remarks need 1-4,000 characters.");
  if ((input.scope === "revision") !== Boolean(input.revisionId)) throw badRequest("invalid_scope", "A revision remark needs a revision; a document-wide remark has none.");
  return withTx(pool, async (tx) => {
    const v = await visibleDoc(tx, fileId, caller, "FOR SHARE");
    return idempotent(tx, `${v.doc.workspace_id}/${caller.id}/${fileId}/remark.add`, idempotencyKey, input, async () => {
      if (input.revisionId) {
        // A revision of another document, or one the caller cannot read, looks like it does not exist (F11-A03).
        const { rows } = await tx.query<{ id: string; state: string }>("SELECT id, state FROM revisions WHERE id = $1 AND document_id = $2", [
          input.revisionId,
          v.doc.id,
        ]);
        if (!rows[0] || !canReadRevision(v, rows[0])) throw notFound();
      }
      if (input.correctsRemarkId) {
        const { rows } = await tx.query<Row>(`${SELECT} WHERE m.id = $1 AND m.document_id = $2`, [input.correctsRemarkId, v.doc.id]);
        if (!rows[0] || !visible(v, rows[0])) throw notFound();
      }
      const {
        rows: [row],
      } = await tx.query<{ id: string }>(
        `INSERT INTO remarks (workspace_id, document_id, revision_id, author_id, body, corrects_remark_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [v.doc.workspace_id, v.doc.id, input.revisionId ?? null, caller.id, text, input.correctsRemarkId ?? null],
      );
      // IDs only: the text stays in Library (F11 NFR1).
      await emit(tx, caller, "remark.added", { remarkId: row!.id, documentId: v.doc.id, revisionId: input.revisionId ?? null, correctsRemarkId: input.correctsRemarkId ?? null }, v.doc.workspace_id);
      const { rows } = await tx.query<Row>(`${SELECT} WHERE m.id = $1`, [row!.id]);
      return toRemark(rows[0]!);
    });
  });
}
