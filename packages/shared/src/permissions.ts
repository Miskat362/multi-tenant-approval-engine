export const PERMISSIONS = [
  'expense:create',
  'expense:read_own',
  'expense:read_all',
  'expense:approve',
  'expense:cancel',
  'procurement:create',
  'procurement:read_own',
  'procurement:read_all',
  'procurement:approve',
  'procurement:cancel',
  'policy:manage',
  'role:manage',
  'member:manage',
  'audit:read',
  'webhook:manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const PERMISSION_GROUPS: ReadonlyArray<{
  label: string;
  permissions: ReadonlyArray<{ key: Permission; description: string }>;
}> = [
  {
    label: 'Expenses',
    permissions: [
      { key: 'expense:create', description: 'Create and submit expense requests' },
      { key: 'expense:read_own', description: 'View own expense requests' },
      { key: 'expense:read_all', description: 'View all tenant expense requests' },
      { key: 'expense:approve', description: 'Approve or reject assigned expense steps' },
      { key: 'expense:cancel', description: 'Cancel expense requests' },
    ],
  },
  {
    label: 'Procurement',
    permissions: [
      { key: 'procurement:create', description: 'Create and submit procurement requests' },
      { key: 'procurement:read_own', description: 'View own procurement requests' },
      { key: 'procurement:read_all', description: 'View all tenant procurement requests' },
      { key: 'procurement:approve', description: 'Approve or reject assigned procurement steps' },
      { key: 'procurement:cancel', description: 'Cancel procurement requests' },
    ],
  },
  {
    label: 'Administration & Security',
    permissions: [
      { key: 'policy:manage', description: 'Create, update, and deactivate approval policies' },
      { key: 'role:manage', description: 'Create and modify custom tenant roles' },
      { key: 'member:manage', description: 'Invite members and manage role assignments' },
      { key: 'audit:read', description: 'View audit logs and run hash-chain verification' },
      { key: 'webhook:manage', description: 'Configure webhook endpoints and inspect deliveries' },
    ],
  },
];
