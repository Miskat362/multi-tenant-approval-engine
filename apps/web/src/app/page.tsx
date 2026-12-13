'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowRight, KeyRound, Lock, ShieldCheck, Webhook } from 'lucide-react';
import { Badge, Card } from '@/components/ui/primitives';
import { useAuth } from '@/components/auth-provider';
import { apiFetch, type ApprovalRequestDto } from '@/lib/api';

export default function DashboardOverviewPage() {
  const { session, activeMembership } = useAuth();
  const [requests, setRequests] = React.useState<ApprovalRequestDto[]>([]);

  React.useEffect(() => {
    apiFetch<{ requests: ApprovalRequestDto[] }>('/api/v1/requests')
      .then((res) => setRequests(res.requests))
      .catch(() => setRequests([]));
  }, [session?.activeTenantId]);

  const pendingCount = requests.filter((r) => r.status === 'PENDING_APPROVAL').length;
  const approvedCount = requests.filter((r) => r.status === 'APPROVED').length;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            {activeMembership?.organizationName ?? 'Organization'} Workspace
          </h1>
          <p className="text-sm text-slate-500">
            Every query on this workspace is transaction-scoped via PostgreSQL{' '}
            <code className="text-xs bg-slate-100 px-1.5 py-0.5 rounded">
              SET LOCAL app.current_tenant_id
            </code>
          </p>
        </div>
        <Badge tone="success">Tenant ID: {session?.activeTenantId.slice(0, 8)}…</Badge>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="p-4">
          <div className="text-xs font-medium text-slate-500">Visible Requests</div>
          <div className="mt-1 text-2xl font-semibold">{requests.length}</div>
        </Card>
        <Card className="p-4">
          <div className="text-xs font-medium text-slate-500">Pending Approval</div>
          <div className="mt-1 text-2xl font-semibold text-amber-600">{pendingCount}</div>
        </Card>
        <Card className="p-4">
          <div className="text-xs font-medium text-slate-500">Approved</div>
          <div className="mt-1 text-2xl font-semibold text-emerald-600">{approvedCount}</div>
        </Card>
        <Card className="p-4">
          <div className="text-xs font-medium text-slate-500">Active Role</div>
          <div className="mt-1 text-lg font-semibold text-slate-900">
            {activeMembership?.roleName ?? '—'}
          </div>
        </Card>
      </div>

      <Card className="p-5 space-y-3">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-slate-500" />
          <h2 className="text-sm font-semibold text-slate-900">
            Effective RBAC Permissions ({session?.activePermissions.length ?? 0})
          </h2>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(session?.activePermissions ?? []).map((perm) => (
            <Badge key={perm} tone="neutral">
              {perm}
            </Badge>
          ))}
        </div>
      </Card>

      <div className="grid gap-4 md:grid-cols-3">
        <Link href="/requests">
          <Card className="p-5 hover:border-slate-400 transition-colors h-full flex flex-col justify-between">
            <div className="space-y-1.5">
              <Lock className="h-5 w-5 text-sky-600" />
              <h3 className="text-sm font-semibold">Approval Queue & Locking</h3>
              <p className="text-xs text-slate-500">
                Submit expense/procurement requests, inspect snapshotted approval steps, and decide
                with optimistic version locking.
              </p>
            </div>
            <div className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-slate-900">
              Open queue <ArrowRight className="h-3.5 w-3.5" />
            </div>
          </Card>
        </Link>

        <Link href="/audit">
          <Card className="p-5 hover:border-slate-400 transition-colors h-full flex flex-col justify-between">
            <div className="space-y-1.5">
              <ShieldCheck className="h-5 w-5 text-emerald-600" />
              <h3 className="text-sm font-semibold">Tamper-Evident Audit Chain</h3>
              <p className="text-xs text-slate-500">
                Inspect append-only JSON diffs and run live SHA-256 hash-chain verification across
                all tenant events.
              </p>
            </div>
            <div className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-slate-900">
              Verify chain <ArrowRight className="h-3.5 w-3.5" />
            </div>
          </Card>
        </Link>

        <Link href="/webhooks">
          <Card className="p-5 hover:border-slate-400 transition-colors h-full flex flex-col justify-between">
            <div className="space-y-1.5">
              <Webhook className="h-5 w-5 text-violet-600" />
              <h3 className="text-sm font-semibold">Outbox & Webhook Inspector</h3>
              <p className="text-xs text-slate-500">
                Configure HMAC-signed tenant webhooks and trace BullMQ outbox delivery attempts &
                idempotency keys.
              </p>
            </div>
            <div className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-slate-900">
              Inspect deliveries <ArrowRight className="h-3.5 w-3.5" />
            </div>
          </Card>
        </Link>
      </div>
    </div>
  );
}
