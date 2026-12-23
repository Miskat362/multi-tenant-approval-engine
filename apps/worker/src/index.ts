import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { closeAllDbPools, runAuditCheckpointJob } from '@approval-engine/db';
import { loadWorkerEnv } from './env';
import { pollAndEnqueueOutbox } from './outbox-poller';
import {
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_QUEUE_NAME,
  createWebhookBackoffStrategy,
  dispatchWebhookJob,
  type WebhookJobPayload,
} from './webhook-worker';

async function start(): Promise<void> {
  const env = loadWorkerEnv();
  const connection = new IORedis(env.redisUrl, {
    maxRetriesPerRequest: null,
  });

  const queue = new Queue<WebhookJobPayload>(WEBHOOK_QUEUE_NAME, { connection });
  const worker = new Worker<WebhookJobPayload>(
    WEBHOOK_QUEUE_NAME,
    async (job) => {
      await dispatchWebhookJob(
        {
          ...job.data,
          attempt: job.attemptsMade + 1,
          maxAttempts: job.opts.attempts ?? WEBHOOK_MAX_ATTEMPTS,
        },
        {
          allowPrivate: env.webhookAllowPrivate,
          secretKey: env.webhookSecretKey,
        },
      );
    },
    {
      connection,
      concurrency: 5,
      settings: {
        backoffStrategy: createWebhookBackoffStrategy(),
      },
    },
  );

  worker.on('failed', (job, err) => {
    console.error(`Webhook job ${job?.id ?? 'unknown'} failed:`, err.message);
  });

  let polling = false;
  const timer = setInterval(() => {
    if (polling) return;
    polling = true;
    pollAndEnqueueOutbox(queue, env.batchSize, { leaseMs: env.outboxLeaseMs })
      .catch((err) => console.error('Outbox poller error:', err))
      .finally(() => {
        polling = false;
      });
  }, env.pollIntervalMs);

  let checkpointing = false;
  const checkpointTimer = setInterval(() => {
    if (checkpointing) return;
    checkpointing = true;
    runAuditCheckpointJob({ checkpointKey: env.auditCheckpointKey })
      .catch((err) => console.error('Audit checkpoint job error:', err))
      .finally(() => {
        checkpointing = false;
      });
  }, env.auditCheckpointIntervalMs);

  const shutdown = async (): Promise<void> => {
    clearInterval(timer);
    clearInterval(checkpointTimer);
    await worker.close();
    await queue.close();
    await connection.quit();
    await closeAllDbPools();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  console.log(
    `Worker started: polling outbox every ${env.pollIntervalMs}ms, checkpoints every ${env.auditCheckpointIntervalMs}ms`,
  );
}

start().catch((err) => {
  console.error('Failed to start worker:', err);
  process.exit(1);
});
