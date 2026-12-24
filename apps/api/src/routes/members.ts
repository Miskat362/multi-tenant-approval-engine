import type { FastifyInstance } from 'fastify';
import {
  asc,
  eq,
  getRuntimeDb,
  roles,
  tenantMemberships,
  users,
} from '@approval-engine/db';
import { AddMemberSchema, UpdateMemberSchema } from '@approval-engine/shared';
import { hashPassword } from '../lib/auth';
import { AppError } from '../lib/errors';
import { makeAuthenticateHook } from '../plugins/auth';
import { makeTenantExecutor } from '../plugins/rbac';
import { appendAuditLog } from '../services/audit.service';
import type { RbacRoutesDeps } from './roles';

export async function registerMembersRoutes(app: FastifyInstance, deps: RbacRoutesDeps): Promise<void> {
  const authenticate = makeAuthenticateHook(deps.jwtSecret, {
    issuer: deps.jwtIssuer,
    audience: deps.jwtAudience,
  });
  const withAuthorizedTenantTx = makeTenantExecutor({
    db: deps.db,
    loadTenantContextFn: deps.loadTenantContextFn,
  });
  const resolveDb = () => deps.db ?? getRuntimeDb();

  app.get('/api/v1/members', { preHandler: authenticate }, async (request) => {
    return withAuthorizedTenantTx(request, ['member:manage'], async (tx) => {
      const rows = await tx
        .select({
          id: tenantMemberships.id,
          userId: tenantMemberships.userId,
          email: users.email,
          fullName: users.fullName,
          roleId: tenantMemberships.roleId,
          roleName: roles.name,
          department: tenantMemberships.department,
          status: tenantMemberships.status,
          createdAt: tenantMemberships.createdAt,
        })
        .from(tenantMemberships)
        .innerJoin(users, eq(users.id, tenantMemberships.userId))
        .innerJoin(roles, eq(roles.id, tenantMemberships.roleId))
        .orderBy(asc(users.fullName));

      return { members: rows };
    });
  });

  app.post('/api/v1/members', { preHandler: authenticate }, async (request, reply) => {
    const body = AddMemberSchema.parse(request.body);
    const db = resolveDb();

    // Ensure target user exists or create with provided credentials before opening tenant tx
    const normalizedEmail = body.email.toLowerCase();
    const [existingUser] = await db
      .select({ id: users.id, email: users.email, fullName: users.fullName })
      .from(users)
      .where(eq(users.email, normalizedEmail))
      .limit(1);

    let targetUser = existingUser;
    if (!targetUser) {
      if (!body.fullName || !body.password) {
        throw new AppError(
          400,
          'ERR_VALIDATION',
          'fullName and password are required when creating a new user account',
        );
      }
      const passwordHash = await hashPassword(body.password);
      const [inserted] = await db
        .insert(users)
        .values({
          email: normalizedEmail,
          fullName: body.fullName,
          passwordHash,
        })
        .returning({ id: users.id, email: users.email, fullName: users.fullName });
      targetUser = inserted!;
    }

    const member = await withAuthorizedTenantTx(request, ['member:manage'], async (tx, ctx) => {
      const [role] = await tx.select().from(roles).where(eq(roles.id, body.roleId)).limit(1);
      if (!role) {
        throw new AppError(400, 'ERR_INVALID_ROLE', 'Role does not exist in this organization');
      }

      const [membership] = await tx
        .insert(tenantMemberships)
        .values({
          tenantId: ctx.tenantId,
          userId: targetUser!.id,
          roleId: body.roleId,
          department: body.department,
          status: 'ACTIVE',
        })
        .returning();

      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'member.added',
        entityType: 'tenant_membership',
        entityId: membership!.id,
        beforeJson: null,
        afterJson: {
          userId: targetUser!.id,
          email: targetUser!.email,
          roleId: body.roleId,
          department: body.department,
        },
      });

      return {
        ...membership!,
        email: targetUser!.email,
        fullName: targetUser!.fullName,
        roleName: role.name,
      };
    });

    return reply.status(201).send({ member });
  });

  app.patch('/api/v1/members/:id', { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    const body = UpdateMemberSchema.parse(request.body);

    const updated = await withAuthorizedTenantTx(request, ['member:manage'], async (tx, ctx) => {
      const [existing] = await tx
        .select()
        .from(tenantMemberships)
        .where(eq(tenantMemberships.id, id))
        .limit(1);

      if (!existing) {
        throw new AppError(404, 'ERR_NOT_FOUND', 'Member not found');
      }

      if (body.roleId) {
        const [role] = await tx.select().from(roles).where(eq(roles.id, body.roleId)).limit(1);
        if (!role) {
          throw new AppError(400, 'ERR_INVALID_ROLE', 'Role does not exist in this organization');
        }
      }

      const [next] = await tx
        .update(tenantMemberships)
        .set({
          roleId: body.roleId ?? existing.roleId,
          department: body.department ?? existing.department,
          status: body.status ?? existing.status,
        })
        .where(eq(tenantMemberships.id, id))
        .returning();

      await appendAuditLog(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorIp: request.ip,
        action: 'member.updated',
        entityType: 'tenant_membership',
        entityId: id,
        beforeJson: {
          roleId: existing.roleId,
          department: existing.department,
          status: existing.status,
        },
        afterJson: {
          roleId: next!.roleId,
          department: next!.department,
          status: next!.status,
        },
      });

      return next!;
    });

    return { member: updated };
  });
}
