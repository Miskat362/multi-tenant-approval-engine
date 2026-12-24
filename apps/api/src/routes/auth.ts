import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  eq,
  getRuntimeDb,
  getUserTenants,
  organizations,
  rolePermissions,
  roles,
  sql,
  tenantMemberships,
  users,
  withTenantTx,
  type DbInstance,
  type UserTenantSummary,
} from '@approval-engine/db';
import { LoginSchema, PERMISSIONS, RegisterSchema, SwitchTenantSchema } from '@approval-engine/shared';
import type { CookieSameSite } from '../env';
import {
  getDummyPasswordHash,
  hashPassword,
  signAccessToken,
  verifyPassword,
} from '../lib/auth';
import { AppError } from '../lib/errors';
import {
  clearAuthCookie,
  makeAuthenticateHook,
  setAuthCookie,
} from '../plugins/auth';

export interface AuthRoutesDeps {
  jwtSecret: string;
  jwtIssuer?: string;
  jwtAudience?: string;
  jwtExpiresIn?: string;
  cookieSameSite: CookieSameSite;
  cookieSecure: boolean;
  cookieMaxAgeSeconds: number;
  authIpRateLimitMax: number;
  db?: DbInstance;
  getUserTenantsFn?: (userId: string) => Promise<UserTenantSummary[]>;
}

function toSlug(orgName: string): string {
  const base = orgName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `${base || 'org'}-${randomBytes(3).toString('hex')}`;
}

function authRateLimitKey(request: FastifyRequest): string {
  const body = request.body as { email?: unknown } | undefined;
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  return email ? `${request.ip}:${email}` : request.ip;
}

function authRateLimitConfig() {
  return {
    rateLimit: {
      max: 5,
      timeWindow: '1 minute',
      hook: 'preHandler' as const,
      keyGenerator: authRateLimitKey,
    },
  };
}

function makeIpRateLimitPreHandler(app: FastifyInstance, max: number) {
  const checkIpLimit = app.createRateLimit({
    max,
    timeWindow: '1 minute',
    keyGenerator: (request) => request.ip,
  });

  return async function ipRateLimitPreHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const result = await checkIpLimit(request);
    if (result.isAllowed || !result.isExceeded) {
      return;
    }
    reply.header('retry-after', result.ttlInSeconds);
    throw new AppError(429, 'ERR_RATE_LIMITED', 'Too many requests', {
      retryAfterSeconds: result.ttlInSeconds,
    });
  };
}

function invalidCredentials(): AppError {
  return new AppError(401, 'ERR_INVALID_CREDENTIALS', 'Invalid email or password');
}

export async function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): Promise<void> {
  const resolveDb = (): DbInstance => deps.db ?? getRuntimeDb();
  const listTenants = (userId: string): Promise<UserTenantSummary[]> =>
    deps.getUserTenantsFn ? deps.getUserTenantsFn(userId) : getUserTenants(userId, resolveDb());
  const jwtOptions = {
    issuer: deps.jwtIssuer,
    audience: deps.jwtAudience,
    expiresIn: deps.jwtExpiresIn,
  };
  const cookieConfig = {
    sameSite: deps.cookieSameSite,
    secure: deps.cookieSecure,
    maxAgeSeconds: deps.cookieMaxAgeSeconds,
  };
  const authenticate = makeAuthenticateHook(deps.jwtSecret, jwtOptions);
  const ipRateLimitPreHandler = makeIpRateLimitPreHandler(app, deps.authIpRateLimitMax);

  app.post(
    '/api/v1/auth/register',
    { preHandler: [ipRateLimitPreHandler], config: authRateLimitConfig() },
    async (request, reply) => {
      const body = RegisterSchema.parse(request.body);
      const db = resolveDb();

      const existing = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, body.email.toLowerCase()))
        .limit(1);
      if (existing[0]) {
        throw new AppError(409, 'ERR_EMAIL_EXISTS', 'An account with this email already exists');
      }

      const passwordHash = await hashPassword(body.password);
      const [user] = await db
        .insert(users)
        .values({
          email: body.email.toLowerCase(),
          passwordHash,
          fullName: body.fullName,
        })
        .returning({ id: users.id, email: users.email, fullName: users.fullName });

      const [org] = await db
        .insert(organizations)
        .values({
          name: body.organizationName,
          slug: toSlug(body.organizationName),
        })
        .returning();

      await withTenantTx(
        org!.id,
        async (tx) => {
          const [adminRole] = await tx
            .insert(roles)
            .values({
              tenantId: org!.id,
              name: 'Org Admin',
              description: 'Full organization governance and RBAC administration',
              isSystem: true,
            })
            .returning();

          await tx.insert(rolePermissions).values(
            PERMISSIONS.map((permission) => ({
              tenantId: org!.id,
              roleId: adminRole!.id,
              permission,
            })),
          );

          const [employeeRole] = await tx
            .insert(roles)
            .values({
              tenantId: org!.id,
              name: 'Employee',
              description: 'Submit and track own requests',
              isSystem: true,
            })
            .returning();

          await tx.insert(rolePermissions).values(
            (['expense:create', 'expense:read_own', 'expense:cancel', 'procurement:create', 'procurement:read_own', 'procurement:cancel'] as const).map(
              (permission) => ({
                tenantId: org!.id,
                roleId: employeeRole!.id,
                permission,
              }),
            ),
          );

          await tx.insert(tenantMemberships).values({
            tenantId: org!.id,
            userId: user!.id,
            roleId: adminRole!.id,
            department: 'Executive',
            status: 'ACTIVE',
          });
        },
        db,
      );

      const memberships = await listTenants(user!.id);
      const token = await signAccessToken(
        { sub: user!.id, activeTenantId: org!.id },
        deps.jwtSecret,
        jwtOptions,
      );
      setAuthCookie(reply, token, cookieConfig);

      return reply.status(201).send({
        user,
        activeTenantId: org!.id,
        memberships,
        token,
      });
    },
  );

  app.post(
    '/api/v1/auth/login',
    { preHandler: [ipRateLimitPreHandler], config: authRateLimitConfig() },
    async (request, reply) => {
      const body = LoginSchema.parse(request.body);
      const db = resolveDb();
      const email = body.email.toLowerCase();

      const credentials = await db.execute<{
        id: string;
        password_hash: string;
        full_name: string;
      }>(sql`SELECT id, password_hash, full_name FROM get_user_credentials_by_email(${email}::text)`);
      const row = credentials.rows[0];
      const dummyPasswordHash = await getDummyPasswordHash();

      if (!row) {
        await verifyPassword(dummyPasswordHash, body.password);
        throw invalidCredentials();
      }

      const memberships = await listTenants(row.id);
      const activeMemberships = memberships.filter((m) => m.status === 'ACTIVE');
      const selected = body.tenantId
        ? activeMemberships.find((m) => m.tenantId === body.tenantId)
        : activeMemberships[0];

      if (!selected) {
        await verifyPassword(dummyPasswordHash, body.password);
        throw invalidCredentials();
      }

      if (!(await verifyPassword(row.password_hash, body.password))) {
        throw invalidCredentials();
      }

      const user = { id: row.id, email, fullName: row.full_name };
      const token = await signAccessToken(
        { sub: user.id, activeTenantId: selected.tenantId },
        deps.jwtSecret,
        jwtOptions,
      );
      setAuthCookie(reply, token, cookieConfig);

      return reply.send({
        user,
        activeTenantId: selected.tenantId,
        memberships,
        token,
      });
    },
  );

  app.post('/api/v1/auth/switch-tenant', { preHandler: authenticate }, async (request, reply) => {
    const body = SwitchTenantSchema.parse(request.body);
    const memberships = await listTenants(request.auth!.userId);
    const target = memberships.find(
      (m) => m.tenantId === body.tenantId && m.status === 'ACTIVE',
    );

    if (!target) {
      throw new AppError(
        403,
        'ERR_FORBIDDEN',
        'Active membership not found for target organization',
      );
    }

    const token = await signAccessToken(
      { sub: request.auth!.userId, activeTenantId: target.tenantId },
      deps.jwtSecret,
      jwtOptions,
    );
    setAuthCookie(reply, token, cookieConfig);

    return reply.send({
      activeTenantId: target.tenantId,
      membership: target,
      token,
    });
  });

  app.get('/api/v1/auth/me', { preHandler: authenticate }, async (request) => {
    const db = resolveDb();
    const [user] = await db
      .select({ id: users.id, email: users.email, fullName: users.fullName })
      .from(users)
      .where(eq(users.id, request.auth!.userId))
      .limit(1);

    if (!user) {
      throw new AppError(401, 'ERR_UNAUTHORIZED', 'User account not found');
    }

    const memberships = await listTenants(user.id);
    const activeMembership = memberships.find((m) => m.tenantId === request.auth!.activeTenantId);
    const activePermissions = activeMembership
      ? await withTenantTx(
          activeMembership.tenantId,
          async (tx) => {
            const rows = await tx
              .select({ permission: rolePermissions.permission })
              .from(rolePermissions)
              .where(eq(rolePermissions.roleId, activeMembership.roleId));
            return rows.map((r) => r.permission);
          },
          db,
        )
      : [];

    return {
      user,
      activeTenantId: request.auth!.activeTenantId,
      memberships,
      activePermissions,
    };
  });

  app.post('/api/v1/auth/logout', async (_request, reply) => {
    clearAuthCookie(reply, cookieConfig);
    return reply.send({ ok: true });
  });
}
