# Deployment & Operations Guide

## 1. Local Development (Docker Compose)

1. Configure environment variables:
   ```bash
   cp .env.example .env
   set -a && source .env && set +a
   ```
   `.env.example` is the canonical local env list/defaults; the API, worker, and DB scripts read `process.env` and do not auto-load `.env`, so export the values into each shell (or use your process manager) before running `pnpm` commands. `pnpm db:migrate` requires `DATABASE_MIGRATOR_URL`, `APP_MIGRATOR_PASSWORD`, and `APP_RUNTIME_PASSWORD`.
2. Start PostgreSQL 16 and Redis 7:
   ```bash
   docker compose up -d
   ```
3. Install dependencies, apply SQL migrations `0000`–`0006` (creates non-privileged `app_migrator` and `app_runtime` roles, enables `FORCE ROW LEVEL SECURITY` on the 12 tenant-scoped tables, adds composite tenant FKs and audit checkpoints, revokes `audit_logs`/`audit_checkpoints` mutations), and seed demo data:
   ```bash
   pnpm install
   pnpm db:migrate
   pnpm db:seed
   ```
4. Verify live PostgreSQL RLS isolation, composite tenant FKs, audit tamper detection, concurrent `409 Conflict` behavior, and outbox/webhook reliability:
   ```bash
   DATABASE_URL=postgresql://app_runtime:app_runtime_dev_password@localhost:5432/approval_engine \
   DATABASE_MIGRATOR_URL=postgresql://postgres:postgres@localhost:5432/approval_engine \
   APP_MIGRATOR_PASSWORD=app_migrator_dev_password \
   APP_RUNTIME_PASSWORD=app_runtime_dev_password \
   REDIS_URL=redis://localhost:6379 \
   pnpm -r test
   ```
5. Start all three services:
   ```bash
   pnpm dev:api     # http://localhost:4000
   pnpm dev:worker  # BullMQ outbox poller + webhook dispatcher + audit checkpoints
   pnpm dev:web     # http://localhost:3000
   ```

---

## 2. Cloud Free-Tier Deployment

### PostgreSQL (Neon)
1. Create a Neon project and copy the owner connection string as `DATABASE_MIGRATOR_URL`.
2. Run migrations and seed once from your workstation or CI. Migrations require both role passwords; seed optionally writes signed checkpoints when `AUDIT_CHECKPOINT_KEY` is set:
   ```bash
   DATABASE_MIGRATOR_URL="<neon-owner-url>" \
   APP_MIGRATOR_PASSWORD="<strong-migrator-password>" \
   APP_RUNTIME_PASSWORD="<strong-runtime-password>" \
   pnpm db:migrate

   DATABASE_MIGRATOR_URL="<neon-owner-url>" \
   AUDIT_CHECKPOINT_KEY="<32+ random bytes>" \
   pnpm db:seed
   ```
   The owner connection owns schema objects; migrations provision `app_migrator` (owns the credential lookup definer function and has column-level `users` read access) and `app_runtime` (runtime role with `NOBYPASSRLS`). Do not point `DATABASE_URL` at the owner role.
3. Rotate the `app_runtime` password in SQL (`ALTER ROLE app_runtime WITH PASSWORD '...';`) and build `DATABASE_URL` using `app_runtime` credentials. Never give `apps/api` or `apps/worker` the bootstrap/owner connection string (`DATABASE_MIGRATOR_URL`) or the `app_migrator` role; `app_migrator` can read `users.password_hash`, and a superuser/owner connection bypasses RLS.

### Redis (Redis Cloud)
1. Provision a free Redis Cloud database and copy `REDIS_URL` (e.g., `redis://default:<password>@<host>:<port>` or `rediss://...`).

### API & Worker (Render / Fly.io / Railway)
Deploy two Node.js services from this monorepo:
- **API Service (`apps/api`):**
  - Build: `pnpm install --frozen-lockfile`
  - Start: `pnpm --filter @approval-engine/api start`
  - Env: `NODE_ENV=production`, `API_PORT=4000` (optional `API_HOST`, default `0.0.0.0`), `DATABASE_URL` (the `app_runtime` role), `JWT_SECRET` (32+ random bytes), `JWT_ISSUER` (default `aegisflow-api`), `JWT_AUDIENCE` (default `aegisflow-web`), `JWT_EXPIRES_IN` (default `8h`), `AUDIT_CHECKPOINT_KEY` (32+ random bytes, shared with worker), `WEBHOOK_SECRET_KEY` (base64-encoded 32 bytes, shared with worker), `WEB_ORIGIN=https://<your-web-domain>`, `COOKIE_SAMESITE` (`lax|strict|none`, default `lax`), `COOKIE_SECURE` (default `true` in production; required `true` when `COOKIE_SAMESITE=none`), `TRUST_PROXY` (`false`, positive hop count - recommended `1` on Render - or comma-separated CIDR/IP list; bare `true` is rejected), optional `AUTH_IP_RATE_LIMIT_MAX` (default `30` req/min per IP for login/register), and `WEBHOOK_ALLOW_PRIVATE=false` (must be unset/`false` in production; the API refuses to start if `true`).
  - Cross-site deployments (web domain and API domain on different sites): set `COOKIE_SAMESITE=none` and `COOKIE_SECURE=true`, and set `WEB_ORIGIN` to the exact web origin (no path/trailing slash) for CORS + CSRF.
- **Worker Service (`apps/worker`):**
  - Build: `pnpm install --frozen-lockfile`
  - Start: `pnpm --filter @approval-engine/worker start`
  - Env: `NODE_ENV=production`, `DATABASE_URL` (the `app_runtime` role), `REDIS_URL`, `AUDIT_CHECKPOINT_KEY` (32+ random bytes, shared with API), optional `AUDIT_CHECKPOINT_INTERVAL_MS` (default `60000`), `WEBHOOK_SECRET_KEY` (base64-encoded 32 bytes, shared with API), `WEBHOOK_ALLOW_PRIVATE=false` (must be unset/`false` in production; the worker refuses to start if `true`), optional `OUTBOX_POLL_INTERVAL_MS` (default `1000`), optional `OUTBOX_BATCH_SIZE` (default `50`), optional `OUTBOX_LEASE_MS` (default `300000`; worst case `5 × 5s timeout + 4 × 60s capped Retry-After = 265s`, leaving a `300s − 265s = 35s` margin).

### Frontend (`apps/web` on Vercel)
1. Import repository with Root Directory `apps/web` (or monorepo root with Vercel workspace build).
2. Set `NEXT_PUBLIC_API_URL=https://<your-api-domain>`.
