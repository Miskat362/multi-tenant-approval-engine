# AegisFlow — Multi-Tenant B2B Workflow & Approval Engine

[![CI](https://github.com/Miskat362/multi-tenant-approval-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/Miskat362/multi-tenant-approval-engine/actions/workflows/ci.yml)

AegisFlow is a portfolio-grade multi-tenant B2B approval platform for company expense and procurement workflows. It combines PostgreSQL `FORCE ROW LEVEL SECURITY` and composite tenant foreign keys with dynamic per-tenant RBAC, optimistic-locked sequential approval chains, a SHA-256 hash-chained audit log anchored by HMAC-signed checkpoints, and a transactional outbox that fans out leased, SSRF-safe, HMAC-signed webhooks from a BullMQ worker. The monorepo contains a Next.js 15 dashboard, a Fastify 5 API hardened with Argon2id, HttpOnly-cookie JWTs, CSRF protection, and IP/email rate limits, a BullMQ worker, a browser-safe shared TypeScript/Zod package, and a Drizzle/SQL database layer.

## Architecture

```mermaid
flowchart LR
    Web["apps/web (Next.js 15)"] -->|HTTP + cookie/Bearer JWT| API["apps/api (Fastify 5)<br/>Argon2id, CSRF, rate limits, RBAC"]
    API -->|withTenantTx via app_runtime| PG[("PostgreSQL 16\nFORCE RLS on 12 tenant tables")]
    API -.->|same ACID transaction| Outbox[("outbox_events")]
    Worker["apps/worker (BullMQ)"] -->|SECURITY DEFINER leased claim| Outbox
    Worker <-->|per-endpoint jobs + retries| Redis[("Redis 7")]
    Worker -->|withTenantTx snapshot/finalize| Targets[("webhook_delivery_targets")]
    Worker -->|withTenantTx attempt logs| Deliveries[("webhook_deliveries")]
    Worker -->|HMAC checkpoints| Checkpoints[("audit_checkpoints")]
    Worker -->|pinned public IP + HMAC-SHA256 POST| Webhook["Tenant webhook endpoints"]
    Targets -.->|composite tenant FKs| Outbox
    PG --- Checkpoints
```

## Try it

Live demo: (add URL after deployment)

Run locally with Docker Compose (see [Local Setup](#local-setup-docker-compose)), seed the two demo tenants, and open `http://localhost:3000`. All seeded users share the password `Password123!`.

| Email | Acme Corp role | Globex Inc role |
|---|---|---|
| `admin@acme.dev` | Org Admin | Employee (switch tenants to demo isolation) |
| `employee@acme.dev` | Employee | — |
| `lead@acme.dev` | Team Lead | — |
| `finance@acme.dev` | Finance | — |
| `director@acme.dev` | Director | — |
| `admin@globex.dev` | — | Org Admin |
| `employee@globex.dev` | — | Employee |

## Engineering Pillars

1. **True DB-Level Multi-Tenant Isolation (`packages/db/drizzle/0000`–`0006`):**
   - Schema objects are migrated through the bootstrap/owner connection (`DATABASE_MIGRATOR_URL`), which provisions two non-privileged login roles: `app_migrator` (schema `USAGE, CREATE`, column-level `SELECT` on `users`, owner of the credential lookup definer function) and `app_runtime` (`NOSUPERUSER NOBYPASSRLS`, used by the API and worker).
   - `ENABLE` + `FORCE ROW LEVEL SECURITY` on all 12 tenant-scoped tables: `roles`, `role_permissions`, `tenant_memberships`, `approval_policies`, `approval_requests`, `approval_steps`, `audit_logs`, `audit_checkpoints`, `outbox_events`, `webhook_endpoints`, `webhook_delivery_targets`, `webhook_deliveries`, using fail-closed `NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`.
   - Every tenant operation runs inside `withTenantTx(tenantId, fn)` via `SET LOCAL app.current_tenant_id`.
   - Composite `(tenant_id, ...)` foreign keys in `0004`/`0006` prevent cross-tenant references even inside the same role, and `app_runtime` cannot directly `SELECT users.password_hash` (login uses the narrow `get_user_credentials_by_email` `SECURITY DEFINER` function).
2. **Dynamic Per-Tenant RBAC (`apps/api/src/plugins/rbac.ts`, `apps/api/src/routes/roles.ts`):**
   - Custom tenant roles composed from 15 typed `resource:action` permissions (`expense:*`, `procurement:*`, `policy:manage`, `role:manage`, `member:manage`, `audit:read`, `webhook:manage`).
   - Membership status and role permissions are reloaded inside the same RLS transaction on every protected request, so role changes and suspensions take effect on the next request.
3. **Rule-Based Approval State Machine & Optimistic Locking (`packages/shared`, `apps/api/src/services/request.service.ts`):**
   - Deterministic JSON policy evaluation on submission snapshots immutable `approval_steps` rows.
   - Blocks self-approval (`actor_id !== requester_id`), enforces step `required_role_id`, and rejects concurrent modifications with `409 Conflict` (`version = expectedVersion`).
4. **Tamper-Evident Audit Trail (`packages/db/src/audit-hash.ts`, `apps/api/src/services/audit.service.ts`):**
   - `UPDATE`, `DELETE`, and `TRUNCATE` are revoked from `app_runtime` on `audit_logs` and `audit_checkpoints` (`SELECT, INSERT` only).
   - Serialized per tenant via `pg_advisory_xact_lock`; canonical SHA-256 hashes chain JSON-array payloads including `actor_ip` (`prev_hash -> current_hash`).
   - The worker periodically anchors each tenant chain head with an HMAC-SHA256 checkpoint; `GET /api/v1/audit/verify` validates the chain and checkpoints and reports `CHAIN_BROKEN`, `CHECKPOINT_HMAC_INVALID`, `CHECKPOINT_MISMATCH`, or `TAIL_TRUNCATED`.
5. **Transactional Outbox & BullMQ Webhooks (`apps/worker`):**
   - State transitions insert `outbox_events` inside the same ACID transaction.
   - `apps/worker` claims pending or lease-expired events via `claim_pending_outbox_events` (`FOR UPDATE SKIP LOCKED`, default lease `300000ms`), snapshots subscribed endpoints into `webhook_delivery_targets`, and enqueues one BullMQ job per `(event, endpoint)` with deduplicated retries and 2 KB response-body truncation.
   - Webhook endpoints require HTTPS and public hosts; dispatch revalidates DNS answers, pins the socket to the validated address, rejects redirects, and blocks private/loopback/link-local/metadata/non-public ranges. Secrets are generated server-side, stored as AES-256-GCM `v1:<iv>:<tag>:<ciphertext>` envelopes bound to `(tenant_id, endpoint_id)`, returned once on creation, and redacted as `[REDACTED]` elsewhere. Deliveries are HMAC-SHA256 signed (`X-Webhook-Signature`, `X-Idempotency-Key`).

## Monorepo Layout

- `apps/web` — Next.js 15 (App Router, Tailwind CSS, shadcn-style primitives)
- `apps/api` — Fastify 5 REST API (`/api/v1/*`)
- `apps/worker` — BullMQ outbox poller, checkpoint scheduler & HMAC webhook dispatcher
- `packages/db` — Drizzle ORM schema, SQL migrations `0000`–`0006`, `withTenantTx`, seed script
- `packages/shared` — Browser-safe Zod schemas, typed permissions, state machine, rule evaluator; Node-only secret helpers live behind the `@approval-engine/shared/server` subpath (which `apps/web` is forbidden to import by ESLint)

## Local Setup (Docker Compose)

1. Copy environment variables and export them into each shell (the API, worker, and DB scripts read `process.env` and do not auto-load `.env`; `.env.example` is the canonical local list):
   ```bash
   cp .env.example .env
   set -a && source .env && set +a
   ```
2. Start PostgreSQL 16 and Redis 7:
   ```bash
   docker compose up -d
   ```
3. Install dependencies, apply SQL migrations `0000`–`0006`, and seed demo tenants (`Acme Corp` & `Globex Inc`):
   ```bash
   pnpm install
   pnpm db:migrate
   pnpm db:seed
   ```
4. Start the API, worker, and web app in separate terminals (export the same environment in each terminal; pass `NEXT_PUBLIC_API_URL` to the web terminal if it differs from the default `http://localhost:4000`):
   ```bash
   pnpm dev:api
   pnpm dev:worker
   pnpm dev:web
   ```
5. Open `http://localhost:3000` and sign in with any seeded persona from [Try it](#try-it) (password: `Password123!`).

## Free-Tier Cloud Deployment

- **Database (Neon):** Set `DATABASE_MIGRATOR_URL` to your Neon owner connection string and provide `APP_MIGRATOR_PASSWORD` and `APP_RUNTIME_PASSWORD` to run `pnpm db:migrate` (the migration creates the non-privileged `app_migrator` and `app_runtime` login roles), then `pnpm db:seed`. Point `DATABASE_URL` at the `app_runtime` role so `FORCE ROW LEVEL SECURITY` is active in production.
- **Redis (Redis Cloud):** Set `REDIS_URL` for `apps/worker`.
- **API & Worker (Render / Fly.io / Railway):** Deploy `apps/api` (`pnpm --filter @approval-engine/api start`) and `apps/worker` (`pnpm --filter @approval-engine/worker start`); see [Deployment Guide](docs/DEPLOYMENT.md) for the complete required/optional env list. Both refuse to start in production when `WEBHOOK_ALLOW_PRIVATE=true`; both require `AUDIT_CHECKPOINT_KEY` and `WEBHOOK_SECRET_KEY`.
  - Set `WEB_ORIGIN` to the exact web origin (no path or trailing slash); CORS allows credentials only for that origin and CSRF checks require it.
  - If web and API are on different sites (for example Vercel + Render), set `COOKIE_SAMESITE=none` together with `COOKIE_SECURE=true` so the HTTP-only auth cookie is stored and sent cross-site; same-site deployments can keep `COOKIE_SAMESITE=lax`. Auth cookies are always `HttpOnly` with `Path=/`.
  - On Render (or any reverse proxy), set `TRUST_PROXY=1` (positive hop count; recommended on Render; bare `true` is rejected) or a comma-separated CIDR list so rate limiting sees real client IPs while only trusting proxy-appended hops. Login/register are limited to 5 req/min per IP+email plus 30 req/min per IP (`AUTH_IP_RATE_LIMIT_MAX`). `JWT_EXPIRES_IN` defaults to `8h`; `JWT_ISSUER`/`JWT_AUDIENCE` default to `aegisflow-api`/`aegisflow-web`.
- **Web (Vercel):** Deploy `apps/web` with `NEXT_PUBLIC_API_URL` pointing to your API URL.

## Known limitations & trade-offs

- **Per-tenant advisory lock limits audit write throughput** — `pg_advisory_xact_lock(hashtext('audit:' || tenant_id))` serializes every audit append for one tenant; keep transactions short and scale tenants or move to async batching if one tenant's write rate becomes the bottleneck.
- **Audit checkpoint interval defines the tamper-detection window and `AUDIT_CHECKPOINT_KEY` has no rotation** — unsigned tail tampering after the last checkpoint is only caught once the next checkpoint runs (default `AUDIT_CHECKPOINT_INTERVAL_MS=60000`); lower the interval for stricter detection and keep the key in a secret manager, treating rotation as a coordinated operational procedure until key-versioning is added.
- **HMAC key + DB held by the same party defeats anchoring (threat model: DBA without app secrets)** — an attacker who controls both the database and `AUDIT_CHECKPOINT_KEY` can forge checkpoints; keep the key outside the database and periodically export signed checkpoint heads to an independent append-only/WORM store to strengthen the anchor.
- **Stateless JWT is not revocable until expiry (permissions are rechecked per request)** — there is no refresh or denylist flow, so a token remains valid until `JWT_EXPIRES_IN` (default 8h); membership status and role permissions are reloaded inside `withTenantTx` on every protected request, so suspension and role changes take effect next request — shorten `JWT_EXPIRES_IN` or add a token-version/denylist if immediate token invalidation is required.
- **`get_user_tenants(p_user_id)` trusts the caller to pass its own id** — the SQL function accepts any UUID and has no database-level notion of the authenticated user; the API only calls it with the JWT subject, so new callers must enforce that invariant (or wrap it with an authenticated check) before exposing it beyond the current routes.
- **Outbox ordering is not guaranteed across events** — the poller claims batches and dispatches one BullMQ job per `(event, endpoint)` with concurrent workers, so per-endpoint delivery order can differ from insertion order; consumers should dedupe with `X-Idempotency-Key` and order by aggregate/version if sequence matters.
- **`/register` reveals duplicate emails (rate limited)** — `POST /auth/register` returns `409 ERR_EMAIL_EXISTS`; mitigation is the 5 req/min per IP+email and 30 req/min per-IP limits, and production products should use invite-only or generic email-verification flows where account existence is sensitive.
- **Webhook delivery is at-least-once (receivers must dedupe on `X-Idempotency-Key`)** — retries and lease re-claims can repeat a delivery whose response was lost; receivers should store `X-Idempotency-Key` (`approval_request:<id>:<eventType>:v<version>`) and verify the timestamped signature before acting.
- **Existing plaintext webhook secrets are not auto-migrated** — there is no plaintext fallback: old non-v1 rows fail decryption as a final non-retryable error; mitigation is re-seeding a fresh database/recreating endpoints via the API, or running a one-off re-encryption/recreate procedure before resuming delivery.
- **Encrypted secrets have no key rotation yet** — `v1` is the only envelope format and a single `WEBHOOK_SECRET_KEY` is used; keep the key in a secret manager and add key-versioned envelopes plus a re-encryption pass before planning rotation.

## Threat model

**Protected against:**
- **Cross-tenant access via an application bug:** `FORCE ROW LEVEL SECURITY` with fail-closed policies on all 12 tenant-scoped tables, `withTenantTx` transaction-local tenant context, `app_runtime` with `NOBYPASSRLS`, and composite `(tenant_id, ...)` foreign keys make cross-tenant reads/writes fail even if a query forgets a tenant filter.
- **Audit tampering by an application-level compromise without app secrets:** `app_runtime` has append-only grants on `audit_logs` and `audit_checkpoints`; rewriting or deleting rows breaks the SHA-256 chain, and truncating the tail or any mismatch against retained checkpoints fails verification (`CHAIN_BROKEN`, `CHECKPOINT_HMAC_INVALID`, `CHECKPOINT_MISMATCH`, `TAIL_TRUNCATED`). A database superuser/owner who can also delete the newest checkpoint rows can roll the log back to an earlier valid checkpoint (see out-of-scope and the WORM/export mitigation above).
- **SSRF via webhooks:** registration rejects non-HTTPS, credentials/fragments, localhost/internal hostnames, and non-public literal IPs; dispatch revalidates the URL, rejects if any DNS answer is non-public, pins the connection to validated addresses, blocks redirects, and blocks private/loopback/CGNAT/link-local/metadata/reserved/multicast ranges. `WEBHOOK_ALLOW_PRIVATE` is a dev-only escape hatch and both API and worker refuse to start with it in production.
- **Concurrent double approval:** optimistic locking (`WHERE id = $id AND version = $expectedVersion`) in a transaction lets only one of two racing decisions commit; the loser gets `409 ERR_CONCURRENT_MODIFICATION`. Self-approval and role-mismatch guards return `403`.

**Out of scope:**
- A privileged operator or cloud account that holds both the database and the application secrets (`AUDIT_CHECKPOINT_KEY`, `WEBHOOK_SECRET_KEY`, `JWT_SECRET`), or can modify application code; there is no external/WORM anchoring, HSM, or key-rotation mechanism. A database owner/DBA without app secrets cannot forge checkpoint HMACs, but can still roll the log back to an older prefix by deleting both tail audit rows and newer checkpoints unless checkpoint heads are exported to an independent store.
- A compromised `app_runtime`/application process appending new well-formed audit entries through application code; the design detects history rewriting/deletion/truncation relative to checkpoints, not malicious legitimate writes.
- Availability/DoS beyond the built-in rate limits, Redis/PostgreSQL infrastructure compromise, malicious webhook receivers, email verification/deliverability, XSS/client compromise, and stolen JWTs remaining valid until expiry.
- Automatic migration of legacy plaintext webhook secrets and signing-secret/checkpoint-key rotation (both documented as operational follow-ups, not implemented).

## How to verify the claims

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

`pnpm test` runs all unit suites and, when `DATABASE_URL`, `DATABASE_MIGRATOR_URL`, and `REDIS_URL` point at migrated PostgreSQL 16 and Redis 7, the integration suites too. CI (`.github/workflows/ci.yml`) provisions PostgreSQL 16 + Redis 7, runs `pnpm db:migrate`, `pnpm db:seed`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm build`, and fails fast if CI is missing database/Redis URLs.

| Claim | Test file(s) |
|---|---|
| RLS tenant isolation, fail-closed unset context, runtime role least privilege, audit immutability | `packages/db/test/rls-isolation.integration.test.ts` |
| Composite tenant FK isolation (`23503` on cross-tenant refs), `users.password_hash` read denial, credential definer ownership | `packages/db/test/tenant-integrity.integration.test.ts` |
| Optimistic locking `409 Conflict` under concurrent approvers | `apps/api/test/concurrency.integration.test.ts` |
| Audit tamper detection (`CHAIN_BROKEN`, `CHECKPOINT_HMAC_INVALID`, `CHECKPOINT_MISMATCH`, `TAIL_TRUNCATED`) and checkpoint job idempotency/RLS | `apps/api/test/audit-integrity.integration.test.ts`, `packages/db/test/audit-checkpoint.integration.test.ts`, `apps/api/test/audit-verify.test.ts`, `packages/db/test/audit-hash.test.ts` |
| Outbox lease claim/reclaim, concurrent poller safety, at-least-once/idempotent delivery, per-endpoint finalization | `packages/db/test/outbox-reliability.integration.test.ts`, `apps/worker/test/outbox-reliability.integration.test.ts` |
| SSRF blocking, DNS rebinding pinning, redirect rejection, pinned HTTPS verification, URL/IP classifiers | `apps/worker/test/ssrf-protection.test.ts`, `apps/worker/test/webhook-delivery-safety.test.ts`, `apps/worker/test/webhook-https.test.ts`, `packages/shared/test/webhook-ip.test.ts`, `packages/shared/test/webhook-url.test.ts` |
| Webhook secret AES-256-GCM format, one-time plaintext, redaction in reads/audit/logs | `packages/shared/test/webhook-secret.test.ts`, `apps/api/test/webhooks.integration.test.ts` |
| Auth hardening (cookies, CSRF, rate limits, JWT), login timing mitigation, env/startup guards | `apps/api/test/auth-hardening.test.ts`, `apps/api/test/auth-rate-limit.test.ts`, `apps/api/test/auth-jwt-hardening.test.ts`, `apps/api/test/auth-login-hardening.test.ts`, `apps/api/test/env.test.ts`, `apps/worker/test/env.test.ts`, `apps/api/test/auth.integration.test.ts` |

## Documentation

- [Architecture Specification](docs/ARCHITECTURE.md) — DB roles, 12 RLS tables, composite FKs, state machine transitions, SHA-256 audit chain/checkpoints, and leased per-endpoint outbox relay
- [API Reference](docs/API_REFERENCE.md) — `/api/v1/*` endpoints, RBAC permissions, error codes, and webhook HMAC verification
- [Deployment Guide](docs/DEPLOYMENT.md) — Local Docker Compose setup and Neon + Redis Cloud + Render/Vercel deployment
- [Tech Stack](TECH_STACK.md) — Monorepo layout, frameworks, and coding conventions
