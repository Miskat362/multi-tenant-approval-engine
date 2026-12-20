import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbClient, withTenantTx, type DbClientHandle } from '../src/client';
import { GENESIS_AUDIT_HASH, computeAuditHash } from '../src/audit-hash';
import { approvalRequests, auditLogs, organizations, users } from '../src/schema';

const runtimeUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATOR_URL ?? runtimeUrl;
const hasDatabase = Boolean(runtimeUrl && migratorUrl);

if (process.env.CI && !hasDatabase) {
  throw new Error(
    'CI requires DATABASE_URL and DATABASE_MIGRATOR_URL so the RLS isolation suite actually runs',
  );
}

describe.skipIf(!hasDatabase)('PostgreSQL FORCE RLS & audit_logs immutability', () => {
  let migrator: DbClientHandle;
  let runtime: DbClientHandle;
  let tenantA: string;
  let tenantB: string;
  let userId: string;

  beforeAll(async () => {
    migrator = createDbClient(migratorUrl!);
    runtime = createDbClient(runtimeUrl!);

    const slugA = `test-a-${randomUUID().slice(0, 8)}`;
    const slugB = `test-b-${randomUUID().slice(0, 8)}`;
    const [orgA] = await migrator.db
      .insert(organizations)
      .values({ name: 'Test Tenant A', slug: slugA })
      .returning({ id: organizations.id });
    const [orgB] = await migrator.db
      .insert(organizations)
      .values({ name: 'Test Tenant B', slug: slugB })
      .returning({ id: organizations.id });
    const [user] = await migrator.db
      .insert(users)
      .values({
        email: `rls-${randomUUID().slice(0, 8)}@test.dev`,
        passwordHash: 'hash',
        fullName: 'RLS Tester',
      })
      .returning({ id: users.id });

    tenantA = orgA!.id;
    tenantB = orgB!.id;
    userId = user!.id;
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

  it('provisions app_migrator and app_runtime as non-privileged login roles', async () => {
    const result = await migrator.db.execute<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
    }>(sql`
      SELECT rolname, rolsuper, rolbypassrls, rolcanlogin
      FROM pg_roles
      WHERE rolname IN ('app_migrator', 'app_runtime')
      ORDER BY rolname
    `);

    expect(result.rows).toEqual([
      { rolname: 'app_migrator', rolsuper: false, rolbypassrls: false, rolcanlogin: true },
      { rolname: 'app_runtime', rolsuper: false, rolbypassrls: false, rolcanlogin: true },
    ]);
  });

  it('fails closed when app.current_tenant_id is unset', async () => {
    const rows = await runtime.db.select().from(approvalRequests);
    expect(rows).toEqual([]);

    await expect(
      runtime.db.insert(approvalRequests).values({
        tenantId: tenantA,
        requesterId: userId,
        requestType: 'EXPENSE',
        title: 'Unscoped Insert Attempt',
        department: 'Engineering',
        category: 'Travel',
        amountCents: 1000,
      }),
    ).rejects.toThrow();
  });

  it('isolates reads and cross-tenant writes via SET LOCAL app.current_tenant_id', async () => {
    const createdA = await withTenantTx(
      tenantA,
      async (tx) => {
        const [inserted] = await tx
          .insert(approvalRequests)
          .values({
            tenantId: tenantA,
            requesterId: userId,
            requestType: 'EXPENSE',
            title: 'Tenant A Laptop',
            department: 'Engineering',
            category: 'Hardware',
            amountCents: 150_000,
          })
          .returning();
        return inserted!;
      },
      runtime.db,
    );

    const visibleInB = await withTenantTx(
      tenantB,
      async (tx) => tx.select().from(approvalRequests).where(eq(approvalRequests.id, createdA.id)),
      runtime.db,
    );
    expect(visibleInB).toEqual([]);

    await expect(
      withTenantTx(
        tenantB,
        async (tx) =>
          tx.insert(approvalRequests).values({
            tenantId: tenantA,
            requesterId: userId,
            requestType: 'EXPENSE',
            title: 'Cross-Tenant Spoof',
            department: 'Engineering',
            category: 'Hardware',
            amountCents: 5000,
          }),
        runtime.db,
      ),
    ).rejects.toThrow();
  });

  it('prevents app_runtime from updating or deleting audit_logs', async () => {
    const now = new Date();
    const entityId = randomUUID();
    const hash = computeAuditHash({
      tenantId: tenantA,
      seq: 999,
      actorId: userId,
      actorIp: '127.0.0.1',
      action: 'test.audit',
      entityType: 'approval_request',
      entityId,
      beforeJson: null,
      afterJson: { ok: true },
      prevHash: GENESIS_AUDIT_HASH,
      createdAt: now,
    });

    const inserted = await withTenantTx(
      tenantA,
      async (tx) => {
        const [row] = await tx
          .insert(auditLogs)
          .values({
            tenantId: tenantA,
            seq: 999,
            actorId: userId,
            actorIp: '127.0.0.1',
            action: 'test.audit',
            entityType: 'approval_request',
            entityId,
            beforeJson: null,
            afterJson: { ok: true },
            prevHash: GENESIS_AUDIT_HASH,
            currentHash: hash,
            createdAt: now,
          })
          .returning();
        return row!;
      },
      runtime.db,
    );

    await expect(
      withTenantTx(
        tenantA,
        async (tx) => tx.execute(sql`UPDATE audit_logs SET action = 'tampered' WHERE id = ${inserted.id}`),
        runtime.db,
      ),
    ).rejects.toThrow();

    await expect(
      withTenantTx(
        tenantA,
        async (tx) => tx.execute(sql`DELETE FROM audit_logs WHERE id = ${inserted.id}`),
        runtime.db,
      ),
    ).rejects.toThrow();
  });
});
