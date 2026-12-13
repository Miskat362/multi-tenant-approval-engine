'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ArrowLeft, CheckCircle2, Clock, XCircle } from 'lucide-react';
import { Badge, Button, Card, Input, Label } from '@/components/ui/primitives';
import { useAuth } from '@/components/auth-provider';
import {
  ApiError,
  apiFetch,
  type ApprovalRequestDto,
  type ApprovalStepDto,
} from '@/lib/api';
import { formatMoney } from '@/lib/utils';

export default function RequestDetailPage() {
  const params = useParams<{ id: string }>();
  const { session, activeMembership, hasPermission } = useAuth();
  const [request, setRequest] = React.useState<ApprovalRequestDto | null>(null);
  const [steps, setSteps] = React.useState<ApprovalStepDto[]>([]);
  const [comment, setComment] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const loadDetail = React.useCallback(async () => {
    setError(null);
    try {
      const data = await apiFetch<{ request: ApprovalRequestDto; steps: ApprovalStepDto[] }>(
        `/api/v1/requests/${params.id}`,
      );
      setRequest(data.request);
      setSteps(data.steps);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load request');
    }
  }, [params.id]);

  React.useEffect(() => {
    void loadDetail();
  }, [loadDetail, session?.activeTenantId]);

  async function runAction(path: string, body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      await apiFetch(path, { method: 'POST', body: JSON.stringify(body) });
      setComment('');
      await loadDetail();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setError(`Optimistic Lock Conflict (409): ${err.message}`);
        await loadDetail();
      } else {
        setError(err instanceof ApiError ? err.message : 'Action failed');
      }
    } finally {
      setBusy(false);
    }
  }

  if (!request) {
    return (
      <div className="space-y-4">
        <Link href="/requests" className="inline-flex items-center gap-1 text-xs text-slate-600">
          <ArrowLeft className="h-3.5 w-3.5" /> Back to queue
        </Link>
        {error ? (
          <Card className="p-4 text-xs text-rose-700 bg-rose-50 border-rose-200">{error}</Card>
        ) : (
          <div className="text-xs text-slate-500">Loading request details...</div>
        )}
      </div>
    );
  }

  const currentStep = steps.find((s) => s.stepOrder === request.currentStepOrder);
  const isRequester = request.requesterId === session?.user.id;
  const approvePerm = request.requestType === 'EXPENSE' ? 'expense:approve' : 'procurement:approve';
  const canDecideCurrentStep =
    request.status === 'PENDING_APPROVAL' &&
    Boolean(currentStep) &&
    currentStep?.requiredRoleId === activeMembership?.roleId &&
    hasPermission(approvePerm) &&
    !isRequester;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <Link
          href="/requests"
          className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back to Approval Queue
        </Link>
        <Badge tone="neutral">Optimistic Lock Version: v{request.version}</Badge>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
          {error}
        </div>
      )}

      <Card className="p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <Badge tone="info">{request.requestType}</Badge>
              <Badge
                tone={
                  request.status === 'APPROVED'
                    ? 'success'
                    : request.status === 'REJECTED'
                      ? 'danger'
                      : request.status === 'PENDING_APPROVAL'
                        ? 'warning'
                        : 'neutral'
                }
              >
                {request.status}
              </Badge>
            </div>
            <h1 className="mt-2 text-xl font-semibold text-slate-900">{request.title}</h1>
            <p className="mt-1 text-xs text-slate-500">
              Requested by {request.requesterName ?? request.requesterEmail} · {request.department} ·{' '}
              {request.category}
            </p>
          </div>
          <div className="text-right">
            <div className="text-2xl font-bold text-slate-900">
              {formatMoney(request.amountCents, request.currency)}
            </div>
            <div className="text-xs text-slate-400">ID: {request.id.slice(0, 8)}…</div>
          </div>
        </div>

        {request.description && (
          <p className="rounded-lg bg-slate-50 border border-slate-200 p-3 text-sm text-slate-700">
            {request.description}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100">
          {request.status === 'DRAFT' && isRequester && (
            <Button
              disabled={busy}
              onClick={() =>
                void runAction(`/api/v1/requests/${request.id}/submit`, {
                  expectedVersion: request.version,
                })
              }
            >
              Submit for Approval
            </Button>
          )}
          {(request.status === 'DRAFT' || request.status === 'PENDING_APPROVAL') && isRequester && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void runAction(`/api/v1/requests/${request.id}/cancel`, {
                  expectedVersion: request.version,
                })
              }
            >
              Cancel Request
            </Button>
          )}
        </div>
      </Card>

      <Card className="p-6 space-y-4">
        <h2 className="text-sm font-semibold text-slate-900">Snapshotted Approval Chain</h2>
        {steps.length === 0 ? (
          <p className="text-xs text-slate-500">
            Approval chain steps will be snapshotted from active policies upon submission.
          </p>
        ) : (
          <div className="space-y-3">
            {steps.map((step) => {
              const isCurrent =
                request.status === 'PENDING_APPROVAL' &&
                step.stepOrder === request.currentStepOrder;
              return (
                <div
                  key={step.id}
                  className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-slate-200 p-4"
                >
                  <div className="flex items-center gap-3">
                    {step.status === 'APPROVED' ? (
                      <CheckCircle2 className="h-5 w-5 text-emerald-600" />
                    ) : step.status === 'REJECTED' ? (
                      <XCircle className="h-5 w-5 text-rose-600" />
                    ) : (
                      <Clock
                        className={`h-5 w-5 ${isCurrent ? 'text-amber-500' : 'text-slate-300'}`}
                      />
                    )}
                    <div>
                      <div className="text-sm font-medium text-slate-900">
                        Step {step.stepOrder}: {step.requiredRoleName}
                        {isCurrent && (
                          <span className="ml-2 text-xs font-semibold text-amber-700">
                            (Awaiting Action)
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500">
                        {step.actedByName
                          ? `${step.status} by ${step.actedByName}${step.comment ? ` — "${step.comment}"` : ''}`
                          : step.status}
                      </div>
                    </div>
                  </div>
                  <Badge
                    tone={
                      step.status === 'APPROVED'
                        ? 'success'
                        : step.status === 'REJECTED'
                          ? 'danger'
                          : isCurrent
                            ? 'warning'
                            : 'neutral'
                    }
                  >
                    {step.status}
                  </Badge>
                </div>
              );
            })}
          </div>
        )}

        {request.status === 'PENDING_APPROVAL' && (
          <div className="pt-4 border-t border-slate-200 space-y-3">
            {canDecideCurrentStep ? (
              <>
                <div>
                  <Label htmlFor="decision-comment">
                    Decision Comment (required for rejection)
                  </Label>
                  <Input
                    id="decision-comment"
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="Add review note or rejection reason..."
                  />
                </div>
                <div className="flex gap-2">
                  <Button
                    variant="success"
                    disabled={busy}
                    onClick={() =>
                      void runAction(`/api/v1/requests/${request.id}/decide`, {
                        expectedVersion: request.version,
                        decision: 'APPROVE',
                        comment: comment || undefined,
                      })
                    }
                  >
                    Approve Step {request.currentStepOrder} (v{request.version})
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={busy}
                    onClick={() =>
                      void runAction(`/api/v1/requests/${request.id}/decide`, {
                        expectedVersion: request.version,
                        decision: 'REJECT',
                        comment,
                      })
                    }
                  >
                    Reject Request
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-xs text-slate-500">
                {isRequester
                  ? 'Self-approval is blocked. Switch to an authorized approver persona in the top bar to act on this step.'
                  : `Step ${request.currentStepOrder} requires role "${currentStep?.requiredRoleName}". Switch persona in the top bar to approve.`}
              </p>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
