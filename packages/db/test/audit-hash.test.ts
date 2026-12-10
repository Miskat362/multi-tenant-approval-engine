import { describe, expect, it } from 'vitest';
import {
  GENESIS_AUDIT_HASH,
  canonicalJson,
  computeAuditHash,
  verifyAuditChain,
  type AuditableRecord,
} from '../src/audit-hash';

describe('canonicalJson', () => {
  it('produces identical strings regardless of object key insertion order', () => {
    const a = { b: 1, a: { y: 'hello', x: true }, list: [{ z: 2, a: 1 }] };
    const b = { a: { x: true, y: 'hello' }, list: [{ a: 1, z: 2 }], b: 1 };

    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  it('handles null and undefined fields deterministically', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});

describe('computeAuditHash & verifyAuditChain', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const actorId = '22222222-2222-4222-8222-222222222222';
  const entityId = '33333333-3333-4333-8333-333333333333';

  function buildChain(): AuditableRecord[] {
    const t1 = new Date('2026-12-01T10:00:00.000Z');
    const t2 = new Date('2026-12-01T10:01:00.000Z');

    const row1Base = {
      tenantId,
      seq: 1,
      actorId,
      action: 'request.created',
      entityType: 'approval_request',
      entityId,
      beforeJson: null,
      afterJson: { status: 'DRAFT', amountCents: 12000 },
      prevHash: GENESIS_AUDIT_HASH,
      createdAt: t1,
    };
    const hash1 = computeAuditHash(row1Base);

    const row2Base = {
      tenantId,
      seq: 2,
      actorId,
      action: 'request.submitted',
      entityType: 'approval_request',
      entityId,
      beforeJson: { status: 'DRAFT' },
      afterJson: { status: 'PENDING_APPROVAL' },
      prevHash: hash1,
      createdAt: t2,
    };
    const hash2 = computeAuditHash(row2Base);

    return [
      { ...row1Base, currentHash: hash1 },
      { ...row2Base, currentHash: hash2 },
    ];
  }

  it('verifies an untampered hash chain', () => {
    const chain = buildChain();
    expect(verifyAuditChain(chain)).toEqual({ valid: true, totalRecords: 2 });
  });

  it('detects payload tampering inside any record', () => {
    const chain = buildChain();
    const tampered = [...chain];
    tampered[0] = {
      ...chain[0]!,
      afterJson: { status: 'DRAFT', amountCents: 99999 },
    };

    const result = verifyAuditChain(tampered);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.brokenAtSeq).toBe(1);
    }
  });

  it('detects broken prev_hash linkage', () => {
    const chain = buildChain();
    const tampered = [...chain];
    tampered[1] = {
      ...chain[1]!,
      prevHash: 'f'.repeat(64),
    };

    const result = verifyAuditChain(tampered);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.brokenAtSeq).toBe(2);
    }
  });
});
