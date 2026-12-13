'use client';

import * as React from 'react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { Badge, Button, Card } from '@/components/ui/primitives';
import { useAuth } from '@/components/auth-provider';
import { ApiError, apiFetch, type AuditLogDto } from '@/lib/api';

type VerifyResult =
  | { valid: true; totalRecords: number }
  | { valid: false; totalRecords: number; brokenAtSeq: number; reason: string };

export default function AuditChainPage() {
  const { session, activeMembership, hasPermission } = useAuth();
  const [logs, setLogs] = React.useState<AuditLogDto[]>([]);
  const [verifyResult, setVerifyResult] = React.useState<VerifyResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [verifying, setVerifying] = React.useState(false);

  const canReadAudit = hasPermission('audit:read');

  const loadLogs = React.useCallback(async () => {
    if (!canReadAudit) return;
    setError(null);
    try {
      const data = await apiFetch<{ logs: AuditLogDto[] }>('/api/v1/audit?limit=50');
      setLogs(data.logs);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load audit logs');
    }
  }, [canReadAudit]);

  React.useEffect(() => {
    setVerifyResult(null);
    void loadLogs();
  }, [loadLogs, session?.activeTenantId]);

  async function runVerification() {
    setVerifying(true);
    setError(null);
    try {
      const res = await apiFetch<VerifyResult>('/api/v1/audit/verify');
      setVerifyResult(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Verification failed');
    } finally {
      setVerifying(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Tamper-Evident Audit Trail</h1>
          <p className="text-xs text-slate-500">
            Append-only log protected by revoked DB <code>UPDATE/DELETE</code> and SHA-256 hash
            chaining.
          </p>
        </div>

        {canReadAudit && (
          <Button onClick={() => void runVerification()} disabled={verifying}>
            <ShieldCheck className="h-4 w-4" />
            {verifying ? 'Verifying Hashes...' : 'Verify SHA-256 Chain Integrity'}
          </Button>
        )}
      </div>

      {!canReadAudit && (
        <Card className="p-4 border-amber-200 bg-amber-50 text-xs text-amber-800">
          Your current role (<strong>{activeMembership?.roleName}</strong>) does not hold{' '}
          <code>audit:read</code>. Switch to <strong>Org Admin</strong>, <strong>Finance</strong>,
          or <strong>Director</strong> in the top bar.
        </Card>
      )}

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {verifyResult && (
        <Card
          className={`p-4 flex items-center gap-3 ${
            verifyResult.valid
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : 'border-rose-300 bg-rose-50 text-rose-900'
          }`}
        >
          {verifyResult.valid ? (
            <ShieldCheck className="h-5 w-5 text-emerald-600 shrink-0" />
          ) : (
            <ShieldAlert className="h-5 w-5 text-rose-600 shrink-0" />
          )}
          <div className="text-xs">
            {verifyResult.valid ? (
              <span>
                <strong>Chain Integrity Verified:</strong> All{' '}
                <strong>{verifyResult.totalRecords}</strong> tenant audit records match recomputed
                SHA-256 hashes from genesis.
              </span>
            ) : (
              <span>
                <strong>Tampering Detected at seq #{verifyResult.brokenAtSeq}:</strong>{' '}
                {verifyResult.reason} (checked {verifyResult.totalRecords} records).
              </span>
            )}
          </div>
        </Card>
      )}

      {canReadAudit && (
        <div className="space-y-3">
          {logs.map((log) => (
            <Card key={log.id} className="p-4 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Badge tone="neutral">seq #{log.seq}</Badge>
                  <Badge tone="info">{log.action}</Badge>
                  <span className="text-xs text-slate-600">
                    {log.entityType} ({log.entityId.slice(0, 8)}…)
                  </span>
                </div>
                <span className="text-xs text-slate-500">
                  {log.actorName ?? log.actorEmail ?? 'System'} · IP {log.actorIp ?? 'n/a'} ·{' '}
                  {new Date(log.createdAt).toLocaleString()}
                </span>
              </div>

              <div className="grid gap-2 md:grid-cols-2 text-[11px] font-mono">
                <div className="rounded bg-slate-50 border border-slate-200 p-2 overflow-x-auto">
                  <div className="text-slate-500 mb-1">Before</div>
                  <pre>{JSON.stringify(log.beforeJson, null, 2)}</pre>
                </div>
                <div className="rounded bg-slate-50 border border-slate-200 p-2 overflow-x-auto">
                  <div className="text-slate-500 mb-1">After</div>
                  <pre>{JSON.stringify(log.afterJson, null, 2)}</pre>
                </div>
              </div>

              <div className="text-[11px] font-mono text-slate-500 flex flex-wrap gap-x-4 gap-y-1">
                <span>prev: {log.prevHash.slice(0, 16)}…</span>
                <span className="text-slate-800">hash: {log.currentHash.slice(0, 24)}…</span>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
