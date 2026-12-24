import type { FastifyInstance } from 'fastify';
import {
  asc,
  auditCheckpoints,
  auditLogs,
  desc,
  eq,
  users,
  verifyAuditChain,
  verifyAuditIntegrity,
  type AuditCheckpointRecord,
  type AuditIntegrityResult,
  type AuditVerificationResult,
  type AuditableRecord,
  type DbInstance,
} from '@approval-engine/db';
import { makeAuthenticateHook } from '../plugins/auth';
import { makeTenantExecutor, type LoadTenantContextFn } from '../plugins/rbac';

export interface AuditRoutesDeps {
  jwtSecret: string;
  jwtIssuer?: string;
  jwtAudience?: string;
  auditCheckpointKey: string;
  db?: DbInstance;
  loadTenantContextFn?: LoadTenantContextFn;
}

export function verifyTenantAuditRecords(
  records: ReadonlyArray<AuditableRecord>,
): AuditVerificationResult {
  return verifyAuditChain(records);
}

export function verifyTenantAuditIntegrity(
  records: ReadonlyArray<AuditableRecord>,
  checkpoints: ReadonlyArray<AuditCheckpointRecord>,
  checkpointKey: string,
): AuditIntegrityResult {
  return verifyAuditIntegrity(records, checkpoints, checkpointKey);
}

export async function registerAuditRoutes(
  app: FastifyInstance,
  deps: AuditRoutesDeps,
): Promise<void> {
  const authenticate = makeAuthenticateHook(deps.jwtSecret, {
    issuer: deps.jwtIssuer,
    audience: deps.jwtAudience,
  });
  const withAuthorizedTenantTx = makeTenantExecutor({
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  app.get('/api/v1/audit', { preHandler: authenticate }, async (request) => {
    const query = request.query as { limit?: string; offset?: string };
    const limit = Math.min(Math.max(Number(query.limit ?? '50') || 50, 1), 200);
    const offset = Math.max(Number(query.offset ?? '0') || 0, 0);

    return withAuthorizedTenantTx(request, ['audit:read'], async (tx) => {
      const logs = await tx
        .select({
          id: auditLogs.id,
          seq: auditLogs.seq,
          actorId: auditLogs.actorId,
          actorName: users.fullName,
          actorEmail: users.email,
          actorIp: auditLogs.actorIp,
          action: auditLogs.action,
          entityType: auditLogs.entityType,
          entityId: auditLogs.entityId,
          beforeJson: auditLogs.beforeJson,
          afterJson: auditLogs.afterJson,
          prevHash: auditLogs.prevHash,
          currentHash: auditLogs.currentHash,
          createdAt: auditLogs.createdAt,
        })
        .from(auditLogs)
        .leftJoin(users, eq(users.id, auditLogs.actorId))
        .orderBy(desc(auditLogs.seq))
        .limit(limit)
        .offset(offset);

      return { logs, limit, offset };
    });
  });

  app.get('/api/v1/audit/verify', { preHandler: authenticate }, async (request) => {
    return withAuthorizedTenantTx(request, ['audit:read'], async (tx) => {
      const rows = await tx
        .select({
          tenantId: auditLogs.tenantId,
          seq: auditLogs.seq,
          actorId: auditLogs.actorId,
          actorIp: auditLogs.actorIp,
          action: auditLogs.action,
          entityType: auditLogs.entityType,
          entityId: auditLogs.entityId,
          beforeJson: auditLogs.beforeJson,
          afterJson: auditLogs.afterJson,
          prevHash: auditLogs.prevHash,
          currentHash: auditLogs.currentHash,
          createdAt: auditLogs.createdAt,
        })
        .from(auditLogs)
        .orderBy(asc(auditLogs.seq));

      const checkpoints = await tx
        .select({
          tenantId: auditCheckpoints.tenantId,
          seq: auditCheckpoints.seq,
          headHash: auditCheckpoints.headHash,
          hmac: auditCheckpoints.hmac,
        })
        .from(auditCheckpoints)
        .orderBy(asc(auditCheckpoints.seq));

      return verifyTenantAuditIntegrity(rows, checkpoints, deps.auditCheckpointKey);
    });
  });
}
