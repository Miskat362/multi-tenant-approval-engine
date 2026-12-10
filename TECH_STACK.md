# Tech Stack

## Project Type
Fullstack Multi-Tenant B2B SaaS (`pnpm` workspace monorepo) — **Multi-Tenant Expense & Procurement Workflow & Approval Engine**.

## Monorepo Structure
- `apps/web` — Customer-facing Next.js dashboard & admin console
- `apps/api` — Standalone Fastify REST API with tenant-scoped RLS transactions & RBAC guards
- `apps/worker` — BullMQ background worker for transactional outbox relay & signed webhook delivery
- `packages/db` — Drizzle ORM schema, SQL migrations (RLS + role privileges), connection pools, and multi-tenant seed script
- `packages/shared` — Shared Zod validation schemas, TypeScript domain types, permission catalog, and deterministic rule evaluator

## Languages & Frameworks
- **Language:** TypeScript 5.x (`strict: true`, `noUncheckedIndexedAccess: true`), Node.js 22 LTS
- **Package Manager:** `pnpm` workspaces
- **Frontend:** Next.js 15 (App Router, React 19)
- **Backend API:** Fastify 5 (`@fastify/cookie`, `@fastify/cors`, `@fastify/rate-limit`, `fastify-type-provider-zod`)
- **Background Jobs:** BullMQ 5 + `ioredis`
- **Testing:** Vitest (unit + real PostgreSQL/Redis integration tests)

## Database, Auth & APIs
- **Primary Database:** PostgreSQL 16 (local Docker Compose; Neon PostgreSQL on cloud free tier)
- **ORM & Migrations:** Drizzle ORM (`postgres` / `node-postgres` driver) with SQL-first migrations for `ENABLE/FORCE ROW LEVEL SECURITY`, `app_runtime` role isolation, and `REVOKE UPDATE/DELETE` audit protections
- **Queue / Cache Broker:** Redis 7 (local Docker Compose; Redis Cloud free tier)
- **Authentication:** Argon2id password hashing (`argon2`), signed JWT (`jose`) stored in HTTP-only cookies with Bearer token header support for programmatic/API testing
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
- **Formatting & Linting:** ESLint + Prettier, 2-space indentation, Conventional Commits (`feat:`, `fix:`, `chore:`, `test:`)
- **Engineering Discipline:**
  - Ponytail YAGNI minimalism: smallest complete solution using existing helpers and standard libraries; no speculative abstractions
  - TDD for critical invariants: PostgreSQL RLS isolation, RBAC policy guards, optimistic locking concurrency conflicts (`409`), SHA-256 audit chain integrity, and outbox/webhook retries
