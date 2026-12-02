import type { FastifyRequest } from "fastify";
import type pg from "pg";
import { buildServer, unauthenticated } from "../../../internal/platform/http.ts";
import { AUTH_HEADER, verifyCaller } from "../../../internal/platform/identity.ts";
import type { LibraryClient } from "./library.ts";
import type { ObjectStore } from "./storage.ts";
import { downloadService } from "./downloads.ts";
import { transferService, type CreateInput } from "./uploads.ts";

const UUID = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const uuid = { type: "string", pattern: UUID } as const;
const uploadParams = { type: "object", required: ["uploadId"], properties: { uploadId: uuid } } as const;

export type TransferDeps = { serviceKeys: Record<string, string>; library: LibraryClient; store: ObjectStore | null };

export function buildTransfer(pool: pg.Pool, deps: TransferDeps, opts: { logger?: boolean } = {}) {
  const app = buildServer("transfer", opts);
  const svc = transferService(pool, deps.library, deps.store);
  const downloads = downloadService(pool, deps.library, deps.store, app.log);

  /** Employee requests forwarded by the web server. Library rechecks the person on every authority call. */
  function employee(req: FastifyRequest) {
    const caller = verifyCaller(req.headers[AUTH_HEADER] as string | undefined, deps.serviceKeys);
    if (!caller || caller.service !== "web" || !caller.principalId) throw unauthenticated();
    return { principalId: caller.principalId, requestId: req.id };
  }
  const idem = (req: FastifyRequest) => req.headers["idempotency-key"] as string | undefined;

  app.post<{ Params: { workspaceId: string }; Body: CreateInput }>(
    "/v1/workspaces/:workspaceId/uploads",
    {
      schema: {
        params: { type: "object", required: ["workspaceId"], properties: { workspaceId: uuid } },
        body: {
          type: "object",
          required: ["name", "byteSize", "sha256"],
          additionalProperties: false,
          properties: {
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
    async (req, reply) => reply.status(201).send(await svc.create(req.params.workspaceId, req.body, employee(req), idem(req))),
  );

  app.get<{ Params: { uploadId: string } }>("/v1/uploads/:uploadId", { schema: { params: uploadParams } }, async (req) =>
    svc.status(req.params.uploadId, employee(req)),
  );

  // `::` is a literal colon in Fastify paths: POST /v1/uploads/{id}/parts:sign
  app.post<{ Params: { uploadId: string }; Body: { partNumbers: number[] } }>(
    "/v1/uploads/:uploadId/parts::sign",
    {
      schema: {
        params: uploadParams,
        body: {
          type: "object",
          required: ["partNumbers"],
          additionalProperties: false,
          properties: { partNumbers: { type: "array", minItems: 1, maxItems: 20, items: { type: "integer" } } },
        },
      },
    },
    async (req) => svc.sign(req.params.uploadId, req.body.partNumbers, employee(req)),
  );

  // POST /v1/uploads/{id}:complete
  app.post<{ Params: { uploadId: string }; Body: { parts: { partNumber: number; etag: string }[] } }>(
    "/v1/uploads/:uploadId([0-9a-f-]{36})::complete",
    {
      schema: {
        params: uploadParams,
        body: {
          type: "object",
          required: ["parts"],
          additionalProperties: false,
          properties: {
            parts: {
              type: "array",
              minItems: 1,
              maxItems: 10000,
              items: {
                type: "object",
                required: ["partNumber", "etag"],
                additionalProperties: false,
                properties: { partNumber: { type: "integer" }, etag: { type: "string", maxLength: 200 } },
              },
            },
          },
        },
      },
      bodyLimit: 1024 * 1024,
    },
    async (req, reply) => reply.status(202).send(await svc.complete(req.params.uploadId, req.body.parts, employee(req), idem(req))),
  );

  app.delete<{ Params: { uploadId: string } }>("/v1/uploads/:uploadId", { schema: { params: uploadParams } }, async (req, reply) => {
    await svc.cancel(req.params.uploadId, employee(req));
    return reply.status(204).send();
  });

  // F06: POST /v1/files/{fileId}/downloads
  app.post<{ Params: { fileId: string }; Body: { versionId?: string } }>(
    "/v1/files/:fileId/downloads",
    {
      schema: {
        params: { type: "object", required: ["fileId"], properties: { fileId: uuid } },
        body: { type: "object", additionalProperties: false, properties: { versionId: uuid } },
      },
    },
    async (req) => downloads.authorize(req.params.fileId, req.body?.versionId, employee(req)),
  );

  return { app, sweep: svc.sweep };
}
