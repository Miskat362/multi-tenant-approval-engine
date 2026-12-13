'use client';

import * as React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { PERMISSION_GROUPS, type Permission } from '@approval-engine/shared';
import { Badge, Button, Card, Input, Label, Select } from '@/components/ui/primitives';
import { useAuth } from '@/components/auth-provider';
import { ApiError, apiFetch, type RoleDto } from '@/lib/api';

interface MemberDto {
  id: string;
  userId: string;
  email: string;
  fullName: string;
  roleId: string;
  roleName: string;
  department: string;
  status: 'ACTIVE' | 'SUSPENDED';
}

export default function RolesAndMembersPage() {
  const { session, activeMembership, hasPermission } = useAuth();
  const [roles, setRoles] = React.useState<RoleDto[]>([]);
  const [members, setMembers] = React.useState<MemberDto[]>([]);
  const [error, setError] = React.useState<string | null>(null);

  // Create role form
  const [roleName, setRoleName] = React.useState('');
  const [roleDesc, setRoleDesc] = React.useState('');
  const [selectedPerms, setSelectedPerms] = React.useState<Set<Permission>>(
    new Set(['expense:read_all', 'expense:approve']),
  );
  const [busy, setBusy] = React.useState(false);

  // Add member form
  const [memberEmail, setMemberEmail] = React.useState('');
  const [memberName, setMemberName] = React.useState('');
  const [memberPassword, setMemberPassword] = React.useState('Password123!');
  const [memberRoleId, setMemberRoleId] = React.useState('');
  const [memberDept, setMemberDept] = React.useState('Engineering');

  const canManageRoles = hasPermission('role:manage');
  const canManageMembers = hasPermission('member:manage');

  const loadData = React.useCallback(async () => {
    setError(null);
    try {
      if (canManageRoles || canManageMembers || hasPermission('policy:manage')) {
        const rolesRes = await apiFetch<{ roles: RoleDto[] }>('/api/v1/roles');
        setRoles(rolesRes.roles);
        if (!memberRoleId && rolesRes.roles[0]) {
          setMemberRoleId(rolesRes.roles[0].id);
        }
      }
      if (canManageMembers) {
        const memRes = await apiFetch<{ members: MemberDto[] }>('/api/v1/members');
        setMembers(memRes.members);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load RBAC data');
    }
  }, [canManageRoles, canManageMembers, hasPermission, memberRoleId]);

  React.useEffect(() => {
    void loadData();
  }, [loadData, session?.activeTenantId]);

  function togglePerm(perm: Permission) {
    setSelectedPerms((prev) => {
      const next = new Set(prev);
      if (next.has(perm)) {
        next.delete(perm);
      } else {
        next.add(perm);
      }
      return next;
    });
  }

  async function handleCreateRole(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await apiFetch('/api/v1/roles', {
        method: 'POST',
        body: JSON.stringify({
          name: roleName,
          description: roleDesc,
          permissions: [...selectedPerms],
        }),
      });
      setRoleName('');
      setRoleDesc('');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create role');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteRole(id: string) {
    setError(null);
    try {
      await apiFetch(`/api/v1/roles/${id}`, { method: 'DELETE' });
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete role');
    }
  }

  async function handleAddMember(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await apiFetch('/api/v1/members', {
        method: 'POST',
        body: JSON.stringify({
          email: memberEmail,
          fullName: memberName || undefined,
          password: memberPassword || undefined,
          roleId: memberRoleId,
          department: memberDept,
        }),
      });
      setMemberEmail('');
      setMemberName('');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to add member');
    } finally {
      setBusy(false);
    }
  }

  async function handleRoleChange(membershipId: string, roleId: string) {
    setError(null);
    try {
      await apiFetch(`/api/v1/members/${membershipId}`, {
        method: 'PATCH',
        body: JSON.stringify({ roleId }),
      });
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update member role');
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Dynamic RBAC & Members</h1>
        <p className="text-xs text-slate-500">
          Define custom tenant roles with granular <code>resource:action</code> permissions.
        </p>
      </div>

      {!canManageRoles && !canManageMembers && (
        <Card className="p-4 border-amber-200 bg-amber-50 text-xs text-amber-800">
          Your current role (<strong>{activeMembership?.roleName}</strong>) does not hold{' '}
          <code>role:manage</code> or <code>member:manage</code>. Switch to <strong>Org Admin</strong>{' '}
          in the top bar to manage RBAC.
        </Card>
      )}

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {canManageRoles && (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card className="p-5 space-y-4">
            <h2 className="text-sm font-semibold text-slate-900">Create Custom Role</h2>
            <form onSubmit={(e) => void handleCreateRole(e)} className="space-y-4">
              <div>
                <Label htmlFor="role-name">Role Name</Label>
                <Input
                  id="role-name"
                  required
                  value={roleName}
                  onChange={(e) => setRoleName(e.target.value)}
                  placeholder="e.g. Regional Finance Controller"
                />
              </div>
              <div>
                <Label htmlFor="role-desc">Description</Label>
                <Input
                  id="role-desc"
                  value={roleDesc}
                  onChange={(e) => setRoleDesc(e.target.value)}
                  placeholder="Approves regional expenses and audits logs"
                />
              </div>

              <div className="space-y-3">
                <Label>Permission Matrix</Label>
                {PERMISSION_GROUPS.map((group) => (
                  <div key={group.label} className="rounded-lg border border-slate-200 p-3 space-y-2">
                    <div className="text-xs font-semibold text-slate-700">{group.label}</div>
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      {group.permissions.map((perm) => (
                        <label
                          key={perm.key}
                          className="flex items-start gap-2 text-xs text-slate-700 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            className="mt-0.5 rounded border-slate-300"
                            checked={selectedPerms.has(perm.key)}
                            onChange={() => togglePerm(perm.key)}
                          />
                          <span>
                            <code className="font-medium text-slate-900">{perm.key}</code>
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              <Button type="submit" disabled={busy || selectedPerms.size === 0}>
                <Plus className="h-3.5 w-3.5" />
                Create Role
              </Button>
            </form>
          </Card>

          <Card className="p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">Tenant Roles ({roles.length})</h2>
            <div className="space-y-3">
              {roles.map((role) => (
                <div key={role.id} className="rounded-lg border border-slate-200 p-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900">{role.name}</span>
                      {role.isSystem && <Badge tone="info">System</Badge>}
                    </div>
                    {!role.isSystem && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleDeleteRole(role.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-rose-600" />
                      </Button>
                    )}
                  </div>
                  {role.description && <p className="text-xs text-slate-500">{role.description}</p>}
                  <div className="flex flex-wrap gap-1">
                    {role.permissions.map((p) => (
                      <Badge key={p} tone="neutral">
                        {p}
                      </Badge>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}

      {canManageMembers && (
        <Card className="p-5 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900">
            Organization Members ({members.length})
          </h2>

          <form onSubmit={(e) => void handleAddMember(e)} className="grid gap-3 md:grid-cols-6">
            <div>
              <Label htmlFor="mem-email">Email</Label>
              <Input
                id="mem-email"
                type="email"
                required
                value={memberEmail}
                onChange={(e) => setMemberEmail(e.target.value)}
                placeholder="new@acme.dev"
              />
            </div>
            <div>
              <Label htmlFor="mem-name">Full Name (new user)</Label>
              <Input
                id="mem-name"
                value={memberName}
                onChange={(e) => setMemberName(e.target.value)}
                placeholder="Sam Patel"
              />
            </div>
            <div>
              <Label htmlFor="mem-pass">Password (new user)</Label>
              <Input
                id="mem-pass"
                type="password"
                value={memberPassword}
                onChange={(e) => setMemberPassword(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="mem-dept">Department</Label>
              <Input
                id="mem-dept"
                required
                value={memberDept}
                onChange={(e) => setMemberDept(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="mem-role">Role</Label>
              <Select
                id="mem-role"
                value={memberRoleId}
                onChange={(e) => setMemberRoleId(e.target.value)}
              >
                {roles.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </Select>
            </div>
            <div className="flex items-end">
              <Button type="submit" disabled={busy} className="w-full">
                Add Member
              </Button>
            </div>
          </form>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-500 uppercase">
                <tr>
                  <th className="px-3 py-2">Member</th>
                  <th className="px-3 py-2">Department</th>
                  <th className="px-3 py-2">Assigned Role</th>
                  <th className="px-3 py-2">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {members.map((m) => (
                  <tr key={m.id}>
                    <td className="px-3 py-2.5">
                      <div className="font-medium text-slate-900">{m.fullName}</div>
                      <div className="text-xs text-slate-500">{m.email}</div>
                    </td>
                    <td className="px-3 py-2.5 text-xs text-slate-600">{m.department}</td>
                    <td className="px-3 py-2.5">
                      <Select
                        aria-label={`Role for ${m.email}`}
                        className="h-8 text-xs w-44"
                        value={m.roleId}
                        onChange={(e) => void handleRoleChange(m.id, e.target.value)}
                      >
                        {roles.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </Select>
                    </td>
                    <td className="px-3 py-2.5">
                      <Badge tone={m.status === 'ACTIVE' ? 'success' : 'danger'}>{m.status}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
