import { desc } from 'drizzle-orm';
import { computeCheckpointHmac } from './audit-hash';
import { getRuntimeDb, withTenantTx, type DbInstance } from './client';
import { auditCheckpoints, auditLogs, organizations } from './schema';

export interface RunAuditCheckpointJobOptions {
  checkpointKey: string;
  db?: DbInstance;
}

export interface RunAuditCheckpointJobResult {
  tenants: number;
  checkpointsCreated: number;
}

export async function createAuditCheckpointForTenant(
  tenantId: string,
  checkpointKey: string,
  db: DbInstance = getRuntimeDb(),
): Promise<boolean> {
  return withTenantTx(
    tenantId,
    async (tx) => {
      const [head] = await tx
        .select({ seq: auditLogs.seq, currentHash: auditLogs.currentHash })
        .from(auditLogs)
        .orderBy(desc(auditLogs.seq))
        .limit(1);

      if (!head) {
        return false;
      }

      const [latest] = await tx
        .select({ seq: auditCheckpoints.seq })
        .from(auditCheckpoints)
        .orderBy(desc(auditCheckpoints.seq))
        .limit(1);

      if (latest && head.seq <= latest.seq) {
        return false;
      }

      const hmac = computeCheckpointHmac(checkpointKey, {
        tenantId,
        seq: head.seq,
        headHash: head.currentHash,
      });

      const inserted = await tx
        .insert(auditCheckpoints)
        .values({
          tenantId,
          seq: head.seq,
          headHash: head.currentHash,
          hmac,
          createdAt: new Date(),
        })
        .onConflictDoNothing({ target: [auditCheckpoints.tenantId, auditCheckpoints.seq] })
        .returning({ id: auditCheckpoints.id });

      return inserted.length > 0;
    },
    db,
  );
}

export async function runAuditCheckpointJob(
  options: RunAuditCheckpointJobOptions,
): Promise<RunAuditCheckpointJobResult> {
  const db = options.db ?? getRuntimeDb();
  const tenants = await db.select({ id: organizations.id }).from(organizations);
  let checkpointsCreated = 0;

  for (const tenant of tenants) {
    try {
      if (await createAuditCheckpointForTenant(tenant.id, options.checkpointKey, db)) {
        checkpointsCreated += 1;
      }
    } catch (err) {
      console.error(`Audit checkpoint failed for tenant ${tenant.id}:`, err);
    }
  }

  return { tenants: tenants.length, checkpointsCreated };
}
