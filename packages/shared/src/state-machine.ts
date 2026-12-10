export const REQUEST_TYPES = ['EXPENSE', 'PROCUREMENT'] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const REQUEST_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'APPROVED',
  'REJECTED',
  'CANCELLED',
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const STEP_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'SKIPPED'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number];

export type LifecycleAction = 'SUBMIT' | 'APPROVE_STEP' | 'REJECT_STEP' | 'CANCEL';

const VALID_TRANSITIONS: Record<RequestStatus, ReadonlyArray<LifecycleAction>> = {
  DRAFT: ['SUBMIT', 'CANCEL'],
  PENDING_APPROVAL: ['APPROVE_STEP', 'REJECT_STEP', 'CANCEL'],
  APPROVED: [],
  REJECTED: [],
  CANCELLED: [],
};

export function canTransition(from: RequestStatus, action: LifecycleAction): boolean {
  return VALID_TRANSITIONS[from].includes(action);
}

export interface ResolveApprovalInput {
  currentStatus: RequestStatus;
  currentStepOrder: number;
  totalSteps: number;
  decision: 'APPROVE' | 'REJECT';
}

export interface ResolveApprovalOutcome {
  nextStatus: RequestStatus;
  nextStepOrder: number | null;
  eventType: 'request.step_approved' | 'request.approved' | 'request.rejected';
  isResolved: boolean;
}

export function resolveApprovalAction(input: ResolveApprovalInput): ResolveApprovalOutcome {
  const { currentStatus, currentStepOrder, totalSteps, decision } = input;

  if (currentStatus !== 'PENDING_APPROVAL') {
    throw new Error(`Cannot decide step from status ${currentStatus}`);
  }
  if (totalSteps < 1 || currentStepOrder < 1 || currentStepOrder > totalSteps) {
    throw new Error(`Invalid step order ${currentStepOrder} of ${totalSteps}`);
  }

  if (decision === 'REJECT') {
    return {
      nextStatus: 'REJECTED',
      nextStepOrder: null,
      eventType: 'request.rejected',
      isResolved: true,
    };
  }

  if (currentStepOrder < totalSteps) {
    return {
      nextStatus: 'PENDING_APPROVAL',
      nextStepOrder: currentStepOrder + 1,
      eventType: 'request.step_approved',
      isResolved: false,
    };
  }

  return {
    nextStatus: 'APPROVED',
    nextStepOrder: null,
    eventType: 'request.approved',
    isResolved: true,
  };
}
