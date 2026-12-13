'use client';

import * as React from 'react';
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import { WEBHOOK_EVENT_TYPES, type WebhookEventType } from '@approval-engine/shared';
import { Badge, Button, Card, Input, Label } from '@/components/ui/primitives';
import { useAuth } from '@/components/auth-provider';
import {
  ApiError,
  apiFetch,
  type OutboxEventDto,
  type WebhookDeliveryDto,
  type WebhookEndpointDto,
} from '@/lib/api';

export default function WebhooksInspectorPage() {
  const { session, activeMembership, hasPermission } = useAuth();
  const [endpoints, setEndpoints] = React.useState<WebhookEndpointDto[]>([]);
  const [deliveries, setDeliveries] = React.useState<WebhookDeliveryDto[]>([]);
  const [outboxEvents, setOutboxEvents] = React.useState<OutboxEventDto[]>([]);
  const [createdSecret, setCreatedSecret] = React.useState<string | null>(null);
  const [url, setUrl] = React.useState('');
  const [events, setEvents] = React.useState<Set<WebhookEventType>>(
    new Set(['request.submitted', 'request.approved', 'request.rejected']),
  );
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const canManage = hasPermission('webhook:manage');

  const loadData = React.useCallback(async () => {
    if (!canManage) return;
    setError(null);
    try {
      const [epRes, delRes] = await Promise.all([
        apiFetch<{ endpoints: WebhookEndpointDto[] }>('/api/v1/webhooks'),
        apiFetch<{ deliveries: WebhookDeliveryDto[]; outboxEvents: OutboxEventDto[] }>(
          '/api/v1/webhooks/deliveries',
        ),
      ]);
      setEndpoints(epRes.endpoints);
      setDeliveries(delRes.deliveries);
      setOutboxEvents(delRes.outboxEvents);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to load webhook data');
    }
  }, [canManage]);

  React.useEffect(() => {
    void loadData();
  }, [loadData, session?.activeTenantId]);

  function toggleEvent(ev: WebhookEventType) {
    setEvents((prev) => {
      const next = new Set(prev);
      if (next.has(ev)) next.delete(ev);
      else next.add(ev);
      return next;
    });
  }

  async function handleCreateEndpoint(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setCreatedSecret(null);
    try {
      const res = await apiFetch<{ endpoint: WebhookEndpointDto }>('/api/v1/webhooks', {
        method: 'POST',
        body: JSON.stringify({
          url,
          subscribedEvents: [...events],
        }),
      });
      setCreatedSecret(res.endpoint.secret);
      setUrl('');
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to create webhook endpoint');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteEndpoint(id: string) {
    setError(null);
    try {
      await apiFetch(`/api/v1/webhooks/${id}`, { method: 'DELETE' });
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to delete webhook endpoint');
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Transactional Outbox & Webhooks</h1>
          <p className="text-xs text-slate-500">
            Events written atomically in the state-transition transaction and dispatched via BullMQ
            with HMAC-SHA256 signatures.
          </p>
        </div>

        {canManage && (
          <Button variant="outline" size="sm" onClick={() => void loadData()}>
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </Button>
        )}
      </div>

      {!canManage && (
        <Card className="p-4 border-amber-200 bg-amber-50 text-xs text-amber-800">
          Your current role (<strong>{activeMembership?.roleName}</strong>) does not hold{' '}
          <code>webhook:manage</code>. Switch to <strong>Org Admin</strong> in the top bar.
        </Card>
      )}

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {createdSecret && (
        <Card className="p-4 border-emerald-200 bg-emerald-50 text-xs text-emerald-900 space-y-1">
          <div className="font-semibold">Webhook Signing Secret (shown once):</div>
          <code className="block font-mono bg-white border border-emerald-200 rounded px-2 py-1">
            {createdSecret}
          </code>
        </Card>
      )}

      {canManage && (
        <>
          <div className="grid gap-6 lg:grid-cols-2">
            <Card className="p-5 space-y-4">
              <h2 className="text-sm font-semibold text-slate-900">Register Webhook Endpoint</h2>
              <form onSubmit={(e) => void handleCreateEndpoint(e)} className="space-y-4">
                <div>
                  <Label htmlFor="wh-url">Endpoint URL</Label>
                  <Input
                    id="wh-url"
                    type="url"
                    required
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="https://webhook.site/your-id"
                  />
                </div>
                <div>
                  <Label>Subscribed Events</Label>
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {WEBHOOK_EVENT_TYPES.map((ev) => (
                      <label key={ev} className="flex items-center gap-2 text-xs cursor-pointer">
                        <input
                          type="checkbox"
                          checked={events.has(ev)}
                          onChange={() => toggleEvent(ev)}
                        />
                        <code>{ev}</code>
                      </label>
                    ))}
                  </div>
                </div>
                <Button type="submit" disabled={busy || events.size === 0}>
                  <Plus className="h-3.5 w-3.5" /> Add Endpoint
                </Button>
              </form>
            </Card>

            <Card className="p-5 space-y-3">
              <h2 className="text-sm font-semibold text-slate-900">
                Configured Endpoints ({endpoints.length})
              </h2>
              {endpoints.length === 0 ? (
                <p className="text-xs text-slate-500">No webhook endpoints registered yet.</p>
              ) : (
                <div className="space-y-2.5">
                  {endpoints.map((ep) => (
                    <div
                      key={ep.id}
                      className="rounded-lg border border-slate-200 p-3 flex items-start justify-between gap-3"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="text-xs font-medium text-slate-900 truncate">{ep.url}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          Secret: {ep.secret}
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {ep.subscribedEvents.map((ev) => (
                            <Badge key={ev} tone="neutral">
                              {ev}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleDeleteEndpoint(ep.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-rose-600" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>

          <Card className="p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">
              Outbox Events ({outboxEvents.length})
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase">
                  <tr>
                    <th className="px-3 py-2">Event</th>
                    <th className="px-3 py-2">Idempotency Key</th>
                    <th className="px-3 py-2">Status</th>
                    <th className="px-3 py-2">Attempts</th>
                    <th className="px-3 py-2">Last Error</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {outboxEvents.map((ev) => (
                    <tr key={ev.id}>
                      <td className="px-3 py-2 font-medium text-slate-900">{ev.eventType}</td>
                      <td className="px-3 py-2 font-mono text-slate-600">{ev.idempotencyKey}</td>
                      <td className="px-3 py-2">
                        <Badge
                          tone={
                            ev.status === 'DISPATCHED'
                              ? 'success'
                              : ev.status === 'FAILED'
                                ? 'danger'
                                : 'warning'
                          }
                        >
                          {ev.status}
                        </Badge>
                      </td>
                      <td className="px-3 py-2">{ev.attempts}</td>
                      <td className="px-3 py-2 text-rose-600">{ev.lastError ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card className="p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">
              Webhook Delivery Log ({deliveries.length})
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 uppercase">
                  <tr>
                    <th className="px-3 py-2">Event</th>
                    <th className="px-3 py-2">Endpoint</th>
                    <th className="px-3 py-2">Attempt</th>
                    <th className="px-3 py-2">HTTP Status</th>
                    <th className="px-3 py-2">Delivered At</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {deliveries.map((d) => (
                    <tr key={d.id}>
                      <td className="px-3 py-2 font-medium">{d.eventType}</td>
                      <td className="px-3 py-2 text-slate-600 truncate max-w-xs">{d.endpointUrl}</td>
                      <td className="px-3 py-2">#{d.attempt}</td>
                      <td className="px-3 py-2">
                        <Badge
                          tone={
                            d.httpStatus && d.httpStatus >= 200 && d.httpStatus < 300
                              ? 'success'
                              : 'danger'
                          }
                        >
                          {d.httpStatus ?? d.errorMessage ?? 'ERR'}
                        </Badge>
                      </td>
                      <td className="px-3 py-2 text-slate-500">
                        {new Date(d.deliveredAt).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}
