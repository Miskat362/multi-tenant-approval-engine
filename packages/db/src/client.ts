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
