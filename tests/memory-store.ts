// In-memory ObjectStore test double. Mirrors the S3/R2 behaviour Transfer relies on:
// multipart handles, part receipts (ETags), complete/abort, HEAD, streamed reads, copy,
// delete and signed GET. Bodies are real bytes or a synthetic repeated byte (so a
// 500,000,000-byte object can be streamed without holding it in memory).
import { randomBytes } from "node:crypto";
import type { ObjectStore, StoredPart } from "../services/transfer/src/storage.ts";

type Body = { size: number; bytes?: Buffer; fill?: number };
type Part = StoredPart & { body: Body };
type Upload = { key: string; parts: Map<number, Part> };

const CHUNK = 1024 * 1024;

async function* stream(body: Body, truncateTo?: number): AsyncIterable<Uint8Array> {
  const size = truncateTo ?? body.size;
  if (body.bytes) {
    for (let off = 0; off < size; off += CHUNK) yield body.bytes.subarray(off, Math.min(off + CHUNK, size));
    return;
  }
  const block = Buffer.alloc(CHUNK, body.fill ?? 0);
  for (let off = 0; off < size; off += CHUNK) yield block.subarray(0, Math.min(CHUNK, size - off));
}

export function memoryStore() {
  const uploads = new Map<string, Upload>();
  const objects = new Map<string, Body>();
  const calls = { create: 0, complete: 0, abort: 0, copy: 0, remove: 0, signGet: 0 };
  const faults = {
    /** "after": assemble the object, then throw (lost response). "before": throw without assembling. */
    complete: null as null | "after" | "before",
    /** Add bytes to the assembled object's size (provider reports a different total). */
    sizeSkew: 0,
    /** Next read of this key returns only this many bytes (truncated storage read). */
    truncateRead: null as null | { key: string; bytes: number },
    /** Throw on the next head() or signGet(). */
    headFails: false,
    signFails: false,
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
      return [...u.parts.values()].map(({ partNumber, etag, size }) => ({ partNumber, etag, size })).sort((a, b) => a.partNumber - b.partNumber);
    },
    async complete(key, uploadId, parts) {
      calls.complete++;
      const fault = faults.complete;
      faults.complete = null;
      if (fault === "before") throw new Error("InternalError");
      const u = uploads.get(uploadId);
      if (!u) throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" });
      const bodies: Body[] = [];
      for (const p of parts) {
        const got = u.parts.get(p.partNumber);
        if (!got || got.etag !== p.etag) throw Object.assign(new Error("InvalidPart"), { name: "InvalidPart" });
        bodies.push(got.body);
      }
      const size = bodies.reduce((n, b) => n + b.size, 0) + faults.sizeSkew;
      const allBytes = bodies.every((b) => b.bytes);
      objects.set(key, allBytes ? { size, bytes: Buffer.concat(bodies.map((b) => b.bytes!)) } : { size, fill: bodies[0]?.fill ?? 0 });
      uploads.delete(uploadId);
      if (fault === "after") throw new Error("socket hang up");
    },
    async abort(_key, uploadId) {
      calls.abort++;
      uploads.delete(uploadId);
    },
    async head(key) {
      if (faults.headFails) {
        faults.headFails = false;
        throw new Error("ServiceUnavailable");
      }
      const o = objects.get(key);
      return o ? { size: o.size } : null;
    },
    async read(key) {
      const o = objects.get(key);
      if (!o) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
      const t = faults.truncateRead;
      if (t && t.key === key) {
        faults.truncateRead = null;
        return stream(o, t.bytes);
      }
      return stream(o);
    },
    async copy(fromKey, toKey) {
      calls.copy++;
      const o = objects.get(fromKey);
      if (!o) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
      objects.set(toKey, { ...o });
    },
    async remove(key) {
      calls.remove++;
      objects.delete(key);
    },
    async signGet(key, ttl, filename) {
      calls.signGet++;
      if (faults.signFails) {
        faults.signFails = false;
        throw new Error("SignatureDoesNotMatch");
      }
      return `memory://get?key=${encodeURIComponent(key)}&ttl=${ttl}&filename=${encodeURIComponent(filename)}`;
    },
  };

  /** Simulate the browser PUT to a signed part URL: a size (synthetic zero bytes) or real bytes. Returns the ETag. */
  function put(url: string, content: number | Buffer): string {
    const q = new URL(url).searchParams;
    const u = uploads.get(q.get("uploadId")!);
    if (!u) throw Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" });
    const etag = randomBytes(16).toString("hex");
    const partNumber = Number(q.get("partNumber"));
    const body: Body = typeof content === "number" ? { size: content, fill: 0 } : { size: content.length, bytes: content };
    u.parts.set(partNumber, { partNumber, etag, size: body.size, body });
    return etag;
  }

  /** Place an object directly (fixtures for approved revisions). */
  function putObject(key: string, content: Buffer | { size: number; fill: number }) {
    objects.set(key, Buffer.isBuffer(content) ? { size: content.length, bytes: content } : content);
  }

  /** Read a URL issued by signGet: the exact object bytes a browser would receive. */
  async function fetchSigned(url: string): Promise<Buffer | null> {
    const key = new URL(url).searchParams.get("key")!;
    const o = objects.get(key);
    if (!o) return null;
    const parts: Buffer[] = [];
    for await (const c of stream(o)) parts.push(Buffer.from(c));
    return Buffer.concat(parts);
  }

  return { store, put, putObject, fetchSigned, calls, faults, objects, openUploads: () => uploads.size };
}
