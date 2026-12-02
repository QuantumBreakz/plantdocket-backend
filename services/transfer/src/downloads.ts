/**
 * F06 employee download. Library decides the exact version; Transfer checks the exact object,
 * records the authorization and only then returns a 60-second attachment URL.
 * An issued URL may be reused within its lifetime and a started transfer may finish;
 * every new or renewed URL goes through a fresh decision (F06 NFR1, F06-A03, A06).
 */
import type pg from "pg";
import { withTx } from "../../../internal/platform/db.ts";
import { ApiError } from "../../../internal/platform/http.ts";
import { emitEvent } from "../../../internal/platform/outbox.ts";
import type { LibraryClient } from "./library.ts";
import type { ObjectStore } from "./storage.ts";

export const DOWNLOAD_URL_SECONDS = 60;

export function downloadService(pool: pg.Pool, library: LibraryClient, store: ObjectStore | null, log: { error(obj: object, msg: string): void }) {
  async function authorize(fileId: string, versionId: string | undefined, caller: { principalId: string; requestId?: string }) {
    if (!store) throw new ApiError(503, "storage_unavailable", "File storage is not configured for this installation.");
    const d = await library.authorizeDownload({ fileId, ...(versionId ? { versionId } : {}) }, caller.principalId, caller.requestId);

    // Never fall back to another version: a missing exact object is an integrity fault (F06-A05).
    let head: { size: number } | null;
    try {
      head = await store.head(d.objectKey);
    } catch {
      throw new ApiError(503, "storage_unavailable", "Storage is unavailable. Try again shortly.");
    }
    if (!head || head.size !== d.byteSize) {
      log.error({ alert: "download_object_missing", versionId: d.versionId, requestId: caller.requestId }, "exact revision object missing or wrong size");
      throw new ApiError(503, "object_unavailable", "This revision is temporarily unavailable. Operators have been alerted.");
    }

    let url: string;
    try {
      url = await store.signGet(d.objectKey, DOWNLOAD_URL_SECONDS, d.name);
    } catch {
      throw new ApiError(503, "storage_unavailable", "Storage is unavailable. Try again shortly.");
    }
    const expiresAt = new Date(Date.now() + DOWNLOAD_URL_SECONDS * 1000);
    // Record issuance before the capability leaves the service; failure means no URL (F06-A07).
    try {
      await withTx(pool, async (tx) => {
        await tx.query(
          `INSERT INTO download_authorizations (workspace_id, principal_id, file_id, version_id, request_id, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [d.workspaceId, caller.principalId, d.fileId, d.versionId, caller.requestId ?? null, expiresAt],
        );
        await emitEvent(tx, "transfer", { type: "employee", id: caller.principalId, requestId: caller.requestId }, "download.authorized", { fileId: d.fileId, versionId: d.versionId }, d.workspaceId);
      });
    } catch {
      throw new ApiError(503, "unavailable", "The download could not be authorized. Try again.");
    }
    return {
      url,
      expiresAt: expiresAt.toISOString(),
      fileId: d.fileId,
      versionId: d.versionId,
      number: d.number,
      filename: d.name,
      byteSize: d.byteSize,
      sha256: d.sha256,
      mediaType: d.mediaType,
    };
  }
  return { authorize };
}
