# Architecture Specification

## 1. System Overview & Monorepo Boundaries

```mermaid
flowchart LR
    Web["apps/web (Next.js)"] -->|HTTP + Cookie/Bearer JWT| API["apps/api (Fastify)"]
    API -->|withTenantTx via app_runtime| PG[("PostgreSQL 16\n(FORCE RLS)")]
    API -.->|Same DB Tx| Outbox[("outbox_events")]
    Worker["apps/worker (BullMQ)"] -->|SECURITY DEFINER leased claim| Outbox
    Worker <-->|Per-endpoint jobs & retries| Redis[("Redis 7")]
    Worker -->|HMAC-SHA256 POST, pinned public IP| Webhook["Tenant Webhook Endpoints"]
    Worker -->|withTenantTx snapshot/finalize| Targets[("webhook_delivery_targets")]
    Worker -->|withTenantTx attempt logs| Deliveries[("webhook_deliveries")]
    Targets -.->|composite tenant FKs| Outbox
```

### Package Responsibilities
- **`packages/shared`**: Browser-safe TypeScript main entry (`@approval-engine/shared`, zero `node:*` imports) housing the `PERMISSIONS` catalog, Zod request/response DTOs, state machine transition definitions, deterministic approval rule evaluator, and webhook URL/IP validation. Node-only cryptographic secret helpers are isolated behind the `@approval-engine/shared/server` subpath, which `apps/web` must not import (enforced by ESLint).
- **`packages/db`**: Drizzle schema, SQL migrations `0000`–`0006`, dual Postgres pools (bootstrap/owner connection from `DATABASE_MIGRATOR_URL` for migrations/seeds; `app_runtime` for API/worker runtime), `withTenantTx(tenantId, fn)`, and canonical SHA-256 audit hash utilities.
- **`apps/api`**: Fastify HTTP server handling auth, JWT/cookie sessions, centralized RBAC guards, domain endpoints, and `/audit/verify`.
- **`apps/worker`**: Outbox poller with a 5-minute lease reclaim and per-endpoint BullMQ fan-out, scheduled audit checkpoints, and SSRF-safe signed tenant webhook delivery with status-aware retries (`Retry-After` honored), secret decryption right before signing, and idempotency keys. The `OUTBOX_LEASE_MS` default (300s) is justified as `5 attempts × 5s timeout + 4 retry gaps × 60s capped Retry-After = 25s + 240s = 265s`, leaving a `300s − 265s = 35s` margin; fixed backoff (`2s + 4s + 8s + 16s = 30s`, with the configured 32s entry unused at 5 attempts) applies only when `Retry-After` is absent and is replaced by `Retry-After`, not added to it.
- **`apps/web`**: Next.js App Router UI consuming `/api/v1/*` with a 1-click demo tenant/persona switcher.

---

## 2. Multi-Tenant Isolation & PostgreSQL RLS Design

### 2.1 Database Role Separation
PostgreSQL `SUPERUSER` and `BYPASSRLS` roles bypass Row-Level Security even when `FORCE ROW LEVEL SECURITY` is enabled. Migrations are applied with `pnpm db:migrate` through the bootstrap/owner connection (`DATABASE_MIGRATOR_URL`; local/CI `postgres`, cloud Neon owner), which owns the schema objects and provisions two non-privileged login roles:
1. **`app_migrator`** (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`): granted schema `USAGE, CREATE` and column-level `SELECT (id, email, password_hash, full_name)` on `users`; explicitly owns the `get_user_credentials_by_email` `SECURITY DEFINER` function. It is not used as the API/worker runtime connection.
2. **`app_runtime`** (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`): used by `apps/api` and `apps/worker` at runtime. Granted `SELECT, INSERT, UPDATE, DELETE` on domain tables subject to these restrictions: `audit_logs` and `audit_checkpoints` are append-only (`SELECT, INSERT` only; `UPDATE`, `DELETE`, `TRUNCATE` revoked), `webhook_delivery_targets` is `SELECT, INSERT, UPDATE` only (no `DELETE`), and direct table `SELECT` on `users` is revoked and re-granted only at column level as `(id, email, full_name, created_at)` so `password_hash` is not directly readable by runtime queries.

### 2.2 Global vs. Tenant-Scoped Tables
- **Global (outside tenant RLS):**
  - `users` — global user identities (`id`, `email`, `password_hash`, `full_name`, `created_at`); `app_runtime` can select only `(id, email, full_name, created_at)` and login reads credentials through `get_user_credentials_by_email`
  - `organizations` — tenant registry (`id`, `name`, `slug`, `created_at`)
  *(Accessed via narrow auth/org-lookup queries; users never see other tenants' memberships or domain data.)*
- **Tenant-Scoped (`ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`), 12 tables:**
  - `roles`
  - `role_permissions`
  - `tenant_memberships`
  - `approval_policies`
  - `approval_requests`
  - `approval_steps`
  - `audit_logs`
  - `audit_checkpoints`
  - `outbox_events`
  - `webhook_endpoints`
  - `webhook_delivery_targets`
  - `webhook_deliveries`

### 2.3 Transaction-Scoped Context (`withTenantTx`)
All tenant-scoped reads and writes must execute through `withTenantTx(tenantId, callback)` on the `app_runtime` pool:

```sql
BEGIN;
SELECT set_config('app.current_tenant_id', $1::text, true);
-- All queries in this callback share the same connection & local GUC
COMMIT;
```

Setting `is_local = true` binds `app.current_tenant_id` strictly to the current transaction, preventing tenant leakage across pooled connections.

### 2.4 RLS Policy Definition (Fail-Closed)
Applied identically to every tenant-scoped table:

```sql
ALTER TABLE <table_name> ENABLE ROW LEVEL SECURITY;
ALTER TABLE <table_name> FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON <table_name>
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
```

Using `NULLIF(..., '')::uuid` ensures that if `app.current_tenant_id` is unset or empty, the expression evaluates to `NULL`, causing all `SELECT`s to return 0 rows and all `INSERT`/`UPDATE`/`DELETE` statements to fail closed with a Postgres RLS violation.

### 2.5 Cross-Tenant Functions (`SECURITY DEFINER`)
Three narrow `SECURITY DEFINER` functions (`SET search_path = public`, `REVOKE ALL FROM PUBLIC`, `EXECUTE` granted only to `app_runtime`; `get_user_credentials_by_email` is explicitly owned by `app_migrator`, while the migration-created outbox/tenant functions are owned by the migration bootstrap role) handle the legitimate cross-tenant operations without giving `app_runtime` `BYPASSRLS`:
1. `claim_pending_outbox_events(batch_size INT DEFAULT 50, lease_ms INT DEFAULT 300000)` — atomically claims due `PENDING` outbox rows and stale `ENQUEUED` rows whose `claimed_at` is older than `lease_ms` (default 5-minute lease), using `FOR UPDATE SKIP LOCKED`, marks them `ENQUEUED` with `claimed_at = NOW()`, and returns them to `apps/worker`; webhook endpoint snapshotting, target finalization, and `webhook_deliveries` inserts still run inside `withTenantTx(event.tenant_id)`.
2. `get_user_tenants(p_user_id UUID)` — returns the caller's own `(tenant_id, organization_name, organization_slug, role_id, role_name, department, status)` rows for `/auth/login`, `/auth/me`, and `/auth/switch-tenant`; it has no database-level authenticated identity, so callers must pass the authenticated user's own id.
3. `get_user_credentials_by_email(p_email TEXT)` — returns `(id, password_hash, full_name)` for `/auth/login` only, because `app_runtime` has no direct `SELECT` privilege on `users.password_hash`.

---

## 3. Database Schema

The schema is built by seven SQL-first migrations (`packages/db/drizzle/0000_initial_schema.sql` through `0006_outbox_lease_and_delivery_targets.sql`). In the table bullets below, foreign keys are shown by their logical target; `0004_tenant_integrity_and_user_credentials.sql` and `0006_outbox_lease_and_delivery_targets.sql` replace tenant-scoped references with composite `(tenant_id, ...)` foreign keys backed by `UNIQUE (tenant_id, id)` targets on `roles`, `approval_policies`, `approval_requests`, `webhook_endpoints`, and `outbox_events`. `approval_requests.policy_id` keeps `MATCH SIMPLE ON DELETE SET NULL (policy_id)` so nullable policy clears on deletion.

### Identity & Tenancy
- **`users`**: `id (uuid PK)`, `email (text UNIQUE)`, `password_hash (text)`, `full_name (text)`, `created_at (timestamptz)`
  - Column grants: `app_runtime` `SELECT (id, email, full_name, created_at)` only; `app_migrator` `SELECT (id, email, password_hash, full_name)`.
- **`organizations`**: `id (uuid PK)`, `name (text)`, `slug (text UNIQUE)`, `created_at (timestamptz)`

### Dynamic RBAC (Tenant-Scoped)
- **`roles`**: `id (uuid PK)`, `tenant_id (uuid FK -> organizations)`, `name (text)`, `description (text)`, `is_system (boolean)`, `created_at (timestamptz)`
  - Unique: `(tenant_id, name)`
- **`role_permissions`**: `id (uuid PK)`, `tenant_id (uuid)`, `role_id (uuid FK -> roles ON DELETE CASCADE)`, `permission (text)`
  - Unique: `(tenant_id, role_id, permission)`
- **`tenant_memberships`**: `id (uuid PK)`, `tenant_id (uuid FK -> organizations)`, `user_id (uuid FK -> users)`, `role_id (uuid FK -> roles)`, `department (text)`, `status (text: 'ACTIVE' | 'SUSPENDED')`, `created_at (timestamptz)`
  - Unique: `(tenant_id, user_id)`

### Approval Rules & Requests (Tenant-Scoped)
- **`approval_policies`**: `id (uuid PK)`, `tenant_id (uuid)`, `name (text)`, `request_type (text: 'EXPENSE' | 'PROCUREMENT')`, `priority (int)`, `conditions_json (jsonb)`, `steps_json (jsonb)`, `is_active (boolean)`, `created_at (timestamptz)`, `updated_at (timestamptz)`
  - Index: `(tenant_id, request_type, is_active, priority)`
- **`approval_requests`**: `id (uuid PK)`, `tenant_id (uuid)`, `requester_id (uuid FK -> users)`, `request_type (text: 'EXPENSE' | 'PROCUREMENT')`, `title (text)`, `description (text)`, `department (text)`, `category (text)`, `amount_cents (bigint)`, `currency (char(3))`, `metadata_json (jsonb)`, `status (text)`, `current_step_order (int NULL)`, `version (int NOT NULL DEFAULT 1)`, `policy_id (uuid NULL FK -> approval_policies)`, `submitted_at (timestamptz NULL)`, `resolved_at (timestamptz NULL)`, `created_at (timestamptz)`, `updated_at (timestamptz)`
  - Index: `(tenant_id, status, created_at DESC)`
- **`approval_steps`**: `id (uuid PK)`, `tenant_id (uuid)`, `request_id (uuid FK -> approval_requests ON DELETE CASCADE)`, `step_order (int)`, `required_role_id (uuid FK -> roles)`, `required_role_name (text)`, `status (text: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SKIPPED')`, `acted_by_id (uuid NULL FK -> users)`, `comment (text NULL)`, `acted_at (timestamptz NULL)`
  - Unique: `(tenant_id, request_id, step_order)`

### Tamper-Evident Audit Log (Tenant-Scoped, Append-Only)
- **`audit_logs`**: `id (uuid PK)`, `tenant_id (uuid)`, `seq (bigint NOT NULL)`, `actor_id (uuid NULL FK -> users)`, `actor_ip (text NULL)`, `action (text)`, `entity_type (text)`, `entity_id (uuid)`, `before_json (jsonb NULL)`, `after_json (jsonb NULL)`, `prev_hash (char(64) NOT NULL)`, `current_hash (char(64) NOT NULL)`, `created_at (timestamptz NOT NULL)`
  - Unique: `(tenant_id, seq)`
  - Permissions on `app_runtime`: `SELECT, INSERT` only (`REVOKE UPDATE, DELETE, TRUNCATE`)
- **`audit_checkpoints`**: `id (uuid PK)`, `tenant_id (uuid NOT NULL FK -> organizations)`, `seq (bigint NOT NULL)`, `head_hash (char(64) NOT NULL)`, `hmac (char(64) NOT NULL)`, `created_at (timestamptz NOT NULL)`
  - Unique: `(tenant_id, seq)`, FORCE RLS tenant isolation, `app_runtime` `SELECT, INSERT` only

### Transactional Outbox & Webhooks (Tenant-Scoped)
- **`outbox_events`**: `id (uuid PK)`, `tenant_id (uuid)`, `aggregate_type (text)`, `aggregate_id (uuid)`, `event_type (text)`, `payload_json (jsonb)`, `idempotency_key (text)`, `status (text: 'PENDING' | 'ENQUEUED' | 'DISPATCHED' | 'FAILED')`, `attempts (int DEFAULT 0)`, `next_attempt_at (timestamptz)`, `claimed_at (timestamptz NULL)`, `last_error (text NULL)`, `created_at (timestamptz)`, `processed_at (timestamptz NULL)`
  - Unique: `(tenant_id, idempotency_key)`
  - Indexes: `(status, next_attempt_at)` for relay polling; `(status, claimed_at)` for lease reclaim
- **`webhook_endpoints`**: `id (uuid PK)`, `tenant_id (uuid)`, `url (text)`, `secret (text, AES-256-GCM v1 envelope)`, `subscribed_events (text[])`, `is_active (boolean)`, `created_at (timestamptz)`
- **`webhook_delivery_targets`**: `id (uuid PK)`, `tenant_id (uuid)`, `outbox_event_id (uuid)`, `endpoint_id (uuid)`, `status (text: 'PENDING' | 'SUCCEEDED' | 'FAILED')`, `last_error (text NULL)`, `created_at (timestamptz)`, `updated_at (timestamptz)`
  - Unique: `(tenant_id, outbox_event_id, endpoint_id)` — idempotent fan-out snapshot
  - Composite tenant FKs: `(tenant_id, outbox_event_id) -> outbox_events`, `(tenant_id, endpoint_id) -> webhook_endpoints`
  - Permissions on `app_runtime`: `SELECT, INSERT, UPDATE` only
- **`webhook_deliveries`**: `id (uuid PK)`, `tenant_id (uuid)`, `outbox_event_id (uuid FK -> outbox_events)`, `endpoint_id (uuid FK -> webhook_endpoints)`, `idempotency_key (text)`, `attempt (int)`, `http_status (int NULL)`, `response_body (text NULL, truncated to 2 KB)`, `error_message (text NULL)`, `delivered_at (timestamptz)`

---

## 4. Dynamic RBAC & Centralized Guards

### 4.1 Authentication, Session Cookies, CSRF, Rate Limiting & JWT Hygiene
- **Passwords & login enumeration:** Passwords are hashed with Argon2id; `/auth/login` reads the hash via `get_user_credentials_by_email` because `app_runtime` has no direct `SELECT` on `users.password_hash`. `POST /api/v1/auth/login` returns the same generic `401 ERR_INVALID_CREDENTIALS` (`Invalid email or password`) for unknown email, wrong password, missing/suspended membership, and a requested tenant without active membership. Unknown-email and missing/suspended-membership failures perform exactly one dummy Argon2 verify against a startup-generated hash created with the same `hashPassword` function/parameters from a random value, so response timing does not reveal account existence. `POST /api/v1/auth/register` still reveals email existence via `409 ERR_EMAIL_EXISTS`; this is an accepted trade-off mitigated by the strict 5 req/min per IP+email and 30 req/min per IP limits on registration.
- **Cookies:** Access JWTs are stored in `approval_access_token` with `HttpOnly`, `Path=/`, `SameSite` from `COOKIE_SAMESITE` (`lax|strict|none`, default `lax`), and `Secure` from `COOKIE_SECURE` (default `true` when `NODE_ENV=production`). `COOKIE_SAMESITE=none` refuses startup unless `COOKIE_SECURE=true`. Logout clears the cookie with the same attributes.
- **CORS & CSRF:** CORS allows credentials only for the single exact `WEB_ORIGIN` (validated at startup as one `http(s)` origin with no path; never `*` or request-reflected). A single `onRequest` hook enforces CSRF on unsafe methods (`POST/PUT/PATCH/DELETE`) for cookie-authenticated requests and for `/auth/login` + `/auth/register`: `Origin` must equal `WEB_ORIGIN`, otherwise `Referer` origin is used, otherwise `403 ERR_CSRF`. Bearer-token requests are exempt only after the Bearer JWT verifies, so an invalid Bearer header alongside a cookie still requires an Origin/Referer match; comparison uses exact parsed origins (rejecting `Origin: null` and host-prefix lookalikes). Safe methods (`GET/HEAD/OPTIONS`) are never blocked and all GET routes are read-only (health checks, list/read endpoints, `/auth/me`, `/audit/verify`), so no GET route mutates state.
- **Rate limiting:** `@fastify/rate-limit` applies a 300 req/min global limit. `/auth/login` and `/auth/register` have two additional limits: 5 req/min keyed by client IP + lowercased `request.body.email` (fallback IP-only when email is absent) running at `preHandler` so the parsed body is available, plus a looser IP-only limit of 30 req/min (`AUTH_IP_RATE_LIMIT_MAX`, default 30) that stops rotating-email password spraying. Both return `429 ERR_RATE_LIMITED` with `Retry-After`. `TRUST_PROXY` accepts `false`, a positive hop count, or a comma-separated CIDR/IP list (bare `true` is rejected); set the hop count (recommended `1` on Render) so only the proxy-appended `X-Forwarded-For` hop is trusted and client-supplied spoofing is ignored.
- **JWT hygiene:** Verification pins `HS256`, requires `exp`, and validates `iss`/`aud` from `JWT_ISSUER`/`JWT_AUDIENCE` (defaults `aegisflow-api` / `aegisflow-web`). `JWT_SECRET` must be at least 32 bytes at startup. Tokens expire in 8 hours by default (`JWT_EXPIRES_IN`, env-configurable) and the cookie `Max-Age` follows the same duration.
- **Token revocation trade-off:** There is no JWT revocation list or refresh-token flow. Access tokens remain valid until expiry (default 8h). However, every protected request reloads the caller's `tenant_memberships` status and `role_permissions` inside `withTenantTx` (and `/auth/me` recomputes memberships/permissions), so suspending a membership or changing a role takes effect immediately on the next request. If immediate revocation before token expiry is required, add a token-version/denylist check or shorten `JWT_EXPIRES_IN` further.

### 4.2 Typed Permission Catalog (`packages/shared`)
- Expenses: `expense:create`, `expense:read_own`, `expense:read_all`, `expense:approve`, `expense:cancel`
- Procurement: `procurement:create`, `procurement:read_own`, `procurement:read_all`, `procurement:approve`, `procurement:cancel`
- Administration: `policy:manage`, `role:manage`, `member:manage`, `audit:read`, `webhook:manage`

### 4.3 Fastify Guard Pipeline
1. **`makeAuthenticateHook` (`authenticate`):** Verifies JWT (HTTP-only cookie or `Authorization: Bearer`) and attaches `{ userId, activeTenantId }` to `request.auth`.
2. **`makeTenantExecutor` (`withAuthorizedTenantTx`):** Opens `withTenantTx(activeTenantId)` and loads the caller's active `tenant_memberships` + `role_permissions` via `loadTenantContextFromTx`. Suspended or missing memberships fail with `403 Forbidden`.
3. **`checkPermissionSet(ctx, required, mode)`:** Checks `ctx.permissions` (`'all'` or `'any'`) before executing route logic inside the same RLS transaction; returns `403 Forbidden` with structured error code `ERR_FORBIDDEN`.

---

## 5. Approval State Machine & Concurrency Control

### 5.1 State Transitions

```mermaid
stateDiagram-v2
    [*] --> DRAFT: create
    DRAFT --> PENDING_APPROVAL: submit (snapshots approval_steps)
    DRAFT --> CANCELLED: cancel (requester)
    PENDING_APPROVAL --> PENDING_APPROVAL: approve_step (more steps remain)
    PENDING_APPROVAL --> APPROVED: approve_step (final step)
    PENDING_APPROVAL --> REJECTED: reject_step (any active step)
    PENDING_APPROVAL --> CANCELLED: cancel (requester)
```

| From State | Action | Guards & Invariants | To State | Side Effects (Same Tx) |
|---|---|---|---|---|
| *(new)* | `create` | Holds `expense:create` or `procurement:create` | `DRAFT` | `audit_logs` insert |
| `DRAFT` | `submit` | Actor is requester; matches an active `approval_policy`; `version` matches | `PENDING_APPROVAL` | Snapshots `approval_steps`; `step_order = 1`; `audit_logs` + `outbox_events` (`request.submitted`) |
| `DRAFT` / `PENDING_APPROVAL` | `cancel` | Actor is requester (or holds `*:cancel`); `version` matches | `CANCELLED` | Marks pending steps `SKIPPED`; `audit_logs` + `outbox_events` (`request.cancelled`) |
| `PENDING_APPROVAL` | `approve_step` | Holds `*:approve`; `actor_id !== requester_id`; caller's `role_id == currentStep.required_role_id`; `version` matches | `PENDING_APPROVAL` *(if next step)* or `APPROVED` *(if last step)* | Updates current step `APPROVED`; advances `current_step_order` or sets `resolved_at`; `audit_logs` + `outbox_events` (`request.step_approved` / `request.approved`) |
| `PENDING_APPROVAL` | `reject_step` | Same approval guards as `approve_step`; reason required; `version` matches | `REJECTED` | Updates current step `REJECTED`, remaining steps `SKIPPED`; sets `resolved_at`; `audit_logs` + `outbox_events` (`request.rejected`) |

### 5.2 Deterministic Policy Rule Evaluator
Policies are stored with `conditions_json`:
```json
{
  "minAmountCents": 100000,
  "maxAmountCents": 5000000,
  "departments": ["Engineering", "Operations"]
}
```
And `steps_json`:
```json
[
  { "stepOrder": 1, "roleId": "<team-lead-role-uuid>" },
  { "stepOrder": 2, "roleId": "<finance-role-uuid>" },
  { "stepOrder": 3, "roleId": "<director-role-uuid>" }
]
```
Upon `submit`, active policies matching `request_type` are sorted by `priority ASC` and evaluated deterministically in TypeScript (`packages/shared`). The first matching policy's steps are copied into `approval_steps` rows so later policy edits never alter in-flight requests.

### 5.3 Optimistic Locking
All state-mutating endpoints require `expectedVersion` in the request payload and perform:
```sql
UPDATE approval_requests
SET status = $newStatus, current_step_order = $nextStep, version = version + 1, updated_at = NOW()
WHERE id = $requestId AND version = $expectedVersion
RETURNING *;
```
If 0 rows are returned (because another concurrent actor modified the request first), the transaction rolls back and the API returns `409 Conflict` (`ERR_CONCURRENT_MODIFICATION`).

---

## 6. Tamper-Evident Audit Log (SHA-256 Hash Chaining)

Every state change, role/permission change, policy edit, or webhook config mutation writes an `audit_logs` row inside the **same database transaction**:
1. Acquire a per-tenant transaction advisory lock to serialize chain appends without blocking other tenants:
   `SELECT pg_advisory_xact_lock(hashtext('audit:' || $tenantId::text));`
2. Query the latest row for the tenant (`ORDER BY seq DESC LIMIT 1`). If none exists, `seq = 1` and `prev_hash = '0'.repeat(64)`.
3. Generate `created_at` in JavaScript and insert it explicitly. Compute SHA-256 over:
   `canonicalJson([prev_hash, tenant_id, String(seq), actor_id ?? null, actor_ip ?? null, action, entity_type, entity_id, before_json ?? null, after_json ?? null, created_at.toISOString()])`
4. Insert row into `audit_logs`.
5. The worker periodically snapshots the chain head into `audit_checkpoints` (every `AUDIT_CHECKPOINT_INTERVAL_MS`, default `60000`) with `hmac = HMAC-SHA256(AUDIT_CHECKPOINT_KEY, canonicalJson([tenant_id, String(seq), head_hash]))`. The HMAC key is required at API and worker startup (min 32 bytes). The checkpoint interval bounds the tamper-detection window for unsigned tail rows, and `AUDIT_CHECKPOINT_KEY` has no rotation mechanism; keep the key outside the database and shorten the interval if tighter detection is required.
6. `GET /api/v1/audit/verify` streams all tenant audit rows ordered by `seq ASC`, recomputes every `current_hash`, verifies `row[i].prev_hash === row[i-1].current_hash`, validates checkpoints (HMAC via `timingSafeEqual`, recomputed head at `checkpoint.seq`, tail truncation), and reports `{ valid: true, totalRecords, lastCheckpointSeq }` or `{ valid: false, brokenAtSeq?, reason }` with reasons `CHAIN_BROKEN`, `CHECKPOINT_HMAC_INVALID`, `CHECKPOINT_MISMATCH`, or `TAIL_TRUNCATED`.

---

## 7. Transactional Outbox & BullMQ Webhook Delivery

1. **Outbox Insert:** State transitions insert an `outbox_events` row with `aggregate_type = 'approval_request'` and `idempotency_key = "approval_request:${aggregateId}:${eventType}:v${version}"` in the same ACID transaction as the state change. Ordering is not guaranteed across events; receivers should dedupe on the idempotency key and order by aggregate/version when needed.
2. **Leased Relay Poller (`apps/worker`):**
   - Calls `claim_pending_outbox_events(batch_size, lease_ms)` every `OUTBOX_POLL_INTERVAL_MS` (default `1000ms`) with `OUTBOX_LEASE_MS` (default `300000ms` = 300s). Exact lease justification: worst-case retry lifetime = `5 attempts × 5s timeout + 4 retry gaps × 60s capped Retry-After = 25s + 240s = 265s`; lease margin = `300s − 265s = 35s`. `Retry-After` replaces the backoff delay rather than adding to it; fixed backoff `[2s, 4s, 8s, 16s, 32s]` is used only when `Retry-After` is absent, only four gaps occur with 5 attempts (effective sum `2s + 4s + 8s + 16s = 30s`; the 32s entry is unused), so `265s` is the worst case. It claims due `PENDING` events and stale `ENQUEUED` events whose lease expired, using `FOR UPDATE SKIP LOCKED` so concurrent pollers never claim the same row.
   - Snapshots the active subscribed endpoint set into `webhook_delivery_targets` inside `withTenantTx(event.tenant_id)` (idempotent via unique `(tenant_id, outbox_event_id, endpoint_id)`). Target rows are the smallest durable record of the fan-out snapshot and per-endpoint final state; zero subscribed endpoints marks the outbox row `DISPATCHED` immediately.
   - On every claim/re-claim, enqueues BullMQ jobs only for targets whose status is still `PENDING`, so `SUCCEEDED`/`FAILED` endpoints are never re-enqueued even if their completed BullMQ job was removed from Redis. If all snapshotted targets are already final, the outbox row is finalized on re-claim without any HTTP call.
   - Uses a single deterministic BullMQ-safe job id per `(event, endpoint)`: `jobId = ${event.id}_${endpoint.id}`.
3. **BullMQ Consumer (`webhook-dispatch`):**
   - Re-reads the target row (and its endpoint) inside `withTenantTx` before sending; exits without an HTTP call if the target is no longer `PENDING`, preventing duplicate in-flight jobs from re-delivering. Final-state targets are skipped so a successful endpoint is never re-delivered when another endpoint fails.
   - **Registration validation (advisory):** `CreateWebhookEndpointSchema` requires HTTPS, rejects userinfo and fragments, rejects `localhost`/`.localhost`/`.local`/`.internal` hostnames, and requires literal-IP hostnames to pass `isPublicIp`. The classifier rejects loopback, private, CGNAT, link-local/metadata, multicast/reserved/broadcast IPv4, special IPv6 ranges (`::`, `::1`, `fe80::/10`, `fc00::/7`, `ff00::/8`), embedded IPv4 forms (mapped, compatible, NAT64, 6to4, Teredo), and non-canonical/weird IPv4 encodings. Explicit/non-standard ports are allowed.
   - **Dispatch-time authoritative SSRF protection:** validates the URL again, resolves hostnames with `dns.lookup(host, { all: true })`, rejects the destination if **any** resolved address is non-public, and connects only to the validated addresses via a custom socket `lookup` pinned to those answers while preserving the original hostname for SNI, `Host`, and certificate validation. This blocks DNS rebinding between validation and connect.
   - Signs body with `X-Webhook-Signature: t=${unixTs},v1=${hmacSha256(secret, "${unixTs}.${rawBody}")}` and sends `X-Idempotency-Key: ${event.idempotency_key}`. The exported `verifyWebhookSignature` helper (`apps/worker/src/signing.ts`) enforces a 300-second timestamp tolerance and timing-safe comparison for receivers/tests.
   - Uses a 5s timeout, does not follow redirects (any `3xx` is a final failure with a clear `error_message`), and stops reading response bodies at the 2 KB cap.
   - Retries network/DNS errors, timeouts, `408`, `429` (honoring `Retry-After`, capped at `60s`), and `>= 500` up to 5 attempts with exponential backoff (`2s, 4s, 8s, 16s, 32s`; only the first four delays are consumed across 4 retry gaps, and a `Retry-After` value replaces the backoff delay); other `4xx`, redirects, blocked destinations, and undecryptable secrets fail immediately.
   - Logs every attempt in `webhook_deliveries` (`attempt`, `http_status`, truncated `response_body` max 2 KB, `error_message`) and records the per-endpoint target outcome.
4. **Webhook Secret Storage & Encryption:**
   - `webhook_endpoints.secret` stores `v1:<iv_b64>:<tag_b64>:<ciphertext_b64>` encrypted with AES-256-GCM using a random 12-byte IV per encryption and AAD binding `(tenant_id, endpoint_id)`, so ciphertext copied to another tenant/endpoint fails authentication.
   - `WEBHOOK_SECRET_KEY` (base64-encoded 32 bytes) is required and validated at API and worker startup.
   - The API generates the signing secret server-side on creation and returns the plaintext exactly once in the create response; list/read responses return `[REDACTED]`, and audit `before_json`/`after_json` contain only `[REDACTED]`. Plaintext and ciphertext never appear in API logs or responses after creation.
   - Only the worker decrypts the secret, immediately before signing. No key rotation implementation is included; `v1` is the only format, and rotating `WEBHOOK_SECRET_KEY` requires a coordinated re-encryption/recreate procedure. Delivery is at-least-once: retries and lease re-claims can repeat a request whose response was lost, so receivers must dedupe on `X-Idempotency-Key`.
   - **Plaintext-row migration plan:** there is no plaintext fallback. Existing plaintext rows fail decryption with a final, non-retryable error. For this demo project, re-seeding on a fresh database (re-create endpoints via the API) is acceptable; a production migration would recreate/rotate affected endpoints with `encryptWebhookSecret` in a one-off script before resuming delivery.
5. **Dev Escape Hatch:** `WEBHOOK_ALLOW_PRIVATE=true` permits private IPs and `http://` only when `NODE_ENV !== 'production'`. If it is true while `NODE_ENV === 'production'`, both API and worker refuse to start. Tests/CI run the SSRF protection suite with this flag off; local HTTP fixture tests opt in explicitly.
6. **Finalization:** Inside a single `withTenantTx`, the worker locks the `outbox_events` row `FOR UPDATE` first, updates the target outcome, and inspects all snapshotted targets. The event becomes `DISPATCHED` only when all targets succeeded, or `FAILED` once every target is final and at least one failed. Re-running finalization is idempotent.
