import { describe, expect, it } from 'vitest';
import { signWebhookPayload, verifyWebhookSignature } from '../src/signing';

describe('webhook HMAC-SHA256 signing', () => {
  const secret = 'whsec_test_secret_1234567890abcdef';
  const rawBody = JSON.stringify({ event: 'request.approved', requestId: 'req-1' });

  it('produces valid t=<ts>,v1=<hex> signature verifiable with timingSafeEqual', () => {
    const ts = 1_765_360_000;
    const header = signWebhookPayload(secret, rawBody, ts);

    expect(header).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature(secret, rawBody, header, ts, 300)).toBe(true);
  });

  it('rejects tampered payload, wrong secret, or expired timestamp', () => {
    const ts = 1_765_360_000;
    const header = signWebhookPayload(secret, rawBody, ts);

    expect(verifyWebhookSignature(secret, '{"tampered":true}', header, ts, 300)).toBe(false);
    expect(verifyWebhookSignature('wrong-secret', rawBody, header, ts, 300)).toBe(false);
    expect(verifyWebhookSignature(secret, rawBody, header, ts + 600, 300)).toBe(false);
  });
});
