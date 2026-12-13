'use client';

import * as React from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { RequestType } from '@approval-engine/shared';
import { Badge, Button, Card, Input, Label, Select } from '@/components/ui/primitives';
import { useAuth } from '@/components/auth-provider';
import { ApiError, apiFetch, type PolicyDto, type RoleDto } from '@/lib/api';
import { formatMoney } from '@/lib/utils';

export default function ApprovalPoliciesPage() {
  const { session, hasPermission } = useAuth();
  const [policies, setPolicies] = React.useState<PolicyDto[]>([]);
  const [roles, setRoles] = React.useState<RoleDto[]>([]);
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  // Builder state
  const [name, setName] = React.useState('');
  const [requestType, setRequestType] = React.useState<RequestType>('EXPENSE');
  const [priority, setPriority] = React.useState('50');
  const [minDollars, setMinDollars] = React.useState('0');
  const [maxDollars, setMaxDollars] = React.useState('');
  const [departmentsCsv, setDepartmentsCsv] = React.useState('');
  const [stepRoleIds, setStepRoleIds] = React.useState<string[]>([]);

  const canManage = hasPermission('policy:manage');

  const loadData = React.useCallback(async () => {
    setError(null);
    try {
      const polRes = await apiFetch<{ policies: PolicyDto[] }>('/api/v1/policies');
      setPolicies(polRes.policies);

      if (canManage) {
        const roleRes = await apiFetch<{ roles: RoleDto[] }>('/api/v1/roles');
        setRoles(roleRes.roles);
        if (stepRoleIds.length === 0 && roleRes.roles[0]) {
          setStepRoleIds([roleRes.roles[0].id]);
        }
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load policies');
    }
  }, [canManage, stepRoleIds.length]);

  React.useEffect(() => {
    void loadData();
  }, [loadData, session?.activeTenantId]);

  const roleNameMap = React.useMemo(
    () => new Map(roles.map((r) => [r.id, r.name])),
    [roles],
  );

  async function handleCreatePolicy(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const departments = departmentsCsv
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      await apiFetch('/api/v1/policies', {
        method: 'POST',
        body: JSON.stringify({
          name,
          requestType,
          priority: Number(priority),
          conditions: {
            minAmountCents: minDollars ? Math.round(Number(minDollars) * 100) : undefined,
            maxAmountCents: maxDollars ? Math.round(Number(maxDollars) * 100) : undefined,
            departments: departments.length > 0 ? departments : undefined,
          },
          steps: stepRoleIds.map((roleId, idx) => ({
            stepOrder: idx + 1,
            roleId,
          })),
          isActive: true,
        }),
      });
      setName('');
      setDepartmentsCsv('');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create policy');
    } finally {
      setBusy(false);
    }
  }

  async function togglePolicyActive(policy: PolicyDto) {
    setError(null);
    try {
      await apiFetch(`/api/v1/policies/${policy.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !policy.isActive }),
      });
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to update policy');
    }
  }

  async function deletePolicy(id: string) {
    setError(null);
    try {
      await apiFetch(`/api/v1/policies/${id}`, { method: 'DELETE' });
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete policy');
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Approval Workflow Policies</h1>
        <p className="text-xs text-slate-500">
          Rules are evaluated by ascending priority upon submission and snapshotted onto the request.
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {canManage && (
        <Card className="p-5 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900">New Routing Rule</h2>
          <form onSubmit={(e) => void handleCreatePolicy(e)} className="grid gap-4 sm:grid-cols-3">
            <div>
              <Label htmlFor="pol-name">Rule Name</Label>
              <Input
                id="pol-name"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Engineering Hardware >= $500"
              />
            </div>
            <div>
              <Label htmlFor="pol-type">Request Type</Label>
              <Select
                id="pol-type"
                value={requestType}
                onChange={(e) => setRequestType(e.target.value as RequestType)}
              >
                <option value="EXPENSE">EXPENSE</option>
                <option value="PROCUREMENT">PROCUREMENT</option>
              </Select>
            </div>
            <div>
              <Label htmlFor="pol-priority">Priority (lower runs first)</Label>
              <Input
                id="pol-priority"
                type="number"
                min="1"
                required
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="pol-min">Min Amount (USD)</Label>
              <Input
                id="pol-min"
                type="number"
                min="0"
                step="0.01"
                value={minDollars}
                onChange={(e) => setMinDollars(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="pol-max">Max Amount (USD, optional)</Label>
              <Input
                id="pol-max"
                type="number"
                min="0.01"
                step="0.01"
                value={maxDollars}
                onChange={(e) => setMaxDollars(e.target.value)}
                placeholder="No upper limit"
              />
            </div>
            <div>
              <Label htmlFor="pol-depts">Departments CSV (optional)</Label>
              <Input
                id="pol-depts"
                value={departmentsCsv}
                onChange={(e) => setDepartmentsCsv(e.target.value)}
                placeholder="Engineering, Operations"
              />
            </div>

            <div className="sm:col-span-3 space-y-2">
              <div className="flex items-center justify-between">
                <Label className="mb-0">Sequential Approval Chain</Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    if (roles[0]) setStepRoleIds((prev) => [...prev, roles[0]!.id]);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" /> Add Step
                </Button>
              </div>
              <div className="flex flex-wrap gap-2">
                {stepRoleIds.map((roleId, idx) => (
                  <div
                    key={`${idx}-${roleId}`}
                    className="flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5"
                  >
                    <span className="text-xs font-medium text-slate-600">Step {idx + 1}:</span>
                    <Select
                      className="h-7 text-xs w-40"
                      value={roleId}
                      onChange={(e) => {
                        const val = e.target.value;
                        setStepRoleIds((prev) => prev.map((r, i) => (i === idx ? val : r)));
                      }}
                    >
                      {roles.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name}
                        </option>
                      ))}
                    </Select>
                    {stepRoleIds.length > 1 && (
                      <button
                        type="button"
                        className="text-rose-600 text-xs px-1 cursor-pointer"
                        onClick={() =>
                          setStepRoleIds((prev) => prev.filter((_, i) => i !== idx))
                        }
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="sm:col-span-3 flex justify-end">
              <Button type="submit" disabled={busy || stepRoleIds.length === 0}>
                Create Policy Rule
              </Button>
            </div>
          </form>
        </Card>
      )}

      <div className="space-y-3">
        {policies.map((p) => (
          <Card key={p.id} className="p-4 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="info">{p.requestType}</Badge>
                <span className="text-sm font-semibold text-slate-900">{p.name}</span>
                <Badge tone="neutral">Priority {p.priority}</Badge>
                <Badge tone={p.isActive ? 'success' : 'neutral'}>
                  {p.isActive ? 'Active' : 'Inactive'}
                </Badge>
              </div>
              <div className="text-xs text-slate-500">
                Amount:{' '}
                {p.conditionsJson.minAmountCents !== undefined
                  ? formatMoney(p.conditionsJson.minAmountCents)
                  : '$0.00'}{' '}
                –{' '}
                {p.conditionsJson.maxAmountCents !== undefined
                  ? formatMoney(p.conditionsJson.maxAmountCents)
                  : 'Unlimited'}
                {p.conditionsJson.departments?.length
                  ? ` · Departments: ${p.conditionsJson.departments.join(', ')}`
                  : ' · All departments'}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="text-slate-500">Chain:</span>
                {p.stepsJson.map((s, i) => (
                  <React.Fragment key={s.stepOrder}>
                    {i > 0 && <span className="text-slate-400">→</span>}
                    <Badge tone="neutral">
                      {s.stepOrder}. {roleNameMap.get(s.roleId) ?? s.roleId.slice(0, 8)}
                    </Badge>
                  </React.Fragment>
                ))}
              </div>
            </div>

            {canManage && (
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => void togglePolicyActive(p)}>
                  {p.isActive ? 'Deactivate' : 'Activate'}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => void deletePolicy(p.id)}>
                  <Trash2 className="h-3.5 w-3.5 text-rose-600" />
                </Button>
              </div>
            )}
          </Card>
        ))}
      </div>
    </div>
  );
}
