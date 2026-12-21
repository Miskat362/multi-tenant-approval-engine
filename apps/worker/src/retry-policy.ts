export const WEBHOOK_MAX_ATTEMPTS = 5;
export const WEBHOOK_BACKOFF_TYPE = 'webhook';
export const MAX_RETRY_AFTER_MS = 60_000;
export const DEFAULT_RETRY_BACKOFF_MS = [2_000, 4_000, 8_000, 16_000, 32_000] as const;

export class WebhookDeliveryError extends Error {
  readonly httpStatus: number | null;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;

  constructor(
    message: string,
    options: {
      httpStatus: number | null;
      retryable: boolean;
      retryAfterMs?: number | null;
    },
  ) {
    super(message);
    this.name = 'WebhookDeliveryError';
    this.httpStatus = options.httpStatus;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function parseRetryAfterMs(
  header: string | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!header) {
    return null;
  }

  const trimmed = header.trim();
  if (!trimmed) {
    return null;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.min(Math.max(Math.round(seconds * 1_000), 0), MAX_RETRY_AFTER_MS);
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) {
    return null;
  }

  return Math.min(Math.max(Math.round(dateMs - nowMs), 0), MAX_RETRY_AFTER_MS);
}

export function computeWebhookRetryDelayMs(
  attemptsMade: number,
  err: unknown,
  delaysMs: readonly number[] = DEFAULT_RETRY_BACKOFF_MS,
): number {
  if (err instanceof WebhookDeliveryError) {
    if (!err.retryable) {
      return -1;
    }
    if (err.retryAfterMs !== null) {
      return Math.min(Math.max(Math.round(err.retryAfterMs), 0), MAX_RETRY_AFTER_MS);
    }
  }

  const index = Math.min(Math.max(attemptsMade - 1, 0), delaysMs.length - 1);
  return delaysMs[index] ?? 2_000;
}

export function createWebhookBackoffStrategy(
  delaysMs: readonly number[] = DEFAULT_RETRY_BACKOFF_MS,
): (attemptsMade: number, type?: string, err?: Error) => number {
  return (attemptsMade, _type, err) => computeWebhookRetryDelayMs(attemptsMade, err, delaysMs);
}
