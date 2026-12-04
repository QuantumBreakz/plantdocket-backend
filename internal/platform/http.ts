import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";

/** Stable API error. Body is always `{ code, requestId, message? }` (00-service-contracts). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

export const notFound = () => new ApiError(404, "not_found");
export const forbidden = (code = "forbidden", message?: string) => new ApiError(403, code, message);
export const unauthenticated = () => new ApiError(401, "unauthenticated");
export const conflict = (code: string, message?: string) => new ApiError(409, code, message);
export const badRequest = (code: string, message?: string) => new ApiError(400, code, message);

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

export function buildServer(service: string, opts: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({
    logger:
      opts.logger === false
        ? false
        : {
            base: { service },
            redact: {
              paths: [
                "req.headers.authorization",
                "req.headers.cookie",
                'req.headers["x-pd-auth"]',
                "req.body.password",
                "req.body.token",
              ],
              censor: "[redacted]",
            },
          },
    genReqId: (req) => {
      const given = req.headers["x-request-id"];
      return typeof given === "string" && REQUEST_ID_RE.test(given) ? given : randomUUID();
    },
    bodyLimit: 64 * 1024,
  });

  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
    reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) {
      return reply.status(err.status).send({ code: err.code, requestId: req.id, message: err.message });
    }
    const e = err as { validation?: unknown; statusCode?: number; message?: string };
    if (e.validation) {
      return reply.status(400).send({ code: "invalid_request", requestId: req.id, message: e.message });
    }
    if (e.statusCode === 413) {
      return reply.status(413).send({ code: "payload_too_large", requestId: req.id });
    }
    req.log.error({ err }, "unhandled error");
    // A dependency (DB) that cannot safely decide returns 503, never a guess.
    return reply.status(503).send({ code: "unavailable", requestId: req.id });
  });

  app.setNotFoundHandler((req, reply) => reply.status(404).send({ code: "not_found", requestId: req.id }));

  app.get("/healthz", async () => ({ status: "ok" }));
  return app;
}
