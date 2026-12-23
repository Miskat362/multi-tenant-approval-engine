import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  and,
  asc,
  closeAllDbPools,
  createDbClient,
  eq,
  outboxEvents,
  organizations,
  sql,
  webhookDeliveries,
  webhookDeliveryTargets,
  webhookEndpoints,
  withTenantTx,
  type DbClientHandle,
} from '@approval-engine/db';
import { encryptWebhookSecret } from '@approval-engine/shared/webhook-secret';
import { pollAndEnqueueOutbox, webhookJobId } from '../src/outbox-poller';
import {
  WEBHOOK_MAX_ATTEMPTS,
  createWebhookBackoffStrategy,
  dispatchWebhookJob,
  pgWebhookStore,
  type WebhookJobPayload,
} from '../src/webhook-worker';
import { startHttpServer, type TestHttpServer } from './http-test-server';

const runtimeUrl = process.env.DATABASE_URL;
const migratorUrl = process.env.DATABASE_MIGRATOR_URL ?? runtimeUrl;
const redisUrl = process.env.REDIS_URL;
const hasIntegration = Boolean(runtimeUrl && migratorUrl && redisUrl);

if (process.env.CI && !hasIntegration) {
  throw new Error(
    'CI requires DATABASE_URL, DATABASE_MIGRATOR_URL, and REDIS_URL so outbox reliability tests actually run',
  );
}

const OUTBOX_TEST_LOCK_KEY = 440_004;
const TEST_WEBHOOK_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString(
  'base64',
);
const DISPATCH_TEST_DEPS = {
  allowPrivate: true,
  secretKey: TEST_WEBHOOK_SECRET_KEY,
} as const;

type ClaimedOutboxRow = {
  id: string;
  status: string;
  claimed_at: Date | string | null;
};

interface TestQueueRig {
  queue: Queue<WebhookJobPayload>;
  workers: Worker<WebhookJobPayload>[];
  close: () => Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) {
      return value;
    }
    await sleep(20);
  }
  throw new Error('Timed out waiting for condition');
}

describe.skipIf(!hasIntegration)('Outbox reliability with local HTTP, Postgres, and Redis', () => {
  let migrator: DbClientHandle;
  let runtime: DbClientHandle;
  let runtime2: DbClientHandle;
  let unlockOutboxTests: (() => Promise<void>) | null = null;
  const tenantIds: string[] = [];
  const openResources: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    migrator = createDbClient(migratorUrl!);
    runtime = createDbClient(runtimeUrl!);
    runtime2 = createDbClient(runtimeUrl!);
    // Serialize cross-tenant claim/poller tests in packages/db and apps/worker on the same CI database.
    const lockClient = await migrator.pool.connect();
    await lockClient.query('SELECT pg_advisory_lock($1::bigint)', [OUTBOX_TEST_LOCK_KEY]);
    unlockOutboxTests = async () => {
      await lockClient.query('SELECT pg_advisory_unlock($1::bigint)', [OUTBOX_TEST_LOCK_KEY]);
      lockClient.release();
    };
  });

  afterAll(async () => {
    for (const close of openResources.reverse()) {
      await close().catch(() => undefined);
    }
    for (const tenantId of tenantIds) {
      await migrator.db.delete(organizations).where(eq(organizations.id, tenantId));
    }
    await closeAllDbPools();
    if (unlockOutboxTests) {
      await unlockOutboxTests();
    }
    await runtime2.close();
    await runtime.close();
    await migrator.close();
  });

  async function createTenant(name: string): Promise<string> {
    const [org] = await migrator.db
      .insert(organizations)
      .values({
        name,
        slug: `${name.toLowerCase().replace(/\s+/g, '-')}-${randomUUID().slice(0, 8)}`,
      })
      .returning({ id: organizations.id });
    tenantIds.push(org!.id);
    return org!.id;
  }

  async function createEndpoint(
    tenantId: string,
    url: string,
    subscribedEvents = ['request.approved'],
  ): Promise<string> {
    const endpointId = randomUUID();
    const plaintextSecret = `whsec_${randomUUID().slice(0, 8)}`;
    const encryptedSecret = encryptWebhookSecret(
      plaintextSecret,
      TEST_WEBHOOK_SECRET_KEY,
      tenantId,
      endpointId,
    );
    await migrator.db.insert(webhookEndpoints).values({
      id: endpointId,
      tenantId,
      url,
      secret: encryptedSecret,
      subscribedEvents,
      isActive: true,
    });
    return endpointId;
  }

  async function createOutboxEvent(tenantId: string, eventType = 'request.approved') {
    const [event] = await migrator.db
      .insert(outboxEvents)
      .values({
        tenantId,
        aggregateType: 'approval_request',
        aggregateId: randomUUID(),
        eventType,
        payloadJson: { ok: true },
        idempotencyKey: `idem-${randomUUID()}`,
      })
      .returning();
    return event!;
  }

  async function startServer(
    handler: Parameters<typeof startHttpServer>[0],
  ): Promise<TestHttpServer> {
    const server = await startHttpServer(handler);
    openResources.push(() => server.close());
    return server;
  }

  async function createQueueRig(
    queueName: string,
    workerCount = 1,
    options: { backoffDelaysMs?: readonly number[] } = {},
  ): Promise<TestQueueRig> {
    const producerConn = new IORedis(redisUrl!, { maxRetriesPerRequest: null });
    const queue = new Queue<WebhookJobPayload>(queueName, { connection: producerConn });
    const workerConns: IORedis[] = [];
    const workers: Worker<WebhookJobPayload>[] = [];

    for (let i = 0; i < workerCount; i += 1) {
      const conn = new IORedis(redisUrl!, { maxRetriesPerRequest: null });
      workerConns.push(conn);
      const worker = new Worker<WebhookJobPayload>(
        queueName,
        async (job) => {
          await dispatchWebhookJob(
            {
              ...job.data,
              attempt: job.attemptsMade + 1,
              maxAttempts: job.opts.attempts ?? WEBHOOK_MAX_ATTEMPTS,
            },
            DISPATCH_TEST_DEPS,
          );
        },
        {
          connection: conn,
          concurrency: 5,
          settings: {
            backoffStrategy: createWebhookBackoffStrategy(
              options.backoffDelaysMs ?? [5, 5, 5, 5, 5],
            ),
          },
        },
      );
      worker.on('failed', () => {
        // Expected for retryable attempts; keep test output quiet.
      });
      workers.push(worker);
    }

    const rig: TestQueueRig = {
      queue,
      workers,
      close: async () => {
        await Promise.all(workers.map((worker) => worker.close()));
        await queue.obliterate({ force: true }).catch(() => undefined);
        await queue.close();
        await producerConn.quit();
        await Promise.all(workerConns.map((conn) => conn.quit()));
      },
    };
    openResources.push(() => rig.close());
    return rig;
  }

  async function claimDirect(leaseMs: number): Promise<ClaimedOutboxRow[]> {
    const result = await runtime.db.execute<ClaimedOutboxRow>(
      sql`SELECT * FROM claim_pending_outbox_events(${1000}::integer, ${leaseMs}::integer)`,
    );
    return result.rows;
  }

  async function getOutboxEvent(id: string) {
    const [row] = await migrator.db
      .select()
      .from(outboxEvents)
      .where(eq(outboxEvents.id, id))
      .limit(1);
    return row;
  }

  async function getTargets(eventId: string) {
    return migrator.db
      .select()
      .from(webhookDeliveryTargets)
      .where(eq(webhookDeliveryTargets.outboxEventId, eventId));
  }

  async function getDeliveries(eventId: string) {
    return migrator.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.outboxEventId, eventId))
      .orderBy(asc(webhookDeliveries.endpointId), asc(webhookDeliveries.attempt));
  }

  async function setupSucceededAAndRetryingB(label: string, backoffMs: number) {
    const tenantId = await createTenant(label);
    let bAttempts = 0;
    const server = await startServer((req, res) => {
      if (req.url === '/b') {
        bAttempts += 1;
        if (bAttempts === 1) {
          res.writeHead(500);
          res.end('retry');
          return;
        }
      }
      res.writeHead(200);
      res.end('ok');
    });
    const aEndpoint = await createEndpoint(tenantId, `${server.url}/a`);
    const bEndpoint = await createEndpoint(tenantId, `${server.url}/b`);
    const event = await createOutboxEvent(tenantId);
    const rig = await createQueueRig(
      `webhook-lease-${label.toLowerCase().replace(/\s+/g, '-')}-${randomUUID()}`,
      1,
      { backoffDelaysMs: [backoffMs, backoffMs, backoffMs, backoffMs, backoffMs] },
    );

    await pollAndEnqueueOutbox(rig.queue, 10, { leaseMs: 30, db: runtime.db });
    await waitFor(async () => {
      const targets = await getTargets(event.id);
      const deliveries = await getDeliveries(event.id);
      const aTarget = targets.find((target) => target.endpointId === aEndpoint);
      const bTarget = targets.find((target) => target.endpointId === bEndpoint);
      const bFirst = deliveries.find((delivery) => delivery.endpointId === bEndpoint);
      return (
        aTarget?.status === 'SUCCEEDED' &&
        bTarget?.status === 'PENDING' &&
        bFirst?.httpStatus === 500
      );
    });

    return { tenantId, server, aEndpoint, bEndpoint, event, rig };
  }

  it('claims due PENDING rows and stale ENQUEUED rows using the lease parameter default and override', async () => {
    const tenantId = await createTenant('Worker Claim Lease');
    const due = await createOutboxEvent(tenantId);
    const future = await createOutboxEvent(tenantId);
    await migrator.db
      .update(outboxEvents)
      .set({ nextAttemptAt: new Date(Date.now() + 3_600_000) })
      .where(eq(outboxEvents.id, future.id));
    const freshEnqueued = await createOutboxEvent(tenantId);
    await migrator.db
      .update(outboxEvents)
      .set({ status: 'ENQUEUED', claimedAt: new Date() })
      .where(eq(outboxEvents.id, freshEnqueued.id));
    const staleEnqueued = await createOutboxEvent(tenantId);
    await migrator.db
      .update(outboxEvents)
      .set({ status: 'ENQUEUED', claimedAt: new Date(Date.now() - 6 * 60_000) })
      .where(eq(outboxEvents.id, staleEnqueued.id));
    const recentEnqueued = await createOutboxEvent(tenantId);
    await migrator.db
      .update(outboxEvents)
      .set({ status: 'ENQUEUED', claimedAt: new Date(Date.now() - 3 * 60_000) })
      .where(eq(outboxEvents.id, recentEnqueued.id));
    const shortLease = await createOutboxEvent(tenantId);
    await migrator.db
      .update(outboxEvents)
      .set({ status: 'ENQUEUED', claimedAt: new Date() })
      .where(eq(outboxEvents.id, shortLease.id));

    const defaultResult = await runtime.db.execute<ClaimedOutboxRow>(
      sql`SELECT * FROM claim_pending_outbox_events(${1000}::integer)`,
    );
    const defaultIds = defaultResult.rows.map((row) => row.id);
    expect(defaultIds).toContain(due.id);
    expect(defaultIds).toContain(staleEnqueued.id);
    expect(defaultIds).not.toContain(future.id);
    expect(defaultIds).not.toContain(freshEnqueued.id);
    expect(defaultIds).not.toContain(recentEnqueued.id);
    expect(defaultIds).not.toContain(shortLease.id);
    expect(defaultResult.rows.find((row) => row.id === due.id)?.claimed_at).toBeTruthy();

    await sleep(30);
    const shortResult = await claimDirect(10);
    expect(shortResult.map((row) => row.id)).toContain(shortLease.id);
  });

  it('re-claims an ENQUEUED event after lease expiry and delivers it exactly once with the same idempotency key', async () => {
    const tenantId = await createTenant('Worker Lease Reclaim');
    const server = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const endpointId = await createEndpoint(tenantId, server.url);
    const event = await createOutboxEvent(tenantId);

    const crashedClaim = await claimDirect(40);
    const claimed = crashedClaim.find((row) => row.id === event.id);
    expect(claimed?.status).toBe('ENQUEUED');
    expect(claimed?.claimed_at).toBeTruthy();

    const immediate = await claimDirect(60_000);
    expect(immediate.map((row) => row.id)).not.toContain(event.id);

    await sleep(80);
    const rig = await createQueueRig(`webhook-lease-${randomUUID()}`);
    await pollAndEnqueueOutbox(rig.queue, 10, { leaseMs: 40, db: runtime.db });

    await waitFor(async () => {
      const row = await getOutboxEvent(event.id);
      return row?.status === 'DISPATCHED';
    });

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.headers['x-idempotency-key']).toBe(event.idempotencyKey);
    const targets = await getTargets(event.id);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.endpointId).toBe(endpointId);
    expect(targets[0]!.status).toBe('SUCCEEDED');
  });

  it('retries transient 500 responses with the injected backoff and logs every attempt', async () => {
    const tenantId = await createTenant('Worker Retry 500');
    let attempts = 0;
    const server = await startServer((_req, res) => {
      attempts += 1;
      if (attempts <= 2) {
        res.writeHead(500);
        res.end('upstream error');
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    await createEndpoint(tenantId, server.url);
    const event = await createOutboxEvent(tenantId);
    const rig = await createQueueRig(`webhook-retry-${randomUUID()}`);

    await pollAndEnqueueOutbox(rig.queue, 10, { leaseMs: 60_000, db: runtime.db });
    await waitFor(async () => {
      const row = await getOutboxEvent(event.id);
      return row?.status === 'DISPATCHED';
    });

    const deliveries = await getDeliveries(event.id);
    expect(deliveries.map((row) => row.attempt)).toEqual([1, 2, 3]);
    expect(deliveries.map((row) => row.httpStatus)).toEqual([500, 500, 200]);
    const targets = await getTargets(event.id);
    expect(targets.map((row) => row.status)).toEqual(['SUCCEEDED']);
  });

  it('keeps a successful endpoint at one delivery while another endpoint fails permanently', async () => {
    const tenantId = await createTenant('Worker Partial Success');
    const server = await startServer((req, res) => {
      if (req.url === '/permanent') {
        res.writeHead(400);
        res.end('bad request');
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    const okEndpoint = await createEndpoint(tenantId, `${server.url}/ok`);
    const badEndpoint = await createEndpoint(tenantId, `${server.url}/permanent`);
    const event = await createOutboxEvent(tenantId);
    const rig = await createQueueRig(`webhook-partial-${randomUUID()}`);

    await pollAndEnqueueOutbox(rig.queue, 10, { leaseMs: 60_000, db: runtime.db });
    await waitFor(async () => {
      const row = await getOutboxEvent(event.id);
      return row?.status === 'FAILED';
    });

    expect(server.requests.filter((req) => req.url === '/ok')).toHaveLength(1);
    expect(server.requests.filter((req) => req.url === '/permanent')).toHaveLength(1);

    const targets = await getTargets(event.id);
    expect(
      Object.fromEntries(targets.map((row) => [row.endpointId, row.status])),
    ).toEqual({
      [okEndpoint]: 'SUCCEEDED',
      [badEndpoint]: 'FAILED',
    });

    const deliveries = await getDeliveries(event.id);
    expect(deliveries).toHaveLength(2);
    expect(
      Object.fromEntries(
        deliveries.map((row) => [row.endpointId, [row.attempt, row.httpStatus]]),
      ),
    ).toEqual({
      [okEndpoint]: [1, 200],
      [badEndpoint]: [1, 400],
    });

    await sleep(100);
    expect(server.requests.filter((req) => req.url === '/ok')).toHaveLength(1);
    expect(server.requests.filter((req) => req.url === '/permanent')).toHaveLength(1);
  });

  it('marks the event DISPATCHED when all snapshotted endpoints succeed', async () => {
    const tenantId = await createTenant('Worker All Success');
    const server = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const firstEndpoint = await createEndpoint(tenantId, `${server.url}/a`);
    const secondEndpoint = await createEndpoint(tenantId, `${server.url}/b`);
    const event = await createOutboxEvent(tenantId);
    const rig = await createQueueRig(`webhook-success-${randomUUID()}`);

    await pollAndEnqueueOutbox(rig.queue, 10, { leaseMs: 60_000, db: runtime.db });
    await waitFor(async () => {
      const row = await getOutboxEvent(event.id);
      return row?.status === 'DISPATCHED';
    });

    expect(server.requests).toHaveLength(2);
    const targets = await getTargets(event.id);
    expect(targets).toHaveLength(2);
    expect(targets.every((row) => row.status === 'SUCCEEDED')).toBe(true);
    expect(new Set(targets.map((row) => row.endpointId))).toEqual(
      new Set([firstEndpoint, secondEndpoint]),
    );
    const deliveries = await getDeliveries(event.id);
    expect(deliveries).toHaveLength(2);
    expect(deliveries.every((row) => row.httpStatus === 200 && row.attempt === 1)).toBe(true);
  });

  it('marks an event DISPATCHED immediately when no endpoints are subscribed', async () => {
    const tenantId = await createTenant('Worker Zero Endpoints');
    const event = await createOutboxEvent(tenantId);
    const rig = await createQueueRig(`webhook-zero-${randomUUID()}`, 0);

    const claimedCount = await pollAndEnqueueOutbox(rig.queue, 10, {
      leaseMs: 60_000,
      db: runtime.db,
    });
    expect(claimedCount).toBeGreaterThanOrEqual(1);

    const row = await getOutboxEvent(event.id);
    expect(row?.status).toBe('DISPATCHED');
    expect(row?.processedAt).toBeTruthy();
    expect(await getTargets(event.id)).toEqual([]);
    const jobCounts = await rig.queue.getJobCounts('waiting', 'delayed', 'active');
    expect(jobCounts.waiting).toBe(0);
    expect(jobCounts.delayed).toBe(0);
    expect(jobCounts.active).toBe(0);
  });

  it('does not re-deliver a succeeded endpoint when a stale lease is re-claimed while another endpoint retries', async () => {
    const { server, aEndpoint, bEndpoint, event, rig } = await setupSucceededAAndRetryingB(
      'Worker Reclaim Partial',
      1_500,
    );

    const before = await getOutboxEvent(event.id);
    expect(before?.status).toBe('ENQUEUED');
    expect(before?.claimedAt).toBeTruthy();

    await sleep(60);
    const reclaimed = await pollAndEnqueueOutbox(rig.queue, 10, {
      leaseMs: 30,
      db: runtime.db,
    });
    expect(reclaimed).toBeGreaterThanOrEqual(1);

    const afterClaim = await getOutboxEvent(event.id);
    expect(afterClaim?.status).toBe('ENQUEUED');
    expect(afterClaim?.claimedAt).toBeTruthy();
    expect(new Date(afterClaim!.claimedAt!).getTime()).toBeGreaterThan(
      new Date(before!.claimedAt!).getTime(),
    );

    await waitFor(async () => {
      const row = await getOutboxEvent(event.id);
      return row?.status === 'DISPATCHED';
    });

    expect(server.requests.filter((req) => req.url === '/a')).toHaveLength(1);
    expect(server.requests.filter((req) => req.url === '/b')).toHaveLength(2);

    const deliveries = await getDeliveries(event.id);
    expect(deliveries.filter((delivery) => delivery.endpointId === aEndpoint)).toHaveLength(1);
    expect(
      deliveries
        .filter((delivery) => delivery.endpointId === bEndpoint)
        .map((delivery) => [delivery.attempt, delivery.httpStatus]),
    ).toEqual([
      [1, 500],
      [2, 200],
    ]);

    const targets = await getTargets(event.id);
    expect(Object.fromEntries(targets.map((target) => [target.endpointId, target.status]))).toEqual({
      [aEndpoint]: 'SUCCEEDED',
      [bEndpoint]: 'SUCCEEDED',
    });
  });

  it('does not re-deliver when a completed BullMQ job was removed from Redis before re-claim', async () => {
    const { server, aEndpoint, event, rig } = await setupSucceededAAndRetryingB(
      'Worker Reclaim Removed Job',
      1_500,
    );

    const aJobId = webhookJobId(event.id, aEndpoint);
    expect(aJobId).toBe(`${event.id}_${aEndpoint}`);

    const aJob = await waitFor(async () => {
      const job = await rig.queue.getJob(aJobId);
      if (!job) {
        return null;
      }
      return (await job.getState()) === 'completed' ? job : null;
    });
    await aJob.remove();
    expect(await rig.queue.getJob(aJobId)).toBeUndefined();

    await sleep(60);
    const reclaimed = await pollAndEnqueueOutbox(rig.queue, 10, {
      leaseMs: 30,
      db: runtime.db,
    });
    expect(reclaimed).toBeGreaterThanOrEqual(1);
    expect(await rig.queue.getJob(aJobId)).toBeUndefined();

    await waitFor(async () => {
      const row = await getOutboxEvent(event.id);
      return row?.status === 'DISPATCHED';
    });

    expect(server.requests.filter((req) => req.url === '/a')).toHaveLength(1);
    const deliveries = await getDeliveries(event.id);
    expect(deliveries.filter((delivery) => delivery.endpointId === aEndpoint)).toHaveLength(1);
  });

  it('does not call the HTTP endpoint when the job target is already SUCCEEDED', async () => {
    const tenantId = await createTenant('Worker Skip Succeeded Target');
    const server = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const endpointId = await createEndpoint(tenantId, server.url);
    const event = await createOutboxEvent(tenantId);

    await withTenantTx(
      tenantId,
      async (tx) => {
        await tx.insert(webhookDeliveryTargets).values({
          tenantId,
          outboxEventId: event.id,
          endpointId,
          status: 'SUCCEEDED',
        });
      },
      runtime.db,
    );

    await dispatchWebhookJob(
      {
        outboxEventId: event.id,
        tenantId,
        endpointId,
        eventType: event.eventType,
        idempotencyKey: event.idempotencyKey,
        payloadJson: event.payloadJson,
        attempt: 1,
        maxAttempts: WEBHOOK_MAX_ATTEMPTS,
      },
      DISPATCH_TEST_DEPS,
    );

    expect(server.requests).toHaveLength(0);
    expect(await getDeliveries(event.id)).toEqual([]);
  });

  it('finalizes target completion idempotently in the same transaction', async () => {
    const tenantId = await createTenant('Worker Idempotent Finalize');
    const endpointId = await createEndpoint(tenantId, 'https://hooks.example.test/idempotent');
    const event = await createOutboxEvent(tenantId);

    await migrator.db
      .update(outboxEvents)
      .set({ status: 'ENQUEUED', claimedAt: new Date() })
      .where(eq(outboxEvents.id, event.id));
    await withTenantTx(
      tenantId,
      async (tx) => {
        await tx.insert(webhookDeliveryTargets).values({
          tenantId,
          outboxEventId: event.id,
          endpointId,
        });
      },
      runtime.db,
    );

    await pgWebhookStore.completeDeliveryTarget(tenantId, {
      outboxEventId: event.id,
      endpointId,
      attempt: 1,
      succeeded: true,
      errorMessage: null,
    });

    const first = await getOutboxEvent(event.id);
    expect(first?.status).toBe('DISPATCHED');
    expect(first?.processedAt).toBeTruthy();
    const targetsAfterFirst = await getTargets(event.id);
    expect(targetsAfterFirst.map((target) => target.status)).toEqual(['SUCCEEDED']);

    await pgWebhookStore.completeDeliveryTarget(tenantId, {
      outboxEventId: event.id,
      endpointId,
      attempt: 1,
      succeeded: false,
      errorMessage: 'duplicate completion',
    });

    const second = await getOutboxEvent(event.id);
    expect(second?.status).toBe('DISPATCHED');
    expect(new Date(second!.processedAt!).getTime()).toBe(
      new Date(first!.processedAt!).getTime(),
    );
    expect(second?.attempts).toBe(first?.attempts);
    const targetsAfterSecond = await getTargets(event.id);
    expect(targetsAfterSecond.map((target) => target.status)).toEqual(['SUCCEEDED']);
    expect(targetsAfterSecond[0]!.lastError).toBeNull();
  });

  it('finalizes a stuck ENQUEUED outbox row with all targets final on re-claim without HTTP calls', async () => {
    const tenantId = await createTenant('Worker Stuck Finalize');
    const server = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    const endpointId = await createEndpoint(tenantId, server.url);
    const successEvent = await createOutboxEvent(tenantId);
    const failedEvent = await createOutboxEvent(tenantId);
    const staleClaimedAt = new Date(Date.now() - 10 * 60_000);

    for (const event of [successEvent, failedEvent]) {
      await migrator.db
        .update(outboxEvents)
        .set({ status: 'ENQUEUED', claimedAt: staleClaimedAt })
        .where(eq(outboxEvents.id, event.id));
    }

    await withTenantTx(
      tenantId,
      async (tx) => {
        await tx.insert(webhookDeliveryTargets).values([
          {
            tenantId,
            outboxEventId: successEvent.id,
            endpointId,
            status: 'SUCCEEDED',
          },
          {
            tenantId,
            outboxEventId: failedEvent.id,
            endpointId,
            status: 'FAILED',
            lastError: 'HTTP 400',
          },
        ]);
      },
      runtime.db,
    );

    const rig = await createQueueRig(`webhook-stuck-${randomUUID()}`, 0);
    const claimed = await pollAndEnqueueOutbox(rig.queue, 10, {
      leaseMs: 60_000,
      db: runtime.db,
    });
    expect(claimed).toBeGreaterThanOrEqual(1);

    const successRow = await getOutboxEvent(successEvent.id);
    expect(successRow?.status).toBe('DISPATCHED');
    expect(successRow?.processedAt).toBeTruthy();
    const failedRow = await getOutboxEvent(failedEvent.id);
    expect(failedRow?.status).toBe('FAILED');
    expect(failedRow?.lastError).toContain('HTTP 400');

    expect(server.requests).toHaveLength(0);
    const jobCounts = await rig.queue.getJobCounts('waiting', 'delayed', 'active');
    expect(jobCounts.waiting).toBe(0);
    expect(jobCounts.delayed).toBe(0);
    expect(jobCounts.active).toBe(0);
  });

  it('never double-delivers when two pollers and two workers run concurrently', async () => {
    const tenantId = await createTenant('Worker Concurrent');
    const server = await startServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await createEndpoint(tenantId, server.url);
    const events = await Promise.all(
      Array.from({ length: 4 }, () => createOutboxEvent(tenantId)),
    );
    const rig = await createQueueRig(`webhook-concurrent-${randomUUID()}`, 2);

    await Promise.all([
      pollAndEnqueueOutbox(rig.queue, 1000, { leaseMs: 60_000, db: runtime.db }),
      pollAndEnqueueOutbox(rig.queue, 1000, { leaseMs: 60_000, db: runtime2.db }),
    ]);

    await waitFor(async () => {
      const rows = await migrator.db
        .select({ status: outboxEvents.status })
        .from(outboxEvents)
        .where(
          and(
            eq(outboxEvents.tenantId, tenantId),
            eq(outboxEvents.eventType, 'request.approved'),
          ),
        );
      return rows.length === events.length && rows.every((row) => row.status === 'DISPATCHED');
    });

    await waitFor(async () => server.requests.length === events.length);
    await sleep(100);

    expect(server.requests).toHaveLength(events.length);
    const receivedKeys = server.requests.map((req) => req.headers['x-idempotency-key']);
    expect(new Set(receivedKeys)).toEqual(new Set(events.map((event) => event.idempotencyKey)));

    const targets = await migrator.db
      .select()
      .from(webhookDeliveryTargets)
      .where(eq(webhookDeliveryTargets.tenantId, tenantId));
    expect(targets).toHaveLength(events.length);
    expect(targets.every((row) => row.status === 'SUCCEEDED')).toBe(true);

    const deliveries = await migrator.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.tenantId, tenantId));
    expect(deliveries).toHaveLength(events.length);
  });
});
