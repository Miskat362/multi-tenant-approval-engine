# Progress

## Current Project Phase
Planning & Architecture Approval — `TECH_STACK.md`, `ARCHITECTURE.md`, and `PROGRESS.md` drafted; awaiting user sign-off before creating the implementation plan and scaffolding.

## Completed Features & Tasks
- Locked architecture choices via brainstorming:
  - `pnpm` monorepo (`apps/web`, `apps/api`, `apps/worker`, `packages/db`, `packages/shared`)
  - PostgreSQL 16 + Drizzle ORM (SQL-first RLS & permission migrations) + Redis 7 + BullMQ
  - Multi-org memberships (`users`, `organizations`, `tenant_memberships`), Argon2id + HTTP-only JWT cookie + Bearer support, `app_runtime` non-`BYPASSRLS` role
  - Typed `resource:action` RBAC catalog + custom tenant roles + snapshotted deterministic JSON approval rules + self-approval prevention
  - 4-milestone MVP scope (metadata/URL receipts in V1, full dashboard UI)
- Drafted `TECH_STACK.md`, `ARCHITECTURE.md`, and `PROGRESS.md`

## Phased Milestones (Roadmap)

### Milestone 1 — Foundation, SQL RLS & Isolation Tests
- Initialize `pnpm` monorepo (`apps/web`, `apps/api`, `apps/worker`, `packages/db`, `packages/shared`) and root `docker-compose.yml` (PostgreSQL 16 + Redis 7)
- Implement `packages/shared` (permission catalog, base Zod schemas, state types)
- Implement `packages/db` Drizzle schema + SQL migrations (`app_runtime` role, `ENABLE`/`FORCE ROW LEVEL SECURITY` with fail-closed `NULLIF`, `REVOKE UPDATE/DELETE/TRUNCATE` on `audit_logs`, `claim_pending_outbox_events` `SECURITY DEFINER`)
- Build multi-org seed script (`Acme Corp` & `Globex Inc` with custom roles, policies, and demo users)
- Write and pass integration tests proving DB-level cross-tenant isolation & `audit_logs` immutability

### Milestone 2 — Auth, Tenant Context & Dynamic RBAC
- Build `apps/api` Fastify server with Argon2id auth, JWT cookie + Bearer verification, and tenant switcher
- Implement `withTenantContext` request hook (`SET LOCAL app.current_tenant_id`) and centralized `requirePermission` guard
- Implement custom Roles CRUD (`role:manage`), Member Role assignment (`member:manage`), and Approval Policy CRUD (`policy:manage`)
- Write integration tests for RBAC guard enforcement and suspended/cross-tenant membership rejection

### Milestone 3 — State Machine, Optimistic Locking & Tamper-Evident Audit
- Implement deterministic policy rule evaluator & `approval_steps` snapshotting on submit
- Implement `approval_requests` CRUD + `submit`, `approve_step`, `reject_step`, `cancel` transitions with `version` optimistic locking and self-approval block
- Implement SHA-256 hash-chained `audit_logs` writer (`pg_advisory_xact_lock`) and `GET /api/v1/audit/verify`
- Write integration tests proving `409 Conflict` under concurrent `Promise.all` approvals and tamper detection on modified audit payloads

### Milestone 4 — Transactional Outbox, BullMQ Webhooks & Next.js Dashboard
- Write `outbox_events` inside state transition transactions
- Build `apps/worker` outbox poller + BullMQ `webhook-dispatch` worker with HMAC-SHA256 signing, idempotency keys, exponential retries, and `webhook_deliveries` logging
- Build `apps/web` (Next.js + Tailwind + shadcn/ui): Login & 1-click Tenant/Persona Switcher, Request Queue & Submission Modal, Approval Stepper & History, Custom Role & Policy Builder, Audit Chain Verifier, and Webhook Endpoint/Delivery Inspector
- End-to-end verification (unit, integration, build, Playwright UI checks) + README/deployment docs for Neon & Redis Cloud

## Modified Files & Architecture Notes
- [TECH_STACK.md](file:///home/miskat/Development/Projects/multi-tenant-approval-engine/TECH_STACK.md) — Locked monorepo, Drizzle/Postgres/Redis/BullMQ, Fastify, Next.js + shadcn/ui stack
- [ARCHITECTURE.md](file:///home/miskat/Development/Projects/multi-tenant-approval-engine/ARCHITECTURE.md) — Full DB schema, `app_runtime` + `FORCE RLS` design, RBAC catalog, state machine, SHA-256 audit chain, and transactional outbox design
- [PROGRESS.md](file:///home/miskat/Development/Projects/multi-tenant-approval-engine/PROGRESS.md) — Updated phase and M1–M4 roadmap

## Known Issues / Blockers
- None

## Next Immediate Steps
1. Obtain user approval of `TECH_STACK.md`, `ARCHITECTURE.md`, and `PROGRESS.md`.
2. Create the step-by-step Milestone 1 implementation plan and begin scaffolding.
