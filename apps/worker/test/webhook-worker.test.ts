import { describe, expect, it } from 'vitest';
import { encryptWebhookSecret } from '@approval-engine/shared/webhook-secret';
import { WebhookDeliveryError } from '../src/retry-policy';
import { verifyWebhookSignature } from '../src/signing';
import {
  DEFAULT_DELIVERY_TIMEOUT_MS,
  dispatchWebhookJob,
  type WebhookDeliveryStore,
  type WebhookDeliveryTargetStatus,
} from '../src/webhook-worker';
import { startHttpServer } from './http-test-server';

const TEST_WEBHOOK_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString(
  'base64',
);
const PLAINTEXT_SECRET = 'whsec_test_1234567890abcdef';
const TEST_TENANT_ID = 'tenant-1';
const TEST_ENDPOINT_ID = 'ep-1';

interface RecordedDelivery {
  endpointId: string;
  attempt: number;
  httpStatus: number | null;
  responseBody: string | null;
  errorMessage: string | null;
}

interface RecordedCompletion {
  endpointId: string;
  attempt: number;
  succeeded: boolean;
  errorMessage: string | null;
}

function createFakeStore(options: {
  url: string;
  targetStatus?: WebhookDeliveryTargetStatus | null;
  secret?: string;
}) {
  const deliveries: RecordedDelivery[] = [];
  const completions: RecordedCompletion[] = [];

  const store: WebhookDeliveryStore = {
    loadDeliveryTarget: async () => {
      if (options.targetStatus === null) {
        return null;
      }
      return {
        status: options.targetStatus ?? 'PENDING',
        endpoint: {
          id: TEST_ENDPOINT_ID,
          url: options.url,
          secret:
            options.secret ??
            encryptWebhookSecret(
              PLAINTEXT_SECRET,
              TEST_WEBHOOK_SECRET_KEY,
              TEST_TENANT_ID,
              TEST_ENDPOINT_ID,
            ),
        },
      };
    },
    recordDelivery: async (_tenantId, input) => {
      deliveries.push({
        endpointId: input.endpointId,
        attempt: input.attempt,
        httpStatus: input.httpStatus,
        responseBody: input.responseBody,
        errorMessage: input.errorMessage,
      });
    },
    completeDeliveryTarget: async (_tenantId, input) => {
      completions.push({
        endpointId: input.endpointId,
        attempt: input.attempt,
        succeeded: input.succeeded,
        errorMessage: input.errorMessage,
      });
    },
  };

  return { store, deliveries, completions };
}

const LOCAL_HTTP_DEPS = {
  secretKey: TEST_WEBHOOK_SECRET_KEY,
  allowPrivate: true,
} as const;

function jobInput(attempt = 1, maxAttempts = 5) {
  return {
    outboxEventId: 'evt-1',
    tenantId: TEST_TENANT_ID,
    endpointId: TEST_ENDPOINT_ID,
    eventType: 'request.approved',
    idempotencyKey: 'approval_request:req-1:request.approved:v3',
    payloadJson: { requestId: 'req-1', status: 'APPROVED' },
    attempt,
    maxAttempts,
  };
}

async function expectWebhookError(promise: Promise<unknown>): Promise<WebhookDeliveryError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(WebhookDeliveryError);
    return err as WebhookDeliveryError;
  }
  throw new Error('Expected dispatchWebhookJob to fail');
}

describe('dispatchWebhookJob', () => {
  it('uses a 5 second delivery timeout by default', () => {
    expect(DEFAULT_DELIVERY_TIMEOUT_MS).toBe(5_000);
  });

  it('delivers a signed payload with idempotency header and marks the target succeeded on 200', async () => {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });

    try {
      const { store, deliveries, completions } = createFakeStore({ url: server.url });
      await dispatchWebhookJob(jobInput(), { store, ...LOCAL_HTTP_DEPS });

      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]!.headers['x-idempotency-key']).toBe(
        'approval_request:req-1:request.approved:v3',
      );
      expect(server.requests[0]!.headers['x-webhook-event']).toBe('request.approved');
      const signature = String(server.requests[0]!.headers['x-webhook-signature']);
      expect(signature).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
      expect(verifyWebhookSignature(PLAINTEXT_SECRET, server.requests[0]!.body, signature)).toBe(
        true,
      );
      expect(deliveries).toEqual([
        {
          endpointId: 'ep-1',
          attempt: 1,
          httpStatus: 200,
          responseBody: 'ok',
          errorMessage: null,
        },
      ]);
      expect(completions).toEqual([
        { endpointId: 'ep-1', attempt: 1, succeeded: true, errorMessage: null },
      ]);
    } finally {
      await server.close();
    }
  });

  it('truncates stored response bodies to 2 KB', async () => {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('x'.repeat(3_000));
    });

    try {
      const { store, deliveries } = createFakeStore({ url: server.url });
      await dispatchWebhookJob(jobInput(), { store, ...LOCAL_HTTP_DEPS });

      expect(deliveries[0]!.responseBody).toHaveLength(2_048);
    } finally {
      await server.close();
    }
  });

  it('marks a 400 response as a permanent target failure without retrying', async () => {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(400);
      res.end('bad request');
    });

    try {
      const { store, deliveries, completions } = createFakeStore({ url: server.url });
      const err = await expectWebhookError(
        dispatchWebhookJob(jobInput(1, 5), { store, ...LOCAL_HTTP_DEPS }),
      );

      expect(err.retryable).toBe(false);
      expect(server.requests).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({ attempt: 1, httpStatus: 400 });
      expect(completions).toEqual([
        { endpointId: 'ep-1', attempt: 1, succeeded: false, errorMessage: 'HTTP 400' },
      ]);
    } finally {
      await server.close();
    }
  });

  it('retries a 408 request timeout response', async () => {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(408);
      res.end('timeout');
    });

    try {
      const { store, completions } = createFakeStore({ url: server.url });
      const err = await expectWebhookError(
        dispatchWebhookJob(jobInput(2, 5), { store, ...LOCAL_HTTP_DEPS }),
      );

      expect(err.retryable).toBe(true);
      expect(completions).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('retries a 429 response and carries a capped Retry-After delay', async () => {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(429, { 'Retry-After': '30' });
      res.end('slow down');
    });

    try {
      const { store, completions } = createFakeStore({ url: server.url });
      const err = await expectWebhookError(
        dispatchWebhookJob(jobInput(1, 5), { store, ...LOCAL_HTTP_DEPS }),
      );

      expect(err.retryable).toBe(true);
      expect(err.retryAfterMs).toBe(30_000);
      expect(completions).toEqual([]);

      const capped = await startHttpServer((_req, res) => {
        res.writeHead(429, { 'Retry-After': '120' });
        res.end('slow down');
      });
      try {
        const cappedFake = createFakeStore({ url: capped.url });
        const cappedErr = await expectWebhookError(
          dispatchWebhookJob(jobInput(1, 5), {
            store: cappedFake.store,
            ...LOCAL_HTTP_DEPS,
          }),
        );
        expect(cappedErr.retryAfterMs).toBe(60_000);
      } finally {
        await capped.close();
      }
    } finally {
      await server.close();
    }
  });

  it('retries a 500 response until the final attempt is exhausted', async () => {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(500);
      res.end('upstream error');
    });

    try {
      const { store, deliveries, completions } = createFakeStore({ url: server.url });
      const err = await expectWebhookError(
        dispatchWebhookJob(jobInput(5, 5), { store, ...LOCAL_HTTP_DEPS }),
      );

      expect(err.retryable).toBe(false);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({ attempt: 5, httpStatus: 500 });
      expect(completions).toEqual([
        { endpointId: 'ep-1', attempt: 5, succeeded: false, errorMessage: 'HTTP 500' },
      ]);
    } finally {
      await server.close();
    }
  });

  it('records and retries network errors', async () => {
    const server = await startHttpServer((_req, res) => {
      res.socket?.destroy();
    });

    try {
      const { store, deliveries, completions } = createFakeStore({ url: server.url });
      const err = await expectWebhookError(
        dispatchWebhookJob(jobInput(1, 5), { store, ...LOCAL_HTTP_DEPS }),
      );

      expect(err.retryable).toBe(true);
      expect(err.httpStatus).toBeNull();
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.httpStatus).toBeNull();
      expect(deliveries[0]!.responseBody).toBeNull();
      expect(deliveries[0]!.errorMessage).toBeTruthy();
      expect(completions).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('records and retries timeouts', async () => {
    const server = await startHttpServer(() => {
      // Intentionally never respond.
    });

    try {
      const { store, deliveries, completions } = createFakeStore({ url: server.url });
      const err = await expectWebhookError(
        dispatchWebhookJob(jobInput(1, 5), {
          store,
          ...LOCAL_HTTP_DEPS,
          timeoutMs: 50,
        }),
      );

      expect(err.retryable).toBe(true);
      expect(err.httpStatus).toBeNull();
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.httpStatus).toBeNull();
      expect(deliveries[0]!.errorMessage).toMatch(/timed out/i);
      expect(completions).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('never re-delivers a target that is already in a final state', async () => {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });

    try {
      const { store, deliveries, completions } = createFakeStore({
        url: server.url,
        targetStatus: 'SUCCEEDED',
      });
      await dispatchWebhookJob(jobInput(), { store, ...LOCAL_HTTP_DEPS });

      expect(server.requests).toEqual([]);
      expect(deliveries).toEqual([]);
      expect(completions).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
