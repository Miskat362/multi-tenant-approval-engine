import { describe, expect, it } from 'vitest';
import {
  decryptWebhookSecret,
  encryptWebhookSecret,
  parseWebhookSecretKey,
} from '../src/webhook-secret';

const KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8').toString('base64');
const OTHER_KEY = Buffer.alloc(32, 9).toString('base64');
const TENANT_ID = '22222222-2222-4222-8222-222222222222';
const ENDPOINT_ID = '33333333-3333-4333-8333-333333333333';
const PLAINTEXT = 'whsec_test_super_secret_signing_value';

function splitEncrypted(value: string): [string, string, string, string] {
  const parts = value.split(':');
  expect(parts).toHaveLength(4);
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

describe('webhook secret encryption', () => {
  it('round-trips plaintext through AES-256-GCM v1 format', () => {
    const encrypted = encryptWebhookSecret(PLAINTEXT, KEY, TENANT_ID, ENDPOINT_ID);

    expect(encrypted).toMatch(/^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(encrypted).not.toContain(PLAINTEXT);
    expect(decryptWebhookSecret(encrypted, KEY, TENANT_ID, ENDPOINT_ID)).toBe(PLAINTEXT);

    const [version, iv, tag] = splitEncrypted(encrypted);
    expect(version).toBe('v1');
    expect(Buffer.from(iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(tag, 'base64')).toHaveLength(16);
  });

  it('uses a fresh random IV for every encryption', () => {
    const first = encryptWebhookSecret(PLAINTEXT, KEY, TENANT_ID, ENDPOINT_ID);
    const second = encryptWebhookSecret(PLAINTEXT, KEY, TENANT_ID, ENDPOINT_ID);

    expect(first).not.toBe(second);
    expect(splitEncrypted(first)[1]).not.toBe(splitEncrypted(second)[1]);
  });

  it('binds ciphertext to tenant and endpoint via AAD', () => {
    const encrypted = encryptWebhookSecret(PLAINTEXT, KEY, TENANT_ID, ENDPOINT_ID);

    expect(() =>
      decryptWebhookSecret(
        encrypted,
        KEY,
        '99999999-9999-4999-8999-999999999999',
        ENDPOINT_ID,
      ),
    ).toThrow();
    expect(() =>
      decryptWebhookSecret(
        encrypted,
        KEY,
        TENANT_ID,
        '99999999-9999-4999-8999-999999999999',
      ),
    ).toThrow();
  });

  it('rejects tampered ciphertext, tag, IV, and wrong keys', () => {
    const encrypted = encryptWebhookSecret(PLAINTEXT, KEY, TENANT_ID, ENDPOINT_ID);
    const [version, iv, tag, ciphertext] = splitEncrypted(encrypted);

    const flippedCiphertext = Buffer.from(ciphertext, 'base64');
    flippedCiphertext[0] = (flippedCiphertext[0] ?? 0) ^ 0xff;
    const tamperedCiphertext = [version, iv, tag, flippedCiphertext.toString('base64')].join(':');

    const flippedTag = Buffer.from(tag, 'base64');
    flippedTag[0] = (flippedTag[0] ?? 0) ^ 0xff;
    const tamperedTag = [version, iv, flippedTag.toString('base64'), ciphertext].join(':');

    const flippedIv = Buffer.from(iv, 'base64');
    flippedIv[0] = (flippedIv[0] ?? 0) ^ 0xff;
    const tamperedIv = [version, flippedIv.toString('base64'), tag, ciphertext].join(':');

    expect(() => decryptWebhookSecret(tamperedCiphertext, KEY, TENANT_ID, ENDPOINT_ID)).toThrow();
    expect(() => decryptWebhookSecret(tamperedTag, KEY, TENANT_ID, ENDPOINT_ID)).toThrow();
    expect(() => decryptWebhookSecret(tamperedIv, KEY, TENANT_ID, ENDPOINT_ID)).toThrow();
    expect(() => decryptWebhookSecret(encrypted, OTHER_KEY, TENANT_ID, ENDPOINT_ID)).toThrow();
  });

  it('rejects malformed stored values and plaintext rows', () => {
    expect(() => decryptWebhookSecret(PLAINTEXT, KEY, TENANT_ID, ENDPOINT_ID)).toThrow();
    expect(() => decryptWebhookSecret('v2:a:b:c', KEY, TENANT_ID, ENDPOINT_ID)).toThrow();
    expect(() => decryptWebhookSecret('v1:a:b:c', KEY, TENANT_ID, ENDPOINT_ID)).toThrow();
  });

  it('validates the base64 32-byte key and accepts Buffer keys', () => {
    expect(parseWebhookSecretKey(KEY)).toHaveLength(32);
    expect(parseWebhookSecretKey(Buffer.from(KEY, 'base64'))).toHaveLength(32);

    expect(() => parseWebhookSecretKey('')).toThrow();
    expect(() => parseWebhookSecretKey(Buffer.alloc(16).toString('base64'))).toThrow();
    expect(() => parseWebhookSecretKey('not base64!')).toThrow();
    expect(
      decryptWebhookSecret(
        encryptWebhookSecret(PLAINTEXT, Buffer.from(KEY, 'base64'), TENANT_ID, ENDPOINT_ID),
        KEY,
        TENANT_ID,
        ENDPOINT_ID,
      ),
    ).toBe(PLAINTEXT);
  });
});
