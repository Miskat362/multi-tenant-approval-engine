import { SignJWT } from 'jose';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { signAccessToken, verifyAccessToken } from '../src/lib/auth';

const SECRET =
  'test-jwt-secret-for-phase-6-hardening-must-be-at-least-64-bytes-long-0123456789abcdef';
const OTHER_SECRET =
  'other-jwt-secret-must-be-at-least-32-chars-for-testing-wrong-secret';
const DEFAULT_ISSUER = 'aegisflow-api';
const DEFAULT_AUDIENCE = 'aegisflow-web';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function customToken(options: {
  secret?: string;
  alg?: 'HS256' | 'HS512';
  issuer?: string;
  audience?: string;
  expiration?: number | string | 'omit';
} = {}): Promise<string> {
  const jwt = new SignJWT({ activeTenantId: TENANT_ID })
    .setProtectedHeader({ alg: options.alg ?? 'HS256' })
    .setSubject(USER_ID)
    .setIssuedAt()
    .setIssuer(options.issuer ?? DEFAULT_ISSUER)
    .setAudience(options.audience ?? DEFAULT_AUDIENCE);

  if (options.expiration !== 'omit') {
    jwt.setExpirationTime(
      options.expiration ?? Math.floor(Date.now() / 1000) + 3600,
    );
  }

  return jwt.sign(new TextEncoder().encode(options.secret ?? SECRET));
}

describe('JWT helper hygiene', () => {
  it('signs HS256 tokens with 8h expiry, issuer, and audience defaults', async () => {
    const token = await signAccessToken(
      { sub: USER_ID, activeTenantId: TENANT_ID },
      SECRET,
    );
    const header = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString());
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    expect(header.alg).toBe('HS256');
    expect(payload.iss).toBe(DEFAULT_ISSUER);
    expect(payload.aud).toBe(DEFAULT_AUDIENCE);
    expect(payload.exp).toBeTypeOf('number');
    expect(payload.exp - payload.iat).toBe(8 * 60 * 60);

    const verified = await verifyAccessToken(token, SECRET);
    expect(verified).toEqual({ sub: USER_ID, activeTenantId: TENANT_ID });
  });

  it('supports custom issuer, audience, and expiry and verifies them', async () => {
    const token = await signAccessToken(
      { sub: USER_ID, activeTenantId: TENANT_ID },
      SECRET,
      { issuer: 'custom-issuer', audience: 'custom-audience', expiresIn: '1h' },
    );
    const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    expect(payload.iss).toBe('custom-issuer');
    expect(payload.aud).toBe('custom-audience');
    expect(payload.exp - payload.iat).toBe(60 * 60);

    await expect(
      verifyAccessToken(token, SECRET, {
        issuer: 'custom-issuer',
        audience: 'custom-audience',
      }),
    ).resolves.toEqual({ sub: USER_ID, activeTenantId: TENANT_ID });

    await expect(verifyAccessToken(token, SECRET)).rejects.toThrow();
  });
});

describe('JWT verification rejects invalid tokens with 401', () => {
  let baseApp: FastifyInstance;
  let customClaimsApp: FastifyInstance;

  beforeAll(async () => {
    baseApp = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
    });
    customClaimsApp = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      jwtIssuer: 'custom-issuer',
      jwtAudience: 'custom-audience',
    });
  });

  afterAll(async () => {
    await baseApp.close();
    await customClaimsApp.close();
  });

  async function expectUnauthorized(target: FastifyInstance, token: string) {
    const res = await target.inject({
      method: 'GET',
      url: '/api/v1/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('ERR_UNAUTHORIZED');
  }

  async function expectAuthenticatedPastGuard(target: FastifyInstance, token: string) {
    const res = await target.inject({
      method: 'POST',
      url: '/api/v1/auth/switch-tenant',
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ERR_VALIDATION');
  }

  it('accepts a properly signed token past authentication (reaches route validation)', async () => {
    const token = await signAccessToken(
      { sub: USER_ID, activeTenantId: TENANT_ID },
      SECRET,
    );
    await expectAuthenticatedPastGuard(baseApp, token);
  });

  it.each([
    ['expired token', () => customToken({ expiration: Math.floor(Date.now() / 1000) - 60 })],
    ['wrong secret', () => customToken({ secret: OTHER_SECRET })],
    ['wrong issuer', () => customToken({ issuer: 'https://wrong-issuer.example' })],
    ['wrong audience', () => customToken({ audience: 'wrong-audience' })],
    ['missing exp claim', () => customToken({ expiration: 'omit' })],
    ['wrong algorithm HS512', () => customToken({ alg: 'HS512' })],
    [
      'alg none token',
      async () => {
        const now = Math.floor(Date.now() / 1000);
        const header = base64url({ alg: 'none', typ: 'JWT' });
        const payload = base64url({
          sub: USER_ID,
          activeTenantId: TENANT_ID,
          iss: DEFAULT_ISSUER,
          aud: DEFAULT_AUDIENCE,
          iat: now,
          exp: now + 3600,
        });
        return `${header}.${payload}.`;
      },
    ],
  ])('rejects %s with 401', async (_label, makeToken) => {
    const token = await makeToken();
    await expectUnauthorized(baseApp, token);
  });

  it('verifies configured issuer/audience when built with custom claims', async () => {
    const defaultToken = await signAccessToken(
      { sub: USER_ID, activeTenantId: TENANT_ID },
      SECRET,
    );
    await expectUnauthorized(customClaimsApp, defaultToken);

    const customTokenValue = await signAccessToken(
      { sub: USER_ID, activeTenantId: TENANT_ID },
      SECRET,
      { issuer: 'custom-issuer', audience: 'custom-audience' },
    );
    await expectAuthenticatedPastGuard(customClaimsApp, customTokenValue);
  });
});
