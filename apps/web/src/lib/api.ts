'use client';

import type { Permission, RequestStatus, RequestType, StepStatus } from '@approval-engine/shared';

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
const TOKEN_KEY = 'approval_engine_token';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function setClientToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  if (token) {
    window.sessionStorage.setItem(TOKEN_KEY, token);
  } else {
    window.sessionStorage.removeItem(TOKEN_KEY);
  }
}

export function getClientToken(): string | null {
  if (typeof window === 'undefined') return null;
  return window.sessionStorage.getItem(TOKEN_KEY);
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getClientToken();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
    credentials: 'include',
  });

  const text = await res.text();
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {};

  if (!res.ok) {
    const errObj = (json.error as Record<string, unknown> | undefined) ?? {};
    throw new ApiError(
      res.status,
      typeof errObj.code === 'string' ? errObj.code : 'ERR_REQUEST_FAILED',
      typeof errObj.message === 'string' ? errObj.message : `Request failed (${res.status})`,
      errObj.details,
    );
  }

  return json as T;
}

// Domain DTOs
export interface TenantMembershipDto {
  tenantId: string;
  organizationName: string;
  organizationSlug: string;
  roleId: string;
  roleName: string;
  department: string;
  status: 'ACTIVE' | 'SUSPENDED';
}

export interface SessionResponse {
  user: { id: string; email: string; fullName: string };
  activeTenantId: string;
  memberships: TenantMembershipDto[];
  activePermissions: Permission[];
  token?: string;
}

export interface ApprovalRequestDto {
  id: string;
  tenantId: string;
  requesterId: string;
  requesterName?: string;
  requesterEmail?: string;
  requestType: RequestType;
  title: string;
  description: string;
  department: string;
  category: string;
  amountCents: number;
  currency: string;
  status: RequestStatus;
  currentStepOrder: number | null;
  version: number;
  policyId: string | null;
  submittedAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
}

export interface ApprovalStepDto {
  id: string;
  stepOrder: number;
  requiredRoleId: string;
  requiredRoleName: string;
  status: StepStatus;
  actedById: string | null;
  actedByName: string | null;
  comment: string | null;
  actedAt: string | null;
}

export interface RoleDto {
  id: string;
  name: string;
  description: string;
  isSystem: boolean;
  permissions: Permission[];
}

export interface PolicyDto {
  id: string;
  name: string;
  requestType: RequestType;
  priority: number;
  conditionsJson: {
    minAmountCents?: number;
    maxAmountCents?: number;
    departments?: string[];
  };
  stepsJson: Array<{ stepOrder: number; roleId: string }>;
  isActive: boolean;
}

export interface AuditLogDto {
  id: string;
  seq: number;
  actorId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  actorIp: string | null;
  action: string;
  entityType: string;
  entityId: string;
  beforeJson: Record<string, unknown> | null;
  afterJson: Record<string, unknown> | null;
  prevHash: string;
  currentHash: string;
  createdAt: string;
}

export interface WebhookEndpointDto {
  id: string;
  url: string;
  secret: string;
  subscribedEvents: string[];
  isActive: boolean;
  createdAt: string;
}

export interface WebhookDeliveryDto {
  id: string;
  outboxEventId: string;
  endpointId: string;
  endpointUrl: string;
  eventType: string;
  idempotencyKey: string;
  attempt: number;
  httpStatus: number | null;
  responseBody: string | null;
  errorMessage: string | null;
  deliveredAt: string;
}

export interface OutboxEventDto {
  id: string;
  eventType: string;
  idempotencyKey: string;
  status: 'PENDING' | 'ENQUEUED' | 'DISPATCHED' | 'FAILED';
  attempts: number;
  lastError: string | null;
  createdAt: string;
  processedAt: string | null;
}
