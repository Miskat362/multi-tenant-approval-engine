-- Narrow SECURITY DEFINER function for authenticated user tenant discovery
-- Allows /auth/login, /auth/me, and /auth/switch-tenant to list a user's memberships
-- without weakening FORCE ROW LEVEL SECURITY on tenant_memberships.
CREATE OR REPLACE FUNCTION get_user_tenants(p_user_id uuid)
RETURNS TABLE (
  tenant_id uuid,
  organization_name text,
  organization_slug text,
  role_id uuid,
  role_name text,
  department text,
  status text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    o.id AS tenant_id,
    o.name AS organization_name,
    o.slug AS organization_slug,
    r.id AS role_id,
    r.name AS role_name,
    tm.department,
    tm.status
  FROM tenant_memberships tm
  INNER JOIN organizations o ON o.id = tm.tenant_id
  INNER JOIN roles r ON r.id = tm.role_id
  WHERE tm.user_id = p_user_id
  ORDER BY o.name ASC;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION get_user_tenants(uuid) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION get_user_tenants(uuid) TO app_runtime;
