import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadWorkerEnv } from '../src/env';

const TEST_AUDIT_KEY = 'w'.repeat(32);
const TEST_WEBHOOK_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString(
  'base64',
);

const originalKey = process.env.AUDIT_CHECKPOINT_KEY;
const originalInterval = process.env.AUDIT_CHECKPOINT_INTERVAL_MS;
const originalOutboxLease = process.env.OUTBOX_LEASE_MS;
const originalWebhookKey = process.env.WEBHOOK_SECRET_KEY;
const originalWebhookAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE;
const originalNodeEnv = process.env.NODE_ENV;

beforeEach(() => {
  process.env.AUDIT_CHECKPOINT_KEY = TEST_AUDIT_KEY;
  process.env.WEBHOOK_SECRET_KEY = TEST_WEBHOOK_SECRET_KEY;
  delete process.env.WEBHOOK_ALLOW_PRIVATE;
});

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
  if (originalWebhookKey === undefined) {
    delete process.env.WEBHOOK_SECRET_KEY;
  } else {
    process.env.WEBHOOK_SECRET_KEY = originalWebhookKey;
  }
  if (originalWebhookAllowPrivate === undefined) {
    delete process.env.WEBHOOK_ALLOW_PRIVATE;
  } else {
    process.env.WEBHOOK_ALLOW_PRIVATE = originalWebhookAllowPrivate;
  }
  if (originalNodeEnv === undefined) {
    delete process.env.NODE_ENV;
  } else {
    process.env.NODE_ENV = originalNodeEnv;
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
    delete process.env.AUDIT_CHECKPOINT_INTERVAL_MS;
    expect(loadWorkerEnv().auditCheckpointIntervalMs).toBe(60_000);

    process.env.AUDIT_CHECKPOINT_INTERVAL_MS = '15000';
    expect(loadWorkerEnv().auditCheckpointIntervalMs).toBe(15_000);
  });

  it('defaults the outbox lease to 300000ms and accepts an override', () => {
    delete process.env.OUTBOX_LEASE_MS;
    expect(loadWorkerEnv().outboxLeaseMs).toBe(300_000);

    process.env.OUTBOX_LEASE_MS = '2500';
    expect(loadWorkerEnv().outboxLeaseMs).toBe(2_500);
  });
});

describe('loadWorkerEnv webhook config', () => {
  it('fails fast when WEBHOOK_SECRET_KEY is missing or invalid', () => {
    delete process.env.WEBHOOK_SECRET_KEY;
    expect(() => loadWorkerEnv()).toThrow(/WEBHOOK_SECRET_KEY/);

    process.env.WEBHOOK_SECRET_KEY = 'not-base64';
    expect(() => loadWorkerEnv()).toThrow(/WEBHOOK_SECRET_KEY/);

    process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(16).toString('base64');
    expect(() => loadWorkerEnv()).toThrow(/WEBHOOK_SECRET_KEY/);
  });

  it('loads a valid WEBHOOK_SECRET_KEY and WEBHOOK_ALLOW_PRIVATE outside production', () => {
    process.env.NODE_ENV = 'development';
    process.env.WEBHOOK_ALLOW_PRIVATE = 'true';
    const env = loadWorkerEnv();
    expect(env.webhookSecretKey).toBe(TEST_WEBHOOK_SECRET_KEY);
    expect(env.webhookAllowPrivate).toBe(true);
  });

  it('refuses to start in production when WEBHOOK_ALLOW_PRIVATE is true', () => {
    process.env.NODE_ENV = 'production';
    process.env.WEBHOOK_ALLOW_PRIVATE = 'true';
    expect(() => loadWorkerEnv()).toThrow(/WEBHOOK_ALLOW_PRIVATE/);
  });
});
