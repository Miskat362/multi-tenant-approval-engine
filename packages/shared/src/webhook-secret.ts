import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const WEBHOOK_SECRET_VERSION = 'v1';
const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

function buildAad(tenantId: string, endpointId: string): Buffer {
  return Buffer.from(JSON.stringify([tenantId, endpointId]), 'utf8');
}

function decodeBase64(value: string): Buffer {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error('Invalid encrypted webhook secret format');
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw new Error('Invalid encrypted webhook secret format');
  }
  return decoded;
}

export function parseWebhookSecretKey(key: string | Buffer): Buffer {
  if (Buffer.isBuffer(key)) {
    if (key.length !== KEY_LENGTH) {
      throw new Error('WEBHOOK_SECRET_KEY must decode to exactly 32 bytes');
    }
    return key;
  }

  if (!/^[A-Za-z0-9+/]{43}=$/.test(key)) {
    throw new Error('WEBHOOK_SECRET_KEY must be a base64-encoded 32-byte key');
  }
  const decoded = Buffer.from(key, 'base64');
  if (decoded.length !== KEY_LENGTH || decoded.toString('base64') !== key) {
    throw new Error('WEBHOOK_SECRET_KEY must be a base64-encoded 32-byte key');
  }
  return decoded;
}

export function encryptWebhookSecret(
  secret: string,
  key: string | Buffer,
  tenantId: string,
  endpointId: string,
): string {
  const keyBytes = parseWebhookSecretKey(key);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv('aes-256-gcm', keyBytes, iv, { authTagLength: TAG_LENGTH });
  cipher.setAAD(buildAad(tenantId, endpointId));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    WEBHOOK_SECRET_VERSION,
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join(':');
}

export function decryptWebhookSecret(
  encrypted: string,
  key: string | Buffer,
  tenantId: string,
  endpointId: string,
): string {
  const parts = encrypted.split(':');
  if (parts.length !== 4 || parts[0] !== WEBHOOK_SECRET_VERSION) {
    throw new Error('Unsupported encrypted webhook secret format');
  }

  const keyBytes = parseWebhookSecretKey(key);
  const iv = decodeBase64(parts[1]!);
  const tag = decodeBase64(parts[2]!);
  const ciphertext = decodeBase64(parts[3]!);
  if (iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
    throw new Error('Invalid encrypted webhook secret format');
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', keyBytes, iv, { authTagLength: TAG_LENGTH });
    decipher.setAAD(buildAad(tenantId, endpointId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    throw new Error('Failed to decrypt webhook secret');
  }
}
