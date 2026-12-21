import { describe, expect, it } from 'vitest';
import { DEFAULT_OUTBOX_LEASE_MS, webhookJobId } from '../src/outbox-poller';

describe('outbox poller job ids', () => {
  it('uses a single BullMQ-safe underscore-separated job id', () => {
    const jobId = webhookJobId('evt-1', 'ep-2');
    expect(jobId).toBe('evt-1_ep-2');
    expect(jobId).not.toContain(':');
  });

  it('defaults the outbox lease to five minutes', () => {
    expect(DEFAULT_OUTBOX_LEASE_MS).toBe(300_000);
  });
});
