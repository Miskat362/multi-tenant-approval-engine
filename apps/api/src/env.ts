import { parseWebhookSecretKey } from '@approval-engine/shared/webhook-secret';

export interface ApiEnv {
  port: number;
  host: string;
  jwtSecret: string;
  auditCheckpointKey: string;
  webhookSecretKey: string;
  webhookAllowPrivate: boolean;
  corsOrigin: string;
  isProduction: boolean;
}

export function loadEnv(): ApiEnv {
  const isProduction = process.env.NODE_ENV === 'production';
  const jwtSecret =
    process.env.JWT_SECRET ?? (isProduction ? '' : 'dev-only-change-this-32-char-secret-key');

  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters long');
  }

  const auditCheckpointKey = process.env.AUDIT_CHECKPOINT_KEY ?? '';
  if (Buffer.byteLength(auditCheckpointKey, 'utf8') < 32) {
    throw new Error('AUDIT_CHECKPOINT_KEY must be set and at least 32 bytes long');
  }

  const webhookAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE === 'true';
  if (isProduction && webhookAllowPrivate) {
    throw new Error('WEBHOOK_ALLOW_PRIVATE must not be enabled when NODE_ENV=production');
  }

  const webhookSecretKey = process.env.WEBHOOK_SECRET_KEY ?? '';
  try {
    parseWebhookSecretKey(webhookSecretKey);
  } catch {
    throw new Error('WEBHOOK_SECRET_KEY must be a base64-encoded 32-byte key');
  }

  return {
    port: Number(process.env.API_PORT ?? '4000'),
    host: process.env.API_HOST ?? '0.0.0.0',
    jwtSecret,
    auditCheckpointKey,
    webhookSecretKey,
    webhookAllowPrivate,
    corsOrigin: process.env.CORS_ORIGIN ?? 'http://localhost:3000',
    isProduction,
  };
}
