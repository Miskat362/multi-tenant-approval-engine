'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { ShieldCheck } from 'lucide-react';
import { Badge, Button, Card, Input, Label } from '@/components/ui/primitives';
import { DEMO_PERSONAS, useAuth } from '@/components/auth-provider';
import { ApiError, apiFetch, setClientToken, type SessionResponse } from '@/lib/api';

export default function LoginPage() {
  const { loginWithCredentials, refreshSession } = useAuth();
  const router = useRouter();
  const [mode, setMode] = React.useState<'login' | 'register'>('login');
  const [email, setEmail] = React.useState('admin@acme.dev');
  const [password, setPassword] = React.useState('Password123!');
  const [fullName, setFullName] = React.useState('');
  const [organizationName, setOrganizationName] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [submitting, setSubmitting] = React.useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      if (mode === 'login') {
        await loginWithCredentials(email, password);
      } else {
        const res = await apiFetch<SessionResponse>('/api/v1/auth/register', {
          method: 'POST',
          body: JSON.stringify({ email, password, fullName, organizationName }),
        });
        if (res.token) setClientToken(res.token);
        await refreshSession();
        router.push('/');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Authentication failed');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-950 flex items-center justify-center p-6">
      <div className="max-w-4xl w-full grid gap-6 md:grid-cols-2">
        <Card className="p-6 space-y-5">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-6 w-6 text-emerald-600" />
            <div>
              <h1 className="text-lg font-semibold text-slate-900">AegisFlow Approval Engine</h1>
              <p className="text-xs text-slate-500">Multi-Tenant Expense & Procurement SaaS</p>
            </div>
          </div>

          <div className="flex gap-2 border-b border-slate-200 pb-3">
            <Button
              type="button"
              size="sm"
              variant={mode === 'login' ? 'default' : 'ghost'}
              onClick={() => setMode('login')}
            >
              Sign In
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === 'register' ? 'default' : 'ghost'}
              onClick={() => setMode('register')}
            >
              Create New Tenant
            </Button>
          </div>

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            {mode === 'register' && (
              <>
                <div>
                  <Label htmlFor="fullName">Full Name</Label>
                  <Input
                    id="fullName"
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder="Jordan Lee"
                  />
                </div>
                <div>
                  <Label htmlFor="orgName">Organization Name</Label>
                  <Input
                    id="orgName"
                    required
                    value={organizationName}
                    onChange={(e) => setOrganizationName(e.target.value)}
                    placeholder="Stark Industries"
                  />
                </div>
              </>
            )}

            <div>
              <Label htmlFor="email">Work Email</Label>
              <Input
                id="email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>

            <div>
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>

            {error && (
              <div className="rounded-md bg-rose-50 border border-rose-200 px-3 py-2 text-xs text-rose-700">
                {error}
              </div>
            )}

            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting
                ? 'Authenticating...'
                : mode === 'login'
                  ? 'Sign In'
                  : 'Create Organization'}
            </Button>
          </form>
        </Card>

        <Card className="p-6 bg-slate-900 border-slate-800 text-slate-100 space-y-4">
          <div>
            <Badge tone="success">1-Click Seeded Demo</Badge>
            <h2 className="mt-2 text-base font-semibold text-white">
              Test Cross-Tenant Isolation & RBAC
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              Click any seeded persona below (password <code className="text-slate-200">Password123!</code>)
              to test multi-step approvals, optimistic locking, and PostgreSQL RLS isolation between
              Acme Corp and Globex Inc.
            </p>
          </div>

          <div className="space-y-2">
            {DEMO_PERSONAS.map((persona) => (
              <button
                key={persona.email}
                type="button"
                disabled={submitting}
                onClick={() => {
                  setSubmitting(true);
                  void loginWithCredentials(persona.email, 'Password123!')
                    .catch((err) =>
                      setError(err instanceof ApiError ? err.message : 'Demo login failed'),
                    )
                    .finally(() => setSubmitting(false));
                }}
                className="w-full flex items-center justify-between rounded-lg border border-slate-700 bg-slate-950/60 px-3 py-2.5 text-left hover:border-emerald-500 transition-colors cursor-pointer"
              >
                <div>
                  <div className="text-xs font-medium text-white">{persona.label}</div>
                  <div className="text-[11px] text-slate-400">{persona.email}</div>
                </div>
                <span className="text-[11px] font-medium text-emerald-400">{persona.role}</span>
              </button>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}
