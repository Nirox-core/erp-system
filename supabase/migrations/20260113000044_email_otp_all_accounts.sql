-- Migration 044: six-digit email verification for every account (optional TOTP remains in Account Security).
-- Rollback: restore app.session_mfa_state, app.session_bootstrap, app.password_recovery_claim,
-- app.mfa_recovery_clear, app.mfa_operator_reset from 032; drop tables and functions added here.

SET lock_timeout = '10s';

-- ===========================================================================
-- Tables (reachable only through mfa_guard RPCs)
-- ===========================================================================
CREATE TABLE public.user_email_otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  code_hash text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= 5),
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.user_email_otp_challenges IS 'HMAC-SHA256 hashes of login email codes; never plaintext.';

CREATE INDEX user_email_otp_challenges_user_created_idx ON public.user_email_otp_challenges (user_id, created_at DESC);
CREATE INDEX user_email_otp_challenges_active_idx ON public.user_email_otp_challenges (user_id, session_id)
  WHERE consumed_at IS NULL;

CREATE TABLE public.user_email_otp_verifications (
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, session_id)
);
COMMENT ON TABLE public.user_email_otp_verifications IS 'Bound to a live auth.sessions row; satisfies the second step when TOTP (aal2) is not used.';

ALTER TABLE public.user_email_otp_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_email_otp_challenges FORCE ROW LEVEL SECURITY;
ALTER TABLE public.user_email_otp_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_email_otp_verifications FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_email_otp_challenges, public.user_email_otp_verifications
  FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_email_otp_challenges TO mfa_guard;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_email_otp_verifications TO mfa_guard;
CREATE POLICY user_email_otp_challenges_guard ON public.user_email_otp_challenges FOR ALL TO mfa_guard USING (true) WITH CHECK (true);
CREATE POLICY user_email_otp_verifications_guard ON public.user_email_otp_verifications FOR ALL TO mfa_guard USING (true) WITH CHECK (true);

-- ===========================================================================
-- Helpers
-- ===========================================================================
CREATE FUNCTION app.session_password_recovery_only(p_session uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT app.session_has_method(p_session, ARRAY['otp', 'recovery'], interval '1 hour')
     AND NOT app.session_has_method(p_session, ARRAY['password'], NULL);
$$;

CREATE FUNCTION app.session_has_email_otp(p_user_id uuid, p_session_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.user_email_otp_verifications v
    JOIN public.users pu ON pu.id = v.user_id
    JOIN auth.sessions s ON s.id = v.session_id AND s.user_id = pu.auth_user_id
    WHERE v.user_id = p_user_id
      AND v.session_id = p_session_id
      AND v.expires_at > pg_catalog.now());
$$;

CREATE FUNCTION app.session_second_step_satisfied(p_access_token text, p_user uuid, p_auth_user uuid, p_session uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (
      EXISTS (
        SELECT 1 FROM auth.sessions s
        WHERE s.id = p_session AND s.user_id = p_auth_user AND s.aal = 'aal2'
      )
      AND pg_catalog.convert_from(app.b64url_decode(pg_catalog.split_part(p_access_token, '.', 2)), 'UTF8')::jsonb->>'aal' = 'aal2'
    )
    OR app.session_has_email_otp(p_user, p_session);
$$;

-- 'ok' | 'challenge' — every signed-in person needs email code or TOTP (aal2) before entering a workspace.
CREATE OR REPLACE FUNCTION app.session_mfa_state(p_access_token text, p_user uuid, p_auth_user uuid, p_session uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF app.session_second_step_satisfied(p_access_token, p_user, p_auth_user, p_session) THEN
    RETURN 'ok';
  END IF;
  RETURN 'challenge';
END;
$$;

-- Postgres-owned readers for auth.* (mfa_guard must not query auth.sessions directly).
CREATE FUNCTION app.auth_session_verification_expiry(p_session_id uuid, p_auth_user_id uuid)
RETURNS timestamptz
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(s.not_after, pg_catalog.now() + interval '24 hours')
  FROM auth.sessions s
  WHERE s.id = p_session_id AND s.user_id = p_auth_user_id;
$$;

-- ===========================================================================
-- Email OTP RPCs (owned by mfa_guard)
-- ===========================================================================
CREATE FUNCTION app.email_otp_issue(p_access_token text, p_code_hash text)
RETURNS TABLE (expires_at timestamptz, resend_available_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  v_t record;
  v_recent integer;
  v_last timestamptz;
  v_expires timestamptz := pg_catalog.now() + interval '10 minutes';
BEGIN
  SELECT vt.* INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  IF app.session_second_step_satisfied(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id) THEN
    RAISE EXCEPTION 'second step already done' USING ERRCODE = '22023';
  END IF;
  IF app.session_password_recovery_only(v_t.session_id) THEN
    RAISE EXCEPTION 'recovery session cannot request login code' USING ERRCODE = '42501';
  END IF;
  IF NOT app.session_has_method(v_t.session_id, ARRAY['password'], NULL) THEN
    RAISE EXCEPTION 'password sign-in required' USING ERRCODE = '42501';
  END IF;
  IF p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid code hash' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('email-otp:' || v_t.user_id::text, 0));

  SELECT count(*)::integer, max(c.created_at) INTO v_recent, v_last
  FROM public.user_email_otp_challenges c
  WHERE c.user_id = v_t.user_id AND c.created_at > pg_catalog.now() - interval '15 minutes';

  IF v_recent >= 10 THEN
    RAISE EXCEPTION 'email otp send rate' USING ERRCODE = 'OM0A3';
  END IF;
  IF v_last IS NOT NULL AND v_last > pg_catalog.now() - interval '60 seconds' THEN
    RAISE EXCEPTION 'email otp resend cooldown' USING ERRCODE = 'OM0A0';
  END IF;

  UPDATE public.user_email_otp_challenges c
  SET consumed_at = pg_catalog.now()
  WHERE c.user_id = v_t.user_id AND c.session_id = v_t.session_id AND c.consumed_at IS NULL;

  INSERT INTO public.user_email_otp_challenges (user_id, session_id, code_hash, expires_at)
  VALUES (v_t.user_id, v_t.session_id, p_code_hash, v_expires);

  RETURN QUERY SELECT v_expires, pg_catalog.now() + interval '60 seconds';
END;
$$;

-- ok | invalid | expired | locked
CREATE FUNCTION app.email_otp_verify(p_access_token text, p_code_hash text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  v_t record;
  v_row public.user_email_otp_challenges%ROWTYPE;
  v_expires timestamptz;
BEGIN
  SELECT vt.* INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  IF app.session_second_step_satisfied(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id) THEN
    RETURN 'ok';
  END IF;
  IF p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN 'invalid';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('email-otp:' || v_t.user_id::text, 0));

  SELECT c.* INTO v_row
  FROM public.user_email_otp_challenges c
  WHERE c.user_id = v_t.user_id AND c.session_id = v_t.session_id AND c.consumed_at IS NULL
  ORDER BY c.created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'invalid';
  END IF;
  IF v_row.expires_at <= pg_catalog.now() THEN
    RETURN 'expired';
  END IF;
  IF v_row.attempts >= 5 THEN
    RETURN 'locked';
  END IF;
  IF v_row.code_hash <> p_code_hash THEN
    UPDATE public.user_email_otp_challenges c SET attempts = c.attempts + 1 WHERE c.id = v_row.id;
    IF v_row.attempts + 1 >= 5 THEN
      RETURN 'locked';
    END IF;
    RETURN 'invalid';
  END IF;

  UPDATE public.user_email_otp_challenges c SET consumed_at = pg_catalog.now() WHERE c.id = v_row.id;

  v_expires := app.auth_session_verification_expiry(v_t.session_id, v_t.auth_user_id);
  IF v_expires IS NULL THEN
    RETURN 'invalid';
  END IF;

  INSERT INTO public.user_email_otp_verifications (user_id, session_id, expires_at)
  VALUES (v_t.user_id, v_t.session_id, v_expires)
  ON CONFLICT (user_id, session_id) DO UPDATE SET verified_at = pg_catalog.now(), expires_at = EXCLUDED.expires_at;

  RETURN 'ok';
END;
$$;

CREATE FUNCTION app.email_otp_prune(p_older_than interval DEFAULT interval '7 days')
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer;
BEGIN
  DELETE FROM public.user_email_otp_challenges c
  WHERE c.created_at < pg_catalog.now() - p_older_than
     OR c.consumed_at IS NOT NULL AND c.consumed_at < pg_catalog.now() - p_older_than;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  DELETE FROM public.user_email_otp_verifications v
  WHERE v.expires_at < pg_catalog.now() - p_older_than;
  RETURN v_n;
END;
$$;

-- ===========================================================================
-- Password recovery + optional TOTP disable (patch 032 functions)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.password_recovery_claim(p_access_token text, p_tenant_id uuid, p_request jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  v_t record;
BEGIN
  SELECT vt.* INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  IF NOT app.session_has_method(v_t.session_id, ARRAY['otp', 'recovery'], interval '1 hour')
     OR app.session_has_method(v_t.session_id, ARRAY['password'], NULL) THEN
    RETURN 'not_recovery';
  END IF;
  -- Recovery link only: skip email/TOTP until a password is set on this session.
  INSERT INTO app.password_recovery_claims (session_id) VALUES (v_t.session_id) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RETURN 'not_recovery';
  END IF;
  PERFORM app.account_event(v_t.user_id, p_tenant_id, 'auth.password_reset_completed', 'New sign-in details set from an emailed link',
    'success', p_request, NULL);
  RETURN 'ok';
END;
$$;

-- Dropping the authenticator must demote every live session: TOTP AMR is cleared by mfa_drop_factors, and email
-- verifications must not leave other devices at workspace depth without a fresh proof (044 second step).
CREATE OR REPLACE FUNCTION app.mfa_recovery_consume(p_access_token text, p_code_hash text, p_tenant_id uuid, p_request jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  v_t record;
  v_id uuid;
  v_left integer;
BEGIN
  SELECT vt.* INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('mfa:' || v_t.user_id::text, 0));
  IF app.session_mfa_state(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id) <> 'challenge'
     OR NOT app.session_has_method(v_t.session_id, ARRAY['password'], NULL) THEN
    RETURN 'not_applicable';
  END IF;
  IF NOT app.auth_attempt_count(v_t.user_id, 'recovery') THEN
    RETURN 'locked';
  END IF;

  SELECT c.id INTO v_id FROM public.user_mfa_recovery_codes c
  WHERE c.user_id = v_t.user_id AND c.code_hash = p_code_hash AND c.used_at IS NULL
  FOR UPDATE;
  IF v_id IS NULL THEN
    PERFORM app.account_event(v_t.user_id, p_tenant_id, 'auth.mfa_recovery_used', 'Recovery code refused', 'failed', p_request, NULL);
    RETURN 'invalid';
  END IF;

  UPDATE public.user_mfa_recovery_codes c SET used_at = pg_catalog.now() WHERE c.id = v_id;
  PERFORM app.mfa_drop_factors(v_t.auth_user_id);
  DELETE FROM public.user_email_otp_verifications v WHERE v.user_id = v_t.user_id;
  DELETE FROM app.auth_attempts a WHERE a.user_id = v_t.user_id AND a.kind IN ('recovery', 'code');
  SELECT count(*) INTO v_left FROM public.user_mfa_recovery_codes c WHERE c.user_id = v_t.user_id AND c.used_at IS NULL;
  PERFORM app.account_event(v_t.user_id, p_tenant_id, 'auth.mfa_recovery_used', 'Recovery code used; authenticator removed', 'success',
    p_request, pg_catalog.jsonb_build_object('codes_left', v_left));
  RETURN 'used';
END;
$$;

CREATE OR REPLACE FUNCTION app.mfa_recovery_clear(p_access_token text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
BEGIN
  SELECT vt.* INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  PERFORM app.require_mfa(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id);
  DELETE FROM public.user_mfa_recovery_codes c WHERE c.user_id = v_t.user_id;
END;
$$;

CREATE OR REPLACE FUNCTION app.mfa_operator_reset(p_email text, p_reason text)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_user record;
  v_factors integer;
  v_sessions integer;
BEGIN
  IF pg_catalog.char_length(pg_catalog.btrim(coalesce(p_reason, ''))) NOT BETWEEN 10 AND 500 THEN
    RAISE EXCEPTION 'say why and how the person was identified (10 to 500 characters)' USING ERRCODE = '22023';
  END IF;
  SELECT pu.id, pu.auth_user_id INTO v_user FROM public.users pu JOIN auth.users au ON au.id = pu.auth_user_id
  WHERE pg_catalog.lower(au.email) = pg_catalog.lower(pg_catalog.btrim(p_email)) AND pu.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no such account' USING ERRCODE = 'OM002';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('mfa:' || v_user.id::text, 0));
  v_factors := app.mfa_drop_factors(v_user.auth_user_id);
  DELETE FROM public.user_mfa_recovery_codes c WHERE c.user_id = v_user.id;
  DELETE FROM public.user_email_otp_challenges c WHERE c.user_id = v_user.id;
  DELETE FROM public.user_email_otp_verifications v WHERE v.user_id = v_user.id;
  DELETE FROM app.auth_attempts a WHERE a.user_id = v_user.id;
  DELETE FROM auth.sessions s WHERE s.user_id = v_user.auth_user_id;
  GET DIAGNOSTICS v_sessions = ROW_COUNT;
  PERFORM app.account_event(v_user.id, NULL, 'auth.mfa_reset_by_operator', 'Two-step login reset by the platform operator', 'success', NULL,
    pg_catalog.jsonb_build_object('reason', pg_catalog.btrim(p_reason), 'database_user', session_user, 'factors', v_factors, 'sessions_ended', v_sessions));
  RETURN pg_catalog.format('%s authenticator(s) removed, %s session(s) ended', v_factors, v_sessions);
END;
$$;

-- Audit allowlist for new nonsession actions
CREATE OR REPLACE FUNCTION app.audit_log_nonsession(
  p_actor_type text,
  p_action text,
  p_entity_type text,
  p_entity_id text,
  p_tenant_id uuid,
  p_summary text,
  p_status text,
  p_old_values jsonb,
  p_new_values jsonb,
  p_metadata jsonb,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_actor_type NOT IN ('system', 'webhook', 'public_link') THEN
    RAISE EXCEPTION 'actor type not allowed for non-session audit' USING ERRCODE = '42501';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('success', 'denied', 'failed') THEN
    RAISE EXCEPTION 'invalid audit status' USING ERRCODE = '22023';
  END IF;
  IF p_action NOT IN (
    'auth.login_failed', 'auth.login', 'auth.logout', 'auth.access_denied',
    'auth.password_reset_requested', 'auth.password_reset_completed', 'auth.password_changed',
    'auth.mfa_enabled', 'auth.mfa_disabled', 'auth.mfa_challenge_passed', 'auth.mfa_challenge_failed',
    'auth.mfa_recovery_used', 'auth.mfa_recovery_codes_regenerated', 'auth.mfa_reset_by_operator',
    'auth.mfa_email_code_sent', 'auth.mfa_email_verified', 'auth.mfa_email_failed',
    'quote.accepted', 'quote.revision_requested', 'quote.converted', 'webhook.received'
  ) THEN
    RAISE EXCEPTION 'action not allowed for non-session audit' USING ERRCODE = '42501';
  END IF;
  IF p_actor_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'non-session audit cannot set an actor' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM app.verified_context()) THEN
    RAISE EXCEPTION 'non-session audit refused inside a tenant request' USING ERRCODE = '42501';
  END IF;

  v_id := pg_catalog.gen_random_uuid();
  INSERT INTO public.audit_logs (
    id, tenant_id, actor_user_id, actor_type, action, entity_type, entity_id,
    summary, status, old_values, new_values, metadata
  ) VALUES (
    v_id, p_tenant_id, NULL, p_actor_type, p_action, p_entity_type, p_entity_id,
    p_summary, p_status,
    coalesce(p_old_values, '{}'::jsonb),
    coalesce(p_new_values, '{}'::jsonb),
    coalesce(p_metadata, '{}'::jsonb)
  );
  RETURN v_id;
END;
$$;

DROP POLICY audit_logs_writer_insert ON public.audit_logs;
CREATE POLICY audit_logs_writer_insert ON public.audit_logs
  FOR INSERT TO audit_writer
  WITH CHECK (
    actor_type IN ('system', 'webhook', 'public_link')
    AND actor_user_id IS NULL
    AND impersonator_id IS NULL
    AND status IN ('success', 'denied', 'failed')
    AND action IN (
      'auth.login_failed', 'auth.login', 'auth.logout', 'auth.access_denied',
      'auth.password_reset_requested', 'auth.password_reset_completed', 'auth.password_changed',
      'auth.mfa_enabled', 'auth.mfa_disabled', 'auth.mfa_challenge_passed', 'auth.mfa_challenge_failed',
      'auth.mfa_recovery_used', 'auth.mfa_recovery_codes_regenerated', 'auth.mfa_reset_by_operator',
      'auth.mfa_email_code_sent', 'auth.mfa_email_verified', 'auth.mfa_email_failed',
      'quote.accepted', 'quote.revision_requested', 'quote.converted', 'webhook.received'
    )
  );

DROP FUNCTION app.session_bootstrap(text);
CREATE FUNCTION app.session_bootstrap(p_access_token text)
RETURNS TABLE (
  user_id uuid, email text, full_name text, is_platform_admin boolean, tenant_id uuid, tenant_name text,
  tenant_slug text, role text, onboarding_completed boolean, tenant_suspended boolean,
  mfa_state text, mfa_enrolled boolean, mfa_role_required boolean, password_recovery_only boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    vt.user_id,
    vt.email,
    pu.full_name,
    app.is_platform_admin(vt.user_id),
    t.id,
    t.name,
    t.slug,
    tm.role::text,
    (t.onboarding_completed_at IS NOT NULL),
    (t.suspended_at IS NOT NULL),
    app.session_mfa_state(p_access_token, vt.user_id, vt.auth_user_id, vt.session_id),
    EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = vt.auth_user_id AND f.status = 'verified'),
    app.mfa_role_required(vt.user_id),
    app.session_password_recovery_only(vt.session_id)
  FROM app.verify_access_token(p_access_token) vt
  JOIN public.users pu ON pu.id = vt.user_id
  LEFT JOIN public.tenant_memberships tm ON tm.user_id = vt.user_id
  LEFT JOIN public.tenants t ON t.id = tm.tenant_id
  ORDER BY t.name NULLS LAST, t.id;
$$;

-- ===========================================================================
-- Ownership, grants, assertions
-- ===========================================================================
-- Only RPCs that mutate email-OTP tables are owned by mfa_guard (same as 032: helpers that read auth.* stay with postgres).
GRANT CREATE ON SCHEMA app TO mfa_guard;
ALTER FUNCTION app.email_otp_issue(text, text) OWNER TO mfa_guard;
ALTER FUNCTION app.email_otp_verify(text, text) OWNER TO mfa_guard;
ALTER FUNCTION app.email_otp_prune(interval) OWNER TO mfa_guard;
REVOKE CREATE ON SCHEMA app FROM mfa_guard;

REVOKE ALL ON FUNCTION
  app.auth_session_verification_expiry(uuid, uuid),
  app.session_password_recovery_only(uuid), app.session_has_email_otp(uuid, uuid),
  app.session_second_step_satisfied(text, uuid, uuid, uuid),
  app.email_otp_issue(text, text), app.email_otp_verify(text, text), app.email_otp_prune(interval)
FROM PUBLIC, anon, authenticated, service_role, app_runtime;
GRANT EXECUTE ON FUNCTION app.auth_session_verification_expiry(uuid, uuid) TO mfa_guard;
GRANT EXECUTE ON FUNCTION
  app.session_password_recovery_only(uuid), app.session_has_email_otp(uuid, uuid),
  app.session_second_step_satisfied(text, uuid, uuid, uuid), app.email_otp_prune(interval)
TO mfa_guard;
GRANT EXECUTE ON FUNCTION app.email_otp_issue(text, text), app.email_otp_verify(text, text)
TO app_login;

DO $$
DECLARE
  r record;
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'app_login', 'app_runtime', 'audit_writer', 'sync_worker', 'ai_login', 'ai_readonly', 'tenant_provisioner'] LOOP
    IF pg_has_role(v_role, 'mfa_guard', 'MEMBER') THEN
      RAISE EXCEPTION '% must not be able to assume mfa_guard', v_role;
    END IF;
    FOR r IN SELECT c.oid, c.relname FROM pg_class c WHERE c.oid IN
      ('public.user_email_otp_challenges'::regclass, 'public.user_email_otp_verifications'::regclass)
    LOOP
      IF has_table_privilege(v_role, r.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') OR has_any_column_privilege(v_role, r.oid, 'SELECT, INSERT, UPDATE') THEN
        RAISE EXCEPTION '% has rights on %', v_role, r.relname;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT (SELECT bool_and(relrowsecurity AND relforcerowsecurity) FROM pg_class
          WHERE oid IN ('public.user_email_otp_challenges'::regclass, 'public.user_email_otp_verifications'::regclass)) THEN
    RAISE EXCEPTION 'RLS is not forced on email OTP tables';
  END IF;
  FOR r IN SELECT p.oid, p.proname, has_function_privilege('app_login', p.oid, 'EXECUTE') AS login,
                  has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('app_runtime', p.oid, 'EXECUTE')
                    OR has_function_privilege('service_role', p.oid, 'EXECUTE') AS other
           FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN
             ('email_otp_issue', 'email_otp_verify', 'email_otp_prune', 'session_password_recovery_only',
              'session_has_email_otp', 'session_second_step_satisfied')
  LOOP
    IF r.other OR r.login <> (r.proname IN ('email_otp_issue', 'email_otp_verify')) THEN
      RAISE EXCEPTION '% has unexpected grants', r.proname;
    END IF;
  END LOOP;
END $$;

RESET lock_timeout;