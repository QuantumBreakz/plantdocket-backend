# PlantDocket Backend

Backend planning for a browser-based factory document control system. It covers revisions of drawings and policies, remarks, multi-step departmental approvals, audit history, and approved guest access.

Web repository: [plantdocket-web](https://github.com/QuantumBreakz/plantdocket-web).

## Getting started

TypeScript on Node.js 24 (Fastify, PostgreSQL), pnpm and Docker. File storage is Cloudflare R2 (S3 API).

```bash
nvm use                       # Node 24 from .nvmrc
pnpm install
make env doctor               # create .env from .env.example and check tools
make dev-up migrate-dev seed-dev
make library                  # Library on http://127.0.0.1:8081
make transfer                 # Transfer (uploads, downloads) on http://127.0.0.1:8082
make scanner-up               # ClamAV (first start downloads signatures)
make transfer-worker          # scan worker: scan, clean copy, draft registration, purges (needs R2)
make verify                   # typecheck, contract lint, tests (needs the dev stack)
```

Seeded accounts are `<admin|engineer|maintenance|reader|outsider|disabled>@plantdocket.test`; the shared dev password is in `scripts/seed-dev.ts`. Plant North is seeded with folders, approved documents and a restricted HR folder. Operator commands: `pnpm library:cli provision|reset|disable|enable|rename|set-email|workspace|purge-trash`. `make dev-reset` wipes local data and reseeds. Tests add their own randomly named fixtures to the dev database.

Uploads need R2: set the `PD_S3_*` keys in `.env`, run `pnpm r2:cors` once per bucket, and restart Transfer. Without them, uploads return `503 storage_unavailable`. See [implementation status](docs/delivery/06-implementation-status.md) for which acceptance cases run where.

| Path | Purpose |
| --- | --- |
| `contracts/public/openapi.yaml` | Public `/v1` contract the web pins (`plantdocket-web` runs `pnpm contract:sync`) |
| `contracts/internal/` | Service-only routes, never exposed through a gateway |
| `services/library/` | Accounts, memberships, folders, search, permissions, upload reservations, quota, drafts, history, restore, trash, purge, download decisions |
| `services/transfer/` | Resumable uploads, scan worker (ClamAV INSTREAM, leased jobs, clean copies), employee downloads |
| `internal/platform/` | Error body, request IDs, signed caller identity, cursors, outbox, environment marker |
| `cmd/migrator/` | Per-service migrations; refuses a database whose environment marker does not match |
| `deploy/compose/` | Local/CI stack: PostgreSQL (one database per service), Mailpit, and ClamAV under the `scan` profile (`clamd.conf` raises the stream limit to 600 MiB) |

## Planning documents

- [Master Documents](docs/README.md)
- [Architecture](Architecture.md)
- [MVP scope](docs/mvp/01-scope.md)
- [Repository scaffolds](docs/scaffolding/README.md)
- [Backend scaffold](docs/scaffolding/backend.md)
- [Future mobile scaffold](docs/scaffolding/mobile.md)
- [Feature specifications and verification](docs/delivery/05-feature-verification.md)

## Write-ups

Design notes from this project, with tested Go code:

- [Multi-step document approval in Go: keep the old revision effective until the last step approves](https://aliahmed.si/blog/document-approval-workflow-go/)
- [Email one-time codes for guest file sharing in Go: hashing, attempt limits, expiry and races](https://aliahmed.si/blog/email-otp-guest-file-sharing-go/)
- [HTTP Range requests in Go: resumable downloads, 206 and 416, If-Range, and capping multipart ranges](https://aliahmed.si/blog/http-range-requests-go/)
