-- IRP hosted API: runtime grants (issue #411).
--
-- Run this as the migrator/owner role IMMEDIATELY AFTER `prisma migrate deploy` (and after any restore
-- that recreated objects, see docs/guides/production-database.md). It is idempotent: re-applying it after
-- every migration is the supported way to keep a new table reachable by the application.
--
--   psql "$MIGRATOR_DATABASE_URL" -v irp_migrator_role=irp_migrator \
--     -f infra/postgres/runtime-grants.sql
--
-- No secret value appears in this file. The runtime role is DML-only: it gets SELECT/INSERT/UPDATE/DELETE
-- on application tables and never DDL, never CREATE, and never read access to Prisma's migration history.

\set ON_ERROR_STOP on

\if :{?irp_migrator_role}
\else
  \set irp_migrator_role postgres
\endif

-- CONNECT is per-database; use the live database name so the same file works for staging and production.
SELECT format('GRANT CONNECT ON DATABASE %I TO irp_runtime', current_database()) \gexec

GRANT USAGE ON SCHEMA public TO irp_runtime;

-- DML on everything the schema currently has ...
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO irp_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO irp_runtime;

-- ... and on everything the migrator creates later, so a forgotten grant cannot take the API down.
-- (psql does not interpolate inside dollar-quoted strings, so these stay single-line literals.)
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO irp_runtime', :'irp_migrator_role') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO irp_runtime', :'irp_migrator_role') \gexec

-- Migration history and any other owner-only bookkeeping stay owner-only. The API never queries
-- _prisma_migrations; readiness probes application tables over a real connection instead.
SELECT 'REVOKE ALL ON TABLE public."_prisma_migrations" FROM irp_runtime'
 WHERE to_regclass('public."_prisma_migrations"') IS NOT NULL \gexec
SELECT 'REVOKE ALL ON TABLE public."_prisma_migrations" FROM PUBLIC'
 WHERE to_regclass('public."_prisma_migrations"') IS NOT NULL \gexec

-- Safe summary: object counts and the grant booleans only.
SELECT (SELECT count(*) FROM pg_tables WHERE schemaname = 'public')                       AS public_tables,
       (SELECT count(*) FROM information_schema.role_table_grants
         WHERE grantee = 'irp_runtime' AND privilege_type = 'SELECT')                      AS runtime_select_grants,
       (SELECT COALESCE(bool_and(NOT has_table_privilege('irp_runtime', c.oid, 'SELECT')), true)
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = '_prisma_migrations')                  AS migration_history_hidden;
