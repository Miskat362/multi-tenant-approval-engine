-- Phase 2: Tenant-safe composite foreign keys and least-privilege user credentials.

-- 1. Add composite uniqueness targets so tenant-scoped foreign keys can include tenant_id.
ALTER TABLE "roles" ADD CONSTRAINT "roles_tenant_id_id_key" UNIQUE ("tenant_id", "id");
--> statement-breakpoint
ALTER TABLE "approval_policies" ADD CONSTRAINT "approval_policies_tenant_id_id_key" UNIQUE ("tenant_id", "id");
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_tenant_id_id_key" UNIQUE ("tenant_id", "id");
--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_tenant_id_id_key" UNIQUE ("tenant_id", "id");
--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_tenant_id_id_key" UNIQUE ("tenant_id", "id");
--> statement-breakpoint

-- 2. Drop old single-column foreign keys that bypassed tenant boundaries.
ALTER TABLE "role_permissions" DROP CONSTRAINT "role_permissions_role_id_roles_id_fk";
--> statement-breakpoint
ALTER TABLE "tenant_memberships" DROP CONSTRAINT "tenant_memberships_role_id_roles_id_fk";
--> statement-breakpoint
ALTER TABLE "approval_steps" DROP CONSTRAINT "approval_steps_request_id_approval_requests_id_fk";
--> statement-breakpoint
ALTER TABLE "approval_steps" DROP CONSTRAINT "approval_steps_required_role_id_roles_id_fk";
--> statement-breakpoint
ALTER TABLE "approval_requests" DROP CONSTRAINT "approval_requests_policy_id_approval_policies_id_fk";
--> statement-breakpoint
ALTER TABLE "webhook_deliveries" DROP CONSTRAINT "webhook_deliveries_outbox_event_id_outbox_events_id_fk";
--> statement-breakpoint
ALTER TABLE "webhook_deliveries" DROP CONSTRAINT "webhook_deliveries_endpoint_id_webhook_endpoints_id_fk";
--> statement-breakpoint

-- 3. Recreate tenant-scoped foreign keys as composite (tenant_id, id) references.
ALTER TABLE "role_permissions"
  ADD CONSTRAINT "role_permissions_tenant_role_fk"
  FOREIGN KEY ("tenant_id", "role_id")
  REFERENCES "roles" ("tenant_id", "id")
  MATCH SIMPLE ON DELETE CASCADE ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "tenant_memberships"
  ADD CONSTRAINT "tenant_memberships_tenant_role_fk"
  FOREIGN KEY ("tenant_id", "role_id")
  REFERENCES "roles" ("tenant_id", "id")
  MATCH SIMPLE ON DELETE RESTRICT ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "approval_steps"
  ADD CONSTRAINT "approval_steps_tenant_request_fk"
  FOREIGN KEY ("tenant_id", "request_id")
  REFERENCES "approval_requests" ("tenant_id", "id")
  MATCH SIMPLE ON DELETE CASCADE ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "approval_steps"
  ADD CONSTRAINT "approval_steps_tenant_required_role_fk"
  FOREIGN KEY ("tenant_id", "required_role_id")
  REFERENCES "roles" ("tenant_id", "id")
  MATCH SIMPLE ON DELETE RESTRICT ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "approval_requests"
  ADD CONSTRAINT "approval_requests_tenant_policy_fk"
  FOREIGN KEY ("tenant_id", "policy_id")
  REFERENCES "approval_policies" ("tenant_id", "id")
  MATCH SIMPLE ON DELETE SET NULL ("policy_id") ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "webhook_deliveries"
  ADD CONSTRAINT "webhook_deliveries_tenant_outbox_fk"
  FOREIGN KEY ("tenant_id", "outbox_event_id")
  REFERENCES "outbox_events" ("tenant_id", "id")
  MATCH SIMPLE ON DELETE CASCADE ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "webhook_deliveries"
  ADD CONSTRAINT "webhook_deliveries_tenant_endpoint_fk"
  FOREIGN KEY ("tenant_id", "endpoint_id")
  REFERENCES "webhook_endpoints" ("tenant_id", "id")
  MATCH SIMPLE ON DELETE CASCADE ON UPDATE NO ACTION;
--> statement-breakpoint

-- 4. Protect users.password_hash from direct runtime reads.
GRANT USAGE, CREATE ON SCHEMA public TO app_migrator;
--> statement-breakpoint
GRANT SELECT (id, email, password_hash, full_name) ON TABLE users TO app_migrator;
--> statement-breakpoint
REVOKE SELECT ON TABLE users FROM app_runtime;
--> statement-breakpoint
GRANT SELECT (id, email, full_name, created_at) ON TABLE users TO app_runtime;
--> statement-breakpoint

-- 5. Narrow SECURITY DEFINER credential lookup owned by app_migrator.
CREATE OR REPLACE FUNCTION get_user_credentials_by_email(p_email text)
RETURNS TABLE (
  id uuid,
  password_hash text,
  full_name text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT u.id, u.password_hash, u.full_name
  FROM users u
  WHERE u.email = p_email
  LIMIT 1;
$$;
--> statement-breakpoint
ALTER FUNCTION get_user_credentials_by_email(text) OWNER TO app_migrator;
--> statement-breakpoint
REVOKE ALL ON FUNCTION get_user_credentials_by_email(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION get_user_credentials_by_email(text) TO app_runtime;
