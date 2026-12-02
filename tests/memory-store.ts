// In-memory ObjectStore test double. Mirrors the S3/R2 behaviour Transfer relies on:
// multipart handles, part receipts (ETags), complete/abort, and HEAD of the assembled object.
import { randomBytes } from "node:crypto";
import type { ObjectStore, StoredPart } from "../services/transfer/src/storage.ts";

type Upload = { key: string; parts: Map<number, StoredPart> };

export function memoryStore() {
  const uploads = new Map<string, Upload>();
  const objects = new Map<string, { size: number }>();
  const calls = { create: 0, complete: 0, abort: 0 };
  const faults = {
    /** "after": assemble the object, then throw (lost response). "before": throw without assembling. */
    complete: null as null | "after" | "before",
    /** Add bytes to the assembled object's size (provider reports a different total). */
    sizeSkew: 0,
  };

  const store: ObjectStore = {
    async createMultipart(key) {
      calls.create++;
      const id = randomBytes(8).toString("hex");
      uploads.set(id, { key, parts: new Map() });
      return id;
    },
    async signPart(key, uploadId, partNumber, ttl) {
      return `memory://upload?key=${encodeURIComponent(key)}&uploadId=${uploadId}&partNumber=${partNumber}&ttl=${ttl}`;
    },
    async listParts(_key, uploadId) {
      const u = uploads.get(uploadId);
      if (!u) throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" });
      return [...u.parts.values()].sort((a, b) => a.partNumber - b.partNumber);
    },
    async complete(key, uploadId, parts) {
      calls.complete++;
      const fault = faults.complete;
      faults.complete = null;
      if (fault === "before") throw new Error("InternalError");
      const u = uploads.get(uploadId);
      if (!u) throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" });
      let size = 0;
      for (const p of parts) {
        const got = u.parts.get(p.partNumber);
        if (!got || got.etag !== p.etag) throw Object.assign(new Error("InvalidPart"), { name: "InvalidPart" });
        size += got.size;
      }
      objects.set(key, { size: size + faults.sizeSkew });
      uploads.delete(uploadId);
      if (fault === "after") throw new Error("socket hang up");
    },
    async abort(_key, uploadId) {
      calls.abort++;
      uploads.delete(uploadId);
    },
    async head(key) {
      return objects.get(key) ?? null;
    },
  };

  /** Simulate the browser PUT to a signed part URL. Returns the ETag receipt. */
  function put(url: string, size: number): string {
    const q = new URL(url).searchParams;
    const u = uploads.get(q.get("uploadId")!);
    if (!u) throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" });
    const etag = randomBytes(16).toString("hex");
    const partNumber = Number(q.get("partNumber"));
    u.parts.set(partNumber, { partNumber, etag, size });
    return etag;
  }

  return { store, put, calls, faults, openUploads: () => uploads.size };
}
