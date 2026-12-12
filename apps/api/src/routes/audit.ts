import type { FastifyInstance } from 'fastify';
import {
  asc,
  auditLogs,
  desc,
  eq,
  users,
  verifyAuditChain,
  type AuditVerificationResult,
  type AuditableRecord,
} from '@approval-engine/db';
import { makeAuthenticateHook } from '../plugins/auth';
import { makeTenantExecutor } from '../plugins/rbac';
import type { RbacRoutesDeps } from './roles';

export function verifyTenantAuditRecords(
  records: ReadonlyArray<AuditableRecord>,
): AuditVerificationResult {
  return verifyAuditChain(records);
}

export async function registerAuditRoutes(
  app: FastifyInstance,
  deps: RbacRoutesDeps,
): Promise<void> {
  const authenticate = makeAuthenticateHook(deps.jwtSecret);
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

      return verifyTenantAuditRecords(rows);
    });
  });
}
