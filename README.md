# AegisFlow — Multi-Tenant B2B Workflow & Approval Engine

[![CI](https://github.com/Miskat362/multi-tenant-approval-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/Miskat362/multi-tenant-approval-engine/actions/workflows/ci.yml)

A portfolio-grade enterprise SaaS platform for company expense & procurement approvals demonstrating strict PostgreSQL Row-Level Security (`FORCE ROW LEVEL SECURITY`), dynamic custom RBAC, optimistic-locked sequential approval chains, SHA-256 hash-chained audit logs, and a transactional outbox with BullMQ HMAC webhook delivery.

## Engineering Pillars

1. **True DB-Level Multi-Tenant Isolation (`packages/db/drizzle/0001_rls_and_security.sql`):**
   - Separate `app_migrator` (table owner) and `app_runtime` (`NOSUPERUSER NOBYPASSRLS`) PostgreSQL roles.
   - `ENABLE` + `FORCE ROW LEVEL SECURITY` on all 10 tenant-scoped tables using fail-closed `NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`.
   - Every tenant operation runs inside `withTenantTx(tenantId, fn)` via `SET LOCAL app.current_tenant_id`.
2. **Dynamic Per-Tenant RBAC (`apps/api/src/plugins/rbac.ts`, `apps/api/src/routes/roles.ts`):**
   - Custom tenant roles composed from 15 typed `resource:action` permissions (`expense:*`, `procurement:*`, `policy:manage`, `role:manage`, `member:manage`, `audit:read`, `webhook:manage`).
   - Enforced inside the same RLS transaction as domain mutations.
3. **Rule-Based Approval State Machine & Optimistic Locking (`packages/shared`, `apps/api/src/services/request.service.ts`):**
   - Deterministic JSON policy evaluation on submission snapshots immutable `approval_steps` rows.
   - Blocks self-approval (`actor_id !== requester_id`), enforces step `required_role_id`, and rejects concurrent modifications with `409 Conflict` (`version = expectedVersion`).
4. **Tamper-Evident Audit Trail (`packages/db/src/audit-hash.ts`, `apps/api/src/services/audit.service.ts`):**
   - `UPDATE`, `DELETE`, and `TRUNCATE` revoked from `app_runtime` on `audit_logs`.
   - Serialized per-tenant via `pg_advisory_xact_lock`, linking canonical SHA-256 hashes (`prev_hash -> current_hash`), verifiable via `GET /api/v1/audit/verify`.
5. **Transactional Outbox & BullMQ Webhooks (`apps/worker`):**
   - State transitions insert `outbox_events` inside the same ACID transaction.
   - `apps/worker` claims pending events via `claim_pending_outbox_events` (`FOR UPDATE SKIP LOCKED`), enqueues BullMQ jobs, and delivers HMAC-SHA256 signed webhooks (`X-Webhook-Signature`, `X-Idempotency-Key`) with exponential retries.

## Monorepo Layout

- `apps/web` — Next.js 15 (App Router, Tailwind CSS, shadcn-style primitives)
- `apps/api` — Fastify 5 REST API (`/api/v1/*`)
- `apps/worker` — BullMQ outbox poller & HMAC webhook dispatcher
- `packages/db` — Drizzle ORM schema, SQL security migrations, `withTenantTx`, seed script
- `packages/shared` — Zod schemas, typed permissions, state machine, rule evaluator

## Local Setup (Docker Compose)

1. Copy environment variables:
   ```bash
   cp .env.example .env
   ```
2. Start PostgreSQL 16 and Redis 7:
   ```bash
   docker compose up -d
   ```
3. Install dependencies, apply SQL migrations, and seed demo tenants (`Acme Corp` & `Globex Inc`):
   ```bash
   pnpm install
   pnpm db:migrate
   pnpm db:seed
   ```
4. Start the API, worker, and web app in separate terminals:
   ```bash
   pnpm dev:api
   pnpm dev:worker
   pnpm dev:web
   ```
5. Open `http://localhost:3000` and sign in with any seeded demo persona (password: `Password123!`):
   - `admin@acme.dev` (Org Admin at Acme Corp, Employee at Globex Inc)
   - `employee@acme.dev`, `lead@acme.dev`, `finance@acme.dev`, `director@acme.dev`
   - `admin@globex.dev`, `employee@globex.dev`

## Free-Tier Cloud Deployment

- **Database (Neon):** Set `DATABASE_MIGRATOR_URL` to your Neon owner connection string to run `pnpm db:migrate && pnpm db:seed`, then point `DATABASE_URL` at the `app_runtime` role so `FORCE ROW LEVEL SECURITY` is active in production.
- **Redis (Redis Cloud):** Set `REDIS_URL` for `apps/worker`.
- **API & Worker (Render / Fly.io / Railway):** Deploy `apps/api` (`pnpm --filter @approval-engine/api start`) and `apps/worker` (`pnpm --filter @approval-engine/worker start`).
  - Set `WEB_ORIGIN` to the exact web origin (no path or trailing slash); CORS allows credentials only for that origin and CSRF checks require it.
  - If web and API are on different sites (for example Vercel + Render), set `COOKIE_SAMESITE=none` together with `COOKIE_SECURE=true` so the HTTP-only auth cookie is stored and sent cross-site; same-site deployments can keep `COOKIE_SAMESITE=lax`. Auth cookies are always `HttpOnly` with `Path=/`.
  - On Render (or any reverse proxy), set `TRUST_PROXY=1` (positive hop count; recommended on Render; bare `true` is rejected) or a comma-separated CIDR list so rate limiting sees real client IPs while only trusting proxy-appended hops. Login/register are limited to 5 req/min per IP+email plus 30 req/min per IP (`AUTH_IP_RATE_LIMIT_MAX`). `JWT_EXPIRES_IN` defaults to `8h`.
- **Web (Vercel):** Deploy `apps/web` with `NEXT_PUBLIC_API_URL` pointing to your API URL.

## Documentation

- [Architecture Specification](docs/ARCHITECTURE.md) — DB schema, `app_runtime` + `FORCE ROW LEVEL SECURITY`, state machine transitions, SHA-256 audit chain, and outbox relay
- [API Reference](docs/API_REFERENCE.md) — `/api/v1/*` endpoints, RBAC permissions, error codes, and webhook HMAC verification
- [Deployment Guide](docs/DEPLOYMENT.md) — Local Docker Compose setup and Neon + Redis Cloud + Render/Vercel deployment
- [Tech Stack](TECH_STACK.md) — Monorepo layout, frameworks, and coding conventions

## Verification Commands

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

When `DATABASE_URL` and `DATABASE_MIGRATOR_URL` point to a migrated PostgreSQL database, `pnpm test` also executes live DB-level RLS isolation tests (`packages/db/test/rls-isolation.integration.test.ts`) and concurrent `409 Conflict` race tests (`apps/api/test/concurrency.integration.test.ts`).
