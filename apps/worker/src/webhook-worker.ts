import { lookup as dnsLookup } from 'node:dns/promises';
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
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
import { getWebhookUrlValidationError, isIpLiteral, isPublicIp } from '@approval-engine/shared';
import { decryptWebhookSecret } from '@approval-engine/shared/webhook-secret';
import {
  WebhookDeliveryError,
  isRetryableHttpStatus,
  parseRetryAfterMs,
} from './retry-policy';
import { signWebhookPayload } from './signing';

export * from './retry-policy';

export const WEBHOOK_QUEUE_NAME = 'webhook-dispatch';
export const DEFAULT_DELIVERY_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BODY_LENGTH = 2_048;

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

export interface ResolvedAddress {
  address: string;
  family: number;
}

export type ResolveHostnameFn = (hostname: string) => Promise<ResolvedAddress[]>;

export interface DispatchJobDeps {
  store?: WebhookDeliveryStore;
  resolveHostname?: ResolveHostnameFn;
  secretKey?: string | Buffer;
  allowPrivate?: boolean;
  timeoutMs?: number;
  now?: () => number;
  /** Test-only: additional trusted CA certificates for local TLS fixtures. */
  ca?: string | Buffer;
}

const defaultResolveHostname: ResolveHostnameFn = (hostname) =>
  dnsLookup(hostname, { all: true });

function defaultAllowPrivate(): boolean {
  return (
    process.env.NODE_ENV !== 'production' && process.env.WEBHOOK_ALLOW_PRIVATE === 'true'
  );
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

export function createPinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
  return (hostname, options, callback) => {
    void hostname;
    const requestedFamily =
      typeof options?.family === 'number'
        ? options.family
        : typeof options?.family === 'string'
          ? Number(options.family)
          : undefined;
    const matched =
      requestedFamily === 4 || requestedFamily === 6
        ? addresses.filter((address) => address.family === requestedFamily)
        : addresses;
    const candidates = matched.length > 0 ? matched : addresses;

    if (options?.all === true) {
      callback(
        null,
        candidates.map<LookupAddress>((address) => ({
          address: address.address,
          family: address.family,
        })),
      );
      return;
    }

    const first = candidates[0]!;
    callback(null, first.address, first.family);
  };
}

interface WebhookHttpResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  body: string;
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

function sendWebhookRequest(
  url: URL,
  options: {
    addresses: ResolvedAddress[];
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
    ca?: string | Buffer;
  },
): Promise<WebhookHttpResponse> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (value: WebhookHttpResponse): void => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const finishReject = (err: unknown): void => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    const requestOptions: RequestOptions = {
      method: 'POST',
      headers: options.headers,
      lookup: createPinnedLookup(options.addresses),
      signal: AbortSignal.timeout(options.timeoutMs),
      ...(options.ca ? { ca: options.ca } : {}),
    };

    const handleResponse = (res: IncomingMessage): void => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;

      const complete = (): void => {
        const body = truncateResponseBody(Buffer.concat(chunks).toString('utf8'));
        finishResolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body,
        });
      };

      res.on('data', (chunk: Buffer) => {
        if (settled) {
          return;
        }
        if (bytes >= MAX_RESPONSE_BODY_LENGTH) {
          truncated = true;
          res.destroy();
          complete();
          return;
        }
        const remaining = MAX_RESPONSE_BODY_LENGTH - bytes;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          bytes += remaining;
          truncated = true;
          res.destroy();
          complete();
          return;
        }
        chunks.push(chunk);
        bytes += chunk.length;
      });
      res.on('end', complete);
      res.on('close', () => {
        if (settled) {
          return;
        }
        if (truncated) {
          complete();
          return;
        }
        if (!res.complete) {
          finishReject(new Error('Connection closed before response completed'));
          return;
        }
        complete();
      });
      res.on('error', (err) => {
        if (truncated) {
          complete();
        } else {
          finishReject(err);
        }
      });
    };

    const req =
      url.protocol === 'http:'
        ? httpRequest(url, requestOptions, handleResponse)
        : httpsRequest(url, requestOptions, handleResponse);

    req.on('error', (err) => finishReject(err));
    req.end(options.body);
  });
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

export async function dispatchWebhookJob(
  job: DispatchJobInput,
  deps: DispatchJobDeps = {},
): Promise<void> {
  const store = deps.store ?? pgWebhookStore;
  const resolveHostname = deps.resolveHostname ?? defaultResolveHostname;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const allowPrivate = deps.allowPrivate ?? defaultAllowPrivate();
  if (allowPrivate && process.env.NODE_ENV === 'production') {
    throw new Error('WEBHOOK_ALLOW_PRIVATE must not be enabled in production');
  }

  const target = await store.loadDeliveryTarget(
    job.tenantId,
    job.outboxEventId,
    job.endpointId,
  );
  if (!target || target.status !== 'PENDING') {
    return;
  }

  const endpoint = target.endpoint;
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

  const failDestination = async (message: string): Promise<never> => {
    await store.recordDelivery(job.tenantId, {
      ...deliveryBase,
      httpStatus: null,
      responseBody: null,
      errorMessage: message,
    });
    await store.completeDeliveryTarget(job.tenantId, {
      ...completionBase,
      succeeded: false,
      errorMessage: message,
    });
    throw new WebhookDeliveryError(message, {
      httpStatus: null,
      retryable: false,
      retryAfterMs: null,
    });
  };

  const failNetwork = async (message: string): Promise<never> => {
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
  };

  let url: URL;
  let hostname: string;
  try {
    const urlError = getWebhookUrlValidationError(endpoint.url, {
      allowPrivate,
      allowHttp: allowPrivate,
    });
    if (urlError) {
      throw new Error(`Blocked webhook destination: ${urlError}`);
    }
    url = new URL(endpoint.url);
    hostname = stripIpv6Brackets(url.hostname);
    if (!hostname) {
      throw new Error('Blocked webhook destination: URL has no hostname');
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Blocked webhook destination';
    return failDestination(message);
  }

  let addresses: ResolvedAddress[];
  if (isIpLiteral(hostname)) {
    if (!allowPrivate && !isPublicIp(hostname)) {
      return failDestination(
        `Blocked webhook destination: ${hostname} is not a public IP address`,
      );
    }
    addresses = [{ address: hostname, family: hostname.includes('.') ? 4 : 6 }];
  } else {
    let resolved: ResolvedAddress[];
    try {
      resolved = await resolveHostname(hostname);
    } catch (err) {
      const detail = err instanceof Error && err.message ? `: ${err.message}` : '';
      return failNetwork(`DNS lookup failed for ${hostname}${detail}`);
    }

    if (resolved.length === 0) {
      return failDestination(
        `Blocked webhook destination: ${hostname} resolved to no addresses`,
      );
    }

    const blocked = resolved.find(
      (address) => !allowPrivate && !isPublicIp(address.address),
    );
    if (blocked) {
      return failDestination(
        `Blocked webhook destination: ${hostname} resolved to non-public address ${blocked.address}`,
      );
    }

    addresses = resolved.map((address) => ({
      address: address.address,
      family: address.family === 6 ? 6 : 4,
    }));
  }

  let plaintextSecret: string;
  try {
    const secretKey = deps.secretKey ?? process.env.WEBHOOK_SECRET_KEY;
    if (!secretKey) {
      throw new Error('missing key');
    }
    plaintextSecret = decryptWebhookSecret(
      endpoint.secret,
      secretKey,
      job.tenantId,
      endpoint.id,
    );
  } catch {
    return failDestination('Failed to decrypt webhook signing secret');
  }

  const rawBody = JSON.stringify({
    id: job.outboxEventId,
    eventType: job.eventType,
    idempotencyKey: job.idempotencyKey,
    data: job.payloadJson,
  });
  const signature = signWebhookPayload(plaintextSecret, rawBody);

  let response: WebhookHttpResponse;
  try {
    response = await sendWebhookRequest(url, {
      addresses,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(rawBody, 'utf8')),
        'X-Webhook-Event': job.eventType,
        'X-Idempotency-Key': job.idempotencyKey,
        'X-Webhook-Signature': signature,
      },
      body: rawBody,
      timeoutMs,
      ca: deps.ca,
    });
  } catch (err) {
    return failNetwork(formatNetworkError(err, timeoutMs));
  }

  const statusCode = response.statusCode;
  if (statusCode >= 300 && statusCode < 400) {
    const message = `Endpoint ${endpoint.url} responded with redirect HTTP ${statusCode}; redirects are not followed`;
    await store.recordDelivery(job.tenantId, {
      ...deliveryBase,
      httpStatus: statusCode,
      responseBody: response.body,
      errorMessage: message,
    });
    await store.completeDeliveryTarget(job.tenantId, {
      ...completionBase,
      succeeded: false,
      errorMessage: message,
    });
    throw new WebhookDeliveryError(message, {
      httpStatus: statusCode,
      retryable: false,
      retryAfterMs: null,
    });
  }

  const succeeded = statusCode >= 200 && statusCode < 300;
  const errorMessage = succeeded ? null : `HTTP ${statusCode}`;

  await store.recordDelivery(job.tenantId, {
    ...deliveryBase,
    httpStatus: statusCode,
    responseBody: response.body,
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

  const retryable = isRetryableHttpStatus(statusCode) && job.attempt < job.maxAttempts;
  if (!retryable) {
    await store.completeDeliveryTarget(job.tenantId, {
      ...completionBase,
      succeeded: false,
      errorMessage,
    });
  }

  const retryAfterHeader = response.headers['retry-after'];
  const retryAfterValue = Array.isArray(retryAfterHeader)
    ? (retryAfterHeader[0] ?? null)
    : (retryAfterHeader ?? null);
  const retryAfterMs =
    statusCode === 429 ? parseRetryAfterMs(retryAfterValue, now()) : null;

  throw new WebhookDeliveryError(
    `Endpoint ${endpoint.url} responded with HTTP ${statusCode}`,
    {
      httpStatus: statusCode,
      retryable,
      retryAfterMs,
    },
  );
}
