import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { signAccessToken } from '../src/lib/auth';
import {
  assertCanApproveStep,
  assertCanReadRequest,
  assertOptimisticLockUpdated,
} from '../src/services/request.service';

const SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '55555555-5555-4555-8555-555555555555';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_LEAD = '33333333-3333-4333-8333-333333333333';
const ROLE_FINANCE = '44444444-4444-4444-8444-444444444444';

describe('request.service guards', () => {
  it('blocks self-approval even when actor holds the step role and approve permission', () => {
    expect(() =>
      assertCanApproveStep({
        actorId: USER_ID,
        actorRoleId: ROLE_LEAD,
        requesterId: USER_ID,
        requiredRoleId: ROLE_LEAD,
        requiredRoleName: 'Team Lead',
      }),
    ).toThrowError(/Self-approval is not permitted/);
  });

  it('blocks approval when actor role does not match current step requiredRoleId', () => {
    expect(() =>
      assertCanApproveStep({
        actorId: OTHER_USER_ID,
        actorRoleId: ROLE_LEAD,
        requesterId: USER_ID,
        requiredRoleId: ROLE_FINANCE,
        requiredRoleName: 'Finance',
      }),
    ).toThrowError(/requires role Finance/);
  });

  it('throws 409 ERR_CONCURRENT_MODIFICATION when optimistic lock update affects 0 rows', () => {
    expect(() => assertOptimisticLockUpdated(undefined)).toThrowError(
      /modified concurrently/i,
    );
  });

  it('enforces read_own vs read_all visibility', () => {
    expect(() =>
      assertCanReadRequest(
        new Set(['expense:read_own']),
        USER_ID,
        'EXPENSE',
        OTHER_USER_ID,
      ),
    ).toThrowError(/do not have access/);

    expect(() =>
      assertCanReadRequest(
        new Set(['expense:read_all']),
        USER_ID,
        'EXPENSE',
        OTHER_USER_ID,
      ),
    ).not.toThrow();
  });
});

describe('requests route validation & RBAC', () => {
  it('rejects rejection decision without a comment (400)', async () => {
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      loadTenantContextFn: async () => ({
        userId: USER_ID,
        tenantId: TENANT_ID,
        roleId: ROLE_LEAD,
        roleName: 'Team Lead',
        department: 'Engineering',
        permissions: new Set(['expense:approve']),
      }),
    });

    const token = await signAccessToken({ sub: USER_ID, activeTenantId: TENANT_ID }, SECRET);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/requests/66666666-6666-4666-8666-666666666666/decide',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        expectedVersion: 2,
        decision: 'REJECT',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ERR_VALIDATION');
    await app.close();
  });

  it('rejects request creation when caller lacks create permission (403)', async () => {
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      loadTenantContextFn: async () => ({
        userId: USER_ID,
        tenantId: TENANT_ID,
        roleId: ROLE_FINANCE,
        roleName: 'Finance',
        department: 'Finance',
        permissions: new Set(['expense:read_all', 'expense:approve']),
      }),
    });

    const token = await signAccessToken({ sub: USER_ID, activeTenantId: TENANT_ID }, SECRET);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/requests',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        requestType: 'EXPENSE',
        title: 'Team Lunch',
        department: 'Engineering',
        category: 'Meals',
        amountCents: 12000,
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ERR_FORBIDDEN');
    await app.close();
  });
});
