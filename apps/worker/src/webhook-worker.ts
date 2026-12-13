import {
  eq,
  outboxEvents,
  webhookDeliveries,
  webhookEndpoints,
  withTenantTx,
} from '@approval-engine/db';
import { signWebhookPayload } from './signing';

export const WEBHOOK_QUEUE_NAME = 'webhook-dispatch';

export interface WebhookJobPayload {
  outboxEventId: string;
  tenantId: string;
  eventType: string;
  idempotencyKey: string;
  payloadJson: Record<string, unknown>;
}

export interface ActiveWebhookEndpoint {
  id: string;
  url: string;
  secret: string;
  subscribedEvents: string[];
}

export interface WebhookDeliveryStore {
  listActiveEndpoints(tenantId: string, eventType: string): Promise<ActiveWebhookEndpoint[]>;
  recordDelivery(
    tenantId: string,
    input: {
      outboxEventId: string;
      endpointId: string;
      idempotencyKey: string;
      attempt: number;
      httpStatus: number | null;
      responseBody: string | null;
      errorMessage: string | null;
    },
  ): Promise<void>;
  markDispatched(tenantId: string, outboxEventId: string, attempts: number): Promise<void>;
  markFailedAttempt(
    tenantId: string,
    outboxEventId: string,
    attempts: number,
    errorMessage: string,
    finalFailure: boolean,
  ): Promise<void>;
}

export const pgWebhookStore: WebhookDeliveryStore = {
  async listActiveEndpoints(tenantId, eventType) {
    return withTenantTx(tenantId, async (tx) => {
      const allActive = await tx
        .select()
        .from(webhookEndpoints)
        .where(eq(webhookEndpoints.isActive, true));
      return allActive.filter((ep) => ep.subscribedEvents.includes(eventType));
    });
  },

  async recordDelivery(tenantId, input) {
    await withTenantTx(tenantId, async (tx) => {
      await tx.insert(webhookDeliveries).values({
        tenantId,
        outboxEventId: input.outboxEventId,
        endpointId: input.endpointId,
        idempotencyKey: input.idempotencyKey,
        attempt: input.attempt,
        httpStatus: input.httpStatus,
        responseBody: input.responseBody,
        errorMessage: input.errorMessage,
      });
    });
  },

  async markDispatched(tenantId, outboxEventId, attempts) {
    await withTenantTx(tenantId, async (tx) => {
      await tx
        .update(outboxEvents)
        .set({
          status: 'DISPATCHED',
          attempts,
          lastError: null,
          processedAt: new Date(),
        })
        .where(eq(outboxEvents.id, outboxEventId));
    });
  },

  async markFailedAttempt(tenantId, outboxEventId, attempts, errorMessage, finalFailure) {
    await withTenantTx(tenantId, async (tx) => {
      await tx
        .update(outboxEvents)
        .set({
          status: finalFailure ? 'FAILED' : 'ENQUEUED',
          attempts,
          lastError: errorMessage,
          processedAt: finalFailure ? new Date() : null,
        })
        .where(eq(outboxEvents.id, outboxEventId));
    });
  },
};

export interface DispatchJobInput extends WebhookJobPayload {
  attempt: number;
  maxAttempts: number;
}

export async function dispatchWebhookJob(
  job: DispatchJobInput,
  deps: {
    store?: WebhookDeliveryStore;
    fetchFn?: typeof fetch;
  } = {},
): Promise<void> {
  const store = deps.store ?? pgWebhookStore;
  const fetchFn = deps.fetchFn ?? fetch;

  const endpoints = await store.listActiveEndpoints(job.tenantId, job.eventType);
  if (endpoints.length === 0) {
    await store.markDispatched(job.tenantId, job.outboxEventId, job.attempt);
    return;
  }

  const rawBody = JSON.stringify({
    id: job.outboxEventId,
    eventType: job.eventType,
    idempotencyKey: job.idempotencyKey,
    data: job.payloadJson,
  });

  const errors: string[] = [];

  for (const endpoint of endpoints) {
    const signature = signWebhookPayload(endpoint.secret, rawBody);
    try {
      const response = await fetchFn(endpoint.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Event': job.eventType,
          'X-Idempotency-Key': job.idempotencyKey,
          'X-Webhook-Signature': signature,
        },
        body: rawBody,
        signal: AbortSignal.timeout(10_000),
      });

      const responseBody = (await response.text()).slice(0, 500);
      await store.recordDelivery(job.tenantId, {
        outboxEventId: job.outboxEventId,
        endpointId: endpoint.id,
        idempotencyKey: job.idempotencyKey,
        attempt: job.attempt,
        httpStatus: response.status,
        responseBody,
        errorMessage: response.ok ? null : `HTTP ${response.status}`,
      });

      if (!response.ok) {
        errors.push(`Endpoint ${endpoint.url} responded with HTTP ${response.status}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Network error';
      await store.recordDelivery(job.tenantId, {
        outboxEventId: job.outboxEventId,
        endpointId: endpoint.id,
        idempotencyKey: job.idempotencyKey,
        attempt: job.attempt,
        httpStatus: null,
        responseBody: null,
        errorMessage: message,
      });
      errors.push(`Endpoint ${endpoint.url} failed: ${message}`);
    }
  }

  if (errors.length > 0) {
    const summary = errors.join('; ');
    const isFinal = job.attempt >= job.maxAttempts;
    await store.markFailedAttempt(job.tenantId, job.outboxEventId, job.attempt, summary, isFinal);
    throw new Error(summary);
  }

  await store.markDispatched(job.tenantId, job.outboxEventId, job.attempt);
}
