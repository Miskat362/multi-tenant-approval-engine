import {
  and,
  approvalPolicies,
  approvalRequests,
  approvalSteps,
  asc,
  desc,
  eq,
  inArray,
  outboxEvents,
  roles,
  users,
  type DbTransaction,
} from '@approval-engine/db';
import {
  canTransition,
  evaluateApprovalPolicy,
  resolveApprovalAction,
  type Permission,
  type RequestStatus,
  type RequestType,
} from '@approval-engine/shared';
import { AppError } from '../lib/errors';
import { checkPermissionSet, type TenantAuthContext } from '../plugins/rbac';
import { appendAuditLog } from './audit.service';

export function permissionFor(
  requestType: RequestType,
  action: 'create' | 'read_own' | 'read_all' | 'approve' | 'cancel',
): Permission {
  const prefix = requestType === 'EXPENSE' ? 'expense' : 'procurement';
  return `${prefix}:${action}` as Permission;
}

export function assertCanReadRequest(
  permissions: ReadonlySet<Permission>,
  userId: string,
  requestType: RequestType,
  requesterId: string,
): void {
  if (permissions.has(permissionFor(requestType, 'read_all'))) {
    return;
  }
  if (permissions.has(permissionFor(requestType, 'read_own')) && requesterId === userId) {
    return;
  }
  throw new AppError(403, 'ERR_FORBIDDEN', 'You do not have access to view this request');
}

export function assertCanApproveStep(params: {
  actorId: string;
  actorRoleId: string;
  requesterId: string;
  requiredRoleId: string;
  requiredRoleName: string;
}): void {
  if (params.actorId === params.requesterId) {
    throw new AppError(403, 'ERR_SELF_APPROVAL_FORBIDDEN', 'Self-approval is not permitted');
  }
  if (params.actorRoleId !== params.requiredRoleId) {
    throw new AppError(
      403,
      'ERR_ROLE_MISMATCH',
      `Current step requires role ${params.requiredRoleName}`,
    );
  }
}

export function assertOptimisticLockUpdated<T>(row: T | undefined): T {
  if (!row) {
    throw new AppError(
      409,
      'ERR_CONCURRENT_MODIFICATION',
      'Request was modified concurrently; refresh and retry with latest version',
    );
  }
  return row;
}

export async function listVisibleRequests(tx: DbTransaction, ctx: TenantAuthContext) {
  const rows = await tx
    .select({
      request: approvalRequests,
      requesterName: users.fullName,
      requesterEmail: users.email,
    })
    .from(approvalRequests)
    .innerJoin(users, eq(users.id, approvalRequests.requesterId))
    .orderBy(desc(approvalRequests.createdAt));

  return rows
    .filter(({ request }) => {
      if (ctx.permissions.has(permissionFor(request.requestType, 'read_all'))) {
        return true;
      }
      return (
        ctx.permissions.has(permissionFor(request.requestType, 'read_own')) &&
        request.requesterId === ctx.userId
      );
    })
    .map(({ request, requesterName, requesterEmail }) => ({
      ...request,
      requesterName,
      requesterEmail,
    }));
}

export async function getRequestDetail(
  tx: DbTransaction,
  ctx: TenantAuthContext,
  requestId: string,
) {
  const [row] = await tx
    .select({
      request: approvalRequests,
      requesterName: users.fullName,
      requesterEmail: users.email,
    })
    .from(approvalRequests)
    .innerJoin(users, eq(users.id, approvalRequests.requesterId))
    .where(eq(approvalRequests.id, requestId))
    .limit(1);

  if (!row) {
    throw new AppError(404, 'ERR_NOT_FOUND', 'Approval request not found');
  }

  assertCanReadRequest(
    ctx.permissions,
    ctx.userId,
    row.request.requestType,
    row.request.requesterId,
  );

  const steps = await tx
    .select({
      id: approvalSteps.id,
      stepOrder: approvalSteps.stepOrder,
      requiredRoleId: approvalSteps.requiredRoleId,
      requiredRoleName: approvalSteps.requiredRoleName,
      status: approvalSteps.status,
      actedById: approvalSteps.actedById,
      actedByName: users.fullName,
      comment: approvalSteps.comment,
      actedAt: approvalSteps.actedAt,
    })
    .from(approvalSteps)
    .leftJoin(users, eq(users.id, approvalSteps.actedById))
    .where(eq(approvalSteps.requestId, requestId))
    .orderBy(asc(approvalSteps.stepOrder));

  return {
    request: {
      ...row.request,
      requesterName: row.requesterName,
      requesterEmail: row.requesterEmail,
    },
    steps,
  };
}

export async function createDraftRequest(
  tx: DbTransaction,
  ctx: TenantAuthContext,
  actorIp: string | null,
  input: {
    requestType: RequestType;
    title: string;
    description: string;
    department: string;
    category: string;
    amountCents: number;
    currency: string;
    metadata: Record<string, unknown>;
  },
) {
  checkPermissionSet(ctx, [permissionFor(input.requestType, 'create')]);

  const [created] = await tx
    .insert(approvalRequests)
    .values({
      tenantId: ctx.tenantId,
      requesterId: ctx.userId,
      requestType: input.requestType,
      title: input.title,
      description: input.description,
      department: input.department,
      category: input.category,
      amountCents: input.amountCents,
      currency: input.currency,
      metadataJson: input.metadata,
      status: 'DRAFT',
      version: 1,
    })
    .returning();

  await appendAuditLog(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorIp,
    action: 'request.created',
    entityType: 'approval_request',
    entityId: created!.id,
    beforeJson: null,
    afterJson: {
      requestType: created!.requestType,
      title: created!.title,
      amountCents: String(created!.amountCents),
      department: created!.department,
      status: created!.status,
    },
  });

  return created!;
}

async function emitOutboxEvent(
  tx: DbTransaction,
  params: {
    tenantId: string;
    aggregateId: string;
    eventType: string;
    version: number;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  await tx.insert(outboxEvents).values({
    tenantId: params.tenantId,
    aggregateType: 'approval_request',
    aggregateId: params.aggregateId,
    eventType: params.eventType,
    payloadJson: params.payload,
    idempotencyKey: `approval_request:${params.aggregateId}:${params.eventType}:v${params.version}`,
    status: 'PENDING',
  });
}

export async function submitRequest(
  tx: DbTransaction,
  ctx: TenantAuthContext,
  actorIp: string | null,
  requestId: string,
  expectedVersion: number,
) {
  const [existing] = await tx
    .select()
    .from(approvalRequests)
    .where(eq(approvalRequests.id, requestId))
    .limit(1);

  if (!existing) {
    throw new AppError(404, 'ERR_NOT_FOUND', 'Approval request not found');
  }
  checkPermissionSet(ctx, [permissionFor(existing.requestType, 'create')]);
  if (existing.requesterId !== ctx.userId) {
    throw new AppError(403, 'ERR_FORBIDDEN', 'Only the requester can submit this request');
  }
  if (!canTransition(existing.status, 'SUBMIT')) {
    throw new AppError(409, 'ERR_INVALID_STATE', `Cannot submit request in ${existing.status} state`);
  }

  const policies = await tx
    .select()
    .from(approvalPolicies)
    .where(
      and(
        eq(approvalPolicies.requestType, existing.requestType),
        eq(approvalPolicies.isActive, true),
      ),
    );

  const matched = evaluateApprovalPolicy(
    policies.map((p) => ({
      id: p.id,
      name: p.name,
      requestType: p.requestType,
      priority: p.priority,
      isActive: p.isActive,
      conditions: p.conditionsJson,
      steps: p.stepsJson,
    })),
    {
      requestType: existing.requestType,
      department: existing.department,
      amountCents: existing.amountCents,
    },
  );

  if (!matched) {
    throw new AppError(
      400,
      'ERR_NO_MATCHING_POLICY',
      'No active approval policy matches this request',
    );
  }

  const stepRoleIds = [...new Set(matched.steps.map((s) => s.roleId))];
  const roleRows = await tx.select().from(roles).where(inArray(roles.id, stepRoleIds));
  const roleNameMap = new Map(roleRows.map((r) => [r.id, r.name]));

  const now = new Date();
  const [updated] = await tx
    .update(approvalRequests)
    .set({
      status: 'PENDING_APPROVAL',
      currentStepOrder: 1,
      policyId: matched.id,
      submittedAt: now,
      updatedAt: now,
      version: existing.version + 1,
    })
    .where(
      and(
        eq(approvalRequests.id, requestId),
        eq(approvalRequests.version, expectedVersion),
      ),
    )
    .returning();

  const next = assertOptimisticLockUpdated(updated);

  const insertedSteps = await tx
    .insert(approvalSteps)
    .values(
      matched.steps.map((step) => ({
        tenantId: ctx.tenantId,
        requestId,
        stepOrder: step.stepOrder,
        requiredRoleId: step.roleId,
        requiredRoleName: roleNameMap.get(step.roleId) ?? 'Unknown Role',
        status: 'PENDING' as const,
      })),
    )
    .returning();

  await appendAuditLog(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorIp,
    action: 'request.submitted',
    entityType: 'approval_request',
    entityId: requestId,
    beforeJson: { status: existing.status, version: existing.version },
    afterJson: {
      status: next.status,
      version: next.version,
      policyId: matched.id,
      stepCount: insertedSteps.length,
    },
  });

  await emitOutboxEvent(tx, {
    tenantId: ctx.tenantId,
    aggregateId: requestId,
    eventType: 'request.submitted',
    version: next.version,
    payload: {
      requestId,
      tenantId: ctx.tenantId,
      requestType: next.requestType,
      title: next.title,
      amountCents: next.amountCents,
      department: next.department,
      status: next.status,
      version: next.version,
    },
  });

  return { request: next, steps: insertedSteps };
}

export async function decideRequestStep(
  tx: DbTransaction,
  ctx: TenantAuthContext,
  actorIp: string | null,
  requestId: string,
  input: {
    expectedVersion: number;
    decision: 'APPROVE' | 'REJECT';
    comment?: string;
  },
) {
  const [existing] = await tx
    .select()
    .from(approvalRequests)
    .where(eq(approvalRequests.id, requestId))
    .limit(1);

  if (!existing) {
    throw new AppError(404, 'ERR_NOT_FOUND', 'Approval request not found');
  }

  checkPermissionSet(ctx, [permissionFor(existing.requestType, 'approve')]);

  const lifecycleAction = input.decision === 'APPROVE' ? 'APPROVE_STEP' : 'REJECT_STEP';
  if (!canTransition(existing.status, lifecycleAction) || existing.currentStepOrder === null) {
    throw new AppError(
      409,
      'ERR_INVALID_STATE',
      `Cannot ${input.decision.toLowerCase()} request in ${existing.status} state`,
    );
  }

  const steps = await tx
    .select()
    .from(approvalSteps)
    .where(eq(approvalSteps.requestId, requestId))
    .orderBy(asc(approvalSteps.stepOrder));

  const currentStep = steps.find((s) => s.stepOrder === existing.currentStepOrder);
  if (!currentStep) {
    throw new AppError(500, 'ERR_CORRUPT_STEPS', 'Current approval step is missing');
  }

  assertCanApproveStep({
    actorId: ctx.userId,
    actorRoleId: ctx.roleId,
    requesterId: existing.requesterId,
    requiredRoleId: currentStep.requiredRoleId,
    requiredRoleName: currentStep.requiredRoleName,
  });

  const outcome = resolveApprovalAction({
    currentStatus: existing.status,
    currentStepOrder: existing.currentStepOrder,
    totalSteps: steps.length,
    decision: input.decision,
  });

  const now = new Date();
  const [updated] = await tx
    .update(approvalRequests)
    .set({
      status: outcome.nextStatus as RequestStatus,
      currentStepOrder: outcome.nextStepOrder,
      resolvedAt: outcome.isResolved ? now : null,
      updatedAt: now,
      version: existing.version + 1,
    })
    .where(
      and(
        eq(approvalRequests.id, requestId),
        eq(approvalRequests.version, input.expectedVersion),
      ),
    )
    .returning();

  const next = assertOptimisticLockUpdated(updated);

  await tx
    .update(approvalSteps)
    .set({
      status: input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED',
      actedById: ctx.userId,
      comment: input.comment ?? null,
      actedAt: now,
    })
    .where(eq(approvalSteps.id, currentStep.id));

  if (input.decision === 'REJECT') {
    const remainingIds = steps
      .filter((s) => s.stepOrder > currentStep.stepOrder && s.status === 'PENDING')
      .map((s) => s.id);
    if (remainingIds.length > 0) {
      await tx
        .update(approvalSteps)
        .set({ status: 'SKIPPED' })
        .where(inArray(approvalSteps.id, remainingIds));
    }
  }

  await appendAuditLog(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorIp,
    action: outcome.eventType,
    entityType: 'approval_request',
    entityId: requestId,
    beforeJson: {
      status: existing.status,
      currentStepOrder: existing.currentStepOrder,
      version: existing.version,
    },
    afterJson: {
      status: next.status,
      currentStepOrder: next.currentStepOrder,
      version: next.version,
      decidedStepOrder: currentStep.stepOrder,
      decision: input.decision,
      comment: input.comment ?? null,
    },
  });

  await emitOutboxEvent(tx, {
    tenantId: ctx.tenantId,
    aggregateId: requestId,
    eventType: outcome.eventType,
    version: next.version,
    payload: {
      requestId,
      tenantId: ctx.tenantId,
      requestType: next.requestType,
      title: next.title,
      amountCents: next.amountCents,
      status: next.status,
      stepOrder: currentStep.stepOrder,
      actorId: ctx.userId,
      comment: input.comment ?? null,
      version: next.version,
    },
  });

  return next;
}

export async function cancelRequest(
  tx: DbTransaction,
  ctx: TenantAuthContext,
  actorIp: string | null,
  requestId: string,
  expectedVersion: number,
) {
  const [existing] = await tx
    .select()
    .from(approvalRequests)
    .where(eq(approvalRequests.id, requestId))
    .limit(1);

  if (!existing) {
    throw new AppError(404, 'ERR_NOT_FOUND', 'Approval request not found');
  }

  const canCancel =
    existing.requesterId === ctx.userId ||
    ctx.permissions.has(permissionFor(existing.requestType, 'cancel'));
  if (!canCancel) {
    throw new AppError(403, 'ERR_FORBIDDEN', 'You do not have permission to cancel this request');
  }

  if (!canTransition(existing.status, 'CANCEL')) {
    throw new AppError(409, 'ERR_INVALID_STATE', `Cannot cancel request in ${existing.status} state`);
  }

  const now = new Date();
  const [updated] = await tx
    .update(approvalRequests)
    .set({
      status: 'CANCELLED',
      currentStepOrder: null,
      resolvedAt: now,
      updatedAt: now,
      version: existing.version + 1,
    })
    .where(
      and(
        eq(approvalRequests.id, requestId),
        eq(approvalRequests.version, expectedVersion),
      ),
    )
    .returning();

  const next = assertOptimisticLockUpdated(updated);

  await tx
    .update(approvalSteps)
    .set({ status: 'SKIPPED' })
    .where(and(eq(approvalSteps.requestId, requestId), eq(approvalSteps.status, 'PENDING')));

  await appendAuditLog(tx, {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    actorIp,
    action: 'request.cancelled',
    entityType: 'approval_request',
    entityId: requestId,
    beforeJson: { status: existing.status, version: existing.version },
    afterJson: { status: next.status, version: next.version },
  });

  await emitOutboxEvent(tx, {
    tenantId: ctx.tenantId,
    aggregateId: requestId,
    eventType: 'request.cancelled',
    version: next.version,
    payload: {
      requestId,
      tenantId: ctx.tenantId,
      status: next.status,
      actorId: ctx.userId,
      version: next.version,
    },
  });

  return next;
}
