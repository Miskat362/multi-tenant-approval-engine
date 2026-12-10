import type { RequestType } from './state-machine';

export interface PolicyCondition {
  minAmountCents?: number;
  maxAmountCents?: number;
  departments?: string[];
}

export interface PolicyStep {
  stepOrder: number;
  roleId: string;
}

export interface EvaluatablePolicy {
  id: string;
  name: string;
  requestType: RequestType;
  priority: number;
  isActive: boolean;
  conditions: PolicyCondition;
  steps: PolicyStep[];
}

export interface PolicyEvaluationInput {
  requestType: RequestType;
  department: string;
  amountCents: number;
}

function matchesConditions(
  conditions: PolicyCondition,
  input: PolicyEvaluationInput,
): boolean {
  if (
    conditions.minAmountCents !== undefined &&
    input.amountCents < conditions.minAmountCents
  ) {
    return false;
  }

  if (
    conditions.maxAmountCents !== undefined &&
    input.amountCents > conditions.maxAmountCents
  ) {
    return false;
  }

  if (conditions.departments && conditions.departments.length > 0) {
    const normalizedInputDept = input.department.trim().toLowerCase();
    const matchesDept = conditions.departments.some(
      (dept) => dept.trim().toLowerCase() === normalizedInputDept,
    );
    if (!matchesDept) {
      return false;
    }
  }

  return true;
}

/**
 * Evaluates active tenant policies ordered by ascending priority (lower number = higher priority)
 * and returns the first matching policy with its steps sorted by stepOrder.
 */
export function evaluateApprovalPolicy(
  policies: ReadonlyArray<EvaluatablePolicy>,
  input: PolicyEvaluationInput,
): EvaluatablePolicy | null {
  const candidates = policies
    .filter((p) => p.isActive && p.requestType === input.requestType && p.steps.length > 0)
    .sort((a, b) => a.priority - b.priority);

  for (const policy of candidates) {
    if (matchesConditions(policy.conditions, input)) {
      return {
        ...policy,
        steps: [...policy.steps].sort((a, b) => a.stepOrder - b.stepOrder),
      };
    }
  }

  return null;
}
