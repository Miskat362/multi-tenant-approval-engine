import type { Queue } from 'bullmq';
import { getRuntimeDb, sql } from '@approval-engine/db';
import type { WebhookJobPayload } from './webhook-worker';

type ClaimedOutboxRow = {
  [key: string]: unknown;
  id: string;
  tenant_id: string;
  event_type: string;
  idempotency_key: string;
  payload_json: Record<string, unknown>;
};

export async function pollAndEnqueueOutbox(
  queue: Queue<WebhookJobPayload>,
  batchSize = 50,
): Promise<number> {
  const db = getRuntimeDb();
  const result = await db.execute<ClaimedOutboxRow>(
    sql`SELECT * FROM claim_pending_outbox_events(${batchSize})`,
  );

  for (const row of result.rows) {
    await queue.add(
      row.event_type,
      {
        outboxEventId: row.id,
        tenantId: row.tenant_id,
        eventType: row.event_type,
        idempotencyKey: row.idempotency_key,
        payloadJson: row.payload_json,
      },
      {
        jobId: row.id,
        attempts: 5,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );
  }

  return result.rows.length;
}
