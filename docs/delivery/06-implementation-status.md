# Implementation Status

**As of 1 December 2026.** Status of the acceptance cases from the [verification matrix](05-feature-verification.md) in local and CI runs. "Passed" means an automated check exists and passes. "Blocked" names what it waits on. Staging (G4) evidence has not been collected yet.

| Phase | Scope | State |
| --- | --- | --- |
| 1 Foundations | F01 named accounts, sessions, service identity, migrator, CI | Done |
| 2 Library and permissions | F02 folders/browse/search, F08 folder permissions, member admin | Done |
| 3a Upload pipeline | F03 resumable upload (Library reservations + Transfer + browser uploader) on Cloudflare R2 | Done except R2-only legs |
| 3b Scan, revisions, download | F04 scan worker with ClamAV, F05 history/restore/trash/purge, F06 download | Done except R2-only legs |
| 4 Remarks and approvals | F11 append-only document/revision remarks, F12 multi-step approval templates, routing, review queue and release | Done |
| 5–6 | F07/F09 sharing and audit, F10 site operations | Not started |

## Case status

| Cases | Status | Where |
| --- | --- | --- |
| F01-A01–A10 | Passed | `tests/library-access.test.ts`; browser: `plantdocket-web/tests/browser/sign-in.spec.ts` (Chromium, Firefox) |
| F02-A01–A03, A05–A07 | Passed | `tests/catalog.test.ts`; browser: `library.spec.ts` |
| F02-A04 | Passed locally: list p95 ≈ 6 ms, search p95 ≈ 5 ms on 10,000 items (server-side, dev laptop) | `tests/perf.test.ts`; repeat on the staging profile |
| F03-A02–A10 | Passed against the in-memory S3 double | `tests/uploads.test.ts` |
| F03-A01 | Service leg passed (3 × 500,000,000-byte sessions, resume from accepted parts). Browser leg **blocked: R2 credentials** | `uploads.test.ts`; `upload.spec.ts` with `PD_TEST_R2=1` |
| F03-A11 | **Blocked: R2 bucket and CORS rule** | `upload.spec.ts` with `PD_TEST_R2=1` |
| F04-A01–A08 | Passed (worker + Library against PostgreSQL, storage double, controllable scanner). Real ClamAV: EICAR detected, 500,000,000-byte stream clean in ~7 s, 700 MB stream refused at the 600 MiB limit | `tests/scan-versions-download.test.ts`, `tests/scanner.test.ts` (live leg with `PD_CLAMD_HOST`, CI job `clamav`) |
| F05-A01–A08 | Passed. A06 exercises the purge/restore lock ordering; at the exact retention boundary the purge path wins deterministically | `scan-versions-download.test.ts`; browser: `documents.spec.ts` (restore as draft, trash/restore) |
| F06-A01–A07 | Passed against the storage double (bytes and SHA-256 compared). A04 malformed-range behaviour is the provider's and needs R2; A07 covers signing failure (the audit-write failure leg is not simulated) | `scan-versions-download.test.ts`; browser download leg with `PD_TEST_R2=1` |
| F08-A01, A02, A04, A05, A07 | Passed | `tests/catalog.test.ts`; browser: `library.spec.ts` |
| F08-A03 | Passed (draft registration rechecks the uploader's current permission) | `scan-versions-download.test.ts` |
| F08-A08 | Signing, download and F12 review legs passed. Guest stream leg waits for F07 | `uploads.test.ts`, `scan-versions-download.test.ts`, `remarks-approvals.test.ts` |
| F08-A06 | Passed (revoking folder access blocks active review step and conceals decision) | `tests/remarks-approvals.test.ts` |
| F10-A01 | Passed (migrator and services refuse a mismatched environment marker; CI checks it) | `library-access.test.ts`, `pr-verify` |
| F11-A01–A06 | Passed (document/revision scope, reader concealment, linked corrections, plain-text rendering, idempotency, remarks never approve) | `tests/remarks-approvals.test.ts`; browser: `plantdocket-web/tests/browser/remarks-approvals.spec.ts` (Chromium, Firefox) |
| F12-A01–A12 | Passed (multi-step templates, versioning, routing precedence, review queue, self-approval block, return with reason, cancel, trash cancel, atomic release) | `tests/remarks-approvals.test.ts`; browser: `plantdocket-web/tests/browser/remarks-approvals.spec.ts` (Chromium, Firefox) |
| F07, F09, F10 (rest) | Not started | — |

## Enabling the R2 cases

1. Create a dev bucket and an R2 API token scoped to it.
2. Set `PD_S3_ENDPOINT`, `PD_S3_BUCKET`, `PD_S3_ACCESS_KEY_ID`, `PD_S3_SECRET_ACCESS_KEY` (and `PD_S3_REGION=auto`) in `plantdocket-backend/.env`.
3. Apply the bucket CORS rule: `pnpm r2:cors` (PUT from `PD_WEB_ORIGIN` only, `ETag` exposed).
4. Start ClamAV (`make scanner-up`), restart Transfer, start the worker (`make transfer-worker`), and run `PD_TEST_R2=1 pnpm test:browser` in `plantdocket-web`.

Use separate buckets and tokens per environment (dev, CI, staging, production). R2 has no object versioning: exact revision identity comes from immutable staging and clean keys plus the recorded SHA-256. On-site installs that keep files in R2 store document bytes off-site; confirm that with the customer.

## Known follow-ups

- Held staging objects stay in quarantine; a retention policy for them is a site decision.
- Phases 5–6 (F07 approved guest sharing, F09 audit export, F10 site operations) are next on the roadmap.
