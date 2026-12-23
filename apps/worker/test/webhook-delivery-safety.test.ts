import { describe, expect, it, vi } from 'vitest';
import { encryptWebhookSecret } from '@approval-engine/shared/webhook-secret';
import { WebhookDeliveryError } from '../src/retry-policy';
import {
  dispatchWebhookJob,
  type WebhookDeliveryStore,
} from '../src/webhook-worker';
import { startHttpServer } from './http-test-server';

const TEST_WEBHOOK_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString(
  'base64',
);
const PLAINTEXT_SECRET = 'whsec_test_ssrf_secret_1234567890';
const TENANT_ID = 'tenant-delivery-safety';
const ENDPOINT_ID = 'ep-delivery-safety';

interface RecordedDelivery {
  httpStatus: number | null;
  responseBody: string | null;
  errorMessage: string | null;
}

interface RecordedCompletion {
  succeeded: boolean;
  errorMessage: string | null;
}

function createFakeStore(url: string) {
  const deliveries: RecordedDelivery[] = [];
  const completions: RecordedCompletion[] = [];
  const store: WebhookDeliveryStore = {
    loadDeliveryTarget: async () => ({
      status: 'PENDING',
      endpoint: {
        id: ENDPOINT_ID,
        url,
        secret: encryptWebhookSecret(
          PLAINTEXT_SECRET,
          TEST_WEBHOOK_SECRET_KEY,
          TENANT_ID,
          ENDPOINT_ID,
        ),
      },
    }),
    recordDelivery: async (_tenantId, input) => {
      deliveries.push({
        httpStatus: input.httpStatus,
        responseBody: input.responseBody,
        errorMessage: input.errorMessage,
      });
    },
    completeDeliveryTarget: async (_tenantId, input) => {
      completions.push({ succeeded: input.succeeded, errorMessage: input.errorMessage });
    },
  };
  return { store, deliveries, completions };
}

function jobInput() {
  return {
    outboxEventId: 'evt-delivery-safety',
    tenantId: TENANT_ID,
    endpointId: ENDPOINT_ID,
    eventType: 'request.approved',
    idempotencyKey: 'approval_request:req-safety:request.approved:v1',
    payloadJson: { requestId: 'req-safety' },
    attempt: 1,
    maxAttempts: 5,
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

describe('webhook delivery safety', () => {
  it('never follows redirects to a private address', async () => {
    const target = await startHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('should not be reached');
    });
    const redirector = await startHttpServer((_req, res) => {
      res.writeHead(302, { Location: target.url });
      res.end('redirecting');
    });

    try {
      const { store, deliveries, completions } = createFakeStore(redirector.url);
      const err = await expectWebhookError(
        dispatchWebhookJob(jobInput(), {
          store,
          secretKey: TEST_WEBHOOK_SECRET_KEY,
          allowPrivate: true,
        }),
      );

      expect(err.retryable).toBe(false);
      expect(err.httpStatus).toBe(302);
      expect(err.message).toMatch(/redirect/i);
      expect(deliveries[0]).toMatchObject({ httpStatus: 302 });
      expect(deliveries[0]!.errorMessage).toMatch(/redirect/i);
      expect(completions).toEqual([
        { succeeded: false, errorMessage: deliveries[0]!.errorMessage },
      ]);
      expect(redirector.requests).toHaveLength(1);
      expect(target.requests).toHaveLength(0);
    } finally {
      await redirector.close();
      await target.close();
    }
  });

  it('connects to the validated address even if DNS answers would change later (DNS rebinding)', async () => {
    const server = await startHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('rebind-safe');
    });

    try {
      const port = new URL(server.url).port;
      const answers = vi
        .fn<() => Promise<Array<{ address: string; family: number }>>>()
        .mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }])
        .mockResolvedValue([{ address: '10.0.0.99', family: 4 }]);
      const { store, completions } = createFakeStore(
        `http://rebind.example.test:${port}/webhook`,
      );

      await dispatchWebhookJob(jobInput(), {
        store,
        secretKey: TEST_WEBHOOK_SECRET_KEY,
        allowPrivate: true,
        resolveHostname: answers,
      });

      expect(answers).toHaveBeenCalledTimes(1);
      expect(server.requests).toHaveLength(1);
      expect(completions).toEqual([{ succeeded: true, errorMessage: null }]);
    } finally {
      await server.close();
    }
  });
});
