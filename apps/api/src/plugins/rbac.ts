import type { FastifyRequest } from 'fastify';
import {
  and,
  eq,
  getRuntimeDb,
  rolePermissions,
  roles,
  tenantMemberships,
  withTenantTx,
  type DbInstance,
  type DbTransaction,
} from '@approval-engine/db';
import type { Permission } from '@approval-engine/shared';
import { AppError } from '../lib/errors';

export interface TenantAuthContext {
  userId: string;
  tenantId: string;
  roleId: string;
  roleName: string;
  department: string;
  permissions: Set<Permission>;
}

export type PermissionCheckMode = 'all' | 'any';

export type LoadTenantContextFn = (
  userId: string,
  tenantId: string,
) => Promise<TenantAuthContext | null>;

export function checkPermissionSet(
  ctx: TenantAuthContext,
  required: ReadonlyArray<Permission>,
  mode: PermissionCheckMode = 'all',
): void {
  if (required.length === 0) {
    return;
  }

  if (mode === 'any') {
    const hasAny = required.some((perm) => ctx.permissions.has(perm));
    if (!hasAny) {
      throw new AppError(
        403,
        'ERR_FORBIDDEN',
        `Missing one of required permissions: ${required.join(', ')}`,
      );
    }
    return;
  }

  for (const perm of required) {
    if (!ctx.permissions.has(perm)) {
      throw new AppError(403, 'ERR_FORBIDDEN', `Missing required permission: ${perm}`);
    }
  }
}

export async function loadTenantContextFromTx(
  tx: DbTransaction,
  userId: string,
  tenantId: string,
): Promise<TenantAuthContext | null> {
  const [membership] = await tx
    .select({
      roleId: tenantMemberships.roleId,
      department: tenantMemberships.department,
      status: tenantMemberships.status,
      roleName: roles.name,
    })
    .from(tenantMemberships)
    .innerJoin(roles, eq(roles.id, tenantMemberships.roleId))
    .where(and(eq(tenantMemberships.tenantId, tenantId), eq(tenantMemberships.userId, userId)))
    .limit(1);

  if (!membership || membership.status !== 'ACTIVE') {
    return null;
  }

  const perms = await tx
    .select({ permission: rolePermissions.permission })
    .from(rolePermissions)
    .where(eq(rolePermissions.roleId, membership.roleId));

  return {
    userId,
    tenantId,
    roleId: membership.roleId,
    roleName: membership.roleName,
    department: membership.department,
    permissions: new Set(perms.map((p) => p.permission as Permission)),
  };
}

export interface TenantExecutorDeps {
  db?: DbInstance;
  loadTenantContextFn?: LoadTenantContextFn;
}

export function makeTenantExecutor(deps: TenantExecutorDeps) {
  const resolveDb = (): DbInstance => deps.db ?? getRuntimeDb();

  return async function withAuthorizedTenantTx<T>(
    request: FastifyRequest,
    requiredPermissions: ReadonlyArray<Permission>,
    fn: (tx: DbTransaction, ctx: TenantAuthContext) => Promise<T>,
    mode: PermissionCheckMode = 'all',
  ): Promise<T> {
    if (!request.auth) {
      throw new AppError(401, 'ERR_UNAUTHORIZED', 'Authentication required');
    }
    const { userId, activeTenantId } = request.auth;

    if (deps.loadTenantContextFn) {
      const ctx = await deps.loadTenantContextFn(userId, activeTenantId);
      if (!ctx) {
        throw new AppError(403, 'ERR_FORBIDDEN', 'Active tenant membership required');
      }
      checkPermissionSet(ctx, requiredPermissions, mode);
      return withTenantTx(activeTenantId, (tx) => fn(tx, ctx), resolveDb());
    }

    return withTenantTx(
      activeTenantId,
      async (tx) => {
        const ctx = await loadTenantContextFromTx(tx, userId, activeTenantId);
        if (!ctx) {
          throw new AppError(403, 'ERR_FORBIDDEN', 'Active tenant membership required');
        }
        checkPermissionSet(ctx, requiredPermissions, mode);
        return fn(tx, ctx);
      },
      resolveDb(),
    );
  };
}
