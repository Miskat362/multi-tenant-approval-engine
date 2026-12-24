import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DbInstance } from '@approval-engine/db';
import { buildApp } from '../src/app';
import { AUTH_COOKIE_NAME, hashPassword, signAccessToken } from '../src/lib/auth';

const SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';

const ACTIVE_MEMBERSHIP = {
  tenantId: TENANT_ID,
  organizationName: 'Acme Corp',
  organizationSlug: 'acme',
  roleId: ROLE_ID,
  roleName: 'Org Admin',
  department: 'Executive',
  status: 'ACTIVE' as const,
};

function fakeCredentialsDb(row: {
  id: string;
  password_hash: string;
  full_name: string;
} | null): DbInstance {
  return {
    execute: async () => ({ rows: row ? [row] : [] }),
  } as unknown as DbInstance;
}

function cookieHeader(token: string): string {
  return `${AUTH_COOKIE_NAME}=${token}`;
}

function cookieSecurityAttributes(setCookie: string): string[] {
  return setCookie
    .split(';')
    .map((value) => value.trim().toLowerCase())
    .filter(
      (value) =>
        value === 'httponly' ||
        value === 'secure' ||
        value.startsWith('path=') ||
        value.startsWith('samesite='),
    )
    .sort();
}

function getSetCookie(res: { headers: Record<string, unknown> }): string {
  const value = res.headers['set-cookie'];
  return Array.isArray(value) ? value.join(';') : String(value ?? '');
}

describe('cookie configuration', () => {
  let app: FastifyInstance;
  let passwordHash: string;

  beforeAll(async () => {
    passwordHash = await hashPassword('Password123!');
    app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: WEB_ORIGIN,
      cookieSameSite: 'none',
      cookieSecure: true,
      jwtExpiresIn: '1h',
      db: fakeCredentialsDb({
        id: USER_ID,
        password_hash: passwordHash,
        full_name: 'Auth Tester',
      }),
      getUserTenantsFn: async () => [ACTIVE_MEMBERSHIP],
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('sets HttpOnly, Path=/, SameSite and Secure on login and clears with identical attributes', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: WEB_ORIGIN },
      payload: { email: 'user@example.com', password: 'Password123!' },
    });
    expect(login.statusCode).toBe(200);
    const loginCookie = getSetCookie(login);
    expect(loginCookie).toContain(`${AUTH_COOKIE_NAME}=`);
    expect(loginCookie.toLowerCase()).toContain('httponly');
    expect(loginCookie.toLowerCase()).toContain('path=/');
    expect(loginCookie.toLowerCase()).toContain('samesite=none');
    expect(loginCookie.toLowerCase()).toContain('secure');
    expect(loginCookie.toLowerCase()).toContain('max-age=3600');

    const token = login.json().token as string;
    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { origin: WEB_ORIGIN, cookie: cookieHeader(token) },
    });
    expect(logout.statusCode).toBe(200);
    const clearedCookie = getSetCookie(logout);
    expect(clearedCookie).toContain(`${AUTH_COOKIE_NAME}=;`);
    expect(cookieSecurityAttributes(clearedCookie)).toEqual(
      cookieSecurityAttributes(loginCookie),
    );
  });

  it('omits Secure for non-production lax cookies while keeping HttpOnly and Path=/', async () => {
    const laxApp = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: WEB_ORIGIN,
      cookieSameSite: 'lax',
      cookieSecure: false,
    });
    try {
      const res = await laxApp.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { origin: WEB_ORIGIN, cookie: cookieHeader('stub') },
      });
      expect(res.statusCode).toBe(200);
      const cleared = getSetCookie(res);
      expect(cleared.toLowerCase()).toContain('httponly');
      expect(cleared.toLowerCase()).toContain('path=/');
      expect(cleared.toLowerCase()).toContain('samesite=lax');
      expect(cleared.toLowerCase()).not.toContain('secure');
    } finally {
      await laxApp.close();
    }
  });
});

describe('CORS configuration', () => {
  it('uses the exact WEB_ORIGIN with credentials and never wildcard/reflected origin', async () => {
    const origin = 'https://app.example.com';
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: origin,
    });
    try {
      const allowed = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { origin },
      });
      expect(allowed.statusCode).toBe(200);
      expect(allowed.headers['access-control-allow-origin']).toBe(origin);
      expect(allowed.headers['access-control-allow-credentials']).toBe('true');

      const foreign = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { origin: 'https://evil.example' },
      });
      expect(foreign.headers['access-control-allow-origin']).not.toBe('*');
      expect(foreign.headers['access-control-allow-origin']).not.toBe(
        'https://evil.example',
      );

      const preflight = await app.inject({
        method: 'OPTIONS',
        url: '/api/v1/auth/login',
        headers: {
          origin,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type',
        },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(origin);
      expect(preflight.headers['access-control-allow-credentials']).toBe('true');
      expect(String(preflight.headers['access-control-allow-methods'])).toContain('POST');
    } finally {
      await app.close();
    }
  });
});

describe('CSRF protection', () => {
  async function createApp(): Promise<FastifyInstance> {
    return buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: WEB_ORIGIN,
      getUserTenantsFn: async () => [ACTIVE_MEMBERSHIP],
    });
  }

  it.each([
    ['missing Origin and Referer', {}],
    ['foreign Origin', { origin: 'https://evil.example' }],
    ['foreign Referer', { referer: 'https://evil.example/login' }],
  ])('rejects login/register with %s', async (_label, headers) => {
    const app = await createApp();
    try {
      for (const url of ['/api/v1/auth/login', '/api/v1/auth/register']) {
        const res = await app.inject({
          method: 'POST',
          url,
          headers,
          payload: { email: 'user@example.com' },
        });
        expect(res.statusCode).toBe(403);
        expect(res.json().error.code).toBe('ERR_CSRF');
      }
    } finally {
      await app.close();
    }
  });

  it('allows login/register with matching Origin or Referer', async () => {
    const app = await createApp();
    try {
      const cases: InjectOptions[] = [
        { headers: { origin: WEB_ORIGIN } },
        { headers: { referer: `${WEB_ORIGIN}/login` } },
      ];
      for (const testCase of cases) {
        for (const url of ['/api/v1/auth/login', '/api/v1/auth/register']) {
          const res = await app.inject({
            method: 'POST',
            url,
            headers: testCase.headers,
            payload: { email: 'not-an-email', password: '' },
          });
          expect(res.statusCode).toBe(400);
          expect(res.json().error.code).toBe('ERR_VALIDATION');
        }
      }
    } finally {
      await app.close();
    }
  });

  it('protects cookie-authenticated mutations and requires Origin/Referer match', async () => {
    const app = await createApp();
    const token = await signAccessToken(
      { sub: USER_ID, activeTenantId: TENANT_ID },
      SECRET,
    );
    try {
      const ok = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/switch-tenant',
        headers: { cookie: cookieHeader(token), origin: WEB_ORIGIN },
        payload: { tenantId: TENANT_ID },
      });
      expect(ok.statusCode).toBe(200);

      const okReferer = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/switch-tenant',
        headers: { cookie: cookieHeader(token), referer: `${WEB_ORIGIN}/dashboard` },
        payload: { tenantId: TENANT_ID },
      });
      expect(okReferer.statusCode).toBe(200);

      for (const headers of [
        { cookie: cookieHeader(token), origin: 'https://evil.example' },
        { cookie: cookieHeader(token), origin: 'null' },
        { cookie: cookieHeader(token) },
      ]) {
        const blocked = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/switch-tenant',
          headers,
          payload: { tenantId: TENANT_ID },
        });
        expect(blocked.statusCode).toBe(403);
        expect(blocked.json().error.code).toBe('ERR_CSRF');
      }
    } finally {
      await app.close();
    }
  });

  it('rejects Origin null and host-prefix lookalike Origin/Referer with exact origin checks', async () => {
    const origin = 'https://app.example.com';
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: origin,
    });
    try {
      const attempts: InjectOptions[] = [
        { headers: { origin: 'null' } },
        { headers: { origin: `${origin}.evil.com` } },
        { headers: { referer: `${origin}.evil.com/login` } },
      ];
      for (const attempt of attempts) {
        for (const url of ['/api/v1/auth/login', '/api/v1/auth/register']) {
          const res = await app.inject({
            method: 'POST',
            url,
            headers: attempt.headers,
            payload: { email: 'user@example.com' },
          });
          expect(res.statusCode).toBe(403);
          expect(res.json().error.code).toBe('ERR_CSRF');
        }
      }
    } finally {
      await app.close();
    }
  });

  it('accepts a matching Referer origin with a deep path when Origin is absent', async () => {
    const app = await createApp();
    const token = await signAccessToken(
      { sub: USER_ID, activeTenantId: TENANT_ID },
      SECRET,
    );
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/switch-tenant',
        headers: {
          cookie: cookieHeader(token),
          referer: `${WEB_ORIGIN}/org/acme/requests/123?tab=details`,
        },
        payload: { tenantId: TENANT_ID },
      });
      expect(res.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('does not exempt a cookie request when the Bearer header is invalid', async () => {
    const app = await createApp();
    const token = await signAccessToken(
      { sub: USER_ID, activeTenantId: TENANT_ID },
      SECRET,
    );
    try {
      const invalidBearer = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/switch-tenant',
        headers: {
          cookie: cookieHeader(token),
          authorization: 'Bearer not-a-valid-jwt',
          origin: 'https://evil.example',
        },
        payload: { tenantId: TENANT_ID },
      });
      expect(invalidBearer.statusCode).toBe(403);
      expect(invalidBearer.json().error.code).toBe('ERR_CSRF');

      const validBearer = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/switch-tenant',
        headers: {
          cookie: cookieHeader(token),
          authorization: `Bearer ${token}`,
          origin: 'https://evil.example',
        },
        payload: { tenantId: TENANT_ID },
      });
      expect(validBearer.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('exempts Bearer-authenticated requests from CSRF and leaves safe methods alone', async () => {
    const app = await createApp();
    const token = await signAccessToken(
      { sub: USER_ID, activeTenantId: TENANT_ID },
      SECRET,
    );
    try {
      const bearer = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/switch-tenant',
        headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' },
        payload: { tenantId: TENANT_ID },
      });
      expect(bearer.statusCode).toBe(200);

      const get = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { cookie: cookieHeader(token), origin: 'https://evil.example' },
      });
      expect(get.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
