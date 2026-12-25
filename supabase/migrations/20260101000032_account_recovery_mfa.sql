-- Migration 032: account recovery and two-step login (Stage 1, Part C)
--
--   A  Second step (AAL2): owners and platform admins always, everyone who turned it on as well
--   B  Single-use recovery codes for a lost phone (hashes only)
--   C  Attempt limits shared by all app instances; one password reset per recovery link
--   D  Audit actions of the sign-in flows
--
-- Factors, secrets and sessions belong to Supabase Auth (auth.mfa_factors, auth.sessions.aal). Postgres reads them live.
--
-- Rollback: re-create app.set_request_context_jwt (015), app.set_platform_context_jwt, app.set_impersonation_context_jwt,
-- app.session_impersonation, app.session_bootstrap (025) and app.audit_log_nonsession (019) from those files, then drop
-- the functions, tables and role added here.

SET lock_timeout = '10s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mfa_guard') THEN
    CREATE ROLE mfa_guard NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mfa_guard'
             AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)) THEN
    RAISE EXCEPTION 'mfa_guard must be NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEROLE NOCREATEDB';
  END IF;
END $$;
GRANT mfa_guard TO postgres;
GRANT USAGE ON SCHEMA public, app TO mfa_guard;

-- ===========================================================================
-- D. Audit actions
-- ===========================================================================
-- 019 function; the allowlist gains the sign-in flows, which run before a workspace can be entered.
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
      'quote.accepted', 'quote.revision_requested', 'quote.converted', 'webhook.received'
    )
  );

-- One account event in the user's own workspace log. p_tenant only picks which of their workspaces.
CREATE FUNCTION app.account_event(p_user uuid, p_tenant uuid, p_action text, p_summary text, p_status text, p_request jsonb, p_extra jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
BEGIN
  SELECT tm.tenant_id INTO v_tenant
  FROM public.tenant_memberships tm
  WHERE tm.user_id = p_user
  ORDER BY (tm.tenant_id = p_tenant) DESC NULLS LAST, tm.created_at
  LIMIT 1;
  PERFORM app.audit_log_nonsession(
    'system', p_action, 'auth_account', p_user::text, v_tenant, p_summary, p_status, NULL, NULL,
    coalesce(p_extra, '{}'::jsonb) || pg_catalog.jsonb_build_object(
      'user_ref', p_user, 'request_id', p_request->>'request_id', 'ip', p_request->>'ip', 'user_agent', p_request->>'user_agent'));
END;
$$;

-- ===========================================================================
-- A. Second step
-- ===========================================================================
-- Owners and platform admins must use two-step login. A membership created by this very transaction does not count
-- yet: onboarding and accepting an owner invitation write their first audit row before the new owner can enrol.
CREATE FUNCTION app.mfa_role_required(p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT app.is_platform_admin(p_user) OR EXISTS (
    SELECT 1 FROM public.tenant_memberships tm
    WHERE tm.user_id = p_user AND tm.role = 'tenant_admin'
      AND NOT coalesce(tm.xmin = pg_catalog.pg_current_xact_id_if_assigned()::pg_catalog.xid, false));
$$;

-- 'ok' | 'challenge' (has an authenticator, not used in this session) | 'setup' (needs one, has none).
-- Call only with values that app.verify_access_token returned for the same token. ES256 signatures cannot be checked
-- here, so the live auth.sessions row decides; the token's own claim must agree as well.
CREATE FUNCTION app.session_mfa_state(p_access_token text, p_user uuid, p_auth_user uuid, p_session uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = p_auth_user AND f.status = 'verified') THEN
    RETURN CASE WHEN app.mfa_role_required(p_user) THEN 'setup' ELSE 'ok' END;
  END IF;
  IF EXISTS (SELECT 1 FROM auth.sessions s WHERE s.id = p_session AND s.user_id = p_auth_user AND s.aal = 'aal2')
     AND pg_catalog.convert_from(app.b64url_decode(pg_catalog.split_part(p_access_token, '.', 2)), 'UTF8')::jsonb->>'aal' = 'aal2' THEN
    RETURN 'ok';
  END IF;
  RETURN 'challenge';
END;
$$;

CREATE FUNCTION app.require_mfa(p_access_token text, p_user uuid, p_auth_user uuid, p_session uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_state text := app.session_mfa_state(p_access_token, p_user, p_auth_user, p_session);
BEGIN
  IF v_state IS DISTINCT FROM 'ok' THEN
    RAISE EXCEPTION 'two-step login required' USING ERRCODE = 'OM096', DETAIL = coalesce(v_state, 'challenge');
  END IF;
END;
$$;

-- The three ways into a request context (app and Copilot logins). Everything a workspace or /admin does goes through them.
CREATE OR REPLACE FUNCTION app.set_request_context_jwt(p_access_token text, p_tenant_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
BEGIN
  SELECT vt.user_id, vt.auth_user_id, vt.session_id INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  PERFORM app.require_mfa(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id);
  -- Membership, one-shot claim, and signature are enforced by the uuid setter.
  RETURN app.set_request_context(v_t.user_id, p_tenant_id);
END;
$$;

CREATE OR REPLACE FUNCTION app.set_platform_context_jwt(p_access_token text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
BEGIN
  SELECT vt.user_id, vt.auth_user_id, vt.session_id INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  PERFORM app.require_mfa(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id);
  RETURN app.set_platform_context(v_t.user_id, v_t.session_id);
END;
$$;

CREATE OR REPLACE FUNCTION app.set_impersonation_context_jwt(p_access_token text, p_tenant_id uuid, p_session_hash text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
BEGIN
  SELECT vt.user_id, vt.auth_user_id, vt.session_id INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  PERFORM app.require_mfa(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id);
  RETURN app.set_impersonation_context(v_t.user_id, v_t.session_id, p_tenant_id, p_session_hash);
END;
$$;

CREATE OR REPLACE FUNCTION app.session_impersonation(p_access_token text, p_session_hash text)
RETURNS TABLE (session_id uuid, tenant_id uuid, tenant_name text, tenant_slug text, onboarding_completed boolean, expires_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.id, t.id, t.name, t.slug, t.onboarding_completed_at IS NOT NULL, s.expires_at
  FROM app.verify_access_token(p_access_token) vt
  JOIN public.impersonation_sessions s ON s.actor_user_id = vt.user_id AND s.auth_session_id = vt.session_id
  JOIN public.tenants t ON t.id = s.tenant_id
  WHERE s.session_hash = p_session_hash AND s.ended_at IS NULL AND s.expires_at > pg_catalog.now()
    AND app.is_platform_admin(vt.user_id)
    AND app.session_mfa_state(p_access_token, vt.user_id, vt.auth_user_id, vt.session_id) = 'ok';
$$;

-- 025 function plus the second-step state, so the app can send people to the right page.
DROP FUNCTION app.session_bootstrap(text);
CREATE FUNCTION app.session_bootstrap(p_access_token text)
RETURNS TABLE (
  user_id uuid, email text, full_name text, is_platform_admin boolean, tenant_id uuid, tenant_name text,
  tenant_slug text, role text, onboarding_completed boolean, tenant_suspended boolean,
  mfa_state text, mfa_enrolled boolean, mfa_role_required boolean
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
    app.mfa_role_required(vt.user_id)
  FROM app.verify_access_token(p_access_token) vt
  JOIN public.users pu ON pu.id = vt.user_id
  LEFT JOIN public.tenant_memberships tm ON tm.user_id = vt.user_id
  LEFT JOIN public.tenants t ON t.id = tm.tenant_id
  ORDER BY t.name NULLS LAST, t.id;
$$;

-- How this login session was opened ('password', 'otp' for an emailed link, ...). No age limit when p_max_age is null.
CREATE FUNCTION app.session_has_method(p_session uuid, p_methods text[], p_max_age interval)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM auth.mfa_amr_claims c
    WHERE c.session_id = p_session AND c.authentication_method = ANY (p_methods)
      AND (p_max_age IS NULL OR c.created_at > pg_catalog.now() - p_max_age));
$$;

-- What Auth does when a factor is removed: the factor goes, and sessions that used it fall back to one step.
CREATE FUNCTION app.mfa_drop_factors(p_auth_user uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM auth.mfa_factors f WHERE f.user_id = p_auth_user;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  DELETE FROM auth.mfa_amr_claims c USING auth.sessions s
  WHERE s.id = c.session_id AND s.user_id = p_auth_user
    AND (c.authentication_method = 'totp' OR c.authentication_method LIKE 'mfa/%');
  UPDATE auth.sessions s SET aal = 'aal1', factor_id = NULL WHERE s.user_id = p_auth_user AND s.aal IS DISTINCT FROM 'aal1';
  RETURN v_count;
END;
$$;

-- ===========================================================================
-- B, C. Tables: reachable through the functions below only
-- ===========================================================================
-- Belongs to a person, not to a workspace, so there is no tenant_id.
CREATE TABLE public.user_mfa_recovery_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  code_hash text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, code_hash)
);
COMMENT ON TABLE public.user_mfa_recovery_codes IS 'Single-use recovery codes for two-step login. SHA-256 of a random 80-bit code bound to the user; never the code itself.';

CREATE TABLE app.auth_attempts (
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('code', 'password', 'recovery')),
  window_start timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, kind)
);
COMMENT ON TABLE app.auth_attempts IS 'Checks of a code or the current password per user: ten per 15 minutes, for all app instances together.';

CREATE TABLE app.password_recovery_claims (
  session_id uuid PRIMARY KEY REFERENCES auth.sessions (id) ON DELETE CASCADE,
  claimed_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE app.password_recovery_claims IS 'A session opened by an emailed link may set one new password without the current one.';

ALTER TABLE public.user_mfa_recovery_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_mfa_recovery_codes FORCE ROW LEVEL SECURITY;
ALTER TABLE app.auth_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.auth_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE app.password_recovery_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.password_recovery_claims FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.user_mfa_recovery_codes, app.auth_attempts, app.password_recovery_claims
  FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime;
GRANT SELECT, INSERT, DELETE, UPDATE (used_at) ON public.user_mfa_recovery_codes TO mfa_guard;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.auth_attempts TO mfa_guard;
GRANT SELECT, INSERT ON app.password_recovery_claims TO mfa_guard;
CREATE POLICY user_mfa_recovery_codes_guard ON public.user_mfa_recovery_codes FOR ALL TO mfa_guard USING (true) WITH CHECK (true);
CREATE POLICY auth_attempts_guard ON app.auth_attempts FOR ALL TO mfa_guard USING (true) WITH CHECK (true);
CREATE POLICY password_recovery_claims_guard ON app.password_recovery_claims FOR ALL TO mfa_guard USING (true) WITH CHECK (true);

-- ===========================================================================
-- Functions of the sign-in flows (owned by mfa_guard, called by app_login with the user's own token)
-- ===========================================================================
-- Counts first, checks later: false means locked. The caller must commit this before it checks anything.
CREATE FUNCTION app.auth_attempt_count(p_user uuid, p_kind text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO app.auth_attempts AS a (user_id, kind) VALUES (p_user, p_kind)
  ON CONFLICT (user_id, kind) DO UPDATE SET
    attempts = CASE WHEN a.window_start < pg_catalog.now() - interval '15 minutes' THEN 1 ELSE least(a.attempts + 1, 1000) END,
    window_start = CASE WHEN a.window_start < pg_catalog.now() - interval '15 minutes' THEN pg_catalog.now() ELSE a.window_start END
  RETURNING a.attempts <= 10;
$$;

CREATE FUNCTION app.auth_attempt_take(p_access_token text, p_kind text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid;
BEGIN
  SELECT vt.user_id INTO STRICT v_user FROM app.verify_access_token(p_access_token) vt;
  RETURN app.auth_attempt_count(v_user, p_kind);
END;
$$;

CREATE FUNCTION app.auth_attempt_clear(p_access_token text, p_kind text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid;
BEGIN
  SELECT vt.user_id INTO STRICT v_user FROM app.verify_access_token(p_access_token) vt;
  DELETE FROM app.auth_attempts a WHERE a.user_id = v_user AND a.kind = p_kind;
END;
$$;

-- Replaces the whole set. Needs a session that has just used its authenticator.
CREATE FUNCTION app.mfa_recovery_store(p_access_token text, p_hashes text[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
BEGIN
  SELECT vt.* INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  PERFORM app.require_mfa(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id);
  IF NOT app.session_has_factor(v_t.auth_user_id) THEN
    RAISE EXCEPTION 'two-step login is off' USING ERRCODE = 'OM096', DETAIL = 'setup';
  END IF;
  IF p_hashes IS NULL OR pg_catalog.cardinality(p_hashes) <> 10
     OR (SELECT count(DISTINCT h) FROM pg_catalog.unnest(p_hashes) h WHERE h ~ '^[0-9a-f]{64}$') <> 10 THEN
    RAISE EXCEPTION 'ten distinct hashes are required' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('mfa:' || v_t.user_id::text, 0));
  DELETE FROM public.user_mfa_recovery_codes c WHERE c.user_id = v_t.user_id;
  INSERT INTO public.user_mfa_recovery_codes (user_id, code_hash) SELECT v_t.user_id, h FROM pg_catalog.unnest(p_hashes) h;
  RETURN 10;
END;
$$;

CREATE FUNCTION app.session_has_factor(p_auth_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = p_auth_user AND f.status = 'verified');
$$;

CREATE FUNCTION app.mfa_recovery_remaining(p_access_token text)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
BEGIN
  SELECT vt.* INTO STRICT v_t FROM app.verify_access_token(p_access_token) vt;
  PERFORM app.require_mfa(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id);
  RETURN (SELECT count(*)::integer FROM public.user_mfa_recovery_codes c WHERE c.user_id = v_t.user_id AND c.used_at IS NULL);
END;
$$;

-- Turning two-step login off. Refused for roles that need it.
CREATE FUNCTION app.mfa_recovery_clear(p_access_token text)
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
  IF app.mfa_role_required(v_t.user_id) THEN
    RAISE EXCEPTION 'this role needs two-step login' USING ERRCODE = 'OM097';
  END IF;
  DELETE FROM public.user_mfa_recovery_codes c WHERE c.user_id = v_t.user_id;
END;
$$;

-- Lost phone. One transaction: use up one code, remove the authenticator, write the audit row.
-- Returns 'used' | 'invalid' | 'locked' | 'not_applicable'. A wrong code is an answer and not an error: raising would
-- roll back its attempt and its audit row.
CREATE FUNCTION app.mfa_recovery_consume(p_access_token text, p_code_hash text, p_tenant_id uuid, p_request jsonb)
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
  -- Checked under the lock: a second request that waited finds the authenticator already removed.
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
  DELETE FROM app.auth_attempts a WHERE a.user_id = v_t.user_id AND a.kind IN ('recovery', 'code');
  SELECT count(*) INTO v_left FROM public.user_mfa_recovery_codes c WHERE c.user_id = v_t.user_id AND c.used_at IS NULL;
  PERFORM app.account_event(v_t.user_id, p_tenant_id, 'auth.mfa_recovery_used', 'Recovery code used; authenticator removed', 'success',
    p_request, pg_catalog.jsonb_build_object('codes_left', v_left));
  RETURN 'used';
END;
$$;

-- A new password without the current one: only for a session that an emailed link opened within the last hour, only
-- once, and only after the second step when the account has one. Writes the audit row; the caller changes the password
-- before it commits, so a refused password leaves no trace here.
-- Returns 'ok' | 'not_recovery'. Raises OM096 (challenge).
CREATE FUNCTION app.password_recovery_claim(p_access_token text, p_tenant_id uuid, p_request jsonb)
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
  -- 'setup' is fine: an owner without an authenticator sets the password first and enrols next.
  IF app.session_mfa_state(p_access_token, v_t.user_id, v_t.auth_user_id, v_t.session_id) = 'challenge' THEN
    RAISE EXCEPTION 'two-step login required' USING ERRCODE = 'OM096', DETAIL = 'challenge';
  END IF;
  INSERT INTO app.password_recovery_claims (session_id) VALUES (v_t.session_id) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RETURN 'not_recovery';
  END IF;
  PERFORM app.account_event(v_t.user_id, p_tenant_id, 'auth.password_reset_completed', 'New sign-in details set from an emailed link',
    'success', p_request, NULL);
  RETURN 'ok';
END;
$$;

-- Break-glass for someone who lost the phone and the codes (supabase/README.md). Owner only: no application path.
CREATE FUNCTION app.mfa_operator_reset(p_email text, p_reason text)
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
  DELETE FROM app.auth_attempts a WHERE a.user_id = v_user.id;
  DELETE FROM auth.sessions s WHERE s.user_id = v_user.auth_user_id;
  GET DIAGNOSTICS v_sessions = ROW_COUNT;
  PERFORM app.account_event(v_user.id, NULL, 'auth.mfa_reset_by_operator', 'Two-step login reset by the platform operator', 'success', NULL,
    pg_catalog.jsonb_build_object('reason', pg_catalog.btrim(p_reason), 'database_user', session_user, 'factors', v_factors, 'sessions_ended', v_sessions));
  RETURN pg_catalog.format('%s authenticator(s) removed, %s session(s) ended', v_factors, v_sessions);
END;
$$;

-- ===========================================================================
-- Ownership, grants, assertions
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO mfa_guard;
ALTER FUNCTION app.auth_attempt_count(uuid, text) OWNER TO mfa_guard;
ALTER FUNCTION app.auth_attempt_take(text, text) OWNER TO mfa_guard;
ALTER FUNCTION app.auth_attempt_clear(text, text) OWNER TO mfa_guard;
ALTER FUNCTION app.mfa_recovery_store(text, text[]) OWNER TO mfa_guard;
ALTER FUNCTION app.mfa_recovery_remaining(text) OWNER TO mfa_guard;
ALTER FUNCTION app.mfa_recovery_clear(text) OWNER TO mfa_guard;
ALTER FUNCTION app.mfa_recovery_consume(text, text, uuid, jsonb) OWNER TO mfa_guard;
ALTER FUNCTION app.password_recovery_claim(text, uuid, jsonb) OWNER TO mfa_guard;
REVOKE CREATE ON SCHEMA app FROM mfa_guard;

REVOKE ALL ON FUNCTION
  app.account_event(uuid, uuid, text, text, text, jsonb, jsonb), app.mfa_role_required(uuid),
  app.session_mfa_state(text, uuid, uuid, uuid), app.require_mfa(text, uuid, uuid, uuid), app.session_bootstrap(text),
  app.session_has_method(uuid, text[], interval), app.session_has_factor(uuid), app.mfa_drop_factors(uuid),
  app.auth_attempt_count(uuid, text), app.auth_attempt_take(text, text), app.auth_attempt_clear(text, text),
  app.mfa_recovery_store(text, text[]), app.mfa_recovery_remaining(text), app.mfa_recovery_clear(text),
  app.mfa_recovery_consume(text, text, uuid, jsonb), app.password_recovery_claim(text, uuid, jsonb), app.mfa_operator_reset(text, text)
FROM PUBLIC, anon, authenticated, service_role, app_runtime;
GRANT EXECUTE ON FUNCTION
  app.verify_access_token(text), app.account_event(uuid, uuid, text, text, text, jsonb, jsonb), app.mfa_role_required(uuid),
  app.session_mfa_state(text, uuid, uuid, uuid), app.require_mfa(text, uuid, uuid, uuid),
  app.session_has_method(uuid, text[], interval), app.session_has_factor(uuid), app.mfa_drop_factors(uuid)
TO mfa_guard;
GRANT EXECUTE ON FUNCTION
  app.session_bootstrap(text), app.auth_attempt_take(text, text), app.auth_attempt_clear(text, text),
  app.mfa_recovery_store(text, text[]), app.mfa_recovery_remaining(text), app.mfa_recovery_clear(text),
  app.mfa_recovery_consume(text, text, uuid, jsonb), app.password_recovery_claim(text, uuid, jsonb)
TO app_login;

DO $$
DECLARE
  r record;
  v_role text;
BEGIN
  -- One call per right: a list is true as soon as one of them is held.
  IF NOT (has_table_privilege('postgres', 'auth.mfa_factors', 'SELECT') AND has_table_privilege('postgres', 'auth.mfa_factors', 'DELETE')
          AND has_table_privilege('postgres', 'auth.mfa_amr_claims', 'SELECT') AND has_table_privilege('postgres', 'auth.mfa_amr_claims', 'DELETE')
          AND has_table_privilege('postgres', 'auth.sessions', 'UPDATE') AND has_table_privilege('postgres', 'auth.sessions', 'DELETE')) THEN
    RAISE EXCEPTION 'the owner cannot manage Auth factors: recovery codes would fail';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role', 'app_login', 'app_runtime', 'audit_writer', 'sync_worker', 'ai_login', 'ai_readonly', 'tenant_provisioner'] LOOP
    IF pg_has_role(v_role, 'mfa_guard', 'MEMBER') THEN
      RAISE EXCEPTION '% must not be able to assume mfa_guard', v_role;
    END IF;
    FOR r IN SELECT c.oid, c.relname FROM pg_class c WHERE c.oid IN
      ('public.user_mfa_recovery_codes'::regclass, 'app.auth_attempts'::regclass, 'app.password_recovery_claims'::regclass)
    LOOP
      IF has_table_privilege(v_role, r.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') OR has_any_column_privilege(v_role, r.oid, 'SELECT, INSERT, UPDATE') THEN
        RAISE EXCEPTION '% has rights on %', v_role, r.relname;
      END IF;
    END LOOP;
  END LOOP;
  FOR r IN SELECT p.oid, p.proname, has_function_privilege('app_login', p.oid, 'EXECUTE') AS login,
                  has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('app_runtime', p.oid, 'EXECUTE')
                    OR has_function_privilege('service_role', p.oid, 'EXECUTE') AS other
           FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN
             ('account_event', 'mfa_role_required', 'session_mfa_state', 'require_mfa', 'session_has_method', 'session_has_factor', 'mfa_drop_factors',
              'auth_attempt_count', 'mfa_operator_reset', 'auth_attempt_take', 'auth_attempt_clear', 'mfa_recovery_store', 'mfa_recovery_remaining',
              'mfa_recovery_clear', 'mfa_recovery_consume', 'password_recovery_claim', 'session_bootstrap')
  LOOP
    IF r.other OR r.login <> (r.proname IN ('auth_attempt_take', 'auth_attempt_clear', 'mfa_recovery_store', 'mfa_recovery_remaining',
                                            'mfa_recovery_clear', 'mfa_recovery_consume', 'password_recovery_claim', 'session_bootstrap')) THEN
      RAISE EXCEPTION '% has unexpected grants', r.proname;
    END IF;
  END LOOP;
END $$;

RESET lock_timeout;
