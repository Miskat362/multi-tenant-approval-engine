-- 1. Create non-superuser, non-BYPASSRLS runtime role without a hardcoded password.
--    0003_roles_and_passwords.sql sets its password from APP_RUNTIME_PASSWORD.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    CREATE ROLE app_runtime LOGIN
      NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;
--> statement-breakpoint

-- 2. Grant least-privilege table permissions to app_runtime
GRANT USAGE ON SCHEMA public TO app_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  users,
  organizations,
  roles,
  role_permissions,
  tenant_memberships,
  approval_policies,
  approval_requests,
  approval_steps,
  outbox_events,
  webhook_endpoints,
  webhook_deliveries
TO app_runtime;
--> statement-breakpoint

-- 3. Enforce append-only immutability on audit_logs
REVOKE ALL ON TABLE audit_logs FROM PUBLIC;
--> statement-breakpoint
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs FROM app_runtime;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE audit_logs TO app_runtime;
--> statement-breakpoint

-- 4. Enable + Force Row-Level Security on all tenant-scoped tables (fail-closed)
DO $$
DECLARE
  tbl text;
  tenant_tables text[] := ARRAY[
    'roles',
    'role_permissions',
    'tenant_memberships',
    'approval_policies',
    'approval_requests',
    'approval_steps',
    'audit_logs',
    'outbox_events',
    'webhook_endpoints',
    'webhook_deliveries'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I
       USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)
       WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      tbl
    );
  END LOOP;
END
$$;
--> statement-breakpoint

-- 5. Narrow SECURITY DEFINER function for cross-tenant outbox relay polling
CREATE OR REPLACE FUNCTION claim_pending_outbox_events(batch_size integer DEFAULT 50)
RETURNS SETOF outbox_events
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH claimed AS (
    SELECT id
    FROM outbox_events
    WHERE status = 'PENDING'
      AND next_attempt_at <= NOW()
    ORDER BY created_at ASC
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  )
  UPDATE outbox_events o
  SET status = 'ENQUEUED'
  FROM claimed
  WHERE o.id = claimed.id
  RETURNING o.*;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION claim_pending_outbox_events(integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION claim_pending_outbox_events(integer) TO app_runtime;
