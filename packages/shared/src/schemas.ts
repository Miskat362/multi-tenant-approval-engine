import { z } from 'zod';
import { PERMISSIONS } from './permissions';
import { REQUEST_TYPES } from './state-machine';
import { getWebhookUrlValidationError } from './webhook-url';

export const PermissionSchema = z.enum(PERMISSIONS);
export const RequestTypeSchema = z.enum(REQUEST_TYPES);

export const WEBHOOK_EVENT_TYPES = [
  'request.submitted',
  'request.step_approved',
  'request.approved',
  'request.rejected',
  'request.cancelled',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
export const WebhookEventTypeSchema = z.enum(WEBHOOK_EVENT_TYPES);

// Auth
export const RegisterSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(8).max(128),
  fullName: z.string().trim().min(2).max(120),
  organizationName: z.string().trim().min(2).max(120),
});

export const LoginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(128),
  tenantId: z.string().uuid().optional(),
});

export const SwitchTenantSchema = z.object({
  tenantId: z.string().uuid(),
});

// Dynamic RBAC
export const CreateRoleSchema = z.object({
  name: z.string().trim().min(2).max(64),
  description: z.string().trim().max(240).default(''),
  permissions: z.array(PermissionSchema).min(1),
});

export const UpdateRoleSchema = z.object({
  name: z.string().trim().min(2).max(64).optional(),
  description: z.string().trim().max(240).optional(),
  permissions: z.array(PermissionSchema).min(1).optional(),
});

export const AddMemberSchema = z.object({
  email: z.string().trim().email().max(255),
  fullName: z.string().trim().min(2).max(120).optional(),
  password: z.string().min(8).max(128).optional(),
  roleId: z.string().uuid(),
  department: z.string().trim().min(2).max(80),
});

export const UpdateMemberSchema = z.object({
  roleId: z.string().uuid().optional(),
  department: z.string().trim().min(2).max(80).optional(),
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
});

// Approval Policies
export const PolicyConditionSchema = z
  .object({
    minAmountCents: z.number().int().nonnegative().optional(),
    maxAmountCents: z.number().int().positive().optional(),
    departments: z.array(z.string().trim().min(1).max(80)).optional(),
  })
  .refine(
    (c) =>
      c.minAmountCents === undefined ||
      c.maxAmountCents === undefined ||
      c.minAmountCents <= c.maxAmountCents,
    { message: 'minAmountCents must be less than or equal to maxAmountCents' },
  );

export const PolicyStepSchema = z.object({
  stepOrder: z.number().int().positive(),
  roleId: z.string().uuid(),
});

const PolicyStepsArraySchema = z
  .array(PolicyStepSchema)
  .min(1)
  .max(10)
  .refine(
    (steps) => {
      const sorted = [...steps].sort((a, b) => a.stepOrder - b.stepOrder);
      return sorted.every((step, idx) => step.stepOrder === idx + 1);
    },
    { message: 'steps must have sequential stepOrder starting at 1' },
  );

export const CreatePolicySchema = z.object({
  name: z.string().trim().min(2).max(120),
  requestType: RequestTypeSchema,
  priority: z.number().int().min(1).max(10000).default(100),
  conditions: PolicyConditionSchema.default({}),
  steps: PolicyStepsArraySchema,
  isActive: z.boolean().default(true),
});

export const UpdatePolicySchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  priority: z.number().int().min(1).max(10000).optional(),
  conditions: PolicyConditionSchema.optional(),
  steps: PolicyStepsArraySchema.optional(),
  isActive: z.boolean().optional(),
});

// Approval Requests
export const CreateRequestSchema = z.object({
  requestType: RequestTypeSchema,
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().max(2000).default(''),
  department: z.string().trim().min(2).max(80),
  category: z.string().trim().min(2).max(80),
  amountCents: z.number().int().positive().max(1_000_000_000),
  currency: z.string().trim().length(3).toUpperCase().default('USD'),
  metadata: z.record(z.unknown()).default({}),
});

export const VersionedActionSchema = z.object({
  expectedVersion: z.number().int().positive(),
});

export const DecideStepSchema = z.object({
  expectedVersion: z.number().int().positive(),
  decision: z.enum(['APPROVE', 'REJECT']),
  comment: z.string().trim().max(500).optional(),
}).refine((val) => val.decision === 'APPROVE' || (val.comment !== undefined && val.comment.length >= 2), {
  message: 'Rejection requires a comment of at least 2 characters',
});

// Webhooks
export const WebhookEndpointUrlSchema = z
  .string()
  .trim()
  .min(1, 'Webhook URL is required')
  .superRefine((value, ctx) => {
    const message = getWebhookUrlValidationError(value);
    if (message) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    }
  });

export const CreateWebhookEndpointSchema = z.object({
  url: WebhookEndpointUrlSchema,
  subscribedEvents: z.array(WebhookEventTypeSchema).min(1),
});
