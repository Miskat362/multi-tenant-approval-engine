export interface WorkerEnv {
  redisUrl: string;
  pollIntervalMs: number;
  batchSize: number;
}

export function loadWorkerEnv(): WorkerEnv {
  return {
    redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
    pollIntervalMs: Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? '1000'),
    batchSize: Number(process.env.OUTBOX_BATCH_SIZE ?? '50'),
  };
}
