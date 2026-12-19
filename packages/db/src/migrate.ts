import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client } from 'pg';

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, '../drizzle');

export async function runMigrations(): Promise<void> {
  const connectionString = process.env.DATABASE_MIGRATOR_URL ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_MIGRATOR_URL or DATABASE_URL environment variable is required');
  }

  const migratorPassword = process.env.APP_MIGRATOR_PASSWORD;
  const runtimePassword = process.env.APP_RUNTIME_PASSWORD;
  if (!migratorPassword || !runtimePassword) {
    throw new Error(
      'APP_MIGRATOR_PASSWORD and APP_RUNTIME_PASSWORD environment variables are required to provision database roles',
    );
  }

  const client = new Client({ connectionString });
  await client.connect();
  try {
    // Session-scoped settings read by 0003_roles_and_passwords.sql; never persisted in SQL.
    await client.query("SELECT set_config('app.migrator_password', $1, false)", [
      migratorPassword,
    ]);
    await client.query("SELECT set_config('app.runtime_password', $1, false)", [runtimePassword]);
    await migrate(drizzle(client), { migrationsFolder });
  } finally {
    await client.end();
  }
}

const isDirectExecution = process.argv[1] === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  runMigrations()
    .then(() => {
      console.log('Migrations applied successfully.');
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
