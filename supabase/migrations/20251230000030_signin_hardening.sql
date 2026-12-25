-- Migration 030: sign-in hardening (Stage 1, Part B)
--
--   A  Supabase secret key (service_role): no rights on business data any more. Storage is untouched.
--   B  Creating a workspace needs a confirmed email.
--   C  Sessions end on the server after a period without activity.
--
-- Rollback: re-create app.verify_access_token (013/015) and app.rpc_onboard_tenant (015) from those files,
-- drop the functions and tables of part C, and re-grant public tables to service_role if something needs it.

SET lock_timeout = '10s';

-- ===========================================================================
-- A. service_role: file storage only
-- ===========================================================================
-- The app uses the secret key for Storage alone (lib/supabase/storage.ts). service_role bypasses RLS, so
-- a leaked key could read every workspace through the REST API. Without table rights it reads nothing.
-- KNOWN BOUNDARY: the same key still works on the Supabase Auth admin API; SQL grants cannot change that.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM service_role;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA app FROM service_role;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA app FROM service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM service_role;
REVOKE ALL ON SCHEMA app FROM service_role;
-- Objects created by later migrations.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM service_role;

-- ===========================================================================
-- C. Inactivity: policy, activity, enforcement
-- ===========================================================================
-- One row: change idle_timeout here to change the automatic sign-out everywhere (browser and server).
-- idle_grace covers the delay between a click and the browser reporting it (at most every two minutes).
CREATE TABLE app.session_policy (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  idle_timeout interval NOT NULL DEFAULT interval '2 hours'
    CHECK (idle_timeout BETWEEN interval '15 minutes' AND interval '8 hours'),
  idle_grace interval NOT NULL DEFAULT interval '3 minutes'
    CHECK (idle_grace BETWEEN interval '0' AND interval '15 minutes')
);
INSERT INTO app.session_policy (id) VALUES (true);
COMMENT ON TABLE app.session_policy IS 'Automatic sign-out after inactivity. Single row, changed by the owner only.';

-- Not tenant data: keyed by the Auth login session, removed with it. No row = nothing since sign-in.
CREATE TABLE app.session_activity (
  session_id uuid PRIMARY KEY REFERENCES auth.sessions (id) ON DELETE CASCADE,
  last_active_at timestamptz NOT NULL DEFAULT now()
);
-- People who are working while this is applied stay signed in: Auth updates a session at every token refresh (hourly in
-- use). Without this, every login older than two hours would end at once. Deploy the app right after: only the new
-- version reports activity.
INSERT INTO app.session_activity (session_id, last_active_at)
SELECT s.id, now() FROM auth.sessions s WHERE greatest(s.created_at, s.updated_at) > now() - interval '2 hours';
COMMENT ON TABLE app.session_activity IS 'Last real user activity per login session. Written by app.session_touch only.';

ALTER TABLE app.session_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.session_activity ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON app.session_policy, app.session_activity FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime;

-- Every request and every tenant transaction goes through this function.
CREATE OR REPLACE FUNCTION app.verify_access_token(p_access_token text)
 RETURNS TABLE(auth_user_id uuid, user_id uuid, session_id uuid, email text, email_confirmed boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_parts text[];
  v_header jsonb;
  v_payload jsonb;
  v_alg text;
  v_cfg record;
  v_now numeric := extract(epoch FROM pg_catalog.now());
  v_exp numeric;
  v_iat numeric;
  v_aud jsonb;
  v_sub uuid;
  v_sid uuid;
  v_auth record;
  v_idle interval;
  v_user uuid;
BEGIN
  IF p_access_token IS NULL OR pg_catalog.length(p_access_token) > 8192 THEN
    RAISE EXCEPTION 'invalid access token' USING ERRCODE = '28000';
  END IF;
  v_parts := pg_catalog.string_to_array(p_access_token, '.');
  IF pg_catalog.array_length(v_parts, 1) IS DISTINCT FROM 3 THEN
    RAISE EXCEPTION 'invalid access token' USING ERRCODE = '28000';
  END IF;

  BEGIN
    v_header := pg_catalog.convert_from(app.b64url_decode(v_parts[1]), 'UTF8')::jsonb;
    v_payload := pg_catalog.convert_from(app.b64url_decode(v_parts[2]), 'UTF8')::jsonb;
    v_exp := (v_payload->>'exp')::numeric;
    v_iat := (v_payload->>'iat')::numeric;
    v_sub := (v_payload->>'sub')::uuid;
    v_sid := (v_payload->>'session_id')::uuid;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'invalid access token' USING ERRCODE = '28000';
  END;

  SELECT c.hs256_secret, c.issuer, c.clock_skew_seconds, c.allowed_algs, c.allowed_kids INTO v_cfg
  FROM app.auth_jwt_config c WHERE c.id;

  v_alg := v_header->>'alg';
  IF v_alg IS NULL OR NOT (v_alg = ANY (v_cfg.allowed_algs)) THEN
    RAISE EXCEPTION 'unsupported token algorithm' USING ERRCODE = '28000';
  END IF;
  IF v_alg = 'HS256' THEN
    IF v_cfg.hs256_secret IS NULL OR
       extensions.hmac(pg_catalog.convert_to(v_parts[1] || '.' || v_parts[2], 'UTF8'), v_cfg.hs256_secret, 'sha256')
         IS DISTINCT FROM app.b64url_decode(v_parts[3]) THEN
      RAISE EXCEPTION 'invalid access token signature' USING ERRCODE = '28000';
    END IF;
  ELSIF v_alg IN ('ES256', 'RS256') THEN
    -- Signature verified by the app server against JWKS; the DB binds the claims to a live
    -- Auth session below, so a forged token also needs the victim's secret session id.
    IF v_header->>'kid' IS NULL OR pg_catalog.length(v_parts[3]) < 40
       OR (v_cfg.allowed_kids IS NOT NULL AND NOT ((v_header->>'kid') = ANY (v_cfg.allowed_kids))) THEN
      RAISE EXCEPTION 'invalid access token' USING ERRCODE = '28000';
    END IF;
  ELSE
    RAISE EXCEPTION 'unsupported token algorithm' USING ERRCODE = '28000';
  END IF;

  IF v_exp IS NULL OR v_exp <= v_now
     OR v_iat IS NULL OR v_iat > v_now + coalesce(v_cfg.clock_skew_seconds, 30) THEN
    RAISE EXCEPTION 'access token expired or not yet valid' USING ERRCODE = '28000';
  END IF;
  IF v_payload->>'role' IS DISTINCT FROM 'authenticated'
     OR coalesce((v_payload->>'is_anonymous')::boolean, false) THEN
    RAISE EXCEPTION 'access token role not allowed' USING ERRCODE = '28000';
  END IF;
  v_aud := v_payload->'aud';
  IF NOT (
    (pg_catalog.jsonb_typeof(v_aud) = 'string' AND v_aud #>> '{}' = 'authenticated')
    OR (pg_catalog.jsonb_typeof(v_aud) = 'array' AND v_aud ? 'authenticated')
  ) THEN
    RAISE EXCEPTION 'access token audience not allowed' USING ERRCODE = '28000';
  END IF;
  IF v_cfg.issuer IS NOT NULL AND v_payload->>'iss' IS DISTINCT FROM v_cfg.issuer THEN
    RAISE EXCEPTION 'access token issuer not allowed' USING ERRCODE = '28000';
  END IF;
  IF v_sub IS NULL OR v_sid IS NULL THEN
    RAISE EXCEPTION 'invalid access token' USING ERRCODE = '28000';
  END IF;

  -- Bind to Auth's live state: the session must exist, belong to sub, and not be expired;
  -- sign-out deletes the session, so revoked tokens fail here even before exp.
  SELECT u.id, u.email, (u.email_confirmed_at IS NOT NULL) AS confirmed,
         greatest(s.created_at, a.last_active_at) AS last_active INTO v_auth
  FROM auth.sessions s
  JOIN auth.users u ON u.id = s.user_id
  LEFT JOIN app.session_activity a ON a.session_id = s.id
  WHERE s.id = v_sid
    AND s.user_id = v_sub
    AND (s.not_after IS NULL OR s.not_after > pg_catalog.now())
    AND u.deleted_at IS NULL
    AND (u.banned_until IS NULL OR u.banned_until <= pg_catalog.now())
    AND coalesce(u.is_anonymous, false) = false;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'session is not active' USING ERRCODE = '28000';
  END IF;

  -- Inactivity (migration 030). Last check on the session itself, so DETAIL 'session_idle' is only ever
  -- reported for a token that is otherwise valid. An unknown start time counts as idle.
  SELECT p.idle_timeout + p.idle_grace INTO STRICT v_idle FROM app.session_policy p WHERE p.id;
  IF coalesce(v_auth.last_active, '-infinity'::timestamptz) < pg_catalog.now() - v_idle THEN
    RAISE EXCEPTION 'session is not active' USING ERRCODE = '28000', DETAIL = 'session_idle';
  END IF;

  SELECT pu.id INTO v_user
  FROM public.users pu
  WHERE pu.auth_user_id = v_sub AND pu.deleted_at IS NULL;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'no application user for this session' USING ERRCODE = '28000';
  END IF;

  auth_user_id := v_sub;
  user_id := v_user;
  session_id := v_sid;
  email := pg_catalog.lower(v_auth.email);
  email_confirmed := v_auth.confirmed;
  RETURN NEXT;
END;
$function$;

-- Reports real activity (a click, a key press, a page opened). Background checks never call it.
-- Refused once the session is idle: verify_access_token raises first.
CREATE FUNCTION app.session_touch(p_access_token text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_sid uuid;
BEGIN
  SELECT vt.session_id INTO STRICT v_sid FROM app.verify_access_token(p_access_token) vt;
  INSERT INTO app.session_activity AS a (session_id, last_active_at)
  VALUES (v_sid, pg_catalog.now())
  ON CONFLICT (session_id) DO UPDATE SET last_active_at = excluded.last_active_at
    WHERE a.last_active_at < excluded.last_active_at - interval '15 seconds';
  RETURN (SELECT extract(epoch FROM p.idle_timeout)::integer FROM app.session_policy p WHERE p.id);
EXCEPTION WHEN foreign_key_violation THEN
  -- Signed out by another tab between the check and the insert.
  RAISE EXCEPTION 'session is not active' USING ERRCODE = '28000';
END;
$function$;

-- Ends an idle session for good (deleting it also revokes its refresh tokens) and records the sign-out in the
-- same transaction. Returns 'ended' to the one call that ended it, 'active' when the session has been used since,
-- 'gone' when the token has no live session. The browser may report 30 seconds early (clock and network delay).
-- p_tenant_id only picks which of the user's own workspaces the log line goes to.
CREATE FUNCTION app.session_end_idle(p_access_token text, p_tenant_id uuid, p_request jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
SET lock_timeout TO '5s'
AS $function$
DECLARE
  v_detail text;
  v_payload jsonb;
  v_sid uuid;
  v_auth_user uuid;
  v_user uuid;
  v_tenant uuid;
BEGIN
  BEGIN
    PERFORM 1 FROM app.verify_access_token(p_access_token);
  EXCEPTION WHEN invalid_authorization_specification THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF v_detail IS DISTINCT FROM 'session_idle' THEN
      RETURN 'gone';
    END IF;
  END;

  -- verify_access_token accepted everything about this token except, possibly, its idle time.
  v_payload := pg_catalog.convert_from(app.b64url_decode(pg_catalog.split_part(p_access_token, '.', 2)), 'UTF8')::jsonb;
  v_sid := (v_payload->>'session_id')::uuid;
  DELETE FROM auth.sessions s
  WHERE s.id = v_sid AND s.user_id = (v_payload->>'sub')::uuid
    AND coalesce(greatest(s.created_at, (SELECT a.last_active_at FROM app.session_activity a WHERE a.session_id = s.id)), '-infinity'::timestamptz)
        <= pg_catalog.now() - (SELECT p.idle_timeout - interval '30 seconds' FROM app.session_policy p WHERE p.id)
  RETURNING s.user_id INTO v_auth_user;
  IF v_auth_user IS NULL THEN
    RETURN CASE WHEN EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = v_sid) THEN 'active' ELSE 'gone' END;
  END IF;

  SELECT pu.id INTO v_user FROM public.users pu WHERE pu.auth_user_id = v_auth_user;
  SELECT tm.tenant_id INTO v_tenant
  FROM public.tenant_memberships tm
  WHERE tm.user_id = v_user
  ORDER BY (tm.tenant_id = p_tenant_id) DESC NULLS LAST, tm.created_at
  LIMIT 1;

  PERFORM app.audit_log_nonsession(
    'system', 'auth.logout', 'auth_session', NULL, v_tenant,
    'Signed out after inactivity', 'success', NULL, NULL,
    pg_catalog.jsonb_build_object(
      'reason', 'inactivity', 'user_ref', v_user,
      'request_id', p_request->>'request_id', 'ip', p_request->>'ip', 'user_agent', p_request->>'user_agent'));
  RETURN 'ended';
END;
$function$;

-- The same for browsers that never come back: without it a stolen refresh token would outlive the limit at Auth
-- and the sign-out would never be logged. Called by a scheduled job (migration 031), owner only.
CREATE FUNCTION app.session_sweep_idle()
RETURNS integer
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
DECLARE
  r record;
  v_user uuid;
  v_tenant uuid;
  v_count integer := 0;
BEGIN
  FOR r IN
    DELETE FROM auth.sessions s
    WHERE s.id IN (
      SELECT i.id FROM auth.sessions i LEFT JOIN app.session_activity a ON a.session_id = i.id
      WHERE coalesce(greatest(i.created_at, a.last_active_at), '-infinity'::timestamptz)
            < pg_catalog.now() - (SELECT p.idle_timeout + p.idle_grace FROM app.session_policy p WHERE p.id)
      ORDER BY i.created_at NULLS FIRST LIMIT 500
      FOR UPDATE OF i SKIP LOCKED)
    RETURNING s.user_id
  LOOP
    SELECT pu.id INTO v_user FROM public.users pu WHERE pu.auth_user_id = r.user_id;
    SELECT tm.tenant_id INTO v_tenant FROM public.tenant_memberships tm WHERE tm.user_id = v_user ORDER BY tm.created_at LIMIT 1;
    PERFORM app.audit_log_nonsession(
      'system', 'auth.logout', 'auth_session', NULL, v_tenant,
      'Signed out after inactivity', 'success', NULL, NULL,
      pg_catalog.jsonb_build_object('reason', 'inactivity', 'user_ref', v_user));
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$function$;

-- ===========================================================================
-- B. A workspace needs a confirmed email
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.rpc_onboard_tenant(p_access_token text, p_input jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_user uuid;
  v_confirmed boolean;
  v_is_admin boolean;
  v_key uuid;
  v_existing uuid;
  v_owned integer;
  v_name text;
  v_legal text;
  v_country text;
  v_currency text;
  v_tz text;
  v_wu text;
  v_du text;
  v_tax jsonb;
  v_regime text;
  v_tax_id text;
  v_tax_name text;
  v_incl boolean;
  v_loc jsonb;
  v_addr jsonb;
  v_loc_code text;
  v_loc_name text;
  v_loc_retail boolean;
  v_channel_mode text;
  v_plan_code text;
  v_plan record;
  v_tenant uuid;
  v_slug text;
BEGIN
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'onboarding cannot run inside a tenant request' USING ERRCODE = '42501';
  END IF;
  SELECT vt.user_id, vt.email_confirmed INTO v_user, v_confirmed FROM app.verify_access_token(p_access_token) vt;
  IF v_confirmed IS NOT TRUE THEN
    RAISE EXCEPTION 'confirm your email before creating a workspace' USING ERRCODE = 'OM095';
  END IF;

  IF p_input IS NULL OR pg_catalog.jsonb_typeof(p_input) <> 'object' THEN
    RAISE EXCEPTION 'onboarding payload must be an object' USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_key := (p_input->>'idempotency_key')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'idempotency_key must be a uuid' USING ERRCODE = '22023';
  END;
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'idempotency_key is required' USING ERRCODE = '22023';
  END IF;

  -- Serialise per user so the replay check and the workspace cap are race-free.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('onboard:' || v_user::text, 0));

  SELECT t.id INTO v_existing FROM public.tenants t
  WHERE t.created_by = v_user AND t.onboarding_key = v_key;
  IF v_existing IS NOT NULL THEN
    RETURN v_existing;
  END IF;

  v_is_admin := app.is_platform_admin(v_user);
  SELECT count(*) INTO v_owned FROM public.tenants t WHERE t.created_by = v_user;
  IF NOT v_is_admin AND v_owned >= 3 THEN
    RAISE EXCEPTION 'workspace limit reached for this account' USING ERRCODE = 'OM011';
  END IF;

  -- Business profile
  v_name := pg_catalog.btrim(p_input->>'business_name');
  v_legal := nullif(pg_catalog.btrim(p_input->>'legal_name'), '');
  v_country := pg_catalog.upper(p_input->>'country_code');
  IF v_name IS NULL OR pg_catalog.char_length(v_name) NOT BETWEEN 2 AND 120 THEN
    RAISE EXCEPTION 'business_name must be 2-120 characters' USING ERRCODE = '22023';
  END IF;
  IF v_legal IS NOT NULL AND pg_catalog.char_length(v_legal) > 200 THEN
    RAISE EXCEPTION 'legal_name is too long' USING ERRCODE = '22023';
  END IF;
  IF v_country IS NULL OR v_country !~ '^[A-Z]{2}$' THEN
    RAISE EXCEPTION 'country_code must be ISO 3166-1 alpha-2' USING ERRCODE = '22023';
  END IF;

  -- Currency, units, timezone
  v_currency := pg_catalog.upper(p_input->>'base_currency');
  v_tz := p_input->>'timezone';
  v_wu := p_input->>'weight_unit';
  v_du := p_input->>'dimension_unit';
  IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'base_currency must be ISO 4217' USING ERRCODE = '22023';
  END IF;
  IF v_tz IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = v_tz) THEN
    RAISE EXCEPTION 'timezone is not a known IANA zone' USING ERRCODE = '22023';
  END IF;
  IF v_wu IS NULL OR v_wu NOT IN ('kg', 'lb') OR v_du IS NULL OR v_du NOT IN ('cm', 'in') THEN
    RAISE EXCEPTION 'units must be kg/lb and cm/in' USING ERRCODE = '22023';
  END IF;

  -- Tax profile
  v_tax := p_input->'tax';
  IF v_tax IS NULL OR pg_catalog.jsonb_typeof(v_tax) <> 'object' THEN
    RAISE EXCEPTION 'tax profile is required' USING ERRCODE = '22023';
  END IF;
  v_regime := v_tax->>'regime';
  IF v_regime IS NULL OR v_regime NOT IN
     ('IN_GST', 'UK_VAT', 'EU_VAT', 'AE_VAT', 'GCC_VAT', 'US_SALES_TAX', 'CA_SALES_TAX', 'CUSTOM', 'NONE') THEN
    RAISE EXCEPTION 'unsupported tax regime' USING ERRCODE = '22023';
  END IF;
  v_tax_id := nullif(pg_catalog.btrim(v_tax->>'tax_id'), '');
  IF v_tax_id IS NOT NULL AND v_tax_id !~ '^[A-Za-z0-9 -]{2,32}$' THEN
    RAISE EXCEPTION 'tax_id format is invalid' USING ERRCODE = '22023';
  END IF;
  v_tax_name := coalesce(nullif(pg_catalog.btrim(v_tax->>'name'), ''), v_regime);
  IF pg_catalog.char_length(v_tax_name) > 80 THEN
    RAISE EXCEPTION 'tax profile name is too long' USING ERRCODE = '22023';
  END IF;
  v_incl := coalesce((v_tax->>'prices_include_tax')::boolean, false);

  -- First location
  v_loc := p_input->'location';
  IF v_loc IS NULL OR pg_catalog.jsonb_typeof(v_loc) <> 'object' THEN
    RAISE EXCEPTION 'first location is required' USING ERRCODE = '22023';
  END IF;
  v_loc_code := pg_catalog.upper(pg_catalog.btrim(v_loc->>'code'));
  v_loc_name := pg_catalog.btrim(v_loc->>'name');
  v_loc_retail := coalesce((v_loc->>'is_retail_store')::boolean, false);
  IF v_loc_code IS NULL OR v_loc_code !~ '^[A-Z0-9][A-Z0-9-]{1,19}$' THEN
    RAISE EXCEPTION 'location code must be 2-20 of A-Z, 0-9, -' USING ERRCODE = '22023';
  END IF;
  IF v_loc_name IS NULL OR pg_catalog.char_length(v_loc_name) NOT BETWEEN 2 AND 80 THEN
    RAISE EXCEPTION 'location name must be 2-80 characters' USING ERRCODE = '22023';
  END IF;
  v_addr := coalesce(v_loc->'address', '{}'::jsonb);
  IF pg_catalog.jsonb_typeof(v_addr) <> 'object'
     OR pg_catalog.length(v_addr::text) > 1000
     OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_object_keys(v_addr) k
                WHERE k NOT IN ('line1', 'line2', 'city', 'region', 'postal_code')) THEN
    RAISE EXCEPTION 'location address is invalid' USING ERRCODE = '22023';
  END IF;

  -- Channel step: real marketplace connectors arrive in Phase 4.
  v_channel_mode := coalesce(p_input->>'channel_mode', 'skip');
  IF v_channel_mode NOT IN ('sandbox', 'skip') THEN
    RAISE EXCEPTION 'channel_mode must be sandbox or skip' USING ERRCODE = '22023';
  END IF;

  -- Plan: Trial on Starter, or Founder/Internal for platform admins only.
  v_plan_code := coalesce(p_input->>'plan_code', 'starter');
  IF v_plan_code = 'founder_internal' AND NOT v_is_admin THEN
    RAISE EXCEPTION 'founder plan is platform-managed' USING ERRCODE = '42501';
  END IF;
  SELECT p.id, p.code, p.is_internal, p.max_monthly_orders INTO v_plan
  FROM public.plans p WHERE p.code = v_plan_code;
  IF NOT FOUND OR (v_plan.is_internal AND v_plan_code <> 'founder_internal') THEN
    RAISE EXCEPTION 'unknown plan' USING ERRCODE = '22023';
  END IF;

  v_slug := pg_catalog.left(
    pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.lower(v_name), '[^a-z0-9]+', '-', 'g'), '-'),
    40);
  IF v_slug = '' THEN v_slug := 'workspace'; END IF;
  v_slug := v_slug || '-' || pg_catalog.left(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 8);

  INSERT INTO public.tenants (
    slug, name, legal_name, country_code, base_currency, timezone, weight_unit, dimension_unit,
    sandbox_mode, created_by, onboarding_key, onboarding_completed_at
  ) VALUES (
    v_slug, v_name, v_legal, v_country, v_currency, v_tz, v_wu, v_du,
    v_channel_mode = 'sandbox', v_user, v_key, pg_catalog.now()
  )
  RETURNING id INTO v_tenant;

  IF v_plan.is_internal THEN
    INSERT INTO public.subscriptions (tenant_id, plan_id, status, billing_provider, current_period_start)
    VALUES (v_tenant, v_plan.id, 'active', 'internal', pg_catalog.now());
  ELSE
    INSERT INTO public.subscriptions (
      tenant_id, plan_id, status, billing_provider, current_period_start, current_period_end, trial_ends_at
    ) VALUES (
      v_tenant, v_plan.id, 'trialing', NULL, pg_catalog.now(),
      pg_catalog.now() + interval '14 days', pg_catalog.now() + interval '14 days'
    );
  END IF;

  INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
  VALUES (v_tenant, v_user, 'tenant_admin');

  INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, config, is_default)
  VALUES (
    v_tenant, v_tax_name, v_country, v_regime,
    pg_catalog.jsonb_build_object('tax_id', v_tax_id, 'prices_include_tax', v_incl),
    true
  );

  INSERT INTO public.warehouses (tenant_id, code, name, is_retail_store, address)
  VALUES (v_tenant, v_loc_code, v_loc_name, v_loc_retail, v_addr);

  IF v_channel_mode = 'sandbox' THEN
    INSERT INTO public.channel_connections (tenant_id, channel, region, sandbox, status, last_sync_at)
    VALUES (v_tenant, 'sandbox_simulator', app.region_for_country(v_country), true, 'sandbox', pg_catalog.now());
    INSERT INTO public.feature_flags (tenant_id, flag_key, enabled, payload)
    VALUES (v_tenant, 'sandbox_simulator', true, '{"full_stack": true}'::jsonb);
  END IF;

  INSERT INTO public.usage_counters (tenant_id, metric_key, period_start, period_end, used_value, limit_value)
  VALUES (
    v_tenant, 'monthly_orders',
    pg_catalog.date_trunc('month', pg_catalog.now()),
    pg_catalog.date_trunc('month', pg_catalog.now()) + interval '1 month',
    0, v_plan.max_monthly_orders
  );

  RETURN v_tenant;
END;
$function$;

-- ===========================================================================
-- D. Grants, assertions
-- ===========================================================================
GRANT EXECUTE ON FUNCTION app.audit_log_nonsession(text, text, text, text, uuid, text, text, jsonb, jsonb, jsonb, uuid) TO postgres;
REVOKE ALL ON FUNCTION app.session_touch(text), app.session_end_idle(text, uuid, jsonb), app.session_sweep_idle()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.session_touch(text), app.session_end_idle(text, uuid, jsonb) TO app_login;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT c.oid, c.relname FROM pg_class c
           WHERE c.relnamespace IN ('public'::regnamespace, 'app'::regnamespace) AND c.relkind IN ('r', 'p', 'v', 'm')
  LOOP
    IF has_table_privilege('service_role', r.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
       OR has_any_column_privilege('service_role', r.oid, 'SELECT, INSERT, UPDATE') THEN
      RAISE EXCEPTION 'service_role still has rights on %', r.relname;
    END IF;
  END LOOP;
  IF has_schema_privilege('service_role', 'app', 'USAGE') THEN
    RAISE EXCEPTION 'service_role can still use schema app';
  END IF;
  -- One call per right: a list is true as soon as one of them is held.
  IF NOT (has_table_privilege('postgres', 'auth.sessions', 'SELECT') AND has_table_privilege('postgres', 'auth.sessions', 'UPDATE')
          AND has_table_privilege('postgres', 'auth.sessions', 'DELETE')) THEN
    RAISE EXCEPTION 'the owner cannot end Auth sessions: app.session_end_idle would fail';
  END IF;
  -- Storage must keep working.
  IF NOT (has_table_privilege('service_role', 'storage.objects', 'SELECT') AND has_table_privilege('service_role', 'storage.objects', 'INSERT')
          AND has_table_privilege('service_role', 'storage.objects', 'UPDATE') AND has_table_privilege('service_role', 'storage.objects', 'DELETE')) THEN
    RAISE EXCEPTION 'service_role lost its Storage rights';
  END IF;
  IF has_function_privilege('app_login', 'app.session_sweep_idle()', 'EXECUTE') OR has_function_privilege('anon', 'app.session_sweep_idle()', 'EXECUTE') THEN
    RAISE EXCEPTION 'only the owner may sweep sessions';
  END IF;
  FOR r IN SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef,
                  has_function_privilege('app_login', p.oid, 'EXECUTE') AS login,
                  has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS other
           FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace
             AND p.proname IN ('verify_access_token', 'rpc_onboard_tenant', 'session_touch', 'session_end_idle')
  LOOP
    IF NOT r.prosecdef OR r.other
       OR r.login <> (r.proname <> 'verify_access_token')
       OR (r.owner = 'tenant_provisioner') <> (r.proname = 'rpc_onboard_tenant') THEN
      RAISE EXCEPTION '% has unexpected owner or grants', r.proname;
    END IF;
  END LOOP;
END $$;

RESET lock_timeout;
