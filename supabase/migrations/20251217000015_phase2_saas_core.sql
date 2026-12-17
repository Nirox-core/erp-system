-- Phase 2: SaaS core — verified auth context, onboarding, members, plans, quotas, branding.
--
--  A1  Access tokens are verified inside Postgres before any user id is trusted:
--      structure, exp/iat/aud/role/issuer, HS256 HMAC (when configured), and a live
--      auth.sessions row bound to the token's sub + session_id (revocation-aware).
--      ES256/RS256 signatures are verified by the Next.js server against JWKS (getClaims);
--      Postgres has no native ECDSA verify, so the DB binds the token to Auth's session state.
--  A2  app.set_request_context_jwt(token, tenant) replaces the uuid setter for login roles.
--      app_login / ai_login can no longer assert an arbitrary user id.
--  A3  public.users is provisioned from auth.users by trigger (never by tenant sessions).
--  P1  tenant_provisioner: NOLOGIN, NOBYPASSRLS owner of all Phase 2 definer RPCs, with
--      role-targeted policies. app_login cannot assume it.
--  P2  Onboarding, invitations, role changes, removals, and plan changes run only through
--      those RPCs. A workspace can never lose its last tenant_admin (RPC check + deferred
--      constraint trigger backstop).
--  Q1  Plan quotas enforced in the DB on warehouses, channel_connections, memberships, and
--      invitations (per-tenant advisory lock; BYPASSRLS platform roles exempt for seeding).
--  B1  White-label columns, private tenant-branding bucket, admin-only branding updates.

-- ===========================================================================
-- Columns
-- ===========================================================================
ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS legal_name text,
  ADD COLUMN IF NOT EXISTS base_currency char(3),
  ADD COLUMN IF NOT EXISTS timezone text,
  ADD COLUMN IF NOT EXISTS weight_unit text,
  ADD COLUMN IF NOT EXISTS dimension_unit text,
  ADD COLUMN IF NOT EXISTS logo_path text,
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS onboarding_key uuid,
  ADD COLUMN IF NOT EXISTS onboarding_completed_at timestamptz;

ALTER TABLE public.tenants
  ADD CONSTRAINT tenants_base_currency_format CHECK (base_currency IS NULL OR base_currency ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT tenants_weight_unit_check CHECK (weight_unit IS NULL OR weight_unit IN ('kg', 'lb')),
  ADD CONSTRAINT tenants_dimension_unit_check CHECK (dimension_unit IS NULL OR dimension_unit IN ('cm', 'in')),
  ADD CONSTRAINT tenants_accent_color_format CHECK (accent_color IS NULL OR accent_color ~ '^#[0-9a-fA-F]{6}$'),
  ADD CONSTRAINT tenants_name_length CHECK (char_length(name) BETWEEN 2 AND 120),
  ADD CONSTRAINT tenants_footer_length CHECK (
    coalesce(char_length(invoice_footer), 0) <= 1000 AND coalesce(char_length(quote_footer), 0) <= 1000),
  -- Logo objects must live under the tenant's own prefix in the private branding bucket.
  ADD CONSTRAINT tenants_logo_path_scope CHECK (
    logo_path IS NULL OR (logo_path LIKE id::text || '/%' AND logo_path !~ '\.\.' AND char_length(logo_path) <= 200)),
  ADD CONSTRAINT tenants_onboarding_key_unique UNIQUE (created_by, onboarding_key);

COMMENT ON COLUMN public.tenants.logo_url IS 'Deprecated: use logo_path (private bucket object, served via signed URL).';

ALTER TABLE public.plans
  ADD COLUMN IF NOT EXISTS prices_minor jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS display_order smallint NOT NULL DEFAULT 0;
COMMENT ON COLUMN public.plans.prices_minor IS
  'Monthly list price per ISO-4217 currency in integer minor units, e.g. {"INR": 99900, "USD": 1900}.';

ALTER TABLE public.subscriptions
  ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz;
ALTER TABLE public.subscriptions
  ADD CONSTRAINT subscriptions_status_check
    CHECK (status IN ('trialing', 'active', 'past_due', 'canceled')),
  ADD CONSTRAINT subscriptions_provider_check
    CHECK (billing_provider IS NULL OR billing_provider IN ('internal', 'sandbox', 'razorpay', 'stripe'));

-- ===========================================================================
-- Invitations
-- ===========================================================================
CREATE TABLE public.tenant_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  email text NOT NULL,
  role public.tenant_membership_role NOT NULL,
  invited_by uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_invitations_email_format CHECK (
    email = lower(email) AND char_length(email) BETWEEN 3 AND 254 AND email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  CONSTRAINT tenant_invitations_no_platform_role CHECK (role <> 'super_admin'),
  CONSTRAINT tenant_invitations_terminal CHECK (accepted_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX tenant_invitations_pending_key
  ON public.tenant_invitations (tenant_id, email) WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX tenant_invitations_tenant_idx ON public.tenant_invitations (tenant_id, created_at DESC);
CREATE INDEX tenant_invitations_email_idx ON public.tenant_invitations (email) WHERE accepted_at IS NULL AND revoked_at IS NULL;

CREATE TRIGGER tenant_invitations_updated_at
BEFORE UPDATE ON public.tenant_invitations
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.tenant_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_invitations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_invitations_admin_select ON public.tenant_invitations
  FOR SELECT USING (app.tenant_matches(tenant_id) AND (SELECT app.current_role()) = 'tenant_admin');
-- Default privileges from 011 granted DML; writes go through RPCs only.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.tenant_invitations FROM app_runtime;
REVOKE ALL ON public.tenant_invitations FROM anon, authenticated;

-- ===========================================================================
-- A1: in-database access-token verification
-- ===========================================================================
-- Optional configuration. hs256_secret is only needed for projects on symmetric signing keys;
-- set it out-of-band (never in a migration). issuer pins the token "iss" when set.
CREATE TABLE app.auth_jwt_config (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  hs256_secret bytea,
  issuer text,
  clock_skew_seconds integer NOT NULL DEFAULT 30 CHECK (clock_skew_seconds BETWEEN 0 AND 300),
  -- Pin accepted algorithms (the token's own "alg" header is attacker-controlled). Projects on
  -- symmetric keys should set '{HS256}' so an asymmetric header cannot skip the HMAC check.
  allowed_algs text[] NOT NULL DEFAULT '{ES256,RS256,HS256}'
    CHECK (allowed_algs <@ '{ES256,RS256,HS256}'::text[] AND cardinality(allowed_algs) > 0),
  -- Optional pin of asymmetric signing key ids (JWKS "kid"); NULL = any kid.
  allowed_kids text[]
);
REVOKE ALL ON app.auth_jwt_config FROM PUBLIC;
INSERT INTO app.auth_jwt_config (id) VALUES (true) ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION app.b64url_decode(p_input text)
RETURNS bytea
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = ''
AS $$
  SELECT pg_catalog.decode(
    pg_catalog.rpad(
      pg_catalog.translate(p_input, '-_', '+/'),
      ((pg_catalog.length(p_input) + 3) / 4) * 4,
      '='
    ),
    'base64'
  );
$$;
REVOKE ALL ON FUNCTION app.b64url_decode(text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.verify_access_token(p_access_token text)
RETURNS TABLE (
  auth_user_id uuid,
  user_id uuid,
  session_id uuid,
  email text,
  email_confirmed boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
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
  SELECT u.id, u.email, (u.email_confirmed_at IS NOT NULL) AS confirmed INTO v_auth
  FROM auth.sessions s
  JOIN auth.users u ON u.id = s.user_id
  WHERE s.id = v_sid
    AND s.user_id = v_sub
    AND (s.not_after IS NULL OR s.not_after > pg_catalog.now())
    AND u.deleted_at IS NULL
    AND (u.banned_until IS NULL OR u.banned_until <= pg_catalog.now())
    AND coalesce(u.is_anonymous, false) = false;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'session is not active' USING ERRCODE = '28000';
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
$$;
REVOKE ALL ON FUNCTION app.verify_access_token(text) FROM PUBLIC;

-- ===========================================================================
-- A2: token-verified request context for login roles
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.set_request_context_jwt(p_access_token text, p_tenant_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid;
BEGIN
  SELECT vt.user_id INTO v_user FROM app.verify_access_token(p_access_token) vt;
  -- Membership, one-shot claim, and signature are enforced by the uuid setter.
  RETURN app.set_request_context(v_user, p_tenant_id);
END;
$$;
REVOKE ALL ON FUNCTION app.set_request_context_jwt(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.set_request_context_jwt(text, uuid) TO app_login, ai_login;

-- Login roles may no longer assert a user id; only the platform owner (tests, tooling) can.
REVOKE EXECUTE ON FUNCTION app.set_request_context(uuid, uuid) FROM app_login, ai_login, service_role;

-- Session bootstrap: memberships of the token's verified user only (one row per membership;
-- a single row with NULL tenant when the user has none yet).
CREATE OR REPLACE FUNCTION app.session_bootstrap(p_access_token text)
RETURNS TABLE (
  user_id uuid,
  email text,
  full_name text,
  is_platform_admin boolean,
  tenant_id uuid,
  tenant_name text,
  tenant_slug text,
  role text,
  onboarding_completed boolean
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
    (t.onboarding_completed_at IS NOT NULL)
  FROM app.verify_access_token(p_access_token) vt
  JOIN public.users pu ON pu.id = vt.user_id
  LEFT JOIN public.tenant_memberships tm ON tm.user_id = vt.user_id
  LEFT JOIN public.tenants t ON t.id = tm.tenant_id
  ORDER BY t.name NULLS LAST, t.id;
$$;
REVOKE ALL ON FUNCTION app.session_bootstrap(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.session_bootstrap(text) TO app_login;

-- Pending invitations addressed to the token's verified, confirmed email.
CREATE OR REPLACE FUNCTION app.session_invitations(p_access_token text)
RETURNS TABLE (
  invitation_id uuid,
  tenant_name text,
  role text,
  expires_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT i.id, t.name, i.role::text, i.expires_at
  FROM app.verify_access_token(p_access_token) vt
  JOIN public.tenant_invitations i ON i.email = vt.email
  JOIN public.tenants t ON t.id = i.tenant_id
  WHERE vt.email_confirmed
    AND i.accepted_at IS NULL
    AND i.revoked_at IS NULL
    AND i.expires_at > pg_catalog.now()
    AND NOT EXISTS (
      SELECT 1 FROM public.tenant_memberships tm
      WHERE tm.tenant_id = i.tenant_id AND tm.user_id = vt.user_id
    )
  ORDER BY i.created_at DESC
  LIMIT 20;
$$;
REVOKE ALL ON FUNCTION app.session_invitations(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.session_invitations(text) TO app_login;

-- ===========================================================================
-- A3: public.users provisioned from Supabase Auth
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.sync_auth_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.email IS NULL OR coalesce(NEW.is_anonymous, false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO public.users (auth_user_id, email, full_name)
  VALUES (
    NEW.id,
    pg_catalog.lower(NEW.email),
    pg_catalog.left(nullif(pg_catalog.btrim(NEW.raw_user_meta_data->>'full_name'), ''), 120)
  )
  ON CONFLICT (auth_user_id) DO UPDATE SET email = EXCLUDED.email;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.sync_auth_user() FROM PUBLIC;

DROP TRIGGER IF EXISTS on_auth_user_sync ON auth.users;
CREATE TRIGGER on_auth_user_sync
AFTER INSERT OR UPDATE OF email ON auth.users
FOR EACH ROW EXECUTE FUNCTION app.sync_auth_user();

INSERT INTO public.users (auth_user_id, email, full_name)
SELECT au.id, lower(au.email), left(nullif(btrim(au.raw_user_meta_data->>'full_name'), ''), 120)
FROM auth.users au
WHERE au.email IS NOT NULL AND NOT coalesce(au.is_anonymous, false)
ON CONFLICT (auth_user_id) DO NOTHING;

-- ===========================================================================
-- P1: tenant_provisioner (definer owner for Phase 2 RPCs)
-- ===========================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tenant_provisioner') THEN
    CREATE ROLE tenant_provisioner NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'tenant_provisioner'
      AND (rolbypassrls OR rolsuper OR rolcreaterole OR rolcreatedb OR rolcanlogin)
  ) THEN
    RAISE EXCEPTION 'tenant_provisioner must be NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEROLE NOCREATEDB';
  END IF;
END $$;
GRANT tenant_provisioner TO postgres;
GRANT USAGE ON SCHEMA public, app TO tenant_provisioner;

GRANT EXECUTE ON FUNCTION
  app.verify_access_token(text),
  app.is_platform_admin(uuid),
  app.current_tenant_id(),
  app.current_role(),
  app.current_app_user_id(),
  app.tenant_matches(uuid),
  app.require_tenant()
TO tenant_provisioner;

GRANT SELECT ON public.plans TO tenant_provisioner;
GRANT SELECT, INSERT, UPDATE (updated_at, onboarding_completed_at) ON public.tenants TO tenant_provisioner;
GRANT SELECT ON public.users TO tenant_provisioner;
GRANT SELECT, INSERT, UPDATE (role), DELETE ON public.tenant_memberships TO tenant_provisioner;
GRANT SELECT, INSERT, UPDATE (revoked_at, accepted_at, accepted_by) ON public.tenant_invitations TO tenant_provisioner;
GRANT SELECT, INSERT, UPDATE ON public.subscriptions TO tenant_provisioner;
GRANT SELECT, INSERT, UPDATE (limit_value) ON public.usage_counters TO tenant_provisioner;
GRANT INSERT ON public.feature_flags, public.tax_profiles TO tenant_provisioner;
GRANT SELECT, INSERT ON public.warehouses, public.channel_connections TO tenant_provisioner;
GRANT SELECT ON public.products TO tenant_provisioner;

-- Role-targeted policies. Only definer RPCs below run as tenant_provisioner.
CREATE POLICY tenants_provisioner_select ON public.tenants FOR SELECT TO tenant_provisioner USING (true);
CREATE POLICY tenants_provisioner_insert ON public.tenants FOR INSERT TO tenant_provisioner
  WITH CHECK (created_by IS NOT NULL AND onboarding_key IS NOT NULL);
CREATE POLICY tenants_provisioner_update ON public.tenants FOR UPDATE TO tenant_provisioner USING (true) WITH CHECK (true);
CREATE POLICY users_provisioner_select ON public.users FOR SELECT TO tenant_provisioner USING (true);
CREATE POLICY tenant_memberships_provisioner_all ON public.tenant_memberships FOR ALL TO tenant_provisioner
  USING (true) WITH CHECK (role <> 'super_admin');
CREATE POLICY tenant_invitations_provisioner_all ON public.tenant_invitations FOR ALL TO tenant_provisioner
  USING (true) WITH CHECK (true);
CREATE POLICY subscriptions_provisioner_all ON public.subscriptions FOR ALL TO tenant_provisioner
  USING (true) WITH CHECK (true);
CREATE POLICY usage_counters_provisioner_all ON public.usage_counters FOR ALL TO tenant_provisioner
  USING (true) WITH CHECK (true);
CREATE POLICY feature_flags_provisioner_insert ON public.feature_flags FOR INSERT TO tenant_provisioner WITH CHECK (true);
CREATE POLICY tax_profiles_provisioner_insert ON public.tax_profiles FOR INSERT TO tenant_provisioner WITH CHECK (true);
CREATE POLICY warehouses_provisioner_rw ON public.warehouses FOR ALL TO tenant_provisioner USING (true) WITH CHECK (true);
CREATE POLICY channel_connections_provisioner_rw ON public.channel_connections FOR ALL TO tenant_provisioner
  USING (true) WITH CHECK (true);
-- Plan downgrade checks count SKUs of the caller's own tenant only.
CREATE POLICY products_provisioner_select ON public.products FOR SELECT TO tenant_provisioner
  USING (app.tenant_matches(tenant_id));

-- Branding: only tenant_admin sessions may update the tenant row.
DROP POLICY IF EXISTS tenants_update_own ON public.tenants;
CREATE POLICY tenants_update_own ON public.tenants
  FOR UPDATE TO app_runtime
  USING (id = (SELECT app.current_tenant_id()) AND (SELECT app.current_role()) = 'tenant_admin')
  WITH CHECK (id = (SELECT app.current_tenant_id()) AND (SELECT app.current_role()) = 'tenant_admin');
REVOKE UPDATE ON public.tenants FROM app_runtime;
GRANT UPDATE (name, accent_color, logo_path, invoice_footer, quote_footer) ON public.tenants TO app_runtime;

-- Locations: only admins and operations managers may write warehouses / stores.
CREATE POLICY warehouses_write_roles_insert ON public.warehouses AS RESTRICTIVE
  FOR INSERT TO app_runtime
  WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));
CREATE POLICY warehouses_write_roles_update ON public.warehouses AS RESTRICTIVE
  FOR UPDATE TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));
CREATE POLICY warehouses_write_roles_delete ON public.warehouses AS RESTRICTIVE
  FOR DELETE TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));

-- ===========================================================================
-- Q1: plan quotas
-- ===========================================================================
-- SECURITY INVOKER on purpose: counts run under the inserting role's own RLS view (app_runtime
-- sees only its tenant; tenant_provisioner sees what its policies allow). BYPASSRLS platform
-- roles (seed, tooling) are exempt. A per-tenant advisory lock serialises concurrent inserts.
CREATE OR REPLACE FUNCTION app.tg_enforce_plan_quota()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_metric text := TG_ARGV[0];
  v_plan record;
  v_limit integer;
  v_used bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND r.rolbypassrls) THEN
    RETURN NEW;
  END IF;

  -- Tenant sessions may only add rows to their own workspace. Checked before taking any
  -- lock or reading plan data so a foreign tenant id can neither contend another tenant's
  -- quota lock nor learn anything about it. The tenant_provisioner definer RPCs authorize
  -- their target tenant themselves (onboarding runs before a tenant context exists).
  IF current_user <> 'tenant_provisioner'
     AND NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('plan_quota:' || NEW.tenant_id::text, 0));

  SELECT p.max_warehouses, p.max_channels, p.max_staff_seats, s.status, s.trial_ends_at
    INTO v_plan
  FROM public.subscriptions s
  JOIN public.plans p ON p.id = s.plan_id
  WHERE s.tenant_id = NEW.tenant_id
    AND s.status IN ('trialing', 'active', 'past_due')
  ORDER BY s.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'no active subscription for this workspace' USING ERRCODE = 'OM010';
  END IF;
  IF v_plan.status = 'trialing' AND v_plan.trial_ends_at IS NOT NULL
     AND v_plan.trial_ends_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'trial has ended; choose a plan to add more resources' USING ERRCODE = 'OM012';
  END IF;

  IF v_metric = 'warehouses' THEN
    v_limit := v_plan.max_warehouses;
    SELECT count(*) INTO v_used FROM public.warehouses w WHERE w.tenant_id = NEW.tenant_id;
  ELSIF v_metric = 'channels' THEN
    v_limit := v_plan.max_channels;
    SELECT count(*) INTO v_used FROM public.channel_connections c WHERE c.tenant_id = NEW.tenant_id;
  ELSIF v_metric = 'seats' THEN
    v_limit := v_plan.max_staff_seats;
    SELECT
      (SELECT count(*) FROM public.tenant_memberships tm WHERE tm.tenant_id = NEW.tenant_id)
      + (SELECT count(*) FROM public.tenant_invitations i
         WHERE i.tenant_id = NEW.tenant_id AND i.accepted_at IS NULL AND i.revoked_at IS NULL
           AND i.expires_at > pg_catalog.now())
    INTO v_used;
  ELSE
    RAISE EXCEPTION 'unknown quota metric %', v_metric USING ERRCODE = '22023';
  END IF;

  IF v_limit IS NOT NULL AND v_used >= v_limit THEN
    RAISE EXCEPTION 'plan quota exceeded for %', v_metric
      USING ERRCODE = 'OM011', DETAIL = pg_catalog.format('%s of %s used', v_used, v_limit);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_enforce_plan_quota() FROM PUBLIC;

CREATE TRIGGER warehouses_plan_quota BEFORE INSERT ON public.warehouses
  FOR EACH ROW EXECUTE FUNCTION app.tg_enforce_plan_quota('warehouses');
CREATE TRIGGER channel_connections_plan_quota BEFORE INSERT ON public.channel_connections
  FOR EACH ROW EXECUTE FUNCTION app.tg_enforce_plan_quota('channels');
CREATE TRIGGER tenant_memberships_plan_quota BEFORE INSERT ON public.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION app.tg_enforce_plan_quota('seats');
CREATE TRIGGER tenant_invitations_plan_quota BEFORE INSERT ON public.tenant_invitations
  FOR EACH ROW EXECUTE FUNCTION app.tg_enforce_plan_quota('seats');

-- ===========================================================================
-- P2: never zero admins (deferred backstop behind the RPC checks)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.tg_keep_tenant_admin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.role IS DISTINCT FROM 'tenant_admin' THEN
    RETURN NULL;
  END IF;
  -- Whole-workspace deletion (platform path) cascades memberships; nothing to protect.
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id) THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.tenant_memberships tm
    JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
    WHERE tm.tenant_id = OLD.tenant_id AND tm.role = 'tenant_admin'
  ) THEN
    RAISE EXCEPTION 'a workspace must keep at least one tenant_admin' USING ERRCODE = 'OM013';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_keep_tenant_admin() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER tenant_memberships_keep_admin
AFTER UPDATE OR DELETE ON public.tenant_memberships
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION app.tg_keep_tenant_admin();

-- ===========================================================================
-- P2: RPCs (all owned by tenant_provisioner below)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.region_for_country(p_country text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_country = 'IN' THEN 'IN'
    WHEN p_country = 'US' THEN 'US'
    WHEN p_country = 'GB' THEN 'UK'
    WHEN p_country = 'AE' THEN 'AE'
    WHEN p_country IN ('AT','BE','BG','HR','CY','CZ','DK','EE','FI','FR','DE','GR','HU','IE','IT',
                       'LV','LT','LU','MT','NL','PL','PT','RO','SK','SI','ES','SE') THEN 'EU'
    ELSE 'GLOBAL'
  END;
$$;
REVOKE ALL ON FUNCTION app.region_for_country(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.region_for_country(text) TO tenant_provisioner, app_runtime;

-- New-tenant onboarding: tenant + owner membership + tax profile + base currency/units +
-- first location + Trial (or Founder, platform admins only) subscription, atomically.
-- Idempotent on (verified user, idempotency_key): a double submit returns the same tenant.
CREATE OR REPLACE FUNCTION app.rpc_onboard_tenant(p_access_token text, p_input jsonb)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid;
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
  SELECT vt.user_id INTO v_user FROM app.verify_access_token(p_access_token) vt;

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
$$;

-- Accept an invitation addressed to the token's verified, confirmed email.
CREATE OR REPLACE FUNCTION app.rpc_accept_invitation(p_access_token text, p_invitation_id uuid)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tok record;
  v_inv record;
BEGIN
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'invitation acceptance cannot run inside a tenant request' USING ERRCODE = '42501';
  END IF;
  SELECT vt.user_id, vt.email, vt.email_confirmed INTO v_tok FROM app.verify_access_token(p_access_token) vt;
  IF NOT v_tok.email_confirmed THEN
    RAISE EXCEPTION 'confirm your email before accepting invitations' USING ERRCODE = '42501';
  END IF;

  SELECT i.id, i.tenant_id, i.email, i.role INTO v_inv
  FROM public.tenant_invitations i
  WHERE i.id = p_invitation_id
    AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > pg_catalog.now()
  FOR UPDATE;
  -- Same error for "not found" and "not yours" (no invitation-id oracle).
  IF NOT FOUND OR v_inv.email IS DISTINCT FROM v_tok.email THEN
    RAISE EXCEPTION 'invitation not found' USING ERRCODE = 'OM002';
  END IF;

  UPDATE public.tenant_invitations
  SET accepted_at = pg_catalog.now(), accepted_by = v_tok.user_id
  WHERE id = v_inv.id;

  INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
  VALUES (v_inv.tenant_id, v_tok.user_id, v_inv.role)
  ON CONFLICT (tenant_id, user_id) DO NOTHING;

  RETURN v_inv.tenant_id;
END;
$$;

-- The role captured at context setup can be stale by the time an RPC runs (a concurrent
-- demotion/removal may have committed). Re-read the actor's own membership under FOR SHARE so
-- it serialises against another admin's FOR UPDATE on that row.
CREATE OR REPLACE FUNCTION app.require_tenant_admin()
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
BEGIN
  IF app.current_role() IS DISTINCT FROM 'tenant_admin' THEN
    RAISE EXCEPTION 'tenant_admin role required' USING ERRCODE = '42501';
  END IF;
  SELECT tm.role::text INTO v_role
  FROM public.tenant_memberships tm
  JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
  WHERE tm.tenant_id = v_tenant AND tm.user_id = app.current_app_user_id()
  FOR SHARE OF tm;
  IF v_role IS DISTINCT FROM 'tenant_admin' THEN
    RAISE EXCEPTION 'tenant_admin role required' USING ERRCODE = '42501';
  END IF;
  RETURN v_tenant;
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_member_invite(p_email text, p_role text)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant_admin();
  v_actor uuid := app.current_app_user_id();
  v_email text := pg_catalog.lower(pg_catalog.btrim(p_email));
  v_id uuid;
BEGIN
  IF v_email IS NULL OR pg_catalog.char_length(v_email) NOT BETWEEN 3 AND 254
     OR v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
    RAISE EXCEPTION 'invalid email' USING ERRCODE = '22023';
  END IF;
  IF p_role IS NULL OR p_role NOT IN
     ('tenant_admin', 'operations_manager', 'warehouse_staff', 'sales_rep', 'viewer') THEN
    RAISE EXCEPTION 'invalid role' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.tenant_memberships tm
    JOIN public.users u ON u.id = tm.user_id
    WHERE tm.tenant_id = v_tenant AND pg_catalog.lower(u.email) = v_email
  ) THEN
    RAISE EXCEPTION 'already a member' USING ERRCODE = 'OM014';
  END IF;

  -- Expired invitations no longer block a fresh one.
  UPDATE public.tenant_invitations SET revoked_at = pg_catalog.now()
  WHERE tenant_id = v_tenant AND email = v_email
    AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at <= pg_catalog.now();
  IF EXISTS (
    SELECT 1 FROM public.tenant_invitations i
    WHERE i.tenant_id = v_tenant AND i.email = v_email
      AND i.accepted_at IS NULL AND i.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'invitation already pending' USING ERRCODE = 'OM015';
  END IF;

  INSERT INTO public.tenant_invitations (tenant_id, email, role, invited_by, expires_at)
  VALUES (v_tenant, v_email, p_role::public.tenant_membership_role, v_actor, pg_catalog.now() + interval '7 days')
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_member_revoke_invitation(p_invitation_id uuid)
RETURNS TABLE (email text, role text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant_admin();
BEGIN
  RETURN QUERY
  UPDATE public.tenant_invitations i SET revoked_at = pg_catalog.now()
  WHERE i.id = p_invitation_id AND i.tenant_id = v_tenant
    AND i.accepted_at IS NULL AND i.revoked_at IS NULL
  RETURNING i.email, i.role::text;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invitation not found' USING ERRCODE = 'OM002';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_member_set_role(p_membership_id uuid, p_role text)
RETURNS TABLE (member_user_id uuid, old_role text, new_role text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant_admin();
  v_actor uuid := app.current_app_user_id();
  v_target record;
  v_admins bigint;
BEGIN
  IF p_role IS NULL OR p_role NOT IN
     ('tenant_admin', 'operations_manager', 'warehouse_staff', 'sales_rep', 'viewer') THEN
    RAISE EXCEPTION 'invalid role' USING ERRCODE = '22023';
  END IF;

  SELECT tm.id, tm.user_id, tm.role::text AS role INTO v_target
  FROM public.tenant_memberships tm
  WHERE tm.id = p_membership_id AND tm.tenant_id = v_tenant
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'member not found' USING ERRCODE = 'OM002';
  END IF;
  -- No self-promotion and no self-demotion: another admin must change your role.
  IF v_target.user_id = v_actor THEN
    RAISE EXCEPTION 'you cannot change your own role' USING ERRCODE = '42501';
  END IF;

  IF v_target.role = 'tenant_admin' AND p_role <> 'tenant_admin' THEN
    PERFORM 1 FROM public.tenant_memberships tm
    WHERE tm.tenant_id = v_tenant AND tm.role = 'tenant_admin'
    ORDER BY tm.id
    FOR UPDATE;
    SELECT count(*) INTO v_admins FROM public.tenant_memberships tm
    JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
    WHERE tm.tenant_id = v_tenant AND tm.role = 'tenant_admin' AND tm.id <> v_target.id;
    IF v_admins < 1 THEN
      RAISE EXCEPTION 'a workspace must keep at least one tenant_admin' USING ERRCODE = 'OM013';
    END IF;
  END IF;

  UPDATE public.tenant_memberships SET role = p_role::public.tenant_membership_role
  WHERE id = v_target.id;

  member_user_id := v_target.user_id;
  old_role := v_target.role;
  new_role := p_role;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_member_remove(p_membership_id uuid)
RETURNS TABLE (member_user_id uuid, old_role text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_actor uuid := app.current_app_user_id();
  v_target record;
  v_admins bigint;
BEGIN
  SELECT tm.id, tm.user_id, tm.role::text AS role INTO v_target
  FROM public.tenant_memberships tm
  WHERE tm.id = p_membership_id AND tm.tenant_id = v_tenant
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'member not found' USING ERRCODE = 'OM002';
  END IF;
  -- Admins remove anyone (re-verified, not the cached role); everyone else may only leave.
  IF v_target.user_id <> v_actor THEN
    PERFORM app.require_tenant_admin();
  END IF;

  IF v_target.role = 'tenant_admin' THEN
    PERFORM 1 FROM public.tenant_memberships tm
    WHERE tm.tenant_id = v_tenant AND tm.role = 'tenant_admin'
    ORDER BY tm.id
    FOR UPDATE;
    SELECT count(*) INTO v_admins FROM public.tenant_memberships tm
    JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
    WHERE tm.tenant_id = v_tenant AND tm.role = 'tenant_admin' AND tm.id <> v_target.id;
    IF v_admins < 1 THEN
      RAISE EXCEPTION 'a workspace must keep at least one tenant_admin' USING ERRCODE = 'OM013';
    END IF;
  END IF;

  DELETE FROM public.tenant_memberships WHERE id = v_target.id;

  member_user_id := v_target.user_id;
  old_role := v_target.role;
  RETURN NEXT;
END;
$$;

-- Plan change after a BillingAdapter confirmation (sandbox in Phase 2). Internal plans are
-- never selectable; downgrades must fit current usage.
CREATE OR REPLACE FUNCTION app.rpc_change_plan(p_plan_code text, p_provider text, p_external_ref text)
RETURNS TABLE (old_plan text, new_plan text, old_status text, new_status text, provider text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant_admin();
  v_target record;
  v_sub record;
  v_count bigint;
BEGIN
  IF p_provider IS NULL OR p_provider NOT IN ('razorpay', 'stripe', 'sandbox') THEN
    RAISE EXCEPTION 'unsupported billing provider' USING ERRCODE = '22023';
  END IF;
  -- A tenant session can only record a simulated (sandbox) subscription, and only for a
  -- Sandbox Mode workspace. Live Razorpay/Stripe activation must come from a signature-verified
  -- billing webhook (system path), never from a tenant-supplied provider string.
  IF p_provider <> 'sandbox' OR NOT EXISTS (
    SELECT 1 FROM public.tenants t WHERE t.id = v_tenant AND t.sandbox_mode
  ) THEN
    RAISE EXCEPTION 'live billing is not configured for this workspace' USING ERRCODE = 'OM018';
  END IF;

  -- Same lock as the quota trigger: a downgrade cannot interleave with a concurrent insert.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('plan_quota:' || v_tenant::text, 0));
  IF p_external_ref IS NULL OR p_external_ref !~ '^[A-Za-z0-9_.:-]{1,120}$' THEN
    RAISE EXCEPTION 'invalid billing reference' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_target FROM public.plans p WHERE p.code = p_plan_code;
  IF NOT FOUND OR v_target.is_internal THEN
    RAISE EXCEPTION 'plan not available' USING ERRCODE = '42501';
  END IF;

  SELECT s.id, s.status, p.code AS plan_code, p.is_internal INTO v_sub
  FROM public.subscriptions s
  JOIN public.plans p ON p.id = s.plan_id
  WHERE s.tenant_id = v_tenant AND s.status IN ('trialing', 'active', 'past_due')
  ORDER BY s.created_at DESC
  LIMIT 1
  FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no active subscription' USING ERRCODE = 'OM010';
  END IF;
  IF v_sub.is_internal THEN
    RAISE EXCEPTION 'founder plan is platform-managed' USING ERRCODE = '42501';
  END IF;
  IF v_sub.plan_code = p_plan_code AND v_sub.status = 'active' THEN
    RAISE EXCEPTION 'already on this plan' USING ERRCODE = 'OM016';
  END IF;

  -- Downgrade guard: the new plan must fit what the workspace already uses.
  SELECT count(*) INTO v_count FROM public.warehouses w WHERE w.tenant_id = v_tenant;
  IF v_target.max_warehouses IS NOT NULL AND v_count > v_target.max_warehouses THEN
    RAISE EXCEPTION 'plan does not fit current usage' USING ERRCODE = 'OM017', DETAIL = 'warehouses';
  END IF;
  SELECT count(*) INTO v_count FROM public.channel_connections c WHERE c.tenant_id = v_tenant;
  IF v_target.max_channels IS NOT NULL AND v_count > v_target.max_channels THEN
    RAISE EXCEPTION 'plan does not fit current usage' USING ERRCODE = 'OM017', DETAIL = 'channels';
  END IF;
  SELECT
    (SELECT count(*) FROM public.tenant_memberships tm WHERE tm.tenant_id = v_tenant)
    + (SELECT count(*) FROM public.tenant_invitations i
       WHERE i.tenant_id = v_tenant AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         AND i.expires_at > pg_catalog.now())
  INTO v_count;
  IF v_target.max_staff_seats IS NOT NULL AND v_count > v_target.max_staff_seats THEN
    RAISE EXCEPTION 'plan does not fit current usage' USING ERRCODE = 'OM017', DETAIL = 'seats';
  END IF;
  SELECT count(*) INTO v_count FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.deleted_at IS NULL;
  IF v_target.max_skus IS NOT NULL AND v_count > v_target.max_skus THEN
    RAISE EXCEPTION 'plan does not fit current usage' USING ERRCODE = 'OM017', DETAIL = 'skus';
  END IF;

  UPDATE public.subscriptions SET
    plan_id = v_target.id,
    status = 'active',
    billing_provider = p_provider,
    external_subscription_id = p_external_ref,
    current_period_start = pg_catalog.now(),
    current_period_end = pg_catalog.now() + interval '1 month',
    trial_ends_at = NULL
  WHERE id = v_sub.id;

  UPDATE public.usage_counters SET limit_value = v_target.max_monthly_orders
  WHERE tenant_id = v_tenant AND metric_key = 'monthly_orders'
    AND period_start = pg_catalog.date_trunc('month', pg_catalog.now());

  old_plan := v_sub.plan_code;
  new_plan := v_target.code;
  old_status := v_sub.status;
  new_status := 'active';
  provider := p_provider;
  RETURN NEXT;
END;
$$;

-- Ownership: non-bypass tenant_provisioner (CREATE granted only for the ALTER, then removed).
GRANT CREATE ON SCHEMA app TO tenant_provisioner;
ALTER FUNCTION app.rpc_onboard_tenant(text, jsonb) OWNER TO tenant_provisioner;
ALTER FUNCTION app.rpc_accept_invitation(text, uuid) OWNER TO tenant_provisioner;
ALTER FUNCTION app.require_tenant_admin() OWNER TO tenant_provisioner;
ALTER FUNCTION app.rpc_member_invite(text, text) OWNER TO tenant_provisioner;
ALTER FUNCTION app.rpc_member_revoke_invitation(uuid) OWNER TO tenant_provisioner;
ALTER FUNCTION app.rpc_member_set_role(uuid, text) OWNER TO tenant_provisioner;
ALTER FUNCTION app.rpc_member_remove(uuid) OWNER TO tenant_provisioner;
ALTER FUNCTION app.rpc_change_plan(text, text, text) OWNER TO tenant_provisioner;
ALTER FUNCTION app.tg_keep_tenant_admin() OWNER TO tenant_provisioner;
REVOKE CREATE ON SCHEMA app FROM tenant_provisioner;

REVOKE ALL ON FUNCTION
  app.rpc_onboard_tenant(text, jsonb),
  app.rpc_accept_invitation(text, uuid),
  app.require_tenant_admin(),
  app.rpc_member_invite(text, text),
  app.rpc_member_revoke_invitation(uuid),
  app.rpc_member_set_role(uuid, text),
  app.rpc_member_remove(uuid),
  app.rpc_change_plan(text, text, text)
FROM PUBLIC, anon, authenticated, service_role;

-- Token-authenticated RPCs: called by the login role before any tenant context exists.
GRANT EXECUTE ON FUNCTION app.rpc_onboard_tenant(text, jsonb), app.rpc_accept_invitation(text, uuid)
  TO app_login;
-- Context-authenticated RPCs: called inside withTenant() as app_runtime.
GRANT EXECUTE ON FUNCTION
  app.rpc_member_invite(text, text),
  app.rpc_member_revoke_invitation(uuid),
  app.rpc_member_set_role(uuid, text),
  app.rpc_member_remove(uuid),
  app.rpc_change_plan(text, text, text)
TO app_runtime;

-- ===========================================================================
-- Action log: Phase 2 visibility + non-session allowlist
-- ===========================================================================
-- Operations managers additionally see location changes; never billing/auth/member/credential.
CREATE OR REPLACE FUNCTION app.settings_audit_action_visible(p_role text, p_action text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_role = 'tenant_admin' THEN true
    WHEN p_role = 'operations_manager' THEN
      p_action ~ '^(catalog|stock|location|marketplace|order|pos|invoice|crm|quote|courier|shipment|alert|export)\.'
      AND p_action !~* 'credential'
    ELSE false
  END;
$$;

-- Unauthenticated denials are recorded by audit_writer (auth.access_denied).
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
    'quote.accepted', 'quote.converted', 'webhook.received'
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
REVOKE ALL ON FUNCTION app.audit_log_nonsession(text, text, text, text, uuid, text, text, jsonb, jsonb, jsonb, uuid)
  FROM PUBLIC, anon, authenticated, app_runtime, app_login, service_role;
GRANT EXECUTE ON FUNCTION app.audit_log_nonsession(text, text, text, text, uuid, text, text, jsonb, jsonb, jsonb, uuid)
  TO audit_writer;

DROP POLICY IF EXISTS audit_logs_writer_insert ON public.audit_logs;
CREATE POLICY audit_logs_writer_insert ON public.audit_logs
  FOR INSERT TO audit_writer
  WITH CHECK (
    actor_type IN ('system', 'webhook', 'public_link')
    AND actor_user_id IS NULL
    AND impersonator_id IS NULL
    AND status IN ('success', 'denied', 'failed')
    AND action IN (
      'auth.login_failed', 'auth.login', 'auth.logout', 'auth.access_denied',
      'quote.accepted', 'quote.converted', 'webhook.received'
    )
  );

-- ===========================================================================
-- B1: private branding bucket (server uploads + signed URLs only)
-- ===========================================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('tenant-branding', 'tenant-branding', false, 524288, ARRAY['image/png', 'image/jpeg', 'image/webp'])
ON CONFLICT (id) DO UPDATE SET public = false;

-- ===========================================================================
-- Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
BEGIN
  IF pg_has_role('app_login', 'tenant_provisioner', 'MEMBER') THEN
    RAISE EXCEPTION 'app_login must not be able to assume tenant_provisioner';
  END IF;
  IF has_function_privilege('app_login', 'app.set_request_context(uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'app_login must not assert user ids directly';
  END IF;
  IF has_table_privilege('app_runtime', 'public.tenant_invitations', 'INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'app_runtime must not write tenant_invitations';
  END IF;
  FOR r IN
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
           EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid) AS has_policy
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF NOT (r.relrowsecurity AND r.relforcerowsecurity AND r.has_policy) THEN
      RAISE EXCEPTION 'RLS coverage gap on public.%', r.relname;
    END IF;
  END LOOP;
END $$;
