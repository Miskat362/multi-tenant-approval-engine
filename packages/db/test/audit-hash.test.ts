import { describe, expect, it } from 'vitest';
import {
  GENESIS_AUDIT_HASH,
  canonicalJson,
  computeAuditHash,
  computeCheckpointHmac,
  verifyAuditChain,
  verifyAuditIntegrity,
  verifyCheckpointHmac,
  type AuditCheckpointRecord,
  type AuditHashInput,
  type AuditableRecord,
} from '../src/audit-hash';

const tenantId = '11111111-1111-4111-8111-111111111111';
const actorId = '22222222-2222-4222-8222-222222222222';
const otherActorId = '55555555-5555-4555-8555-555555555555';
const entityId = '33333333-3333-4333-8333-333333333333';
const CHECKPOINT_KEY = 'test-audit-checkpoint-key-at-least-32-bytes';

function baseInput(overrides: Partial<AuditHashInput> = {}): AuditHashInput {
  return {
    tenantId,
    seq: 1,
    actorId,
    actorIp: '203.0.113.10',
    action: 'request.created',
    entityType: 'approval_request',
    entityId,
    beforeJson: null,
    afterJson: { status: 'DRAFT', amountCents: '12000' },
    prevHash: GENESIS_AUDIT_HASH,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    ...overrides,
  };
}

function buildChain(length = 3): AuditableRecord[] {
  const rows: AuditableRecord[] = [];
  let prevHash = GENESIS_AUDIT_HASH;

  for (let seq = 1; seq <= length; seq += 1) {
    const input = baseInput({
      seq,
      prevHash,
      action: `request.action.${seq}`,
      createdAt: new Date(`2026-12-01T10:0${seq}:00.000Z`),
    });
    const currentHash = computeAuditHash(input);
    rows.push({ ...input, currentHash });
    prevHash = currentHash;
  }

  return rows;
}

function checkpointFor(
  rows: ReadonlyArray<AuditableRecord>,
  seq: number,
  key = CHECKPOINT_KEY,
): AuditCheckpointRecord {
  const row = rows[seq - 1]!;
  return {
    tenantId: row.tenantId,
    seq,
    headHash: row.currentHash,
    hmac: computeCheckpointHmac(key, {
      tenantId: row.tenantId,
      seq,
      headHash: row.currentHash,
    }),
  };
}

describe('canonicalJson', () => {
  it('produces identical strings regardless of object key insertion order', () => {
    const a = { b: 1, a: { y: 'hello', x: true }, list: [{ z: 2, a: 1 }] };
    const b = { a: { x: true, y: 'hello' }, list: [{ a: 1, z: 2 }], b: 1 };

    expect(canonicalJson(a)).toBe(canonicalJson(b));
  });

  it('handles null, undefined and Date fields deterministically', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson({ at: new Date('2026-12-01T10:00:00.000Z') })).toBe(
      '{"at":"2026-12-01T10:00:00.000Z"}',
    );
  });

  it('normalizes undefined array entries and bigint values', () => {
    expect(canonicalJson([1, undefined, 3])).toBe('[1,null,3]');
    expect(canonicalJson({ amount: 9007199254740993n })).toBe(
      '{"amount":"9007199254740993"}',
    );
    expect(canonicalJson({ amount: 9007199254740993n })).toBe(
      canonicalJson({ amount: '9007199254740993' }),
    );
  });

  it('stays stable across a jsonb-style key reorder and number normalization', () => {
    const original = {
      z: 1,
      amountCents: '9007199254740993',
      ratio: 1.0,
      unicode: '漢字 🚀 café',
      nested: { b: 2, a: [{ y: 'two', x: 'one' }] },
    };
    const jsonbRoundTrip = {
      nested: { a: [{ x: 'one', y: 'two' }], b: 2 },
      unicode: '漢字 🚀 café',
      ratio: 1,
      amountCents: '9007199254740993',
      z: 1,
    };

    expect(canonicalJson(jsonbRoundTrip)).toBe(canonicalJson(original));
    expect(canonicalJson(JSON.parse(JSON.stringify(original)))).toBe(canonicalJson(original));
  });
});

describe('computeAuditHash', () => {
  it('is deterministic for identical input', () => {
    expect(computeAuditHash(baseInput())).toBe(computeAuditHash(baseInput()));
  });

  it('changes when any single field changes', () => {
    const base = baseInput();
    const baseHash = computeAuditHash(base);

    const mutations: Array<[string, Partial<AuditHashInput>]> = [
      ['prevHash', { prevHash: 'f'.repeat(64) }],
      ['tenantId', { tenantId: '99999999-9999-4999-8999-999999999999' }],
      ['seq', { seq: 2 }],
      ['actorId', { actorId: otherActorId }],
      ['actorIp', { actorIp: '198.51.100.7' }],
      ['action', { action: 'request.submitted' }],
      ['entityType', { entityType: 'approval_policy' }],
      ['entityId', { entityId: '77777777-7777-4777-8777-777777777777' }],
      ['beforeJson', { beforeJson: { status: 'DRAFT' } }],
      ['afterJson', { afterJson: { status: 'PENDING_APPROVAL' } }],
      ['createdAt', { createdAt: new Date('2026-12-01T10:00:00.001Z') }],
    ];

    for (const [field, mutation] of mutations) {
      expect(computeAuditHash({ ...base, ...mutation }), `field ${field}`).not.toBe(baseHash);
    }
  });

  it('distinguishes null actor fields from populated values', () => {
    const nullActor = baseInput({ actorId: null, actorIp: null });
    expect(computeAuditHash(nullActor)).not.toBe(computeAuditHash(baseInput()));
    expect(computeAuditHash(nullActor)).not.toBe(
      computeAuditHash(baseInput({ actorId: null, actorIp: '203.0.113.10' })),
    );
  });

  it('resists pipe and quote delimiter collisions', () => {
    const pipeA = baseInput({ action: 'request.created', entityType: 'approval_request' });
    const pipeB = baseInput({ action: 'request.created|approval_request', entityType: '' });
    expect(computeAuditHash(pipeA)).not.toBe(computeAuditHash(pipeB));

    const quoteA = baseInput({ action: 'a"b', entityType: 'c' });
    const quoteB = baseInput({ action: 'a', entityType: 'b"c' });
    expect(computeAuditHash(quoteA)).not.toBe(computeAuditHash(quoteB));
  });

  it('round-trips created_at through ISO serialization for many random millisecond timestamps', () => {
    const timestamps = [
      new Date('2026-12-01T10:00:00.000Z'),
      new Date('2026-12-01T10:00:00.999Z'),
    ];
    const baseMs = Date.UTC(2020, 0, 1);
    for (let i = 0; i < 200; i += 1) {
      timestamps.push(new Date(baseMs + Math.floor(Math.random() * 10 * 365 * 24 * 60 * 60 * 1000)));
    }

    for (const createdAt of timestamps) {
      const input = baseInput({ createdAt });
      const hash = computeAuditHash(input);
      expect(computeAuditHash({ ...input, createdAt: new Date(createdAt.toISOString()) })).toBe(hash);
    }
  });
});

describe('verifyAuditChain', () => {
  it('verifies an untampered hash chain', () => {
    const chain = buildChain();
    expect(verifyAuditChain(chain)).toEqual({ valid: true, totalRecords: 3 });
  });

  it('detects payload tampering inside any record', () => {
    const chain = buildChain();
    const tampered = [...chain];
    tampered[0] = {
      ...chain[0]!,
      afterJson: { status: 'DRAFT', amountCents: '99999' },
    };

    const result = verifyAuditChain(tampered);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.brokenAtSeq).toBe(1);
      expect(result.reason).toBe('CHAIN_BROKEN');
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
      expect(result.reason).toBe('CHAIN_BROKEN');
    }
  });
});

describe('checkpoint HMAC', () => {
  it('is deterministic and bound to tenant, seq and head hash', () => {
    const input = { tenantId, seq: 2, headHash: 'a'.repeat(64) };
    const hmac = computeCheckpointHmac(CHECKPOINT_KEY, input);

    expect(hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(computeCheckpointHmac(CHECKPOINT_KEY, input)).toBe(hmac);
    expect(computeCheckpointHmac(CHECKPOINT_KEY, { ...input, seq: 3 })).not.toBe(hmac);
    expect(computeCheckpointHmac(CHECKPOINT_KEY, { ...input, headHash: 'b'.repeat(64) })).not.toBe(
      hmac,
    );
    expect(computeCheckpointHmac(CHECKPOINT_KEY, { ...input, tenantId: otherActorId })).not.toBe(
      hmac,
    );
    expect(computeCheckpointHmac(`${CHECKPOINT_KEY}-rotated`, input)).not.toBe(hmac);
  });

  it('verifies valid HMACs and rejects forged or malformed ones', () => {
    const input = { tenantId, seq: 2, headHash: 'a'.repeat(64) };
    const hmac = computeCheckpointHmac(CHECKPOINT_KEY, input);

    expect(verifyCheckpointHmac(CHECKPOINT_KEY, { ...input, hmac })).toBe(true);
    expect(verifyCheckpointHmac(CHECKPOINT_KEY, { ...input, hmac: 'f'.repeat(64) })).toBe(false);
    expect(verifyCheckpointHmac(CHECKPOINT_KEY, { ...input, hmac: 'not-hex' })).toBe(false);
    expect(verifyCheckpointHmac(CHECKPOINT_KEY, { ...input, hmac: '' })).toBe(false);
  });
});

describe('verifyAuditIntegrity', () => {
  it('accepts a valid chain with a valid checkpoint', () => {
    const chain = buildChain();
    const checkpoint = checkpointFor(chain, 2);

    expect(verifyAuditIntegrity(chain, [checkpoint], CHECKPOINT_KEY)).toEqual({
      valid: true,
      totalRecords: 3,
      lastCheckpointSeq: 2,
    });
  });

  it('returns CHAIN_BROKEN when a record payload is tampered', () => {
    const chain = buildChain();
    const checkpoint = checkpointFor(chain, 3);
    const tampered = [...chain];
    tampered[1] = { ...chain[1]!, action: 'request.tampered' };

    const result = verifyAuditIntegrity(tampered, [checkpoint], CHECKPOINT_KEY);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe('CHAIN_BROKEN');
      expect(result.brokenAtSeq).toBe(2);
    }
  });

  it('returns CHECKPOINT_HMAC_INVALID when the checkpoint HMAC is forged', () => {
    const chain = buildChain();
    const checkpoint = { ...checkpointFor(chain, 3), hmac: 'f'.repeat(64) };

    const result = verifyAuditIntegrity(chain, [checkpoint], CHECKPOINT_KEY);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe('CHECKPOINT_HMAC_INVALID');
      expect(result.brokenAtSeq).toBe(3);
    }
  });

  it('returns CHECKPOINT_MISMATCH when a validly signed checkpoint points at a different head', () => {
    const chain = buildChain();
    const forgedHead = 'e'.repeat(64);
    const checkpoint: AuditCheckpointRecord = {
      tenantId,
      seq: 3,
      headHash: forgedHead,
      hmac: computeCheckpointHmac(CHECKPOINT_KEY, { tenantId, seq: 3, headHash: forgedHead }),
    };

    const result = verifyAuditIntegrity(chain, [checkpoint], CHECKPOINT_KEY);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe('CHECKPOINT_MISMATCH');
      expect(result.brokenAtSeq).toBe(3);
    }
  });

  it('returns TAIL_TRUNCATED when a checkpoint is newer than the highest audit record', () => {
    const chain = buildChain();
    const checkpoint = checkpointFor(chain, 3);
    const truncated = chain.slice(0, 2);

    const result = verifyAuditIntegrity(truncated, [checkpoint], CHECKPOINT_KEY);
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.reason).toBe('TAIL_TRUNCATED');
      expect(result.brokenAtSeq).toBe(3);
    }
  });

  it('reports lastCheckpointSeq 0 when no checkpoints exist yet', () => {
    const chain = buildChain();
    expect(verifyAuditIntegrity(chain, [], CHECKPOINT_KEY)).toEqual({
      valid: true,
      totalRecords: 3,
      lastCheckpointSeq: 0,
    });
  });
});
