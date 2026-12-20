import {
  GENESIS_AUDIT_HASH,
  auditLogs,
  computeAuditHash,
  desc,
  sql,
  type DbTransaction,
} from '@approval-engine/db';

export interface AppendAuditInput {
  tenantId: string;
  actorId: string | null;
  actorIp: string | null;
  action: string;
  entityType: string;
  entityId: string;
  beforeJson: Record<string, unknown> | null;
  afterJson: Record<string, unknown> | null;
}

export async function appendAuditLog(tx: DbTransaction, input: AppendAuditInput): Promise<void> {
  // Serialize hash-chain appends per tenant without blocking concurrent tenants
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('audit:' || ${input.tenantId}))`);

  const [latest] = await tx
    .select({ seq: auditLogs.seq, currentHash: auditLogs.currentHash })
    .from(auditLogs)
    .orderBy(desc(auditLogs.seq))
    .limit(1);

  const seq = latest ? latest.seq + 1 : 1;
  const prevHash = latest ? latest.currentHash : GENESIS_AUDIT_HASH;
  const createdAt = new Date();

  const currentHash = computeAuditHash({
    tenantId: input.tenantId,
    seq,
    actorId: input.actorId,
    actorIp: input.actorIp,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    beforeJson: input.beforeJson,
    afterJson: input.afterJson,
    prevHash,
    createdAt,
  });

  await tx.insert(auditLogs).values({
    tenantId: input.tenantId,
    seq,
    actorId: input.actorId,
    actorIp: input.actorIp,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    beforeJson: input.beforeJson,
    afterJson: input.afterJson,
    prevHash,
    currentHash,
    createdAt,
  });
}
