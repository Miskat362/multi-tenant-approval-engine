import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDbClient,
  eq,
  organizations,
  rolePermissions,
  roles,
  tenantMemberships,
  users,
  withTenantTx,
  type DbClientHandle,
} from '@approval-engine/db';
import { PERMISSIONS } from '@approval-engine/shared';
import { buildApp } from '../src/app';
import { hashPassword } from '../src/lib/auth';

const runtimeUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATOR_URL ?? runtimeUrl;
const hasDatabase = Boolean(runtimeUrl && migratorUrl);
const SECRET = 'auth-integration-jwt-secret-min-32-chars';
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';

if (process.env.CI && !hasDatabase) {
  throw new Error(
    'CI requires DATABASE_URL and DATABASE_MIGRATOR_URL so the auth integration suite actually runs',
  );
}

describe.skipIf(!hasDatabase)('Auth end-to-end with restricted users table', () => {
  let migrator: DbClientHandle;
  let runtime: DbClientHandle;
  let tenantId: string;
  let userId: string;
  let userEmail: string;
  const demoPassword = 'Password123!';

  beforeAll(async () => {
    migrator = createDbClient(migratorUrl!);
    runtime = createDbClient(runtimeUrl!);

    const [org] = await migrator.db
      .insert(organizations)
      .values({ name: 'Auth Integration Org', slug: `auth-int-${randomUUID().slice(0, 8)}` })
      .returning({ id: organizations.id });
    tenantId = org!.id;

    userEmail = `auth-int-${randomUUID().slice(0, 8)}@test.dev`;
    const passwordHash = await hashPassword(demoPassword);
    const [user] = await migrator.db
      .insert(users)
      .values({ email: userEmail, passwordHash, fullName: 'Auth Tester' })
      .returning({ id: users.id });
    userId = user!.id;

    await withTenantTx(
      tenantId,
      async (tx) => {
        const [adminRole] = await tx
          .insert(roles)
          .values({ tenantId, name: 'Admin', description: '', isSystem: true })
          .returning({ id: roles.id });
        await tx.insert(rolePermissions).values(
          PERMISSIONS.map((permission) => ({
            tenantId,
            roleId: adminRole!.id,
            permission,
          })),
        );
        await tx.insert(tenantMemberships).values({
          tenantId,
          userId,
          roleId: adminRole!.id,
          department: 'Engineering',
          status: 'ACTIVE',
        });
      },
      migrator.db,
    );
  });

  afterAll(async () => {
    if (migrator) {
      await migrator.db.delete(organizations).where(eq(organizations.id, tenantId));
      await migrator.db.delete(users).where(eq(users.id, userId));
      await migrator.close();
    }
    if (runtime) {
      await runtime.close();
    }
  });

  it('logs in, resolves /me, and lists members without direct password_hash access', async () => {
    const app = await buildApp({ db: runtime.db, jwtSecret: SECRET, skipDbStartupCheck: true });
    try {
      const loginRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { origin: WEB_ORIGIN },
        payload: { email: userEmail.toUpperCase(), password: demoPassword },
      });
      expect(loginRes.statusCode).toBe(200);
      const loginBody = loginRes.json();
      expect(loginBody.user).toEqual({ id: userId, email: userEmail, fullName: 'Auth Tester' });
      expect(loginBody.token).toBeTruthy();
      expect(loginBody.memberships).toHaveLength(1);

      const wrongPassword = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { origin: WEB_ORIGIN },
        payload: { email: userEmail, password: 'WrongPassword!' },
      });
      expect(wrongPassword.statusCode).toBe(401);
      expect(wrongPassword.json().error.code).toBe('ERR_INVALID_CREDENTIALS');

      const meRes = await app.inject({
        method: 'GET',
        url: '/api/v1/auth/me',
        headers: { authorization: `Bearer ${loginBody.token}` },
      });
      expect(meRes.statusCode).toBe(200);
      expect(meRes.json().user.email).toBe(userEmail);
      expect(meRes.json().activePermissions.length).toBeGreaterThan(0);

      const membersRes = await app.inject({
        method: 'GET',
        url: '/api/v1/members',
        headers: { authorization: `Bearer ${loginBody.token}` },
      });
      expect(membersRes.statusCode).toBe(200);
      expect(membersRes.json().members).toHaveLength(1);
      expect(membersRes.json().members[0].email).toBe(userEmail);
    } finally {
      await app.close();
    }
  });

  it('registers a new user and rejects a duplicate email under column grants', async () => {
    const app = await buildApp({ db: runtime.db, jwtSecret: SECRET, skipDbStartupCheck: true });
    const email = `register-${randomUUID().slice(0, 8)}@test.dev`;
    let createdUserId: string | undefined;
    let createdTenantId: string | undefined;
    try {
      const payload = {
        email,
        password: demoPassword,
        fullName: 'Register Tester',
        organizationName: 'Register Test Org',
      };
      const first = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        headers: { origin: WEB_ORIGIN },
        payload,
      });
      expect(first.statusCode).toBe(201);
      const body = first.json();
      createdUserId = body.user.id;
      createdTenantId = body.activeTenantId;
      expect(body.user.email).toBe(email);
      expect(body.token).toBeTruthy();
      expect(body.memberships).toHaveLength(1);

      const duplicate = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        headers: { origin: WEB_ORIGIN },
        payload,
      });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json().error.code).toBe('ERR_EMAIL_EXISTS');
    } finally {
      await app.close();
      if (createdTenantId) {
        await migrator.db.delete(organizations).where(eq(organizations.id, createdTenantId));
      }
      if (createdUserId) {
        await migrator.db.delete(users).where(eq(users.id, createdUserId));
      }
    }
  });
});
