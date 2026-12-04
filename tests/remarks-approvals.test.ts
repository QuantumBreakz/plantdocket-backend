import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createPool, env } from "../internal/platform/db.ts";
import { buildLibrary } from "../services/library/src/app.ts";
import { fixtures } from "./fixtures.ts";

const WEB_KEY = "test-web-service-key-at-least-32-chars-01234";
const pool = createPool(env("PD_LIBRARY_DB_URL", "postgres://library_app:dev_library_app@localhost:55432/library"));
const app = buildLibrary(pool, { serviceKeys: { web: WEB_KEY }, cursorKey: "test-cursor-key" }, { logger: false });
const fx = fixtures(pool, WEB_KEY);

let admin: string;
let eng: string;
let maint: string;
let reader: string;
let outsider: string;
let ws: { id: string; root: string };

async function addDraft(docId: string, num: number, authorId: string, label: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO revisions (workspace_id, document_id, number, state, byte_size, sha256, media_type, object_key, author_id, registered_at)
     VALUES ($1, $2, $3, 'draft', 512, $4, 'application/pdf', $5, $6, now()) RETURNING id`,
    [ws.id, docId, num, createHash("sha256").update(`${docId}-${num}-${label}`).digest("hex"), `clean/${ws.id}/${randomUUID()}`, authorId],
  );
  return rows[0]!.id;
}

async function createDraftDoc(parentId: string, name: string, authorId: string): Promise<{ docId: string; revId: string }> {
  const { rows: p } = await pool.query<{ ancestors: string[] }>("SELECT ancestors FROM nodes WHERE id = $1", [parentId]);
  const { rows: n } = await pool.query<{ id: string }>(
    `INSERT INTO nodes (workspace_id, parent_id, kind, name, name_key, ancestors, created_by, state)
     VALUES ($1, $2, 'document', $3, lower($3), $4, $5, 'active') RETURNING id`,
    [ws.id, parentId, name, [...p[0]!.ancestors, parentId], authorId],
  );
  const revId = await addDraft(n[0]!.id, 1, authorId, name);
  return { docId: n[0]!.id, revId };
}

before(async () => {
  [admin, eng, maint, reader, outsider] = await Promise.all([
    fx.person("adm"),
    fx.person("eng"),
    fx.person("mnt"),
    fx.person("rdr"),
    fx.person("out"),
  ]);
  ws = await fx.workspace("phase4", admin, { [eng]: "contributor", [maint]: "contributor", [reader]: "viewer" });
});

after(async () => {
  await app.close();
  await pool.end();
});

describe("F11 document remarks", () => {
  it("F11-A01..A06: scoped visibility, idempotency, corrections, and remarks never approve", async () => {
    const doc = await fx.approvedDoc(ws.id, ws.root, `panel-${fx.run}.pdf`, eng);
    const other = await fx.approvedDoc(ws.id, ws.root, `other-${fx.run}.pdf`, eng);
    const draftRev = await addDraft(doc.docId, 2, eng, "draft2");

    // Document-wide remark + draft-revision remark (with idempotency retry)
    const idem = `rem-${randomUUID()}`;
    const r1 = await app.inject({
      method: "POST",
      url: `/v1/files/${doc.docId}/remarks`,
      headers: { ...fx.as(eng), "idempotency-key": idem },
      payload: { text: "Document approved by comment (should not change state)", scope: "document" },
    });
    assert.equal(r1.statusCode, 201);
    const r1Dup = await app.inject({
      method: "POST",
      url: `/v1/files/${doc.docId}/remarks`,
      headers: { ...fx.as(eng), "idempotency-key": idem },
      payload: { text: "Document approved by comment (should not change state)", scope: "document" },
    });
    assert.equal(r1Dup.statusCode, 201);
    assert.equal(r1Dup.json().id, r1.json().id);

    const rDraft = await app.inject({
      method: "POST",
      url: `/v1/files/${doc.docId}/remarks`,
      headers: fx.as(eng),
      payload: { text: "Missing terminal label <script>alert(1)</script>", scope: "revision", revisionId: draftRev },
    });
    assert.equal(rDraft.statusCode, 201);

    // Linked correction preserves original remark
    const rCorr = await app.inject({
      method: "POST",
      url: `/v1/files/${doc.docId}/remarks`,
      headers: fx.as(eng),
      payload: { text: "Corrected: terminal T4 label missing", scope: "revision", revisionId: draftRev, correctsRemarkId: rDraft.json().id },
    });
    assert.equal(rCorr.statusCode, 201);
    assert.equal(rCorr.json().correctsRemarkId, rDraft.json().id);

    // Cross-document revision reference concealed as 404 (F11-A03)
    const cross = await app.inject({
      method: "POST",
      url: `/v1/files/${doc.docId}/remarks`,
      headers: fx.as(eng),
      payload: { text: "Wrong doc rev", scope: "revision", revisionId: other.revisionId },
    });
    assert.equal(cross.statusCode, 404);

    // Outsider gets 404
    const outRes = await app.inject({ method: "GET", url: `/v1/files/${doc.docId}/remarks`, headers: fx.as(outsider) });
    assert.equal(outRes.statusCode, 404);

    // Reader sees ONLY document-wide remark, NOT draft remarks (F11-A01)
    const readerList = await app.inject({ method: "GET", url: `/v1/files/${doc.docId}/remarks`, headers: fx.as(reader) });
    assert.equal(readerList.statusCode, 200);
    assert.equal(readerList.json().items.length, 1);
    assert.equal(readerList.json().items[0].scope, "document");

    // Contributor sees all 3 remarks
    const engList = await app.inject({ method: "GET", url: `/v1/files/${doc.docId}/remarks`, headers: fx.as(eng) });
    assert.equal(engList.json().items.length, 3);

    // Effective revision stayed rev 1 (F11-A06)
    const docNow = await app.inject({ method: "GET", url: `/v1/files/${doc.docId}`, headers: fx.as(reader) });
    assert.equal(docNow.json().effectiveRevision.id, doc.revisionId);
  });
});

describe("F12 multi-step revision approval and review queue", () => {
  it("F12-A01..A12: template routing, two-step approval, return, self-approval block, queue and cancellation", async () => {
    // F12-A10: submitting without a template fails with 409 no_approval_template
    const noTplDoc = await createDraftDoc(ws.root, `no-tpl-${fx.run}.pdf`, eng);
    const noTplRes = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/versions/${noTplDoc.revId}:submit-review`,
      headers: fx.as(eng),
    });
    assert.equal(noTplRes.statusCode, 409);
    assert.equal(noTplRes.json().code, "no_approval_template");

    // Create 2-step template (Step 1: Admin/Eng -> Step 2: Maint) and assign to root folder
    const tpl = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${ws.id}/approval-templates`,
      headers: fx.as(admin),
      payload: {
        name: `Two-step ${fx.run}`,
        steps: [
          { name: "Engineering", approvers: [admin, eng] },
          { name: "Maintenance", approvers: [maint] },
        ],
      },
    });
    assert.equal(tpl.statusCode, 201);
    const versionId = tpl.json().versionId as string;

    const assign = await app.inject({
      method: "PUT",
      url: `/v1/workspaces/${ws.id}/approval-template-assignments/folder/${ws.root}`,
      headers: fx.as(admin),
      payload: { templateVersionId: versionId, expectedRevision: 0 },
    });
    assert.equal(assign.statusCode, 200);
    assert.equal(assign.json().revision, 1);

    // Stale assignment revision returns 409 (F12-A12)
    const staleAssign = await app.inject({
      method: "PUT",
      url: `/v1/workspaces/${ws.id}/approval-template-assignments/folder/${ws.root}`,
      headers: fx.as(admin),
      payload: { templateVersionId: versionId, expectedRevision: 0 },
    });
    assert.equal(staleAssign.statusCode, 409);

    // F12-A01: Submit first draft -> step 1 -> step 2 -> becomes effective only after final step
    const sub = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/versions/${noTplDoc.revId}:submit-review`,
      headers: fx.as(eng),
    });
    assert.equal(sub.statusCode, 201);
    const review = sub.json();
    assert.equal(review.state, "active");
    assert.equal(review.currentStep, 1);

    // F12-A04: Submitter cannot self-approve
    const selfApprove = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/reviews/${review.id}/steps/1:decide`,
      headers: fx.as(eng),
      payload: { decision: "approve", expectedReviewVersion: review.recordVersion },
    });
    assert.equal(selfApprove.statusCode, 403);
    assert.equal(selfApprove.json().code, "not_eligible");

    // F12-A04: Step 2 approver cannot decide out of order
    const outOfOrder = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/reviews/${review.id}/steps/2:decide`,
      headers: fx.as(maint),
      payload: { decision: "approve", expectedReviewVersion: review.recordVersion },
    });
    assert.equal(outOfOrder.statusCode, 409);
    assert.equal(outOfOrder.json().code, "step_not_active");

    // F12-A11: Admin sees step 1 in review queue, Maint does not yet
    const adminQ1 = await app.inject({ method: "GET", url: `/v1/workspaces/${ws.id}/review-queue`, headers: fx.as(admin) });
    assert.ok(adminQ1.json().items.some((i: { reviewId: string }) => i.reviewId === review.id));
    const maintQ1 = await app.inject({ method: "GET", url: `/v1/workspaces/${ws.id}/review-queue`, headers: fx.as(maint) });
    assert.ok(!maintQ1.json().items.some((i: { reviewId: string }) => i.reviewId === review.id));

    // Step 1 approval by admin advances to step 2; reader STILL cannot see the unapproved doc
    const step1 = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/reviews/${review.id}/steps/1:decide`,
      headers: fx.as(admin),
      payload: { decision: "approve", note: "Engineering checks out", expectedReviewVersion: review.recordVersion },
    });
    assert.equal(step1.statusCode, 200);
    assert.equal(step1.json().currentStep, 2);
    const readerBeforeFinal = await app.inject({ method: "GET", url: `/v1/files/${noTplDoc.docId}`, headers: fx.as(reader) });
    assert.equal(readerBeforeFinal.statusCode, 404);

    // Maint now sees it in queue
    const maintQ2 = await app.inject({ method: "GET", url: `/v1/workspaces/${ws.id}/review-queue`, headers: fx.as(maint) });
    assert.ok(maintQ2.json().items.some((i: { reviewId: string }) => i.reviewId === review.id));

    // Final step approval makes revision 1 effective atomically
    const step2 = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/reviews/${review.id}/steps/2:decide`,
      headers: fx.as(maint),
      payload: { decision: "approve", note: "Maintenance sign-off", expectedReviewVersion: step1.json().recordVersion },
    });
    assert.equal(step2.statusCode, 200);
    assert.equal(step2.json().state, "approved");

    const readerAfterFinal = await app.inject({ method: "GET", url: `/v1/files/${noTplDoc.docId}`, headers: fx.as(reader) });
    assert.equal(readerAfterFinal.statusCode, 200);
    assert.equal(readerAfterFinal.json().effectiveRevision.id, noTplDoc.revId);

    // F12-A02: Replacement draft returned at step 2 keeps rev 1 effective
    const rev2 = await addDraft(noTplDoc.docId, 2, eng, "rev2");
    const sub2 = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/versions/${rev2}:submit-review`,
      headers: fx.as(eng),
    });
    assert.equal(sub2.statusCode, 201);
    const s2step1 = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/reviews/${sub2.json().id}/steps/1:decide`,
      headers: fx.as(admin),
      payload: { decision: "approve", expectedReviewVersion: sub2.json().recordVersion },
    });
    // Return without reason -> 400
    const badReturn = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/reviews/${sub2.json().id}/steps/2:decide`,
      headers: fx.as(maint),
      payload: { decision: "return", expectedReviewVersion: s2step1.json().recordVersion },
    });
    assert.equal(badReturn.statusCode, 400);

    const goodReturn = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/reviews/${sub2.json().id}/steps/2:decide`,
      headers: fx.as(maint),
      payload: { decision: "return", note: "Update panel breaker rating", expectedReviewVersion: s2step1.json().recordVersion },
    });
    assert.equal(goodReturn.statusCode, 200);
    assert.equal(goodReturn.json().state, "returned");

    // Effective revision is STILL rev 1
    const docStill1 = await app.inject({ method: "GET", url: `/v1/files/${noTplDoc.docId}`, headers: fx.as(reader) });
    assert.equal(docStill1.json().effectiveRevision.id, noTplDoc.revId);

    // F12-A06: Cancel active review returns revision to draft and blocks stale decisions
    const rev3 = await addDraft(noTplDoc.docId, 3, eng, "rev3");
    const sub3 = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/versions/${rev3}:submit-review`,
      headers: fx.as(eng),
    });
    const canceled = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/reviews/${sub3.json().id}:cancel`,
      headers: fx.as(eng),
      payload: { reason: "Superseded before review" },
    });
    assert.equal(canceled.statusCode, 200);
    assert.equal(canceled.json().state, "canceled");

    const staleDecision = await app.inject({
      method: "POST",
      url: `/v1/files/${noTplDoc.docId}/reviews/${sub3.json().id}/steps/1:decide`,
      headers: fx.as(admin),
      payload: { decision: "approve", expectedReviewVersion: sub3.json().recordVersion },
    });
    assert.equal(staleDecision.statusCode, 409);
    assert.equal(staleDecision.json().code, "review_closed");
  });
});
