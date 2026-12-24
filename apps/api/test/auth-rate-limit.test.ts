import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DbInstance } from '@approval-engine/db';
import { buildApp } from '../src/app';

const SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
const WEB_ORIGIN = process.env.WEB_ORIGIN ?? 'http://localhost:3000';

const fakeEmptyDb = {
  execute: async () => ({ rows: [] }),
} as unknown as DbInstance;

async function createApp(): Promise<FastifyInstance> {
  return buildApp({
    skipDbStartupCheck: true,
    jwtSecret: SECRET,
    webOrigin: WEB_ORIGIN,
    db: fakeEmptyDb,
  });
}

describe('auth route rate limiting', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await createApp();
  });

  afterEach(async () => {
    await app.close();
  });

  async function login(email: string, password = 'Password123!') {
    return app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: WEB_ORIGIN },
      payload: { email, password },
    });
  }

  it('returns 429 with Retry-After on the 6th login within a minute (case-insensitive email)', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await login(attempt % 2 === 0 ? 'User@Example.com' : 'user@example.com');
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('ERR_INVALID_CREDENTIALS');
    }

    const sixth = await login('USER@EXAMPLE.COM');
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().error.code).toBe('ERR_RATE_LIMITED');
    const retryAfter = Number(sixth.headers['retry-after']);
    expect(Number.isFinite(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
  });

  it('counts different emails from the same IP separately', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await login('first@example.com');
      expect(res.statusCode).toBe(401);
    }

    const exhausted = await login('first@example.com');
    expect(exhausted.statusCode).toBe(429);

    const otherEmail = await login('second@example.com');
    expect(otherEmail.statusCode).toBe(401);
    expect(otherEmail.json().error.code).toBe('ERR_INVALID_CREDENTIALS');
  });

  it('falls back to IP-only key when email is absent and rate-limits the 6th request', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { origin: WEB_ORIGIN },
        payload: { password: 'Password123!' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('ERR_VALIDATION');
    }

    const sixth = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: WEB_ORIGIN },
      payload: { password: 'Password123!' },
    });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.headers['retry-after']).toBeDefined();
  });

  it('rate-limits register to 5 requests per minute per IP + email', async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        headers: { origin: WEB_ORIGIN },
        payload: { email: 'register@example.com' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('ERR_VALIDATION');
    }

    const sixth = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      headers: { origin: WEB_ORIGIN },
      payload: { email: 'REGISTER@example.com' },
    });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().error.code).toBe('ERR_RATE_LIMITED');
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('resets rate-limit state between fresh app instances/tests', async () => {
    const first = await login('reset@example.com');
    expect(first.statusCode).toBe(401);

    await app.close();
    app = await createApp();

    const afterReset = await login('reset@example.com');
    expect(afterReset.statusCode).toBe(401);
    expect(afterReset.json().error.code).toBe('ERR_INVALID_CREDENTIALS');
  });

  it('ignores client-supplied X-Forwarded-For when TRUST_PROXY is unset/0', async () => {
    await app.close();
    app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: WEB_ORIGIN,
      db: fakeEmptyDb,
      trustProxy: false,
    });

    const requestWithForwardedIp = (index: number) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { origin: WEB_ORIGIN, 'x-forwarded-for': `198.51.100.${index}` },
        payload: { email: 'spoofed@example.com' },
      });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await requestWithForwardedIp(attempt + 1);
      expect(res.statusCode).toBe(400);
    }
    const blocked = await requestWithForwardedIp(99);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('ERR_RATE_LIMITED');
  });

  it('uses only the last proxy-appended X-Forwarded-For hop when TRUST_PROXY=1', async () => {
    await app.close();
    app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      webOrigin: WEB_ORIGIN,
      db: fakeEmptyDb,
      trustProxy: 1,
    });

    const requestWithForwardedChain = (spoofedLeftHop: string, proxyAppendedHop: string) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: {
          origin: WEB_ORIGIN,
          'x-forwarded-for': `${spoofedLeftHop}, ${proxyAppendedHop}`,
        },
        payload: { email: 'proxy@example.com' },
      });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await requestWithForwardedChain(`10.0.0.${attempt + 1}`, '203.0.113.55');
      expect(res.statusCode).toBe(400);
    }

    const sameLastHopDifferentLeft = await requestWithForwardedChain(
      '10.0.0.99',
      '203.0.113.55',
    );
    expect(sameLastHopDifferentLeft.statusCode).toBe(429);

    const differentLastHop = await requestWithForwardedChain('10.0.0.1', '203.0.113.66');
    expect(differentLastHop.statusCode).toBe(400);
  });

  it('applies a looser 30/min IP-only limit across rotating emails on login', async () => {
    for (let attempt = 1; attempt <= 30; attempt += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { origin: WEB_ORIGIN },
        payload: { email: `rotating-${attempt}@example.com` },
      });
      expect(res.statusCode).toBe(400);
    }

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: WEB_ORIGIN },
      payload: { email: 'rotating-31@example.com' },
    });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('ERR_RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });
});
