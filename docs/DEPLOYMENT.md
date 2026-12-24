# Deployment & Operations Guide

## 1. Local Development (Docker Compose)

1. Configure environment variables:
   ```bash
   cp .env.example .env
   ```
2. Start PostgreSQL 16 and Redis 7:
   ```bash
   docker compose up -d
   ```
3. Install dependencies, apply SQL migrations (creates `app_runtime`, enables `FORCE ROW LEVEL SECURITY`, revokes `audit_logs` mutations), and seed demo data:
   ```bash
   pnpm install
   pnpm db:migrate
   pnpm db:seed
   ```
4. Verify live PostgreSQL RLS isolation and concurrent `409 Conflict` behavior:
   ```bash
   DATABASE_URL=postgresql://app_runtime:app_runtime_dev_password@localhost:5432/approval_engine \
   DATABASE_MIGRATOR_URL=postgresql://postgres:postgres@localhost:5432/approval_engine \
   pnpm -r test
   ```
5. Start all three services:
   ```bash
   pnpm dev:api     # http://localhost:4000
   pnpm dev:worker  # BullMQ outbox poller + webhook dispatcher
   pnpm dev:web     # http://localhost:3000
   ```

---

## 2. Cloud Free-Tier Deployment

### PostgreSQL (Neon)
1. Create a Neon project and copy the owner connection string as `DATABASE_MIGRATOR_URL`.
2. Run migrations and seed once from your workstation or CI:
   ```bash
   DATABASE_MIGRATOR_URL="<neon-owner-url>" pnpm db:migrate
   DATABASE_MIGRATOR_URL="<neon-owner-url>" pnpm db:seed
   ```
3. Rotate the `app_runtime` password in SQL (`ALTER ROLE app_runtime WITH PASSWORD '...';`) and build `DATABASE_URL` using `app_runtime` credentials. Never give `apps/api` or `apps/worker` the table-owner/migrator connection string, or PostgreSQL role privileges could allow bypassing RLS.

### Redis (Redis Cloud)
1. Provision a free Redis Cloud database and copy `REDIS_URL` (e.g., `redis://default:<password>@<host>:<port>` or `rediss://...`).

### API & Worker (Render / Fly.io / Railway)
Deploy two Node.js services from this monorepo:
- **API Service (`apps/api`):**
  - Build: `pnpm install --frozen-lockfile`
  - Start: `pnpm --filter @approval-engine/api start`
  - Env: `NODE_ENV=production`, `API_PORT=4000`, `DATABASE_URL`, `JWT_SECRET` (32+ random bytes), `AUDIT_CHECKPOINT_KEY` (32+ random bytes), `WEBHOOK_SECRET_KEY`, `WEB_ORIGIN=https://<your-web-domain>`, `COOKIE_SAMESITE` (`lax|strict|none`, default `lax`), `COOKIE_SECURE` (default `true` in production; required `true` when `COOKIE_SAMESITE=none`), `TRUST_PROXY` (`false`, positive hop count - recommended `1` on Render - or comma-separated CIDR/IP list; bare `true` is rejected), optional `AUTH_IP_RATE_LIMIT_MAX` (default `30` req/min per IP for login/register), `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_EXPIRES_IN` (default `8h`)
  - Cross-site deployments (web domain and API domain on different sites): set `COOKIE_SAMESITE=none` and `COOKIE_SECURE=true`, and set `WEB_ORIGIN` to the exact web origin (no path/trailing slash) for CORS + CSRF.
- **Worker Service (`apps/worker`):**
  - Build: `pnpm install --frozen-lockfile`
  - Start: `pnpm --filter @approval-engine/worker start`
  - Env: `NODE_ENV=production`, `DATABASE_URL`, `REDIS_URL`, `AUDIT_CHECKPOINT_KEY` (32+ random bytes), optional `AUDIT_CHECKPOINT_INTERVAL_MS` (default `60000`)

### Frontend (`apps/web` on Vercel)
1. Import repository with Root Directory `apps/web` (or monorepo root with Vercel workspace build).
2. Set `NEXT_PUBLIC_API_URL=https://<your-api-domain>`.
