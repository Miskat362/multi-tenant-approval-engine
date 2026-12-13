import type { Metadata } from 'next';
import './globals.css';
import { AuthProvider } from '@/components/auth-provider';
import { AppShell } from '@/components/app-shell';

export const metadata: Metadata = {
  title: 'AegisFlow — Multi-Tenant Approval Engine',
  description:
    'Enterprise B2B expense & procurement workflow engine with PostgreSQL FORCE RLS, dynamic RBAC, optimistic locking, hash-chained audit logs, and transactional outbox webhooks.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <AuthProvider>
          <AppShell>{children}</AppShell>
        </AuthProvider>
      </body>
    </html>
  );
}
