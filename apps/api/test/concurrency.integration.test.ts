import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approvalPolicies,
  approvalRequests,
  createDbClient,
  eq,
  organizations,
  rolePermissions,
  roles,
  tenantMemberships,
  users,
  withTenantTx,
  type DbClientHandle,
} from '@approval-engine/db';
import { PERMISSIONS } from '@approval-engine/shared';
import { buildApp } from '../src/app';
import { signAccessToken } from '../src/lib/auth';

const runtimeUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATOR_URL ?? runtimeUrl;
const hasDatabase = Boolean(runtimeUrl && migratorUrl);
const SECRET = 'integration-test-jwt-secret-min-32-chars';

if (process.env.CI && !hasDatabase) {
  throw new Error(
    'CI requires DATABASE_URL and DATABASE_MIGRATOR_URL so the concurrency suite actually runs',
  );
}

describe.skipIf(!hasDatabase)('Optimistic locking concurrency control (409 Conflict)', () => {
  let migrator: DbClientHandle;
  let runtime: DbClientHandle;
  let tenantId: string;
  let requesterId: string;
  let approver1Id: string;
  let approver2Id: string;
  let requestId: string;
  let approver1Token: string;
  let approver2Token: string;

  beforeAll(async () => {
    migrator = createDbClient(migratorUrl!);
    runtime = createDbClient(runtimeUrl!);

    const [org] = await migrator.db
      .insert(organizations)
      .values({ name: 'Race Test Org', slug: `race-${randomUUID().slice(0, 8)}` })
      .returning();
    tenantId = org!.id;

    const [reqUser] = await migrator.db
      .insert(users)
      .values({ email: `req-${randomUUID().slice(0, 8)}@race.dev`, passwordHash: 'x', fullName: 'Req' })
      .returning({ id: users.id });
    const [app1] = await migrator.db
      .insert(users)
      .values({ email: `app1-${randomUUID().slice(0, 8)}@race.dev`, passwordHash: 'x', fullName: 'App1' })
      .returning({ id: users.id });
    const [app2] = await migrator.db
      .insert(users)
      .values({ email: `app2-${randomUUID().slice(0, 8)}@race.dev`, passwordHash: 'x', fullName: 'App2' })
      .returning({ id: users.id });

    requesterId = reqUser!.id;
    approver1Id = app1!.id;
    approver2Id = app2!.id;

    await withTenantTx(
      tenantId,
      async (tx) => {
        const [adminRole] = await tx
          .insert(roles)
          .values({ tenantId, name: 'Admin', description: '', isSystem: true })
          .returning();
        await tx
          .insert(rolePermissions)
          .values(PERMISSIONS.map((permission) => ({ tenantId, roleId: adminRole!.id, permission })));

        await tx.insert(tenantMemberships).values([
          { tenantId, userId: requesterId, roleId: adminRole!.id, department: 'Eng', status: 'ACTIVE' },
          { tenantId, userId: approver1Id, roleId: adminRole!.id, department: 'Eng', status: 'ACTIVE' },
          { tenantId, userId: approver2Id, roleId: adminRole!.id, department: 'Eng', status: 'ACTIVE' },
        ]);

        await tx.insert(approvalPolicies).values({
          tenantId,
          name: 'Single Step',
          requestType: 'EXPENSE',
          priority: 1,
          conditionsJson: {},
          stepsJson: [{ stepOrder: 1, roleId: adminRole!.id }],
          isActive: true,
        });
      },
      migrator.db,
    );

    const app = await buildApp({ db: runtime.db, jwtSecret: SECRET, skipDbStartupCheck: true });
    const reqToken = await signAccessToken({ sub: requesterId, activeTenantId: tenantId }, SECRET);
    approver1Token = await signAccessToken({ sub: approver1Id, activeTenantId: tenantId }, SECRET);
    approver2Token = await signAccessToken({ sub: approver2Id, activeTenantId: tenantId }, SECRET);

    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/requests',
      headers: { authorization: `Bearer ${reqToken}` },
      payload: {
        requestType: 'EXPENSE',
        title: 'Concurrent Approval Target',
        department: 'Eng',
        category: 'Hardware',
        amountCents: 25_000,
      },
    });
    requestId = created.json().request.id;

    await app.inject({
      method: 'POST',
      url: `/api/v1/requests/${requestId}/submit`,
      headers: { authorization: `Bearer ${reqToken}` },
      payload: { expectedVersion: 1 },
    });

    await app.close();
  });

  afterAll(async () => {
    if (migrator) {
      await migrator.db.delete(organizations).where(eq(organizations.id, tenantId));
      await migrator.db.delete(users).where(eq(users.id, requesterId));
      await migrator.db.delete(users).where(eq(users.id, approver1Id));
      await migrator.db.delete(users).where(eq(users.id, approver2Id));
      await migrator.close();
    }
    if (runtime) {
      await runtime.close();
    }
  });

  it('returns one 200 and one 409 Conflict when two approvers race on version 2', async () => {
    const app = await buildApp({ db: runtime.db, jwtSecret: SECRET, skipDbStartupCheck: true });

    const [res1, res2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/v1/requests/${requestId}/decide`,
        headers: { authorization: `Bearer ${approver1Token}` },
        payload: { expectedVersion: 2, decision: 'APPROVE', comment: 'LGTM 1' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/v1/requests/${requestId}/decide`,
        headers: { authorization: `Bearer ${approver2Token}` },
        payload: { expectedVersion: 2, decision: 'APPROVE', comment: 'LGTM 2' },
      }),
    ]);

    const statuses = [res1.statusCode, res2.statusCode].sort();
    expect(statuses).toEqual([200, 409]);

    const rows = await withTenantTx(
      tenantId,
      async (tx) => tx.select().from(approvalRequests).where(eq(approvalRequests.id, requestId)),
      runtime.db,
    );
    expect(rows[0]?.status).toBe('APPROVED');
    expect(rows[0]?.version).toBe(3);

    await app.close();
  });
});
