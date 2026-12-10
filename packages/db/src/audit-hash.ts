import { createHash } from 'node:crypto';

export const GENESIS_AUDIT_HASH = '0'.repeat(64);

export interface AuditHashInput {
  tenantId: string;
  seq: number;
  actorId: string | null;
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

export type AuditVerificationResult =
  | { valid: true; totalRecords: number }
  | { valid: false; totalRecords: number; brokenAtSeq: number; reason: string };

function normalizeCanonical(value: unknown): unknown {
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
    a.localeCompare(b),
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
  const payload = [
    input.prevHash,
    input.tenantId,
    String(input.seq),
    input.actorId ?? 'SYSTEM',
    input.action,
    input.entityType,
    input.entityId,
    canonicalJson(input.beforeJson),
    canonicalJson(input.afterJson),
    input.createdAt.toISOString(),
  ].join('|');

  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function verifyAuditChain(rows: ReadonlyArray<AuditableRecord>): AuditVerificationResult {
  const ordered = [...rows].sort((a, b) => a.seq - b.seq);
  let expectedPrevHash = GENESIS_AUDIT_HASH;

  for (let i = 0; i < ordered.length; i += 1) {
    const row = ordered[i]!;
    const expectedSeq = i + 1;

    if (row.seq !== expectedSeq) {
      return {
        valid: false,
        totalRecords: ordered.length,
        brokenAtSeq: row.seq,
        reason: `Expected seq ${expectedSeq} but found ${row.seq}`,
      };
    }

    if (row.prevHash !== expectedPrevHash) {
      return {
        valid: false,
        totalRecords: ordered.length,
        brokenAtSeq: row.seq,
        reason: 'prev_hash does not match preceding record hash',
      };
    }

    const recomputed = computeAuditHash(row);
    if (row.currentHash !== recomputed) {
      return {
        valid: false,
        totalRecords: ordered.length,
        brokenAtSeq: row.seq,
        reason: 'current_hash mismatch (record payload or metadata tampered)',
      };
    }

    expectedPrevHash = row.currentHash;
  }

  return { valid: true, totalRecords: ordered.length };
}
