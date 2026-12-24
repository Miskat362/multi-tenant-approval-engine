import argon2 from 'argon2';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DbInstance } from '@approval-engine/db';
import { buildApp } from '../src/app';
import { getDummyPasswordHash, hashPassword } from '../src/lib/auth';

const SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999';

const ACTIVE_MEMBERSHIP = {
  tenantId: TENANT_ID,
  organizationName: 'Acme Corp',
  organizationSlug: 'acme',
  roleId: ROLE_ID,
  roleName: 'Org Admin',
  department: 'Executive',
  status: 'ACTIVE' as const,
};

function credentialDb(row: {
  id: string;
  password_hash: string;
  full_name: string;
} | null): DbInstance {
  return {
    execute: async () => ({ rows: row ? [row] : [] }),
  } as unknown as DbInstance;
}

async function login(
  app: FastifyInstance,
  email: string,
  password: string,
  tenantId?: string,
) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/auth/login',
    headers: { origin: WEB_ORIGIN },
    payload: { email, password, ...(tenantId ? { tenantId } : {}) },
  });
}

describe('login enumeration and timing hardening', () => {
  let passwordHash: string;
  let dummyPasswordHash: string;

  beforeAll(async () => {
    passwordHash = await hashPassword('Password123!');
    dummyPasswordHash = await getDummyPasswordHash();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('verifies a known email wrong password exactly once with the real hash', async () => {
    const verifySpy = vi.spyOn(argon2, 'verify');
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: WEB_ORIGIN,
      db: credentialDb({
        id: USER_ID,
        password_hash: passwordHash,
        full_name: 'Auth Tester',
      }),
      getUserTenantsFn: async () => [ACTIVE_MEMBERSHIP],
    });
    try {
      const res = await login(app, 'user@example.com', 'WrongPassword!');
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('ERR_INVALID_CREDENTIALS');
      expect(res.json().error.message).toBe('Invalid email or password');
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy.mock.calls[0]?.[0]).toBe(passwordHash);
      expect(verifySpy.mock.calls[0]?.[1]).toBe('WrongPassword!');
    } finally {
      await app.close();
    }
  });

  it('performs exactly one dummy Argon2 verify for an unknown email', async () => {
    const verifySpy = vi.spyOn(argon2, 'verify');
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: WEB_ORIGIN,
      db: credentialDb(null),
    });
    try {
      const res = await login(app, 'missing@example.com', 'SomePassword123!');
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('ERR_INVALID_CREDENTIALS');
      expect(res.json().error.message).toBe('Invalid email or password');
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy.mock.calls[0]?.[0]).toBe(dummyPasswordHash);
      expect(verifySpy.mock.calls[0]?.[1]).toBe('SomePassword123!');
    } finally {
      await app.close();
    }
  });

  it.each([
    ['no memberships', []],
    ['only a suspended membership', [{ ...ACTIVE_MEMBERSHIP, status: 'SUSPENDED' as const }]],
  ])('performs one dummy verify and returns generic 401 for %s', async (_label, memberships) => {
    const verifySpy = vi.spyOn(argon2, 'verify');
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: WEB_ORIGIN,
      db: credentialDb({
        id: USER_ID,
        password_hash: passwordHash,
        full_name: 'Auth Tester',
      }),
      getUserTenantsFn: async () => memberships,
    });
    try {
      const res = await login(app, 'user@example.com', 'Password123!');
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('ERR_INVALID_CREDENTIALS');
      expect(res.json().error.message).toBe('Invalid email or password');
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy.mock.calls[0]?.[0]).toBe(dummyPasswordHash);
    } finally {
      await app.close();
    }
  });

  it('performs one dummy verify and returns generic 401 for a requested tenant without active membership', async () => {
    const verifySpy = vi.spyOn(argon2, 'verify');
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: WEB_ORIGIN,
      db: credentialDb({
        id: USER_ID,
        password_hash: passwordHash,
        full_name: 'Auth Tester',
      }),
      getUserTenantsFn: async () => [ACTIVE_MEMBERSHIP],
    });
    try {
      const res = await login(app, 'user@example.com', 'Password123!', OTHER_TENANT_ID);
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('ERR_INVALID_CREDENTIALS');
      expect(res.json().error.message).toBe('Invalid email or password');
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy.mock.calls[0]?.[0]).toBe(dummyPasswordHash);
    } finally {
      await app.close();
    }
  });

  it('generates the dummy hash at startup with the same Argon2 parameters as a fresh user hash', async () => {
    const freshUserHash = await hashPassword('FreshUserPassword123!');
    const parameters = (hash: string) => hash.split('$').slice(1, 4).join('$');

    expect(parameters(dummyPasswordHash)).toBe(parameters(freshUserHash));
    expect(dummyPasswordHash).not.toBe(freshUserHash);
    expect(getDummyPasswordHash()).toBe(getDummyPasswordHash());
  });
});
