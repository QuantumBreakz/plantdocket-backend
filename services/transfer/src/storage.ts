/**
 * S3-compatible object storage used by Transfer. Production target is Cloudflare R2
 * (endpoint https://<account>.r2.cloudflarestorage.com, region "auto").
 * R2 rules that shape this design: all parts except the last must be the same size
 * (we use fixed 16 MiB parts), ListParts is supported, and the browser needs a bucket
 * CORS rule that allows PUT from the employee origin and exposes ETag.
 */
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export type StoredPart = { partNumber: number; etag: string; size: number };

/** Two implementations: R2 (below) and the in-memory test double in tests/. */
export interface ObjectStore {
  createMultipart(key: string): Promise<string>;
  signPart(key: string, uploadId: string, partNumber: number, expiresInSeconds: number): Promise<string>;
  listParts(key: string, uploadId: string): Promise<StoredPart[]>;
  complete(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void>;
  abort(key: string, uploadId: string): Promise<void>;
  head(key: string): Promise<{ size: number } | null>;
  /** Stream an object's bytes (scan input, copy verification). */
  read(key: string): Promise<AsyncIterable<Uint8Array>>;
  /** Server-side copy to a new immutable key. */
  copy(fromKey: string, toKey: string): Promise<void>;
  remove(key: string): Promise<void>;
  /** Short-lived GET URL that downloads as an attachment with a safe filename. */
  signGet(key: string, expiresInSeconds: number, filename: string): Promise<string>;
}

/** RFC 6266 attachment header with an ASCII fallback and a UTF-8 filename*. */
export function attachment(filename: string): string {
  const clean = filename.replace(/[\p{Cc}"\\/]/gu, "_").slice(0, 200) || "download";
  const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
  const ext = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${ext}`;
}

export const unquote = (etag: string) => etag.replace(/^"|"$/g, "");

export type S3Config = { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string };

export function s3ConfigFromEnv(env: NodeJS.ProcessEnv): S3Config | null {
  const { PD_S3_ENDPOINT, PD_S3_BUCKET, PD_S3_ACCESS_KEY_ID, PD_S3_SECRET_ACCESS_KEY } = env;
  if (!PD_S3_ENDPOINT || !PD_S3_BUCKET || !PD_S3_ACCESS_KEY_ID || !PD_S3_SECRET_ACCESS_KEY) return null;
  return {
    endpoint: PD_S3_ENDPOINT,
    region: env.PD_S3_REGION ?? "auto",
    bucket: PD_S3_BUCKET,
    accessKeyId: PD_S3_ACCESS_KEY_ID,
    secretAccessKey: PD_S3_SECRET_ACCESS_KEY,
  };
}

export function s3Store(cfg: S3Config): ObjectStore {
  const client = new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    forcePathStyle: true,
  });
  const Bucket = cfg.bucket;
  const isMissing = (err: unknown) => {
    const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
    return e.name === "NoSuchUpload" || e.name === "NotFound" || e.name === "NoSuchKey" || e.$metadata?.httpStatusCode === 404;
  };

  return {
    async createMultipart(key) {
      const out = await client.send(new CreateMultipartUploadCommand({ Bucket, Key: key }));
      if (!out.UploadId) throw new Error("storage returned no multipart upload id");
      return out.UploadId;
    },
    signPart(key, uploadId, partNumber, expiresIn) {
      return getSignedUrl(client, new UploadPartCommand({ Bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }), { expiresIn });
    },
    async listParts(key, uploadId) {
      const parts: StoredPart[] = [];
      let marker: string | undefined;
      do {
        const out = await client.send(new ListPartsCommand({ Bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
        for (const p of out.Parts ?? []) {
          if (p.PartNumber && p.ETag) parts.push({ partNumber: p.PartNumber, etag: unquote(p.ETag), size: p.Size ?? 0 });
        }
        marker = out.IsTruncated ? String(out.NextPartNumberMarker) : undefined;
      } while (marker);
      return parts;
    },
    async complete(key, uploadId, parts) {
      await client.send(
        new CompleteMultipartUploadCommand({
          Bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.partNumber, ETag: `"${unquote(p.etag)}"` })) },
        }),
      );
    },
    async abort(key, uploadId) {
      try {
        await client.send(new AbortMultipartUploadCommand({ Bucket, Key: key, UploadId: uploadId }));
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    },
    async head(key) {
      try {
        const out = await client.send(new HeadObjectCommand({ Bucket, Key: key }));
        return { size: out.ContentLength ?? 0 };
      } catch (err) {
        if (isMissing(err)) return null;
        throw err;
      }
    },
    async read(key) {
      const out = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      if (!out.Body) throw new Error("storage returned no body");
      return out.Body as AsyncIterable<Uint8Array>;
    },
    async copy(fromKey, toKey) {
      await client.send(new CopyObjectCommand({ Bucket, Key: toKey, CopySource: `${Bucket}/${encodeURIComponent(fromKey).replace(/%2F/g, "/")}` }));
    },
    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key: key }));
    },
    signGet(key, expiresIn, filename) {
      return getSignedUrl(
        client,
        new GetObjectCommand({ Bucket, Key: key, ResponseContentDisposition: attachment(filename), ResponseCacheControl: "private, no-store" }),
        { expiresIn },
      );
    },
  };
}
