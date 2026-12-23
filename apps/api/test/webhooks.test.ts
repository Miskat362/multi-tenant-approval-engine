import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { signAccessToken } from '../src/lib/auth';

const SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';

describe('POST /api/v1/webhooks URL validation', () => {
  let app: FastifyInstance;
  let token: string;

  beforeAll(async () => {
    app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      loadTenantContextFn: async () => ({
        userId: USER_ID,
        tenantId: TENANT_ID,
        roleId: ROLE_ID,
        roleName: 'Org Admin',
        department: 'Executive',
        permissions: new Set(['webhook:manage']),
      }),
    });
    token = await signAccessToken({ sub: USER_ID, activeTenantId: TENANT_ID }, SECRET);
  });

  afterAll(async () => {
    await app.close();
  });

  it.each([
    ['HTTP URL', 'http://hooks.example.com/webhook'],
    ['credentials', 'https://user:pass@hooks.example.com/webhook'],
    ['fragment', 'https://hooks.example.com/webhook#frag'],
    ['localhost', 'https://localhost/webhook'],
    ['.localhost', 'https://api.localhost/webhook'],
    ['.local', 'https://device.local/webhook'],
    ['.internal', 'https://metadata.google.internal/computeMetadata/v1'],
    ['private IPv4 literal', 'https://10.0.0.1/webhook'],
    ['metadata IP literal', 'https://169.254.169.254/latest/meta-data'],
    ['IPv6 loopback literal', 'https://[::1]/webhook'],
    ['IPv4-mapped private literal', 'https://[::ffff:127.0.0.1]/webhook'],
    ['decimal IPv4 encoding', 'https://2130706433/webhook'],
  ])('rejects %s with a validation error', async (_label, url) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/webhooks',
      headers: { authorization: `Bearer ${token}` },
      payload: { url, subscribedEvents: ['request.approved'] },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('ERR_VALIDATION');
  });
});
