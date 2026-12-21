import { afterEach, describe, expect, it } from 'vitest';
import { loadWorkerEnv } from '../src/env';

const originalKey = process.env.AUDIT_CHECKPOINT_KEY;
const originalInterval = process.env.AUDIT_CHECKPOINT_INTERVAL_MS;
const originalOutboxLease = process.env.OUTBOX_LEASE_MS;

afterEach(() => {
  if (originalKey === undefined) {
    delete process.env.AUDIT_CHECKPOINT_KEY;
  } else {
    process.env.AUDIT_CHECKPOINT_KEY = originalKey;
  }
  if (originalInterval === undefined) {
    delete process.env.AUDIT_CHECKPOINT_INTERVAL_MS;
  } else {
    process.env.AUDIT_CHECKPOINT_INTERVAL_MS = originalInterval;
  }
  if (originalOutboxLease === undefined) {
    delete process.env.OUTBOX_LEASE_MS;
  } else {
    process.env.OUTBOX_LEASE_MS = originalOutboxLease;
  }
});

describe('loadWorkerEnv audit checkpoint config', () => {
  it('fails fast when AUDIT_CHECKPOINT_KEY is missing or shorter than 32 bytes', () => {
    delete process.env.AUDIT_CHECKPOINT_KEY;
    expect(() => loadWorkerEnv()).toThrow(/AUDIT_CHECKPOINT_KEY/);

    process.env.AUDIT_CHECKPOINT_KEY = 'too-short';
    expect(() => loadWorkerEnv()).toThrow(/AUDIT_CHECKPOINT_KEY/);
  });

  it('defaults the checkpoint interval to 60000ms and accepts an override', () => {
    process.env.AUDIT_CHECKPOINT_KEY = 'w'.repeat(32);
    delete process.env.AUDIT_CHECKPOINT_INTERVAL_MS;
    expect(loadWorkerEnv().auditCheckpointIntervalMs).toBe(60_000);

    process.env.AUDIT_CHECKPOINT_INTERVAL_MS = '15000';
    expect(loadWorkerEnv().auditCheckpointIntervalMs).toBe(15_000);
  });

  it('defaults the outbox lease to 300000ms and accepts an override', () => {
    process.env.AUDIT_CHECKPOINT_KEY = 'w'.repeat(32);
    delete process.env.OUTBOX_LEASE_MS;
    expect(loadWorkerEnv().outboxLeaseMs).toBe(300_000);

    process.env.OUTBOX_LEASE_MS = '2500';
    expect(loadWorkerEnv().outboxLeaseMs).toBe(2_500);
  });
});
