'use client';

import * as React from 'react';
import Link from 'next/link';
import { Plus, RefreshCw } from 'lucide-react';
import type { RequestStatus, RequestType } from '@approval-engine/shared';
import { Badge, Button, Card, Input, Label, Select, Textarea } from '@/components/ui/primitives';
import { useAuth } from '@/components/auth-provider';
import { ApiError, apiFetch, type ApprovalRequestDto } from '@/lib/api';
import { formatMoney } from '@/lib/utils';

const STATUS_TONE: Record<RequestStatus, 'neutral' | 'warning' | 'success' | 'danger' | 'info'> = {
  DRAFT: 'neutral',
  PENDING_APPROVAL: 'warning',
  APPROVED: 'success',
  REJECTED: 'danger',
  CANCELLED: 'neutral',
};

export default function RequestsQueuePage() {
  const { session, activeMembership, hasPermission } = useAuth();
  const [requests, setRequests] = React.useState<ApprovalRequestDto[]>([]);
  const [statusFilter, setStatusFilter] = React.useState<string>('ALL');
  const [loading, setLoading] = React.useState(true);
  const [showCreate, setShowCreate] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Form state
  const [requestType, setRequestType] = React.useState<RequestType>('EXPENSE');
  const [title, setTitle] = React.useState('');
  const [description, setDescription] = React.useState('');
  const [department, setDepartment] = React.useState(activeMembership?.department ?? 'Engineering');
  const [category, setCategory] = React.useState('Software & SaaS');
  const [amountDollars, setAmountDollars] = React.useState('250.00');
  const [submitting, setSubmitting] = React.useState(false);

  const canCreate = hasPermission('expense:create') || hasPermission('procurement:create');

  const loadRequests = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await apiFetch<{ requests: ApprovalRequestDto[] }>('/api/v1/requests');
      setRequests(data.requests);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load requests');
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void loadRequests();
  }, [loadRequests, session?.activeTenantId]);

  async function handleCreate(e: React.FormEvent, autoSubmit: boolean) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const amountCents = Math.round(Number(amountDollars) * 100);
      const { request } = await apiFetch<{ request: ApprovalRequestDto }>('/api/v1/requests', {
        method: 'POST',
        body: JSON.stringify({
          requestType,
          title,
          description,
          department,
          category,
          amountCents,
          currency: 'USD',
        }),
      });

      if (autoSubmit) {
        await apiFetch(`/api/v1/requests/${request.id}/submit`, {
          method: 'POST',
          body: JSON.stringify({ expectedVersion: request.version }),
        });
      }

      setTitle('');
      setDescription('');
      setShowCreate(false);
      await loadRequests();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create request');
    } finally {
      setSubmitting(false);
    }
  }

  const filtered =
    statusFilter === 'ALL' ? requests : requests.filter((r) => r.status === statusFilter);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Approval Queue</h1>
          <p className="text-xs text-slate-500">
            Expense & procurement requests routed through tenant workflow policies.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Select
            aria-label="Status Filter"
            className="w-44 h-9 text-xs"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="ALL">All Statuses</option>
            <option value="PENDING_APPROVAL">Pending Approval</option>
            <option value="DRAFT">Draft</option>
            <option value="APPROVED">Approved</option>
            <option value="REJECTED">Rejected</option>
            <option value="CANCELLED">Cancelled</option>
          </Select>

          <Button variant="outline" size="sm" onClick={() => void loadRequests()}>
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </Button>

          {canCreate && (
            <Button size="sm" onClick={() => setShowCreate((prev) => !prev)}>
              <Plus className="h-3.5 w-3.5" />
              New Request
            </Button>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {showCreate && (
        <Card className="p-5 space-y-4">
          <h2 className="text-sm font-semibold text-slate-900">Create Expense / Procurement Request</h2>
          <form className="grid gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="req-type">Request Type</Label>
              <Select
                id="req-type"
                value={requestType}
                onChange={(e) => setRequestType(e.target.value as RequestType)}
              >
                {hasPermission('expense:create') && <option value="EXPENSE">Expense</option>}
                {hasPermission('procurement:create') && (
                  <option value="PROCUREMENT">Procurement</option>
                )}
              </Select>
            </div>
            <div>
              <Label htmlFor="req-amount">Amount (USD)</Label>
              <Input
                id="req-amount"
                type="number"
                step="0.01"
                min="0.01"
                required
                value={amountDollars}
                onChange={(e) => setAmountDollars(e.target.value)}
              />
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="req-title">Title</Label>
              <Input
                id="req-title"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Cloud GPU cluster reservation"
              />
            </div>
            <div>
              <Label htmlFor="req-dept">Department</Label>
              <Input
                id="req-dept"
                required
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="req-cat">Category</Label>
              <Input
                id="req-cat"
                required
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              />
            </div>
            <div className="sm:col-span-2">
              <Label htmlFor="req-desc">Justification / Notes</Label>
              <Textarea
                id="req-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Business context, vendor, or receipt reference URL"
              />
            </div>
            <div className="sm:col-span-2 flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setShowCreate(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={submitting}
                onClick={(e) => void handleCreate(e, false)}
              >
                Save Draft
              </Button>
              <Button
                type="button"
                disabled={submitting}
                onClick={(e) => void handleCreate(e, true)}
              >
                {submitting ? 'Submitting...' : 'Create & Submit'}
              </Button>
            </div>
          </form>
        </Card>
      )}

      <Card className="overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 border-b border-slate-200 text-xs text-slate-500 uppercase">
              <tr>
                <th className="px-4 py-3 font-medium">Title</th>
                <th className="px-4 py-3 font-medium">Type</th>
                <th className="px-4 py-3 font-medium">Requester</th>
                <th className="px-4 py-3 font-medium">Department</th>
                <th className="px-4 py-3 font-medium">Amount</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Version</th>
                <th className="px-4 py-3 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {loading ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-xs text-slate-500">
                    Loading tenant requests...
                  </td>
                </tr>
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-xs text-slate-500">
                    No matching requests in this tenant workspace.
                  </td>
                </tr>
              ) : (
                filtered.map((req) => (
                  <tr key={req.id} className="hover:bg-slate-50">
                    <td className="px-4 py-3 font-medium text-slate-900">
                      <Link href={`/requests/${req.id}`} className="hover:underline">
                        {req.title}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">{req.requestType}</td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      {req.requesterName ?? req.requesterId.slice(0, 8)}
                    </td>
                    <td className="px-4 py-3 text-xs text-slate-600">{req.department}</td>
                    <td className="px-4 py-3 font-medium text-slate-900">
                      {formatMoney(req.amountCents, req.currency)}
                    </td>
                    <td className="px-4 py-3">
                      <Badge tone={STATUS_TONE[req.status]}>
                        {req.status}
                        {req.currentStepOrder ? ` (Step ${req.currentStepOrder})` : ''}
                      </Badge>
                    </td>
                    <td className="px-4 py-3 text-xs font-mono text-slate-500">v{req.version}</td>
                    <td className="px-4 py-3 text-right">
                      <Link
                        href={`/requests/${req.id}`}
                        className="text-xs font-medium text-slate-900 hover:underline"
                      >
                        Inspect →
                      </Link>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
