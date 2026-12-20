import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GENESIS_AUDIT_HASH,
  auditCheckpoints,
  auditLogs,
  computeAuditHash,
  computeCheckpointHmac,
  createDbClient,
  organizations,
  runAuditCheckpointJob,
  users,
  withTenantTx,
  type DbClientHandle,
} from '../src';

const runtimeUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATOR_URL ?? runtimeUrl;
const hasDatabase = Boolean(runtimeUrl && migratorUrl);
const CHECKPOINT_KEY = 'test-audit-checkpoint-key-at-least-32-bytes';

if (process.env.CI && !hasDatabase) {
  throw new Error(
    'CI requires DATABASE_URL and DATABASE_MIGRATOR_URL so the audit-checkpoint suite actually runs',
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

describe.skipIf(!hasDatabase)('Audit checkpoints RLS, privileges & job idempotency', () => {
  let migrator: DbClientHandle;
  let runtime: DbClientHandle;
  let userId: string;
  let entityId: string;

  beforeAll(async () => {
    migrator = createDbClient(migratorUrl!);
    runtime = createDbClient(runtimeUrl!);

    const [user] = await migrator.db
      .insert(users)
      .values({
        email: `checkpoint-${randomUUID().slice(0, 8)}@test.dev`,
        passwordHash: 'hash',
        fullName: 'Checkpoint Tester',
      })
      .returning({ id: users.id });
    userId = user!.id;
    entityId = randomUUID();
  });

  afterAll(async () => {
    await migrator.close();
    await runtime.close();
  });

  async function createTenant(name: string): Promise<string> {
    const [org] = await migrator.db
      .insert(organizations)
      .values({ name, slug: `${name.toLowerCase()}-${randomUUID().slice(0, 8)}` })
      .returning({ id: organizations.id });
    return org!.id;
  }

  async function insertAuditRows(
    tenantId: string,
    count: number,
    startSeq = 1,
    startPrev = GENESIS_AUDIT_HASH,
  ): Promise<{ headSeq: number; headHash: string }> {
    let prevHash = startPrev;
    let headSeq = startSeq - 1;

    for (let i = 0; i < count; i += 1) {
      const seq = startSeq + i;
      const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, seq, 123));
      const currentHash = computeAuditHash({
        tenantId,
        seq,
        actorId: userId,
        actorIp: '127.0.0.1',
        action: 'test.audit',
        entityType: 'approval_request',
        entityId,
        beforeJson: null,
        afterJson: { seq },
        prevHash,
        createdAt,
      });

      await withTenantTx(
        tenantId,
        async (tx) => {
          await tx.insert(auditLogs).values({
            tenantId,
            seq,
            actorId: userId,
            actorIp: '127.0.0.1',
            action: 'test.audit',
            entityType: 'approval_request',
            entityId,
            beforeJson: null,
            afterJson: { seq },
            prevHash,
            currentHash,
            createdAt,
          });
        },
        runtime.db,
      );

      prevHash = currentHash;
      headSeq = seq;
    }

    return { headSeq, headHash: prevHash };
  }

  it('creates one checkpoint per tenant and is idempotent when no new audit rows exist', async () => {
    const tenantId = await createTenant('Checkpoint Idem');
    await insertAuditRows(tenantId, 1);

    await runAuditCheckpointJob({ checkpointKey: CHECKPOINT_KEY, db: runtime.db });

    let rows = await migrator.db
      .select()
      .from(auditCheckpoints)
      .where(eq(auditCheckpoints.tenantId, tenantId))
      .orderBy(asc(auditCheckpoints.seq));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.seq).toBe(1);
    expect(rows[0]!.hmac).toBe(
      computeCheckpointHmac(CHECKPOINT_KEY, {
        tenantId,
        seq: 1,
        headHash: rows[0]!.headHash,
      }),
    );

    const firstId = rows[0]!.id;

    // Second run with no new audit rows must not insert a new checkpoint.
    await runAuditCheckpointJob({ checkpointKey: CHECKPOINT_KEY, db: runtime.db });
    rows = await migrator.db
      .select()
      .from(auditCheckpoints)
      .where(eq(auditCheckpoints.tenantId, tenantId))
      .orderBy(asc(auditCheckpoints.seq));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(firstId);

    // New audit row produces a new checkpoint.
    await insertAuditRows(tenantId, 1, 2, rows[0]!.headHash);
    await runAuditCheckpointJob({ checkpointKey: CHECKPOINT_KEY, db: runtime.db });
    rows = await migrator.db
      .select()
      .from(auditCheckpoints)
      .where(eq(auditCheckpoints.tenantId, tenantId))
      .orderBy(asc(auditCheckpoints.seq));
    expect(rows.map((row) => row.seq)).toEqual([1, 2]);
  });

  it('skips tampered or unlinked heads without affecting other tenants', async () => {
    const tamperedHeadTenant = await createTenant('Checkpoint Tampered Head');
    const tamperedLinkTenant = await createTenant('Checkpoint Tampered Link');
    const healthyTenant = await createTenant('Checkpoint Healthy');

    await insertAuditRows(tamperedHeadTenant, 1);
    await insertAuditRows(tamperedLinkTenant, 2);
    await insertAuditRows(healthyTenant, 1);

    const tamperedHeadRows = await migrator.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, tamperedHeadTenant))
      .orderBy(asc(auditLogs.seq));
    const headUpdate = await withTenantTx(
      tamperedHeadTenant,
      async (tx) =>
        tx
          .update(auditLogs)
          .set({ afterJson: { tampered: true } })
          .where(eq(auditLogs.id, tamperedHeadRows[0]!.id))
          .returning({ id: auditLogs.id }),
      migrator.db,
    );
    expect(headUpdate).toHaveLength(1);

    const tamperedLinkRows = await migrator.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, tamperedLinkTenant))
      .orderBy(asc(auditLogs.seq));
    const linkUpdate = await withTenantTx(
      tamperedLinkTenant,
      async (tx) =>
        tx
          .update(auditLogs)
          .set({ currentHash: 'f'.repeat(64) })
          .where(eq(auditLogs.id, tamperedLinkRows[0]!.id))
          .returning({ id: auditLogs.id }),
      migrator.db,
    );
    expect(linkUpdate).toHaveLength(1);

    await runAuditCheckpointJob({ checkpointKey: CHECKPOINT_KEY, db: runtime.db });

    const tamperedHeadCheckpoints = await migrator.db
      .select()
      .from(auditCheckpoints)
      .where(eq(auditCheckpoints.tenantId, tamperedHeadTenant));
    expect(tamperedHeadCheckpoints).toEqual([]);

    const tamperedLinkCheckpoints = await migrator.db
      .select()
      .from(auditCheckpoints)
      .where(eq(auditCheckpoints.tenantId, tamperedLinkTenant));
    expect(tamperedLinkCheckpoints).toEqual([]);

    const healthyCheckpoints = await migrator.db
      .select()
      .from(auditCheckpoints)
      .where(eq(auditCheckpoints.tenantId, healthyTenant));
    expect(healthyCheckpoints).toHaveLength(1);
    expect(healthyCheckpoints[0]!.seq).toBe(1);
  });

  it('prevents app_runtime from updating or deleting audit_checkpoints', async () => {
    const tenantId = await createTenant('Checkpoint AppendOnly');
    const headHash = 'a'.repeat(64);
    const [checkpoint] = await migrator.db
      .insert(auditCheckpoints)
      .values({
        tenantId,
        seq: 1,
        headHash,
        hmac: computeCheckpointHmac(CHECKPOINT_KEY, { tenantId, seq: 1, headHash }),
        createdAt: new Date(),
      })
      .returning();

    await expectPgErrorCode(
      withTenantTx(
        tenantId,
        async (tx) =>
          tx
            .update(auditCheckpoints)
            .set({ headHash: 'f'.repeat(64) })
            .where(eq(auditCheckpoints.id, checkpoint!.id)),
        runtime.db,
      ),
      '42501',
    );

    await expectPgErrorCode(
      withTenantTx(
        tenantId,
        async (tx) =>
          tx.delete(auditCheckpoints).where(eq(auditCheckpoints.id, checkpoint!.id)),
        runtime.db,
      ),
      '42501',
    );
  });

  it('keeps checkpoints tenant-isolated and fails closed without a tenant context', async () => {
    const tenantA = await createTenant('Checkpoint RLS A');
    const tenantB = await createTenant('Checkpoint RLS B');

    for (const tenantId of [tenantA, tenantB]) {
      const headHash = 'b'.repeat(64);
      await migrator.db.insert(auditCheckpoints).values({
        tenantId,
        seq: 1,
        headHash,
        hmac: computeCheckpointHmac(CHECKPOINT_KEY, { tenantId, seq: 1, headHash }),
        createdAt: new Date(),
      });
    }

    const visibleFromA = await withTenantTx(
      tenantA,
      async (tx) =>
        tx.select().from(auditCheckpoints).where(eq(auditCheckpoints.tenantId, tenantB)),
      runtime.db,
    );
    expect(visibleFromA).toEqual([]);

    const visibleWithoutContext = await runtime.db.select().from(auditCheckpoints);
    expect(visibleWithoutContext).toEqual([]);
  });
});
