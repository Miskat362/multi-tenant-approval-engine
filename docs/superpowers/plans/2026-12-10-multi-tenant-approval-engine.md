# Multi-Tenant B2B Workflow & Approval Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Execute sequentially: verify each task before committing and moving to the next.

**Goal:** Build a production-grade Multi-Tenant B2B Expense & Procurement Workflow & Approval Engine demonstrating PostgreSQL `FORCE ROW LEVEL SECURITY`, dynamic RBAC, optimistic-locked sequential approval workflows, SHA-256 hash-chained audit logs, and a transactional outbox with BullMQ webhook delivery.

**Architecture:** `pnpm` workspace monorepo separating pure domain contracts (`packages/shared`), Drizzle ORM + SQL security migrations (`packages/db`), Fastify REST API (`apps/api`), BullMQ outbox/webhook worker (`apps/worker`), and Next.js App Router UI (`apps/web`). Every tenant-scoped DB query runs inside a transaction on non-superuser `app_runtime` with `SET LOCAL app.current_tenant_id`.

**Tech Stack:** TypeScript 5.x, Node.js 22+, `pnpm` workspaces, Next.js 15, Fastify 5, Drizzle ORM, PostgreSQL 16, Redis 7 + BullMQ 5, Tailwind CSS + shadcn/ui, Zod, Argon2, `jose`, Vitest.

**Spec:** [ARCHITECTURE.md](../../../ARCHITECTURE.md), [TECH_STACK.md](../../../TECH_STACK.md)

## Global Constraints
- `strict: true`, `noUncheckedIndexedAccess: true`, zero `any` types across all packages.
- All tenant-scoped DB queries must execute inside `withTenantTx(tenantId, fn)` via `app_runtime` (`NOSUPERUSER NOBYPASSRLS`).
- Fail-closed RLS policy on all 10 tenant tables: `NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`.
- `audit_logs` permits `SELECT, INSERT` only for `app_runtime` (`UPDATE, DELETE, TRUNCATE` revoked) and uses `pg_advisory_xact_lock` per tenant.
- Self-approval is strictly blocked (`actor_id !== requester_id`).
- Every state mutation checks `version = expectedVersion` (`409 Conflict` on mismatch) and writes `audit_logs` + `outbox_events` in the same DB transaction.
- Commit each verified task separately with Conventional Commits.

## Review Focus
1. **Unset `app.current_tenant_id` on pooled connections:** Queries outside `withTenantTx` or after `RESET` must fail closed (0 rows / rejected insert), never leak rows or throw unhandled GUC cast errors. Pin with integration test in Task 4.
2. **Concurrent approvals on the same request step:** Two approvers racing with `Promise.all` on the same `expectedVersion` must produce exactly one `200` and one `409 Conflict`, never double-advancing `current_step_order`. Pin with test in Task 8.
3. **Concurrent audit log appends within one tenant:** Parallel transactions must not fork `prev_hash` (`pg_advisory_xact_lock` serializes per-tenant chain heads). Pin with hash-chain test in Task 8/9.
4. **Cross-tenant role/policy references:** Submitting or creating a policy must never accept a `required_role_id` belonging to another tenant. Pin with guard + test in Task 7.
5. **Audit JSON canonicalization drift:** Key insertion order differences in `before_json`/`after_json` must not break `/audit/verify` hash recomputation. Pin with canonical serializer tests in Task 3.

---

### Task 1: Monorepo Workspace Scaffold & Tooling
**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.prettierrc`, `eslint.config.mjs`, `.env.example`, `docker-compose.yml`
- Create: `packages/shared/package.json`, `packages/shared/tsconfig.json`
- Create: `packages/db/package.json`, `packages/db/tsconfig.json`
- Create: `apps/api/package.json`, `apps/api/tsconfig.json`
- Create: `apps/worker/package.json`, `apps/worker/tsconfig.json`
- Create: `apps/web/package.json`, `apps/web/tsconfig.json`

- [x] **Step 1:** Create root workspace manifests, TypeScript base config (`strict`, `noUncheckedIndexedAccess`), ESLint/Prettier config, `.env.example`, and `docker-compose.yml` (Postgres 16 + Redis 7).
- [x] **Step 2:** Create package manifests and `tsconfig.json` for `packages/shared`, `packages/db`, `apps/api`, `apps/worker`, `apps/web`.
- [x] **Step 3:** Run `pnpm install` and verify workspace links resolve cleanly (`pnpm -r exec true`).
- [x] **Step 4:** Commit: `chore: scaffold pnpm monorepo, tooling, and docker compose`

---

### Task 2: `packages/shared` — Permissions Catalog, Zod Schemas, State Machine & Rule Evaluator
**Files:**
- Create: `packages/shared/src/permissions.ts`
- Create: `packages/shared/src/schemas.ts`
- Create: `packages/shared/src/state-machine.ts`
- Create: `packages/shared/src/rule-evaluator.ts`
- Create: `packages/shared/src/index.ts`
- Test: `packages/shared/test/state-machine.test.ts`, `packages/shared/test/rule-evaluator.test.ts`

**Interfaces:**
- Produces: `PERMISSIONS`, `Permission`, `RequestType`, `RequestStatus`, `StepStatus`, `PolicyCondition`, `PolicyStep`, `evaluateApprovalPolicy(policies, input)`, `canTransition(from, action)`, `resolveApprovalAction(currentStatus, currentStepOrder, totalSteps, decision)`.

- [x] **Step 1:** Write failing unit tests in `packages/shared/test/rule-evaluator.test.ts` and `packages/shared/test/state-machine.test.ts` covering priority matching, amount bounds (`minAmountCents`/`maxAmountCents`), department filtering, no-match returning `null`, valid/invalid transitions, and intermediate vs final step approval outcomes.
- [x] **Step 2:** Run `pnpm --filter @approval-engine/shared test` — Expected: FAIL (modules missing).
- [x] **Step 3:** Implement `permissions.ts`, `schemas.ts`, `state-machine.ts`, `rule-evaluator.ts`, and `index.ts`.
- [x] **Step 4:** Run `pnpm --filter @approval-engine/shared test && pnpm --filter @approval-engine/shared typecheck` — Expected: PASS.
- [x] **Step 5:** Commit: `feat(shared): add permissions catalog, zod schemas, state machine, and rule evaluator`

---

### Task 3: `packages/db` — Drizzle Schema, Canonical Audit Hash & Tenant Transaction Wrapper
**Files:**
- Create: `packages/db/src/schema.ts`
- Create: `packages/db/src/client.ts`
- Create: `packages/db/src/audit-hash.ts`
- Create: `packages/db/src/index.ts`
- Create: `packages/db/drizzle.config.ts`
- Test: `packages/db/test/audit-hash.test.ts`

**Interfaces:**
- Consumes: `packages/shared` types (`RequestType`, `RequestStatus`, `StepStatus`, `PolicyCondition`, `PolicyStep`).
- Produces: Drizzle tables (`users`, `organizations`, `roles`, `rolePermissions`, `tenantMemberships`, `approvalPolicies`, `approvalRequests`, `approvalSteps`, `auditLogs`, `outboxEvents`, `webhookEndpoints`, `webhookDeliveries`), `withTenantTx(tenantId, fn)`, `migratorDb`, `runtimeDb`, `canonicalJson(value)`, `computeAuditHash(input)`, `verifyAuditChain(rows)`.

- [x] **Step 1:** Write failing tests in `packages/db/test/audit-hash.test.ts` asserting deterministic `canonicalJson` regardless of key insertion order, SHA-256 hash chaining from genesis `'0'.repeat(64)`, and `verifyAuditChain` detecting modified payload or broken `prev_hash`.
- [x] **Step 2:** Run `pnpm --filter @approval-engine/db test` — Expected: FAIL.
- [x] **Step 3:** Implement `audit-hash.ts`, `schema.ts`, `client.ts`, `drizzle.config.ts`, `index.ts`.
- [x] **Step 4:** Run `pnpm --filter @approval-engine/db test && pnpm --filter @approval-engine/db typecheck` — Expected: PASS.
- [x] **Step 5:** Commit: `feat(db): add drizzle schema, tenant tx wrapper, and sha256 audit hash utilities`

---

### Task 4: `packages/db` — SQL Migrations (RLS, `app_runtime`, `REVOKE`, Outbox Claim) & Seed
**Files:**
- Create: `packages/db/drizzle/0000_initial_schema.sql`
- Create: `packages/db/drizzle/0001_rls_and_security.sql`
- Create: `packages/db/src/migrate.ts`
- Create: `packages/db/src/seed.ts`
- Test: `packages/db/test/rls-isolation.integration.test.ts`

**Interfaces:**
- Consumes: `packages/db` (`migratorDb`, `runtimeDb`, `withTenantTx`, schema tables).
- Produces: Idempotent migration runner, `seed()` creating 2 tenants (`Acme Corp`, `Globex Inc`), custom roles, policies, and demo users, plus DB-level RLS & audit immutability integration suite.

- [x] **Step 1:** Write `0000_initial_schema.sql` and `0001_rls_and_security.sql` (`app_runtime` role, `ENABLE/FORCE ROW LEVEL SECURITY` with `NULLIF`, `REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs`, `claim_pending_outbox_events` `SECURITY DEFINER`).
- [x] **Step 2:** Write `migrate.ts`, `seed.ts`, and `rls-isolation.integration.test.ts` (tests: unset `app.current_tenant_id` returns 0 rows & fails insert; Tenant A cannot read/write Tenant B rows; `app_runtime` cannot `UPDATE`/`DELETE` `audit_logs`).
- [x] **Step 3:** Run `pnpm --filter @approval-engine/db typecheck` (and run integration test if `DATABASE_URL` is available).
- [x] **Step 4:** Commit: `feat(db): add SQL RLS security migrations, multi-tenant seed, and isolation tests`

---

### Task 5: `apps/api` — Fastify Core, Argon2id Auth, JWT Cookies & Tenant Switching
**Files:**
- Create: `apps/api/src/env.ts`, `apps/api/src/lib/auth.ts`, `apps/api/src/lib/errors.ts`, `apps/api/src/plugins/auth.ts`, `apps/api/src/routes/auth.ts`, `apps/api/src/app.ts`, `apps/api/src/server.ts`
- Test: `apps/api/test/auth.test.ts`

- [x] **Step 1:** Write failing tests for password hashing/verification, JWT signing/verification, `/health`, and auth route validation (`/api/v1/auth/login`, `/register`, `/me`, `/switch-tenant`, `/logout`).
- [x] **Step 2:** Run `pnpm --filter @approval-engine/api test` — Expected: FAIL.
- [x] **Step 3:** Implement Fastify server, Zod error mapping, Argon2id + `jose` JWT helper, auth plugin, and auth routes.
- [x] **Step 4:** Run `pnpm --filter @approval-engine/api test && pnpm --filter @approval-engine/api typecheck` — Expected: PASS.
- [x] **Step 5:** Commit: `feat(api): add fastify server, argon2id jwt auth, and tenant switching`

---

### Task 6: `apps/api` — `withTenantContext`, `requirePermission` Guard & Dynamic RBAC (`roles`, `members`)
**Files:**
- Create: `apps/api/src/plugins/rbac.ts`, `apps/api/src/routes/roles.ts`, `apps/api/src/routes/members.ts`
- Modify: `apps/api/src/app.ts`
- Test: `apps/api/test/rbac.test.ts`

- [x] **Step 1:** Write failing tests verifying `requirePermission` blocks missing permissions (`403`), blocks suspended/missing tenant memberships (`403`), and validates custom role permission payloads.
- [x] **Step 2:** Run `pnpm --filter @approval-engine/api test` — Expected: FAIL.
- [x] **Step 3:** Implement `rbac.ts` (`runInTenantScope`, `requirePermission`), `roles.ts` (`GET/POST/PATCH/DELETE /api/v1/roles`), and `members.ts` (`GET/POST/PATCH /api/v1/members`).
- [x] **Step 4:** Run `pnpm --filter @approval-engine/api test && pnpm --filter @approval-engine/api typecheck` — Expected: PASS.
- [x] **Step 5:** Commit: `feat(api): add centralized rbac guards and custom roles/members endpoints`

---

### Task 7: `apps/api` — Approval Policy CRUD API (`approval_policies`)
**Files:**
- Create: `apps/api/src/routes/policies.ts`
- Modify: `apps/api/src/app.ts`
- Test: `apps/api/test/policies.test.ts`

- [x] **Step 1:** Write failing tests validating policy step ordering, `minAmountCents <= maxAmountCents`, role existence within tenant (rejecting foreign role IDs), and `policy:manage` enforcement.
- [x] **Step 2:** Run `pnpm --filter @approval-engine/api test` — Expected: FAIL.
- [x] **Step 3:** Implement `policies.ts` (`GET/POST/PATCH/DELETE /api/v1/policies`) with `audit_logs` writes on mutations.
- [x] **Step 4:** Run `pnpm --filter @approval-engine/api test && pnpm --filter @approval-engine/api typecheck` — Expected: PASS.
- [x] **Step 5:** Commit: `feat(api): add approval policies crud with tenant role validation`

---

### Task 8: `apps/api` — Request State Machine, Optimistic Locking & Same-Tx Audit/Outbox Writer
**Files:**
- Create: `apps/api/src/services/audit.service.ts`
- Create: `apps/api/src/services/request.service.ts`
- Create: `apps/api/src/routes/requests.ts`
- Modify: `apps/api/src/app.ts`
- Test: `apps/api/test/request-state-machine.test.ts`

- [x] **Step 1:** Write failing tests covering: draft creation, submit snapshotting steps, self-approval rejection (`403`), wrong-role approval rejection (`403`), sequential multi-step approval to `APPROVED`, rejection skipping remaining steps, and `409 Conflict` on stale `expectedVersion` (including concurrent `Promise.all` approval race check).
- [x] **Step 2:** Run `pnpm --filter @approval-engine/api test` — Expected: FAIL.
- [x] **Step 3:** Implement `audit.service.ts` (using `pg_advisory_xact_lock` + `computeAuditHash`), `request.service.ts` (optimistic locking + step snapshotting + `outbox_events` insertion), and `requests.ts`.
- [x] **Step 4:** Run `pnpm --filter @approval-engine/api test && pnpm --filter @approval-engine/api typecheck` — Expected: PASS.
- [x] **Step 5:** Commit: `feat(api): add approval state machine, optimistic locking, and audit/outbox writes`

---

### Task 9: `apps/api` — Audit Log Viewer & SHA-256 Chain Integrity Verifier
**Files:**
- Create: `apps/api/src/routes/audit.ts`
- Modify: `apps/api/src/app.ts`
- Test: `apps/api/test/audit-verify.test.ts`

- [x] **Step 1:** Write failing tests for `GET /api/v1/audit` (paginated, `audit:read` protected) and `GET /api/v1/audit/verify` (valid chain vs tampered chain detection).
- [x] **Step 2:** Run `pnpm --filter @approval-engine/api test` — Expected: FAIL.
- [x] **Step 3:** Implement `audit.ts`.
- [x] **Step 4:** Run `pnpm --filter @approval-engine/api test && pnpm --filter @approval-engine/api typecheck` — Expected: PASS.
- [x] **Step 5:** Commit: `feat(api): add audit log endpoint and sha256 chain verifier`

---

### Task 10: `apps/api` + `apps/worker` — Webhook Endpoints API, Outbox Poller & BullMQ Dispatcher
**Files:**
- Create: `apps/api/src/routes/webhooks.ts`
- Create: `apps/worker/src/env.ts`, `apps/worker/src/signing.ts`, `apps/worker/src/outbox-poller.ts`, `apps/worker/src/webhook-worker.ts`, `apps/worker/src/index.ts`
- Modify: `apps/api/src/app.ts`
- Test: `apps/worker/test/signing.test.ts`, `apps/worker/test/webhook-worker.test.ts`

- [x] **Step 1:** Write failing tests for `signWebhookPayload()` / signature format (`t=<ts>,v1=<hex>`) and webhook dispatch handling (2xx marks `DISPATCHED`, 5xx throws to trigger BullMQ retry and logs `webhook_deliveries`).
- [x] **Step 2:** Run `pnpm --filter @approval-engine/worker test` — Expected: FAIL.
- [x] **Step 3:** Implement `webhooks.ts` (`GET/POST/DELETE /api/v1/webhooks` + `GET /api/v1/webhooks/deliveries`), `signing.ts`, `outbox-poller.ts`, `webhook-worker.ts`, `index.ts`.
- [x] **Step 4:** Run `pnpm --filter @approval-engine/worker test && pnpm --filter @approval-engine/worker typecheck && pnpm --filter @approval-engine/api typecheck` — Expected: PASS.
- [x] **Step 5:** Commit: `feat(worker): add webhook endpoints api, outbox poller, and bullmq dispatcher`

---

### Task 11: `apps/web` — Next.js App Shell, Tailwind/shadcn Setup, Auth & Demo Persona Switcher
**Files:**
- Create: `apps/web/next.config.ts`, `apps/web/src/app/layout.tsx`, `apps/web/src/app/globals.css`, `apps/web/src/lib/api.ts`, `apps/web/src/components/ui/*`, `apps/web/src/components/app-shell.tsx`, `apps/web/src/components/tenant-switcher.tsx`, `apps/web/src/app/login/page.tsx`, `apps/web/src/app/page.tsx`

- [x] **Step 1:** Set up Next.js App Router, Tailwind CSS, reusable shadcn-style UI primitives (`Button`, `Card`, `Badge`, `Dialog`, `Input`, `Select`, `Table`), typed API client (`api.ts`), login page (including 1-click seeded demo logins), and top-bar Tenant/Persona Switcher.
- [x] **Step 2:** Run `pnpm --filter @approval-engine/web typecheck && pnpm --filter @approval-engine/web build` — Expected: PASS.
- [x] **Step 3:** Commit: `feat(web): add next.js app shell, auth flow, and tenant/persona switcher`

---

### Task 12: `apps/web` — Feature Consoles (Requests/Approvals, Roles/Policies, Audit Verifier & Webhooks)
**Files:**
- Create: `apps/web/src/app/requests/page.tsx`, `apps/web/src/app/requests/[id]/page.tsx`
- Create: `apps/web/src/app/admin/roles/page.tsx`, `apps/web/src/app/admin/policies/page.tsx`
- Create: `apps/web/src/app/audit/page.tsx`, `apps/web/src/app/webhooks/page.tsx`

- [x] **Step 1:** Build Request Queue + New Request modal + Detail page with step timeline, approve/reject/cancel actions, and optimistic locking `409` conflict alert — verify typecheck + build — Commit `feat(web): add approval requests queue, creation modal, and stepper detail view`.
- [x] **Step 2:** Build Custom Roles permission matrix & Approval Policy rule builder — verify typecheck + build — Commit `feat(web): add custom roles and approval policy management consoles`.
- [x] **Step 3:** Build Audit Log table + 1-click SHA-256 Chain Verifier + Webhook Endpoint/Delivery inspector — verify typecheck + build — Commit `feat(web): add audit chain verifier and webhook delivery inspector`.

---

### Task 13: Documentation, Final Verification & Progress Finalization
**Files:**
- Create: `README.md`
- Modify: `PROGRESS.md`

- [x] **Step 1:** Write `README.md` covering architecture highlights, local Docker Compose setup, Neon + Redis Cloud deployment instructions, and test verification commands.
- [x] **Step 2:** Run full workspace verification (`pnpm -r typecheck`, `pnpm -r test`, `pnpm --filter @approval-engine/web build`) and confirm zero errors.
- [x] **Step 3:** Update `PROGRESS.md` and commit: `docs: add README and finalize milestone progress`.
