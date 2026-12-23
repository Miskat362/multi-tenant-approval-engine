import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDbClient,
  outboxEvents,
  organizations,
  webhookDeliveryTargets,
  webhookEndpoints,
  withTenantTx,
  type DbClientHandle,
} from '../src';

const runtimeUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATOR_URL ?? runtimeUrl;
const hasDatabase = Boolean(runtimeUrl && migratorUrl);

if (process.env.CI && !hasDatabase) {
  throw new Error(
    'CI requires DATABASE_URL and DATABASE_MIGRATOR_URL so the outbox reliability suite actually runs',
  );
}

const OUTBOX_TEST_LOCK_KEY = 440_004;

function pgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') {
    return undefined;
  }
  const record = err as { code?: unknown; cause?: unknown };
  if (typeof record.code === 'string') {
    return record.code;
  }
  if (record.cause && typeof record.cause === 'object') {
    const cause = record.cause as { code?: unknown };
    if (typeof cause.code === 'string') {
      return cause.code;
    }
  }
  return undefined;
}

async function expectPgErrorCode(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(pgErrorCode(err)).toBe(expectedCode);
    return;
  }
  throw new Error(`Expected PostgreSQL error ${expectedCode}, but the operation succeeded`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ClaimedOutboxRow = {
  id: string;
  status: string;
  claimed_at: Date | string | null;
};

describe.skipIf(!hasDatabase)('Outbox lease schema and delivery target isolation', () => {
  let migrator: DbClientHandle;
  let runtime: DbClientHandle;
  let runtime2: DbClientHandle;
  let unlockOutboxTests: (() => Promise<void>) | null = null;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    migrator = createDbClient(migratorUrl!);
    runtime = createDbClient(runtimeUrl!);
    runtime2 = createDbClient(runtimeUrl!);
    // Serialize cross-tenant claim/poller tests in packages/db and apps/worker on the same CI database.
    const lockClient = await migrator.pool.connect();
    await lockClient.query('SELECT pg_advisory_lock($1::bigint)', [OUTBOX_TEST_LOCK_KEY]);
    unlockOutboxTests = async () => {
      await lockClient.query('SELECT pg_advisory_unlock($1::bigint)', [OUTBOX_TEST_LOCK_KEY]);
      lockClient.release();
    };
  });

  afterAll(async () => {
    if (migrator) {
      for (const tenantId of tenantIds) {
        await migrator.db.delete(organizations).where(eq(organizations.id, tenantId));
      }
    }
    if (unlockOutboxTests) {
      await unlockOutboxTests();
    }
    await runtime2?.close();
    await runtime?.close();
    await migrator?.close();
  });

  async function createTenant(name: string): Promise<string> {
    const [org] = await migrator.db
      .insert(organizations)
      .values({ name, slug: `${name.toLowerCase().replace(/\s+/g, '-')}-${randomUUID().slice(0, 8)}` })
      .returning({ id: organizations.id });
    tenantIds.push(org!.id);
    return org!.id;
  }

  async function insertOutboxEvent(
    tenantId: string,
    overrides: Partial<typeof outboxEvents.$inferInsert> = {},
  ) {
    const [event] = await migrator.db
      .insert(outboxEvents)
      .values({
        tenantId,
        aggregateType: 'approval_request',
        aggregateId: randomUUID(),
        eventType: 'request.approved',
        payloadJson: { ok: true },
        idempotencyKey: `outbox-${randomUUID()}`,
        ...overrides,
      })
      .returning();
    return event!;
  }

  async function insertEndpoint(tenantId: string) {
    const [endpoint] = await migrator.db
      .insert(webhookEndpoints)
      .values({
        tenantId,
        url: `https://hooks.example.test/${randomUUID()}`,
        secret: 'v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAA==',
        subscribedEvents: ['request.approved'],
      })
      .returning();
    return endpoint!;
  }

  it('installs claimed_at and the leased claim function with a default lease and runtime-only execute grant', async () => {
    const functionInfo = await migrator.db.execute<{
      prosecdef: boolean;
      proconfig: string[] | null;
      pronargdefaults: number;
      args: string;
      call_args: string;
      runtime_exec: boolean;
    }>(sql`
      SELECT
        p.prosecdef,
        p.proconfig,
        p.pronargdefaults,
        pg_get_function_identity_arguments(p.oid) AS args,
        pg_get_function_arguments(p.oid) AS call_args,
        has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime_exec
      FROM pg_proc p
      WHERE p.proname = 'claim_pending_outbox_events'
    `);

    expect(functionInfo.rows).toHaveLength(1);
    expect(functionInfo.rows[0]!.prosecdef).toBe(true);
    expect(functionInfo.rows[0]!.proconfig).toContain('search_path=public');
    expect(functionInfo.rows[0]!.pronargdefaults).toBe(2);
    expect(functionInfo.rows[0]!.args).toContain('batch_size integer');
    expect(functionInfo.rows[0]!.args).toContain('lease_ms integer');
    expect(functionInfo.rows[0]!.call_args).toContain('DEFAULT 300000');
    expect(functionInfo.rows[0]!.runtime_exec).toBe(true);

    const column = await migrator.db.execute<{ column_name: string }>(sql`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_name = 'outbox_events' AND column_name = 'claimed_at'
    `);
    expect(column.rows).toHaveLength(1);
  });

  it('claims due PENDING rows and stale ENQUEUED rows, and honors a short lease', async () => {
    const tenantId = await createTenant('Outbox Lease Claim');
    const due = await insertOutboxEvent(tenantId);
    const future = await insertOutboxEvent(tenantId, {
      nextAttemptAt: new Date(Date.now() + 3_600_000),
    });
    const freshEnqueued = await insertOutboxEvent(tenantId, {
      status: 'ENQUEUED',
      claimedAt: new Date(),
    });
    const staleEnqueued = await insertOutboxEvent(tenantId, {
      status: 'ENQUEUED',
      claimedAt: new Date(Date.now() - 6 * 60_000),
    });
    const recentEnqueued = await insertOutboxEvent(tenantId, {
      status: 'ENQUEUED',
      claimedAt: new Date(Date.now() - 3 * 60_000),
    });
    const shortLease = await insertOutboxEvent(tenantId, {
      status: 'ENQUEUED',
      claimedAt: new Date(),
    });

    const defaultResult = await runtime.db.execute<ClaimedOutboxRow>(
      sql`SELECT * FROM claim_pending_outbox_events(${1000}::integer)`,
    );
    const defaultIds = defaultResult.rows.map((row) => row.id);
    expect(defaultIds).toContain(due.id);
    expect(defaultIds).toContain(staleEnqueued.id);
    expect(defaultIds).not.toContain(future.id);
    expect(defaultIds).not.toContain(freshEnqueued.id);
    expect(defaultIds).not.toContain(recentEnqueued.id);
    expect(defaultIds).not.toContain(shortLease.id);
    expect(defaultResult.rows.find((row) => row.id === due.id)?.claimed_at).toBeTruthy();

    await sleep(30);
    const shortResult = await runtime.db.execute<ClaimedOutboxRow>(
      sql`SELECT * FROM claim_pending_outbox_events(${1000}::integer, ${10}::integer)`,
    );
    expect(shortResult.rows.map((row) => row.id)).toContain(shortLease.id);
  });

  it('never returns the same event to two concurrent claim calls', async () => {
    const tenantId = await createTenant('Outbox Concurrent Claim');
    const events = await Promise.all(
      Array.from({ length: 5 }, () => insertOutboxEvent(tenantId)),
    );

    const [first, second] = await Promise.all([
      runtime.db.execute<ClaimedOutboxRow>(
        sql`SELECT * FROM claim_pending_outbox_events(${1000}::integer, ${120_000}::integer)`,
      ),
      runtime2.db.execute<ClaimedOutboxRow>(
        sql`SELECT * FROM claim_pending_outbox_events(${1000}::integer, ${120_000}::integer)`,
      ),
    ]);
    const claimedIds = [...first.rows, ...second.rows].map((row) => row.id);

    for (const event of events) {
      expect(claimedIds.filter((id) => id === event.id)).toHaveLength(1);
    }
  });

  it('enforces tenant composite FKs, uniqueness, RLS, and minimal privileges on targets', async () => {
    const tenantA = await createTenant('Targets Tenant A');
    const tenantB = await createTenant('Targets Tenant B');
    const endpointA = await insertEndpoint(tenantA);
    const endpointB = await insertEndpoint(tenantB);
    const outboxA = await insertOutboxEvent(tenantA);
    const outboxB = await insertOutboxEvent(tenantB);

    const rls = await migrator.db.execute<{
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(sql`
      SELECT relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE relname = 'webhook_delivery_targets'
    `);
    expect(rls.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

    const inserted = await withTenantTx(
      tenantA,
      async (tx) => {
        const [row] = await tx
          .insert(webhookDeliveryTargets)
          .values({
            tenantId: tenantA,
            outboxEventId: outboxA.id,
            endpointId: endpointA.id,
          })
          .returning();
        return row!;
      },
      runtime.db,
    );
    expect(inserted.status).toBe('PENDING');

    await expectPgErrorCode(
      withTenantTx(
        tenantA,
        async (tx) => {
          await tx.insert(webhookDeliveryTargets).values({
            tenantId: tenantA,
            outboxEventId: outboxA.id,
            endpointId: endpointA.id,
          });
        },
        runtime.db,
      ),
      '23505',
    );

    await expectPgErrorCode(
      withTenantTx(
        tenantA,
        async (tx) => {
          await tx.insert(webhookDeliveryTargets).values({
            tenantId: tenantA,
            outboxEventId: outboxA.id,
            endpointId: endpointB.id,
          });
        },
        runtime.db,
      ),
      '23503',
    );

    await expectPgErrorCode(
      withTenantTx(
        tenantA,
        async (tx) => {
          await tx.insert(webhookDeliveryTargets).values({
            tenantId: tenantA,
            outboxEventId: outboxB.id,
            endpointId: endpointA.id,
          });
        },
        runtime.db,
      ),
      '23503',
    );

    const updated = await withTenantTx(
      tenantA,
      async (tx) =>
        tx
          .update(webhookDeliveryTargets)
          .set({ status: 'SUCCEEDED', updatedAt: new Date() })
          .where(eq(webhookDeliveryTargets.id, inserted.id))
          .returning({ status: webhookDeliveryTargets.status }),
      runtime.db,
    );
    expect(updated).toEqual([{ status: 'SUCCEEDED' }]);

    await expectPgErrorCode(
      withTenantTx(
        tenantA,
        async (tx) =>
          tx.delete(webhookDeliveryTargets).where(eq(webhookDeliveryTargets.id, inserted.id)),
        runtime.db,
      ),
      '42501',
    );

    const targetB = await withTenantTx(
      tenantB,
      async (tx) => {
        const [row] = await tx
          .insert(webhookDeliveryTargets)
          .values({
            tenantId: tenantB,
            outboxEventId: outboxB.id,
            endpointId: endpointB.id,
          })
          .returning();
        return row!;
      },
      runtime.db,
    );

    const visibleFromA = await withTenantTx(
      tenantA,
      async (tx) => tx.select().from(webhookDeliveryTargets),
      runtime.db,
    );
    expect(visibleFromA.map((row) => row.id)).toEqual([inserted.id]);
    expect(visibleFromA.map((row) => row.id)).not.toContain(targetB.id);

    const withoutTenantContext = await runtime.db.select().from(webhookDeliveryTargets);
    expect(withoutTenantContext).toEqual([]);
  });
});
