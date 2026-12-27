-- IRP hosted API: least-privilege database roles (issue #411).
--
-- One script for every environment (staging and production). It is idempotent, so re-applying it rotates
-- the passwords and re-asserts the limits instead of drifting. Apply it per database with a privileged
-- role (Supabase `postgres`, or your self-hosted superuser):
--
--   psql "$ADMIN_DATABASE_URL" \
--     -v irp_migrator_role=irp_migrator \
--     -v irp_migrator_password="$(...)" \
--     -v irp_runtime_password="$(...)" \
--     -f infra/postgres/roles.sql
--
-- Secrets policy: the passwords arrive as psql variables from the operator's secret store or an
-- interactive shell. Never commit a literal value here, never echo them, never paste this session into
-- an issue, a screenshot or a CI log. Use a DISTINCT password per environment; staging and production
-- must never share a role credential.
--
-- After this script, run `prisma migrate deploy` as the migrator role, then
-- `infra/postgres/runtime-grants.sql`, then `infra/postgres/verify.sql`.

\set ON_ERROR_STOP on

-- Optional overrides. Timeouts are plain interval values, for example
-- -v irp_runtime_statement_timeout=20s.
--
-- irp_migrator_role must be a DEDICATED non-superuser role. The provider's own administrative role
-- (Supabase `postgres`, `supabase_admin`) must not be used as the migrator: rotating its password or
-- capping its connections breaks the managed control plane, and granting the application schema access
-- through a superuser defeats the point of least privilege.
\if :{?irp_migrator_role}
\else
  \set irp_migrator_role irp_migrator
\endif
SELECT set_config('irp.migrator_role', :'irp_migrator_role', false) \gset _
\if :{?irp_runtime_connection_limit}
\else
  \set irp_runtime_connection_limit 20
\endif
\if :{?irp_migrator_connection_limit}
\else
  \set irp_migrator_connection_limit 4
\endif
\if :{?irp_runtime_statement_timeout}
\else
  \set irp_runtime_statement_timeout 15s
\endif
\if :{?irp_runtime_idle_timeout}
\else
  \set irp_runtime_idle_timeout 60s
\endif

-- Fail closed rather than half-provision: a missing password must abort with a non-zero exit code.
\if :{?irp_migrator_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'irp_migrator_password is not set; pass -v irp_migrator_password="$SECRET"'; END $$;
\endif
\if :{?irp_runtime_password}
\else
  DO $$ BEGIN RAISE EXCEPTION 'irp_runtime_password is not set; pass -v irp_runtime_password="$SECRET"'; END $$;
\endif

-- 0. Guard: never mutate a superuser role. On Supabase the administrative accounts (`postgres`,
--    `supabase_admin`) are superusers, so this also refuses the roles an operator might be tempted to pass.
DO $$
DECLARE rec record;
BEGIN
  SELECT * INTO rec FROM pg_roles WHERE rolname = current_setting('irp.migrator_role', true);
  IF rec IS NULL THEN
    NULL; -- created below
  ELSIF rec.rolsuper THEN
    RAISE EXCEPTION 'refusing to provision %: it is a SUPERUSER role. Create a dedicated non-superuser migrator (see infra/postgres/README.md).', current_setting('irp.migrator_role', true);
  ELSIF rec.rolname IN ('postgres','supabase_admin','supabase_auth_admin','supabase_storage_admin') THEN
    RAISE EXCEPTION 'refusing to mutate the provider administrative role %', rec.rolname;
  END IF;
END $$;

-- 1. Create the roles once. CREATE ROLE has no IF NOT EXISTS, so gate it on the catalog.
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L CONNECTION LIMIT %s',
              :'irp_migrator_role', :'irp_migrator_password', :irp_migrator_connection_limit)
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'irp_migrator_role') \gexec

SELECT format('CREATE ROLE irp_runtime LOGIN PASSWORD %L CONNECTION LIMIT %s',
              :'irp_runtime_password', :irp_runtime_connection_limit)
 WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'irp_runtime') \gexec

-- 2. Re-assert the properties on every apply (rotation + privilege floor).
SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L CONNECTION LIMIT %s NOCREATEDB NOCREATEROLE',
              :'irp_migrator_role', :'irp_migrator_password', :irp_migrator_connection_limit) \gexec
SELECT format('ALTER ROLE %I SET statement_timeout = %L', :'irp_migrator_role', :'irp_runtime_statement_timeout') \gexec

ALTER ROLE irp_runtime WITH NOCREATEDB NOCREATEROLE NOINHERIT;

-- SUPERUSER, REPLICATION and BYPASSRLS can only be changed by a superuser, which a managed
-- provider's admin is not: naming them in ALTER ROLE aborts there even when nothing changes.
-- New roles do not have them; assert that instead and fail closed.
DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(rolname, ', ') INTO bad
    FROM pg_roles
   WHERE rolname IN ('irp_runtime', current_setting('irp.migrator_role'))
     AND (rolsuper OR rolreplication OR rolbypassrls);
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION 'role(s) % have SUPERUSER, REPLICATION or BYPASSRLS; remove it with a superuser', bad;
  END IF;
END $$;
ALTER ROLE irp_runtime WITH CONNECTION LIMIT :irp_runtime_connection_limit;

-- The runtime role must fail fast instead of holding a pooled connection through a lock or an idle
-- transaction. These are role defaults, so they apply even when a transaction-mode pooler (PgBouncer /
-- Supabase `pooler`) resets per-session settings.
ALTER ROLE irp_runtime SET statement_timeout = :'irp_runtime_statement_timeout';
ALTER ROLE irp_runtime SET idle_in_transaction_session_timeout = :'irp_runtime_idle_timeout';
ALTER ROLE irp_runtime SET lock_timeout = '5s';
ALTER ROLE irp_runtime SET application_name = 'irp-api';

-- A managed provider's admin is not a superuser. From PostgreSQL 16 creating a role gives it only
-- ADMIN on that role, so verify.sql could neither read the migrator-owned migration history nor
-- SET ROLE irp_runtime for the DDL probe. Grant exactly those two abilities.
SELECT format('GRANT %I TO CURRENT_USER WITH INHERIT TRUE, SET FALSE', :'irp_migrator_role')
 WHERE current_setting('server_version_num')::int >= 160000
   AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) \gexec
SELECT 'GRANT irp_runtime TO CURRENT_USER WITH INHERIT FALSE, SET TRUE'
 WHERE current_setting('server_version_num')::int >= 160000
   AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) \gexec

-- 3. Schema lockdown: the migrator owns DDL, the runtime role gets USAGE only (granted again, and
--    documented, in runtime-grants.sql so the order of operations stays safe after a restore).
SELECT format('GRANT USAGE, CREATE ON SCHEMA public TO %I', :'irp_migrator_role') \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM irp_runtime;
GRANT USAGE ON SCHEMA public TO irp_runtime;

-- 4. Extensions used by the schema. citext and uuid-ossp are trusted since PostgreSQL 13, so a
--    non-superuser migrator with CREATE on schema public can install them.
CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA public;

-- 5. Safe summary. Reports presence and limits only; never selects rolpassword (the value, not even a
--    hash, must not reach a terminal or a log).
SELECT r.rolname,
       r.rolsuper,
       r.rolcanlogin,
       r.rolconnlimit,
       (r.rolpassword IS NOT NULL)               AS password_is_set,
       r.rolvaliduntil                          AS valid_until
  FROM pg_roles r
 WHERE r.rolname IN ('irp_runtime', :'irp_migrator_role')
 ORDER BY r.rolname;
