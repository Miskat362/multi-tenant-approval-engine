'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Activity,
  Building2,
  ClipboardCheck,
  FileText,
  KeyRound,
  LogOut,
  ShieldCheck,
  Users,
  Webhook,
} from 'lucide-react';
import { Badge, Button, Select } from '@/components/ui/primitives';
import { DEMO_PERSONAS, useAuth } from '@/components/auth-provider';
import { cn } from '@/lib/utils';

const NAV_ITEMS = [
  { href: '/', label: 'Overview', icon: Activity },
  { href: '/requests', label: 'Approval Queue', icon: ClipboardCheck },
  { href: '/admin/policies', label: 'Workflow Policies', icon: FileText },
  { href: '/admin/roles', label: 'RBAC Roles', icon: KeyRound },
  { href: '/audit', label: 'Audit Chain', icon: ShieldCheck },
  { href: '/webhooks', label: 'Outbox & Webhooks', icon: Webhook },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const { session, activeMembership, loading, loginWithCredentials, switchTenant, logout } =
    useAuth();
  const pathname = usePathname();
  const [busyPersona, setBusyPersona] = React.useState(false);

  if (pathname === '/login') {
    return <>{children}</>;
  }

  if (loading || !session) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-sm text-slate-600">
        Verifying tenant session...
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col md:flex-row">
      <aside className="w-full md:w-64 border-b md:border-b-0 md:border-r border-slate-200 bg-slate-950 text-slate-100 flex flex-col">
        <div className="px-5 py-5 border-b border-slate-800">
          <div className="flex items-center gap-2 text-sm font-semibold tracking-tight text-white">
            <ShieldCheck className="h-5 w-5 text-emerald-400" />
            <span>AegisFlow Engine</span>
          </div>
          <p className="mt-1 text-xs text-slate-400">Multi-Tenant Approval SaaS</p>
        </div>

        <nav className="flex-1 p-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active =
              item.href === '/' ? pathname === '/' : pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={cn(
                  'flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                  active
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-300 hover:bg-slate-900 hover:text-white',
                )}
              >
                <Icon className="h-4 w-4 text-slate-400" />
                {item.label}
              </Link>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-800 space-y-3 text-xs">
          <div className="rounded-lg bg-slate-900 p-3 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-slate-400">PostgreSQL RLS</span>
              <span className="inline-flex items-center gap-1 text-emerald-400 font-medium">
                ● FORCE ACTIVE
              </span>
            </div>
            <div className="text-slate-300 truncate">{session.user.fullName}</div>
            <div className="text-slate-400 truncate">{session.user.email}</div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start text-slate-300 hover:bg-slate-900 hover:text-white"
            onClick={() => void logout()}
          >
            <LogOut className="h-4 w-4" />
            Sign out
          </Button>
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        <header className="border-b border-slate-200 bg-white px-6 py-3 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Building2 className="h-4 w-4 text-slate-500" />
            <span className="text-xs font-medium text-slate-500 uppercase tracking-wider">
              Active Tenant
            </span>
            <Select
              aria-label="Active Organization"
              className="w-48 h-8 text-xs font-medium"
              value={session.activeTenantId}
              onChange={(e) => void switchTenant(e.target.value)}
            >
              {session.memberships.map((m) => (
                <option key={m.tenantId} value={m.tenantId}>
                  {m.organizationName} ({m.roleName})
                </option>
              ))}
            </Select>
            {activeMembership && (
              <>
                <Badge tone="info">{activeMembership.roleName}</Badge>
                <Badge tone="neutral">{activeMembership.department}</Badge>
              </>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Users className="h-4 w-4 text-slate-400" />
            <span className="text-xs text-slate-500">Demo Persona:</span>
            <Select
              aria-label="Quick Demo Persona Switcher"
              className="w-52 h-8 text-xs"
              disabled={busyPersona}
              value={session.user.email}
              onChange={(e) => {
                const email = e.target.value;
                setBusyPersona(true);
                void loginWithCredentials(email, 'Password123!').finally(() =>
                  setBusyPersona(false),
                );
              }}
            >
              {DEMO_PERSONAS.map((p) => (
                <option key={p.email} value={p.email}>
                  {p.label}
                </option>
              ))}
            </Select>
          </div>
        </header>

        <main className="flex-1 p-6 max-w-7xl w-full mx-auto">{children}</main>
      </div>
    </div>
  );
}
