# Implementation Status

**As of 1 December 2026.** Status of the acceptance cases from the [verification matrix](05-feature-verification.md) in local and CI runs. "Passed" means an automated check exists and passes. "Blocked" names what it waits on. Staging (G4) evidence has not been collected yet.

| Phase | Scope | State |
| --- | --- | --- |
| 1 Foundations | F01 named accounts, sessions, service identity, migrator, CI | Done |
| 2 Library and permissions | F02 folders/browse/search, F08 folder permissions, member admin | Done |
| 3a Upload pipeline | F03 resumable upload (Library reservations + Transfer + browser uploader) on Cloudflare R2 | Done except R2-only legs |
| 3b Scan, revisions, download | F04 scan worker/ClamAV, F05 history/restore/trash, F06 download | Not started |
| 4–6 | F11/F12 review, F07/F09 sharing and audit, F10 site operations | Not started |

## Case status

| Cases | Status | Where |
| --- | --- | --- |
| F01-A01–A10 | Passed | `tests/library-access.test.ts`; browser: `plantdocket-web/tests/browser/sign-in.spec.ts` (Chromium, Firefox) |
| F02-A01–A03, A05–A07 | Passed | `tests/catalog.test.ts`; browser: `library.spec.ts` |
| F02-A04 | Passed locally: list p95 5.6 ms, search p95 4.7 ms on 10,000 items (server-side, dev laptop) | `tests/perf.test.ts`; repeat on the staging profile |
| F03-A02–A10 | Passed against the in-memory S3 double | `tests/uploads.test.ts` |
| F03-A01 | Service leg passed (3 × 500,000,000-byte sessions, resume from accepted parts). Browser leg **blocked: R2 credentials** | `uploads.test.ts`; `upload.spec.ts` with `PD_TEST_R2=1` |
| F03-A11 | **Blocked: R2 bucket and CORS rule** | `upload.spec.ts` with `PD_TEST_R2=1` |
| F08-A01, A02, A04, A05, A07 | Passed | `tests/catalog.test.ts`; browser: `library.spec.ts` |
| F08-A08 | Signing leg passed (lost permission stops new part signatures). Guest stream and review legs wait for F07/F12 | `uploads.test.ts` |
| F08-A03 | Waits for F04 draft registration | — |
| F08-A06 | Waits for F12 step decisions | — |
| F10-A01 | Passed (migrator and services refuse a mismatched environment marker; CI checks it) | `library-access.test.ts`, `pr-verify` |
| F04–F07, F09–F12 (rest) | Not started | — |

## Enabling the R2 cases

1. Create a dev bucket and an R2 API token scoped to it.
2. Set `PD_S3_ENDPOINT`, `PD_S3_BUCKET`, `PD_S3_ACCESS_KEY_ID`, `PD_S3_SECRET_ACCESS_KEY` (and `PD_S3_REGION=auto`) in `plantdocket-backend/.env`.
3. Apply the bucket CORS rule: `pnpm r2:cors` (PUT from `PD_WEB_ORIGIN` only, `ETag` exposed).
4. Restart Transfer and run `PD_TEST_R2=1 pnpm test:browser` in `plantdocket-web`.

Use separate buckets and tokens per environment (dev, CI, staging, production). R2 has no object versioning: exact revision identity comes from immutable staging keys plus the recorded SHA-256. On-site installs that keep files in R2 store document bytes off-site; confirm that with the customer.
