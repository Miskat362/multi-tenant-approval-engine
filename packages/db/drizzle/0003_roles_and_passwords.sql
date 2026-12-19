-- Provision app_migrator and app_runtime idempotently with passwords supplied from env.
-- migrate.ts injects APP_MIGRATOR_PASSWORD / APP_RUNTIME_PASSWORD as session GUCs so
-- credentials never live in migration SQL.
DO $$
DECLARE
  migrator_password text := current_setting('app.migrator_password', true);
  runtime_password text := current_setting('app.runtime_password', true);
BEGIN
  IF migrator_password IS NULL OR migrator_password = '' THEN
    RAISE EXCEPTION 'app.migrator_password session setting is required (APP_MIGRATOR_PASSWORD)';
  END IF;
  IF runtime_password IS NULL OR runtime_password = '' THEN
    RAISE EXCEPTION 'app.runtime_password session setting is required (APP_RUNTIME_PASSWORD)';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_migrator') THEN
    CREATE ROLE app_migrator LOGIN
      NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  EXECUTE format(
    'ALTER ROLE app_migrator WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD %L',
    migrator_password
  );

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    CREATE ROLE app_runtime LOGIN
      NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  EXECUTE format(
    'ALTER ROLE app_runtime WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD %L',
    runtime_password
  );
END
$$;
