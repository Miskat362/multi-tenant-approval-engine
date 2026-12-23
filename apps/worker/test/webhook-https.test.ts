import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo, LookupFunction } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { encryptWebhookSecret } from '@approval-engine/shared/webhook-secret';
import {
  createPinnedLookup,
  dispatchWebhookJob,
  type ResolvedAddress,
  type WebhookDeliveryStore,
} from '../src/webhook-worker';
import { verifyWebhookSignature } from '../src/signing';

const TEST_WEBHOOK_SECRET_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString(
  'base64',
);
const PLAINTEXT_SECRET = 'whsec_test_https_secret_1234567890';
const TENANT_ID = 'tenant-https';
const ENDPOINT_ID = 'ep-https';
const TEST_CERT = readFileSync(new URL('./fixtures/webhook-test-cert.pem', import.meta.url), 'utf8');
const TEST_KEY = readFileSync(new URL('./fixtures/webhook-test-key.pem', import.meta.url), 'utf8');

interface CapturedRequest {
  headers: IncomingHttpHeaders;
  body: string;
}

interface TlsTestServer {
  port: number;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

async function startTlsServer(): Promise<TlsTestServer> {
  const requests: CapturedRequest[] = [];
  const server = createHttpsServer({ key: TEST_KEY, cert: TEST_CERT }, (req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      requests.push({ headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function lookupOnce(
  lookup: LookupFunction,
  options: LookupOptions,
): Promise<{ address: string | LookupAddress[]; family?: number }> {
  return new Promise((resolve, reject) => {
    lookup('webhook.example.test', options, (err, address, family) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({ address, family });
    });
  });
}

describe('createPinnedLookup', () => {
  const addresses: ResolvedAddress[] = [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ];

  it('returns an address array when Node requests options.all === true', async () => {
    const result = await lookupOnce(createPinnedLookup(addresses), { all: true });

    expect(result.address).toEqual(addresses);
    expect(result.family).toBeUndefined();
  });

  it('returns the single-address form and honors the requested family', async () => {
    const lookup = createPinnedLookup(addresses);

    const ipv4 = await lookupOnce(lookup, { family: 4 });
    expect(ipv4).toEqual({ address: '93.184.216.34', family: 4 });

    const ipv6 = await lookupOnce(lookup, { family: 6 });
    expect(ipv6).toEqual({
      address: '2606:2800:220:1:248:1893:25c8:1946',
      family: 6,
    });
  });
});

describe('webhook delivery over real HTTPS', () => {
  it('pins a real TLS connection to the validated address while preserving hostname verification', async () => {
    const server = await startTlsServer();
    const originalAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE;
    const resolver = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
    const deliveries: Array<{ httpStatus: number | null; errorMessage: string | null }> = [];
    const completions: Array<{ succeeded: boolean; errorMessage: string | null }> = [];
    const store: WebhookDeliveryStore = {
      loadDeliveryTarget: async () => ({
        status: 'PENDING',
        endpoint: {
          id: ENDPOINT_ID,
          url: `https://webhook.example.test:${server.port}/hook`,
          secret: encryptWebhookSecret(
            PLAINTEXT_SECRET,
            TEST_WEBHOOK_SECRET_KEY,
            TENANT_ID,
            ENDPOINT_ID,
          ),
        },
      }),
      recordDelivery: async (_tenantId, input) => {
        deliveries.push({ httpStatus: input.httpStatus, errorMessage: input.errorMessage });
      },
      completeDeliveryTarget: async (_tenantId, input) => {
        completions.push({ succeeded: input.succeeded, errorMessage: input.errorMessage });
      },
    };

    process.env.WEBHOOK_ALLOW_PRIVATE = 'true';
    try {
      await dispatchWebhookJob(
        {
          outboxEventId: 'evt-https',
          tenantId: TENANT_ID,
          endpointId: ENDPOINT_ID,
          eventType: 'request.approved',
          idempotencyKey: 'approval_request:req-https:request.approved:v1',
          payloadJson: { requestId: 'req-https' },
          attempt: 1,
          maxAttempts: 5,
        },
        {
          store,
          secretKey: TEST_WEBHOOK_SECRET_KEY,
          resolveHostname: resolver,
          ca: TEST_CERT,
        },
      );
    } finally {
      if (originalAllowPrivate === undefined) {
        delete process.env.WEBHOOK_ALLOW_PRIVATE;
      } else {
        process.env.WEBHOOK_ALLOW_PRIVATE = originalAllowPrivate;
      }
      await server.close();
    }

    expect(resolver).toHaveBeenCalledTimes(1);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.headers.host).toBe(`webhook.example.test:${server.port}`);
    const signature = String(server.requests[0]!.headers['x-webhook-signature']);
    expect(verifyWebhookSignature(PLAINTEXT_SECRET, server.requests[0]!.body, signature)).toBe(
      true,
    );
    expect(deliveries).toEqual([{ httpStatus: 200, errorMessage: null }]);
    expect(completions).toEqual([{ succeeded: true, errorMessage: null }]);
  });
});
