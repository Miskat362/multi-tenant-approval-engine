import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/env';

const originalKey = process.env.AUDIT_CHECKPOINT_KEY;

afterEach(() => {
  if (originalKey === undefined) {
    delete process.env.AUDIT_CHECKPOINT_KEY;
  } else {
    process.env.AUDIT_CHECKPOINT_KEY = originalKey;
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
