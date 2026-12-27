# API Reference (`/api/v1`)

All endpoints return JSON. Tenant-scoped routes require authentication via HTTP-only cookie (`approval_access_token`) or `Authorization: Bearer <token>`, and execute inside a PostgreSQL `SET LOCAL app.current_tenant_id` transaction. Protected mutations using cookie auth (and `/auth/login` and `/auth/register`) require a matching `Origin` (or parsed `Referer` origin) equal to `WEB_ORIGIN`; valid Bearer tokens are exempt from the Origin check, and failures return `403 ERR_CSRF`.

## Error Envelope

```json
{
  "error": {
    "code": "ERR_CONCURRENT_MODIFICATION",
    "message": "Request was modified concurrently; refresh and retry with latest version"
  }
}
```

| HTTP Status | Code | Meaning |
|---|---|---|
| `400` | `ERR_VALIDATION` / `ERR_INVALID_ROLE` / `ERR_SYSTEM_ROLE` / `ERR_NO_MATCHING_POLICY` | Zod schema failure, invalid/cross-tenant role reference, system-role deletion, or no active policy on submit |
| `401` | `ERR_UNAUTHORIZED` / `ERR_INVALID_CREDENTIALS` | Missing, invalid, or expired JWT, missing user, or generic login failure |
| `403` | `ERR_FORBIDDEN` / `ERR_CSRF` / `ERR_SELF_APPROVAL_FORBIDDEN` / `ERR_ROLE_MISMATCH` / `ERR_DB_POLICY_VIOLATION` | Missing RBAC permission, CSRF origin mismatch, suspended membership, self-approval or wrong-role step attempt, or database RLS/privilege rejection |
| `404` | `ERR_NOT_FOUND` | Resource missing or isolated to another tenant by PostgreSQL RLS |
| `409` | `ERR_CONCURRENT_MODIFICATION` / `ERR_INVALID_STATE` / `ERR_CONFLICT` / `ERR_EMAIL_EXISTS` / `ERR_ROLE_IN_USE` | Stale `expectedVersion` optimistic lock mismatch, invalid lifecycle transition, duplicate key/email, or member-assigned role deletion |
| `429` | `ERR_RATE_LIMITED` | Rate limit exceeded (`Retry-After` header included) |
| `500` | `ERR_CORRUPT_STEPS` / `ERR_INTERNAL` | Missing current approval step or unexpected server error |

---

## Health & Authentication

- `GET /health` → `200 { "status": "ok" }`
- `POST /api/v1/auth/register` — Creates user + organization + default `Org Admin` & `Employee` roles + membership. Body: `{ email, password, fullName, organizationName }`. Rate limited to 5 req/min per IP + lowercased email plus 30 req/min per IP (`AUTH_IP_RATE_LIMIT_MAX`, default 30); requires matching `Origin`/`Referer` (`WEB_ORIGIN`). Returns `409 ERR_EMAIL_EXISTS` on duplicate email.
- `POST /api/v1/auth/login` — Verifies Argon2id password and sets active tenant JWT. Body: `{ email, password, tenantId? }`. Rate limited to 5 req/min per IP + lowercased email plus 30 req/min per IP (`AUTH_IP_RATE_LIMIT_MAX`, default 30); requires matching `Origin`/`Referer`; all failures return generic `401 ERR_INVALID_CREDENTIALS`.
- `POST /api/v1/auth/switch-tenant` — Re-issues JWT for another active organization membership. Body: `{ tenantId }`.
- `GET /api/v1/auth/me` — Returns `{ user, activeTenantId, memberships, activePermissions }`.
- `POST /api/v1/auth/logout` — Clears session cookie with the same attributes used when setting it.

---

## Dynamic RBAC & Members

- `GET /api/v1/roles` *(requires any of `role:manage`, `policy:manage`, `member:manage`)* — Lists tenant roles and assigned permissions.
- `POST /api/v1/roles` *(requires `role:manage`)* — Creates custom role `{ name, description, permissions[] }`.
- `PATCH /api/v1/roles/:id` *(requires `role:manage`)* — Updates role metadata/permissions.
- `DELETE /api/v1/roles/:id` *(requires `role:manage`)* — Deletes non-system role with no assigned members.
- `GET /api/v1/members` *(requires `member:manage`)* — Lists tenant memberships.
- `POST /api/v1/members` *(requires `member:manage`)* — Adds existing or new user to tenant `{ email, fullName?, password?, roleId, department }` (`fullName` and `password` are required when creating a new user account).
- `PATCH /api/v1/members/:id` *(requires `member:manage`)* — Updates `{ roleId?, department?, status? }`.

---

## Approval Policies

- `GET /api/v1/policies` *(authenticated tenant member)* — Lists tenant workflow policies ordered by `requestType`, `priority`.
- `POST /api/v1/policies` *(requires `policy:manage`)* — Creates policy `{ name, requestType, priority, conditions: { minAmountCents?, maxAmountCents?, departments? }, steps: [{ stepOrder, roleId }], isActive }`. Rejects `roleId`s outside the caller's tenant.
- `PATCH /api/v1/policies/:id` *(requires `policy:manage`)* — Updates policy rule or active state.
- `DELETE /api/v1/policies/:id` *(requires `policy:manage`)* — Deletes policy.

---

## Approval Requests & Optimistic Locking

- `GET /api/v1/requests` *(requires `*:read_own` or `*:read_all`)* — Lists requests visible to the caller's permissions.
- `GET /api/v1/requests/:id` *(requires `*:read_own` or `*:read_all`)* — Returns `{ request, steps }`.
- `POST /api/v1/requests` *(requires `expense:create` or `procurement:create`)* — Creates a `DRAFT` request (`version: 1`).
- `POST /api/v1/requests/:id/submit` *(requester + `*:create`)* — Body `{ expectedVersion }`. Evaluates highest-priority active policy, snapshots `approval_steps`, transitions to `PENDING_APPROVAL`, increments `version`, writes `audit_logs` + `outbox_events`.
- `POST /api/v1/requests/:id/decide` *(requires `*:approve`)* — Body `{ expectedVersion, decision: "APPROVE" | "REJECT", comment? }` (`comment` with at least 2 characters is required when `decision` is `REJECT`). Blocks self-approval (`403 ERR_SELF_APPROVAL_FORBIDDEN`) and wrong role (`403 ERR_ROLE_MISMATCH`); returns `409 ERR_CONCURRENT_MODIFICATION` on stale `expectedVersion`.
- `POST /api/v1/requests/:id/cancel` *(requester or `*:cancel`)* — Body `{ expectedVersion }`. Transitions `DRAFT`/`PENDING_APPROVAL` to `CANCELLED`.

---

## Tamper-Evident Audit Trail

- `GET /api/v1/audit?limit=50&offset=0` *(requires `audit:read`)* — Streams tenant audit entries ordered by `seq DESC`.
- `GET /api/v1/audit/verify` *(requires `audit:read`)* — Recomputes SHA-256 hashes from genesis `'0'.repeat(64)`, validates HMAC-signed checkpoints, and returns `{ valid: true, totalRecords, lastCheckpointSeq }` or `{ valid: false, brokenAtSeq?, reason }` (`CHAIN_BROKEN`, `CHECKPOINT_HMAC_INVALID`, `CHECKPOINT_MISMATCH`, `TAIL_TRUNCATED`).

---

## Webhooks & Outbox

- `GET /api/v1/webhooks` *(requires `webhook:manage`)* — Lists endpoints with signing secrets redacted as `[REDACTED]`.
- `POST /api/v1/webhooks` *(requires `webhook:manage`)* — Creates endpoint `{ url, subscribedEvents[] }` (the server generates a `whsec_<48 hex>` secret; the request body has no `secret` field). Returns the endpoint with plaintext signing secret once in the `201` response; later reads and audit entries contain `[REDACTED]`. `url` must be HTTPS without userinfo/fragments, with a public literal IP or non-local hostname; dispatch revalidates DNS and rejects non-public addresses/redirects.
- `DELETE /api/v1/webhooks/:id` *(requires `webhook:manage`)* — Deletes endpoint.
- `GET /api/v1/webhooks/deliveries` *(requires `webhook:manage`)* — Returns `{ deliveries, outboxEvents }` (up to 100 deliveries and 50 outbox events, newest first).

### Webhook Signature Verification
Every webhook `POST` includes:
- `X-Webhook-Event`: e.g. `request.approved`
- `X-Idempotency-Key`: `approval_request:<id>:<eventType>:v<version>`
- `X-Webhook-Signature`: `t=<unix_seconds>,v1=<hmac_sha256_hex>` over `"<unix_seconds>.<raw_json_body>"`
