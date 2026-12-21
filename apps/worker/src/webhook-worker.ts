import {
  and,
  eq,
  outboxEvents,
  sql,
  webhookDeliveries,
  webhookDeliveryTargets,
  webhookEndpoints,
  withTenantTx,
  type DbTransaction,
} from '@approval-engine/db';
import {
  WebhookDeliveryError,
  isRetryableHttpStatus,
  parseRetryAfterMs,
} from './retry-policy';
import { signWebhookPayload } from './signing';

export * from './retry-policy';

export const WEBHOOK_QUEUE_NAME = 'webhook-dispatch';
const MAX_RESPONSE_BODY_LENGTH = 2_048;
const DEFAULT_DELIVERY_TIMEOUT_MS = 10_000;

export interface WebhookJobPayload {
  outboxEventId: string;
  tenantId: string;
  endpointId: string;
  eventType: string;
  idempotencyKey: string;
  payloadJson: Record<string, unknown>;
}

export interface ActiveWebhookEndpoint {
  id: string;
  url: string;
  secret: string;
}

export type WebhookDeliveryTargetStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export interface WebhookDeliveryTarget {
  status: WebhookDeliveryTargetStatus;
  endpoint: ActiveWebhookEndpoint;
}

export interface WebhookDeliveryStore {
  loadDeliveryTarget(
    tenantId: string,
    outboxEventId: string,
    endpointId: string,
  ): Promise<WebhookDeliveryTarget | null>;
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
  completeDeliveryTarget(
    tenantId: string,
    input: {
      outboxEventId: string;
      endpointId: string;
      attempt: number;
      succeeded: boolean;
      errorMessage: string | null;
    },
  ): Promise<void>;
}

export async function finalizeOutboxEventInTx(
  tx: DbTransaction,
  outboxEventId: string,
  now: Date,
): Promise<void> {
  const targets = await tx
    .select({
      status: webhookDeliveryTargets.status,
      lastError: webhookDeliveryTargets.lastError,
    })
    .from(webhookDeliveryTargets)
    .where(eq(webhookDeliveryTargets.outboxEventId, outboxEventId));

  if (targets.length === 0 || targets.some((target) => target.status === 'PENDING')) {
    return;
  }

  const failedErrors = targets
    .filter((target) => target.status === 'FAILED')
    .map((target) => target.lastError)
    .filter((message): message is string => Boolean(message));

  if (failedErrors.length > 0) {
    await tx
      .update(outboxEvents)
      .set({
        status: 'FAILED',
        lastError: failedErrors.join('; '),
        processedAt: now,
      })
      .where(eq(outboxEvents.id, outboxEventId));
    return;
  }

  await tx
    .update(outboxEvents)
    .set({ status: 'DISPATCHED', lastError: null, processedAt: now })
    .where(eq(outboxEvents.id, outboxEventId));
}

export const pgWebhookStore: WebhookDeliveryStore = {
  async loadDeliveryTarget(tenantId, outboxEventId, endpointId) {
    return withTenantTx(tenantId, async (tx) => {
      const [row] = await tx
        .select({
          status: webhookDeliveryTargets.status,
          endpointId: webhookEndpoints.id,
          url: webhookEndpoints.url,
          secret: webhookEndpoints.secret,
        })
        .from(webhookDeliveryTargets)
        .innerJoin(
          webhookEndpoints,
          and(
            eq(webhookEndpoints.tenantId, webhookDeliveryTargets.tenantId),
            eq(webhookEndpoints.id, webhookDeliveryTargets.endpointId),
          ),
        )
        .where(
          and(
            eq(webhookDeliveryTargets.outboxEventId, outboxEventId),
            eq(webhookDeliveryTargets.endpointId, endpointId),
          ),
        )
        .limit(1);

      if (!row) {
        return null;
      }

      return {
        status: row.status,
        endpoint: { id: row.endpointId, url: row.url, secret: row.secret },
      };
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

      await tx
        .update(outboxEvents)
        .set({ attempts: sql`GREATEST(${outboxEvents.attempts}, ${input.attempt})` })
        .where(eq(outboxEvents.id, input.outboxEventId));
    });
  },

  async completeDeliveryTarget(tenantId, input) {
    await withTenantTx(tenantId, async (tx) => {
      const now = new Date();

      // Lock the outbox row first, then update the target and finalize in the same transaction.
      const [event] = await tx
        .select({ status: outboxEvents.status })
        .from(outboxEvents)
        .where(eq(outboxEvents.id, input.outboxEventId))
        .for('update');

      if (!event) {
        return;
      }

      await tx
        .update(webhookDeliveryTargets)
        .set({
          status: input.succeeded ? 'SUCCEEDED' : 'FAILED',
          lastError: input.succeeded ? null : input.errorMessage,
          updatedAt: now,
        })
        .where(
          and(
            eq(webhookDeliveryTargets.outboxEventId, input.outboxEventId),
            eq(webhookDeliveryTargets.endpointId, input.endpointId),
            eq(webhookDeliveryTargets.status, 'PENDING'),
          ),
        );

      await tx
        .update(outboxEvents)
        .set({ attempts: sql`GREATEST(${outboxEvents.attempts}, ${input.attempt})` })
        .where(eq(outboxEvents.id, input.outboxEventId));

      if (event.status === 'DISPATCHED' || event.status === 'FAILED') {
        return;
      }

      await finalizeOutboxEventInTx(tx, input.outboxEventId, now);
    });
  },
};

export interface DispatchJobInput extends WebhookJobPayload {
  attempt: number;
  maxAttempts: number;
}

export interface DispatchJobDeps {
  store?: WebhookDeliveryStore;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

function formatNetworkError(err: unknown, timeoutMs: number): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      return `Request timed out after ${timeoutMs}ms`;
    }
    return err.message || 'Network error';
  }
  return 'Network error';
}

function truncateResponseBody(body: string): string {
  if (Buffer.byteLength(body, 'utf8') <= MAX_RESPONSE_BODY_LENGTH) {
    return body;
  }

  let truncated = '';
  let bytes = 0;
  for (const char of body) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (bytes + charBytes > MAX_RESPONSE_BODY_LENGTH) {
      break;
    }
    truncated += char;
    bytes += charBytes;
  }
  return truncated;
}

export async function dispatchWebhookJob(
  job: DispatchJobInput,
  deps: DispatchJobDeps = {},
): Promise<void> {
  const store = deps.store ?? pgWebhookStore;
  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const now = deps.now ?? Date.now;

  const target = await store.loadDeliveryTarget(
    job.tenantId,
    job.outboxEventId,
    job.endpointId,
  );
  if (!target || target.status !== 'PENDING') {
    return;
  }

  const endpoint = target.endpoint;
  const rawBody = JSON.stringify({
    id: job.outboxEventId,
    eventType: job.eventType,
    idempotencyKey: job.idempotencyKey,
    data: job.payloadJson,
  });
  const signature = signWebhookPayload(endpoint.secret, rawBody);
  const deliveryBase = {
    outboxEventId: job.outboxEventId,
    endpointId: job.endpointId,
    idempotencyKey: job.idempotencyKey,
    attempt: job.attempt,
  };
  const completionBase = {
    outboxEventId: job.outboxEventId,
    endpointId: job.endpointId,
    attempt: job.attempt,
  };

  let response: Response;
  let responseBody: string;
  try {
    response = await fetchFn(endpoint.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Event': job.eventType,
        'X-Idempotency-Key': job.idempotencyKey,
        'X-Webhook-Signature': signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(timeoutMs),
    });
    responseBody = truncateResponseBody(await response.text());
  } catch (err) {
    const message = formatNetworkError(err, timeoutMs);
    await store.recordDelivery(job.tenantId, {
      ...deliveryBase,
      httpStatus: null,
      responseBody: null,
      errorMessage: message,
    });

    const retryable = job.attempt < job.maxAttempts;
    if (!retryable) {
      await store.completeDeliveryTarget(job.tenantId, {
        ...completionBase,
        succeeded: false,
        errorMessage: message,
      });
    }

    throw new WebhookDeliveryError(message, {
      httpStatus: null,
      retryable,
      retryAfterMs: null,
    });
  }

  const succeeded = response.ok;
  const errorMessage = succeeded ? null : `HTTP ${response.status}`;

  await store.recordDelivery(job.tenantId, {
    ...deliveryBase,
    httpStatus: response.status,
    responseBody,
    errorMessage,
  });

  if (succeeded) {
    await store.completeDeliveryTarget(job.tenantId, {
      ...completionBase,
      succeeded: true,
      errorMessage: null,
    });
    return;
  }

  const retryable = isRetryableHttpStatus(response.status) && job.attempt < job.maxAttempts;
  if (!retryable) {
    await store.completeDeliveryTarget(job.tenantId, {
      ...completionBase,
      succeeded: false,
      errorMessage,
    });
  }

  const retryAfterMs =
    response.status === 429
      ? parseRetryAfterMs(response.headers.get('retry-after'), now())
      : null;

  throw new WebhookDeliveryError(
    `Endpoint ${endpoint.url} responded with HTTP ${response.status}`,
    {
      httpStatus: response.status,
      retryable,
      retryAfterMs,
    },
  );
}
