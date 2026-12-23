import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbClient, withTenantTx, type DbClientHandle } from '../src/client';
import {
  approvalPolicies,
  approvalRequests,
  approvalSteps,
  organizations,
  outboxEvents,
  rolePermissions,
  roles,
  tenantMemberships,
  users,
  webhookDeliveries,
  webhookEndpoints,
} from '../src/schema';

const runtimeUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATOR_URL ?? runtimeUrl;
const hasDatabase = Boolean(runtimeUrl && migratorUrl);

if (process.env.CI && !hasDatabase) {
  throw new Error(
    'CI requires DATABASE_URL and DATABASE_MIGRATOR_URL so the tenant-integrity suite actually runs',
  );
}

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

describe.skipIf(!hasDatabase)('Tenant-safe composite foreign keys & users password protection', () => {
  let migrator: DbClientHandle;
  let runtime: DbClientHandle;
  let tenantA: string;
  let tenantB: string;
  let userId: string;
  let userEmail: string;
  let roleA: string;
  let roleB: string;
  let policyA: string;
  let policyB: string;
  let requestA: string;
  let requestB: string;
  let endpointA: string;
  let endpointB: string;
  let outboxA: string;
  let outboxB: string;

  beforeAll(async () => {
    migrator = createDbClient(migratorUrl!);
    runtime = createDbClient(runtimeUrl!);

    const [orgA] = await migrator.db
      .insert(organizations)
      .values({ name: 'Integrity Tenant A', slug: `integrity-a-${randomUUID().slice(0, 8)}` })
      .returning({ id: organizations.id });
    const [orgB] = await migrator.db
      .insert(organizations)
      .values({ name: 'Integrity Tenant B', slug: `integrity-b-${randomUUID().slice(0, 8)}` })
      .returning({ id: organizations.id });
    tenantA = orgA!.id;
    tenantB = orgB!.id;

    userEmail = `integrity-${randomUUID().slice(0, 8)}@test.dev`;
    const [user] = await migrator.db
      .insert(users)
      .values({ email: userEmail, passwordHash: 'hash', fullName: 'Integrity Tester' })
      .returning({ id: users.id });
    userId = user!.id;

    const [rA] = await migrator.db
      .insert(roles)
      .values({ tenantId: tenantA, name: 'Role A', description: '', isSystem: false })
      .returning({ id: roles.id });
    const [rB] = await migrator.db
      .insert(roles)
      .values({ tenantId: tenantB, name: 'Role B', description: '', isSystem: false })
      .returning({ id: roles.id });
    roleA = rA!.id;
    roleB = rB!.id;

    const [pA] = await migrator.db
      .insert(approvalPolicies)
      .values({
        tenantId: tenantA,
        name: 'Policy A',
        requestType: 'EXPENSE',
        priority: 1,
        conditionsJson: {},
        stepsJson: [],
        isActive: true,
      })
      .returning({ id: approvalPolicies.id });
    const [pB] = await migrator.db
      .insert(approvalPolicies)
      .values({
        tenantId: tenantB,
        name: 'Policy B',
        requestType: 'EXPENSE',
        priority: 1,
        conditionsJson: {},
        stepsJson: [],
        isActive: true,
      })
      .returning({ id: approvalPolicies.id });
    policyA = pA!.id;
    policyB = pB!.id;

    const [reqA] = await migrator.db
      .insert(approvalRequests)
      .values({
        tenantId: tenantA,
        requesterId: userId,
        requestType: 'EXPENSE',
        title: 'Request A',
        department: 'Engineering',
        category: 'Test',
        amountCents: 1000,
        policyId: policyA,
      })
      .returning({ id: approvalRequests.id });
    const [reqB] = await migrator.db
      .insert(approvalRequests)
      .values({
        tenantId: tenantB,
        requesterId: userId,
        requestType: 'EXPENSE',
        title: 'Request B',
        department: 'Engineering',
        category: 'Test',
        amountCents: 1000,
        policyId: policyB,
      })
      .returning({ id: approvalRequests.id });
    requestA = reqA!.id;
    requestB = reqB!.id;

    const [epA] = await migrator.db
      .insert(webhookEndpoints)
      .values({
        tenantId: tenantA,
        url: 'https://hooks.example.test/a',
        secret: 'v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAA==',
        subscribedEvents: ['request.submitted'],
      })
      .returning({ id: webhookEndpoints.id });
    const [epB] = await migrator.db
      .insert(webhookEndpoints)
      .values({
        tenantId: tenantB,
        url: 'https://hooks.example.test/b',
        secret: 'v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAAAAAAAAAAAAAAAAAAAA==',
        subscribedEvents: ['request.submitted'],
      })
      .returning({ id: webhookEndpoints.id });
    endpointA = epA!.id;
    endpointB = epB!.id;

    const [obA] = await migrator.db
      .insert(outboxEvents)
      .values({
        tenantId: tenantA,
        aggregateType: 'approval_request',
        aggregateId: requestA,
        eventType: 'request.submitted',
        payloadJson: {},
        idempotencyKey: `integrity-a-${randomUUID()}`,
      })
      .returning({ id: outboxEvents.id });
    const [obB] = await migrator.db
      .insert(outboxEvents)
      .values({
        tenantId: tenantB,
        aggregateType: 'approval_request',
        aggregateId: requestB,
        eventType: 'request.submitted',
        payloadJson: {},
        idempotencyKey: `integrity-b-${randomUUID()}`,
      })
      .returning({ id: outboxEvents.id });
    outboxA = obA!.id;
    outboxB = obB!.id;
  });

  afterAll(async () => {
    if (migrator) {
      await migrator.db.delete(organizations).where(eq(organizations.id, tenantA));
      await migrator.db.delete(organizations).where(eq(organizations.id, tenantB));
      await migrator.db.delete(users).where(eq(users.id, userId));
      await migrator.close();
    }
    if (runtime) {
      await runtime.close();
    }
  });

  it('rejects cross-tenant role references and allows same-tenant ones', async () => {
    await expectPgErrorCode(
      withTenantTx(
        tenantB,
        async (tx) => {
          await tx.insert(rolePermissions).values({
            tenantId: tenantB,
            roleId: roleA,
            permission: 'test:cross-tenant-role',
          });
        },
        runtime.db,
      ),
      '23503',
    );

    await expectPgErrorCode(
      withTenantTx(
        tenantB,
        async (tx) => {
          await tx.insert(tenantMemberships).values({
            tenantId: tenantB,
            userId,
            roleId: roleA,
            department: 'Engineering',
            status: 'ACTIVE',
          });
        },
        runtime.db,
      ),
      '23503',
    );

    const inserted = await withTenantTx(
      tenantA,
      async (tx) => {
        await tx.insert(rolePermissions).values({
          tenantId: tenantA,
          roleId: roleA,
          permission: 'test:same-tenant-role',
        });
        return tx
          .insert(tenantMemberships)
          .values({
            tenantId: tenantA,
            userId,
            roleId: roleA,
            department: 'Engineering',
            status: 'ACTIVE',
          })
          .returning({ id: tenantMemberships.id });
      },
      runtime.db,
    );
    expect(inserted).toHaveLength(1);
  });

  it('rejects cross-tenant request and required-role references in approval_steps', async () => {
    await expectPgErrorCode(
      withTenantTx(
        tenantB,
        async (tx) => {
          await tx.insert(approvalSteps).values({
            tenantId: tenantB,
            requestId: requestA,
            stepOrder: 1,
            requiredRoleId: roleB,
            requiredRoleName: 'Role B',
            status: 'PENDING',
          });
        },
        runtime.db,
      ),
      '23503',
    );

    await expectPgErrorCode(
      withTenantTx(
        tenantB,
        async (tx) => {
          await tx.insert(approvalSteps).values({
            tenantId: tenantB,
            requestId: requestB,
            stepOrder: 1,
            requiredRoleId: roleA,
            requiredRoleName: 'Role A',
            status: 'PENDING',
          });
        },
        runtime.db,
      ),
      '23503',
    );

    const inserted = await withTenantTx(
      tenantA,
      async (tx) =>
        tx
          .insert(approvalSteps)
          .values({
            tenantId: tenantA,
            requestId: requestA,
            stepOrder: 1,
            requiredRoleId: roleA,
            requiredRoleName: 'Role A',
            status: 'PENDING',
          })
          .returning({ id: approvalSteps.id }),
      runtime.db,
    );
    expect(inserted).toHaveLength(1);
  });

  it('rejects cross-tenant policy references while allowing same-tenant and NULL policy_id', async () => {
    await expectPgErrorCode(
      withTenantTx(
        tenantA,
        async (tx) => {
          await tx.insert(approvalRequests).values({
            tenantId: tenantA,
            requesterId: userId,
            requestType: 'EXPENSE',
            title: 'Cross-tenant policy',
            department: 'Engineering',
            category: 'Test',
            amountCents: 100,
            policyId: policyB,
          });
        },
        runtime.db,
      ),
      '23503',
    );

    await withTenantTx(
      tenantA,
      async (tx) => {
        await tx.insert(approvalRequests).values({
          tenantId: tenantA,
          requesterId: userId,
          requestType: 'EXPENSE',
          title: 'No policy',
          department: 'Engineering',
          category: 'Test',
          amountCents: 100,
          policyId: null,
        });

        const [sameTenant] = await tx
          .insert(approvalRequests)
          .values({
            tenantId: tenantA,
            requesterId: userId,
            requestType: 'EXPENSE',
            title: 'Same-tenant policy',
            department: 'Engineering',
            category: 'Test',
            amountCents: 100,
            policyId: policyA,
          })
          .returning({ id: approvalRequests.id, policyId: approvalRequests.policyId });
        expect(sameTenant?.policyId).toBe(policyA);

        const [tempPolicy] = await tx
          .insert(approvalPolicies)
          .values({
            tenantId: tenantA,
            name: 'Deletable Policy',
            requestType: 'EXPENSE',
            priority: 1,
            conditionsJson: {},
            stepsJson: [],
            isActive: true,
          })
          .returning({ id: approvalPolicies.id });
        const [tempRequest] = await tx
          .insert(approvalRequests)
          .values({
            tenantId: tenantA,
            requesterId: userId,
            requestType: 'EXPENSE',
            title: 'Policy delete set-null',
            department: 'Engineering',
            category: 'Test',
            amountCents: 100,
            policyId: tempPolicy!.id,
          })
          .returning({ id: approvalRequests.id });

        await tx.delete(approvalPolicies).where(eq(approvalPolicies.id, tempPolicy!.id));
        const [afterDelete] = await tx
          .select({ policyId: approvalRequests.policyId })
          .from(approvalRequests)
          .where(eq(approvalRequests.id, tempRequest!.id));
        expect(afterDelete?.policyId).toBeNull();
      },
      runtime.db,
    );
  });

  it('rejects cross-tenant webhook delivery references and allows same-tenant ones', async () => {
    await expectPgErrorCode(
      withTenantTx(
        tenantA,
        async (tx) => {
          await tx.insert(webhookDeliveries).values({
            tenantId: tenantA,
            outboxEventId: outboxA,
            endpointId: endpointB,
            idempotencyKey: `cross-endpoint-${randomUUID()}`,
            attempt: 1,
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
          await tx.insert(webhookDeliveries).values({
            tenantId: tenantA,
            outboxEventId: outboxB,
            endpointId: endpointA,
            idempotencyKey: `cross-outbox-${randomUUID()}`,
            attempt: 1,
          });
        },
        runtime.db,
      ),
      '23503',
    );

    const inserted = await withTenantTx(
      tenantA,
      async (tx) =>
        tx
          .insert(webhookDeliveries)
          .values({
            tenantId: tenantA,
            outboxEventId: outboxA,
            endpointId: endpointA,
            idempotencyKey: `same-tenant-${randomUUID()}`,
            attempt: 1,
          })
          .returning({ id: webhookDeliveries.id }),
      runtime.db,
    );
    expect(inserted).toHaveLength(1);
  });

  it('denies direct password_hash reads through app_runtime while allowing safe user columns', async () => {
    await expectPgErrorCode(
      runtime.db.execute(sql`SELECT password_hash FROM users`),
      '42501',
    );
    await expectPgErrorCode(runtime.db.execute(sql`SELECT * FROM users`), '42501');

    const safe = await runtime.db.execute<{ id: string; email: string }>(
      sql`SELECT id, email FROM users WHERE id = ${userId}`,
    );
    expect(safe.rows).toEqual([{ id: userId, email: userEmail }]);
  });

  it('exposes credentials only through the narrow app_migrator-owned definer function', async () => {
    const result = await runtime.db.execute<{
      id: string;
      password_hash: string;
      full_name: string;
    }>(
      sql`SELECT id, password_hash, full_name FROM get_user_credentials_by_email(${userEmail}::text)`,
    );
    expect(result.rows).toEqual([
      { id: userId, password_hash: 'hash', full_name: 'Integrity Tester' },
    ]);

    const owner = await migrator.db.execute<{ owner: string }>(sql`
      SELECT pg_get_userbyid(p.proowner) AS owner
      FROM pg_proc p
      WHERE p.proname = 'get_user_credentials_by_email'
    `);
    expect(owner.rows).toEqual([{ owner: 'app_migrator' }]);
  });
});
