import { describe, expect, it } from 'vitest';
import { dispatchWebhookJob, type WebhookDeliveryStore } from '../src/webhook-worker';

describe('dispatchWebhookJob', () => {
  function createFakeStore(endpoints: Array<{ id: string; url: string; secret: string; subscribedEvents: string[] }>) {
    const deliveries: Array<{ endpointId: string; attempt: number; httpStatus: number | null; errorMessage: string | null }> = [];
    const statuses: Array<{ status: string; attempts: number; lastError?: string }> = [];

    const store: WebhookDeliveryStore = {
      listActiveEndpoints: async () => endpoints,
      recordDelivery: async (_tenantId, input) => {
        deliveries.push({
          endpointId: input.endpointId,
          attempt: input.attempt,
          httpStatus: input.httpStatus,
          errorMessage: input.errorMessage,
        });
      },
      markDispatched: async () => {
        statuses.push({ status: 'DISPATCHED', attempts: 1 });
      },
      markFailedAttempt: async (_tenantId, _eventId, attempts, errorMessage, finalFailure) => {
        statuses.push({
          status: finalFailure ? 'FAILED' : 'ENQUEUED',
          attempts,
          lastError: errorMessage,
        });
      },
    };

    return { store, deliveries, statuses };
  }

  it('delivers signed payload with idempotency header and marks DISPATCHED on 2xx', async () => {
    const { store, deliveries, statuses } = createFakeStore([
      {
        id: 'ep-1',
        url: 'https://hooks.example.com/approvals',
        secret: 'whsec_test_1234567890abcdef',
        subscribedEvents: ['request.approved'],
      },
    ]);

    const capturedHeaders: Record<string, string> = {};
    await dispatchWebhookJob(
      {
        outboxEventId: 'evt-1',
        tenantId: 'tenant-1',
        eventType: 'request.approved',
        idempotencyKey: 'approval_request:req-1:request.approved:v3',
        payloadJson: { requestId: 'req-1', status: 'APPROVED' },
        attempt: 1,
        maxAttempts: 5,
      },
      {
        store,
        fetchFn: async (_url, init) => {
          const headers = init?.headers as Record<string, string>;
          Object.assign(capturedHeaders, headers);
          return new Response('ok', { status: 200 });
        },
      },
    );

    expect(capturedHeaders['X-Idempotency-Key']).toBe('approval_request:req-1:request.approved:v3');
    expect(capturedHeaders['X-Webhook-Event']).toBe('request.approved');
    expect(capturedHeaders['X-Webhook-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(deliveries).toEqual([
      { endpointId: 'ep-1', attempt: 1, httpStatus: 200, errorMessage: null },
    ]);
    expect(statuses).toEqual([{ status: 'DISPATCHED', attempts: 1 }]);
  });

  it('logs failed attempt and throws for BullMQ retry when endpoint returns 500', async () => {
    const { store, deliveries, statuses } = createFakeStore([
      {
        id: 'ep-1',
        url: 'https://hooks.example.com/approvals',
        secret: 'whsec_test_1234567890abcdef',
        subscribedEvents: ['request.approved'],
      },
    ]);

    await expect(
      dispatchWebhookJob(
        {
          outboxEventId: 'evt-1',
          tenantId: 'tenant-1',
          eventType: 'request.approved',
          idempotencyKey: 'idem-1',
          payloadJson: { ok: true },
          attempt: 2,
          maxAttempts: 5,
        },
        {
          store,
          fetchFn: async () => new Response('upstream error', { status: 500 }),
        },
      ),
    ).rejects.toThrow(/500/);

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.httpStatus).toBe(500);
    expect(statuses[0]).toMatchObject({ status: 'ENQUEUED', attempts: 2 });
  });
});
