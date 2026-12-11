import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { signAccessToken } from '../src/lib/auth';
import { checkPermissionSet, type TenantAuthContext } from '../src/plugins/rbac';

const SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';

describe('checkPermissionSet', () => {
  it('throws 403 ERR_FORBIDDEN when required permission is absent', () => {
    const ctx: TenantAuthContext = {
      userId: USER_ID,
      tenantId: TENANT_ID,
      roleId: ROLE_ID,
      roleName: 'Employee',
      department: 'Engineering',
      permissions: new Set(['expense:create', 'expense:read_own']),
    };

    expect(() => checkPermissionSet(ctx, ['role:manage'])).toThrowError(
      /Missing required permission/,
    );
  });

  it('passes when any of the required permissions is present in anyOf mode', () => {
    const ctx: TenantAuthContext = {
      userId: USER_ID,
      tenantId: TENANT_ID,
      roleId: ROLE_ID,
      roleName: 'Employee',
      department: 'Engineering',
      permissions: new Set(['expense:read_own']),
    };

    expect(() =>
      checkPermissionSet(ctx, ['expense:read_all', 'expense:read_own'], 'any'),
    ).not.toThrow();
  });
});

describe('RBAC route enforcement', () => {
  it('returns 403 when caller lacks role:manage on GET /api/v1/roles', async () => {
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      loadTenantContextFn: async () => ({
        userId: USER_ID,
        tenantId: TENANT_ID,
        roleId: ROLE_ID,
        roleName: 'Employee',
        department: 'Engineering',
        permissions: new Set(['expense:create']),
      }),
    });

    const token = await signAccessToken({ sub: USER_ID, activeTenantId: TENANT_ID }, SECRET);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/roles',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ERR_FORBIDDEN');
    await app.close();
  });

  it('returns 403 when membership is suspended or missing', async () => {
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      loadTenantContextFn: async () => null,
    });

    const token = await signAccessToken({ sub: USER_ID, activeTenantId: TENANT_ID }, SECRET);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/members',
      headers: { authorization: `Bearer ${token}` },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ERR_FORBIDDEN');
    await app.close();
  });

  it('returns 400 on POST /api/v1/roles with invalid permission string', async () => {
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      loadTenantContextFn: async () => ({
        userId: USER_ID,
        tenantId: TENANT_ID,
        roleId: ROLE_ID,
        roleName: 'Org Admin',
        department: 'Executive',
        permissions: new Set(['role:manage']),
      }),
    });

    const token = await signAccessToken({ sub: USER_ID, activeTenantId: TENANT_ID }, SECRET);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/roles',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        name: 'Custom Auditor',
        permissions: ['nonexistent:action'],
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ERR_VALIDATION');
    await app.close();
  });
});
