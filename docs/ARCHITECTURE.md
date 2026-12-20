# Architecture Specification

## 1. System Overview & Monorepo Boundaries

```mermaid
flowchart LR
    Web["apps/web (Next.js)"] -->|HTTP + Cookie/Bearer JWT| API["apps/api (Fastify)"]
    API -->|withTenantTx via app_runtime| PG[("PostgreSQL 16\n(FORCE RLS)")]
    API -.->|Same DB Tx| Outbox[("outbox_events")]
    Worker["apps/worker (BullMQ)"] -->|SECURITY DEFINER claim| Outbox
    Worker <-->|Queues & Retries| Redis[("Redis 7")]
    Worker -->|HMAC-SHA256 POST| Webhook["Tenant Webhook Endpoints"]
    Worker -->|withTenantTx| Deliveries[("webhook_deliveries")]
```

### Package Responsibilities
- **`packages/shared`**: Pure TypeScript only (zero DB/IO dependencies). Houses the `PERMISSIONS` catalog, Zod request/response DTOs, state machine transition definitions, and the deterministic approval rule evaluator.
- **`packages/db`**: Drizzle schema, SQL migrations, dual Postgres pools (`app_migrator` for migrations/seeds; `app_runtime` for API/worker runtime), `withTenantTx(tenantId, fn)`, and canonical SHA-256 audit hash utilities.
- **`apps/api`**: Fastify HTTP server handling auth, JWT/cookie sessions, centralized RBAC guards, domain endpoints, and `/audit/verify`.
- **`apps/worker`**: Outbox poller + BullMQ worker dispatching signed tenant webhooks with exponential backoff and idempotency keys.
- **`apps/web`**: Next.js App Router UI consuming `/api/v1/*` with a 1-click demo tenant/persona switcher.

---

## 2. Multi-Tenant Isolation & PostgreSQL RLS Design

### 2.1 Database Role Separation
PostgreSQL `SUPERUSER` and `BYPASSRLS` roles bypass Row-Level Security even when `FORCE ROW LEVEL SECURITY` is enabled. Therefore, the database uses two distinct roles:
1. **`app_migrator`** (Table Owner): Used exclusively by `drizzle-kit` migrations and seed scripts.
2. **`app_runtime`** (`NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`): Used by `apps/api` and `apps/worker` at runtime. Granted `SELECT, INSERT, UPDATE, DELETE` on domain tables, **except `audit_logs`**, where only `SELECT, INSERT` are granted (`UPDATE`, `DELETE`, `TRUNCATE` are explicitly revoked).

### 2.2 Global vs. Tenant-Scoped Tables
- **Global (outside tenant RLS):**
  - `users` — global user identities (`id`, `email`, `password_hash`, `full_name`)
  - `organizations` — tenant registry (`id`, `name`, `slug`)
  *(Accessed via narrow auth/org-lookup queries; users never see other tenants' memberships or domain data.)*
- **Tenant-Scoped (`ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY`):**
  - `roles`
  - `role_permissions`
  - `tenant_memberships`
  - `approval_policies`
  - `approval_requests`
  - `approval_steps`
  - `audit_logs`
  - `outbox_events`
  - `webhook_endpoints`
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
Two narrow `SECURITY DEFINER` functions owned by `app_migrator` (with `SET search_path = public` and `EXECUTE` granted only to `app_runtime`) handle the only two legitimate cross-tenant operations without giving `app_runtime` `BYPASSRLS`:
1. `claim_pending_outbox_events(batch_size INT)` — atomically claims due `PENDING` outbox rows using `FOR UPDATE SKIP LOCKED`, marks them `ENQUEUED`, and returns them to `apps/worker`; webhook endpoint lookup and `webhook_deliveries` inserts still run inside `withTenantTx(event.tenant_id)`.
2. `get_user_tenants(p_user_id UUID)` — returns only the authenticated caller's own `(tenant_id, organization_name, role_id, role_name, department, status)` rows for `/auth/login`, `/auth/me`, and `/auth/switch-tenant`.

---

## 3. Database Schema

### Identity & Tenancy
- **`users`**: `id (uuid PK)`, `email (text UNIQUE)`, `password_hash (text)`, `full_name (text)`, `created_at (timestamptz)`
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
- **`outbox_events`**: `id (uuid PK)`, `tenant_id (uuid)`, `aggregate_type (text)`, `aggregate_id (uuid)`, `event_type (text)`, `payload_json (jsonb)`, `idempotency_key (text)`, `status (text: 'PENDING' | 'ENQUEUED' | 'DISPATCHED' | 'FAILED')`, `attempts (int DEFAULT 0)`, `next_attempt_at (timestamptz)`, `last_error (text NULL)`, `created_at (timestamptz)`, `processed_at (timestamptz NULL)`
  - Unique: `(tenant_id, idempotency_key)`
  - Index: `(status, next_attempt_at)` for relay polling
- **`webhook_endpoints`**: `id (uuid PK)`, `tenant_id (uuid)`, `url (text)`, `secret (text)`, `subscribed_events (text[])`, `is_active (boolean)`, `created_at (timestamptz)`
- **`webhook_deliveries`**: `id (uuid PK)`, `tenant_id (uuid)`, `outbox_event_id (uuid FK -> outbox_events)`, `endpoint_id (uuid FK -> webhook_endpoints)`, `idempotency_key (text)`, `attempt (int)`, `http_status (int NULL)`, `response_body (text NULL)`, `error_message (text NULL)`, `delivered_at (timestamptz)`

---

## 4. Dynamic RBAC & Centralized Guards

### 4.1 Typed Permission Catalog (`packages/shared`)
- Expenses: `expense:create`, `expense:read_own`, `expense:read_all`, `expense:approve`, `expense:cancel`
- Procurement: `procurement:create`, `procurement:read_own`, `procurement:read_all`, `procurement:approve`, `procurement:cancel`
- Administration: `policy:manage`, `role:manage`, `member:manage`, `audit:read`, `webhook:manage`

### 4.2 Fastify Guard Pipeline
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
5. The worker periodically snapshots the chain head into `audit_checkpoints` (every `AUDIT_CHECKPOINT_INTERVAL_MS`, default `60000`) with `hmac = HMAC-SHA256(AUDIT_CHECKPOINT_KEY, canonicalJson([tenant_id, String(seq), head_hash]))`. The HMAC key is required at API and worker startup (min 32 bytes).
6. `GET /api/v1/audit/verify` streams all tenant audit rows ordered by `seq ASC`, recomputes every `current_hash`, verifies `row[i].prev_hash === row[i-1].current_hash`, validates checkpoints (HMAC via `timingSafeEqual`, recomputed head at `checkpoint.seq`, tail truncation), and reports `{ valid: true, totalRecords, lastCheckpointSeq }` or `{ valid: false, brokenAtSeq?, reason }` with reasons `CHAIN_BROKEN`, `CHECKPOINT_HMAC_INVALID`, `CHECKPOINT_MISMATCH`, or `TAIL_TRUNCATED`.

---

## 7. Transactional Outbox & BullMQ Webhook Delivery

1. **Outbox Insert:** State transitions insert an `outbox_events` row with `idempotency_key = "${entityType}:${entityId}:${eventType}:v${version}"` in the same ACID transaction as the state change.
2. **Relay Poller (`apps/worker`):** Polls `claim_pending_outbox_events(50)` every 1000ms and enqueues BullMQ jobs (`jobId: event.id`, preventing duplicate enqueues).
3. **BullMQ Consumer (`webhook-dispatch`):**
   - Loads active `webhook_endpoints` subscribed to `event.event_type` via `withTenantTx(event.tenant_id)`.
   - Signs body with `X-Webhook-Signature: t=${unixTs},v1=${hmacSha256(secret, "${unixTs}.${rawBody}")}` and sends `X-Idempotency-Key: ${event.idempotency_key}`.
   - Retries transient failures (`>= 500` or network errors) up to 5 attempts with exponential backoff (`2s, 4s, 8s, 16s, 32s`).
   - Logs each attempt in `webhook_deliveries` and marks `outbox_events.status = 'DISPATCHED'` (or `'FAILED'` after max retries).
