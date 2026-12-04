# PlantDocket Backend — Complete Plain-English Codebase Guide

> **Quick note on repository path:** Your prompt tagged `@ABM-AIPEC-Backend`, while your active workspace and open file (`cmd/migrator/main.ts`) are in **`plantdocket-backend`**, which is the repository that actually contains `cmd/migrator/`, `contracts/internal/`, `contracts/public/`, and `deploy/`. Everything below walks through **`plantdocket-backend`** line by line.

This guide is written in plain, everyday developer English so you understand **what every part does, why it was built that way, how every line of code works**, and **how to set up and write this exact architecture from scratch yourself**.

---

## Table of Contents

1. [Part 1: The Grand Scheme of Things (Big Picture)](#part-1-the-grand-scheme-of-things-big-picture)
2. [Part 2: `cmd/migrator/` — Line-by-Line Breakdown](#part-2-cmdmigrator--line-by-line-breakdown)
3. [Part 3: `contracts/` (`internal/` & `public/` YAML Files) — Complete Breakdown](#part-3-contracts-internal--public-yaml-files--complete-breakdown)
4. [Part 4: `deploy/` Folder & End-to-End Deployment Story](#part-4-deploy-folder--end-to-end-deployment-story)
5. [Part 5: How to Build & Set Up This Architecture Yourself From Scratch](#part-5-how-to-build--set-up-this-architecture-yourself-from-scratch)

---

## Part 1: The Grand Scheme of Things (Big Picture)

### What is PlantDocket?
PlantDocket is a **factory document control system** (for floor plans, electrical/panel diagrams, engineering drawings, HR policies, and office documents). Unlike a regular Google Drive clone, factory document control has strict safety rules:
- Every uploaded file becomes an **immutable revision** (its bytes never change once stored).
- Files are **virus-scanned in quarantine** before becoming a draft.
- Ordinary workers only see the **effective approved copy** — drafts and uploads in progress never overwrite the live document until final approval.
- Everything is **audited** with zero gaps (using a transactional outbox).
- Sensitive folders (like HR Policies) can be **restricted**, and unauthorized users receive a **404 Not Found** instead of a 403 so they don't even know the folder exists.

### The Core Architectural Idea: "Separation of Authority"
Instead of dumping everything into one giant server with one database, the system is split into small, focused deployables where **each service owns its own database** and talks to other services only through explicit HTTP contracts:

```mermaid
flowchart LR
  Browser["Employee Browser"] --> Web["plantdocket-web (Separate Repo)<br/>Next.js BFF + Sessions"]
  Web -->|"x-pd-auth (HMAC signed)"| Library["services/library (:8081)<br/>Accounts, Folders, Permissions,<br/>Versions, Quotas, Trash"]
  Web -->|"x-pd-auth (HMAC signed)"| TransferAPI["services/transfer API (:8082)<br/>Upload Sessions, Signed URLs,<br/>Download Authorizations"]
  TransferAPI -->|"internal/v1/* (HMAC signed)"| Library
  Browser -->|"Direct PUT/GET via Signed URL"| R2["Cloudflare R2 / S3<br/>staging/ & clean/ objects"]
  TransferAPI --> R2
  TransferWorker["services/transfer Worker<br/>(Background Process)"] -->|"Lease scan_jobs"| TransferDB[("Postgres: transfer DB")]
  TransferWorker -->|"Stream bytes (zINSTREAM)"| ClamAV["ClamAV (:3310)<br/>Antivirus Daemon"]
  TransferWorker --> R2
  TransferWorker -->|"Register draft / Hold / Purge"| Library
  Library --> LibraryDB[("Postgres: library DB")]
  TransferAPI --> TransferDB
  Migrator["cmd/migrator (One-Shot CLI)"] -.->|"Runs SQL migrations"| LibraryDB
  Migrator -.->|"Runs SQL migrations"| TransferDB
```

### Every Top-Level Folder at a Glance

| Folder / File | Plain-English Role |
| --- | --- |
| `services/library/` | **The Brain / Source of Truth (Port 8081).** Owns users (`principals`), passwords (`scrypt`), workspaces, memberships, folders, folder permissions, documents, immutable revisions, storage quotas, trash, purge intents, and download authorization decisions. Also has an operator CLI (`cli.ts`) for provisioning users and workspaces. |
| `services/transfer/` | **The Heavy Lifter (Port 8082 + Background Worker).** Has **two separate processes** sharing one Postgres database (`transfer`):<br>1. **Transfer API (`main.ts`)**: Handles resumable 16 MiB multipart uploads, issues short-lived S3/R2 signed PUT/GET URLs, and runs a 60-second sweeper (protected by a Postgres advisory lock) to expire abandoned uploads and sync statuses back to Library.<br>2. **Transfer Worker (`worker-main.ts`)**: Polls `scan_jobs`, streams uploaded files from R2 `staging/` through ClamAV, verifies exact byte size + SHA-256 hash, copies clean files to `clean/`, tells Library to register the draft, deletes the staging file, and deletes objects scheduled for trash purge. |
| `internal/platform/` | **Shared Plumbing (5 small files, zero business logic):**<br>• `db.ts`: Postgres pool helper, `withTx()` transaction wrapper, `env()` strict env reader, and `assertEnvironment()` safety guard.<br>• `http.ts`: Fastify server factory (`buildServer`) with secret-redacting logger, `x-request-id` correlation, `Cache-Control: no-store`, unified error body `{ code, requestId, message }`, and `/healthz`.<br>• `identity.ts`: Service-to-service HMAC-SHA256 authentication via `x-pd-auth: v1.<service>.<principalId|->.<exp>.<sig>` (30s token lifetime, 60s max TTL, constant-time signature comparison).<br>• `cursor.ts`: HMAC-signed, 15-minute opaque pagination cursors bound to `(workspace, caller, filter fingerprint)` so users can't tamper with or steal cursors.<br>• `outbox.ts`: Transactional audit event writer (`emitEvent`) using a locked `outbox_counter` row so rolled-back transactions never leave sequence gaps. |
| `cmd/migrator/` | **The Schema Runner.** A standalone one-shot CLI that safely runs SQL migrations for a single service (`library` or `transfer`) using a privileged DB role, verifying the environment marker first. |
| `contracts/` | **The API Rulebooks.** OpenAPI 3.1 YAML specs split into `public/` (shared with `plantdocket-web` to generate TypeScript types) and `internal/` (service-to-service only, never exposed on the internet). |
| `deploy/` | **Local & CI Infrastructure.** Docker Compose stack (`compose.yaml`), Postgres multi-DB bootstrap script (`postgres-init.sh`), and tuned ClamAV config (`clamd.conf`). |
| `scripts/` | **Utility Scripts.** `seed-dev.ts` (creates dev test users and sample folders/docs in `dev`/`ci` only) and `r2-cors.ts` (configures CORS on the Cloudflare R2 bucket so browsers can `PUT` upload parts and read `ETag` headers). |
| `Dockerfile` | **Single Multi-Entry Production Image Builder.** Compiles TypeScript once and lets you build 4 separate lean Alpine images by passing `--build-arg ENTRY=...`. |
| `Makefile` | **Developer Shortcut Commands.** Wraps Docker Compose, migrations, seeding, starting services, and verification (`make verify`). |
| `.github/workflows/pr-verify.yml` | **CI Release Gate.** Runs typecheck, OpenAPI linting, environment-mismatch test, idempotent migrations, unit/integration tests, builds all 4 Docker images, and runs real ClamAV tests. |

### How One Complete Upload + Scan + Download Flow Works End-to-End
1. **Login**: Employee enters email/password in `plantdocket-web` → Web calls `POST /internal/v1/auth/login` on Library signed as `v1.web.-.<exp>.<hmac>` → Library checks `scrypt` hash (with lockout after 5 failures) and returns `{ principalId }` → Web stores an HTTP-only session cookie.
2. **Start Upload**: Browser asks Web → Web forwards `POST /v1/workspaces/:id/uploads` (with `Idempotency-Key` and `x-pd-auth: v1.web.<principalId>...`) to **Transfer API**.
3. **Reserve Quota & Candidate**: Transfer API calls Library's `POST /internal/v1/uploads` to check permissions, reserve quota bytes, and create a `reserved` candidate revision + name claim. Transfer then asks Cloudflare R2 to start a Multipart Upload and returns `uploadId`, `partSize` (16 MiB), and `partCount`.
4. **Upload Parts Directly to R2**: Browser asks Transfer `POST /v1/uploads/:id/parts:sign` for batches of up to 20 short-lived (5 min) signed `PUT` URLs. Library re-checks access every time! Browser `PUT`s each 16 MiB chunk straight to R2 (never clogging your Node server's RAM/bandwidth) and collects the `ETag` response header for each part.
5. **Complete Upload**: Browser calls `POST /v1/uploads/:id:complete` with all `(partNumber, etag)` receipts. Transfer API verifies every part with R2, completes the multipart upload into `staging/<workspace>/<upload>`, and **in one DB transaction** marks the upload `scan_pending` and inserts a row into `scan_jobs`.
6. **Scan & Copy (Worker)**: Transfer Worker leases the job via `FOR UPDATE SKIP LOCKED` (bumping `lease_generation`), checks ClamAV signature freshness (< 24h), streams bytes from R2 `staging/` into ClamAV (`zINSTREAM`) while simultaneously counting bytes and hashing SHA-256.
   - If infected, encrypted/broken, oversized, or SHA-256 mismatch → calls Library `/internal/v1/candidates/:id/hold` and marks job `held`.
   - If clean → server-side copies to `clean/<workspace>/<candidateId>`, re-reads & verifies the clean copy's SHA-256, calls Library `/internal/v1/candidates/:id/draft` to register the immutable draft, emits audit event, and deletes the `staging/` file.
7. **Download**: Browser calls `POST /v1/files/:fileId/downloads` on Transfer API → Transfer asks Library `/internal/v1/downloads/authorize` which exact version/objectKey is allowed → Transfer runs `HEAD` on R2 to confirm the exact object exists with exact byte size → logs the issuance in `download_authorizations` + audit outbox → returns a 60-second signed `GET` URL with safe `Content-Disposition: attachment`.

---

## Part 2: `cmd/migrator/` — Line-by-Line Breakdown

There is one file in `cmd/migrator/`: **`cmd/migrator/main.ts`** (65 lines).

### Why Build a Separate Migrator Instead of Running Migrations on Server Startup?
1. **Least-Privilege Database Security**: Your running web/API server (`library_app`) should **never** have permission to `CREATE TABLE`, `ALTER TABLE`, or `DROP TABLE`. If an attacker finds an SQL injection bug, they still cannot alter your schema. Only the migrator connects as `library_migrator` (the schema owner).
2. **No Startup Race Conditions**: When Kubernetes or Docker starts 3 replicas of your API at the same time, you don't want all 3 trying to alter tables simultaneously. You run the migrator **once** as a pre-deploy job.
3. **Zero Accidental Production Wipes**: Before touching a single table, it verifies that the database's built-in `pd_meta.environment` stamp matches what you think you're migrating.

### Line-by-Line Walkthrough of `cmd/migrator/main.ts`

#### Lines 1–16: Header Comment & Imports
```ts
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import { assertEnvironment, env } from "../../internal/platform/db.ts";
```
- **Built-in Node 24 modules**: `node:crypto` (for SHA-256 hashing of SQL files), `node:fs/promises` (for reading the migrations folder and files), `node:path` (for safely joining paths).
- **`pg`**: The official low-level PostgreSQL driver — no heavy ORM (no Prisma/Drizzle magic hiding what SQL runs).
- **`assertEnvironment, env`** from `internal/platform/db.ts`:
  - `env(name)` reads `process.env[name]` and immediately throws if it is missing or empty.
  - `assertEnvironment(client, expected)` queries `SELECT environment, installation_id FROM pd_meta.environment` and throws if the table is missing OR if the values don't match.

#### Lines 18–22: Argument Validation (Security Guard)
```ts
const service = process.argv[2];
if (!service || !/^[a-z]+$/.test(service)) {
  console.error("usage: migrator <service>");
  process.exit(2);
}
```
- Reads the first CLI argument (e.g., `library` or `transfer` in `pnpm migrate library`).
- **Why `/^[a-z]+$/`?** It allows *only* lowercase letters. This prevents accidental garbage or path-traversal tricks like `../../something` when constructing the file path on line 24.
- Exits with code `2` (standard Unix exit code for bad CLI usage).

#### Lines 24–26: Locate Migrations Folder & Open a Single DB Connection
```ts
const dir = join(import.meta.dirname, "../../services", service, "migrations");
const client = new pg.Client({ connectionString: env("PD_MIGRATE_URL") });
await client.connect();
```
- **`import.meta.dirname`** (available in Node 20.11+ / Node 24 ESM): Always resolves relative to *this script's own directory* (`cmd/migrator/` or `dist/cmd/migrator/`), regardless of which directory you ran the terminal command from.
  - Going `../../services/<service>/migrations` resolves to:
    - `services/library/migrations/`
    - `services/transfer/migrations/`
  - Notice in `Dockerfile` (lines 22–23), the SQL folders are copied to `/app/services/*/migrations` while compiled JS lives in `/app/cmd/migrator/main.js`, so this exact relative path works identically in dev (`tsx`) AND in production Docker (`node`)!
- **Why `new pg.Client(...)` instead of `new pg.Pool(...)`?**
  - Because **PostgreSQL advisory locks are tied to a single database session (connection)**. If you used a pool, different queries could hit different connections and lose the lock! A single `pg.Client` guarantees one session from start to finish.

#### Lines 27–31: Step 1 — Environment Safety Check (Fail Fast!)
```ts
try {
  await assertEnvironment(client, {
    environment: env("PD_ENVIRONMENT"),
    installationId: env("PD_INSTALLATION_ID"),
  });
```
- Runs `SELECT environment, installation_id FROM pd_meta.environment` inside `internal/platform/db.ts`.
- Suppose you accidentally copied a **production** `PD_MIGRATE_URL` into your local terminal where `PD_ENVIRONMENT=dev`. The database says `production/factory-a`, your env says `dev/local-dev` → **BOOM, instant crash before any write happens!**
- Even if someone points it at a brand-new blank database without `pd_meta.environment`, it refuses (`"environment marker missing: refusing to touch this database"`).
- In CI (`pr-verify.yml` lines 41–45), this exact safety check is tested by deliberately running with `PD_ENVIRONMENT=production` against the CI database and verifying the migrator **fails**!

#### Line 32: Step 2 — Serialize Concurrent Runs With an Advisory Lock
```ts
  await client.query("SELECT pg_advisory_lock(hashtext('pd_migrate_' || $1))", [service]);
```
- **`pg_advisory_lock(int)`** is a built-in Postgres cooperative lock.
- **`hashtext('pd_migrate_' || $1)`** turns `'pd_migrate_library'` into a deterministic 32-bit integer key.
- If two deploy pipelines accidentally run `migrator library` at the exact same second:
  - Process A grabs the lock and runs migrations.
  - Process B **waits patiently** on line 32 until Process A closes its connection (which automatically releases the session lock), and then Process B sees everything is already applied and exits cleanly!
- Because the lock key includes the service name, `library` and `transfer` can migrate independently without blocking each other.

#### Lines 33–39: Step 3 — Bootstrap Tracking Table & Load Applied History
```ts
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied = new Map(
    (await client.query<{ name: string; sha256: string }>("SELECT name, sha256 FROM schema_migrations")).rows.map(
      (r) => [r.name, r.sha256],
    ),
  );
```
- Creates `schema_migrations` in that service's database if it's the first run ever.
- Stores 3 columns:
  - `name` (e.g., `0001_accounts_memberships.sql`) — Primary Key
  - `sha256` — exact hex SHA-256 checksum of the file's contents when it was applied
  - `applied_at` — UTC timestamp when it ran
- Loads all previously applied rows into an in-memory JavaScript `Map<string, string>` (`filename -> sha256`).

#### Lines 41–47: Step 4 — Read, Sort, Hash, and Verify Immutability
```ts
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  for (const name of files) {
    const sql = await readFile(join(dir, name), "utf8");
    const sha = createHash("sha256").update(sql).digest("hex");
    const prior = applied.get(name);
    if (prior === sha) continue;
    if (prior) throw new Error(`${name} changed after it was applied; add a new migration instead`);
```
- Reads every `.sql` file in the service's migrations folder and **sorts alphabetically** — this is why files are zero-padded (`0001_...`, `0002_...`, `0003_...`, so `0010_` sorts after `0009_`).
- Computes the exact SHA-256 hash of the SQL text.
- Checks `applied.get(name)`:
  1. **`prior === sha`**: Already applied and untouched → `continue` (skip). This makes running the migrator 10 times completely **idempotent** (safe to re-run).
  2. **`prior` exists, but `prior !== sha`**: Someone went back and edited an old migration file! The migrator **refuses to continue** and throws an error. Why? Because staging/prod already ran the old version; silently ignoring edits would cause schema drift between environments. You must always create a new `0004_...sql` file instead.
  3. **`prior` is undefined**: Brand new migration → proceed to apply it!

#### Lines 48–58: Step 5 — Atomic Per-File Transaction
```ts
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name, sha256) VALUES ($1, $2)", [name, sha]);
      await client.query("COMMIT");
      console.log(JSON.stringify({ service, migration: name, result: "applied" }));
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
```
- **One transaction per SQL file.**
- PostgreSQL supports **transactional DDL** (unlike MySQL!). That means `CREATE TABLE`, `ALTER TABLE`, `CREATE INDEX`, and `INSERT INTO schema_migrations` all succeed together or roll back together.
- If line 40 of a 50-line migration fails, Postgres rolls back lines 1–39 cleanly and does NOT record it in `schema_migrations`, leaving the database completely clean instead of half-broken.
- Logs structured JSON to stdout (`{"service":"library","migration":"0001_...sql","result":"applied"}`) so log aggregators and CI can parse it easily.

#### Lines 59–65: Completion, Error Handling, and Cleanup
```ts
  console.log(JSON.stringify({ service, result: "up_to_date", count: files.length }));
} catch (err) {
  console.error(JSON.stringify({ service, result: "failed", error: (err as Error).message }));
  process.exitCode = 1;
} finally {
  await client.end();
}
```
- If all files succeed, logs `up_to_date` with total migration count.
- On any failure, logs structured JSON to `stderr` and sets `process.exitCode = 1` (instead of abrupt `process.exit(1)` so `finally` still runs cleanly!).
- `finally { await client.end(); }` cleanly closes the TCP connection to Postgres, which also **automatically releases the advisory lock** even if an error occurred!

### What Migrations Does It Actually Run?
- **Library DB (`services/library/migrations/`):**
  - `0001_accounts_memberships.sql`: `principals`, `local_accounts`, `account_secrets`, `workspaces`, `memberships`, `outbox_counter`, `outbox`.
  - `0002_catalog_permissions.sql`: Adds `root_folder_id`, `quota_bytes`, `charged_bytes` to `workspaces`; creates `nodes` (unified folder + document tree with `ancestors uuid[]` and partial unique name-claim index), `folder_grants`, `revisions`, `idempotency_keys`; backfills root folders.
  - `0003_drafts_versions_trash.sql`: Adds `held` revision state, `restored_from_revision_id`, `hold_reason`, `scan` jsonb, `registered_at`; adds trash columns (`share_generation`, `trashed_at`, `trashed_by`, `trash_retention_days`); updates name-claim indexes so trashed docs release their names; creates `purge_intents`.
- **Transfer DB (`services/transfer/migrations/`):**
  - `0001_upload_sessions.sql`: `upload_sessions`, `scan_jobs`, `outbox_counter`, `outbox`.
  - `0002_scan_leases_downloads.sql`: Adds leasing/retry/verdict columns to `scan_jobs` (`lease_generation`, `lease_owner`, `lease_until`, `next_attempt_at`, `clean_key`, `verdict`, `hold_reason`) + `download_authorizations` table.

---

## Part 3: `contracts/` (`internal/` & `public/` YAML Files) — Complete Breakdown

### Why Does `contracts/` Exist?
In PlantDocket, the frontend (`plantdocket-web`) and backend (`plantdocket-backend`) live in **separate Git repositories**. Without a formal contract:
- Backend renames a JSON field → Frontend breaks silently in production.
- Developers guess what HTTP status codes or error shapes an endpoint returns.

The `contracts/` folder solves this with **Contract-First OpenAPI 3.1.0**:
1. **`contracts/public/openapi.yaml`** is the single source of truth for every `/v1/*` route the web server (and future mobile app) is allowed to call.
2. **`contracts/internal/`** documents private service-to-service routes (`/internal/v1/*`) that must **never** be exposed through a reverse proxy or public gateway.
3. **Automated linting**: `pnpm contract:lint` runs Redocly CLI (`redocly.yaml`) in CI to verify the OpenAPI YAML has valid syntax, references, responses, and no broken schemas.
4. **Frontend pinning & type generation**: In `plantdocket-web/scripts/contract.ts`:
   - Running `pnpm contract:sync` copies `contracts/public/openapi.yaml` into `plantdocket-web/contracts/openapi.yaml`, records its exact `version` + `sha256` in `openapi.lock`, and runs `openapi-typescript` to auto-generate TypeScript interfaces into `src/generated/plantdocket-api.ts`.
   - Running `pnpm contract:check` in the web CI verifies nobody hand-edited the copied spec or forgot to regenerate types!

### How `redocly.yaml` Works (4 lines)
```yaml
extends:
  - recommended
rules:
  no-server-example.com: off
```
- Turns on Redocly's full `recommended` OpenAPI best-practice ruleset (checks operationIds, response codes, valid `$ref`s, license info, etc.).
- Disables `no-server-example.com` just in case example URLs appear during docs/linting.

---

### File 1: `contracts/internal/library-auth.yaml` (66 Lines — Complete Walkthrough)

This file defines the **private login & account-activation contract** between `plantdocket-web` (the BFF web server) and `services/library`.

Why is this `internal` instead of `public`?
- Because browsers submit email/password to `plantdocket-web`, and **only `plantdocket-web`** is allowed to ask Library to verify credentials or redeem an activation link.
- If a gateway accidentally exposed `/internal/v1/auth/*`, attackers could hammer it directly. Putting it under `/internal/` lets gateways block `/internal/*` with one global rule.

#### Section-by-Section Breakdown of `library-auth.yaml`

| Lines | YAML Block | Plain-English Meaning |
| --- | --- | --- |
| **1–10** | `openapi: 3.1.0`, `info` | OpenAPI version 3.1.0. Explains the auth rule right in the description: caller signs `x-pd-auth: v1.web.-.<exp>.<hmac>`. Notice the `-` in the principal slot! That means **"this is the `web` service calling on its own behalf, with NO logged-in employee yet"** (because they are in the middle of logging in!). |
| **11–12** | `servers` | Local Library URL: `http://localhost:8081`. |
| **13–14** | `security: [serviceContext: []]` | Every endpoint in this file requires the `serviceContext` security scheme (`x-pd-auth` header). |
| **16–32** | `POST /internal/v1/auth/login` (`operationId: verifyLogin`) | Takes `{ email (<=320), password (<=256) }`.<br>• **200**: Returns `{ principalId: uuid }` (via `$ref: "#/components/responses/Principal"`).<br>• **401**: Neutral `invalid_credentials` (never reveals whether the email exists vs wrong password vs account disabled vs locked). Locks account for 15 minutes after 5 failed attempts.<br>• Implemented in `services/library/src/app.ts` line 415 (`store.login`). |
| **33–50** | `POST /internal/v1/auth/redeem` (`operationId: redeemSecret`) | Takes `{ token (<=128), password (<=256) }` to redeem a one-time activation link (72h TTL) or password reset link (1h TTL) generated by `pnpm library:cli provision` or `reset`.<br>• Enforces NIST SP 800-63B-4 password length (**15–128 characters**).<br>• **200**: Sets password, activates principal, marks token used, returns `{ principalId }`.<br>• **400**: `invalid_token` or `password_policy`.<br>• **401**: `x-pd-auth` missing/invalid or caller isn't `web`. |
| **51–66** | `components` | Defines reusable `securitySchemes.serviceContext` (`apiKey` in header `x-pd-auth`) and reusable `responses.Principal` (`{ principalId: uuid }`). |

> **Good to know:** Library also implements a second set of internal endpoints (in `services/library/src/app.ts` lines 306–411) exclusively for the **Transfer** service (`v1.transfer.<principalId|->...`):
> - `POST /internal/v1/uploads` (reserve quota + candidate)
> - `POST /internal/v1/uploads/:uploadId/authorize` (re-check write permission before signing upload parts)
> - `POST /internal/v1/uploads/:uploadId/received` (mark upload received)
> - `POST /internal/v1/uploads/:uploadId/release` (release quota/name claim on cancel/expire/reject)
> - `POST /internal/v1/candidates/:candidateId/draft` (register clean scanned draft)
> - `POST /internal/v1/candidates/:candidateId/hold` (mark candidate held with reason)
> - `POST /internal/v1/downloads/authorize` (decide exact version + objectKey for employee download)
> - `POST /internal/v1/purges/claim` & `POST /internal/v1/purges/:purgeId/done` (trash object cleanup handoff)
>
> Those are internal within the backend repo itself (Transfer ↔ Library), whereas `library-auth.yaml` specifically documents the cross-repo internal contract that `plantdocket-web` calls.

---

### File 2: `contracts/public/openapi.yaml` (961 Lines — Complete Walkthrough)

This is the complete public `/v1` API contract (currently version `0.4.0`).

#### 1. Top-Level Metadata, Servers & Global Security (Lines 1–18)
- **`openapi: 3.1.0`**: Modern OpenAPI 3.1 (uses JSON Schema draft 2020-12, so nullable fields are written cleanly as `type: [string, "null"]` instead of the old OpenAPI 3.0 `nullable: true`).
- **`servers`**: Lists **two** local servers:
  - `http://localhost:8081` → Library service (default for catalog, access, documents).
  - `http://localhost:8082` → Transfer service (overridden at the operation level with `servers: [{ url: http://localhost:8082 }]` on upload and download endpoints!).
- **`security: [employeeContext: []]`**: Every route requires `x-pd-auth: v1.<service>.<principalId>.<exp>.<hmac>` added by the web server. Notice here `<principalId>` is a real UUID, never `-`.

#### 2. Complete Endpoint Map (Lines 19–616)

##### Group A: Access, Memberships & Folder Permissions (`tags: [access]` — Library :8081)
| Method & Path | `operationId` | What It Does & Key Rules |
| --- | --- | --- |
| `GET /v1/me` | `getMe` | Returns logged-in user's profile (`id`, `displayName`, `email`) + list of active workspace memberships & roles. |
| `GET /v1/workspaces/{workspaceId}/members` | `listMembers` | Lists all members of a workspace (workspace **admin only**; returns `403` for non-admin members, `404` for outsiders). |
| `PUT /v1/workspaces/{workspaceId}/members/{principalId}` | `setMembership` | Sets a user's workspace role (`viewer`, `contributor`, `admin`). Admin only. Repeating the exact same role is a no-op (no duplicate audit event). Cannot demote the `last_admin` (`409`). |
| `DELETE /v1/workspaces/{workspaceId}/members/{principalId}` | `removeMembership` | Removes a member. Admin only. Idempotent: removing an already-absent member still returns `204`. Protects against removing the `last_admin` (`409`). |
| `GET /v1/workspaces/{workspaceId}/principals?email=...` | `findPrincipal` | **Exact email lookup** so admins can add an existing account to a workspace. Deliberately forbids partial/prefix search so people can't scrape the user directory. |
| `GET /v1/workspaces/{workspaceId}/folders/{folderId}/permissions` | `getFolderPermissions` | Returns a folder's `restricted` flag, `policyRevision`, and explicit local `grants`. Workspace admin only — importantly, **being able to manage permissions does NOT automatically grant content access** to a restricted folder! |
| `PUT /v1/workspaces/{workspaceId}/folders/{folderId}/permissions` | `setFolderPermissions` | Replaces `restricted` flag and `grants[]` (`none`, `viewer`, `contributor`). Requires `policyRevision` (optimistic locking — returns `409 stale_policy` if another admin edited it first). Optional `reason` for audit log. |

##### Group B: Workspace Catalog, Folders & Search (`tags: [catalog]` — Library :8081)
| Method & Path | `operationId` | What It Does & Key Rules |
| --- | --- | --- |
| `GET /v1/workspaces/{workspaceId}` | `getWorkspace` | Returns workspace `id`, `name`, `rootFolderId`, and caller's workspace `role`. Outsiders get `404`. |
| `POST /v1/workspaces/{workspaceId}/folders` | `createFolder` | Creates a subfolder inside `parentId`. Requires `contributor` role in parent. Supports optional `Idempotency-Key` header. Name must be 1–255 chars trimmed, no `/` `\` or control chars. Siblings share one case-insensitive namespace (`409 name_conflict`). |
| `GET /v1/workspaces/{workspaceId}/folders/{folderId}` | `getFolder` | Returns folder info, `access` abilities (`role`, `canWrite`, `canAdmin`), and `breadcrumbs` — **concealed ancestors are stripped out** so restricted parent folder names never leak! |
| `PATCH /v1/workspaces/{workspaceId}/folders/{folderId}` | `renameFolder` | Renames folder by ID. Requires `recordVersion` for optimistic locking (`409 version_conflict` if stale, `409 name_conflict` if sibling name taken). |
| `GET /v1/workspaces/{workspaceId}/folders/{folderId}/children` | `listChildren` | Paginated listing (`cursor`, `limit` 1–100 default 50) ordered by `(name_key, id)`. Filters unauthorized items **before** pagination. Only contributors see `pending` (uploading/scanning) documents. |
| `GET /v1/workspaces/{workspaceId}/search` | `searchDocuments` | Metadata search over **effective approved** documents the caller can read. Filters: `q` (case-insensitive substring), `type` (exact MIME type), `from` (UTC inclusive), `to` (UTC exclusive), plus `cursor` & `limit`. |

##### Group C: Resumable Multipart Uploads (`tags: [uploads]` — Transfer :8082)
| Method & Path | `operationId` | What It Does & Key Rules |
| --- | --- | --- |
| `POST /v1/workspaces/{workspaceId}/uploads` | `createUpload` | Starts an upload session for either a **new document** (`folderId`) OR a **new revision of an existing document** (`fileId` + `expectedEffectiveRevisionId`). **Requires `Idempotency-Key`**. Size 1 byte to 500,000,000 bytes (`413` above). Returns 16 MiB `partSize`, `partCount`, `candidateId`, `expiresAt`. |
| `GET /v1/uploads/{uploadId}` | `getUpload` | Originator-only status check. Returns `UploadSession` **plus `acceptedParts[]`** (queried from R2 `ListParts`) so a browser can resume right where it left off after a Wi-Fi drop! |
| `DELETE /v1/uploads/{uploadId}` | `cancelUpload` | Cancels a `receiving` upload, aborts multipart upload in R2, releases quota in Library. Returns `409 upload_finalized` if completion already started. |
| `POST /v1/uploads/{uploadId}/parts:sign` | `signUploadParts` | Takes `partNumbers[]` (1–20 parts at a time). Re-checks permission with Library on **every single call**, then returns short-lived (max 5 min) signed S3/R2 `PUT` URLs. |
| `POST /v1/uploads/{uploadId}:complete` | `completeUpload` | **Requires `Idempotency-Key`**. Takes all `{ partNumber, etag }` receipts in order. Returns `202 Accepted` (`state: scan_pending` or `finalizing`). |

> **Cool Fastify syntax trick you'll see in the code!**
> Notice OpenAPI uses Google API-style custom verbs with a single colon, like `/v1/uploads/{uploadId}:complete` and `/v1/files/{fileId}:trash`.
> In Fastify, a single `:` normally means a route parameter (`:fileId`). To put a **literal colon** in a Fastify route, you double it (`::`) and constrain the UUID regex so Fastify knows where the param ends:
> ```ts
> "/v1/uploads/:uploadId([0-9a-f-]{36})::complete"
> "/v1/files/:fileId([0-9a-f-]{36})::trash"
> ```

##### Group D: Documents, Versions, Restore, Trash & Downloads (`tags: [documents]` — Library :8081, except Downloads on Transfer :8082)
| Method & Path | `operationId` | What It Does & Key Rules |
| --- | --- | --- |
| `GET /v1/files/{fileId}` | `getDocument` | Returns document metadata, `effectiveRevision`, visible `breadcrumbs`, and caller `access`. |
| `GET /v1/files/{fileId}/versions` | `listVersions` | Revision history, newest first. **Viewers** see only `effective` and `superseded` approved versions. **Contributors** also see `draft`, `reserved`, `pending_registration`, `held`, `holdReason`, etc. |
| `POST /v1/files/{fileId}/versions/{versionId}:restore` | `restoreVersion` | Creates a **new `draft`** pointing to an older revision's exact immutable bytes (`restoredFrom`). **No approval is inherited** — it still has to go through approval again! Requires `expectedEffectiveRevisionId` (`409 stale_effective_revision` if someone approved a newer copy meanwhile). Optional `Idempotency-Key`. |
| `POST /v1/files/{fileId}:trash` | `trashDocument` | Soft-deletes a document: hides it, releases its filename claim so a new doc can reuse the name, and increments `share_generation` so old guest links stay permanently dead even if restored from trash. |
| `POST /v1/files/{fileId}:restore-from-trash` | `restoreFromTrash` | Brings a trashed document back (optionally into a different `folderId` if the original name is now taken). Returns `409 name_conflict` or `409 retention_expired`. |
| `GET /v1/workspaces/{workspaceId}/trash` | `listTrash` | Lists trashed documents in folders where the caller is a `contributor`, including `trashedAt`, `trashedBy`, and `purgeAfter` deadline. |
| `POST /v1/files/{fileId}/downloads` *(Transfer :8082)* | `authorizeDownload` | Optional `{ versionId }` (omit to get the current effective copy; pass exact `versionId` on retries so you don't silently get a different version mid-retry). Returns a 60-second signed attachment URL + exact `byteSize`, `sha256`, `filename`. |

#### 3. Reusable `components` Section (Lines 617–961)
This is where clean OpenAPI design really shines — zero copy-pasting:
- **`securitySchemes`**: `employeeContext` (`x-pd-auth` header).
- **`parameters`**: Reusable path/query/header definitions (`WorkspaceId`, `PrincipalId`, `FolderId`, `FileId`, `VersionId`, `UploadId`, `Cursor`, `Limit`, `IdempotencyKey`, `RequiredIdempotencyKey` with regex `^[A-Za-z0-9_-]{8,128}$`).
- **`schemas`**: Strongly typed data shapes (`Role`, `ContentRole`, `Principal`, `WorkspaceMembership`, `Me`, `Workspace`, `Folder`, `CatalogItem` using `oneOf` discriminated by `kind: const folder | const document`, `CatalogPage`, `FolderPolicy`, `Member`, `Document`, `VersionList`, `DocumentState`, `DownloadAuthorization`, `UploadSession`, and the universal `Error` schema `{ code, requestId, message? }`).
- **`responses`**: 7 standardized HTTP error responses referenced everywhere via `$ref`:
  - `400 BadRequest`: Malformed input or invalid/expired cursor
  - `401 Unauthenticated`: Missing/invalid/expired `x-pd-auth`, or disabled account
  - `403 Forbidden`: Action disallowed on a resource the caller IS allowed to know exists
  - `404 NotFound`: Resource doesn't exist **OR** caller has no permission to know it exists (concealment!)
  - `409 Conflict`: Business state conflict (`last_admin`, `version_conflict`, `name_conflict`, `stale_policy`, `stale_effective_revision`, `idempotency_conflict`, `upload_finalized`, `retention_expired`)
  - `413 TooLarge`: File > 500 MB or request body > limit
  - `503 Unavailable`: DB, Library, or R2 storage unreachable — never guess an answer!

---

## Part 4: `deploy/` Folder & End-to-End Deployment Story

Right now, `deploy/` contains **`deploy/compose/`** with 3 carefully engineered files, which work hand-in-hand with the root **`Dockerfile`**, **`Makefile`**, and **`.github/workflows/pr-verify.yml`**.

### File 1: `deploy/compose/compose.yaml` (40 Lines — Line by Line)

```yaml
name: ${COMPOSE_PROJECT_NAME:-plantdocket-dev}
```
- **Line 5 (`name`)**: Sets the Docker Compose project name (which prefixes container names, networks, and volumes).
  - Locally, it defaults to `plantdocket-dev`.
  - In GitHub Actions CI (`pr-verify.yml`), it sets `COMPOSE_PROJECT_NAME=pd-ci-<run_id>`, so multiple CI runs on the same runner never step on each other's containers or volumes!

#### Service 1: `postgres` (Lines 8–22)
```yaml
  postgres:
    image: postgres:17-alpine
    environment:
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: dev_postgres
      PD_ENVIRONMENT: ${PD_ENVIRONMENT:-dev}
      PD_INSTALLATION_ID: ${PD_INSTALLATION_ID:-local-dev}
    ports: ["${PD_PG_PORT:-55432}:5432"]
    volumes:
      - ./postgres-init.sh:/docker-entrypoint-initdb.d/10-init.sh:ro
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 2s
      retries: 30
```
- **`postgres:17-alpine`**: Lightweight Postgres 17 image.
- **`PD_ENVIRONMENT` & `PD_INSTALLATION_ID`**: Passed into the container so `postgres-init.sh` can stamp them into `pd_meta.environment` inside every database!
- **`ports: ["${PD_PG_PORT:-55432}:5432"]`**: Exposes Postgres on host port **55432** (not 5432!) so it never clashes if you already have Postgres installed on your Mac/Linux machine.
- **`./postgres-init.sh:/docker-entrypoint-initdb.d/10-init.sh:ro`**:
  - Official Postgres Docker images automatically execute any `.sh` or `.sql` files mounted in `/docker-entrypoint-initdb.d/` **ONLY on the very first initialization** (when the `pgdata` volume is empty).
  - `:ro` mounts it read-only so the container can't modify your host file.
  - Naming it `10-init.sh` controls execution order if you add `20-something.sh` later.
- **`pgdata:/var/lib/postgresql/data`**: Named Docker volume so your dev data survives container restarts (`make dev-down` keeps it; `make dev-reset` runs `down -v` to delete it and re-trigger `postgres-init.sh`).
- **`healthcheck`**: Checks `pg_isready -U postgres` every 2 seconds (up to 60s). This is what makes `docker compose up -d --wait postgres` block until Postgres is truly ready to accept connections (including after `postgres-init.sh` finishes!).

#### Service 2: `mailpit` (Lines 24–26)
```yaml
  mailpit:
    image: axllent/mailpit:v1.27
    ports: ["1025:1025", "8025:8025"]
```
- **Fake local SMTP server + web inbox** (used for testing activation/OTP/guest sharing emails without ever sending real emails!).
- Port `1025`: SMTP server your backend sends emails to.
- Port `8025`: Open `http://localhost:8025` in your browser to inspect every captured email.

#### Service 3: `clamav` (Lines 30–36)
```yaml
  clamav:
    image: clamav/clamav-debian:1.4
    profiles: [scan]
    ports: ["3310:3310"]
    volumes:
      - ./clamd.conf:/etc/clamav/clamd.conf:ro
      - clamdb:/var/lib/clamav
```
- **`clamav/clamav-debian:1.4`**: Specifically chosen over `clamav/clamav` because it is **multi-arch (`amd64` + `arm64`)**, so it runs natively on Apple Silicon Macs AND Linux x86_64 CI runners!
- **`profiles: [scan]`**: **Optional opt-in service!** Because ClamAV takes several minutes on first boot to download ~300 MB of virus signatures and uses ~1+ GB RAM, putting it in the `scan` profile means `make dev-up` won't start it unless you explicitly run `make scanner-up` (`docker compose --profile scan up -d --wait clamav`).
- **`ports: ["3310:3310"]`**: Exposes `clamd`'s TCP socket so `transfer-worker` can stream files over TCP (`zVERSION`, `zINSTREAM`).
- **`./clamd.conf:/etc/clamav/clamd.conf:ro`**: Overrides the container's default config with PlantDocket's 600 MiB streaming limits and strict alert settings.
- **`clamdb:/var/lib/clamav`**: Caches downloaded virus signature databases across restarts so you don't wait 5 minutes every time you restart Docker.

---

### File 2: `deploy/compose/postgres-init.sh` (38 Lines — Line by Line)

This shell script bootstraps a **production-grade multi-database, least-privilege Postgres setup** on a single local/CI Postgres container.

```sh
#!/bin/sh
set -eu

ENVIRONMENT="${PD_ENVIRONMENT:?set PD_ENVIRONMENT}"
INSTALLATION="${PD_INSTALLATION_ID:?set PD_INSTALLATION_ID}"
```
- **`set -eu`**: Exit immediately on any command failure (`-e`) or unset variable (`-u`).
- **`${VAR:?message}`**: Hard-fails container initialization if `PD_ENVIRONMENT` or `PD_INSTALLATION_ID` wasn't provided.

#### The Service Loop (Lines 11–38)
```sh
for svc in library transfer sharing audit web; do
```
Notice it provisions **5 completely isolated databases** right out of the gate — even for future services (`sharing`, `audit`, `web` sessions)! For each service `svc`, it runs **two `psql` blocks** (with `-v ON_ERROR_STOP=1` so any SQL error aborts immediately):

**Block 1 — Connected to `postgres` DB (Lines 12–18): Create Roles & Database**
```sql
CREATE ROLE ${svc}_migrator LOGIN PASSWORD 'dev_${svc}_migrator';
CREATE ROLE ${svc}_app LOGIN PASSWORD 'dev_${svc}_app';
CREATE DATABASE ${svc} OWNER ${svc}_migrator;
REVOKE ALL ON DATABASE ${svc} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${svc} TO ${svc}_migrator, ${svc}_app;
```
- Creates **two distinct users** per service:
  1. `library_migrator` — **owns the database**. Used ONLY by `cmd/migrator`.
  2. `library_app` — **runtime app user**. Used by the running Node server.
- **`REVOKE ALL ON DATABASE ... FROM PUBLIC`**: By default in Postgres, any user can connect to any database. This locks it down so `transfer_app` **cannot even connect** to the `library` database!

**Block 2 — Connected to `${svc}` DB (Lines 19–37): Lock Down Schema + Stamp Environment Marker**
```sql
ALTER SCHEMA public OWNER TO ${svc}_migrator;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO ${svc}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ${svc}_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${svc}_app;
ALTER DEFAULT PRIVILEGES FOR ROLE ${svc}_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO ${svc}_app;
```
- Hands ownership of the `public` schema to `${svc}_migrator` and blocks `PUBLIC`.
- Gives `${svc}_app` `USAGE` on `public` (can see objects, cannot create tables).
- **`ALTER DEFAULT PRIVILEGES FOR ROLE ${svc}_migrator ...`** — **THIS IS THE SECRET SAUCE!**
  - At init time, **no tables exist yet** (migrations haven't run!).
  - Without `ALTER DEFAULT PRIVILEGES`, when `cmd/migrator` creates tables later, `${svc}_app` would get `permission denied for table ...`.
  - With `ALTER DEFAULT PRIVILEGES`, Postgres automatically grants `SELECT, INSERT, UPDATE, DELETE` on every future table (and `USAGE, SELECT` on sequences) created by `${svc}_migrator` to `${svc}_app` — while still denying `DROP`, `TRUNCATE`, and `ALTER`!

**Lines 28–36: The Tamper-Proof Environment Marker**
```sql
CREATE SCHEMA pd_meta AUTHORIZATION $POSTGRES_USER;
CREATE TABLE pd_meta.environment (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  environment text NOT NULL,
  installation_id text NOT NULL
);
INSERT INTO pd_meta.environment (environment, installation_id) VALUES ('${ENVIRONMENT}', '${INSTALLATION}');
GRANT USAGE ON SCHEMA pd_meta TO ${svc}_migrator, ${svc}_app;
GRANT SELECT ON pd_meta.environment TO ${svc}_migrator, ${svc}_app;
```
- **`AUTHORIZATION $POSTGRES_USER`**: Owned by the superuser `postgres`, NOT by `_migrator` or `_app`! Neither the app nor the migrator can modify or delete this marker — they only get `SELECT`.
- **`singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton)`**: A brilliant Postgres idiom! Since `singleton` can ONLY be `true` (enforced by `CHECK (singleton)`) and is a `PRIMARY KEY`, the table is mathematically guaranteed to hold **at most ONE row**.
- Inserts the exact `('dev', 'local-dev')` (or `('ci', 'ci-12345')`) row that `assertEnvironment()` in `internal/platform/db.ts` checks on every single service startup, CLI run, seed run, and migration!

---

### File 3: `deploy/compose/clamd.conf` (23 Lines — Line by Line)

This configures the ClamAV antivirus daemon (`clamd`) specifically for PlantDocket's 500 MB file-upload rules.

| Lines | Setting | Why It Matters |
| --- | --- | --- |
| **3** | `Foreground yes` | Keeps `clamd` running in the foreground so Docker knows the container is alive and captures its logs. |
| **4–6** | `LocalSocket /tmp/clamd.sock`<br>`TCPSocket 3310`<br>`TCPAddr 0.0.0.0` | Listens on TCP port `3310` across all container interfaces so the host / Transfer worker container can connect over TCP. |
| **7–8** | `User clamav`<br>`DatabaseDirectory /var/lib/clamav` | Drops root privileges to the `clamav` user and reads signatures from the persisted `clamdb` volume. |
| **9** | *(No `LogFile`)* | Comment explains a real-world Docker gotcha: `/dev/stdout` in the Debian image is a symlink chain that `clamd` refuses to open; omitting `LogFile` with `Foreground yes` sends logs cleanly to container stdout. |
| **11–13** | `StreamMaxLength 600M`<br>`MaxScanSize 600M`<br>`MaxFileSize 600M` | **Critical!** ClamAV's default `StreamMaxLength` is only 25 MB! PlantDocket allows uploads up to 500 MB, so these are raised to **600M** (~629,145,600 bytes, matching `PD_CLAMD_STREAM_MAX_BYTES` in `.env.example`). Anything larger is held as `scan_limit`. |
| **14–15** | `MaxRecursion 16`<br>`MaxFiles 10000` | Protects against zip bombs (deeply nested archives or archives containing millions of tiny files). |
| **16–17** | `ReadTimeout 300`<br>`CommandReadTimeout 30` | Allows up to 5 minutes (300s) for streaming a large 500 MB file without prematurely dropping the TCP socket; 30s to receive the initial command. |
| **20–23** | `AlertEncrypted yes`<br>`AlertBrokenExecutables yes`<br>`AlertExceedsMax yes` | **Fail-closed security!** By default, ClamAV might skip an encrypted ZIP or truncated archive and say `OK` (clean)! Turning these ON makes `clamd` return `Heuristics.Encrypted.*`, `Heuristics.Broken.*`, or `Heuristics.Limits.*`. In `services/transfer/src/scanner.ts` (lines 79–80), those are parsed into `unreadable` or `limit` verdicts and **held in quarantine**, never falsely marked clean! |

---

### How `deploy/` Connects End-to-End With `Dockerfile`, `Makefile`, and CI

#### 1. Root `Dockerfile` (25 Lines — One Build, Four Production Images!)
```dockerfile
FROM node:24-alpine AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY cmd cmd
COPY internal internal
COPY services services
RUN pnpm build && pnpm prune --prod

FROM node:24-alpine
ARG ENTRY
ENV NODE_ENV=production ENTRY=${ENTRY}
WORKDIR /app
COPY --from=build /src/node_modules node_modules
COPY --from=build /src/dist .
COPY --from=build /src/package.json .
COPY services/library/migrations services/library/migrations
COPY services/transfer/migrations services/transfer/migrations
USER node
CMD ["sh", "-c", "exec node \"$ENTRY\""]
```
Let's unpack every smart trick here:
- **Multi-stage build (`AS build` → second `FROM node:24-alpine`)**: Stage 1 installs devDependencies (`typescript`, `tsx`, `@redocly/cli`), compiles `cmd/`, `internal/`, and `services/` into `dist/` (via `tsconfig.build.json`, which excludes `tests/` and `scripts/`), and then runs `pnpm prune --prod` to strip out devDependencies. Stage 2 starts fresh from clean `node:24-alpine` and copies ONLY `node_modules` (prod only), compiled JS (`dist/`), `package.json` (needed for `"type": "module"`), and the raw `.sql` migration files!
- **One Dockerfile, 4 Deployables via `ARG ENTRY`**:
  - `docker build --build-arg ENTRY=services/library/src/main.js -t plantdocket-library .`
  - `docker build --build-arg ENTRY=services/transfer/src/main.js -t plantdocket-transfer-api .`
  - `docker build --build-arg ENTRY=services/transfer/src/worker-main.js -t plantdocket-transfer-worker .`
  - `docker build --build-arg ENTRY=cmd/migrator/main.js -t plantdocket-migrator .`
- **`USER node`**: Never runs as `root` inside the container.
- **`CMD ["sh", "-c", "exec node \"$ENTRY\""]`**: Uses `sh -c` so `$ENTRY` env var expands, AND uses **`exec`** so `node` replaces the shell as PID 1 and directly receives `SIGTERM` for graceful shutdown (closing Fastify + draining Postgres pool cleanly!).

#### 2. `Makefile` (How You Run Everything Locally)
Your exact day-to-day local startup sequence:
```bash
nvm use                               # Switch to Node 24 (.nvmrc)
pnpm install                          # Install dependencies
make env doctor                       # Copies .env.example -> .env; checks Node 24, pnpm, Docker, PD_ENVIRONMENT=dev
make dev-up migrate-dev seed-dev      # Starts postgres+mailpit, runs migrator for library & transfer, seeds dev fixtures
make library                          # Starts Library API on :8081 (hot reload via tsx watch)
make transfer                         # Starts Transfer API on :8082 (hot reload via tsx watch)
make scanner-up                       # Starts ClamAV container (:3310) under the 'scan' profile
make transfer-worker                  # Starts Transfer scan worker (needs R2 PD_S3_* keys in .env)
make verify                           # Runs typecheck + redocly contract lint + full test suite
```
- **Need a clean slate?** `make dev-reset` runs `docker compose down -v` (wiping `pgdata`), brings Postgres back up (re-running `postgres-init.sh`), re-runs migrations, and re-seeds!
- **Note on `-include .env` + `export` in `Makefile`**: Automatically loads `.env` variables into every `make` target so `PD_LIBRARY_MIGRATE_URL`, `PD_ENVIRONMENT`, etc. are already exported when `make migrate-dev` runs.

#### 3. CI Gate (`.github/workflows/pr-verify.yml`)
Every pull request and push to `main` runs **two parallel jobs**:
1. **`verify` job**:
   - Checks out code, installs Node 24 + pnpm dependencies (`--frozen-lockfile`).
   - Runs `pnpm typecheck` and `pnpm contract:lint` (Redocly).
   - Starts disposable Postgres via `deploy/compose/compose.yaml` with `PD_ENVIRONMENT=ci` and unique `COMPOSE_PROJECT_NAME`.
   - **Proves the environment safety guard works**: Runs `PD_ENVIRONMENT=production ... pnpm migrate library` and fails CI if it *didn't* reject it!
   - Runs `migrate library` and `migrate transfer` **twice** — proving migrations apply cleanly AND are idempotent!
   - Runs `pnpm seed` and `pnpm test`.
   - Builds all **4 Docker images** (`library`, `transfer-api`, `transfer-worker`, `migrator`) to guarantee the Dockerfile never breaks.
   - Always tears down `docker compose down -v` at the end.
2. **`clamav` job**:
   - Boots the real ClamAV container with `--profile scan`, waits up to 15 minutes until `zPING\0` returns `PONG`.
   - Runs `tests/scanner.test.ts` against the real `clamd` daemon (testing real `zINSTREAM` framing, real EICAR virus detection, and `clamd.conf` size/heuristic limits).

#### 4. Production Deployment Progression (From `docs/delivery/03-docker-deployment.md` & `docs/architecture/04-deployment-architecture.md`)
As the project moves beyond local dev/CI:
- **Local / CI**: Uses `deploy/compose/compose.yaml` directly (disposable Postgres, Mailpit, optional ClamAV).
- **Staging / On-site Primary / Off-site Primary**: Layers environment-specific Compose overlays (`staging.yaml`, `onsite.yaml`, `offsite.yaml`) on top of `compose.yaml`, using immutable signed image digests, dedicated site-provisioned Postgres (never `postgres-init.sh`!), real Cloudflare R2 / S3 storage, real SMTP relay, and a customer gateway/DMZ separating private employee traffic from public guest sharing traffic.
- **Enterprise HA / AWS Scale**: Deploys the **exact same 4 container images** onto Kubernetes or AWS ECS Fargate + RDS Multi-AZ + S3 + SES.

---

## Part 5: How to Build & Set Up This Architecture Yourself From Scratch

Whenever you start a new serious backend project and want this exact level of clarity, safety, and maintainability, follow these **7 steps in order**:

### Step 1: Project Skeleton & TypeScript Setup (Node 24 Native ESM)
Create this clean folder layout:
```text
my-backend/
├── cmd/migrator/main.ts
├── contracts/
│   ├── internal/
│   └── public/openapi.yaml
├── deploy/compose/
│   ├── compose.yaml
│   └── postgres-init.sh
├── internal/platform/
│   ├── db.ts
│   ├── http.ts
│   ├── identity.ts
│   ├── cursor.ts
│   └── outbox.ts
├── services/
│   ├── <serviceA>/
│   │   ├── migrations/0001_init.sql
│   │   └── src/{main.ts, app.ts, ...}
│   └── <serviceB>/...
├── scripts/
├── tests/
├── Dockerfile
├── Makefile
├── redocly.yaml
├── .env.example
├── package.json
├── tsconfig.json
└── tsconfig.build.json
```
- In `package.json`: set `"type": "module"`, `"engines": { "node": ">=24" }`, use `tsx` for dev/tests and `tsc -p tsconfig.build.json` for prod builds.
- In `tsconfig.json`: enable `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, `"strict": true`, `"noUncheckedIndexedAccess": true`, `"allowImportingTsExtensions": true`, `"rewriteRelativeImportExtensions": true` (this lets you write `import ... from "./db.ts"` in dev AND TypeScript automatically rewrites `.ts` → `.js` when compiling to `dist/`!).

### Step 2: Set Up `deploy/compose/` First (Before Writing Any App Code!)
1. Write `deploy/compose/compose.yaml` with:
   - `name: ${COMPOSE_PROJECT_NAME:-myproject-dev}`
   - Postgres on a non-default host port (e.g. `55432:5432`), with healthcheck + `postgres-init.sh` mounted `:ro` into `/docker-entrypoint-initdb.d/10-init.sh`.
   - Any dev-only helpers (Mailpit, Redis, ClamAV under `profiles: [...]` if heavy).
2. Write `deploy/compose/postgres-init.sh`:
   - Loop over your service names.
   - Create `<svc>_migrator` (owner) and `<svc>_app` (DML-only) roles.
   - `REVOKE ALL ... FROM PUBLIC` on database & schema.
   - Set `ALTER DEFAULT PRIVILEGES FOR ROLE <svc>_migrator` so `<svc>_app` automatically gets `SELECT, INSERT, UPDATE, DELETE` on future tables.
   - Create superuser-owned `pd_meta.environment` singleton table and stamp `ENVIRONMENT` + `INSTALLATION_ID`.

### Step 3: Build `internal/platform/` Shared Primitives
Keep business logic OUT of `internal/platform/`. Write 4–5 tiny, rock-solid utilities:
1. `db.ts`: `env()`, `createPool()`, `withTx()`, and `assertEnvironment()`.
2. `http.ts`: `buildServer(serviceName)` configuring Fastify with redacted auth/password logs, `x-request-id`, `cache-control: no-store`, unified `ApiError` handler returning `{ code, requestId, message }`, and `GET /healthz`.
3. `identity.ts`: Service-to-service HMAC header signer/verifier (`signCaller`, `verifyCaller` with `timingSafeEqual` and short TTL).
4. `outbox.ts`: `emitEvent(tx, ...)` writing audit events inside the same DB transaction as the business mutation.

### Step 4: Build `cmd/migrator/main.ts`
Copy the exact 65-line pattern:
1. Validate service name (`/^[a-z]+$/`).
2. Connect with a single `pg.Client` using `MIGRATE_URL` (the `_migrator` role).
3. Call `assertEnvironment()` BEFORE any write.
4. Acquire `pg_advisory_lock(hashtext('migrate_' || $1))`.
5. `CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`.
6. Read & sort `services/<service>/migrations/*.sql`:
   - Skip if `sha256` matches.
   - Fail loudly if file changed after being applied.
   - Run each new `.sql` + `INSERT INTO schema_migrations` inside `BEGIN ... COMMIT` (or `ROLLBACK` on error).
7. Always `client.end()` in `finally`.

### Step 5: Write Your Contracts (`contracts/`) Before Coding Frontend/Backend Routes
1. Create `contracts/public/openapi.yaml` (OpenAPI 3.1.0):
   - Define `components.securitySchemes`, `components.parameters`, `components.schemas`, and standardized `components.responses` (`400/401/403/404/409/413/503`) first.
   - Use `additionalProperties: false` on request bodies so typos fail fast with `400`.
   - Use `operationId` on every route (clean function/type names).
2. Create `contracts/internal/*.yaml` for any private routes that must never be exposed on public gateways.
3. Add `redocly.yaml` and `"contract:lint": "redocly lint contracts/public/openapi.yaml"`.
4. In your frontend repo, add a `contract:sync` script using `openapi-typescript` + a SHA-256 lockfile (`openapi.lock`) so frontend and backend stay 100% type-safe in sync.

### Step 6: Write Services & Migrations Incrementally
- Every service `main.ts` does the exact same 4 things:
  1. `createPool(env("..._DB_URL"))` (using the `_app` role!)
  2. `await assertEnvironment(pool, ...)`
  3. `buildApp(pool, ...)` and `app.listen(...)`
  4. Register `SIGINT` / `SIGTERM` handlers to close server + end pool gracefully.
- Keep route handlers thin in `app.ts` (Fastify JSON Schema validation + auth check + call domain module) and put transactions + SQL in clean domain modules (`store.ts`, `catalog.ts`, `uploads.ts`, etc.).

### Step 7: Package With Multi-Entry `Dockerfile`, `Makefile`, and CI Gate
1. Write the 2-stage Alpine `Dockerfile` with `ARG ENTRY`, `pnpm prune --prod`, SQL migrations copied in, `USER node`, and `CMD ["sh", "-c", "exec node \"$ENTRY\""]`.
2. Write a `Makefile` with `env`, `doctor`, `dev-up`, `dev-down`, `dev-reset`, `migrate-dev`, `seed-dev`, and `verify`.
3. Write `.github/workflows/pr-verify.yml` to enforce on every PR:
   - `typecheck` + `contract:lint`
   - Environment mismatch rejection test
   - Running migrations twice (idempotency test)
   - Tests
   - Building every Docker image target

---

### Quick-Reference Cheat Sheet

| Want to... | Command |
| --- | --- |
| First-time local setup | `nvm use && pnpm install && make env doctor` |
| Boot DB + Mailpit, migrate & seed | `make dev-up migrate-dev seed-dev` |
| Wipe local DB completely & re-seed | `make dev-reset` |
| Run Library API (:8081) | `make library` |
| Run Transfer API (:8082) | `make transfer` |
| Start ClamAV scanner (:3310) | `make scanner-up` |
| Run Transfer scan worker | `make transfer-worker` |
| Configure R2 bucket CORS (once) | `pnpm r2:cors` |
| Lint public OpenAPI contract | `pnpm contract:lint` |
| Sync contract into `plantdocket-web` | *(in `plantdocket-web`)* `pnpm contract:sync` |
| Run full verification gate | `make verify` |
| Provision a user via operator CLI | `pnpm library:cli provision user@example.com "User Name"` |
| Build a production Docker image | `docker build --build-arg ENTRY=services/library/src/main.js -t plantdocket-library .` |
