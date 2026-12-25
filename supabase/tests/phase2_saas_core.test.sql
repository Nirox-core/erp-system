-- Phase 2 SaaS core: in-DB token verification, onboarding, members, quotas, plans, branding.
-- Same convention as rls_smoke: each DO block RAISEs on failure; one pgTAP `ok` at the end.
-- Everything runs in one transaction and is rolled back.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);

GRANT app_login TO postgres;
GRANT audit_writer TO postgres;

-- ---------------------------------------------------------------------------
-- Token helpers (HS256 path is fully verifiable in-DB; secret is rolled back)
-- ---------------------------------------------------------------------------
UPDATE app.auth_jwt_config SET hs256_secret = convert_to('phase2-test-secret-not-for-prod', 'UTF8');

CREATE FUNCTION pg_temp.b64url(p bytea) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT rtrim(translate(replace(encode(p, 'base64'), E'\n', ''), '+/', '-_'), '=');
$$;

CREATE FUNCTION pg_temp.mint(p_sub uuid, p_sid uuid, p_exp_offset integer DEFAULT 600,
                             p_aud text DEFAULT 'authenticated', p_alg text DEFAULT 'HS256')
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_h text := pg_temp.b64url(convert_to(json_build_object('alg', p_alg, 'typ', 'JWT', 'kid', 'test-kid')::text, 'UTF8'));
  v_p text := pg_temp.b64url(convert_to(json_build_object(
    'sub', p_sub, 'session_id', p_sid, 'aud', p_aud, 'role', 'authenticated',
    'exp', floor(extract(epoch FROM now())) + p_exp_offset,
    'iat', floor(extract(epoch FROM now())) - 5,
    'aal', 'aal2', 'is_anonymous', false)::text, 'UTF8'));
  v_secret bytea;
BEGIN
  SELECT hs256_secret INTO v_secret FROM app.auth_jwt_config;
  RETURN v_h || '.' || v_p || '.' ||
    pg_temp.b64url(extensions.hmac(convert_to(v_h || '.' || v_p, 'UTF8'), v_secret, 'sha256'));
END $$;

-- Auth users + live sessions (trigger provisions public.users).
INSERT INTO auth.users (id, email, email_confirmed_at, aud, role) VALUES
  ('a2000000-0000-4000-8000-000000000001', 'owner@p2.test', now(), 'authenticated', 'authenticated'),
  ('a2000000-0000-4000-8000-000000000002', 'ops@p2.test', now(), 'authenticated', 'authenticated'),
  ('a2000000-0000-4000-8000-000000000003', 'invitee@p2.test', now(), 'authenticated', 'authenticated'),
  ('a2000000-0000-4000-8000-000000000004', 'stranger@p2.test', now(), 'authenticated', 'authenticated');
-- Owners need the second step (migration 032), so everyone here has an authenticator and passed it.
INSERT INTO auth.mfa_factors (id, user_id, friendly_name, factor_type, status, secret, created_at, updated_at)
SELECT gen_random_uuid(), id, 'app', 'totp', 'verified', 'GEZDGNBVGY3TQOJQ', now(), now() FROM auth.users WHERE email LIKE '%@p2.test';
INSERT INTO auth.sessions (id, user_id, created_at, aal)
SELECT x.id::uuid, x.user_id::uuid, x.at, 'aal2' FROM (VALUES
  ('a3000000-0000-4000-8000-000000000001', 'a2000000-0000-4000-8000-000000000001', now()),
  ('a3000000-0000-4000-8000-000000000002', 'a2000000-0000-4000-8000-000000000002', now()),
  ('a3000000-0000-4000-8000-000000000003', 'a2000000-0000-4000-8000-000000000003', now()),
  ('a3000000-0000-4000-8000-000000000004', 'a2000000-0000-4000-8000-000000000004', now())) x(id, user_id, at);

DO $$
BEGIN
  PERFORM set_config('test.tok_owner', pg_temp.mint('a2000000-0000-4000-8000-000000000001', 'a3000000-0000-4000-8000-000000000001'), true);
  PERFORM set_config('test.tok_ops', pg_temp.mint('a2000000-0000-4000-8000-000000000002', 'a3000000-0000-4000-8000-000000000002'), true);
  PERFORM set_config('test.tok_invitee', pg_temp.mint('a2000000-0000-4000-8000-000000000003', 'a3000000-0000-4000-8000-000000000003'), true);
  PERFORM set_config('test.tok_stranger', pg_temp.mint('a2000000-0000-4000-8000-000000000004', 'a3000000-0000-4000-8000-000000000004'), true);
  PERFORM set_config('test.owner_uid', (SELECT id::text FROM public.users WHERE auth_user_id = 'a2000000-0000-4000-8000-000000000001'), true);
  PERFORM set_config('test.ops_uid', (SELECT id::text FROM public.users WHERE auth_user_id = 'a2000000-0000-4000-8000-000000000002'), true);
  IF current_setting('test.owner_uid', true) IS NULL OR current_setting('test.owner_uid') = '' THEN
    RAISE EXCEPTION 'FAIL: auth.users trigger did not provision public.users';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- A1: token verification
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_tok text := current_setting('test.tok_owner');
  v_parts text[] := string_to_array(current_setting('test.tok_owner'), '.');
  v_uid uuid;
BEGIN
  SELECT user_id INTO v_uid FROM app.verify_access_token(v_tok);
  IF v_uid::text IS DISTINCT FROM current_setting('test.owner_uid') THEN
    RAISE EXCEPTION 'FAIL: valid HS256 token not mapped to its user';
  END IF;

  -- Tampered payload (sub swapped to another user) with the original signature.
  BEGIN
    PERFORM app.verify_access_token(
      v_parts[1] || '.' ||
      split_part(pg_temp.mint('a2000000-0000-4000-8000-000000000004', 'a3000000-0000-4000-8000-000000000001'), '.', 2)
      || '.' || v_parts[3]);
    RAISE EXCEPTION 'FAIL: tampered token accepted';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;

  -- Session belongs to a different user than sub.
  BEGIN
    PERFORM app.verify_access_token(pg_temp.mint('a2000000-0000-4000-8000-000000000004', 'a3000000-0000-4000-8000-000000000001'));
    RAISE EXCEPTION 'FAIL: token bound to another user''s session accepted';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;

  -- Expired.
  BEGIN
    PERFORM app.verify_access_token(pg_temp.mint('a2000000-0000-4000-8000-000000000001', 'a3000000-0000-4000-8000-000000000001', -10));
    RAISE EXCEPTION 'FAIL: expired token accepted';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;

  -- Wrong audience.
  BEGIN
    PERFORM app.verify_access_token(pg_temp.mint('a2000000-0000-4000-8000-000000000001', 'a3000000-0000-4000-8000-000000000001', 600, 'anon'));
    RAISE EXCEPTION 'FAIL: wrong audience accepted';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;

  -- alg=none / garbage.
  BEGIN
    PERFORM app.verify_access_token(pg_temp.mint('a2000000-0000-4000-8000-000000000001', 'a3000000-0000-4000-8000-000000000001', 600, 'authenticated', 'none'));
    RAISE EXCEPTION 'FAIL: alg none accepted';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;
  BEGIN
    PERFORM app.verify_access_token('not.a.jwt');
    RAISE EXCEPTION 'FAIL: garbage token accepted';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;

  -- Asymmetric token with no live session (unknown session id) is rejected.
  BEGIN
    PERFORM app.verify_access_token(pg_temp.mint('a2000000-0000-4000-8000-000000000001', gen_random_uuid(), 600, 'authenticated', 'ES256'));
    RAISE EXCEPTION 'FAIL: ES256 token without a live session accepted';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;
END $$;

-- Revoked session (sign-out) fails closed even before exp.
SAVEPOINT revoke_session;
DELETE FROM auth.sessions WHERE id = 'a3000000-0000-4000-8000-000000000004';
DO $$
BEGIN
  PERFORM app.verify_access_token(current_setting('test.tok_stranger'));
  RAISE EXCEPTION 'FAIL: token for a signed-out session accepted';
EXCEPTION WHEN invalid_authorization_specification THEN NULL;
END $$;
ROLLBACK TO SAVEPOINT revoke_session;

-- ---------------------------------------------------------------------------
-- Onboarding as the login role (token-authenticated RPC)
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_login;
DO $$
DECLARE
  v_payload jsonb := jsonb_build_object(
    'idempotency_key', 'c0000000-0000-4000-8000-000000000001',
    'business_name', 'Phase Two Traders',
    'country_code', 'GB',
    'base_currency', 'GBP',
    'timezone', 'Europe/London',
    'weight_unit', 'kg',
    'dimension_unit', 'cm',
    'tax', jsonb_build_object('regime', 'UK_VAT', 'tax_id', 'GB123456789', 'prices_include_tax', true),
    'location', jsonb_build_object('code', 'LDN-01', 'name', 'London Store', 'is_retail_store', true,
                                   'address', jsonb_build_object('city', 'London')),
    'channel_mode', 'sandbox'
  );
  v_t1 uuid;
  v_t2 uuid;
BEGIN
  -- The login role cannot assert an arbitrary user id any more.
  BEGIN
    PERFORM app.set_request_context(current_setting('test.owner_uid')::uuid, gen_random_uuid());
    RAISE EXCEPTION 'FAIL: app_login can call the uuid context setter';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.verify_access_token(current_setting('test.tok_owner'));
    RAISE EXCEPTION 'FAIL: app_login can call verify_access_token directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  v_t1 := app.rpc_onboard_tenant(current_setting('test.tok_owner'), v_payload);
  v_t2 := app.rpc_onboard_tenant(current_setting('test.tok_owner'), v_payload);
  IF v_t1 IS DISTINCT FROM v_t2 THEN
    RAISE EXCEPTION 'FAIL: onboarding replay created a second tenant';
  END IF;
  PERFORM set_config('test.tenant', v_t1::text, true);

  -- Founder plan is platform-managed.
  BEGIN
    PERFORM app.rpc_onboard_tenant(current_setting('test.tok_owner'),
      v_payload || jsonb_build_object('idempotency_key', gen_random_uuid(), 'plan_code', 'founder_internal'));
    RAISE EXCEPTION 'FAIL: non-admin onboarded onto the founder plan';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Validation.
  BEGIN
    PERFORM app.rpc_onboard_tenant(current_setting('test.tok_owner'),
      v_payload || jsonb_build_object('idempotency_key', gen_random_uuid(), 'timezone', 'Mars/Olympus'));
    RAISE EXCEPTION 'FAIL: unknown timezone accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_onboard_tenant(current_setting('test.tok_owner'),
      v_payload || jsonb_build_object('idempotency_key', gen_random_uuid(),
        'location', jsonb_build_object('code', 'x', 'name', 'Bad')));
    RAISE EXCEPTION 'FAIL: invalid location code accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  -- Forged token cannot onboard.
  BEGIN
    PERFORM app.rpc_onboard_tenant('eyJhbGciOiJub25lIn0.e30.x', v_payload);
    RAISE EXCEPTION 'FAIL: onboarding with a forged token';
  EXCEPTION WHEN invalid_authorization_specification THEN NULL;
  END;
END $$;
RESET ROLE;

DO $$
DECLARE
  v_t uuid := current_setting('test.tenant')::uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.tenant_memberships
                 WHERE tenant_id = v_t AND user_id = current_setting('test.owner_uid')::uuid AND role = 'tenant_admin') THEN
    RAISE EXCEPTION 'FAIL: onboarding did not create the owner membership';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tax_profiles WHERE tenant_id = v_t AND is_default AND tax_regime = 'UK_VAT') THEN
    RAISE EXCEPTION 'FAIL: onboarding did not create the default tax profile';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses WHERE tenant_id = v_t AND code = 'LDN-01' AND is_retail_store) THEN
    RAISE EXCEPTION 'FAIL: onboarding did not create the first location';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
                 WHERE s.tenant_id = v_t AND s.status = 'trialing' AND p.code = 'starter' AND s.trial_ends_at > now()) THEN
    RAISE EXCEPTION 'FAIL: onboarding did not start a Starter trial';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants WHERE id = v_t AND base_currency = 'GBP'
                 AND sandbox_mode AND onboarding_completed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'FAIL: tenant currency / sandbox flags not set';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.channel_connections WHERE tenant_id = v_t AND sandbox AND region = 'UK') THEN
    RAISE EXCEPTION 'FAIL: sandbox channel not created';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Session bootstrap only returns the token user's memberships
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_login;
DO $$
DECLARE
  n integer;
BEGIN
  SELECT count(*) INTO n FROM app.session_bootstrap(current_setting('test.tok_owner'))
  WHERE tenant_id = current_setting('test.tenant')::uuid AND role = 'tenant_admin';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: bootstrap missing owner membership'; END IF;
  SELECT count(*) INTO n FROM app.session_bootstrap(current_setting('test.tok_stranger')) WHERE tenant_id IS NOT NULL;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: bootstrap leaked memberships to a stranger'; END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Members: invite, seat quota, self-protection, last-admin guard (owner context)
-- ---------------------------------------------------------------------------
SAVEPOINT owner_ctx;
SET LOCAL ROLE app_login;
SELECT app.set_request_context_jwt(current_setting('test.tok_owner'), current_setting('test.tenant')::uuid);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_inv uuid;
  v_own uuid;
BEGIN
  IF app.current_role() IS DISTINCT FROM 'tenant_admin' THEN
    RAISE EXCEPTION 'FAIL: JWT context did not resolve tenant_admin';
  END IF;

  v_inv := app.rpc_member_invite('Invitee@P2.test', 'operations_manager');
  PERFORM set_config('test.invitation', v_inv::text, true);
  PERFORM app.rpc_member_invite('second@p2.test', 'viewer');

  -- Starter = 3 seats: owner + 2 pending invitations is full.
  BEGIN
    PERFORM app.rpc_member_invite('third@p2.test', 'viewer');
    RAISE EXCEPTION 'FAIL: seat quota not enforced';
  EXCEPTION WHEN SQLSTATE 'OM011' THEN NULL;
  END;
  -- Duplicate pending invitation.
  BEGIN
    PERFORM app.rpc_member_invite('invitee@p2.test', 'viewer');
    RAISE EXCEPTION 'FAIL: duplicate invitation accepted';
  EXCEPTION WHEN SQLSTATE 'OM015' THEN NULL;
  END;

  -- Owner cannot change or demote themself, nor remove the last admin.
  SELECT id INTO v_own FROM public.tenant_memberships
  WHERE tenant_id = app.current_tenant_id() AND user_id = app.current_app_user_id();
  BEGIN
    PERFORM app.rpc_member_set_role(v_own, 'viewer');
    RAISE EXCEPTION 'FAIL: self role change allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_member_remove(v_own);
    RAISE EXCEPTION 'FAIL: last admin removed';
  EXCEPTION WHEN SQLSTATE 'OM013' THEN NULL;
  END;

  -- Direct writes stay blocked for tenant sessions.
  BEGIN
    INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
    VALUES (app.current_tenant_id(), current_setting('test.ops_uid')::uuid, 'tenant_admin');
    RAISE EXCEPTION 'FAIL: runtime inserted a membership directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Cross-tenant insert: rejected as a tenant violation before any quota lock/lookup.
  BEGIN
    INSERT INTO public.warehouses (tenant_id, code, name)
    VALUES ('b0000000-0000-4000-8000-000000000001', 'X-HACK', 'Cross tenant');
    RAISE EXCEPTION 'FAIL: cross-tenant warehouse insert allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Warehouses quota (Starter = 2): onboarding used 1.
  INSERT INTO public.warehouses (tenant_id, code, name) VALUES (app.current_tenant_id(), 'LDN-02', 'Second');
  BEGIN
    INSERT INTO public.warehouses (tenant_id, code, name) VALUES (app.current_tenant_id(), 'LDN-03', 'Third');
    RAISE EXCEPTION 'FAIL: warehouse quota not enforced';
  EXCEPTION WHEN SQLSTATE 'OM011' THEN NULL;
  END;

  -- Branding update allowed for admins; logo must stay under the tenant prefix.
  UPDATE public.tenants SET accent_color = '#16a34a' WHERE id = app.current_tenant_id();
  IF NOT FOUND THEN RAISE EXCEPTION 'FAIL: admin branding update blocked'; END IF;
  BEGIN
    UPDATE public.tenants SET logo_path = 'b0000000-0000-4000-8000-000000000001/logo.png'
    WHERE id = app.current_tenant_id();
    RAISE EXCEPTION 'FAIL: cross-tenant logo path accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.tenants SET slug = 'hijack' WHERE id = app.current_tenant_id();
    RAISE EXCEPTION 'FAIL: tenant slug writable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Plans: internal plan never selectable; valid upgrade succeeds.
  BEGIN
    PERFORM app.rpc_change_plan('founder_internal', 'sandbox', 'sbx_test_1');
    RAISE EXCEPTION 'FAIL: tenant selected the internal plan';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- A tenant session can never record a live provider (activation is webhook-only).
  BEGIN
    PERFORM app.rpc_change_plan('growth', 'stripe', 'sub_forged_123');
    RAISE EXCEPTION 'FAIL: tenant recorded a live stripe subscription';
  EXCEPTION WHEN SQLSTATE 'OM018' THEN NULL;
  END;
  PERFORM app.rpc_change_plan('growth', 'sandbox', 'sbx_stripe_sub_123');
  IF NOT EXISTS (SELECT 1 FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
                 WHERE s.tenant_id = app.current_tenant_id() AND p.code = 'growth' AND s.status = 'active') THEN
    RAISE EXCEPTION 'FAIL: plan change not applied';
  END IF;
  BEGIN
    UPDATE public.subscriptions SET status = 'active' WHERE tenant_id = app.current_tenant_id();
    RAISE EXCEPTION 'FAIL: runtime can write subscriptions directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
-- Roll back so the one-shot context claim is released for the next session below.
ROLLBACK TO SAVEPOINT owner_ctx;

-- ---------------------------------------------------------------------------
-- Invitations: only the addressed, verified email can accept
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_inv uuid;
BEGIN
  INSERT INTO public.tenant_invitations (tenant_id, email, role, invited_by, expires_at)
  VALUES (current_setting('test.tenant')::uuid, 'invitee@p2.test', 'operations_manager',
          current_setting('test.owner_uid')::uuid, now() + interval '7 days')
  RETURNING id INTO v_inv;
  PERFORM set_config('test.invitation', v_inv::text, true);
END $$;
SET LOCAL ROLE app_login;
DO $$
DECLARE
  v_t uuid;
BEGIN
  BEGIN
    PERFORM app.rpc_accept_invitation(current_setting('test.tok_stranger'), current_setting('test.invitation')::uuid);
    RAISE EXCEPTION 'FAIL: invitation accepted by another email';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  v_t := app.rpc_accept_invitation(current_setting('test.tok_invitee'), current_setting('test.invitation')::uuid);
  IF v_t::text IS DISTINCT FROM current_setting('test.tenant') THEN
    RAISE EXCEPTION 'FAIL: acceptance returned the wrong tenant';
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Non-admin member cannot manage members, plans, or branding
-- ---------------------------------------------------------------------------
SAVEPOINT member_ctx;
SET LOCAL ROLE app_login;
SELECT app.set_request_context_jwt(current_setting('test.tok_invitee'), current_setting('test.tenant')::uuid);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n integer;
BEGIN
  IF app.current_role() IS DISTINCT FROM 'operations_manager' THEN
    RAISE EXCEPTION 'FAIL: accepted invitation role not applied (got %)', app.current_role();
  END IF;
  BEGIN
    PERFORM app.rpc_member_invite('x@p2.test', 'tenant_admin');
    RAISE EXCEPTION 'FAIL: non-admin invited a member';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_change_plan('scale', 'stripe', 'sub_x');
    RAISE EXCEPTION 'FAIL: non-admin changed the plan';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.tenants SET accent_color = '#000000' WHERE id = app.current_tenant_id();
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: non-admin updated branding'; END IF;
  SELECT count(*) INTO n FROM public.tenant_invitations;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: non-admin can read invitations'; END IF;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT member_ctx;

-- Cross-tenant: the owner's token cannot open a tenant they do not belong to.
SAVEPOINT cross_ctx;
SET LOCAL ROLE app_login;
DO $$
BEGIN
  PERFORM app.set_request_context_jwt(current_setting('test.tok_owner'), 'b0000000-0000-4000-8000-000000000001');
  RAISE EXCEPTION 'FAIL: context opened for a non-member tenant';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT cross_ctx;

-- ---------------------------------------------------------------------------
-- Deferred backstop: even the platform owner cannot leave a tenant with zero admins
-- ---------------------------------------------------------------------------
SAVEPOINT backstop;
SET CONSTRAINTS public.tenant_memberships_keep_admin IMMEDIATE;
DO $$
BEGIN
  DELETE FROM public.tenant_memberships
  WHERE tenant_id = current_setting('test.tenant')::uuid AND role = 'tenant_admin';
  RAISE EXCEPTION 'FAIL: last tenant_admin deleted';
EXCEPTION WHEN SQLSTATE 'OM013' THEN NULL;
END $$;
ROLLBACK TO SAVEPOINT backstop;

-- ---------------------------------------------------------------------------
-- Non-session audit: unauthenticated denials are writable by audit_writer only
-- ---------------------------------------------------------------------------
SET LOCAL ROLE audit_writer;
DO $$
BEGIN
  PERFORM app.audit_log_nonsession(
    'system', 'auth.access_denied', 'route', '/settings/billing', NULL,
    'Unauthenticated request denied', 'denied', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, NULL);
END $$;
RESET ROLE;

SELECT ok(true, 'phase 2 SaaS core: token verification, onboarding, members, quotas, plans, branding');
SELECT * FROM finish();
ROLLBACK;
