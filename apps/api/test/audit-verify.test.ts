import { describe, expect, it } from 'vitest';
import { GENESIS_AUDIT_HASH, computeAuditHash } from '@approval-engine/db';
import { buildApp } from '../src/app';
import { signAccessToken } from '../src/lib/auth';
import { verifyTenantAuditRecords } from '../src/routes/audit';

const SECRET = 'test-jwt-secret-must-be-at-least-32-chars';
const CHECKPOINT_KEY = 'test-audit-checkpoint-key-at-least-32-bytes';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ROLE_ID = '33333333-3333-4333-8333-333333333333';

describe('audit routes RBAC & chain verification', () => {
  it('enforces audit:read on GET /api/v1/audit and GET /api/v1/audit/verify', async () => {
    const app = await buildApp({
      skipDbStartupCheck: true,
      jwtSecret: SECRET,
      auditCheckpointKey: CHECKPOINT_KEY,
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

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/audit',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(listRes.statusCode).toBe(403);

    const verifyRes = await app.inject({
      method: 'GET',
      url: '/api/v1/audit/verify',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(verifyRes.statusCode).toBe(403);

    await app.close();
  });

  it('verifies untampered records and pinpoints broken seq when tampered', () => {
    const entityId = '44444444-4444-4444-8444-444444444444';
    const t1 = new Date('2026-12-01T12:00:00.000Z');
    const row1 = {
      tenantId: TENANT_ID,
      seq: 1,
      actorId: USER_ID,
      actorIp: '203.0.113.10',
      action: 'request.created',
      entityType: 'approval_request',
      entityId,
      beforeJson: null,
      afterJson: { amountCents: 1000 },
      prevHash: GENESIS_AUDIT_HASH,
      createdAt: t1,
    };
    const hash1 = computeAuditHash(row1);

    expect(verifyTenantAuditRecords([{ ...row1, currentHash: hash1 }])).toEqual({
      valid: true,
      totalRecords: 1,
    });

    const tampered = verifyTenantAuditRecords([
      { ...row1, afterJson: { amountCents: 9999 }, currentHash: hash1 },
    ]);
    expect(tampered.valid).toBe(false);
    if (!tampered.valid) {
      expect(tampered.brokenAtSeq).toBe(1);
      expect(tampered.reason).toBe('CHAIN_BROKEN');
    }
  });
});
