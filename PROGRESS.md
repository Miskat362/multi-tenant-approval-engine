# Progress

## Current Project Phase
Implementation Complete (Milestones 1–4) — All packages implemented, verified offline (`typecheck`, `lint`, unit/API tests, Next.js production `build`); live PostgreSQL/Redis integration tests ready to execute once `DATABASE_URL` / Docker services are started.

## Completed Features & Tasks
- **Milestone 1 — Foundation, SQL RLS & Isolation Tests**
  - Initialized `pnpm` workspace monorepo (`apps/web`, `apps/api`, `apps/worker`, `packages/db`, `packages/shared`) and `docker-compose.yml`
  - Built `packages/shared` (15 typed permissions, Zod DTOs, lifecycle state machine, deterministic policy rule evaluator + 11 unit tests)
  - Built `packages/db` Drizzle schema, `withTenantTx` (`SET LOCAL app.current_tenant_id`), `getUserTenants`, canonical SHA-256 audit hash utilities (+ 5 unit tests)
  - Authored SQL migrations (`0000_initial_schema.sql`, `0001_rls_and_security.sql`, `0002_user_tenants_fn.sql`), multi-tenant `seed.ts`, and PostgreSQL RLS/immutability integration test suite
- **Milestone 2 — Auth, Tenant Context & Dynamic RBAC**
  - Built `apps/api` Fastify server with Argon2id password hashing, `jose` HS256 JWT (HTTP-only cookie + Bearer), `/register`, `/login`, `/switch-tenant`, `/me` (with `activePermissions`), `/logout`
  - Built centralized `makeTenantExecutor` (`withTenantTx` + active membership + `checkPermissionSet` guards), custom Roles CRUD (`/api/v1/roles`), Members API (`/api/v1/members`), and Approval Policies CRUD (`/api/v1/policies`) with tenant role ownership validation
- **Milestone 3 — State Machine, Optimistic Locking & Tamper-Evident Audit**
  - Built `request.service.ts` + `/api/v1/requests` (`create`, `submit` with step snapshotting, `decide` with self-approval & role-match guards + `version` optimistic locking `409`, `cancel`)
  - Built `audit.service.ts` (`pg_advisory_xact_lock` + SHA-256 chaining) + `/api/v1/audit` + `/api/v1/audit/verify`
  - Added unit tests for guards/state machine/audit verification + live Postgres `Promise.all` `409 Conflict` concurrency test
- **Milestone 4 — Transactional Outbox, BullMQ Webhooks & Next.js Dashboard**
  - Built `/api/v1/webhooks` endpoints + delivery/outbox inspector routes
  - Built `apps/worker` outbox poller (`claim_pending_outbox_events`) + BullMQ `webhook-dispatch` worker with HMAC-SHA256 signing, `X-Idempotency-Key`, exponential backoff retries, and unit tests
  - Built `apps/web` Next.js 15 + Tailwind UI: Login/Register + 1-click Demo Persona & Tenant Switcher, Overview, Approval Queue & Stepper Detail, Custom Roles & Members Console, Approval Policy Builder, Audit Chain Verifier, and Outbox/Webhook Inspector
  - Added [README.md](file:///home/miskat/Development/Projects/multi-tenant-approval-engine/README.md)

## Modified Files & Architecture Notes
- [TECH_STACK.md](file:///home/miskat/Development/Projects/multi-tenant-approval-engine/TECH_STACK.md)
- [ARCHITECTURE.md](file:///home/miskat/Development/Projects/multi-tenant-approval-engine/ARCHITECTURE.md)
- [README.md](file:///home/miskat/Development/Projects/multi-tenant-approval-engine/README.md)
- [docs/superpowers/plans/2026-12-10-multi-tenant-approval-engine.md](file:///home/miskat/Development/Projects/multi-tenant-approval-engine/docs/superpowers/plans/2026-12-10-multi-tenant-approval-engine.md)

## Known Issues / Blockers
- `docker`, `psql`, and `redis-server` are not installed in this environment, so live DB integration suites (`packages/db/test/rls-isolation.integration.test.ts` and `apps/api/test/concurrency.integration.test.ts`) were skipped automatically by `describe.skipIf(!hasDatabase)`. Run them against Docker Compose or Neon once `DATABASE_URL` and `DATABASE_MIGRATOR_URL` are configured.

## Next Immediate Steps
1. Bring up `docker compose up -d` (or configure Neon + Redis Cloud in `.env`), then run `pnpm db:migrate && pnpm db:seed`.
2. Run `DATABASE_URL=... DATABASE_MIGRATOR_URL=... pnpm test` to execute the live PostgreSQL RLS and concurrent `409 Conflict` integration tests.
3. Start `pnpm dev:api`, `pnpm dev:worker`, and `pnpm dev:web` to exercise the full UI flow in a browser.
