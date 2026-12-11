import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { signAccessToken } from '../src/lib/auth';
import { assertStepRolesExist } from '../src/routes/policies';

const SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';
const FOREIGN_ROLE_ID = '99999999-9999-4999-8999-999999999999';

describe('policies route validation & guards', () => {
  it('enforces policy:manage permission on POST /api/v1/policies', async () => {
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
      method: 'POST',
      url: '/api/v1/policies',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        name: 'Standard Expense',
        requestType: 'EXPENSE',
        priority: 10,
        conditions: { minAmountCents: 0 },
        steps: [{ stepOrder: 1, roleId: ROLE_ID }],
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ERR_FORBIDDEN');
    await app.close();
  });

  it('rejects minAmountCents > maxAmountCents and non-sequential steps', async () => {
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      loadTenantContextFn: async () => ({
        userId: USER_ID,
        tenantId: TENANT_ID,
        roleId: ROLE_ID,
        roleName: 'Org Admin',
        department: 'Executive',
        permissions: new Set(['policy:manage']),
      }),
    });

    const token = await signAccessToken({ sub: USER_ID, activeTenantId: TENANT_ID }, SECRET);

    const badBounds = await app.inject({
      method: 'POST',
      url: '/api/v1/policies',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        name: 'Inverted Bounds',
        requestType: 'EXPENSE',
        conditions: { minAmountCents: 50_000, maxAmountCents: 10_000 },
        steps: [{ stepOrder: 1, roleId: ROLE_ID }],
      },
    });
    expect(badBounds.statusCode).toBe(400);

    const badSteps = await app.inject({
      method: 'POST',
      url: '/api/v1/policies',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        name: 'Gapped Steps',
        requestType: 'EXPENSE',
        conditions: {},
        steps: [
          { stepOrder: 1, roleId: ROLE_ID },
          { stepOrder: 3, roleId: ROLE_ID },
        ],
      },
    });
    expect(badSteps.statusCode).toBe(400);

    await app.close();
  });

  it('rejects foreign or non-existent roleIds in assertStepRolesExist', () => {
    expect(() =>
      assertStepRolesExist(
        [
          { stepOrder: 1, roleId: ROLE_ID },
          { stepOrder: 2, roleId: FOREIGN_ROLE_ID },
        ],
        new Set([ROLE_ID]),
      ),
    ).toThrowError(/does not belong to this organization/);
  });
});
