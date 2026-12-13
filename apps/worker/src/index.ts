import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { closeAllDbPools } from '@approval-engine/db';
import { loadWorkerEnv } from './env';
import { pollAndEnqueueOutbox } from './outbox-poller';
import {
  WEBHOOK_QUEUE_NAME,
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
      await dispatchWebhookJob({
        ...job.data,
        attempt: job.attemptsMade + 1,
        maxAttempts: job.opts.attempts ?? 5,
      });
    },
    { connection, concurrency: 5 },
  );

  worker.on('failed', (job, err) => {
    console.error(`Webhook job ${job?.id ?? 'unknown'} failed:`, err.message);
  });

  let polling = false;
  const timer = setInterval(() => {
    if (polling) return;
    polling = true;
    pollAndEnqueueOutbox(queue, env.batchSize)
      .catch((err) => console.error('Outbox poller error:', err))
      .finally(() => {
        polling = false;
      });
  }, env.pollIntervalMs);

  const shutdown = async (): Promise<void> => {
    clearInterval(timer);
    await worker.close();
    await queue.close();
    await connection.quit();
    await closeAllDbPools();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  console.log(`Worker started: polling outbox every ${env.pollIntervalMs}ms`);
}

start().catch((err) => {
  console.error('Failed to start worker:', err);
  process.exit(1);
});
