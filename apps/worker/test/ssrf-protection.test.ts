import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { encryptWebhookSecret } from '@approval-engine/shared/webhook-secret';
import { WebhookDeliveryError } from '../src/retry-policy';
import {
  dispatchWebhookJob,
  type WebhookDeliveryStore,
  type WebhookDeliveryTargetStatus,
} from '../src/webhook-worker';

const TEST_WEBHOOK_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString(
  'base64',
);
const PLAINTEXT_SECRET = 'whsec_test_ssrf_secret_1234567890';
const TENANT_ID = 'tenant-ssrf';
const ENDPOINT_ID = 'ep-ssrf';
const originalAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE;

beforeAll(() => {
  // Dedicated suite runs with the dev escape hatch OFF.
  process.env.WEBHOOK_ALLOW_PRIVATE = 'false';
});

afterAll(() => {
  if (originalAllowPrivate === undefined) {
    delete process.env.WEBHOOK_ALLOW_PRIVATE;
  } else {
    process.env.WEBHOOK_ALLOW_PRIVATE = originalAllowPrivate;
  }
});

interface RecordedDelivery {
  httpStatus: number | null;
  responseBody: string | null;
  errorMessage: string | null;
}

interface RecordedCompletion {
  succeeded: boolean;
  errorMessage: string | null;
}

function createFakeStore(options: { url: string; targetStatus?: WebhookDeliveryTargetStatus }) {
  const deliveries: RecordedDelivery[] = [];
  const completions: RecordedCompletion[] = [];
  const store: WebhookDeliveryStore = {
    loadDeliveryTarget: async () => ({
      status: options.targetStatus ?? 'PENDING',
      endpoint: {
        id: ENDPOINT_ID,
        url: options.url,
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

function jobInput(attempt = 1, maxAttempts = 5) {
  return {
    outboxEventId: 'evt-ssrf',
    tenantId: TENANT_ID,
    endpointId: ENDPOINT_ID,
    eventType: 'request.approved',
    idempotencyKey: 'approval_request:req-ssrf:request.approved:v1',
    payloadJson: { requestId: 'req-ssrf' },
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

describe('webhook SSRF protection with WEBHOOK_ALLOW_PRIVATE off', () => {
  it.each([
    ['loopback IPv4', 'https://127.0.0.1/hook'],
    ['private 10/8 IPv4', 'https://10.0.0.1/hook'],
    ['private 172.16/12 IPv4', 'https://172.16.5.4/hook'],
    ['private 192.168/16 IPv4', 'https://192.168.1.10/hook'],
    ['CGNAT IPv4', 'https://100.64.1.1/hook'],
    ['cloud metadata IPv4', 'https://169.254.169.254/latest/meta-data'],
    ['IPv6 loopback', 'https://[::1]/hook'],
    ['IPv4-mapped private IPv6', 'https://[::ffff:127.0.0.1]/hook'],
    ['NAT64 metadata IPv6', 'https://[64:ff9b::169.254.169.254]/hook'],
    ['decimal IPv4 encoding', 'https://2130706433/hook'],
    ['hex IPv4 encoding', 'https://0x7f000001/hook'],
    ['octal IPv4 encoding', 'https://0177.0.0.1/hook'],
    ['localhost hostname', 'https://localhost/hook'],
    ['.local hostname', 'https://printer.local/hook'],
    ['.internal hostname', 'https://metadata.google.internal/computeMetadata/v1'],
    ['plain HTTP', 'http://93.184.216.34/hook'],
    ['credentials in URL', 'https://user:pass@93.184.216.34/hook'],
  ])('blocks %s as a final non-retryable failure', async (_label, url) => {
    const resolver = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const { store, deliveries, completions } = createFakeStore({ url });

    const err = await expectWebhookError(
      dispatchWebhookJob(jobInput(1, 5), {
        store,
        secretKey: TEST_WEBHOOK_SECRET_KEY,
        resolveHostname: resolver,
      }),
    );

    expect(err.retryable).toBe(false);
    expect(err.httpStatus).toBeNull();
    expect(resolver).not.toHaveBeenCalled();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.httpStatus).toBeNull();
    expect(deliveries[0]!.errorMessage).toBeTruthy();
    expect(completions).toEqual([
      { succeeded: false, errorMessage: deliveries[0]!.errorMessage },
    ]);
  });

  it('blocks a hostname resolving to a private address without attempting a connection', async () => {
    const resolver = vi.fn(async () => [{ address: '10.0.0.23', family: 4 }]);
    const { store, deliveries, completions } = createFakeStore({
      url: 'https://hooks.example.com/webhook',
    });

    const err = await expectWebhookError(
      dispatchWebhookJob(jobInput(1, 5), {
        store,
        secretKey: TEST_WEBHOOK_SECRET_KEY,
        resolveHostname: resolver,
      }),
    );

    expect(err.retryable).toBe(false);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(deliveries[0]!.errorMessage).toMatch(/10\.0\.0\.23/);
    expect(completions).toEqual([
      { succeeded: false, errorMessage: deliveries[0]!.errorMessage },
    ]);
  });

  it('blocks a hostname resolving to metadata IP 169.254.169.254', async () => {
    const resolver = vi.fn(async () => [{ address: '169.254.169.254', family: 4 }]);
    const { store, completions } = createFakeStore({
      url: 'https://hooks.example.com/webhook',
    });

    const err = await expectWebhookError(
      dispatchWebhookJob(jobInput(1, 5), {
        store,
        secretKey: TEST_WEBHOOK_SECRET_KEY,
        resolveHostname: resolver,
      }),
    );

    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/169\.254\.169\.254/);
    expect(completions).toHaveLength(1);
  });

  it('blocks a hostname resolving to both public and private addresses if ANY address is non-public', async () => {
    const resolver = vi.fn(async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.20', family: 4 },
    ]);
    const { store, completions } = createFakeStore({
      url: 'https://hooks.example.com/webhook',
    });

    const err = await expectWebhookError(
      dispatchWebhookJob(jobInput(1, 5), {
        store,
        secretKey: TEST_WEBHOOK_SECRET_KEY,
        resolveHostname: resolver,
      }),
    );

    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/192\.168\.1\.20/);
    expect(completions).toHaveLength(1);
  });

  it('blocks when DNS returns no addresses', async () => {
    const resolver = vi.fn(async () => []);
    const { store } = createFakeStore({ url: 'https://hooks.example.com/webhook' });

    const err = await expectWebhookError(
      dispatchWebhookJob(jobInput(1, 5), {
        store,
        secretKey: TEST_WEBHOOK_SECRET_KEY,
        resolveHostname: resolver,
      }),
    );

    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/no addresses/i);
  });

  it('fails safely without leaking secret material when the stored secret cannot be decrypted', async () => {
    const resolver = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const { store, deliveries, completions } = createFakeStore({
      url: 'https://hooks.example.com/webhook',
      targetStatus: 'PENDING',
    });

    const originalLoad = store.loadDeliveryTarget;
    store.loadDeliveryTarget = async (tenantId, outboxEventId, endpointId) => {
      const target = await originalLoad(tenantId, outboxEventId, endpointId);
      return target ? { ...target, endpoint: { ...target.endpoint, secret: 'plaintext-legacy' } } : null;
    };

    const err = await expectWebhookError(
      dispatchWebhookJob(jobInput(1, 5), {
        store,
        secretKey: TEST_WEBHOOK_SECRET_KEY,
        resolveHostname: resolver,
      }),
    );

    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/decrypt/i);
    expect(err.message).not.toContain(PLAINTEXT_SECRET);
    expect(err.message).not.toContain('plaintext-legacy');
    expect(deliveries).toHaveLength(1);
    expect(completions).toHaveLength(1);
  });
});
