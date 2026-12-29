BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(4);

GRANT app_login, app_runtime, service_role TO postgres;

CREATE FUNCTION pg_temp.b64url(p bytea) RETURNS text LANGUAGE sql AS
$$ SELECT translate(replace(encode(p, 'base64'), E'\n', ''), '+/=', '-_') $$;
CREATE FUNCTION pg_temp.mint(p_n integer, p_aal text DEFAULT 'aal1') RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE v text;
BEGIN
  v := pg_temp.b64url(convert_to('{"alg":"HS256","typ":"JWT"}', 'UTF8')) || '.' ||
       pg_temp.b64url(convert_to(json_build_object('sub', 'e2000000-0000-4000-8000-00000000000' || p_n, 'session_id', 'e3000000-0000-4000-8000-00000000000' || p_n,
         'role', 'authenticated', 'aud', 'authenticated', 'aal', p_aal,
         'iat', extract(epoch FROM now())::bigint, 'exp', extract(epoch FROM now())::bigint + 600)::text, 'UTF8'));
  RETURN v || '.' || pg_temp.b64url(extensions.hmac(convert_to(v, 'UTF8'), (SELECT hs256_secret FROM app.auth_jwt_config), 'sha256'));
END $$;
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
CREATE FUNCTION pg_temp.enter(p_n integer, p_aal text DEFAULT 'aal1') RETURNS text LANGUAGE sql AS $$
  SELECT pg_temp.try('app_login', format('SELECT app.set_request_context_jwt(%L, ''e1000000-0000-4000-8000-000000000001'')', pg_temp.mint(p_n, p_aal)));
$$;
CREATE FUNCTION pg_temp.h(p text) RETURNS text LANGUAGE sql AS $$ SELECT encode(sha256(convert_to(p, 'UTF8')), 'hex') $$;

UPDATE app.auth_jwt_config SET hs256_secret = 'email-otp-test-secretemail-otp-test-secret', issuer = NULL, allowed_algs = ARRAY['HS256'];

INSERT INTO auth.users (id, email, email_confirmed_at, aud, role)
SELECT ('e2000000-0000-4000-8000-00000000000' || n)::uuid, 'otp' || n || '@e44.test', now(), 'authenticated', 'authenticated' FROM generate_series(1, 6) n;
INSERT INTO auth.sessions (id, user_id, created_at, aal, not_after)
SELECT ('e3000000-0000-4000-8000-00000000000' || n)::uuid, ('e2000000-0000-4000-8000-00000000000' || n)::uuid, now(), 'aal1', now() + interval '1 day' FROM generate_series(1, 6) n;
INSERT INTO auth.mfa_amr_claims (id, session_id, created_at, updated_at, authentication_method)
SELECT gen_random_uuid(), ('e3000000-0000-4000-8000-00000000000' || n)::uuid, now(), now(), 'password' FROM generate_series(1, 6) n;
INSERT INTO public.tenants (id, slug, name, country_code) VALUES ('e1000000-0000-4000-8000-000000000001', 'e44', 'E44', 'IN');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
SELECT 'e1000000-0000-4000-8000-000000000001', u.id, r.role::public.tenant_membership_role
FROM (VALUES
  ('otp1@e44.test', 'tenant_admin'),
  ('otp2@e44.test', 'operations_manager'),
  ('otp3@e44.test', 'warehouse_staff'),
  ('otp4@e44.test', 'sales_rep'),
  ('otp5@e44.test', 'viewer'),
  ('otp6@e44.test', 'tenant_admin')
) r(email, role)
JOIN public.users u ON u.email = r.email;
INSERT INTO public.platform_admins (user_id) SELECT id FROM public.users WHERE email = 'otp6@e44.test';

DO $$
DECLARE r text; v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'app_login', 'app_runtime'] LOOP
    FOREACH r IN ARRAY ARRAY['public.user_email_otp_challenges', 'public.user_email_otp_verifications'] LOOP
      PERFORM pg_temp.expect(pg_temp.try(v_role, 'SELECT 1 FROM ' || r), '42501', v_role || ' select ' || r);
    END LOOP;
  END LOOP;
  IF NOT (SELECT bool_and(relrowsecurity AND relforcerowsecurity) FROM pg_class
          WHERE oid IN ('public.user_email_otp_challenges'::regclass, 'public.user_email_otp_verifications'::regclass)) THEN
    RAISE EXCEPTION 'FAIL: RLS not forced';
  END IF;
END $$;
SELECT ok(true, 'email otp tables are RLS-forced with zero direct grants');

DO $$
BEGIN
  FOR n IN 1..5 LOOP
    PERFORM pg_temp.expect(pg_temp.enter(n), 'OM096 challenge', 'role ' || n || ' blocked without second step');
  END LOOP;
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.set_platform_context_jwt(%L)', pg_temp.mint(6, 'aal1'))), 'OM096 challenge', 'super_admin without email otp');
END $$;
SELECT ok(true, 'every role blocked until email otp or aal2');

DO $$
DECLARE v_token text := pg_temp.mint(1, 'aal1');
    v_hash text := repeat('a', 64);
    v_result text;
BEGIN
  SET LOCAL ROLE app_login;
  PERFORM app.email_otp_issue(v_token, v_hash);
  PERFORM pg_temp.expect(app.email_otp_verify(v_token, repeat('b', 64)), 'invalid', 'wrong hash');
  PERFORM pg_temp.expect(pg_temp.try('app_login', format('SELECT app.email_otp_issue(%L, %L)', v_token, v_hash)), 'OM0A0', 'cooldown');
  RESET ROLE;
  UPDATE public.user_email_otp_challenges SET created_at = now() - interval '2 minutes' WHERE user_id = (SELECT id FROM public.users WHERE email = 'otp1@e44.test');
  SET LOCAL ROLE app_login;
  PERFORM app.email_otp_issue(v_token, v_hash);
  PERFORM pg_temp.expect(app.email_otp_verify(v_token, v_hash), 'ok', 'good hash');
  PERFORM pg_temp.expect(pg_temp.enter(1), 'ok', 'workspace after email otp');
  RESET ROLE;
END $$;
SELECT ok(true, 'issue, verify, cooldown, and workspace entry');

DO $$
DECLARE v_token text := pg_temp.mint(2, 'aal1'); v_hash text := repeat('c', 64); i integer;
BEGIN
  SET LOCAL ROLE app_login;
  FOR i IN 1..10 LOOP
    RESET ROLE;
    UPDATE public.user_email_otp_challenges SET created_at = now() - interval '2 minutes' WHERE user_id = (SELECT id FROM public.users WHERE email = 'otp2@e44.test');
    SET LOCAL ROLE app_login;
    PERFORM app.email_otp_issue(v_token, v_hash);
  END LOOP;
  BEGIN
    RESET ROLE;
    UPDATE public.user_email_otp_challenges SET created_at = now() - interval '2 minutes' WHERE user_id = (SELECT id FROM public.users WHERE email = 'otp2@e44.test');
    SET LOCAL ROLE app_login;
    PERFORM app.email_otp_issue(v_token, v_hash);
    RAISE EXCEPTION 'FAIL: eleventh send allowed';
  EXCEPTION WHEN SQLSTATE 'OM0A3' THEN NULL;
  END;
  RESET ROLE;
END $$;
SELECT ok(true, 'ten sends per fifteen minutes per user');

SELECT * FROM finish();
ROLLBACK;