import { describe, expect, it } from 'vitest';
import { hashPassword, signAccessToken, verifyAccessToken, verifyPassword } from '../src/lib/auth';
import { buildApp } from '../src/app';

describe('auth crypto helpers', () => {
  it('hashes and verifies passwords with Argon2id', async () => {
    const hash = await hashPassword('Password123!');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, 'Password123!')).toBe(true);
    expect(await verifyPassword(hash, 'WrongPassword')).toBe(false);
  });

  it('signs and verifies JWT access tokens', async () => {
    const secret = 'test-jwt-secret-must-be-at-least-32-chars';
    const token = await signAccessToken(
      { sub: '11111111-1111-4111-8111-111111111111', activeTenantId: '22222222-2222-4222-8222-222222222222' },
      secret,
    );
    const payload = await verifyAccessToken(token, secret);
    expect(payload.sub).toBe('11111111-1111-4111-8111-111111111111');
    expect(payload.activeTenantId).toBe('22222222-2222-4222-8222-222222222222');
  });
});

describe('auth & health routes', () => {
  it('returns 200 on GET /health', async () => {
    const app = await buildApp({ skipDbStartupCheck: true });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    await app.close();
  });

  it('returns 400 validation error for malformed login body', async () => {
    const app = await buildApp({ skipDbStartupCheck: true });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: process.env.WEB_ORIGIN ?? 'http://localhost:3000' },
      payload: { email: 'not-an-email', password: '' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ERR_VALIDATION');
    await app.close();
  });

  it('returns 401 on GET /api/v1/auth/me without credentials', async () => {
    const app = await buildApp({ skipDbStartupCheck: true });
    const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('returns 403 when switching to a tenant the user does not belong to', async () => {
    const secret = 'test-jwt-secret-must-be-at-least-32-chars';
    const userId = '11111111-1111-4111-8111-111111111111';
    const tenantA = '22222222-2222-4222-8222-222222222222';
    const tenantB = '33333333-3333-4333-8333-333333333333';

    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: secret,
      getUserTenantsFn: async () => [
        {
          tenantId: tenantA,
          organizationName: 'Acme Corp',
          organizationSlug: 'acme',
          roleId: '44444444-4444-4444-8444-444444444444',
          roleName: 'Org Admin',
          department: 'Executive',
          status: 'ACTIVE',
        },
      ],
    });

    const token = await signAccessToken({ sub: userId, activeTenantId: tenantA }, secret);
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/switch-tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: { tenantId: tenantB },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ERR_FORBIDDEN');
    await app.close();
  });
});
