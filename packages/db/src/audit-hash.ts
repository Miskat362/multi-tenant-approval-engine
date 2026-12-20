import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const GENESIS_AUDIT_HASH = '0'.repeat(64);

export interface AuditHashInput {
  tenantId: string;
  seq: number;
  actorId: string | null;
  actorIp: string | null;
  action: string;
  entityType: string;
  entityId: string;
  beforeJson: unknown;
  afterJson: unknown;
  prevHash: string;
  createdAt: Date;
}

export interface AuditableRecord extends AuditHashInput {
  currentHash: string;
}

export interface AuditCheckpointRecord {
  tenantId: string;
  seq: number;
  headHash: string;
  hmac: string;
}

export type AuditChainFailureReason = 'CHAIN_BROKEN';

export type AuditIntegrityFailureReason =
  | AuditChainFailureReason
  | 'CHECKPOINT_HMAC_INVALID'
  | 'CHECKPOINT_MISMATCH'
  | 'TAIL_TRUNCATED';

export type AuditVerificationResult =
  | { valid: true; totalRecords: number }
  | {
      valid: false;
      totalRecords: number;
      brokenAtSeq: number;
      reason: AuditChainFailureReason;
    };

export type AuditIntegrityResult =
  | { valid: true; totalRecords: number; lastCheckpointSeq: number }
  | {
      valid: false;
      totalRecords: number;
      brokenAtSeq?: number;
      reason: AuditIntegrityFailureReason;
    };

export interface CheckpointHmacInput {
  tenantId: string;
  seq: number;
  headHash: string;
}

export interface CheckpointHmacVerificationInput extends CheckpointHmacInput {
  hmac: string;
}

function normalizeCanonical(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : normalizeCanonical(item)));
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  const sorted: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  for (const [k, v] of entries) {
    if (v !== undefined) {
      sorted[k] = normalizeCanonical(v);
    }
  }
  return sorted;
}

export function canonicalJson(value: unknown): string {
  if (value === undefined) {
    return 'null';
  }
  return JSON.stringify(normalizeCanonical(value));
}

export function computeAuditHash(input: AuditHashInput): string {
  const payload = canonicalJson([
    input.prevHash,
    input.tenantId,
    String(input.seq),
    input.actorId ?? null,
    input.actorIp ?? null,
    input.action,
    input.entityType,
    input.entityId,
    input.beforeJson ?? null,
    input.afterJson ?? null,
    input.createdAt.toISOString(),
  ]);

  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function verifyAuditChain(rows: ReadonlyArray<AuditableRecord>): AuditVerificationResult {
  const ordered = [...rows].sort((a, b) => a.seq - b.seq);
  let expectedPrevHash = GENESIS_AUDIT_HASH;

  for (let i = 0; i < ordered.length; i += 1) {
    const row = ordered[i]!;
    const expectedSeq = i + 1;

    if (row.seq !== expectedSeq || row.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        totalRecords: ordered.length,
        brokenAtSeq: row.seq,
        reason: 'CHAIN_BROKEN',
      };
    }

    const recomputed = computeAuditHash(row);
    if (row.currentHash !== recomputed) {
      return {
        valid: false,
        totalRecords: ordered.length,
        brokenAtSeq: row.seq,
        reason: 'CHAIN_BROKEN',
      };
    }

    expectedPrevHash = row.currentHash;
  }

  return { valid: true, totalRecords: ordered.length };
}

export function computeCheckpointHmac(key: string, input: CheckpointHmacInput): string {
  const payload = canonicalJson([input.tenantId, String(input.seq), input.headHash]);
  return createHmac('sha256', key).update(payload, 'utf8').digest('hex');
}

export function verifyCheckpointHmac(
  key: string,
  input: CheckpointHmacVerificationInput,
): boolean {
  const expected = Buffer.from(computeCheckpointHmac(key, input), 'hex');
  const actual = Buffer.from(input.hmac, 'hex');
  if (actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

export function verifyAuditIntegrity(
  rows: ReadonlyArray<AuditableRecord>,
  checkpoints: ReadonlyArray<AuditCheckpointRecord>,
  checkpointKey: string,
): AuditIntegrityResult {
  const chain = verifyAuditChain(rows);
  if (!chain.valid) {
    return {
      valid: false,
      totalRecords: chain.totalRecords,
      brokenAtSeq: chain.brokenAtSeq,
      reason: 'CHAIN_BROKEN',
    };
  }

  const orderedRows = [...rows].sort((a, b) => a.seq - b.seq);
  const highestSeq = orderedRows.length > 0 ? orderedRows[orderedRows.length - 1]!.seq : 0;
  const orderedCheckpoints = [...checkpoints].sort((a, b) => a.seq - b.seq);
  let lastCheckpointSeq = 0;

  for (const checkpoint of orderedCheckpoints) {
    if (checkpoint.seq > highestSeq) {
      return {
        valid: false,
        totalRecords: chain.totalRecords,
        brokenAtSeq: checkpoint.seq,
        reason: 'TAIL_TRUNCATED',
      };
    }

    if (!verifyCheckpointHmac(checkpointKey, checkpoint)) {
      return {
        valid: false,
        totalRecords: chain.totalRecords,
        brokenAtSeq: checkpoint.seq,
        reason: 'CHECKPOINT_HMAC_INVALID',
      };
    }

    const record = orderedRows[checkpoint.seq - 1];
    if (!record || record.seq !== checkpoint.seq || computeAuditHash(record) !== checkpoint.headHash) {
      return {
        valid: false,
        totalRecords: chain.totalRecords,
        brokenAtSeq: checkpoint.seq,
        reason: 'CHECKPOINT_MISMATCH',
      };
    }

    lastCheckpointSeq = checkpoint.seq;
  }

  return { valid: true, totalRecords: chain.totalRecords, lastCheckpointSeq };
}
