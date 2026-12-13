'use client';

import * as React from 'react';
import { usePathname, useRouter } from 'next/navigation';
import type { Permission } from '@approval-engine/shared';
import {
  apiFetch,
  setClientToken,
  type SessionResponse,
  type TenantMembershipDto,
} from '@/lib/api';

export interface AuthContextValue {
  session: SessionResponse | null;
  activeMembership: TenantMembershipDto | null;
  loading: boolean;
  hasPermission: (perm: Permission) => boolean;
  refreshSession: () => Promise<void>;
  loginWithCredentials: (email: string, password: string, tenantId?: string) => Promise<void>;
  switchTenant: (tenantId: string) => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = React.createContext<AuthContextValue | null>(null);

export const DEMO_PERSONAS: ReadonlyArray<{
  label: string;
  email: string;
  org: string;
  role: string;
}> = [
  { label: 'Alice Admin (Acme)', email: 'admin@acme.dev', org: 'Acme Corp', role: 'Org Admin' },
  { label: 'Evan Employee (Acme)', email: 'employee@acme.dev', org: 'Acme Corp', role: 'Employee' },
  { label: 'Liam Lead (Acme)', email: 'lead@acme.dev', org: 'Acme Corp', role: 'Team Lead' },
  { label: 'Fiona Finance (Acme)', email: 'finance@acme.dev', org: 'Acme Corp', role: 'Finance' },
  { label: 'Dana Director (Acme)', email: 'director@acme.dev', org: 'Acme Corp', role: 'Director' },
  { label: 'Grace Admin (Globex)', email: 'admin@globex.dev', org: 'Globex Inc', role: 'Org Admin' },
];

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = React.useState<SessionResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const router = useRouter();
  const pathname = usePathname();

  const refreshSession = React.useCallback(async () => {
    try {
      const data = await apiFetch<SessionResponse>('/api/v1/auth/me');
      setSession(data);
    } catch {
      setSession(null);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  React.useEffect(() => {
    if (!loading && !session && pathname !== '/login') {
      router.replace('/login');
    }
  }, [loading, session, pathname, router]);

  const loginWithCredentials = React.useCallback(
    async (email: string, password: string, tenantId?: string) => {
      const data = await apiFetch<SessionResponse>('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password, tenantId }),
      });
      if (data.token) {
        setClientToken(data.token);
      }
      await refreshSession();
      router.push('/');
    },
    [refreshSession, router],
  );

  const switchTenant = React.useCallback(
    async (tenantId: string) => {
      const data = await apiFetch<{ token?: string }>('/api/v1/auth/switch-tenant', {
        method: 'POST',
        body: JSON.stringify({ tenantId }),
      });
      if (data.token) {
        setClientToken(data.token);
      }
      await refreshSession();
      router.refresh();
    },
    [refreshSession, router],
  );

  const logout = React.useCallback(async () => {
    await apiFetch('/api/v1/auth/logout', { method: 'POST' }).catch(() => undefined);
    setClientToken(null);
    setSession(null);
    router.push('/login');
  }, [router]);

  const activeMembership = React.useMemo(() => {
    if (!session) return null;
    return session.memberships.find((m) => m.tenantId === session.activeTenantId) ?? null;
  }, [session]);

  const hasPermission = React.useCallback(
    (perm: Permission) => session?.activePermissions?.includes(perm) ?? false,
    [session],
  );

  return (
    <AuthContext.Provider
      value={{
        session,
        activeMembership,
        loading,
        hasPermission,
        refreshSession,
        loginWithCredentials,
        switchTenant,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = React.useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
}
