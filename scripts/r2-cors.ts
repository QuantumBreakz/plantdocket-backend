/**
 * Apply the bucket CORS rule browser uploads need (F03-A11): PUT from the exact employee
 * origin only, with ETag exposed so the browser can read each part receipt.
 *   PD_WEB_ORIGIN=https://docs.example.internal pnpm r2:cors
 * Uses the PD_S3_* settings. Run once per bucket and again if the employee origin changes.
 */
import { GetBucketCorsCommand, PutBucketCorsCommand, S3Client } from "@aws-sdk/client-s3";
import { env } from "../internal/platform/db.ts";
import { s3ConfigFromEnv } from "../services/transfer/src/storage.ts";

const cfg = s3ConfigFromEnv(process.env);
if (!cfg) throw new Error("set PD_S3_ENDPOINT, PD_S3_BUCKET, PD_S3_ACCESS_KEY_ID and PD_S3_SECRET_ACCESS_KEY first");
const origin = new URL(env("PD_WEB_ORIGIN")).origin;

const client = new S3Client({
  endpoint: cfg.endpoint,
  region: cfg.region,
  credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
  forcePathStyle: true,
});
await client.send(
  new PutBucketCorsCommand({
    Bucket: cfg.bucket,
    CORSConfiguration: {
      CORSRules: [{ AllowedOrigins: [origin], AllowedMethods: ["PUT"], AllowedHeaders: ["content-type"], ExposeHeaders: ["ETag"], MaxAgeSeconds: 3600 }],
    },
  }),
);
const now = await client.send(new GetBucketCorsCommand({ Bucket: cfg.bucket }));
console.log(JSON.stringify({ bucket: cfg.bucket, cors: now.CORSRules }, null, 2));
