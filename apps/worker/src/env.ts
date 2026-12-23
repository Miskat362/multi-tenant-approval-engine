import { parseWebhookSecretKey } from '@approval-engine/shared/webhook-secret';

export interface WorkerEnv {
  redisUrl: string;
  pollIntervalMs: number;
  batchSize: number;
  outboxLeaseMs: number;
  auditCheckpointKey: string;
  auditCheckpointIntervalMs: number;
  webhookSecretKey: string;
  webhookAllowPrivate: boolean;
}

export function loadWorkerEnv(): WorkerEnv {
  const auditCheckpointKey = process.env.AUDIT_CHECKPOINT_KEY ?? '';
  if (Buffer.byteLength(auditCheckpointKey, 'utf8') < 32) {
    throw new Error('AUDIT_CHECKPOINT_KEY must be set and at least 32 bytes long');
  }

  const isProduction = process.env.NODE_ENV === 'production';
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
    redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
    pollIntervalMs: Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? '1000'),
    batchSize: Number(process.env.OUTBOX_BATCH_SIZE ?? '50'),
    // 5m lease covers worst-case retry time: 5 x 5s timeout + 4 retries x 60s capped
    // Retry-After = 265s (backoff <= 30s across retries), leaving a 35s margin.
    outboxLeaseMs: Number(process.env.OUTBOX_LEASE_MS ?? '300000') || 300000,
    auditCheckpointKey,
    auditCheckpointIntervalMs: Number(process.env.AUDIT_CHECKPOINT_INTERVAL_MS ?? '60000') || 60000,
    webhookSecretKey,
    webhookAllowPrivate,
  };
}
