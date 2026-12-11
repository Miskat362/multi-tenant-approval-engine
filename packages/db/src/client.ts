import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

export type DbInstance = NodePgDatabase<typeof schema>;
export type DbTransaction = Parameters<Parameters<DbInstance['transaction']>[0]>[0];

export interface DbClientHandle {
  db: DbInstance;
  pool: Pool;
  close: () => Promise<void>;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createDbClient(connectionString: string): DbClientHandle {
  const pool = new Pool({ connectionString });
  const db = drizzle(pool, { schema });
  return {
    db,
    pool,
    close: () => pool.end(),
  };
}

let cachedRuntimeHandle: DbClientHandle | null = null;
let cachedMigratorHandle: DbClientHandle | null = null;

export function getRuntimeDb(): DbInstance {
  if (!cachedRuntimeHandle) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error('DATABASE_URL environment variable is required');
    }
    cachedRuntimeHandle = createDbClient(url);
  }
  return cachedRuntimeHandle.db;
}

export function getMigratorDb(): DbInstance {
  if (!cachedMigratorHandle) {
    const url = process.env.DATABASE_MIGRATOR_URL ?? process.env.DATABASE_URL;
    if (!url) {
      throw new Error('DATABASE_MIGRATOR_URL or DATABASE_URL environment variable is required');
    }
    cachedMigratorHandle = createDbClient(url);
  }
  return cachedMigratorHandle.db;
}

export async function closeAllDbPools(): Promise<void> {
  if (cachedRuntimeHandle) {
    await cachedRuntimeHandle.close();
    cachedRuntimeHandle = null;
  }
  if (cachedMigratorHandle) {
    await cachedMigratorHandle.close();
    cachedMigratorHandle = null;
  }
}

/**
 * Executes a callback inside a PostgreSQL transaction scoped to a single tenant
 * via `SET LOCAL app.current_tenant_id`, enforced by FORCE ROW LEVEL SECURITY.
 */
export async function withTenantTx<T>(
  tenantId: string,
  fn: (tx: DbTransaction) => Promise<T>,
  db: DbInstance = getRuntimeDb(),
): Promise<T> {
  if (!UUID_REGEX.test(tenantId)) {
    throw new Error(`Invalid tenantId UUID: ${tenantId}`);
  }

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`);
    return fn(tx);
  });
}

export interface UserTenantSummary {
  tenantId: string;
  organizationName: string;
  organizationSlug: string;
  roleId: string;
  roleName: string;
  department: string;
  status: 'ACTIVE' | 'SUSPENDED';
}

export async function getUserTenants(
  userId: string,
  db: DbInstance = getRuntimeDb(),
): Promise<UserTenantSummary[]> {
  if (!UUID_REGEX.test(userId)) {
    throw new Error(`Invalid userId UUID: ${userId}`);
  }
  const result = await db.execute<{
    tenant_id: string;
    organization_name: string;
    organization_slug: string;
    role_id: string;
    role_name: string;
    department: string;
    status: 'ACTIVE' | 'SUSPENDED';
  }>(sql`SELECT * FROM get_user_tenants(${userId}::uuid)`);

  return result.rows.map((row) => ({
    tenantId: row.tenant_id,
    organizationName: row.organization_name,
    organizationSlug: row.organization_slug,
    roleId: row.role_id,
    roleName: row.role_name,
    department: row.department,
    status: row.status,
  }));
}
