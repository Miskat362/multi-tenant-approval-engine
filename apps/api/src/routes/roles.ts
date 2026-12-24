import type { FastifyInstance } from 'fastify';
import {
  asc,
  eq,
  rolePermissions,
  roles,
  tenantMemberships,
  type DbInstance,
} from '@approval-engine/db';
import { CreateRoleSchema, UpdateRoleSchema } from '@approval-engine/shared';
import { AppError } from '../lib/errors';
import { makeAuthenticateHook } from '../plugins/auth';
import { makeTenantExecutor, type LoadTenantContextFn } from '../plugins/rbac';
import { appendAuditLog } from '../services/audit.service';

export interface RbacRoutesDeps {
  jwtSecret: string;
  jwtIssuer?: string;
  jwtAudience?: string;
  db?: DbInstance;
  loadTenantContextFn?: LoadTenantContextFn;
}

export async function registerRolesRoutes(app: FastifyInstance, deps: RbacRoutesDeps): Promise<void> {
  const authenticate = makeAuthenticateHook(deps.jwtSecret, {
    issuer: deps.jwtIssuer,
    audience: deps.jwtAudience,
  });
  const withAuthorizedTenantTx = makeTenantExecutor({
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });

  app.get('/api/v1/roles', { preHandler: authenticate }, async (request) => {
    return withAuthorizedTenantTx(
      request,
      ['role:manage', 'policy:manage', 'member:manage'],
      async (tx) => {
        const roleRows = await tx.select().from(roles).orderBy(asc(roles.name));
        const permRows = await tx.select().from(rolePermissions);

        const permsByRole = new Map<string, string[]>();
        for (const p of permRows) {
          const list = permsByRole.get(p.roleId) ?? [];
          list.push(p.permission);
          permsByRole.set(p.roleId, list);
        }

        return {
          roles: roleRows.map((role) => ({
            ...role,
            permissions: permsByRole.get(role.id) ?? [],
          })),
        };
      },
      'any',
    );
  });

  app.post('/api/v1/roles', { preHandler: authenticate }, async (request, reply) => {
    const body = CreateRoleSchema.parse(request.body);

    const created = await withAuthorizedTenantTx(request, ['role:manage'], async (tx, ctx) => {
      const [role] = await tx
        .insert(roles)
        .values({
          tenantId: ctx.tenantId,
          name: body.name,
          description: body.description,
          isSystem: false,
        })
        .returning();

      const uniquePerms = [...new Set(body.permissions)];
      await tx.insert(rolePermissions).values(
        uniquePerms.map((permission) => ({
          tenantId: ctx.tenantId,
          roleId: role!.id,
          permission,
        })),
      );

      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'role.created',
        entityType: 'role',
        entityId: role!.id,
        beforeJson: null,
        afterJson: { name: role!.name, permissions: uniquePerms },
      });

      return { ...role!, permissions: uniquePerms };
    });

    return reply.status(201).send({ role: created });
  });

  app.patch('/api/v1/roles/:id', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const body = UpdateRoleSchema.parse(request.body);

    const updated = await withAuthorizedTenantTx(request, ['role:manage'], async (tx, ctx) => {
      const [existing] = await tx.select().from(roles).where(eq(roles.id, id)).limit(1);
      if (!existing) {
        throw new AppError(404, 'ERR_NOT_FOUND', 'Role not found');
      }

      const existingPerms = await tx
        .select({ permission: rolePermissions.permission })
        .from(rolePermissions)
        .where(eq(rolePermissions.roleId, id));

      const [nextRole] = await tx
        .update(roles)
        .set({
          name: body.name ?? existing.name,
          description: body.description ?? existing.description,
        })
        .where(eq(roles.id, id))
        .returning();

      let nextPerms = existingPerms.map((p) => p.permission);
      if (body.permissions) {
        nextPerms = [...new Set(body.permissions)];
        await tx.delete(rolePermissions).where(eq(rolePermissions.roleId, id));
        await tx.insert(rolePermissions).values(
          nextPerms.map((permission) => ({
            tenantId: ctx.tenantId,
            roleId: id,
            permission,
          })),
        );
      }

      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'role.updated',
        entityType: 'role',
        entityId: id,
        beforeJson: {
          name: existing.name,
          description: existing.description,
          permissions: existingPerms.map((p) => p.permission),
        },
        afterJson: {
          name: nextRole!.name,
          description: nextRole!.description,
          permissions: nextPerms,
        },
      });

      return { ...nextRole!, permissions: nextPerms };
    });

    return { role: updated };
  });

  app.delete('/api/v1/roles/:id', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };

    await withAuthorizedTenantTx(request, ['role:manage'], async (tx, ctx) => {
      const [existing] = await tx.select().from(roles).where(eq(roles.id, id)).limit(1);
      if (!existing) {
        throw new AppError(404, 'ERR_NOT_FOUND', 'Role not found');
      }
      if (existing.isSystem) {
        throw new AppError(400, 'ERR_SYSTEM_ROLE', 'System roles cannot be deleted');
      }

      const assigned = await tx
        .select({ id: tenantMemberships.id })
        .from(tenantMemberships)
        .where(eq(tenantMemberships.roleId, id))
        .limit(1);
      if (assigned[0]) {
        throw new AppError(409, 'ERR_ROLE_IN_USE', 'Reassign members before deleting this role');
      }

      await tx.delete(roles).where(eq(roles.id, id));
      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'role.deleted',
        entityType: 'role',
        entityId: id,
        beforeJson: { name: existing.name },
        afterJson: null,
      });
    });

    return { ok: true };
  });
}
