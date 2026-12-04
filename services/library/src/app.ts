import type { FastifyRequest } from "fastify";
import type pg from "pg";
import { AUTH_HEADER, verifyCaller } from "../../../internal/platform/identity.ts";
import { buildServer, unauthenticated } from "../../../internal/platform/http.ts";
import * as approvals from "./approvals.ts";
import * as catalog from "./catalog.ts";
import * as remarks from "./remarks.ts";
import * as store from "./store.ts";
import * as revisions from "./revisions.ts";
import * as uploads from "./uploads.ts";

const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const uuid = { type: "string", pattern: UUID } as const;
const params = (...names: string[]) =>
  ({ type: "object", required: names, properties: Object.fromEntries(names.map((n) => [n, uuid])) }) as const;
const memberParams = params("workspaceId", "principalId");
const pageQuery = {
  cursor: { type: "string", maxLength: 2048 },
  limit: { type: "integer", minimum: 1, maximum: 100 },
} as const;

type WsParams = { workspaceId: string };
type FolderParams = WsParams & { folderId: string };

export type LibraryKeys = { serviceKeys: Record<string, string>; cursorKey: string };

export function buildLibrary(pool: pg.Pool, keys: LibraryKeys, opts: { logger?: boolean } = {}) {
  const { serviceKeys, cursorKey } = keys;
  const app = buildServer("library", opts);

  /** Employee calls: a signed caller carrying a principal that is still active (F01-A03). */
  async function employee(req: FastifyRequest) {
    const caller = verifyCaller(req.headers[AUTH_HEADER] as string | undefined, serviceKeys);
    if (!caller?.principalId) throw unauthenticated();
    const principal = await store.activePrincipal(pool, caller.principalId);
    if (!principal) throw unauthenticated();
    return { principal, actor: { type: "employee" as const, id: principal.id, requestId: req.id } };
  }

  /** Service-only calls (no employee yet), currently from the employee web server. */
  function webService(req: FastifyRequest) {
    const caller = verifyCaller(req.headers[AUTH_HEADER] as string | undefined, serviceKeys);
    if (!caller || caller.service !== "web") throw unauthenticated();
    return { type: "service" as const, id: "web", requestId: req.id };
  }

  // ---------- public /v1 (forwarded by the employee web server) ----------

  app.get("/v1/me", async (req) => {
    const { principal } = await employee(req);
    return { principal, memberships: await store.listMemberships(pool, principal.id) };
  });

  app.put<{ Params: { workspaceId: string; principalId: string }; Body: { role: store.Role } }>(
    "/v1/workspaces/:workspaceId/members/:principalId",
    {
      schema: {
        params: memberParams,
        body: {
          type: "object",
          required: ["role"],
          additionalProperties: false,
          properties: { role: { enum: ["viewer", "contributor", "admin"] } },
        },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return store.setMembership(pool, req.params.workspaceId, req.params.principalId, req.body.role, actor);
    },
  );

  app.delete<{ Params: { workspaceId: string; principalId: string } }>(
    "/v1/workspaces/:workspaceId/members/:principalId",
    { schema: { params: memberParams } },
    async (req, reply) => {
      const { actor } = await employee(req);
      await store.removeMembership(pool, req.params.workspaceId, req.params.principalId, actor);
      return reply.status(204).send();
    },
  );

  // ---------- F02 catalog ----------

  const idemKey = (req: FastifyRequest) => req.headers["idempotency-key"] as string | undefined;

  app.get<{ Params: WsParams }>("/v1/workspaces/:workspaceId", { schema: { params: params("workspaceId") } }, async (req) => {
    const { actor } = await employee(req);
    return catalog.getWorkspace(pool, req.params.workspaceId, actor);
  });

  app.get<{ Params: FolderParams }>(
    "/v1/workspaces/:workspaceId/folders/:folderId",
    { schema: { params: params("workspaceId", "folderId") } },
    async (req) => {
      const { actor } = await employee(req);
      return catalog.getFolder(pool, req.params.workspaceId, req.params.folderId, actor);
    },
  );

  app.post<{ Params: WsParams; Body: { parentId: string; name: string } }>(
    "/v1/workspaces/:workspaceId/folders",
    {
      schema: {
        params: params("workspaceId"),
        body: {
          type: "object",
          required: ["parentId", "name"],
          additionalProperties: false,
          properties: { parentId: uuid, name: { type: "string", maxLength: 1024 } },
        },
      },
    },
    async (req, reply) => {
      const { actor } = await employee(req);
      const folder = await catalog.createFolder(pool, req.params.workspaceId, req.body, actor, idemKey(req));
      return reply.status(201).send(folder);
    },
  );

  app.patch<{ Params: FolderParams; Body: { name: string; recordVersion: number } }>(
    "/v1/workspaces/:workspaceId/folders/:folderId",
    {
      schema: {
        params: params("workspaceId", "folderId"),
        body: {
          type: "object",
          required: ["name", "recordVersion"],
          additionalProperties: false,
          properties: { name: { type: "string", maxLength: 1024 }, recordVersion: { type: "integer", minimum: 1 } },
        },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return catalog.renameFolder(pool, req.params.workspaceId, req.params.folderId, req.body, actor);
    },
  );

  app.get<{ Params: FolderParams; Querystring: { cursor?: string; limit?: number } }>(
    "/v1/workspaces/:workspaceId/folders/:folderId/children",
    { schema: { params: params("workspaceId", "folderId"), querystring: { type: "object", properties: pageQuery } } },
    async (req) => {
      const { actor } = await employee(req);
      return catalog.listChildren(pool, cursorKey, req.params.workspaceId, req.params.folderId, req.query, actor);
    },
  );

  app.get<{ Params: WsParams; Querystring: catalog.SearchQuery }>(
    "/v1/workspaces/:workspaceId/search",
    {
      schema: {
        params: params("workspaceId"),
        querystring: {
          type: "object",
          properties: {
            ...pageQuery,
            q: { type: "string", maxLength: 200 },
            type: { type: "string", maxLength: 200 },
            from: { type: "string", maxLength: 40 },
            to: { type: "string", maxLength: 40 },
          },
        },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return catalog.search(pool, cursorKey, req.params.workspaceId, req.query, actor);
    },
  );

  // ---------- F08 folder permissions and member administration ----------

  app.get<{ Params: FolderParams }>(
    "/v1/workspaces/:workspaceId/folders/:folderId/permissions",
    { schema: { params: params("workspaceId", "folderId") } },
    async (req) => {
      const { actor } = await employee(req);
      return catalog.getPermissions(pool, req.params.workspaceId, req.params.folderId, actor);
    },
  );

  app.put<{
    Params: FolderParams;
    Body: { policyRevision: number; restricted: boolean; grants: { principalId: string; role: "none" | "viewer" | "contributor" }[]; reason?: string };
  }>(
    "/v1/workspaces/:workspaceId/folders/:folderId/permissions",
    {
      schema: {
        params: params("workspaceId", "folderId"),
        body: {
          type: "object",
          required: ["policyRevision", "restricted", "grants"],
          additionalProperties: false,
          properties: {
            policyRevision: { type: "integer", minimum: 0 },
            restricted: { type: "boolean" },
            reason: { type: "string", maxLength: 500 },
            grants: {
              type: "array",
              maxItems: 500,
              items: {
                type: "object",
                required: ["principalId", "role"],
                additionalProperties: false,
                properties: { principalId: uuid, role: { enum: ["none", "viewer", "contributor"] } },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return catalog.setPermissions(pool, req.params.workspaceId, req.params.folderId, req.body, actor);
    },
  );

  app.get<{ Params: WsParams }>("/v1/workspaces/:workspaceId/members", { schema: { params: params("workspaceId") } }, async (req) => {
    const { actor } = await employee(req);
    return catalog.listMembers(pool, req.params.workspaceId, actor);
  });

  app.get<{ Params: WsParams; Querystring: { email: string } }>(
    "/v1/workspaces/:workspaceId/principals",
    {
      schema: {
        params: params("workspaceId"),
        querystring: { type: "object", required: ["email"], properties: { email: { type: "string", maxLength: 320 } } },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return catalog.findPrincipal(pool, req.params.workspaceId, req.query.email, actor);
    },
  );

  // ---------- F05 documents, history, restore and trash ----------
  // `([0-9a-f-]{36})::verb` keeps the colon verb out of the parameter (POST /v1/files/{id}:trash).

  type FileParams = { fileId: string };
  const fileParams = params("fileId");

  app.get<{ Params: FileParams }>("/v1/files/:fileId", { schema: { params: fileParams } }, async (req) => {
    const { actor } = await employee(req);
    return revisions.getDocument(pool, req.params.fileId, actor);
  });

  app.get<{ Params: FileParams }>("/v1/files/:fileId/versions", { schema: { params: fileParams } }, async (req) => {
    const { actor } = await employee(req);
    return revisions.listVersions(pool, req.params.fileId, actor);
  });

  app.post<{ Params: FileParams & { versionId: string }; Body: { expectedEffectiveRevisionId: string | null } }>(
    "/v1/files/:fileId/versions/:versionId([0-9a-f-]{36})::restore",
    {
      schema: {
        params: params("fileId", "versionId"),
        body: {
          type: "object",
          required: ["expectedEffectiveRevisionId"],
          additionalProperties: false,
          properties: { expectedEffectiveRevisionId: { anyOf: [uuid, { type: "null" }] } },
        },
      },
    },
    async (req, reply) => {
      const { actor } = await employee(req);
      const restored = await revisions.restoreVersion(pool, req.params.fileId, req.params.versionId, req.body, actor, idemKey(req));
      return reply.status(201).send(restored);
    },
  );

  app.post<{ Params: FileParams }>("/v1/files/:fileId([0-9a-f-]{36})::trash", { schema: { params: fileParams } }, async (req) => {
    const { actor } = await employee(req);
    return revisions.trashDocument(pool, req.params.fileId, actor);
  });

  app.post<{ Params: FileParams; Body: { folderId?: string } }>(
    "/v1/files/:fileId([0-9a-f-]{36})::restore-from-trash",
    { schema: { params: fileParams, body: { type: "object", additionalProperties: false, properties: { folderId: uuid } } } },
    async (req) => {
      const { actor } = await employee(req);
      return revisions.restoreFromTrash(pool, req.params.fileId, req.body ?? {}, actor);
    },
  );

  app.get<{ Params: WsParams }>("/v1/workspaces/:workspaceId/trash", { schema: { params: params("workspaceId") } }, async (req) => {
    const { actor } = await employee(req);
    return revisions.listTrash(pool, req.params.workspaceId, actor);
  });

  // ---------- F11 document remarks ----------

  app.get<{ Params: FileParams; Querystring: { revisionId?: string; cursor?: string } }>(
    "/v1/files/:fileId/remarks",
    {
      schema: {
        params: fileParams,
        querystring: {
          type: "object",
          properties: { revisionId: uuid, cursor: { type: "string", maxLength: 2048 } },
        },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return remarks.listRemarks(pool, cursorKey, req.params.fileId, req.query, actor);
    },
  );

  app.post<{ Params: FileParams; Body: remarks.RemarkInput }>(
    "/v1/files/:fileId/remarks",
    {
      schema: {
        params: fileParams,
        body: {
          type: "object",
          required: ["text", "scope"],
          additionalProperties: false,
          properties: {
            text: { type: "string", maxLength: 4500 },
            scope: { enum: ["document", "revision"] },
            revisionId: uuid,
            correctsRemarkId: uuid,
          },
        },
      },
    },
    async (req, reply) => {
      const { actor } = await employee(req);
      return reply.status(201).send(await remarks.addRemark(pool, req.params.fileId, req.body, actor, idemKey(req)));
    },
  );

  // ---------- F12 approval templates, routing, reviews and reviewer queue ----------

  const stepsSchema = {
    type: "array",
    minItems: 1,
    maxItems: 10,
    items: {
      type: "object",
      required: ["name", "approvers"],
      additionalProperties: false,
      properties: {
        name: { type: "string", maxLength: 120 },
        approvers: { type: "array", minItems: 1, maxItems: 50, items: uuid },
      },
    },
  } as const;

  app.get<{ Params: WsParams }>(
    "/v1/workspaces/:workspaceId/approval-templates",
    { schema: { params: params("workspaceId") } },
    async (req) => {
      const { actor } = await employee(req);
      return approvals.listTemplates(pool, req.params.workspaceId, actor);
    },
  );

  app.post<{ Params: WsParams; Body: { name: string; steps: approvals.Step[] } }>(
    "/v1/workspaces/:workspaceId/approval-templates",
    {
      schema: {
        params: params("workspaceId"),
        body: {
          type: "object",
          required: ["name", "steps"],
          additionalProperties: false,
          properties: { name: { type: "string", maxLength: 200 }, steps: stepsSchema },
        },
      },
    },
    async (req, reply) => {
      const { actor } = await employee(req);
      return reply.status(201).send(await approvals.createTemplate(pool, req.params.workspaceId, req.body, actor, idemKey(req)));
    },
  );

  app.post<{ Params: WsParams & { templateId: string }; Body: { steps: approvals.Step[] } }>(
    "/v1/workspaces/:workspaceId/approval-templates/:templateId/versions",
    {
      schema: {
        params: params("workspaceId", "templateId"),
        body: {
          type: "object",
          required: ["steps"],
          additionalProperties: false,
          properties: { steps: stepsSchema },
        },
      },
    },
    async (req, reply) => {
      const { actor } = await employee(req);
      return reply.status(201).send(await approvals.addTemplateVersion(pool, req.params.workspaceId, req.params.templateId, req.body, actor));
    },
  );

  app.put<{
    Params: WsParams & { scopeType: "folder" | "category"; scopeId: string };
    Body: { templateVersionId: string; expectedRevision: number };
  }>(
    "/v1/workspaces/:workspaceId/approval-template-assignments/:scopeType/:scopeId",
    {
      schema: {
        params: {
          type: "object",
          required: ["workspaceId", "scopeType", "scopeId"],
          properties: {
            workspaceId: uuid,
            scopeType: { enum: ["folder", "category"] },
            scopeId: { type: "string", minLength: 1, maxLength: 80 },
          },
        },
        body: {
          type: "object",
          required: ["templateVersionId", "expectedRevision"],
          additionalProperties: false,
          properties: {
            templateVersionId: uuid,
            expectedRevision: { type: "integer", minimum: 0 },
          },
        },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return approvals.setAssignment(pool, req.params.workspaceId, req.params.scopeType, req.params.scopeId, req.body, actor);
    },
  );

  app.get<{ Params: WsParams; Querystring: { cursor?: string } }>(
    "/v1/workspaces/:workspaceId/review-queue",
    {
      schema: {
        params: params("workspaceId"),
        querystring: { type: "object", properties: { cursor: { type: "string", maxLength: 2048 } } },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return approvals.reviewQueue(pool, cursorKey, req.params.workspaceId, req.query.cursor, actor);
    },
  );

  app.get<{ Params: FileParams }>("/v1/files/:fileId/reviews", { schema: { params: fileParams } }, async (req) => {
    const { actor } = await employee(req);
    return approvals.listReviews(pool, req.params.fileId, actor);
  });

  app.post<{ Params: FileParams & { versionId: string } }>(
    "/v1/files/:fileId/versions/:versionId([0-9a-f-]{36})::submit-review",
    { schema: { params: params("fileId", "versionId") } },
    async (req, reply) => {
      const { actor } = await employee(req);
      return reply.status(201).send(await approvals.submitReview(pool, req.params.fileId, req.params.versionId, actor, idemKey(req)));
    },
  );

  app.post<{
    Params: FileParams & { reviewId: string; step: string };
    Body: approvals.DecisionInput;
  }>(
    "/v1/files/:fileId/reviews/:reviewId/steps/:step(\\d+)::decide",
    {
      schema: {
        params: {
          type: "object",
          required: ["fileId", "reviewId", "step"],
          properties: { fileId: uuid, reviewId: uuid, step: { type: "string", pattern: "^[1-9][0-9]?$" } },
        },
        body: {
          type: "object",
          required: ["decision", "expectedReviewVersion"],
          additionalProperties: false,
          properties: {
            decision: { enum: ["approve", "return"] },
            note: { type: "string", maxLength: 4500 },
            expectedReviewVersion: { type: "integer", minimum: 1 },
          },
        },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return approvals.decide(pool, req.params.fileId, req.params.reviewId, Number(req.params.step), req.body, actor, idemKey(req));
    },
  );

  app.post<{ Params: FileParams & { reviewId: string }; Body: { reason: string } }>(
    "/v1/files/:fileId/reviews/:reviewId([0-9a-f-]{36})::cancel",
    {
      schema: {
        params: params("fileId", "reviewId"),
        body: {
          type: "object",
          required: ["reason"],
          additionalProperties: false,
          properties: { reason: { type: "string", maxLength: 4500 } },
        },
      },
    },
    async (req) => {
      const { actor } = await employee(req);
      return approvals.cancelReview(pool, req.params.fileId, req.params.reviewId, req.body, actor);
    },
  );

  // ---------- internal: Transfer only (F03 upload reservations) ----------

  /** Transfer acting for an employee (who must still be active), or for itself (sweeper). */
  async function transfer(req: FastifyRequest, needEmployee: boolean) {
    const caller = verifyCaller(req.headers[AUTH_HEADER] as string | undefined, serviceKeys);
    if (!caller || caller.service !== "transfer") throw unauthenticated();
    if (!caller.principalId) {
      if (needEmployee) throw unauthenticated();
      return { type: "service" as const, id: "transfer", requestId: req.id };
    }
    if (!(await store.activePrincipal(pool, caller.principalId))) throw unauthenticated();
    return { type: "employee" as const, id: caller.principalId, requestId: req.id };
  }
  const uploadParams = params("uploadId");

  app.post<{ Body: uploads.ReserveInput }>(
    "/internal/v1/uploads",
    {
      schema: {
        body: {
          type: "object",
          required: ["uploadId", "workspaceId", "name", "byteSize", "sha256"],
          additionalProperties: false,
          properties: {
            uploadId: uuid,
            workspaceId: uuid,
            folderId: uuid,
            fileId: uuid,
            expectedEffectiveRevisionId: { anyOf: [uuid, { type: "null" }] },
            name: { type: "string", maxLength: 1024 },
            byteSize: { type: "integer", minimum: 1 },
            sha256: { type: "string", maxLength: 64 },
          },
        },
      },
    },
    async (req, reply) => {
      const caller = await transfer(req, true);
      return reply.status(201).send(await uploads.reserve(pool, req.body, caller as catalog.Employee));
    },
  );

  app.post<{ Params: { uploadId: string } }>("/internal/v1/uploads/:uploadId/authorize", { schema: { params: uploadParams } }, async (req) => {
    const caller = await transfer(req, true);
    return uploads.authorize(pool, req.params.uploadId, caller as catalog.Employee);
  });

  app.post<{ Params: { uploadId: string } }>("/internal/v1/uploads/:uploadId/received", { schema: { params: uploadParams } }, async (req) => {
    return uploads.markReceived(pool, req.params.uploadId, await transfer(req, false));
  });

  app.post<{ Params: { uploadId: string }; Body: { reason: string } }>(
    "/internal/v1/uploads/:uploadId/release",
    {
      schema: {
        params: uploadParams,
        body: { type: "object", required: ["reason"], properties: { reason: { enum: ["canceled", "expired", "rejected", "abandoned"] } } },
      },
    },
    async (req) => uploads.release(pool, req.params.uploadId, req.body.reason, await transfer(req, false)),
  );

  // ---------- internal: Transfer only (F04 drafts and holds, F05 purge, F06 download decisions) ----------

  const candidateParams = params("candidateId");

  app.post<{ Params: { candidateId: string }; Body: revisions.DraftInput }>(
    "/internal/v1/candidates/:candidateId/draft",
    {
      schema: {
        params: candidateParams,
        body: {
          type: "object",
          required: ["objectKey", "byteSize", "sha256", "scan"],
          additionalProperties: false,
          properties: {
            objectKey: { type: "string", maxLength: 512 },
            byteSize: { type: "integer", minimum: 1 },
            sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
            scan: { type: "object" },
          },
        },
      },
    },
    async (req) => revisions.registerDraft(pool, req.params.candidateId, req.body, await transfer(req, false)),
  );

  app.post<{ Params: { candidateId: string }; Body: { reason: string } }>(
    "/internal/v1/candidates/:candidateId/hold",
    { schema: { params: candidateParams, body: { type: "object", required: ["reason"], properties: { reason: { type: "string" } } } } },
    async (req) =>
      revisions.holdCandidate(pool, req.params.candidateId, revisions.validateHoldReason(req.body.reason), await transfer(req, false)),
  );

  app.post<{ Body: { fileId: string; versionId?: string } }>(
    "/internal/v1/downloads/authorize",
    {
      schema: {
        body: { type: "object", required: ["fileId"], additionalProperties: false, properties: { fileId: uuid, versionId: uuid } },
      },
    },
    async (req) => revisions.authorizeDownload(pool, req.body, (await transfer(req, true)) as catalog.Employee),
  );

  app.post<{ Body: { limit?: number } }>(
    "/internal/v1/purges/claim",
    { schema: { body: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 100 } } } } },
    async (req) => {
      await transfer(req, false);
      return revisions.claimPurges(pool, req.body?.limit ?? 20);
    },
  );

  app.post<{ Params: { purgeId: string } }>(
    "/internal/v1/purges/:purgeId/done",
    { schema: { params: params("purgeId") } },
    async (req, reply) => {
      await revisions.completePurge(pool, req.params.purgeId, await transfer(req, false));
      return reply.status(204).send();
    },
  );

  // ---------- internal: employee web server only, never exposed through the gateway ----------

  app.post<{ Body: { email: string; password: string } }>(
    "/internal/v1/auth/login",
    {
      schema: {
        body: {
          type: "object",
          required: ["email", "password"],
          additionalProperties: false,
          properties: { email: { type: "string", maxLength: 320 }, password: { type: "string", maxLength: 256 } },
        },
      },
    },
    async (req) => ({ principalId: await store.login(pool, req.body.email, req.body.password, webService(req)) }),
  );

  app.post<{ Body: { token: string; password: string } }>(
    "/internal/v1/auth/redeem",
    {
      schema: {
        body: {
          type: "object",
          required: ["token", "password"],
          additionalProperties: false,
          properties: { token: { type: "string", maxLength: 128 }, password: { type: "string", maxLength: 256 } },
        },
      },
    },
    async (req) => ({ principalId: await store.redeemSecret(pool, req.body.token, req.body.password, webService(req)) }),
  );

  return app;
}
