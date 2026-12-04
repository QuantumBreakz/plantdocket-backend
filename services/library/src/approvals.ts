/**
 * F12 revision review and approval. Library owns templates, routing, submissions, step
 * decisions and the effective pointer. A submission snapshots its template's ordered steps;
 * every decision rechecks the live eligibility of the actor. Only the final approval moves
 * the effective pointer, in the same transaction as its decision and audit event.
 *
 * Departments: each step names its department and lists the designated approvers.
 * ponytail: approvers are listed per step, not via managed department groups; add groups
 * when a site has enough reviewers that editing every template on staff changes hurts.
 */
import { createHash } from "node:crypto";
import type pg from "pg";
import { decodeCursor, encodeCursor } from "../../../internal/platform/cursor.ts";
import { withTx, type Tx } from "../../../internal/platform/db.ts";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../../../internal/platform/http.ts";
import { idempotent, type Employee } from "./catalog.ts";
import { loadAccess, requireAdmin, requireRole, roleIn } from "./policy.ts";
import { canReadRevision, docFor, visibleDoc, type Doc } from "./revisions.ts";
import { emit } from "./store.ts";

export type Step = { name: string; approvers: string[] };
type Snapshot = Step[];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGE = 50;

// ---------- templates and routing ----------

/** Reject missing, ambiguous or unknown steps; approvers must be active workspace members. */
async function validSteps(db: pg.Pool | Tx, workspaceId: string, raw: Step[]): Promise<Step[]> {
  const bad = (msg: string) => badRequest("invalid_template", msg);
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 10) throw bad("A template needs 1-10 steps.");
  const names = new Set<string>();
  const steps = raw.map((s) => {
    const name = String(s?.name ?? "").trim();
    if (name.length < 1 || name.length > 60) throw bad("Every step needs a department name of 1-60 characters.");
    if (names.has(name.toLowerCase())) throw bad(`Step "${name}" appears twice.`);
    names.add(name.toLowerCase());
    const approvers = [...new Set(s.approvers ?? [])];
    if (approvers.length < 1 || approvers.length > 50 || approvers.some((a) => !UUID.test(a))) throw bad(`Step "${name}" needs 1-50 approvers.`);
    return { name, approvers };
  });
  const all = [...new Set(steps.flatMap((s) => s.approvers))];
  const { rows } = await db.query<{ id: string }>(
    `SELECT p.id FROM memberships m JOIN principals p ON p.id = m.principal_id
      WHERE m.workspace_id = $1 AND p.id = ANY($2::uuid[]) AND p.status = 'active'`,
    [workspaceId, all],
  );
  if (rows.length !== all.length) throw bad("Approvers must be active members of this workspace.");
  return steps;
}

export async function createTemplate(pool: pg.Pool, workspaceId: string, input: { name: string; steps: Step[] }, caller: Employee, idempotencyKey?: string) {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 120) throw badRequest("invalid_name", "Template names need 1-120 characters.");
  return withTx(pool, async (tx) => {
    requireAdmin(await loadAccess(tx, workspaceId, caller.id));
    return idempotent(tx, `${workspaceId}/${caller.id}/template.create`, idempotencyKey, input, async () => {
      const steps = await validSteps(tx, workspaceId, input.steps);
      const { rows } = await tx.query<{ id: string }>(
        "INSERT INTO approval_templates (workspace_id, name, created_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id",
        [workspaceId, name, caller.id],
      );
      if (!rows[0]) throw conflict("name_conflict", "A template with that name already exists.");
      const version = await insertVersion(tx, rows[0].id, 1, steps, caller);
      await emit(tx, caller, "approval_template.created", { templateId: rows[0].id, versionId: version, version: 1, steps: steps.length }, workspaceId);
      return { id: rows[0].id, name, versionId: version, version: 1 };
    });
  });
}

async function insertVersion(tx: Tx, templateId: string, version: number, steps: Step[], caller: Employee): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    "INSERT INTO approval_template_versions (template_id, version, steps, created_by) VALUES ($1, $2, $3, $4) RETURNING id",
    [templateId, version, JSON.stringify(steps), caller.id],
  );
  return rows[0]!.id;
}

/** New immutable version for future submissions; in-flight reviews keep their snapshot (F12-A09). */
export async function addTemplateVersion(pool: pg.Pool, workspaceId: string, templateId: string, input: { steps: Step[] }, caller: Employee) {
  return withTx(pool, async (tx) => {
    requireAdmin(await loadAccess(tx, workspaceId, caller.id));
    const { rows } = await tx.query<{ name: string }>("SELECT name FROM approval_templates WHERE id = $1 AND workspace_id = $2 FOR UPDATE", [templateId, workspaceId]);
    if (!rows[0]) throw notFound();
    const steps = await validSteps(tx, workspaceId, input.steps);
    const {
      rows: [n],
    } = await tx.query<{ next: number }>("SELECT max(version) + 1 AS next FROM approval_template_versions WHERE template_id = $1", [templateId]);
    const version = await insertVersion(tx, templateId, n!.next, steps, caller);
    await emit(tx, caller, "approval_template.versioned", { templateId, versionId: version, version: n!.next, steps: steps.length }, workspaceId);
    return { id: templateId, name: rows[0].name, versionId: version, version: n!.next };
  });
}

export async function listTemplates(pool: pg.Pool, workspaceId: string, caller: Employee) {
  requireAdmin(await loadAccess(pool, workspaceId, caller.id));
  const [{ rows: versions }, { rows: people }, { rows: assignments }] = await Promise.all([
    pool.query<{ template_id: string; name: string; version_id: string; version: number; steps: Snapshot; created_at: Date }>(
      `SELECT t.id AS template_id, t.name, v.id AS version_id, v.version, v.steps, v.created_at
         FROM approval_templates t JOIN approval_template_versions v ON v.template_id = t.id
        WHERE t.workspace_id = $1 ORDER BY t.name, v.version DESC`,
      [workspaceId],
    ),
    pool.query<{ id: string; display_name: string }>(
      "SELECT p.id, p.display_name FROM principals p JOIN memberships m ON m.principal_id = p.id WHERE m.workspace_id = $1",
      [workspaceId],
    ),
    pool.query<{ scope_type: string; scope_key: string; template_version_id: string; revision: number; folder_name: string | null }>(
      `SELECT a.scope_type, a.scope_key, a.template_version_id, a.revision, n.name AS folder_name
         FROM approval_assignments a LEFT JOIN nodes n ON a.scope_type = 'folder' AND n.id::text = a.scope_key
        WHERE a.workspace_id = $1 ORDER BY a.scope_type, a.scope_key`,
      [workspaceId],
    ),
  ]);
  const nameOf = new Map(people.map((p) => [p.id, p.display_name]));
  const templates = new Map<string, { id: string; name: string; versions: unknown[] }>();
  for (const v of versions) {
    const t = templates.get(v.template_id) ?? { id: v.template_id, name: v.name, versions: [] };
    t.versions.push({ id: v.version_id, version: v.version, createdAt: v.created_at.toISOString(), steps: showSteps(v.steps, nameOf) });
    templates.set(v.template_id, t);
  }
  return {
    templates: [...templates.values()],
    assignments: assignments.map((a) => ({
      scopeType: a.scope_type,
      scopeId: a.scope_key,
      label: a.folder_name ?? a.scope_key,
      templateVersionId: a.template_version_id,
      revision: a.revision,
    })),
  };
}

const showSteps = (steps: Snapshot, nameOf: Map<string, string>) =>
  steps.map((s, i) => ({ number: i + 1, name: s.name, approvers: s.approvers.map((id) => ({ id, displayName: nameOf.get(id) ?? "Former member" })) }));

/** Conditional assignment: expectedRevision 0 creates, otherwise it must match (F12-A12). */
export async function setAssignment(
  pool: pg.Pool,
  workspaceId: string,
  scopeType: "folder" | "category",
  scopeKey: string,
  input: { templateVersionId: string; expectedRevision: number },
  caller: Employee,
) {
  return withTx(pool, async (tx) => {
    const access = await loadAccess(tx, workspaceId, caller.id);
    requireAdmin(access);
    if (scopeType === "folder" && !access.folders.has(scopeKey)) throw notFound();
    if (scopeType === "category" && !/^[\p{L}\p{N} _-]{1,60}$/u.test(scopeKey)) throw badRequest("invalid_category");
    const { rows: tv } = await tx.query(
      "SELECT 1 FROM approval_template_versions v JOIN approval_templates t ON t.id = v.template_id WHERE v.id = $1 AND t.workspace_id = $2",
      [input.templateVersionId, workspaceId],
    );
    if (!tv[0]) throw badRequest("invalid_template_version");
    const { rows } = await tx.query<{ revision: number }>(
      input.expectedRevision === 0
        ? `INSERT INTO approval_assignments (workspace_id, scope_type, scope_key, template_version_id, updated_by)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING RETURNING revision`
        : `UPDATE approval_assignments SET template_version_id = $4, updated_by = $5, revision = revision + 1, updated_at = now()
            WHERE workspace_id = $1 AND scope_type = $2 AND scope_key = $3 AND revision = $6 RETURNING revision`,
      input.expectedRevision === 0
        ? [workspaceId, scopeType, scopeKey, input.templateVersionId, caller.id]
        : [workspaceId, scopeType, scopeKey, input.templateVersionId, caller.id, input.expectedRevision],
    );
    if (!rows[0]) throw conflict("stale_assignment", "The approval route changed meanwhile. Reload and try again.");
    await emit(tx, caller, "approval_assignment.changed", { scopeType, scopeId: scopeKey, templateVersionId: input.templateVersionId, revision: rows[0].revision }, workspaceId);
    return { scopeType, scopeId: scopeKey, templateVersionId: input.templateVersionId, revision: rows[0].revision };
  });
}

/** Nearest folder assignment (parent first, root last), then the document's category. */
async function resolveTemplate(tx: Tx, doc: Doc, ancestors: string[]) {
  const chain = [doc.parent_id, ...[...ancestors].reverse()];
  const { rows } = await tx.query<{ scope_type: string; scope_key: string; id: string; steps: Snapshot }>(
    `SELECT a.scope_type, a.scope_key, v.id, v.steps
       FROM approval_assignments a JOIN approval_template_versions v ON v.id = a.template_version_id
      WHERE a.workspace_id = $1 AND ((a.scope_type = 'folder' AND a.scope_key = ANY($2::text[]))
         OR (a.scope_type = 'category' AND a.scope_key = (SELECT category FROM nodes WHERE id = $3)))`,
    [doc.workspace_id, chain, doc.id],
  );
  for (const id of chain) {
    const hit = rows.find((r) => r.scope_type === "folder" && r.scope_key === id);
    if (hit) return hit;
  }
  return rows.find((r) => r.scope_type === "category") ?? null;
}

// ---------- submissions and decisions ----------

type Review = {
  id: string;
  workspace_id: string;
  document_id: string;
  revision_id: string;
  sha256: string;
  submitter_id: string;
  template_version_id: string;
  steps: Snapshot;
  starting_effective_revision_id: string | null;
  state: "active" | "approved" | "returned" | "canceled";
  current_step: number;
  record_version: number;
  step_activated_at: Date;
  created_at: Date;
  closed_at: Date | null;
  cancel_reason: string | null;
};

/** Live eligibility: designated on the step, not the submitter, still a member who can see the folder. */
async function isEligible(db: pg.Pool | Tx, review: Review, folderId: string, step: number, principalId: string): Promise<boolean> {
  if (principalId === review.submitter_id || !review.steps[step - 1]?.approvers.includes(principalId)) return false;
  try {
    const access = await loadAccess(db, review.workspace_id, principalId);
    const { rows } = await db.query("SELECT 1 FROM principals WHERE id = $1 AND status = 'active'", [principalId]);
    return Boolean(rows[0]) && roleIn(access, folderId) !== "none";
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return false;
    throw err;
  }
}

/** Submit one exact clean draft for review under the resolved template (F12 FR2). */
export async function submitReview(pool: pg.Pool, fileId: string, versionId: string, caller: Employee, idempotencyKey?: string) {
  const out = await withTx(pool, async (tx) => {
    const v = await visibleDoc(tx, fileId, caller, "FOR UPDATE");
    requireRole(v.access, v.doc.parent_id, "contributor");
    return idempotent(tx, `${v.doc.workspace_id}/${caller.id}/review.submit`, idempotencyKey, { fileId, versionId }, async () => {
      const { rows } = await tx.query<{ id: string; state: string; sha256: string }>(
        "SELECT id, state, sha256 FROM revisions WHERE id = $1 AND document_id = $2 FOR UPDATE",
        [versionId, v.doc.id],
      );
      const rev = rows[0];
      // Held, staged or foreign revisions do not exist for review purposes (F12-A08).
      if (!rev || !canReadRevision(v, rev)) throw notFound();
      if (rev.state !== "draft") throw conflict("not_submittable", "Only a clean draft that is not already under review can be submitted.");
      if (v.doc.state !== "active") throw conflict("not_submittable", "This document is still being uploaded.");
      const { rows: active } = await tx.query("SELECT 1 FROM reviews WHERE document_id = $1 AND state = 'active'", [v.doc.id]);
      if (active[0]) throw conflict("review_active", "Another revision of this document is already under review.");
      const template = await resolveTemplate(tx, v.doc, v.access.folders.get(v.doc.parent_id)?.ancestors ?? []);
      if (!template) throw conflict("no_approval_template", "No approval route is set up for this folder. Ask a workspace administrator to assign one.");
      const {
        rows: [review],
      } = await tx.query<{ id: string }>(
        `INSERT INTO reviews (workspace_id, document_id, revision_id, sha256, submitter_id, template_version_id, steps, starting_effective_revision_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [v.doc.workspace_id, v.doc.id, rev.id, rev.sha256, caller.id, template.id, JSON.stringify(template.steps), v.doc.effective_revision_id],
      );
      await tx.query("UPDATE revisions SET state = 'in_review' WHERE id = $1", [rev.id]);
      await emit(tx, caller, "review.submitted", { reviewId: review!.id, documentId: v.doc.id, revisionId: rev.id, templateVersionId: template.id, steps: template.steps.length }, v.doc.workspace_id);
      return { reviewId: review!.id };
    });
  });
  return getReview(pool, fileId, out.reviewId, caller);
}

export type DecisionInput = { decision: "approve" | "return"; note?: string; expectedReviewVersion: number };

/**
 * Decide the active step. Serialized on the document row; stale, out-of-order or conflicting
 * decisions return 409 and change nothing (F12 FR3, A04-A06).
 */
export async function decide(pool: pg.Pool, fileId: string, reviewId: string, step: number, input: DecisionInput, caller: Employee, idempotencyKey?: string) {
  const note = input.note?.trim() || null;
  if (note && note.length > 4000) throw badRequest("invalid_note", "Notes are limited to 4,000 characters.");
  if (input.decision === "return" && !note) throw badRequest("reason_required", "Returning a revision needs a reason.");
  await withTx(pool, async (tx) => {
    const doc = await docFor(tx, fileId, "FOR UPDATE");
    if (!doc) throw notFound();
    let access;
    try {
      access = await loadAccess(tx, doc.workspace_id, caller.id);
    } catch {
      throw notFound();
    }
    if (roleIn(access, doc.parent_id) === "none") throw notFound();
    const { rows } = await tx.query<Review>("SELECT * FROM reviews WHERE id = $1 AND document_id = $2 FOR UPDATE", [reviewId, doc.id]);
    const review = rows[0];
    if (!review) throw notFound();
    await idempotent(tx, `${doc.workspace_id}/${caller.id}/review.decide`, idempotencyKey, { reviewId, step, ...input, note }, async () => {
      if (review.state !== "active" || doc.state !== "active") throw conflict("review_closed", "This review is no longer active.");
      if (step !== review.current_step) throw conflict("step_not_active", "That step is not the active step of this review.");
      if (input.expectedReviewVersion !== review.record_version) throw conflict("stale_review", "The review changed meanwhile. Reload and try again.");
      if (!(await isEligible(tx, review, doc.parent_id, step, caller.id))) throw forbidden("not_eligible", "You are not an eligible approver for this step.");
      const { rows: revs } = await tx.query<{ state: string; sha256: string }>("SELECT state, sha256 FROM revisions WHERE id = $1 FOR UPDATE", [review.revision_id]);
      if (revs[0]?.state !== "in_review" || revs[0].sha256 !== review.sha256) throw conflict("revision_changed", "The reviewed revision is no longer under review.");
      if (doc.effective_revision_id !== review.starting_effective_revision_id) throw conflict("stale_effective_revision", "The approved revision changed during review.");

      const stepName = review.steps[step - 1]!.name;
      await tx.query("INSERT INTO review_decisions (review_id, step, step_name, decision, note, actor_id) VALUES ($1, $2, $3, $4, $5, $6)", [
        review.id,
        step,
        stepName,
        input.decision,
        note,
        caller.id,
      ]);
      const evt = { reviewId: review.id, documentId: doc.id, revisionId: review.revision_id, step, stepName, templateVersionId: review.template_version_id, sha256: review.sha256 };
      if (input.decision === "return") {
        await tx.query("UPDATE reviews SET state = 'returned', closed_at = now(), record_version = record_version + 1 WHERE id = $1", [review.id]);
        await tx.query("UPDATE revisions SET state = 'returned' WHERE id = $1", [review.revision_id]);
        await emit(tx, caller, "review.returned", evt, doc.workspace_id);
      } else if (step < review.steps.length) {
        await tx.query("UPDATE reviews SET current_step = current_step + 1, step_activated_at = now(), record_version = record_version + 1 WHERE id = $1", [review.id]);
        await emit(tx, caller, "review.step_approved", evt, doc.workspace_id);
      } else {
        // Final approval: the effective pointer moves only here, with the decision and its event.
        if (doc.effective_revision_id) await tx.query("UPDATE revisions SET state = 'superseded' WHERE id = $1", [doc.effective_revision_id]);
        await tx.query("UPDATE revisions SET state = 'effective', approved_at = now() WHERE id = $1", [review.revision_id]);
        await tx.query("UPDATE nodes SET effective_revision_id = $2, record_version = record_version + 1, updated_at = now() WHERE id = $1", [doc.id, review.revision_id]);
        await tx.query("UPDATE reviews SET state = 'approved', closed_at = now(), record_version = record_version + 1 WHERE id = $1", [review.id]);
        await emit(tx, caller, "review.approved", { ...evt, previousEffectiveRevisionId: doc.effective_revision_id }, doc.workspace_id);
      }
      return { reviewId: review.id };
    });
  });
  return getReview(pool, fileId, reviewId, caller);
}

/** Submitter or workspace admin ends an active review; the revision becomes a plain draft again (F12 FR1, A09). */
export async function cancelReview(pool: pg.Pool, fileId: string, reviewId: string, input: { reason: string }, caller: Employee) {
  const reason = input.reason.trim();
  if (reason.length < 1 || reason.length > 4000) throw badRequest("reason_required", "Cancelling a review needs a reason.");
  await withTx(pool, async (tx) => {
    const v = await visibleDoc(tx, fileId, caller, "FOR UPDATE");
    const { rows } = await tx.query<Review>("SELECT * FROM reviews WHERE id = $1 AND document_id = $2 FOR UPDATE", [reviewId, v.doc.id]);
    const review = rows[0];
    if (!review) throw notFound();
    const isAdmin = v.access.workspaceRole === "admin";
    if (!isAdmin && !(review.submitter_id === caller.id && v.contributor)) throw forbidden();
    if (review.state !== "active") throw conflict("review_closed", "This review is no longer active.");
    await tx.query("UPDATE reviews SET state = 'canceled', cancel_reason = $2, closed_at = now(), record_version = record_version + 1 WHERE id = $1", [review.id, reason]);
    await tx.query("UPDATE revisions SET state = 'draft' WHERE id = $1 AND state = 'in_review'", [review.revision_id]);
    await emit(tx, caller, "review.canceled", { reviewId: review.id, documentId: v.doc.id, revisionId: review.revision_id }, v.doc.workspace_id);
  });
  return getReview(pool, fileId, reviewId, caller);
}

// ---------- reading ----------

async function showReviews(db: pg.Pool, fileId: string, caller: Employee, onlyId?: string) {
  const v = await visibleDoc(db, fileId, caller);
  const [{ rows: reviews }, { rows: decisions }] = await Promise.all([
    db.query<Review & { revision_number: number; revision_state: string; template_name: string; template_version: number }>(
      `SELECT r.*, rv.number AS revision_number, rv.state AS revision_state, t.name AS template_name, tv.version AS template_version
         FROM reviews r JOIN revisions rv ON rv.id = r.revision_id
         JOIN approval_template_versions tv ON tv.id = r.template_version_id JOIN approval_templates t ON t.id = tv.template_id
        WHERE r.document_id = $1 AND ($2::uuid IS NULL OR r.id = $2) ORDER BY r.created_at DESC`,
      [v.doc.id, onlyId ?? null],
    ),
    db.query<{ review_id: string; step: number; decision: string; note: string | null; actor_id: string; actor_name: string; created_at: Date }>(
      `SELECT d.review_id, d.step, d.decision, d.note, d.actor_id, p.display_name AS actor_name, d.created_at
         FROM review_decisions d JOIN reviews r ON r.id = d.review_id JOIN principals p ON p.id = d.actor_id
        WHERE r.document_id = $1`,
      [v.doc.id],
    ),
  ]);
  const ids = [...new Set(reviews.flatMap((r) => [r.submitter_id, ...r.steps.flatMap((s) => s.approvers)]))];
  const { rows: people } = await db.query<{ id: string; display_name: string }>("SELECT id, display_name FROM principals WHERE id = ANY($1::uuid[])", [ids]);
  const nameOf = new Map(people.map((p) => [p.id, p.display_name]));
  const isAdmin = v.access.workspaceRole === "admin";
  const items = [];
  // Decisions and reasons are visible only to people who may read the reviewed revision (F11 FR3).
  for (const r of reviews.filter((r) => v.contributor || isAdmin || canReadRevision(v, { id: r.revision_id, state: r.revision_state }))) {
    const active = r.state === "active";
    const eligibleNow = active ? await Promise.all(r.steps[r.current_step - 1]!.approvers.map((a) => isEligible(db, r, v.doc.parent_id, r.current_step, a))) : [];
    items.push({
      id: r.id,
      state: r.state,
      revision: { id: r.revision_id, number: r.revision_number },
      submitter: { id: r.submitter_id, displayName: nameOf.get(r.submitter_id) ?? "Former member" },
      template: { versionId: r.template_version_id, name: r.template_name, version: r.template_version },
      currentStep: active ? r.current_step : null,
      totalSteps: r.steps.length,
      recordVersion: r.record_version,
      startingEffectiveRevisionId: r.starting_effective_revision_id,
      createdAt: r.created_at.toISOString(),
      closedAt: r.closed_at?.toISOString() ?? null,
      cancelReason: r.cancel_reason,
      blocked: active && !eligibleNow.some(Boolean),
      canDecide: active && (await isEligible(db, r, v.doc.parent_id, r.current_step, caller.id)),
      canCancel: active && (isAdmin || (r.submitter_id === caller.id && v.contributor)),
      steps: showSteps(r.steps, nameOf).map((s) => {
        const d = decisions.find((d) => d.review_id === r.id && d.step === s.number);
        return {
          ...s,
          status: d ? (d.decision === "approve" ? "approved" : "returned") : active && s.number === r.current_step ? "active" : "pending",
          decision: d ? { decision: d.decision, note: d.note, actor: { id: d.actor_id, displayName: d.actor_name }, createdAt: d.created_at.toISOString() } : null,
        };
      }),
    });
  }
  return items;
}

export async function listReviews(pool: pg.Pool, fileId: string, caller: Employee) {
  return { items: await showReviews(pool, fileId, caller) };
}

async function getReview(pool: pg.Pool, fileId: string, reviewId: string, caller: Employee) {
  const [review] = await showReviews(pool, fileId, caller, reviewId);
  if (!review) throw notFound();
  return review;
}

/** Active steps the caller can decide now, oldest activation first (F12 reviewer queue, A11). */
export async function reviewQueue(pool: pg.Pool, cursorKey: string, workspaceId: string, cursor: string | undefined, caller: Employee) {
  const access = await loadAccess(pool, workspaceId, caller.id);
  const scope = { ws: workspaceId, sub: caller.id, fp: "review-queue" };
  let after = { k: "", id: "00000000-0000-0000-0000-000000000000" };
  if (cursor) {
    const c = decodeCursor(cursorKey, cursor, scope);
    if (!c) throw badRequest("invalid_cursor");
    after = c;
  }
  const { rows } = await pool.query<{
    id: string;
    document_id: string;
    name: string;
    parent_id: string;
    site_reference: string | null;
    revision_id: string;
    revision_number: number;
    current_step: number;
    steps: Snapshot;
    submitter_name: string;
    created_at: Date;
    step_activated_at: Date;
    ts: string;
  }>(
    `SELECT r.id, r.document_id, n.name, n.parent_id, n.site_reference, r.revision_id, rv.number AS revision_number,
            r.current_step, r.steps, p.display_name AS submitter_name, r.created_at, r.step_activated_at,
            to_char(r.step_activated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ts
       FROM reviews r JOIN nodes n ON n.id = r.document_id JOIN revisions rv ON rv.id = r.revision_id JOIN principals p ON p.id = r.submitter_id
      WHERE r.workspace_id = $1 AND r.state = 'active' AND n.state = 'active' AND r.submitter_id <> $2
        AND r.steps -> (r.current_step - 1) -> 'approvers' ? $2::text
        AND (r.step_activated_at, r.id) > (coalesce(nullif($3, '')::timestamptz, '-infinity'), $4::uuid)
      ORDER BY r.step_activated_at, r.id LIMIT ${PAGE + 1}`,
    [workspaceId, caller.id, after.k, after.id],
  );
  const more = rows.length > PAGE;
  const page = rows.slice(0, PAGE);
  const last = page.at(-1);
  return {
    // Eligibility is rechecked on every page: lost folder access drops the item (F12-A11).
    items: page
      .filter((r) => roleIn(access, r.parent_id) !== "none")
      .map((r) => ({
        reviewId: r.id,
        document: { id: r.document_id, name: r.name, folderId: r.parent_id, siteReference: r.site_reference },
        revision: { id: r.revision_id, number: r.revision_number },
        step: { number: r.current_step, name: r.steps[r.current_step - 1]!.name },
        totalSteps: r.steps.length,
        submitter: r.submitter_name,
        submittedAt: r.created_at.toISOString(),
        stepActiveSince: r.step_activated_at.toISOString(),
      })),
    nextCursor: more && last ? encodeCursor(cursorKey, scope, { k: last.ts, id: last.id }) : null,
  };
}

export const fingerprint = (s: string) => createHash("sha256").update(s).digest("hex");
