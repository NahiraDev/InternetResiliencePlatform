-- IRP hosted API: read-only production verification (issue #411).
--
-- Safe to run at any time, from any environment, by an operator or by CI. It writes nothing: the DDL
-- probe runs inside an explicit transaction that is always rolled back. It selects no secret: no password
-- hashes, no connection strings, no row contents. Output is versions, counts, identifiers and booleans.
--
-- Run it as the provisioning/admin role (it reads pg_roles and public._prisma_migrations, both of which
-- are deliberately hidden from irp_runtime):
--
--   psql "$ADMIN_DATABASE_URL" -v expected_migration_count=12 -f infra/postgres/verify.sql
--
-- Expected values with no repository change of their own are reported as NOTICE/PASS. Any failed assertion
-- raises and, with \set ON_ERROR_STOP on, exits non-zero so a pipeline can gate a deploy on it.

\set ON_ERROR_STOP on

-- -v ci_no_tls=1 skips ONLY the TLS check, for a disposable CI server without TLS. The role, access-model
-- and DDL checks still run. Never use it against production or staging.
\if :{?ci_no_tls}
  SELECT set_config('irp.skip_tls_check', 'true', false) \gset _
\else
  SELECT set_config('irp.skip_tls_check', 'false', false) \gset _
\endif

-- psql does not interpolate variables inside dollar-quoted bodies, so the expected migration count is
-- handed to the PL/pgSQL blocks through a custom GUC instead.
\if :{?expected_migration_count}
  SELECT set_config('irp.expected_migrations', :'expected_migration_count', false) \gset _
\else
  SELECT set_config('irp.expected_migrations', '', false) \gset _
\endif

-- -v ci_rehearsal=1 skips the checks that need a TLS-forcing server and a provisioned irp_runtime role
-- (checks 1, 2 and 5). It exists so CI can rehearse a restore against an ephemeral container; production
-- and staging runs must NEVER use it, because TLS and least privilege are the point of those checks.
\if :{?ci_rehearsal}
  SELECT set_config('irp.skip_environment_checks', 'true', false) \gset _
\else
  SELECT set_config('irp.skip_environment_checks', 'false', false) \gset _
\endif

-- 1. The connection itself must be encrypted: issue #411 requires sslmode=verify-full against the
--    managed CA (DATABASE_CA_CERT for the API, sslrootcert for ad-hoc psql).
DO $$
DECLARE rec record;
BEGIN
  IF current_setting('irp.skip_environment_checks', true) = 'true' THEN
    RAISE NOTICE 'SKIP: TLS check (ci_rehearsal=1; never use this flag against production or staging)';
    RETURN;
  END IF;
  IF current_setting('irp.skip_tls_check', true) = 'true' THEN
    RAISE NOTICE 'SKIP: TLS check (ci_no_tls=1; never use this flag against production or staging)';
    RETURN;
  END IF;
  SELECT * INTO rec FROM pg_stat_ssl WHERE pid = pg_backend_pid();
  IF rec IS NULL OR NOT rec.ssl THEN
    RAISE EXCEPTION 'FAIL: this session is not TLS-encrypted (issue #411 requires sslmode=verify-full)';
  END IF;
  IF rec.version NOT IN ('TLSv1.2', 'TLSv1.3') THEN
    RAISE EXCEPTION 'FAIL: unexpected TLS version %', rec.version;
  END IF;
  RAISE NOTICE 'PASS: TLS % / cipher %', rec.version, rec.cipher;
END $$;

-- 2. Role model: irp_runtime must exist, be non-privileged, able to log in, and capped.
DO $$
DECLARE rec record;
BEGIN
  IF current_setting('irp.skip_environment_checks', true) = 'true' THEN
    RAISE NOTICE 'SKIP: role check (ci_rehearsal=1)';
    RETURN;
  END IF;
  SELECT * INTO rec FROM pg_roles WHERE rolname = 'irp_runtime';
  IF rec IS NULL THEN
    RAISE EXCEPTION 'FAIL: role irp_runtime is missing; apply infra/postgres/roles.sql';
  END IF;
  IF rec.rolsuper OR rec.rolcreaterole OR rec.rolcreatedb OR rec.rolbypassrls THEN
    RAISE EXCEPTION 'FAIL: irp_runtime carries privileged attributes (super=%, createrole=%, createdb=%, bypassrls=%)',
      rec.rolsuper, rec.rolcreaterole, rec.rolcreatedb, rec.rolbypassrls;
  END IF;
  IF NOT rec.rolcanlogin THEN RAISE EXCEPTION 'FAIL: irp_runtime cannot log in'; END IF;
  IF rec.rolconnlimit <= 0 THEN
    RAISE WARNING 'WARN: irp_runtime has no connection limit (%); set it to bound the API pool', rec.rolconnlimit;
  END IF;
  IF rec.rolpassword IS NULL THEN
    RAISE EXCEPTION 'FAIL: irp_runtime has no password set (value never read or printed here)';
  END IF;
  IF rec.rolvaliduntil IS NOT NULL AND rec.rolvaliduntil < now() THEN
    RAISE EXCEPTION 'FAIL: irp_runtime credentials expired on %', rec.rolvaliduntil;
  END IF;
  RAISE NOTICE 'PASS: irp_runtime is least-privilege (connection limit %; role settings: %)',
    rec.rolconnlimit,
    coalesce((SELECT array_to_string(s.setconfig, ', ') FROM pg_db_role_setting s
               JOIN pg_roles r ON r.oid = s.setrole WHERE r.rolname = 'irp_runtime'), '(none)');
END $$;

-- 3. Schema currency: the migration history must be complete and free of failed entries.
DO $$
DECLARE total bigint; broken bigint; expected text;
BEGIN
  IF to_regclass('public."_prisma_migrations"') IS NULL THEN
    RAISE EXCEPTION 'FAIL: public._prisma_migrations is missing; run prisma migrate deploy';
  END IF;
  SELECT count(*) INTO total FROM public."_prisma_migrations"
   WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
  SELECT count(*) INTO broken FROM public."_prisma_migrations"
   WHERE rolled_back_at IS NOT NULL OR finished_at IS NULL;
  IF broken > 0 THEN
    RAISE EXCEPTION 'FAIL: % migration row(s) failed or were rolled back; the schema is not deployable', broken;
  END IF;
  expected := current_setting('irp.expected_migrations', true);
  IF expected IS NOT NULL AND expected <> '' AND total <> expected::bigint THEN
    RAISE EXCEPTION 'FAIL: % migration(s) applied but the repository declares %; deploy the missing migration(s)',
      total, expected;
  END IF;
  RAISE NOTICE 'PASS: % applied migrations, 0 failed/rolled back', total;
END $$;

-- 4. Access model per table. IRP reaches tables through the DML grants from runtime-grants.sql; RLS is
--    defence in depth for the managed provider's other roles (PostgREST/anonymous). Two states are fatal:
--    a table the application role cannot reach at all, and a table with RLS but no irp_runtime policy,
--    which silently returns zero rows to the API. A table without RLS is a warning, not a failure.
DO $$
DECLARE rec record; unreachable int := 0; rls_without_policy int := 0; no_rls int := 0; tables_total int := 0;
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'irp_runtime') THEN
    RAISE WARNING 'WARN: role irp_runtime does not exist here; skipping the access-model audit';
    RETURN;
  END IF;
  FOR rec IN
    SELECT c.relname,
           c.relrowsecurity,
           (SELECT count(*) FROM pg_policies p
             WHERE p.schemaname = 'public' AND p.tablename = c.relname
               AND p.permissive = 'PERMISSIVE'
               AND (p.roles::text[] && ARRAY['irp_runtime','public']::text[])) AS runtime_policies,
           has_table_privilege('irp_runtime', c.oid, 'SELECT') AS can_select
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> '_prisma_migrations'
     ORDER BY c.relname
  LOOP
    tables_total := tables_total + 1;
    IF NOT rec.can_select AND rec.runtime_policies = 0 THEN
      unreachable := unreachable + 1;
      RAISE WARNING 'FAIL-detail: table % is unreachable for irp_runtime (no SELECT grant, no policy)', rec.relname;
    END IF;
    IF rec.relrowsecurity AND rec.runtime_policies = 0 THEN
      rls_without_policy := rls_without_policy + 1;
      RAISE WARNING 'FAIL-detail: table % has RLS but no irp_runtime policy; the API reads zero rows', rec.relname;
    END IF;
    IF NOT rec.relrowsecurity THEN
      no_rls := no_rls + 1;
      RAISE WARNING 'WARN: table % has no ROW LEVEL SECURITY (grant-only isolation; run the provider security advisor)', rec.relname;
    END IF;
  END LOOP;
  IF unreachable > 0 OR rls_without_policy > 0 THEN
    RAISE EXCEPTION 'FAIL: % table(s) unreachable for irp_runtime and % table(s) with RLS but no runtime policy (of % tables)',
      unreachable, rls_without_policy, tables_total;
  END IF;
  RAISE NOTICE 'PASS: % tables reachable by irp_runtime (% without RLS, reported as advisories)',
    tables_total, no_rls;
END $$;

-- 5. DDL refusal: the runtime role must not be able to change the schema. The probe runs inside an
--    explicit transaction that is always rolled back, so it leaves no object behind even when creating a
--    table succeeds (which would itself be a failure).
BEGIN;
DO $$
DECLARE can_assume boolean := false; created boolean := false;
BEGIN
  IF current_setting('irp.skip_environment_checks', true) = 'true' THEN
    RAISE NOTICE 'SKIP: DDL refusal probe (ci_rehearsal=1)';
    RETURN;
  END IF;
  -- 'MEMBER' is also true for an ADMIN-only grant, which cannot SET ROLE; PostgreSQL 16 added 'SET'.
  SELECT (current_user = 'irp_runtime')
         OR pg_has_role('irp_runtime',
              CASE WHEN current_setting('server_version_num')::int >= 160000 THEN 'SET' ELSE 'MEMBER' END)
    INTO can_assume;
  IF NOT can_assume THEN
    RAISE EXCEPTION 'FAIL: cannot SET ROLE irp_runtime from %, so DDL refusal is unproven; re-apply infra/postgres/roles.sql', current_user;
  END IF;
  -- Outside the handler below: a failed SET ROLE must never count as a refused CREATE TABLE.
  EXECUTE 'SET LOCAL ROLE irp_runtime';
  BEGIN
    EXECUTE 'CREATE TABLE public.irp_privilege_probe (id integer)';
    created := true;
  EXCEPTION WHEN insufficient_privilege THEN
    NULL; -- expected: the runtime role cannot create objects
  END;
  IF created THEN RAISE EXCEPTION 'FAIL: irp_runtime was able to execute DDL'; END IF;
  EXECUTE 'RESET ROLE';
  RAISE NOTICE 'PASS: irp_runtime is denied DDL';
END $$;
ROLLBACK;

-- 6. Pool budget: how much of the role's connection allowance the application is using right now.
--    Budget rule: warm API instances x IRP_DB_POOL_MAX <= irp_runtime CONNECTION LIMIT <= max_connections.
SELECT count(*) FILTER (WHERE a.usename = 'irp_runtime')          AS irp_runtime_backends,
       count(*) FILTER (WHERE a.usename = 'irp_runtime'
                        AND a.state = 'idle in transaction')      AS idle_in_transaction,
       (SELECT rolconnlimit FROM pg_roles WHERE rolname = 'irp_runtime') AS runtime_connection_limit,
       (SELECT setting::int FROM pg_settings WHERE name = 'max_connections') AS server_max_connections,
       (SELECT count(*) FROM pg_stat_ssl j JOIN pg_stat_activity a ON a.pid = j.pid
         WHERE a.usename = 'irp_runtime' AND NOT j.ssl)           AS unencrypted_runtime_backends
  FROM pg_stat_activity a;

-- 7. Server version (informational evidence for the runbook; never a credential).
SELECT current_setting('server_version') AS server_version,
       version()                         AS server_full_version;
