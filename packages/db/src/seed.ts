import { fileURLToPath } from 'node:url';
import argon2 from 'argon2';
import { eq } from 'drizzle-orm';
import { PERMISSIONS, type Permission } from '@approval-engine/shared';
import { GENESIS_AUDIT_HASH, computeAuditHash, computeCheckpointHmac } from './audit-hash';
import { closeAllDbPools, getMigratorDb } from './client';
import {
  approvalPolicies,
  approvalRequests,
  approvalSteps,
  auditCheckpoints,
  auditLogs,
  organizations,
  rolePermissions,
  roles,
  tenantMemberships,
  users,
} from './schema';

const DEMO_PASSWORD = 'Password123!';

interface RoleTemplate {
  name: string;
  description: string;
  isSystem: boolean;
  permissions: ReadonlyArray<Permission>;
}

const DEFAULT_ROLES: ReadonlyArray<RoleTemplate> = [
  {
    name: 'Org Admin',
    description: 'Full organization governance, RBAC, policy, audit, and webhook administration',
    isSystem: true,
    permissions: PERMISSIONS,
  },
  {
    name: 'Employee',
    description: 'Submit and track own expense and procurement requests',
    isSystem: true,
    permissions: [
      'expense:create',
      'expense:read_own',
      'expense:cancel',
      'procurement:create',
      'procurement:read_own',
      'procurement:cancel',
    ],
  },
  {
    name: 'Team Lead',
    description: 'First-line department approval for expenses and procurement',
    isSystem: false,
    permissions: [
      'expense:create',
      'expense:read_own',
      'expense:read_all',
      'expense:approve',
      'procurement:create',
      'procurement:read_own',
      'procurement:read_all',
      'procurement:approve',
    ],
  },
  {
    name: 'Finance',
    description: 'Financial review, budget compliance, and audit inspection',
    isSystem: false,
    permissions: [
      'expense:read_all',
      'expense:approve',
      'procurement:read_all',
      'procurement:approve',
      'audit:read',
    ],
  },
  {
    name: 'Director',
    description: 'Executive final sign-off for high-value requests',
    isSystem: false,
    permissions: [
      'expense:read_all',
      'expense:approve',
      'procurement:read_all',
      'procurement:approve',
      'policy:manage',
      'audit:read',
    ],
  },
];

async function upsertUser(email: string, fullName: string, passwordHash: string): Promise<string> {
  const db = getMigratorDb();
  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (existing[0]) {
    return existing[0].id;
  }
  const [inserted] = await db
    .insert(users)
    .values({ email, fullName, passwordHash })
    .returning({ id: users.id });
  return inserted!.id;
}

async function seedTenant(
  name: string,
  slug: string,
  userIds: Record<string, string>,
  members: Array<{ email: string; roleName: string; department: string }>,
): Promise<string> {
  const db = getMigratorDb();
  const existingOrg = await db
    .select()
    .from(organizations)
    .where(eq(organizations.slug, slug))
    .limit(1);

  if (existingOrg[0]) {
    return existingOrg[0].id;
  }

  const [org] = await db.insert(organizations).values({ name, slug }).returning({ id: organizations.id });
  const tenantId = org!.id;

  const roleMap: Record<string, string> = {};
  for (const tpl of DEFAULT_ROLES) {
    const [role] = await db
      .insert(roles)
      .values({
        tenantId,
        name: tpl.name,
        description: tpl.description,
        isSystem: tpl.isSystem,
      })
      .returning({ id: roles.id });
    roleMap[tpl.name] = role!.id;

    await db.insert(rolePermissions).values(
      tpl.permissions.map((permission) => ({
        tenantId,
        roleId: role!.id,
        permission,
      })),
    );
  }

  for (const member of members) {
    await db.insert(tenantMemberships).values({
      tenantId,
      userId: userIds[member.email]!,
      roleId: roleMap[member.roleName]!,
      department: member.department,
      status: 'ACTIVE',
    });
  }

  // Seed tiered approval policies
  const [highPolicy] = await db
    .insert(approvalPolicies)
    .values({
      tenantId,
      name: 'High-Value Procurement (>= $1,000)',
      requestType: 'PROCUREMENT',
      priority: 10,
      conditionsJson: { minAmountCents: 100_000 },
      stepsJson: [
        { stepOrder: 1, roleId: roleMap['Team Lead']! },
        { stepOrder: 2, roleId: roleMap['Finance']! },
        { stepOrder: 3, roleId: roleMap['Director']! },
      ],
      isActive: true,
    })
    .returning({ id: approvalPolicies.id });

  await db.insert(approvalPolicies).values([
    {
      tenantId,
      name: 'Standard Procurement (< $1,000)',
      requestType: 'PROCUREMENT',
      priority: 100,
      conditionsJson: { minAmountCents: 0, maxAmountCents: 99_999 },
      stepsJson: [
        { stepOrder: 1, roleId: roleMap['Team Lead']! },
        { stepOrder: 2, roleId: roleMap['Finance']! },
      ],
      isActive: true,
    },
    {
      tenantId,
      name: 'Executive Expense (>= $500)',
      requestType: 'EXPENSE',
      priority: 10,
      conditionsJson: { minAmountCents: 50_000 },
      stepsJson: [
        { stepOrder: 1, roleId: roleMap['Team Lead']! },
        { stepOrder: 2, roleId: roleMap['Finance']! },
        { stepOrder: 3, roleId: roleMap['Director']! },
      ],
      isActive: true,
    },
    {
      tenantId,
      name: 'Standard Expense (< $500)',
      requestType: 'EXPENSE',
      priority: 100,
      conditionsJson: { minAmountCents: 0, maxAmountCents: 49_999 },
      stepsJson: [{ stepOrder: 1, roleId: roleMap['Team Lead']! }],
      isActive: true,
    },
  ]);

  // Seed one pending procurement request with genesis audit entry
  const requesterEmail = members.find((m) => m.roleName === 'Employee')?.email ?? members[0]!.email;
  const requesterId = userIds[requesterEmail]!;
  const now = new Date();

  const [req] = await db
    .insert(approvalRequests)
    .values({
      tenantId,
      requesterId,
      requestType: 'PROCUREMENT',
      title: `${name} — Cloud Observability Annual License`,
      description: 'Annual enterprise APM and log retention license renewal',
      department: 'Engineering',
      category: 'Software & SaaS',
      amountCents: 240_000,
      currency: 'USD',
      metadataJson: { vendor: 'Datadog', costCenter: 'ENG-INFRA' },
      status: 'PENDING_APPROVAL',
      currentStepOrder: 1,
      version: 2,
      policyId: highPolicy!.id,
      submittedAt: now,
    })
    .returning();

  await db.insert(approvalSteps).values([
    {
      tenantId,
      requestId: req!.id,
      stepOrder: 1,
      requiredRoleId: roleMap['Team Lead']!,
      requiredRoleName: 'Team Lead',
      status: 'PENDING',
    },
    {
      tenantId,
      requestId: req!.id,
      stepOrder: 2,
      requiredRoleId: roleMap['Finance']!,
      requiredRoleName: 'Finance',
      status: 'PENDING',
    },
    {
      tenantId,
      requestId: req!.id,
      stepOrder: 3,
      requiredRoleId: roleMap['Director']!,
      requiredRoleName: 'Director',
      status: 'PENDING',
    },
  ]);

  const auditAfter = {
    status: 'PENDING_APPROVAL',
    amountCents: '240000',
    policyId: highPolicy!.id,
  };
  const currentHash = computeAuditHash({
    tenantId,
    seq: 1,
    actorId: requesterId,
    actorIp: '127.0.0.1',
    action: 'request.submitted',
    entityType: 'approval_request',
    entityId: req!.id,
    beforeJson: null,
    afterJson: auditAfter,
    prevHash: GENESIS_AUDIT_HASH,
    createdAt: now,
  });

  await db.insert(auditLogs).values({
    tenantId,
    seq: 1,
    actorId: requesterId,
    actorIp: '127.0.0.1',
    action: 'request.submitted',
    entityType: 'approval_request',
    entityId: req!.id,
    beforeJson: null,
    afterJson: auditAfter,
    prevHash: GENESIS_AUDIT_HASH,
    currentHash,
    createdAt: now,
  });

  const checkpointKey = process.env.AUDIT_CHECKPOINT_KEY;
  if (checkpointKey) {
    await db
      .insert(auditCheckpoints)
      .values({
        tenantId,
        seq: 1,
        headHash: currentHash,
        hmac: computeCheckpointHmac(checkpointKey, {
          tenantId,
          seq: 1,
          headHash: currentHash,
        }),
        createdAt: now,
      })
      .onConflictDoNothing({ target: [auditCheckpoints.tenantId, auditCheckpoints.seq] });
  }

  return tenantId;
}

export async function runSeed(): Promise<void> {
  const passwordHash = await argon2.hash(DEMO_PASSWORD);
  const demoUsers = [
    { email: 'admin@acme.dev', fullName: 'Alice Admin' },
    { email: 'employee@acme.dev', fullName: 'Evan Employee' },
    { email: 'lead@acme.dev', fullName: 'Liam TeamLead' },
    { email: 'finance@acme.dev', fullName: 'Fiona Finance' },
    { email: 'director@acme.dev', fullName: 'Dana Director' },
    { email: 'admin@globex.dev', fullName: 'Grace GlobexAdmin' },
    { email: 'employee@globex.dev', fullName: 'Greg GlobexEmployee' },
  ];

  const userIds: Record<string, string> = {};
  for (const u of demoUsers) {
    userIds[u.email] = await upsertUser(u.email, u.fullName, passwordHash);
  }

  // Note: admin@acme.dev is also an Employee in Globex to showcase multi-org tenant switching
  await seedTenant('Acme Corp', 'acme', userIds, [
    { email: 'admin@acme.dev', roleName: 'Org Admin', department: 'Executive' },
    { email: 'employee@acme.dev', roleName: 'Employee', department: 'Engineering' },
    { email: 'lead@acme.dev', roleName: 'Team Lead', department: 'Engineering' },
    { email: 'finance@acme.dev', roleName: 'Finance', department: 'Finance' },
    { email: 'director@acme.dev', roleName: 'Director', department: 'Executive' },
  ]);

  await seedTenant('Globex Inc', 'globex', userIds, [
    { email: 'admin@globex.dev', roleName: 'Org Admin', department: 'Executive' },
    { email: 'employee@globex.dev', roleName: 'Employee', department: 'Operations' },
    { email: 'admin@acme.dev', roleName: 'Employee', department: 'Engineering' },
  ]);
}

const isDirectExecution = process.argv[1] === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  runSeed()
    .then(async () => {
      console.log('Seed completed successfully. Demo password: Password123!');
      await closeAllDbPools();
    })
    .catch(async (err) => {
      console.error('Seed failed:', err);
      await closeAllDbPools();
      process.exit(1);
    });
}
