-- Migrations 030 / 031: secret key scope, confirmed email, inactivity sign-out, scheduled jobs.
-- Same style as the other suites: DO blocks raise on failure, everything is rolled back.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(7);

GRANT app_login TO postgres;
GRANT service_role TO postgres;
GRANT sync_worker, ai_login TO postgres;

CREATE FUNCTION pg_temp.b64url(p bytea) RETURNS text LANGUAGE sql AS
$$ SELECT translate(replace(encode(p, 'base64'), E'\n', ''), '+/=', '-_') $$;
CREATE FUNCTION pg_temp.mint(p_sub uuid, p_sid uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  v := pg_temp.b64url(convert_to('{"alg":"HS256","typ":"JWT"}', 'UTF8')) || '.' ||
       pg_temp.b64url(convert_to(json_build_object('sub', p_sub, 'session_id', p_sid, 'role', 'authenticated', 'aud', 'authenticated',
         'iat', extract(epoch FROM now())::bigint, 'exp', extract(epoch FROM now())::bigint + 600)::text, 'UTF8'));
  RETURN v || '.' || pg_temp.b64url(extensions.hmac(convert_to(v, 'UTF8'), (SELECT hs256_secret FROM app.auth_jwt_config), 'sha256'));
END $$;

UPDATE app.auth_jwt_config SET hs256_secret = 'stage1-test-secret-stage1-test-secret', issuer = NULL, allowed_algs = ARRAY['HS256'];

INSERT INTO auth.users (id, email, email_confirmed_at, aud, role) VALUES
  ('c2000000-0000-4000-8000-000000000001', 'one@s1.test', now(), 'authenticated', 'authenticated'),
  ('c2000000-0000-4000-8000-000000000002', 'unconfirmed@s1.test', NULL, 'authenticated', 'authenticated');
INSERT INTO auth.sessions (id, user_id, created_at) VALUES
  ('c3000000-0000-4000-8000-000000000001', 'c2000000-0000-4000-8000-000000000001', now()),
  ('c3000000-0000-4000-8000-000000000002', 'c2000000-0000-4000-8000-000000000002', now()),
  ('c3000000-0000-4000-8000-000000000003', 'c2000000-0000-4000-8000-000000000001', now() - interval '30 days'),
  ('c3000000-0000-4000-8000-000000000004', 'c2000000-0000-4000-8000-000000000001', NULL);
INSERT INTO public.tenants (id, slug, name, country_code) VALUES
  ('c1000000-0000-4000-8000-000000000001', 's1-first', 'S1 First', 'IN'),
  ('c1000000-0000-4000-8000-000000000002', 's1-second', 'S1 Second', 'IN'),
  ('c1000000-0000-4000-8000-000000000003', 's1-foreign', 'S1 Foreign', 'IN');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
SELECT t.id, u.id, 'tenant_admin' FROM public.users u, public.tenants t
WHERE u.auth_user_id = 'c2000000-0000-4000-8000-000000000001' AND t.slug IN ('s1-first', 's1-second');

SELECT set_config('t.one', pg_temp.mint('c2000000-0000-4000-8000-000000000001', 'c3000000-0000-4000-8000-000000000001'), true),
       set_config('t.unconfirmed', pg_temp.mint('c2000000-0000-4000-8000-000000000002', 'c3000000-0000-4000-8000-000000000002'), true),
       set_config('t.old', pg_temp.mint('c2000000-0000-4000-8000-000000000001', 'c3000000-0000-4000-8000-000000000003'), true),
       set_config('t.nostart', pg_temp.mint('c2000000-0000-4000-8000-000000000001', 'c3000000-0000-4000-8000-000000000004'), true);

-- ---------------------------------------------------------------------------
-- 1. Secret key: no business data, Storage still works
-- ---------------------------------------------------------------------------
CREATE TABLE public.s1_future (id integer);  -- default privileges of later migrations
SET LOCAL ROLE service_role;
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.oid::regclass AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
  LOOP
    BEGIN
      EXECUTE format('SELECT 1 FROM %s LIMIT 1', r.t);
      RAISE EXCEPTION 'FAIL: service_role can read %', r.t;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  BEGIN
    PERFORM app.current_tenant_id();
    RAISE EXCEPTION 'FAIL: service_role can use schema app';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Functions and sequences too. Trigger functions cannot be called.
  FOR r IN SELECT p.oid::regprocedure AS t FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prorettype <> 'trigger'::regtype
             AND has_function_privilege('service_role', p.oid, 'EXECUTE')
  LOOP RAISE EXCEPTION 'FAIL: service_role can call %', r.t; END LOOP;
  FOR r IN SELECT c.relname AS t FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace 
             AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege('service_role', c.oid, 'USAGE, SELECT, UPDATE') ELSE false END
  LOOP RAISE EXCEPTION 'FAIL: service_role can use sequence %', r.t; END LOOP;
  PERFORM 1 FROM storage.objects LIMIT 1;
  PERFORM 1 FROM storage.buckets LIMIT 1;
END $$;
RESET ROLE;
SELECT ok(true, 'secret key reaches Storage only');

-- ---------------------------------------------------------------------------
-- 2. Workspace creation needs a confirmed email
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_login;
DO $$
BEGIN
  PERFORM app.rpc_onboard_tenant(current_setting('t.unconfirmed'), '{"idempotency_key":"c4000000-0000-4000-8000-000000000001"}');
  RAISE EXCEPTION 'FAIL: unconfirmed email could create a workspace';
EXCEPTION WHEN SQLSTATE 'OM095' THEN NULL;
END $$;
RESET ROLE;
SELECT ok(true, 'unconfirmed email cannot create a workspace');

-- ---------------------------------------------------------------------------
-- 3. Inactivity
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_detail text;
  v_tok text;
  v_row record;
  v_rows integer;
BEGIN
  SET LOCAL ROLE app_login;
  -- Fresh session: works, and touching it reports the limit.
  IF app.session_touch(current_setting('t.one')) <> 7200 THEN RAISE EXCEPTION 'FAIL: limit is not two hours'; END IF;
  IF app.session_end_idle(current_setting('t.one'), NULL, '{}') <> 'active' THEN RAISE EXCEPTION 'FAIL: an active session was ended'; END IF;
  IF app.session_end_idle('not.a.jwt', NULL, '{}') <> 'gone' THEN RAISE EXCEPTION 'FAIL: garbage token'; END IF;

  -- Never used since sign-in a month ago, or no known start: idle everywhere, and a touch cannot revive it.
  FOREACH v_tok IN ARRAY ARRAY[current_setting('t.old'), current_setting('t.nostart')] LOOP
    BEGIN
      PERFORM * FROM app.session_bootstrap(v_tok);
      RAISE EXCEPTION 'FAIL: idle session accepted';
    EXCEPTION WHEN invalid_authorization_specification THEN
      GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
      IF v_detail <> 'session_idle' THEN RAISE EXCEPTION 'FAIL: idle not reported, got %', v_detail; END IF;
    END;
    BEGIN
      PERFORM app.session_touch(v_tok);
      RAISE EXCEPTION 'FAIL: idle session revived';
    EXCEPTION WHEN invalid_authorization_specification THEN NULL;
    END;
    BEGIN
      PERFORM app.set_request_context_jwt(v_tok, 'c1000000-0000-4000-8000-000000000001');
      RAISE EXCEPTION 'FAIL: idle session entered a workspace';
    EXCEPTION WHEN invalid_authorization_specification THEN NULL;
    END;
  END LOOP;

  -- The app role cannot write its own activity or change the policy.
  BEGIN
    UPDATE app.session_activity SET last_active_at = now();
    RAISE EXCEPTION 'FAIL: app_login can write activity';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE app.session_policy SET idle_timeout = interval '8 hours';
    RAISE EXCEPTION 'FAIL: app_login can change the limit';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;

  -- 2 h 2 min: past the limit, inside the grace. Requests still pass, the browser may end it.
  UPDATE app.session_activity SET last_active_at = now() - interval '122 minutes' WHERE session_id = 'c3000000-0000-4000-8000-000000000001';
  UPDATE auth.sessions SET created_at = now() - interval '5 hours' WHERE id = 'c3000000-0000-4000-8000-000000000001';
  PERFORM app.verify_access_token(current_setting('t.one'));
  UPDATE app.session_activity SET last_active_at = now() - interval '124 minutes' WHERE session_id = 'c3000000-0000-4000-8000-000000000001';
  BEGIN
    PERFORM app.verify_access_token(current_setting('t.one'));
    RAISE EXCEPTION 'FAIL: still accepted after the grace period';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;

  -- Ended once, audited once, in the workspace asked for; the other device stays signed in.
  SET LOCAL ROLE app_login;
  IF app.session_end_idle(current_setting('t.one'), 'c1000000-0000-4000-8000-000000000002', '{"ip":"203.0.113.9","evil":"x"}') <> 'ended'
     OR app.session_end_idle(current_setting('t.one'), 'c1000000-0000-4000-8000-000000000002', '{}') <> 'gone' THEN
    RAISE EXCEPTION 'FAIL: idle session not ended exactly once';
  END IF;
  -- A foreign workspace id is ignored: the row goes to one of the user's own.
  IF app.session_end_idle(current_setting('t.old'), 'c1000000-0000-4000-8000-000000000003', '{}') <> 'ended' THEN
    RAISE EXCEPTION 'FAIL: old session not ended';
  END IF;
  RESET ROLE;

  SELECT count(*) INTO v_rows FROM public.audit_logs WHERE action = 'auth.logout' AND metadata->>'reason' = 'inactivity'
    AND tenant_id IN ('c1000000-0000-4000-8000-000000000001', 'c1000000-0000-4000-8000-000000000002');
  IF v_rows <> 2 OR EXISTS (SELECT 1 FROM public.audit_logs WHERE tenant_id = 'c1000000-0000-4000-8000-000000000003') THEN
    RAISE EXCEPTION 'FAIL: expected two inactivity rows in own workspaces, got %', v_rows;
  END IF;
  SELECT * INTO STRICT v_row FROM public.audit_logs WHERE tenant_id = 'c1000000-0000-4000-8000-000000000002' AND action = 'auth.logout';
  IF v_row.actor_type <> 'system' OR v_row.metadata->>'ip' <> '203.0.113.9' OR v_row.metadata ? 'evil'
     OR v_row.metadata->>'user_ref' <> (SELECT id::text FROM public.users WHERE auth_user_id = 'c2000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL: unexpected audit row %', v_row.metadata;
  END IF;
  IF EXISTS (SELECT 1 FROM app.session_activity WHERE session_id = 'c3000000-0000-4000-8000-000000000001')
     OR NOT EXISTS (SELECT 1 FROM auth.sessions WHERE id = 'c3000000-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL: wrong rows removed';
  END IF;
END $$;
SELECT ok(true, 'idle sessions end on the server, once, with one audit row');

-- The sweep ends and logs what no browser came back for, and leaves live sessions alone.
DO $$
DECLARE v_before integer; v_ended integer;
BEGIN
  SELECT count(*) INTO v_before FROM public.audit_logs WHERE action = 'auth.logout' AND metadata->>'reason' = 'inactivity';
  v_ended := app.session_sweep_idle();
  IF v_ended < 1 OR EXISTS (SELECT 1 FROM auth.sessions WHERE id = 'c3000000-0000-4000-8000-000000000004')
     OR NOT EXISTS (SELECT 1 FROM auth.sessions WHERE id = 'c3000000-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL: the sweep ended the wrong sessions';
  END IF;
  IF (SELECT count(*) FROM public.audit_logs WHERE action = 'auth.logout' AND metadata->>'reason' = 'inactivity') <> v_before + v_ended THEN
    RAISE EXCEPTION 'FAIL: the sweep did not log every sign-out';
  END IF;
  IF app.session_sweep_idle() <> 0 THEN RAISE EXCEPTION 'FAIL: the sweep is not finished after one run'; END IF;
  IF (SELECT count(*) FROM cron.job WHERE active AND jobname = 'oms-idle-sessions') <> 1 THEN RAISE EXCEPTION 'FAIL: the sweep is not scheduled'; END IF;
  SET LOCAL ROLE app_login;
  BEGIN
    PERFORM app.session_sweep_idle();
    RAISE EXCEPTION 'FAIL: app_login can sweep sessions';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
END $$;
SELECT ok(true, 'forgotten idle sessions are swept and logged');

-- ---------------------------------------------------------------------------
-- 4. Scheduled jobs
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF (SELECT count(*) FROM cron.job WHERE active AND jobname IN ('oms-sync-worker', 'oms-notification-worker') AND schedule LIKE '%/5 * * * *') <> 2 THEN
    RAISE EXCEPTION 'FAIL: worker jobs are not scheduled every five minutes';
  END IF;
  IF jobs.invoke_worker('/api/sync/worker') IS NOT NULL THEN RAISE EXCEPTION 'FAIL: called out without configuration'; END IF;
  BEGIN
    PERFORM jobs.invoke_worker('/api/admin');
    RAISE EXCEPTION 'FAIL: arbitrary path accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  PERFORM vault.create_secret('http://insecure.test', 'worker_base_url');
  PERFORM vault.create_secret(repeat('x', 40), 'worker_bearer');
  BEGIN
    PERFORM jobs.invoke_worker('/api/sync/worker');
    RAISE EXCEPTION 'FAIL: bearer sent without TLS';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'worker_base_url must be%' THEN RAISE; END IF;
  END;
  SET LOCAL ROLE app_login;
  BEGIN
    PERFORM jobs.invoke_worker('/api/sync/worker');
    RAISE EXCEPTION 'FAIL: app_login can use jobs';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
END $$;
SELECT ok(true, 'workers are scheduled and only the owner can call out');

-- `http` sits in `extensions` (as on hosted Supabase) with EXECUTE for PUBLIC. Every role is really tried on every function.
DO $$
DECLARE r text; f record; v_tried integer := 0;
BEGIN
  IF (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'http') IS DISTINCT FROM 'extensions' THEN
    RAISE EXCEPTION 'FAIL: http is not in schema extensions';
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'app_login', 'app_runtime', 'audit_writer', 'sync_worker',
                           'sync_runner', 'ledger_writer', 'tenant_provisioner', 'ai_login', 'ai_readonly', 'ai_view_owner']
  LOOP
    FOR f IN
      SELECT format('SELECT %I.%I(%s)', n.nspname, p.proname,
               (SELECT string_agg(format('NULL::%I.%I', tn.nspname, t.typname), ', ' ORDER BY a.o)
                FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY a(t, o) JOIN pg_type t ON t.oid = a.t JOIN pg_namespace tn ON tn.oid = t.typnamespace)) AS call
      FROM pg_depend d
      JOIN pg_extension e ON e.oid = d.refobjid AND d.refclassid = 'pg_extension'::regclass AND e.extname = 'http'
      JOIN pg_proc p ON p.oid = d.objid AND d.classid = 'pg_proc'::regclass
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE d.deptype = 'e'
    LOOP
      BEGIN
        EXECUTE format('SET LOCAL ROLE %I', r);
        EXECUTE f.call;
        RAISE EXCEPTION 'FAIL: % can run %', r, f.call;
      EXCEPTION WHEN insufficient_privilege THEN  -- the rollback to here also resets the role
        -- "permission denied to set role" has the same code, and would prove nothing.
        IF SQLERRM <> 'permission denied for schema extensions' THEN RAISE; END IF;
        v_tried := v_tried + 1;
      END;
    END LOOP;
  END LOOP;
  IF v_tried < 13 * 10 THEN RAISE EXCEPTION 'FAIL: only % calls were tried', v_tried; END IF;
END $$;
SELECT ok(true, 'no API or app role can run any http function');

-- The names inside a plpgsql body are only looked up when it runs: go as far as a refused connection on this machine.
DO $$
BEGIN
  IF (SELECT count(*) FROM cron.job j WHERE j.jobname LIKE 'oms-%' AND j.active AND j.username = 'postgres') <> 4 THEN RAISE EXCEPTION 'FAIL: not all four jobs run as postgres'; END IF;
  PERFORM vault.update_secret((SELECT id FROM vault.secrets WHERE name = 'worker_base_url'), 'https://127.0.0.1');
  BEGIN
    PERFORM jobs.invoke_worker('/api/sync/worker');
    RAISE EXCEPTION 'FAIL: nothing listens there, but the call succeeded';
  EXCEPTION WHEN internal_error THEN
    IF SQLERRM NOT ILIKE '%connect%' THEN RAISE; END IF;
  END;
END $$;
SELECT ok(true, 'postgres reaches the network through jobs.invoke_worker');

SELECT * FROM finish();
ROLLBACK;
