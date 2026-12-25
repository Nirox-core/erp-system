-- Migration 031: background jobs every five minutes (Stage 1, Part A)
--
-- Supabase Cron (pg_cron) calls the two worker routes. Vercel's free plan runs a job once a day at most.
-- Nothing is sent until the owner stores both values in Supabase Vault (never in a migration or in Git):
--   select vault.create_secret('https://<your domain>', 'worker_base_url');
--   select vault.create_secret('<the SYNC_WORKER_SECRET of the app>', 'worker_bearer');
--
-- Why the `http` extension and not pg_net: pg_net grants every database role full rights on its request queue
-- (net.http_request_queue), and the owner cannot revoke them. Any app role, the Copilot's included, could then
-- send requests to any address and read this bearer while it is queued. `http` lives in a schema that only the
-- owner can use, and a failed call shows as a failed run.
-- Rollback: select cron.unschedule(jobname) from cron.job where jobname like 'oms-%'; drop schema jobs cascade;

SET lock_timeout = '10s';

CREATE SCHEMA jobs;
REVOKE ALL ON SCHEMA jobs FROM PUBLIC;
COMMENT ON SCHEMA jobs IS 'Owner-only: scheduled jobs and the HTTP client they use. Never grant USAGE to an app role.';

CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS http WITH SCHEMA jobs;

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

  PERFORM jobs.http_set_curlopt('CURLOPT_CONNECTTIMEOUT_MS', '10000');
  PERFORM jobs.http_set_curlopt('CURLOPT_TIMEOUT_MS', '60000');
  SELECT r.status INTO v_status
  FROM jobs.http((
    'POST', v_base || p_path,
    ARRAY[jobs.http_header('authorization', 'Bearer ' || v_bearer)],
    'application/json', '{}'
  )::jobs.http_request) r;
  -- Raised so that the run counts as failed in cron.job_run_details.
  IF v_status IS DISTINCT FROM 200 THEN
    RAISE EXCEPTION 'worker % answered with status %', p_path, v_status;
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
BEGIN
  IF pg_catalog.to_regprocedure('jobs.http(jobs.http_request)') IS NULL THEN
    RAISE EXCEPTION 'the http extension is installed in another schema: move it first (drop it if nothing uses it)';
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'app_login', 'app_runtime', 'audit_writer', 'sync_worker',
                           'sync_runner', 'ledger_writer', 'tenant_provisioner', 'ai_login', 'ai_readonly', 'ai_view_owner']
  LOOP
    IF has_schema_privilege(r, 'jobs', 'USAGE') OR has_schema_privilege(r, 'cron', 'USAGE') THEN
      RAISE EXCEPTION '% can use jobs or cron', r;
    END IF;
  END LOOP;
  -- service_role is missing here on purpose: Supabase itself lets it read Vault. The Data API does not expose that
  -- schema, so the secret key cannot reach it over the web. Never expose `vault` or add a public function that reads it.
  FOREACH r IN ARRAY ARRAY['app_login', 'app_runtime', 'audit_writer', 'sync_worker', 'ai_login', 'ai_readonly']
  LOOP
    IF has_schema_privilege(r, 'vault', 'USAGE') THEN
      RAISE EXCEPTION '% can use vault', r;
    END IF;
  END LOOP;
END $$;

RESET lock_timeout;
