import { describe, expect, it } from 'vitest';
import {
  WebhookDeliveryError,
  computeWebhookRetryDelayMs,
  isRetryableHttpStatus,
  parseRetryAfterMs,
} from '../src/retry-policy';

function retryableError(retryAfterMs: number | null = null): WebhookDeliveryError {
  return new WebhookDeliveryError('transient failure', {
    httpStatus: 500,
    retryable: true,
    retryAfterMs,
  });
}

describe('webhook retry policy', () => {
  it('classifies retryable and permanent HTTP statuses', () => {
    expect(isRetryableHttpStatus(200)).toBe(false);
    expect(isRetryableHttpStatus(400)).toBe(false);
    expect(isRetryableHttpStatus(404)).toBe(false);
    expect(isRetryableHttpStatus(408)).toBe(true);
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(500)).toBe(true);
    expect(isRetryableHttpStatus(503)).toBe(true);
  });

  it('parses Retry-After seconds and HTTP dates, capped at 60 seconds', () => {
    expect(parseRetryAfterMs('30')).toBe(30_000);
    expect(parseRetryAfterMs('120')).toBe(60_000);
    expect(parseRetryAfterMs('0')).toBe(0);

    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(parseRetryAfterMs(new Date(now + 15_000).toUTCString(), now)).toBe(15_000);
    expect(parseRetryAfterMs(new Date(now - 5_000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfterMs(new Date(now + 120_000).toUTCString(), now)).toBe(60_000);

    expect(parseRetryAfterMs('not-a-date')).toBeNull();
    expect(parseRetryAfterMs(null)).toBeNull();
  });

  it('uses 2s/4s/8s/16s/32s exponential backoff and accepts injected delays', () => {
    expect([1, 2, 3, 4, 5].map((attempt) => computeWebhookRetryDelayMs(attempt, retryableError()))).toEqual([
      2_000, 4_000, 8_000, 16_000, 32_000,
    ]);

    expect(
      [1, 2, 3].map((attempt) =>
        computeWebhookRetryDelayMs(attempt, retryableError(), [10, 20, 30]),
      ),
    ).toEqual([10, 20, 30]);
  });

  it('honors Retry-After capped at 60s and stops non-retryable failures', () => {
    expect(computeWebhookRetryDelayMs(1, retryableError(30_000))).toBe(30_000);
    expect(computeWebhookRetryDelayMs(1, retryableError(120_000))).toBe(60_000);

    const permanent = new WebhookDeliveryError('permanent failure', {
      httpStatus: 400,
      retryable: false,
      retryAfterMs: null,
    });
    expect(computeWebhookRetryDelayMs(1, permanent)).toBe(-1);
  });
});
