-- Migration 031: background jobs every five minutes (Stage 1, Part A)
--
-- Supabase Cron (pg_cron) calls the two worker routes. Vercel's free plan runs a job once a day at most.
-- Nothing is sent until the owner stores both values in Supabase Vault (never in a migration or in Git):
--   select vault.create_secret('https://<your domain>', 'worker_base_url');
--   select vault.create_secret('<the SYNC_WORKER_SECRET of the app>', 'worker_bearer');
--
-- Why the `http` extension and not pg_net: pg_net grants every database role full rights on its request queue
-- (net.http_request_queue), and the owner cannot revoke them. Any app role, the Copilot's included, could then
-- send requests to any address and read this bearer while it is queued. `http` queues nothing, and a failed call
-- shows as a failed run.
--
-- Hosted Supabase always installs `http` in schema `extensions`, whatever schema is asked for, and its functions belong
-- to supabase_admin with EXECUTE for PUBLIC. Only that owner can revoke it: REVOKE as `postgres` reports success and
-- changes nothing. `postgres` does own the schema, so the lock is USAGE on `extensions`, which the API roles had
-- (and dashboard_user, which cannot log in). Nothing runs as them that needs it: app.verify_access_token calls
-- extensions.hmac as its owner.
-- Rollback: select cron.unschedule(jobname) from cron.job where jobname like 'oms-%'; drop schema jobs cascade;
--   drop extension http; grant usage on schema extensions to anon, authenticated, service_role;

SET lock_timeout = '10s';

CREATE SCHEMA jobs;
REVOKE ALL ON SCHEMA jobs FROM PUBLIC;
COMMENT ON SCHEMA jobs IS 'Owner-only: what the scheduled jobs call. Never grant USAGE to an app role.';

CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS http WITH SCHEMA extensions;

REVOKE ALL ON SCHEMA extensions FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON SCHEMA extensions IS 'Holds http, which every role may execute: never grant USAGE to an API or app role.';
-- Second barrier, where the functions belong to `postgres`. On Supabase they do not, and this changes nothing.
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT d.objid::regprocedure FROM pg_catalog.pg_depend d
    JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid AND d.refclassid = 'pg_catalog.pg_extension'::regclass
    WHERE e.extname = 'http' AND d.deptype = 'e' AND d.classid = 'pg_catalog.pg_proc'::regclass
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime, audit_writer, sync_worker,
         sync_runner, ledger_writer, tenant_provisioner, ai_login, ai_readonly, ai_view_owner', f);
  END LOOP;
END $$;

-- Calls one worker route and returns the HTTP status, or null while the two secrets are not stored.
CREATE FUNCTION jobs.invoke_worker(p_path text)
RETURNS integer
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  v_base text;
  v_bearer text;
  v_status integer;
  v_type text;
BEGIN
  IF p_path IS NULL OR p_path NOT IN ('/api/sync/worker', '/api/notifications/worker') THEN
    RAISE EXCEPTION 'unknown worker path' USING ERRCODE = '22023';
  END IF;
  SELECT s.decrypted_secret INTO v_base FROM vault.decrypted_secrets s WHERE s.name = 'worker_base_url';
  SELECT s.decrypted_secret INTO v_bearer FROM vault.decrypted_secrets s WHERE s.name = 'worker_bearer';
  IF v_base IS NULL AND v_bearer IS NULL THEN
    RETURN NULL;  -- not set up yet (every local database)
  END IF;
  -- The bearer must only ever travel over TLS to a plain origin.
  IF v_base IS NULL OR v_base !~ '^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?$' THEN
    RAISE EXCEPTION 'worker_base_url must be an https origin without a path or a trailing slash';
  END IF;
  IF v_bearer IS NULL OR pg_catalog.length(v_bearer) < 32 THEN
    RAISE EXCEPTION 'worker_bearer is missing or too short';
  END IF;

  PERFORM extensions.http_set_curlopt('CURLOPT_CONNECTTIMEOUT_MS', '10000');
  PERFORM extensions.http_set_curlopt('CURLOPT_TIMEOUT_MS', '60000');
  SELECT r.status, r.content_type INTO v_status, v_type
  FROM extensions.http((
    'POST', v_base || p_path,
    ARRAY[extensions.http_header('authorization', 'Bearer ' || v_bearer)],
    'application/json', '{}'
  )::extensions.http_request) r;
  -- Raised so that the run counts as failed in cron.job_run_details.
  IF v_status IS DISTINCT FROM 200 THEN
    RAISE EXCEPTION 'worker % answered with status %', p_path, v_status;
  END IF;
  -- Redirects are followed: a login page in front of the app also answers 200, but not with JSON.
  IF v_type IS NULL OR v_type NOT ILIKE 'application/json%' THEN
    RAISE EXCEPTION 'worker % did not answer itself: check that worker_base_url is the final public domain', p_path;
  END IF;
  RETURN v_status;
END;
$function$;
REVOKE ALL ON FUNCTION jobs.invoke_worker(text) FROM PUBLIC;

-- Two minutes apart, so both never start in the same moment on the small database.
SELECT cron.schedule('oms-sync-worker', '*/5 * * * *', $$select jobs.invoke_worker('/api/sync/worker')$$);
SELECT cron.schedule('oms-notification-worker', '2-59/5 * * * *', $$select jobs.invoke_worker('/api/notifications/worker')$$);
-- Ends and logs idle logins whose browser never came back.
SELECT cron.schedule('oms-idle-sessions', '9-59/15 * * * *', $$select app.session_sweep_idle()$$);
SELECT cron.schedule('oms-cron-history-cleanup', '40 20 * * *', $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);

DO $$
DECLARE
  r text;
  s text;
BEGIN
  IF pg_catalog.to_regprocedure('extensions.http(extensions.http_request)') IS NULL THEN
    RAISE EXCEPTION 'the http extension is installed in another schema: move it first (drop it if nothing uses it)';
  END IF;
  IF NOT has_schema_privilege('postgres', 'extensions', 'USAGE')
     OR NOT has_function_privilege('postgres', 'extensions.http(extensions.http_request)', 'EXECUTE') THEN
    RAISE EXCEPTION 'postgres, which runs the jobs, cannot use http';
  END IF;
  -- Without USAGE on its schema a role cannot call a function, whatever EXECUTE says.
  FOREACH r IN ARRAY ARRAY['public', 'anon', 'authenticated', 'service_role', 'app_login', 'app_runtime', 'audit_writer', 'sync_worker',
                           'sync_runner', 'ledger_writer', 'tenant_provisioner', 'ai_login', 'ai_readonly', 'ai_view_owner']
  LOOP
    FOREACH s IN ARRAY ARRAY['jobs', 'cron', 'extensions'] LOOP
      IF has_schema_privilege(r, s, 'USAGE') THEN
        RAISE EXCEPTION '% can use schema %', r, s;
      END IF;
    END LOOP;
  END LOOP;
  -- service_role is missing here on purpose: Supabase itself lets it read Vault. The Data API does not expose that
  -- schema, so the secret key cannot reach it over the web. Never expose `vault` or add a public function that reads it.
  FOREACH r IN ARRAY ARRAY['app_login', 'app_runtime', 'audit_writer', 'sync_worker', 'sync_runner', 'ledger_writer',
                           'tenant_provisioner', 'ai_login', 'ai_readonly', 'ai_view_owner']
  LOOP
    IF has_schema_privilege(r, 'vault', 'USAGE') THEN
      RAISE EXCEPTION '% can use vault', r;
    END IF;
  END LOOP;
END $$;

RESET lock_timeout;
