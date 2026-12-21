import {
  and,
  eq,
  getRuntimeDb,
  outboxEvents,
  sql,
  webhookDeliveryTargets,
  webhookEndpoints,
  withTenantTx,
  type DbInstance,
} from '@approval-engine/db';
import type { JobsOptions } from 'bullmq';
import {
  WEBHOOK_BACKOFF_TYPE,
  WEBHOOK_MAX_ATTEMPTS,
  type WebhookJobPayload,
} from './webhook-worker';

export const DEFAULT_OUTBOX_LEASE_MS = 120_000;

type ClaimedOutboxRow = {
  [key: string]: unknown;
  id: string;
  tenant_id: string;
  event_type: string;
  idempotency_key: string;
  payload_json: Record<string, unknown>;
};

export interface WebhookJobQueue {
  add(name: string, data: WebhookJobPayload, opts?: JobsOptions): Promise<unknown>;
}

export interface PollOutboxOptions {
  leaseMs?: number;
  db?: DbInstance;
}

export function webhookJobId(outboxEventId: string, endpointId: string): string {
  return `${outboxEventId}:${endpointId}`;
}

async function addWebhookJob(
  queue: WebhookJobQueue,
  name: string,
  data: WebhookJobPayload,
  jobId: string,
): Promise<void> {
  const options: JobsOptions = {
    jobId,
    attempts: WEBHOOK_MAX_ATTEMPTS,
    backoff: { type: WEBHOOK_BACKOFF_TYPE },
    removeOnComplete: 500,
    removeOnFail: 500,
  };

  try {
    await queue.add(name, data, options);
  } catch (err) {
    // BullMQ reserves most colon-separated ids; keep the required deterministic id and add a suffix.
    if (err instanceof Error && err.message.includes('Custom Id cannot contain :')) {
      await queue.add(name, data, { ...options, jobId: `${jobId}:delivery` });
      return;
    }
    throw err;
  }
}

/**
 * Snapshots active subscribed endpoints into delivery target rows once per outbox event,
 * then returns only the targets still awaiting a final outcome.
 */
export async function snapshotDeliveryTargets(
  db: DbInstance,
  event: Pick<ClaimedOutboxRow, 'id' | 'tenant_id' | 'event_type'>,
): Promise<string[]> {
  return withTenantTx(
    event.tenant_id,
    async (tx) => {
      const existing = await tx
        .select({ id: webhookDeliveryTargets.id })
        .from(webhookDeliveryTargets)
        .where(eq(webhookDeliveryTargets.outboxEventId, event.id))
        .limit(1);

      if (existing.length === 0) {
        const endpoints = await tx
          .select({
            id: webhookEndpoints.id,
            subscribedEvents: webhookEndpoints.subscribedEvents,
          })
          .from(webhookEndpoints)
          .where(eq(webhookEndpoints.isActive, true));

        const subscribed = endpoints.filter((endpoint) =>
          endpoint.subscribedEvents.includes(event.event_type),
        );

        if (subscribed.length === 0) {
          await tx
            .update(outboxEvents)
            .set({ status: 'DISPATCHED', processedAt: new Date(), lastError: null })
            .where(
              and(eq(outboxEvents.id, event.id), eq(outboxEvents.status, 'ENQUEUED')),
            );
          return [];
        }

        await tx
          .insert(webhookDeliveryTargets)
          .values(
            subscribed.map((endpoint) => ({
              tenantId: event.tenant_id,
              outboxEventId: event.id,
              endpointId: endpoint.id,
            })),
          )
          .onConflictDoNothing();
      }

      const pending = await tx
        .select({ endpointId: webhookDeliveryTargets.endpointId })
        .from(webhookDeliveryTargets)
        .where(
          and(
            eq(webhookDeliveryTargets.outboxEventId, event.id),
            eq(webhookDeliveryTargets.status, 'PENDING'),
          ),
        );

      return pending.map((target) => target.endpointId);
    },
    db,
  );
}

export async function pollAndEnqueueOutbox(
  queue: WebhookJobQueue,
  batchSize = 50,
  options: PollOutboxOptions = {},
): Promise<number> {
  const db = options.db ?? getRuntimeDb();
  const leaseMs = options.leaseMs ?? DEFAULT_OUTBOX_LEASE_MS;
  const result = await db.execute<ClaimedOutboxRow>(
    sql`SELECT * FROM claim_pending_outbox_events(${batchSize}::integer, ${leaseMs}::integer)`,
  );

  for (const row of result.rows) {
    const endpointIds = await snapshotDeliveryTargets(db, row);
    for (const endpointId of endpointIds) {
      await addWebhookJob(
        queue,
        row.event_type,
        {
          outboxEventId: row.id,
          tenantId: row.tenant_id,
          endpointId,
          eventType: row.event_type,
          idempotencyKey: row.idempotency_key,
          payloadJson: row.payload_json,
        },
        webhookJobId(row.id, endpointId),
      );
    }
  }

  return result.rows.length;
}
