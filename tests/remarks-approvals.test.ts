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

  it("F12-A05/A06/A08/A09 & F08-A06/A08: idempotent/racing decisions, held submit block, template v2 snapshot, trash cancel, and live revocation", async () => {
    // Dedicated subfolder to test folder-level routing & revocation cleanly
    const subFolderRes = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${ws.id}/folders`,
      headers: fx.as(admin),
      payload: { parentId: ws.root, name: `Approval-Edge-${fx.run}` },
    });
    assert.equal(subFolderRes.statusCode, 201);
    const subFolderId = subFolderRes.json().id as string;

    // Create template v1 (Step 1: Admin -> Step 2: Maint) and assign to subfolder
    const tpl = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${ws.id}/approval-templates`,
      headers: fx.as(admin),
      payload: {
        name: `Edge-Route-${fx.run}`,
        steps: [
          { name: "Engineering", approvers: [admin] },
          { name: "Maintenance", approvers: [maint] },
        ],
      },
    });
    assert.equal(tpl.statusCode, 201);
    const templateId = tpl.json().id as string;
    const v1Id = tpl.json().versionId as string;
    const a1 = await app.inject({
      method: "PUT",
      url: `/v1/workspaces/${ws.id}/approval-template-assignments/folder/${subFolderId}`,
      headers: fx.as(admin),
      payload: { templateVersionId: v1Id, expectedRevision: 0 },
    });
    assert.equal(a1.statusCode, 200);

    // F12-A08: held revision cannot be submitted for review
    const heldDoc = await createDraftDoc(subFolderId, `held-${fx.run}.pdf`, eng);
    const { rows: heldRows } = await pool.query<{ id: string }>(
      `INSERT INTO revisions (workspace_id, document_id, number, state, byte_size, sha256, media_type, author_id, hold_reason)
       VALUES ($1, $2, NULL, 'held', 128, $3, 'application/pdf', $4, 'malware_detected') RETURNING id`,
      [ws.id, heldDoc.docId, createHash("sha256").update(`held-${fx.run}`).digest("hex"), eng],
    );
    const heldSubmit = await app.inject({
      method: "POST",
      url: `/v1/files/${heldDoc.docId}/versions/${heldRows[0]!.id}:submit-review`,
      headers: fx.as(eng),
    });
    assert.equal(heldSubmit.statusCode, 404);

    // Start active review under v1
    const sub1 = await app.inject({
      method: "POST",
      url: `/v1/files/${heldDoc.docId}/versions/${heldDoc.revId}:submit-review`,
      headers: fx.as(eng),
    });
    assert.equal(sub1.statusCode, 201);
    const rev1Review = sub1.json();

    // F12-A09/A12: publish v2 (1-step: Admin only) and reassign subfolder while rev1Review is in flight
    const v2 = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${ws.id}/approval-templates/${templateId}/versions`,
      headers: fx.as(admin),
      payload: { steps: [{ name: "Fast-Track", approvers: [admin] }] },
    });
    assert.equal(v2.statusCode, 201);
    assert.equal(v2.json().version, 2);
    const a2 = await app.inject({
      method: "PUT",
      url: `/v1/workspaces/${ws.id}/approval-template-assignments/folder/${subFolderId}`,
      headers: fx.as(admin),
      payload: { templateVersionId: v2.json().versionId, expectedRevision: 1 },
    });
    assert.equal(a2.statusCode, 200);

    // F12-A05: duplicate idempotent decision returns 200 with same state; stale version conflicts 409
    const decKey = `dec-${randomUUID()}`;
    const d1 = await app.inject({
      method: "POST",
      url: `/v1/files/${heldDoc.docId}/reviews/${rev1Review.id}/steps/1:decide`,
      headers: { ...fx.as(admin), "idempotency-key": decKey },
      payload: { decision: "approve", note: "Step 1 ok", expectedReviewVersion: rev1Review.recordVersion },
    });
    assert.equal(d1.statusCode, 200);
    assert.equal(d1.json().currentStep, 2); // still 2-step v1 snapshot!
    assert.equal(d1.json().totalSteps, 2);

    const d1Dup = await app.inject({
      method: "POST",
      url: `/v1/files/${heldDoc.docId}/reviews/${rev1Review.id}/steps/1:decide`,
      headers: { ...fx.as(admin), "idempotency-key": decKey },
      payload: { decision: "approve", note: "Step 1 ok", expectedReviewVersion: rev1Review.recordVersion },
    });
    assert.equal(d1Dup.statusCode, 200);
    assert.equal(d1Dup.json().recordVersion, d1.json().recordVersion);

    const d1Stale = await app.inject({
      method: "POST",
      url: `/v1/files/${heldDoc.docId}/reviews/${rev1Review.id}/steps/2:decide`,
      headers: fx.as(maint),
      payload: { decision: "approve", expectedReviewVersion: rev1Review.recordVersion }, // stale version!
    });
    assert.equal(d1Stale.statusCode, 409);
    assert.equal(d1Stale.json().code, "stale_review");

    // F08-A06 / F08-A08 / F12-A09 / F12-A11: revoke maint's folder access -> queue drops item, review shows blocked, decision denied
    const pol = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${ws.id}/folders/${subFolderId}/permissions`,
      headers: fx.as(admin),
    });
    const restrict = await app.inject({
      method: "PUT",
      url: `/v1/workspaces/${ws.id}/folders/${subFolderId}/permissions`,
      headers: fx.as(admin),
      payload: {
        policyRevision: pol.json().policyRevision,
        restricted: true,
        grants: [
          { principalId: admin, role: "contributor" },
          { principalId: eng, role: "contributor" },
        ],
        reason: "Revoke maint during active review",
      },
    });
    assert.equal(restrict.statusCode, 200);

    // Queue for maint no longer contains rev1Review
    const maintQAfterRevoke = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${ws.id}/review-queue`,
      headers: fx.as(maint),
    });
    assert.ok(!maintQAfterRevoke.json().items.some((i: { reviewId: string }) => i.reviewId === rev1Review.id));

    // Admin sees blocked: true on the active review
    const reviewsAfterRevoke = await app.inject({
      method: "GET",
      url: `/v1/files/${heldDoc.docId}/reviews`,
      headers: fx.as(admin),
    });
    const activeAfterRevoke = reviewsAfterRevoke.json().items.find((r: { id: string }) => r.id === rev1Review.id);
    assert.equal(activeAfterRevoke.blocked, true);

    // Maint attempting to decide after revocation is denied (concealed 404)
    const deniedDecision = await app.inject({
      method: "POST",
      url: `/v1/files/${heldDoc.docId}/reviews/${rev1Review.id}/steps/2:decide`,
      headers: fx.as(maint),
      payload: { decision: "approve", expectedReviewVersion: d1.json().recordVersion },
    });
    assert.equal(deniedDecision.statusCode, 404);

    // F12-A06 (trash leg): trashing document cancels active review and blocks late decisions
    const trashed = await app.inject({
      method: "POST",
      url: `/v1/files/${heldDoc.docId}:trash`,
      headers: fx.as(admin),
    });
    assert.equal(trashed.statusCode, 200);
    const lateAfterTrash = await app.inject({
      method: "POST",
      url: `/v1/files/${heldDoc.docId}/reviews/${rev1Review.id}/steps/2:decide`,
      headers: fx.as(admin),
      payload: { decision: "approve", expectedReviewVersion: d1.json().recordVersion },
    });
    assert.equal(lateAfterTrash.statusCode, 409);

    // New document in subFolder picks up template v2 (1-step Fast-Track) + F11-A02 remark stays attached after approval & restore
    const v2Doc = await createDraftDoc(subFolderId, `v2-route-${fx.run}.pdf`, eng);
    const rev1Remark = await app.inject({
      method: "POST",
      url: `/v1/files/${v2Doc.docId}/remarks`,
      headers: fx.as(eng),
      payload: { text: "Initial draft calibration note", scope: "revision", revisionId: v2Doc.revId },
    });
    assert.equal(rev1Remark.statusCode, 201);

    const v2Sub = await app.inject({
      method: "POST",
      url: `/v1/files/${v2Doc.docId}/versions/${v2Doc.revId}:submit-review`,
      headers: fx.as(eng),
    });
    assert.equal(v2Sub.statusCode, 201);
    assert.equal(v2Sub.json().template.version, 2);
    assert.equal(v2Sub.json().totalSteps, 1);

    const v2Approve = await app.inject({
      method: "POST",
      url: `/v1/files/${v2Doc.docId}/reviews/${v2Sub.json().id}/steps/1:decide`,
      headers: fx.as(admin),
      payload: { decision: "approve", expectedReviewVersion: v2Sub.json().recordVersion },
    });
    assert.equal(v2Approve.statusCode, 200);
    assert.equal(v2Approve.json().state, "approved");

    // F11-A02: remark stays attached to revision 1 even after approval and a newer draft
    await addDraft(v2Doc.docId, 2, eng, "rev2-after-approval");
    const remarksAfter = await app.inject({
      method: "GET",
      url: `/v1/files/${v2Doc.docId}/remarks?revisionId=${v2Doc.revId}`,
      headers: fx.as(eng),
    });
    assert.equal(remarksAfter.statusCode, 200);
    assert.equal(remarksAfter.json().items.length, 1);
    assert.equal(remarksAfter.json().items[0].revision.id, v2Doc.revId);
  });
});
