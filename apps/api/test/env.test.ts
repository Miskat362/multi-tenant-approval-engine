import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/env';

const TEST_WEBHOOK_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString(
  'base64',
);

const originalKey = process.env.AUDIT_CHECKPOINT_KEY;
const originalWebhookKey = process.env.WEBHOOK_SECRET_KEY;
const originalWebhookAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE;
const originalNodeEnv = process.env.NODE_ENV;
const originalJwtSecret = process.env.JWT_SECRET;

afterEach(() => {
  if (originalKey === undefined) {
    delete process.env.AUDIT_CHECKPOINT_KEY;
  } else {
    process.env.AUDIT_CHECKPOINT_KEY = originalKey;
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
  if (originalJwtSecret === undefined) {
    delete process.env.JWT_SECRET;
  } else {
    process.env.JWT_SECRET = originalJwtSecret;
  }
});

describe('loadEnv audit checkpoint key', () => {
  it('fails fast when AUDIT_CHECKPOINT_KEY is missing or shorter than 32 bytes', () => {
    delete process.env.AUDIT_CHECKPOINT_KEY;
    expect(() => loadEnv()).toThrow(/AUDIT_CHECKPOINT_KEY/);

    process.env.AUDIT_CHECKPOINT_KEY = 'too-short';
    expect(() => loadEnv()).toThrow(/AUDIT_CHECKPOINT_KEY/);

    process.env.AUDIT_CHECKPOINT_KEY = 'é'.repeat(15);
    expect(() => loadEnv()).toThrow(/AUDIT_CHECKPOINT_KEY/);
  });

  it('accepts a key of at least 32 bytes', () => {
    const key = 'k'.repeat(32);
    process.env.AUDIT_CHECKPOINT_KEY = key;
    expect(loadEnv().auditCheckpointKey).toBe(key);
  });
});

describe('loadEnv webhook config', () => {
  it('fails fast when WEBHOOK_SECRET_KEY is missing or not a base64 32-byte key', () => {
    process.env.AUDIT_CHECKPOINT_KEY = 'k'.repeat(32);

    delete process.env.WEBHOOK_SECRET_KEY;
    expect(() => loadEnv()).toThrow(/WEBHOOK_SECRET_KEY/);

    process.env.WEBHOOK_SECRET_KEY = 'not-base64';
    expect(() => loadEnv()).toThrow(/WEBHOOK_SECRET_KEY/);

    process.env.WEBHOOK_SECRET_KEY = Buffer.alloc(16).toString('base64');
    expect(() => loadEnv()).toThrow(/WEBHOOK_SECRET_KEY/);
  });

  it('accepts a base64-encoded 32-byte key', () => {
    process.env.AUDIT_CHECKPOINT_KEY = 'k'.repeat(32);
    process.env.WEBHOOK_SECRET_KEY = TEST_WEBHOOK_SECRET_KEY;
    expect(loadEnv().webhookSecretKey).toBe(TEST_WEBHOOK_SECRET_KEY);
  });

  it('refuses to start in production when WEBHOOK_ALLOW_PRIVATE is true', () => {
    process.env.AUDIT_CHECKPOINT_KEY = 'k'.repeat(32);
    process.env.WEBHOOK_SECRET_KEY = TEST_WEBHOOK_SECRET_KEY;
    process.env.JWT_SECRET = 'production-jwt-secret-at-least-32-characters';
    process.env.NODE_ENV = 'production';
    process.env.WEBHOOK_ALLOW_PRIVATE = 'true';

    expect(() => loadEnv()).toThrow(/WEBHOOK_ALLOW_PRIVATE/);

    process.env.NODE_ENV = 'development';
    expect(loadEnv().webhookAllowPrivate).toBe(true);
  });
});
