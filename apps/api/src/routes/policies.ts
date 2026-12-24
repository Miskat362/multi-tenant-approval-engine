import type { FastifyInstance } from 'fastify';
import { approvalPolicies, asc, eq, roles } from '@approval-engine/db';
import {
  CreatePolicySchema,
  PolicyConditionSchema,
  UpdatePolicySchema,
  type PolicyStep,
} from '@approval-engine/shared';
import { AppError } from '../lib/errors';
import { makeAuthenticateHook } from '../plugins/auth';
import { makeTenantExecutor } from '../plugins/rbac';
import { appendAuditLog } from '../services/audit.service';
import type { RbacRoutesDeps } from './roles';

export function assertStepRolesExist(
  steps: ReadonlyArray<PolicyStep>,
  validRoleIds: ReadonlySet<string>,
): void {
  for (const step of steps) {
    if (!validRoleIds.has(step.roleId)) {
      throw new AppError(
        400,
        'ERR_INVALID_ROLE',
        `Step ${step.stepOrder} roleId ${step.roleId} does not belong to this organization`,
      );
    }
  }
}

export async function registerPoliciesRoutes(
  app: FastifyInstance,
  deps: RbacRoutesDeps,
): Promise<void> {
  const authenticate = makeAuthenticateHook(deps.jwtSecret, {
    issuer: deps.jwtIssuer,
    audience: deps.jwtAudience,
  });
  const withAuthorizedTenantTx = makeTenantExecutor({
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  app.get('/api/v1/policies', { preHandler: authenticate }, async (request) => {
    return withAuthorizedTenantTx(request, [], async (tx) => {
      const policies = await tx
        .select()
        .from(approvalPolicies)
        .orderBy(asc(approvalPolicies.requestType), asc(approvalPolicies.priority));
      return { policies };
    });
  });

  app.post('/api/v1/policies', { preHandler: authenticate }, async (request, reply) => {
    const body = CreatePolicySchema.parse(request.body);

    const created = await withAuthorizedTenantTx(request, ['policy:manage'], async (tx, ctx) => {
      const tenantRoles = await tx.select({ id: roles.id }).from(roles);
      assertStepRolesExist(body.steps, new Set(tenantRoles.map((r) => r.id)));

      const [policy] = await tx
        .insert(approvalPolicies)
        .values({
          tenantId: ctx.tenantId,
          name: body.name,
          requestType: body.requestType,
          priority: body.priority,
          conditionsJson: body.conditions,
          stepsJson: body.steps,
          isActive: body.isActive,
        })
        .returning();

      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'policy.created',
        entityType: 'approval_policy',
        entityId: policy!.id,
        beforeJson: null,
        afterJson: {
          name: policy!.name,
          requestType: policy!.requestType,
          priority: policy!.priority,
          conditions: policy!.conditionsJson,
          steps: policy!.stepsJson,
        },
      });

      return policy!;
    });

    return reply.status(201).send({ policy: created });
  });

  app.patch('/api/v1/policies/:id', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const body = UpdatePolicySchema.parse(request.body);

    const updated = await withAuthorizedTenantTx(request, ['policy:manage'], async (tx, ctx) => {
      const [existing] = await tx
        .select()
        .from(approvalPolicies)
        .where(eq(approvalPolicies.id, id))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'ERR_NOT_FOUND', 'Approval policy not found');
      }

      if (body.steps) {
        const tenantRoles = await tx.select({ id: roles.id }).from(roles);
        assertStepRolesExist(body.steps, new Set(tenantRoles.map((r) => r.id)));
      }

      const nextConditions = body.conditions
        ? PolicyConditionSchema.parse(body.conditions)
        : existing.conditionsJson;

      const [next] = await tx
        .update(approvalPolicies)
        .set({
          name: body.name ?? existing.name,
          priority: body.priority ?? existing.priority,
          conditionsJson: nextConditions,
          stepsJson: body.steps ?? existing.stepsJson,
          isActive: body.isActive ?? existing.isActive,
          updatedAt: new Date(),
        })
        .where(eq(approvalPolicies.id, id))
        .returning();

      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'policy.updated',
        entityType: 'approval_policy',
        entityId: id,
        beforeJson: {
          name: existing.name,
          priority: existing.priority,
          isActive: existing.isActive,
          conditions: existing.conditionsJson,
          steps: existing.stepsJson,
        },
        afterJson: {
          name: next!.name,
          priority: next!.priority,
          isActive: next!.isActive,
          conditions: next!.conditionsJson,
          steps: next!.stepsJson,
        },
      });

      return next!;
    });

    return { policy: updated };
  });

  app.delete('/api/v1/policies/:id', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };

    await withAuthorizedTenantTx(request, ['policy:manage'], async (tx, ctx) => {
      const [existing] = await tx
        .select()
        .from(approvalPolicies)
        .where(eq(approvalPolicies.id, id))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'ERR_NOT_FOUND', 'Approval policy not found');
      }

      await tx.delete(approvalPolicies).where(eq(approvalPolicies.id, id));
      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'policy.deleted',
        entityType: 'approval_policy',
        entityId: id,
        beforeJson: { name: existing.name, requestType: existing.requestType },
        afterJson: null,
      });
    });

    return { ok: true };
  });
}
