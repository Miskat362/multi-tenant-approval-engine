# Tech Stack

## Project Type
Fullstack Multi-Tenant B2B SaaS (`pnpm` workspace monorepo) — **Multi-Tenant Expense & Procurement Workflow & Approval Engine**.

## Monorepo Structure
- `apps/web` — Customer-facing Next.js dashboard & admin console
- `apps/api` — Standalone Fastify REST API with tenant-scoped RLS transactions, RBAC guards, cookie/CSRF/rate-limit/JWT hardening
- `apps/worker` — BullMQ background worker for leased outbox relay, per-endpoint SSRF-safe signed webhook delivery, and scheduled audit checkpoints
- `packages/db` — Drizzle ORM schema, SQL-first migrations `0000`–`0006` (FORCE RLS, composite tenant FKs, leased `SECURITY DEFINER` claim functions, audit checkpoints), connection pools, and multi-tenant seed script
- `packages/shared` — Shared Zod validation schemas, TypeScript domain types, permission catalog, deterministic rule evaluator, and webhook URL/IP/secret helpers; the main browser-safe entry has zero `node:*` imports and Node-only crypto helpers are isolated behind the `@approval-engine/shared/server` subpath (which `apps/web` is forbidden to import by ESLint)

## Languages & Frameworks
- **Language:** TypeScript 5.x (`strict: true`, `noUncheckedIndexedAccess: true`), Node.js 22 LTS
- **Package Manager:** `pnpm` workspaces
- **Frontend:** Next.js 15 (App Router, React 19)
- **Backend API:** Fastify 5 (`@fastify/cookie`, `@fastify/cors`, `@fastify/rate-limit`, `zod`)
- **Background Jobs:** BullMQ 5 + `ioredis`
- **Testing:** Vitest (unit + real PostgreSQL/Redis integration tests)

## Database, Auth & APIs
- **Primary Database:** PostgreSQL 16 (local Docker Compose; Neon PostgreSQL on cloud free tier)
- **ORM & Migrations:** Drizzle ORM (`pg` / `node-postgres` driver) with SQL-first migrations (`packages/db/drizzle/0000`–`0006`) for `ENABLE/FORCE ROW LEVEL SECURITY` on 12 tenant-scoped tables, `app_runtime` role isolation, column-level `users` grants, composite tenant FKs, and `REVOKE UPDATE/DELETE/TRUNCATE` audit protections
- **Integrity & Secrets:** SHA-256 audit hash chain with HMAC-SHA256 checkpoints (`AUDIT_CHECKPOINT_KEY`), AES-256-GCM `v1` webhook secret envelopes (`WEBHOOK_SECRET_KEY`), and SSRF URL/IP validation with pinned-address dispatch
- **Queue / Cache Broker:** Redis 7 (local Docker Compose; Redis Cloud free tier)
- **Authentication:** Argon2id password hashing (`argon2`), signed HS256 JWT (`jose`) stored in HTTP-only cookies with Bearer token header support for programmatic/API testing, plus Origin/Referer CSRF checks and IP+email/rate limits
- **API Style:** Versioned REST JSON (`/api/v1/*`) validated end-to-end with Zod schemas from `packages/shared`

## UI / Styling
- **Styling:** Tailwind CSS
- **Component Library:** shadcn/ui + Radix UI primitives + Lucide icons
- **Visualizations / UX:** Approval step timelines, live tenant/persona switcher (for multi-tenant demoing), audit hash-chain verifier, and webhook delivery inspector

## Infrastructure & Hosting
- **Local Development:** `docker-compose.yml` running PostgreSQL 16 and Redis 7
- **Cloud Free Tier Target:**
  - `apps/web` → Vercel
  - `apps/api` & `apps/worker` → Render / Fly.io / Railway
  - Database → Neon (PostgreSQL)
  - Redis → Redis Cloud

## Strict Coding Conventions
- **Type Safety:** Zero `any`, explicit return types on exported module boundaries, shared Zod contracts between API and Web
- **Formatting & Linting:** ESLint + Prettier, 2-space indentation, Conventional Commits (`feat:`, `fix:`, `chore:`, `test:`, `docs:`)
- **Engineering Discipline:**
  - Ponytail YAGNI minimalism: smallest complete solution using existing helpers and standard libraries; no speculative abstractions
  - TDD for critical invariants: PostgreSQL RLS isolation, composite tenant FKs, RBAC policy guards, optimistic locking concurrency conflicts (`409`), SHA-256 audit chain/checkpoint integrity, SSRF protections, and outbox/webhook retries
