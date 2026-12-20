import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  and,
  asc,
  auditCheckpoints,
  auditLogs,
  computeAuditHash,
  computeCheckpointHmac,
  createAuditCheckpointForTenant,
  createDbClient,
  eq,
  organizations,
  users,
  withTenantTx,
  type DbClientHandle,
} from '@approval-engine/db';
import { buildApp } from '../src/app';
import { signAccessToken } from '../src/lib/auth';
import { appendAuditLog } from '../src/services/audit.service';

const runtimeUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATOR_URL ?? runtimeUrl;
const hasDatabase = Boolean(runtimeUrl && migratorUrl);
const SECRET = 'integration-test-jwt-secret-min-32-chars';
const CHECKPOINT_KEY = 'integration-audit-checkpoint-key-at-least-32-bytes';

if (process.env.CI && !hasDatabase) {
  throw new Error(
    'CI requires DATABASE_URL and DATABASE_MIGRATOR_URL so the audit-integrity suite actually runs',
  );
}

describe.skipIf(!hasDatabase)('Audit checkpoint verification & tamper detection', () => {
  let migrator: DbClientHandle;
  let runtime: DbClientHandle;
  let app: FastifyInstance;
  let userId: string;
  let entityId: string;

  beforeAll(async () => {
    migrator = createDbClient(migratorUrl!);
    runtime = createDbClient(runtimeUrl!);

    const [user] = await migrator.db
      .insert(users)
      .values({
        email: `audit-verify-${randomUUID().slice(0, 8)}@test.dev`,
        passwordHash: 'hash',
        fullName: 'Audit Verifier',
      })
      .returning({ id: users.id });
    userId = user!.id;
    entityId = randomUUID();

    app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      auditCheckpointKey: CHECKPOINT_KEY,
      db: runtime.db,
      loadTenantContextFn: async (requestUserId, tenantId) => ({
        userId: requestUserId,
        tenantId,
        roleId: randomUUID(),
        roleName: 'Auditor',
        department: 'Finance',
        permissions: new Set(['audit:read']),
      }),
    });
  });

  afterAll(async () => {
    await app.close();
    await migrator.close();
    await runtime.close();
  });

  async function createTenant(name: string): Promise<string> {
    const [org] = await migrator.db
      .insert(organizations)
      .values({ name, slug: `${name.toLowerCase().replace(/\s+/g, '-')}-${randomUUID().slice(0, 8)}` })
      .returning({ id: organizations.id });
    return org!.id;
  }

  async function tokenFor(tenantId: string): Promise<string> {
    return signAccessToken({ sub: userId, activeTenantId: tenantId }, SECRET);
  }

  async function seedChain(tenantId: string, count: number): Promise<void> {
    for (let seq = 1; seq <= count; seq += 1) {
      await withTenantTx(
        tenantId,
        async (tx) => {
          await appendAuditLog(tx, {
            tenantId,
            actorId: userId,
            actorIp: '203.0.113.10',
            action: `request.action.${seq}`,
            entityType: 'approval_request',
            entityId,
            beforeJson: seq === 1 ? null : { seq: seq - 1 },
            afterJson: { seq },
          });
        },
        runtime.db,
      );
    }
  }

  async function verify(tenantId: string): Promise<{ statusCode: number; body: unknown }> {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/verify',
      headers: { authorization: `Bearer ${await tokenFor(tenantId)}` },
    });
    return { statusCode: res.statusCode, body: res.json() };
  }

  async function replaceCheckpoints(
    tenantId: string,
    checkpoint: { seq: number; headHash: string; hmac: string },
  ): Promise<void> {
    await withTenantTx(
      tenantId,
      async (tx) => {
        await tx.delete(auditCheckpoints).where(eq(auditCheckpoints.tenantId, tenantId));
        await tx.insert(auditCheckpoints).values({
          tenantId,
          ...checkpoint,
          createdAt: new Date(),
        });
      },
      migrator.db,
    );
  }

  it('verifies a valid chain and checkpoint', async () => {
    const tenantId = await createTenant('Audit Valid');
    await seedChain(tenantId, 3);
    await createAuditCheckpointForTenant(tenantId, CHECKPOINT_KEY, runtime.db);

    expect(await verify(tenantId)).toEqual({
      statusCode: 200,
      body: { valid: true, totalRecords: 3, lastCheckpointSeq: 3 },
    });
  });

  it('detects a rewritten middle row and downstream rehashed chain with CHECKPOINT_MISMATCH', async () => {
    const tenantId = await createTenant('Audit Tamper');
    await seedChain(tenantId, 3);
    await createAuditCheckpointForTenant(tenantId, CHECKPOINT_KEY, runtime.db);

    const rows = await migrator.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, tenantId))
      .orderBy(asc(auditLogs.seq));
    const originalHeadHash = rows[2]!.currentHash;

    const middle = rows[1]!;
    const rewrittenAfter = { seq: 999 };
    const rewrittenHash = computeAuditHash({
      tenantId,
      seq: middle.seq,
      actorId: middle.actorId,
      actorIp: middle.actorIp,
      action: middle.action,
      entityType: middle.entityType,
      entityId: middle.entityId,
      beforeJson: middle.beforeJson,
      afterJson: rewrittenAfter,
      prevHash: middle.prevHash,
      createdAt: middle.createdAt,
    });

    const middleUpdated = await withTenantTx(
      tenantId,
      async (tx) =>
        tx
          .update(auditLogs)
          .set({ afterJson: rewrittenAfter, currentHash: rewrittenHash })
          .where(eq(auditLogs.id, middle.id))
          .returning({ id: auditLogs.id }),
      migrator.db,
    );
    expect(middleUpdated).toHaveLength(1);

    let prevHash = rewrittenHash;
    for (const row of rows.slice(2)) {
      const rehashed = computeAuditHash({
        tenantId,
        seq: row.seq,
        actorId: row.actorId,
        actorIp: row.actorIp,
        action: row.action,
        entityType: row.entityType,
        entityId: row.entityId,
        beforeJson: row.beforeJson,
        afterJson: row.afterJson,
        prevHash,
        createdAt: row.createdAt,
      });
      const downstreamUpdated = await withTenantTx(
        tenantId,
        async (tx) =>
          tx
            .update(auditLogs)
            .set({ prevHash, currentHash: rehashed })
            .where(eq(auditLogs.id, row.id))
            .returning({ id: auditLogs.id }),
        migrator.db,
      );
      expect(downstreamUpdated).toHaveLength(1);
      prevHash = rehashed;
    }

    await replaceCheckpoints(tenantId, {
      seq: 3,
      headHash: originalHeadHash,
      hmac: computeCheckpointHmac(CHECKPOINT_KEY, {
        tenantId,
        seq: 3,
        headHash: originalHeadHash,
      }),
    });

    expect(await verify(tenantId)).toEqual({
      statusCode: 200,
      body: {
        valid: false,
        totalRecords: 3,
        brokenAtSeq: 3,
        reason: 'CHECKPOINT_MISMATCH',
      },
    });
  });

  it('detects deletion of the newest audit rows with TAIL_TRUNCATED', async () => {
    const tenantId = await createTenant('Audit Truncated');
    await seedChain(tenantId, 3);
    await createAuditCheckpointForTenant(tenantId, CHECKPOINT_KEY, runtime.db);

    const rows = await migrator.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, tenantId))
      .orderBy(asc(auditLogs.seq));
    const originalHeadHash = rows[2]!.currentHash;

    const deletedRows = await withTenantTx(
      tenantId,
      async (tx) =>
        tx
          .delete(auditLogs)
          .where(and(eq(auditLogs.tenantId, tenantId), eq(auditLogs.seq, 3)))
          .returning({ id: auditLogs.id }),
      migrator.db,
    );
    expect(deletedRows).toHaveLength(1);

    await replaceCheckpoints(tenantId, {
      seq: 3,
      headHash: originalHeadHash,
      hmac: computeCheckpointHmac(CHECKPOINT_KEY, {
        tenantId,
        seq: 3,
        headHash: originalHeadHash,
      }),
    });

    expect(await verify(tenantId)).toEqual({
      statusCode: 200,
      body: {
        valid: false,
        totalRecords: 2,
        brokenAtSeq: 3,
        reason: 'TAIL_TRUNCATED',
      },
    });
  });

  it('detects a forged checkpoint HMAC with CHECKPOINT_HMAC_INVALID', async () => {
    const tenantId = await createTenant('Audit Forged');
    await seedChain(tenantId, 2);

    const rows = await migrator.db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.tenantId, tenantId))
      .orderBy(asc(auditLogs.seq));
    const headHash = rows[1]!.currentHash;

    await replaceCheckpoints(tenantId, {
      seq: 2,
      headHash,
      hmac: 'f'.repeat(64),
    });

    expect(await verify(tenantId)).toEqual({
      statusCode: 200,
      body: {
        valid: false,
        totalRecords: 2,
        brokenAtSeq: 2,
        reason: 'CHECKPOINT_HMAC_INVALID',
      },
    });
  });
});
