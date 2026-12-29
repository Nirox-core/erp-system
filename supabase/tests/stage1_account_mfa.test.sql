-- Migration 032: second step in Postgres, single-use recovery codes, attempt limits, reset links, operator reset.
-- Same style as the other suites: DO blocks raise on failure, everything is rolled back.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(6);

GRANT app_login, ai_login, app_runtime, service_role TO postgres;

CREATE FUNCTION pg_temp.b64url(p bytea) RETURNS text LANGUAGE sql AS
$$ SELECT translate(replace(encode(p, 'base64'), E'\n', ''), '+/=', '-_') $$;
CREATE FUNCTION pg_temp.mint(p_n integer, p_aal text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE v text;
BEGIN
  v := pg_temp.b64url(convert_to('{"alg":"HS256","typ":"JWT"}', 'UTF8')) || '.' ||
       pg_temp.b64url(convert_to(json_build_object('sub', 'e2000000-0000-4000-8000-00000000000' || p_n, 'session_id', 'e3000000-0000-4000-8000-00000000000' || p_n,
         'role', 'authenticated', 'aud', 'authenticated', 'aal', p_aal,
         'iat', extract(epoch FROM now())::bigint, 'exp', extract(epoch FROM now())::bigint + 600)::text, 'UTF8'));
  RETURN v || '.' || pg_temp.b64url(extensions.hmac(convert_to(v, 'UTF8'), (SELECT hs256_secret FROM app.auth_jwt_config), 'sha256'));
END $$;
-- Runs a statement as `p_role` and undoes it. Returns 'ok', or SQLSTATE and DETAIL.
CREATE FUNCTION pg_temp.try(p_role text, p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_detail text;
BEGIN
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  EXECUTE p_sql;
  RAISE EXCEPTION 'undo' USING ERRCODE = 'T0000';
EXCEPTION
  WHEN SQLSTATE 'T0000' THEN RETURN 'ok';
  WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    RETURN trim(SQLSTATE || ' ' || coalesce(v_detail, ''));
END $$;
CREATE FUNCTION pg_temp.expect(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % gave "%", expected "%"', p_what, p_got, p_want; END IF;
END $$;
-- Enter a workspace with user n's token.
CREATE FUNCTION pg_temp.enter(p_n integer, p_aal text, p_role text DEFAULT 'app_login') RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.try(p_role, format('SELECT app.set_request_context_jwt(%L, ''e1000000-0000-4000-8000-000000000001'')', pg_temp.mint(p_n, p_aal)));
$$;

UPDATE app.auth_jwt_config SET hs256_secret = 'stage1c-test-secret-stage1c-test-secret', issuer = NULL, allowed_algs = ARRAY['HS256'];

-- 1 owner, 2 viewer, 3 platform admin without a workspace, 4 owner with an emailed-link session, 5 viewer with one
INSERT INTO auth.users (id, email, email_confirmed_at, aud, role)
SELECT ('e2000000-0000-4000-8000-00000000000' || n)::uuid, 'u' || n || '@s1c.test', now(), 'authenticated', 'authenticated' FROM generate_series(1, 5) n;
INSERT INTO auth.sessions (id, user_id, created_at, aal)
SELECT ('e3000000-0000-4000-8000-00000000000' || n)::uuid, ('e2000000-0000-4000-8000-00000000000' || n)::uuid, now(), 'aal1' FROM generate_series(1, 5) n;
INSERT INTO auth.mfa_amr_claims (id, session_id, created_at, updated_at, authentication_method)
SELECT gen_random_uuid(), ('e3000000-0000-4000-8000-00000000000' || n)::uuid, now(), now(), CASE WHEN n >= 4 THEN 'otp' ELSE 'password' END FROM generate_series(1, 5) n;
INSERT INTO public.tenants (id, slug, name, country_code) VALUES ('e1000000-0000-4000-8000-000000000001', 's1c', 'S1C', 'IN');
-- A membership made by the running transaction itself does not require the second step yet. A savepoint gives these rows
-- another transaction id, so they count as existing ones.
SAVEPOINT members;
INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
SELECT 'e1000000-0000-4000-8000-000000000001', u.id, (CASE WHEN u.email IN ('u1@s1c.test', 'u4@s1c.test') THEN 'tenant_admin' ELSE 'viewer' END)::public.tenant_membership_role
FROM public.users u WHERE u.email IN ('u1@s1c.test', 'u2@s1c.test', 'u4@s1c.test', 'u5@s1c.test');
RELEASE SAVEPOINT members;
INSERT INTO public.platform_admins (user_id) SELECT id FROM public.users WHERE email = 'u3@s1c.test';

CREATE FUNCTION pg_temp.factor(p_n integer) RETURNS void LANGUAGE sql AS $$
  INSERT INTO auth.mfa_factors (id, user_id, friendly_name, factor_type, status, secret, created_at, updated_at)
  VALUES (gen_random_uuid(), ('e2000000-0000-4000-8000-00000000000' || p_n)::uuid, 'app', 'totp', 'verified', 'GEZDGNBVGY3TQOJQ', now(), now());
$$;
CREATE FUNCTION pg_temp.level(p_n integer, p_aal text) RETURNS void LANGUAGE sql AS $$
  UPDATE auth.sessions SET aal = p_aal::auth.aal_level WHERE id = ('e3000000-0000-4000-8000-00000000000' || p_n)::uuid;
$$;
CREATE FUNCTION pg_temp.h(p text) RETURNS text LANGUAGE sql AS $$ SELECT encode(sha256(convert_to(p, 'UTF8')), 'hex') $$;
CREATE FUNCTION pg_temp.hashes(p_prefix text) RETURNS text[] LANGUAGE sql AS $$ SELECT array_agg(pg_temp.h(p_prefix || n)) FROM generate_series(1, 10) n $$;

-- ---------------------------------------------------------------------------
-- 1. Nobody reads or writes the tables directly
-- ---------------------------------------------------------------------------
DO $$
DECLARE r text; t text; s text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'app_login', 'app_runtime'] LOOP
    FOREACH t IN ARRAY ARRAY['public.user_mfa_recovery_codes', 'app.auth_attempts', 'app.password_recovery_claims'] LOOP
      FOREACH s IN ARRAY ARRAY['SELECT 1 FROM ' || t, 'DELETE FROM ' || t, 'INSERT INTO ' || t || ' DEFAULT VALUES', 'TRUNCATE ' || t] LOOP
        PERFORM pg_temp.expect(pg_temp.try(r, s), '42501', r || ': ' || s);
      END LOOP;
    END LOOP;
    FOREACH s IN ARRAY ARRAY['SELECT app.mfa_operator_reset(''u1@s1c.test'', ''long enough reason'')', 'SELECT app.mfa_drop_factors(gen_random_uuid())',
                             'SELECT app.auth_attempt_count(gen_random_uuid(), ''code'')', 'SELECT app.mfa_role_required(gen_random_uuid())'] LOOP
      PERFORM pg_temp.expect(pg_temp.try(r, s), '42501', r || ': ' || s);
    END LOOP;
  END LOOP;
  IF NOT (SELECT bool_and(relrowsecurity AND relforcerowsecurity) FROM pg_class
          WHERE oid IN ('public.user_mfa_recovery_codes'::regclass, 'app.auth_attempts'::regclass, 'app.password_recovery_claims'::regclass)) THEN
    RAISE EXCEPTION 'FAIL: RLS is not forced';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mfa_guard' AND (rolcanlogin OR rolbypassrls OR rolsuper)) THEN RAISE EXCEPTION 'FAIL: mfa_guard is too powerful'; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND pg_get_userbyid(p.proowner) = 'mfa_guard'
             AND (NOT p.prosecdef OR NOT 'search_path=""' = ANY (p.proconfig))) THEN RAISE EXCEPTION 'FAIL: unsafe definer function'; END IF;
END $$;
SELECT ok(true, 'recovery codes, attempts and claims are reachable through functions only');

-- ---------------------------------------------------------------------------
-- 2. Second step
-- ---------------------------------------------------------------------------
DO $$
DECLARE r text; v record;
BEGIN
  -- No second step: every role is blocked (email code or TOTP).
  FOREACH r IN ARRAY ARRAY['app_login', 'ai_login'] LOOP PERFORM pg_temp.expect(pg_temp.enter(1, 'aal1', r), 'OM096 challenge', 'owner without second step as ' || r); END LOOP;
  PERFORM pg_temp.expect(pg_temp.enter(1, 'aal2'), 'OM096 challenge', 'owner with a forged claim');
  PERFORM pg_temp.expect(pg_temp.enter(2, 'aal1'), 'OM096 challenge', 'viewer without second step');
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.set_platform_context_jwt(%L)', pg_temp.mint(3, 'aal1'))), 'OM096 challenge', 'platform admin');
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.set_impersonation_context_jwt(%L, gen_random_uuid(), ''x'')', pg_temp.mint(3, 'aal1'))), 'OM096 challenge', 'support access');

  -- With an authenticator the live session and the token must both say aal2. That holds for a viewer who turned it on, too.
  PERFORM pg_temp.factor(n) FROM generate_series(1, 3) n;
  FOR v IN SELECT * FROM (VALUES ('aal1', 'aal1', 'OM096 challenge'), ('aal1', 'aal2', 'OM096 challenge'), ('aal2', 'aal1', 'OM096 challenge'), ('aal2', 'aal2', 'ok')) x(live, claim, want) LOOP
    PERFORM pg_temp.level(n, v.live) FROM generate_series(1, 3) n;
    PERFORM pg_temp.expect(pg_temp.enter(1, v.claim), v.want, format('owner, session %s, token %s', v.live, v.claim));
    PERFORM pg_temp.expect(pg_temp.enter(2, v.claim), v.want, format('viewer, session %s, token %s', v.live, v.claim));
    PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.set_platform_context_jwt(%L)', pg_temp.mint(3, v.claim))), v.want, format('platform admin, session %s, token %s', v.live, v.claim));
    SET LOCAL ROLE app_login;
    PERFORM pg_temp.expect((SELECT mfa_state FROM app.session_bootstrap(pg_temp.mint(1, v.claim))), CASE v.want WHEN 'ok' THEN 'ok' ELSE 'challenge' END, 'bootstrap');
    RESET ROLE;
  END LOOP;
  -- Live session must be aal2 and the token claim must match; an unverified factor alone does not grant aal2, and email OTP is not set here.
  UPDATE auth.mfa_factors SET status = 'unverified' WHERE user_id = 'e2000000-0000-4000-8000-000000000001';
  PERFORM pg_temp.level(1, 'aal1');
  PERFORM pg_temp.expect(pg_temp.enter(1, 'aal2'), 'OM096 challenge', 'owner with stale aal2 claim and no email otp');
  UPDATE auth.mfa_factors SET status = 'verified' WHERE user_id = 'e2000000-0000-4000-8000-000000000001';
  PERFORM pg_temp.level(1, 'aal2');
END $$;
SELECT ok(true, 'workspaces and /admin open only after the second step');

-- ---------------------------------------------------------------------------
-- 3. Recovery codes
-- ---------------------------------------------------------------------------
DO $$
DECLARE v_owner uuid := (SELECT id FROM public.users WHERE email = 'u1@s1c.test');
BEGIN
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.mfa_recovery_store(%L, %L)', pg_temp.mint(1, 'aal1'), pg_temp.hashes('a'))), 'OM096 challenge', 'store at the first step');
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.mfa_recovery_store(%L, %L)', pg_temp.mint(1, 'aal2'), (pg_temp.hashes('a'))[1:9])), '22023', 'nine codes');
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.mfa_recovery_store(%L, %L)', pg_temp.mint(1, 'aal2'), array_fill('ABCD-EFGH'::text, ARRAY[10]))), '22023', 'plain codes');
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.mfa_recovery_clear(%L)', pg_temp.mint(1, 'aal2'))), 'ok', 'owner may clear recovery codes');
  SET LOCAL ROLE app_login;
  PERFORM app.mfa_recovery_store(pg_temp.mint(1, 'aal2'), pg_temp.hashes('old'));
  PERFORM app.mfa_recovery_store(pg_temp.mint(1, 'aal2'), pg_temp.hashes('new'));
  PERFORM app.mfa_recovery_store(pg_temp.mint(2, 'aal2'), pg_temp.hashes('viewer'));
  PERFORM pg_temp.expect(app.mfa_recovery_remaining(pg_temp.mint(1, 'aal2'))::text, '10', 'codes left');
  PERFORM pg_temp.expect(app.mfa_recovery_consume(pg_temp.mint(1, 'aal2'), pg_temp.h('new1'), NULL, '{}'), 'not_applicable', 'second step already done');
  RESET ROLE;

  PERFORM pg_temp.level(1, 'aal1');
  SET LOCAL ROLE app_login;
  PERFORM pg_temp.expect(app.mfa_recovery_consume(pg_temp.mint(1, 'aal1'), pg_temp.h('old1'), NULL, '{}'), 'invalid', 'a replaced code');
  PERFORM pg_temp.expect(app.mfa_recovery_consume(pg_temp.mint(1, 'aal1'), pg_temp.h('viewer1'), NULL, '{}'), 'invalid', 'the code of another person');
  PERFORM pg_temp.expect(app.mfa_recovery_consume(pg_temp.mint(1, 'aal1'), pg_temp.h('new1'), NULL, '{"ip":"203.0.113.9","evil":"x"}'), 'used', 'a good code');
  -- 044: no authenticator still means `challenge` (email code required), so another valid code is consumed (factors already gone).
  PERFORM pg_temp.expect(app.mfa_recovery_consume(pg_temp.mint(1, 'aal1'), pg_temp.h('new2'), NULL, '{}'), 'used', 'another code after factors removed');
  RESET ROLE;
  IF EXISTS (SELECT 1 FROM auth.mfa_factors WHERE user_id = 'e2000000-0000-4000-8000-000000000001') THEN RAISE EXCEPTION 'FAIL: authenticator still there'; END IF;
  PERFORM pg_temp.expect(pg_temp.enter(1, 'aal1'), 'OM096 challenge', 'a used code must not open the workspace');

  -- The same code again, after a new authenticator was connected without replacing the codes.
  PERFORM pg_temp.factor(1);
  SET LOCAL ROLE app_login;
  PERFORM pg_temp.expect(app.mfa_recovery_consume(pg_temp.mint(1, 'aal1'), pg_temp.h('new1'), NULL, '{}'), 'invalid', 'a used code');
  RESET ROLE;

  IF (SELECT count(*) FROM public.audit_logs WHERE tenant_id = 'e1000000-0000-4000-8000-000000000001' AND action = 'auth.mfa_recovery_used' AND entity_id = v_owner::text AND status = 'failed') <> 3
     OR (SELECT count(*) FROM public.audit_logs WHERE action = 'auth.mfa_recovery_used' AND entity_id = v_owner::text AND status = 'success'
           AND metadata->>'codes_left' = '9' AND metadata->>'ip' = '203.0.113.9' AND NOT metadata ? 'evil' AND summary <> '[redacted]') <> 1
     OR (SELECT count(*) FROM public.audit_logs WHERE action = 'auth.mfa_recovery_used' AND entity_id = v_owner::text AND status = 'success'
           AND metadata->>'codes_left' = '8') <> 1 THEN
    RAISE EXCEPTION 'FAIL: recovery is not audited as expected';
  END IF;

  -- Ten tries, then locked, even with a good code.
  SET LOCAL ROLE app_login;
  FOR i IN 1..9 LOOP PERFORM app.mfa_recovery_consume(pg_temp.mint(1, 'aal1'), pg_temp.h('guess' || i), NULL, '{}'); END LOOP;
  PERFORM pg_temp.expect(app.mfa_recovery_consume(pg_temp.mint(1, 'aal1'), pg_temp.h('new3'), NULL, '{}'), 'locked', 'the eleventh try');
  RESET ROLE;
  UPDATE app.auth_attempts SET window_start = now() - interval '16 minutes';
  -- Not from an emailed link: that would turn a stolen mailbox into the second step.
  UPDATE auth.mfa_amr_claims SET authentication_method = 'otp' WHERE session_id = 'e3000000-0000-4000-8000-000000000001';
  SET LOCAL ROLE app_login;
  PERFORM pg_temp.expect(app.mfa_recovery_consume(pg_temp.mint(1, 'aal1'), pg_temp.h('new3'), NULL, '{}'), 'not_applicable', 'session from an emailed link');
  RESET ROLE;
  UPDATE auth.mfa_amr_claims SET authentication_method = 'password' WHERE session_id = 'e3000000-0000-4000-8000-000000000001';
  SET LOCAL ROLE app_login;
  PERFORM pg_temp.expect(app.mfa_recovery_consume(pg_temp.mint(1, 'aal1'), pg_temp.h('new3'), NULL, '{}'), 'used', 'after the lock has passed');
  PERFORM app.mfa_recovery_clear(pg_temp.mint(2, 'aal2'));
  RESET ROLE;
  IF EXISTS (SELECT 1 FROM public.user_mfa_recovery_codes c JOIN public.users u ON u.id = c.user_id WHERE u.email = 'u2@s1c.test') THEN RAISE EXCEPTION 'FAIL: codes left after turning it off'; END IF;
END $$;
SELECT ok(true, 'recovery codes work once, for their owner, at the first step only');

-- ---------------------------------------------------------------------------
-- 4. Attempt limit
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  SET LOCAL ROLE app_login;
  FOR i IN 1..10 LOOP IF NOT app.auth_attempt_take(pg_temp.mint(2, 'aal1'), 'code') THEN RAISE EXCEPTION 'FAIL: locked at try %', i; END IF; END LOOP;
  IF app.auth_attempt_take(pg_temp.mint(2, 'aal1'), 'code') THEN RAISE EXCEPTION 'FAIL: the eleventh try is allowed'; END IF;
  IF NOT app.auth_attempt_take(pg_temp.mint(2, 'aal1'), 'password') OR NOT app.auth_attempt_take(pg_temp.mint(3, 'aal1'), 'code') THEN RAISE EXCEPTION 'FAIL: limits are not separate'; END IF;
  PERFORM app.auth_attempt_clear(pg_temp.mint(2, 'aal1'), 'code');
  IF NOT app.auth_attempt_take(pg_temp.mint(2, 'aal1'), 'code') THEN RAISE EXCEPTION 'FAIL: still locked after a success'; END IF;
  RESET ROLE;
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.auth_attempt_take(%L, ''other'')', pg_temp.mint(2, 'aal1'))), '23514', 'unknown kind');
END $$;
SELECT ok(true, 'ten tries per person and kind');

-- ---------------------------------------------------------------------------
-- 5. New password from an emailed link
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  SET LOCAL ROLE app_login;
  PERFORM pg_temp.expect(app.password_recovery_claim(pg_temp.mint(2, 'aal2'), NULL, '{}'), 'not_recovery', 'a password session');
  PERFORM pg_temp.expect(app.password_recovery_claim(pg_temp.mint(4, 'aal1'), NULL, '{}'), 'ok', 'an owner who has no authenticator yet');
  PERFORM pg_temp.expect(app.password_recovery_claim(pg_temp.mint(4, 'aal1'), NULL, '{}'), 'not_recovery', 'the same link twice');
  RESET ROLE;
  PERFORM pg_temp.factor(5);
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.password_recovery_claim(%L, NULL, ''{}'')', pg_temp.mint(5, 'aal1'))), 'ok', 'recovery link before password on session');
  PERFORM pg_temp.level(5, 'aal2');
  UPDATE auth.mfa_amr_claims SET created_at = now() - interval '61 minutes' WHERE session_id = 'e3000000-0000-4000-8000-000000000005';
  SET LOCAL ROLE app_login;
  PERFORM pg_temp.expect(app.password_recovery_claim(pg_temp.mint(5, 'aal2'), NULL, '{}'), 'not_recovery', 'an old link');
  RESET ROLE;
  UPDATE auth.mfa_amr_claims SET created_at = now() WHERE session_id = 'e3000000-0000-4000-8000-000000000005';
  SET LOCAL ROLE app_login;
  PERFORM pg_temp.expect(app.password_recovery_claim(pg_temp.mint(5, 'aal2'), NULL, '{}'), 'ok', 'link and second step');
  RESET ROLE;
  IF (SELECT count(*) FROM public.audit_logs WHERE tenant_id = 'e1000000-0000-4000-8000-000000000001' AND action = 'auth.password_reset_completed') <> 2 THEN RAISE EXCEPTION 'FAIL: resets not audited'; END IF;
END $$;
SELECT ok(true, 'an emailed link sets one password, after the second step');

-- ---------------------------------------------------------------------------
-- 6. Operator reset
-- ---------------------------------------------------------------------------
DO $$
DECLARE v_owner uuid := (SELECT id FROM public.users WHERE email = 'u1@s1c.test');
BEGIN
  PERFORM pg_temp.factor(1);
  PERFORM pg_temp.expect(pg_temp.try('postgres', 'SELECT app.mfa_operator_reset(''u1@s1c.test'', ''short'')'), '22023', 'no reason');
  PERFORM pg_temp.expect(pg_temp.try('postgres', 'SELECT app.mfa_operator_reset(''nobody@s1c.test'', ''long enough reason'')'), 'OM002', 'unknown account');
  PERFORM pg_temp.expect(app.mfa_operator_reset(' U1@s1c.test ', 'identity checked on a video call'), '1 authenticator(s) removed, 1 session(s) ended', 'reset');
  IF EXISTS (SELECT 1 FROM auth.mfa_factors WHERE user_id = 'e2000000-0000-4000-8000-000000000001') OR EXISTS (SELECT 1 FROM public.user_mfa_recovery_codes WHERE user_id = v_owner)
     OR EXISTS (SELECT 1 FROM auth.sessions WHERE user_id = 'e2000000-0000-4000-8000-000000000001')
     OR NOT EXISTS (SELECT 1 FROM public.audit_logs WHERE action = 'auth.mfa_reset_by_operator' AND entity_id = v_owner::text AND metadata->>'reason' LIKE 'identity%') THEN
    RAISE EXCEPTION 'FAIL: incomplete operator reset';
  END IF;
END $$;
SELECT ok(true, 'operator reset removes everything and is audited');

SELECT * FROM finish();
ROLLBACK;
