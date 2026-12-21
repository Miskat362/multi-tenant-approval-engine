import {
  bigint,
  boolean,
  char,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  PolicyCondition,
  PolicyStep,
  RequestStatus,
  RequestType,
  StepStatus,
} from '@approval-engine/shared';

// Global tables (outside tenant RLS; tightly scoped in auth/org routes)
export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  fullName: text('full_name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const organizations = pgTable('organizations', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// Tenant-scoped RBAC tables (FORCE ROW LEVEL SECURITY)
export const roles = pgTable(
  'roles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    isSystem: boolean('is_system').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('roles_tenant_id_id_key').on(table.tenantId, table.id),
    uniqueIndex('roles_tenant_name_uidx').on(table.tenantId, table.name),
  ],
);

export const rolePermissions = pgTable(
  'role_permissions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    roleId: uuid('role_id').notNull(),
    permission: text('permission').notNull(),
  },
  (table) => [
    uniqueIndex('role_permissions_tenant_role_perm_uidx').on(
      table.tenantId,
      table.roleId,
      table.permission,
    ),
    foreignKey({
      name: 'role_permissions_tenant_role_fk',
      columns: [table.tenantId, table.roleId],
      foreignColumns: [roles.tenantId, roles.id],
    })
      .onUpdate('no action')
      .onDelete('cascade'),
  ],
);

export const tenantMemberships = pgTable(
  'tenant_memberships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    roleId: uuid('role_id').notNull(),
    department: text('department').notNull(),
    status: text('status').$type<'ACTIVE' | 'SUSPENDED'>().notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('tenant_memberships_tenant_user_uidx').on(table.tenantId, table.userId),
    foreignKey({
      name: 'tenant_memberships_tenant_role_fk',
      columns: [table.tenantId, table.roleId],
      foreignColumns: [roles.tenantId, roles.id],
    })
      .onUpdate('no action')
      .onDelete('restrict'),
  ],
);

// Approval Policies & Requests (FORCE ROW LEVEL SECURITY)
export const approvalPolicies = pgTable(
  'approval_policies',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    requestType: text('request_type').$type<RequestType>().notNull(),
    priority: integer('priority').notNull().default(100),
    conditionsJson: jsonb('conditions_json').$type<PolicyCondition>().notNull().default({}),
    stepsJson: jsonb('steps_json').$type<PolicyStep[]>().notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('approval_policies_tenant_id_id_key').on(table.tenantId, table.id),
    index('approval_policies_lookup_idx').on(
      table.tenantId,
      table.requestType,
      table.isActive,
      table.priority,
    ),
  ],
);

export const approvalRequests = pgTable(
  'approval_requests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    requesterId: uuid('requester_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    requestType: text('request_type').$type<RequestType>().notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    department: text('department').notNull(),
    category: text('category').notNull(),
    amountCents: bigint('amount_cents', { mode: 'number' }).notNull(),
    currency: char('currency', { length: 3 }).notNull().default('USD'),
    metadataJson: jsonb('metadata_json').$type<Record<string, unknown>>().notNull().default({}),
    status: text('status').$type<RequestStatus>().notNull().default('DRAFT'),
    currentStepOrder: integer('current_step_order'),
    version: integer('version').notNull().default(1),
    policyId: uuid('policy_id'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    unique('approval_requests_tenant_id_id_key').on(table.tenantId, table.id),
    index('approval_requests_tenant_status_idx').on(table.tenantId, table.status, table.createdAt),
    foreignKey({
      name: 'approval_requests_tenant_policy_fk',
      columns: [table.tenantId, table.policyId],
      foreignColumns: [approvalPolicies.tenantId, approvalPolicies.id],
    })
      .onUpdate('no action')
      .onDelete('set null'),
  ],
);

export const approvalSteps = pgTable(
  'approval_steps',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    requestId: uuid('request_id').notNull(),
    stepOrder: integer('step_order').notNull(),
    requiredRoleId: uuid('required_role_id').notNull(),
    requiredRoleName: text('required_role_name').notNull(),
    status: text('status').$type<StepStatus>().notNull().default('PENDING'),
    actedById: uuid('acted_by_id').references(() => users.id, { onDelete: 'set null' }),
    comment: text('comment'),
    actedAt: timestamp('acted_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('approval_steps_tenant_req_order_uidx').on(
      table.tenantId,
      table.requestId,
      table.stepOrder,
    ),
    foreignKey({
      name: 'approval_steps_tenant_request_fk',
      columns: [table.tenantId, table.requestId],
      foreignColumns: [approvalRequests.tenantId, approvalRequests.id],
    })
      .onUpdate('no action')
      .onDelete('cascade'),
    foreignKey({
      name: 'approval_steps_tenant_required_role_fk',
      columns: [table.tenantId, table.requiredRoleId],
      foreignColumns: [roles.tenantId, roles.id],
    })
      .onUpdate('no action')
      .onDelete('restrict'),
  ],
);

// Tamper-Evident Audit Log (FORCE ROW LEVEL SECURITY + REVOKE UPDATE/DELETE)
export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    actorIp: text('actor_ip'),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: uuid('entity_id').notNull(),
    beforeJson: jsonb('before_json').$type<Record<string, unknown> | null>(),
    afterJson: jsonb('after_json').$type<Record<string, unknown> | null>(),
    prevHash: char('prev_hash', { length: 64 }).notNull(),
    currentHash: char('current_hash', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [uniqueIndex('audit_logs_tenant_seq_uidx').on(table.tenantId, table.seq)],
);

// Tamper-Evident Audit Checkpoints (FORCE ROW LEVEL SECURITY + append-only)
export const auditCheckpoints = pgTable(
  'audit_checkpoints',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    seq: bigint('seq', { mode: 'number' }).notNull(),
    headHash: char('head_hash', { length: 64 }).notNull(),
    hmac: char('hmac', { length: 64 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (table) => [uniqueIndex('audit_checkpoints_tenant_seq_uidx').on(table.tenantId, table.seq)],
);

// Transactional Outbox & Webhooks (FORCE ROW LEVEL SECURITY)
export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    aggregateType: text('aggregate_type').notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    eventType: text('event_type').notNull(),
    payloadJson: jsonb('payload_json').$type<Record<string, unknown>>().notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status')
      .$type<'PENDING' | 'ENQUEUED' | 'DISPATCHED' | 'FAILED'>()
      .notNull()
      .default('PENDING'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).defaultNow().notNull(),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
  },
  (table) => [
    unique('outbox_events_tenant_id_id_key').on(table.tenantId, table.id),
    uniqueIndex('outbox_events_tenant_idem_uidx').on(table.tenantId, table.idempotencyKey),
    index('outbox_events_relay_idx').on(table.status, table.nextAttemptAt),
    index('outbox_events_lease_idx').on(table.status, table.claimedAt),
  ],
);

export const webhookEndpoints = pgTable(
  'webhook_endpoints',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    secret: text('secret').notNull(),
    subscribedEvents: text('subscribed_events').array().notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [unique('webhook_endpoints_tenant_id_id_key').on(table.tenantId, table.id)],
);

export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    outboxEventId: uuid('outbox_event_id').notNull(),
    endpointId: uuid('endpoint_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    attempt: integer('attempt').notNull(),
    httpStatus: integer('http_status'),
    responseBody: text('response_body'),
    errorMessage: text('error_message'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    foreignKey({
      name: 'webhook_deliveries_tenant_outbox_fk',
      columns: [table.tenantId, table.outboxEventId],
      foreignColumns: [outboxEvents.tenantId, outboxEvents.id],
    })
      .onUpdate('no action')
      .onDelete('cascade'),
    foreignKey({
      name: 'webhook_deliveries_tenant_endpoint_fk',
      columns: [table.tenantId, table.endpointId],
      foreignColumns: [webhookEndpoints.tenantId, webhookEndpoints.id],
    })
      .onUpdate('no action')
      .onDelete('cascade'),
  ],
);

export const webhookDeliveryTargets = pgTable(
  'webhook_delivery_targets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => organizations.id, { onDelete: 'cascade' }),
    outboxEventId: uuid('outbox_event_id').notNull(),
    endpointId: uuid('endpoint_id').notNull(),
    status: text('status')
      .$type<'PENDING' | 'SUCCEEDED' | 'FAILED'>()
      .notNull()
      .default('PENDING'),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('webhook_delivery_targets_tenant_event_endpoint_uidx').on(
      table.tenantId,
      table.outboxEventId,
      table.endpointId,
    ),
    foreignKey({
      name: 'webhook_delivery_targets_tenant_outbox_fk',
      columns: [table.tenantId, table.outboxEventId],
      foreignColumns: [outboxEvents.tenantId, outboxEvents.id],
    })
      .onUpdate('no action')
      .onDelete('cascade'),
    foreignKey({
      name: 'webhook_delivery_targets_tenant_endpoint_fk',
      columns: [table.tenantId, table.endpointId],
      foreignColumns: [webhookEndpoints.tenantId, webhookEndpoints.id],
    })
      .onUpdate('no action')
      .onDelete('cascade'),
  ],
);
