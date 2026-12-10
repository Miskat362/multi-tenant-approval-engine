import { describe, expect, it } from 'vitest';
import { evaluateApprovalPolicy, type EvaluatablePolicy } from '../src/rule-evaluator';

const policies: EvaluatablePolicy[] = [
  {
    id: 'policy-eng-high',
    name: 'Engineering High Value',
    requestType: 'PROCUREMENT',
    priority: 10,
    isActive: true,
    conditions: {
      minAmountCents: 100_000,
      maxAmountCents: 5_000_000,
      departments: ['Engineering'],
    },
    steps: [
      { stepOrder: 1, roleId: 'role-lead' },
      { stepOrder: 2, roleId: 'role-finance' },
      { stepOrder: 3, roleId: 'role-director' },
    ],
  },
  {
    id: 'policy-default-proc',
    name: 'Default Procurement',
    requestType: 'PROCUREMENT',
    priority: 100,
    isActive: true,
    conditions: {
      minAmountCents: 0,
    },
    steps: [{ stepOrder: 1, roleId: 'role-finance' }],
  },
  {
    id: 'policy-inactive',
    name: 'Inactive High Priority',
    requestType: 'EXPENSE',
    priority: 1,
    isActive: false,
    conditions: {},
    steps: [{ stepOrder: 1, roleId: 'role-lead' }],
  },
];

describe('evaluateApprovalPolicy', () => {
  it('picks the highest-priority active policy matching department and amount', () => {
    const matched = evaluateApprovalPolicy(policies, {
      requestType: 'PROCUREMENT',
      department: 'Engineering',
      amountCents: 250_000,
    });

    expect(matched?.id).toBe('policy-eng-high');
    expect(matched?.steps).toHaveLength(3);
  });

  it('falls back to lower-priority catch-all policy when department does not match', () => {
    const matched = evaluateApprovalPolicy(policies, {
      requestType: 'PROCUREMENT',
      department: 'Marketing',
      amountCents: 250_000,
    });

    expect(matched?.id).toBe('policy-default-proc');
  });

  it('matches department case-insensitively', () => {
    const matched = evaluateApprovalPolicy(policies, {
      requestType: 'PROCUREMENT',
      department: 'engineering',
      amountCents: 100_000,
    });

    expect(matched?.id).toBe('policy-eng-high');
  });

  it('skips inactive policies and returns null when no active policy matches', () => {
    const matched = evaluateApprovalPolicy(policies, {
      requestType: 'EXPENSE',
      department: 'Engineering',
      amountCents: 5_000,
    });

    expect(matched).toBeNull();
  });

  it('enforces maxAmountCents upper bound', () => {
    const matched = evaluateApprovalPolicy(policies, {
      requestType: 'PROCUREMENT',
      department: 'Engineering',
      amountCents: 6_000_000,
    });

    expect(matched?.id).toBe('policy-default-proc');
  });
});
