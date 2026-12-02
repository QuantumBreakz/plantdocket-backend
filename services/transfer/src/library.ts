/**
 * Transfer's client for Library's internal upload endpoints. Library is the authority:
 * its 4xx answers pass through unchanged; transport failures and 5xx become 503 so the
 * caller keeps durable intent and retries.
 */
import { ApiError } from "../../../internal/platform/http.ts";
import { AUTH_HEADER, signCaller } from "../../../internal/platform/identity.ts";

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown> }>;

export type Reservation = { uploadId: string; candidateId: string; documentId: string; folderId: string; reservedUntil: string; state: string };

export function libraryClient(baseUrl: string, signingKey: string, doFetch: Fetch = (u, i) => fetch(u, { ...i, signal: AbortSignal.timeout(10_000) })) {
  async function call<T>(path: string, principalId: string | null, body: unknown, requestId?: string): Promise<T> {
    let res: { status: number; json(): Promise<unknown> };
    try {
      res = await doFetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: {
          [AUTH_HEADER]: signCaller("transfer", signingKey, principalId),
          "content-type": "application/json",
          ...(requestId ? { "x-request-id": requestId } : {}),
        },
        body: JSON.stringify(body ?? {}),
      });
    } catch {
      throw new ApiError(503, "unavailable", "The document library is unavailable. Try again.");
    }
    const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    if (res.status >= 200 && res.status < 300) return data as T;
    if (res.status >= 500 || res.status === 401) throw new ApiError(503, "unavailable", "The document library is unavailable. Try again.");
    throw new ApiError(res.status, data.code ?? "rejected", data.message);
  }

  return {
    reserve: (input: Record<string, unknown>, principalId: string, requestId?: string) =>
      call<Reservation>("/internal/v1/uploads", principalId, input, requestId),
    authorize: (uploadId: string, principalId: string, requestId?: string) =>
      call<Reservation>(`/internal/v1/uploads/${uploadId}/authorize`, principalId, {}, requestId),
    received: (uploadId: string) => call<Reservation>(`/internal/v1/uploads/${uploadId}/received`, null, {}),
    release: (uploadId: string, reason: "canceled" | "expired" | "rejected" | "abandoned") =>
      call<Reservation>(`/internal/v1/uploads/${uploadId}/release`, null, { reason }),
  };
}

export type LibraryClient = ReturnType<typeof libraryClient>;
