import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { closeAllDbPools, getMigratorDb } from './client';

const currentDir = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = resolve(currentDir, '../drizzle');

export async function runMigrations(): Promise<void> {
  const db = getMigratorDb();
  await migrate(db, { migrationsFolder });
}

const isDirectExecution = process.argv[1] === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  runMigrations()
    .then(async () => {
      console.log('Migrations applied successfully.');
      await closeAllDbPools();
    })
    .catch(async (err) => {
      console.error('Migration failed:', err);
      await closeAllDbPools();
      process.exit(1);
    });
}
