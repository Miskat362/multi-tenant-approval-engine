import { describe, expect, it } from 'vitest';
import { canTransition, resolveApprovalAction } from '../src/state-machine';

describe('state-machine', () => {
  it('allows valid lifecycle transitions', () => {
    expect(canTransition('DRAFT', 'SUBMIT')).toBe(true);
    expect(canTransition('DRAFT', 'CANCEL')).toBe(true);
    expect(canTransition('PENDING_APPROVAL', 'APPROVE_STEP')).toBe(true);
    expect(canTransition('PENDING_APPROVAL', 'REJECT_STEP')).toBe(true);
    expect(canTransition('PENDING_APPROVAL', 'CANCEL')).toBe(true);
  });

  it('rejects invalid or terminal transitions', () => {
    expect(canTransition('DRAFT', 'APPROVE_STEP')).toBe(false);
    expect(canTransition('APPROVED', 'REJECT_STEP')).toBe(false);
    expect(canTransition('APPROVED', 'CANCEL')).toBe(false);
    expect(canTransition('REJECTED', 'SUBMIT')).toBe(false);
    expect(canTransition('CANCELLED', 'APPROVE_STEP')).toBe(false);
  });

  it('advances step order when intermediate step is approved', () => {
    const result = resolveApprovalAction({
      currentStatus: 'PENDING_APPROVAL',
      currentStepOrder: 1,
      totalSteps: 3,
      decision: 'APPROVE',
    });

    expect(result).toEqual({
      nextStatus: 'PENDING_APPROVAL',
      nextStepOrder: 2,
      eventType: 'request.step_approved',
      isResolved: false,
    });
  });

  it('marks request APPROVED when final step is approved', () => {
    const result = resolveApprovalAction({
      currentStatus: 'PENDING_APPROVAL',
      currentStepOrder: 3,
      totalSteps: 3,
      decision: 'APPROVE',
    });

    expect(result).toEqual({
      nextStatus: 'APPROVED',
      nextStepOrder: null,
      eventType: 'request.approved',
      isResolved: true,
    });
  });

  it('marks request REJECTED immediately on any step rejection', () => {
    const result = resolveApprovalAction({
      currentStatus: 'PENDING_APPROVAL',
      currentStepOrder: 1,
      totalSteps: 3,
      decision: 'REJECT',
    });

    expect(result).toEqual({
      nextStatus: 'REJECTED',
      nextStepOrder: null,
      eventType: 'request.rejected',
      isResolved: true,
    });
  });

  it('throws on non-pending status or out-of-bounds step order', () => {
    expect(() =>
      resolveApprovalAction({
        currentStatus: 'APPROVED',
        currentStepOrder: 1,
        totalSteps: 1,
        decision: 'APPROVE',
      }),
    ).toThrow();

    expect(() =>
      resolveApprovalAction({
        currentStatus: 'PENDING_APPROVAL',
        currentStepOrder: 4,
        totalSteps: 3,
        decision: 'APPROVE',
      }),
    ).toThrow();
  });
});
