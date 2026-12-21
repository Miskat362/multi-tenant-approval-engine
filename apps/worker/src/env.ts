export interface WorkerEnv {
  redisUrl: string;
  pollIntervalMs: number;
  batchSize: number;
  outboxLeaseMs: number;
  auditCheckpointKey: string;
  auditCheckpointIntervalMs: number;
}

export function loadWorkerEnv(): WorkerEnv {
  const auditCheckpointKey = process.env.AUDIT_CHECKPOINT_KEY ?? '';
  if (Buffer.byteLength(auditCheckpointKey, 'utf8') < 32) {
    throw new Error('AUDIT_CHECKPOINT_KEY must be set and at least 32 bytes long');
  }

  return {
    redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
    pollIntervalMs: Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? '1000'),
    batchSize: Number(process.env.OUTBOX_BATCH_SIZE ?? '50'),
    // 5m lease covers worst-case retry time: 5 x 10s timeout + 62s backoff + 60s capped Retry-After = 172s.
    outboxLeaseMs: Number(process.env.OUTBOX_LEASE_MS ?? '300000') || 300000,
    auditCheckpointKey,
    auditCheckpointIntervalMs: Number(process.env.AUDIT_CHECKPOINT_INTERVAL_MS ?? '60000') || 60000,
  };
}
