-- Migration 033: shared sign-in limits, security alerts, security events, retention (Stage 1, Part D)
--
--   A  Attempt limits for sign-in and reset links, shared by all app instances (hashes only)
--   B  One email per problem and time window (app errors, failed jobs, security alerts)
--   C  Sign-in audit rows in the workspace of a known account
--   D  security.alert: in-app alert for owners, written with the audit row that caused it
--   E  Security events for the workspace and for /admin
--   F  Retention: jobs.run_retention_cleanup(), as a role that has no right on any statutory table
--
-- Rollback: select cron.unschedule('oms-retention-cleanup'); drop the trigger, functions, tables, index, policies and
-- roles added here; re-create app.audit_log_nonsession (032), app.notify_event_valid / _roles / _list_link (026),
-- app.tg_notification_rules_validate, app.tg_notification_delivery_logs_immutable (023), app.tg_sync_logs_immutable (017).

SET lock_timeout = '10s';

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['security_guard', 'retention_worker'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE', r);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)) THEN
      RAISE EXCEPTION '% must be NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEROLE NOCREATEDB', r;
    END IF;
    EXECUTE format('GRANT %I TO postgres', r);
  END LOOP;
END $$;
GRANT USAGE ON SCHEMA public, app TO security_guard, retention_worker;

-- ===========================================================================
-- A. Attempt limits (sliding window)
-- ===========================================================================
CREATE TABLE app.auth_rate_limits (
  scope text NOT NULL CHECK (scope IN ('sign_in', 'password_reset', 'reset_confirm')),
  key_hash text NOT NULL CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  hits timestamptz[] NOT NULL DEFAULT '{}',
  limited_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key_hash)
);
COMMENT ON TABLE app.auth_rate_limits IS 'Attempts of the last 15 minutes per scope and SHA-256 of a client address or an email address. Never the address itself.';

-- The limits live here, so a caller cannot choose them.
CREATE FUNCTION app.auth_rate_limit_max(p_scope text, p_kind text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_scope || ':' || p_kind
    WHEN 'sign_in:client' THEN 30 WHEN 'sign_in:account' THEN 10
    WHEN 'password_reset:client' THEN 10 WHEN 'password_reset:account' THEN 3
    WHEN 'reset_confirm:client' THEN 10
  END;
$$;

-- Counts and checks in one step, under row locks, so parallel requests cannot get around it. A refused attempt is not
-- counted: waiting always helps. hit_limit_now is true for one refused attempt per key and window.
CREATE FUNCTION app.auth_rate_limit_take(p_scope text, p_client_hash text, p_account_hash text DEFAULT NULL)
RETURNS TABLE (allowed boolean, remaining integer, retry_after_seconds integer, hit_limit_now boolean, limited_by text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  v_window constant interval := interval '15 minutes';
  v_client_max integer := app.auth_rate_limit_max(p_scope, 'client');
  v_account_max integer := app.auth_rate_limit_max(p_scope, 'account');
  v_now timestamptz;
  v_k record;
  v_row app.auth_rate_limits;
  v_fresh timestamptz[];
  v_denied boolean := false;
BEGIN
  IF v_client_max IS NULL OR p_client_hash IS NULL OR (p_account_hash IS NULL) <> (v_account_max IS NULL) THEN
    RAISE EXCEPTION 'invalid rate limit scope or key' USING ERRCODE = '22023';
  END IF;
  -- Always in the same order, so two attempts cannot wait for each other.
  FOR v_k IN SELECT k.h FROM pg_catalog.unnest(ARRAY[p_client_hash, p_account_hash]) k(h) WHERE k.h IS NOT NULL ORDER BY k.h LOOP
    INSERT INTO app.auth_rate_limits AS l (scope, key_hash) VALUES (p_scope, v_k.h)
    ON CONFLICT (scope, key_hash) DO UPDATE SET updated_at = l.updated_at;
  END LOOP;
  v_now := pg_catalog.clock_timestamp();

  retry_after_seconds := 0;
  hit_limit_now := false;
  FOR v_k IN SELECT k.h, k.kind, k.max FROM (VALUES (p_client_hash, 'client', v_client_max), (p_account_hash, 'account', v_account_max)) k(h, kind, max)
             WHERE k.h IS NOT NULL LOOP
    SELECT l.* INTO STRICT v_row FROM app.auth_rate_limits l WHERE l.scope = p_scope AND l.key_hash = v_k.h;
    v_fresh := ARRAY(SELECT h FROM pg_catalog.unnest(v_row.hits) h WHERE h > v_now - v_window ORDER BY h);
    UPDATE app.auth_rate_limits l SET hits = v_fresh, updated_at = v_now WHERE l.scope = p_scope AND l.key_hash = v_k.h;
    IF pg_catalog.cardinality(v_fresh) >= v_k.max THEN
      v_denied := true;
      limited_by := v_k.kind;
      retry_after_seconds := greatest(retry_after_seconds, 1, pg_catalog.ceil(extract(epoch FROM v_fresh[1] + v_window - v_now))::integer);
      IF v_row.limited_at IS NULL OR v_row.limited_at <= v_now - v_window THEN
        hit_limit_now := true;
        UPDATE app.auth_rate_limits l SET limited_at = v_now WHERE l.scope = p_scope AND l.key_hash = v_k.h;
      END IF;
    ELSE
      remaining := least(coalesce(remaining, v_k.max), v_k.max - pg_catalog.cardinality(v_fresh) - 1);
    END IF;
  END LOOP;

  allowed := NOT v_denied;
  IF v_denied THEN
    remaining := 0;
  ELSE
    UPDATE app.auth_rate_limits l SET hits = l.hits || v_now
    WHERE l.scope = p_scope AND l.key_hash IN (p_client_hash, p_account_hash);
  END IF;
  RETURN NEXT;
END;
$$;

-- After a correct password: the account starts at zero, and the client gets this one attempt back.
CREATE FUNCTION app.auth_rate_limit_release(p_scope text, p_client_hash text, p_account_hash text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
  DELETE FROM app.auth_rate_limits l WHERE l.scope = p_scope AND l.key_hash = p_account_hash;
  UPDATE app.auth_rate_limits l SET hits = l.hits[1:pg_catalog.cardinality(l.hits) - 1] WHERE l.scope = p_scope AND l.key_hash = p_client_hash;
$$;

-- ===========================================================================
-- B. One email per problem and window
-- ===========================================================================
CREATE TABLE app.ops_alert_dedupe (
  kind text NOT NULL CHECK (kind IN ('app_error', 'job_failed', 'security_change', 'security_sign_in')),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  sent_at timestamptz NOT NULL DEFAULT now(),
  suppressed integer NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, fingerprint)
);
COMMENT ON TABLE app.ops_alert_dedupe IS 'When an alert email was last sent per problem (hash), and how many repeats were held back since.';

-- 30 minutes per problem. Six hours for attacked accounts: an attacker must not be able to use up the email allowance
-- that password resets need. At most 30 operator emails a day, whatever the number of different problems.
CREATE FUNCTION app.ops_alert_admit(p_kind text, p_fingerprint text)
RETURNS TABLE (send boolean, suppressed_before integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
DECLARE
  v_ops constant text[] := ARRAY['app_error', 'job_failed'];
  v_window interval := CASE p_kind WHEN 'security_sign_in' THEN interval '6 hours' ELSE interval '30 minutes' END;
  v_now timestamptz;
  v_row app.ops_alert_dedupe;
  v_known boolean;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ops_alert', 0));
  v_now := pg_catalog.clock_timestamp();
  SELECT d.* INTO v_row FROM app.ops_alert_dedupe d WHERE d.kind = p_kind AND d.fingerprint = p_fingerprint;
  v_known := FOUND;
  send := NOT v_known OR v_row.sent_at <= v_now - v_window;
  suppressed_before := coalesce(v_row.suppressed, 0);
  IF send AND p_kind = ANY (v_ops)
     AND (SELECT count(*) FROM app.ops_alert_dedupe d WHERE d.kind = ANY (v_ops) AND d.sent_at > v_now - interval '24 hours') >= 30 THEN
    send := false;
  END IF;
  IF send THEN
    INSERT INTO app.ops_alert_dedupe AS d (kind, fingerprint, sent_at) VALUES (p_kind, p_fingerprint, v_now)
    ON CONFLICT (kind, fingerprint) DO UPDATE SET sent_at = v_now, suppressed = 0;
  ELSIF v_known THEN
    UPDATE app.ops_alert_dedupe d SET suppressed = d.suppressed + 1 WHERE d.kind = p_kind AND d.fingerprint = p_fingerprint;
  END IF;
  RETURN NEXT;
END;
$$;

ALTER TABLE app.auth_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.auth_rate_limits FORCE ROW LEVEL SECURITY;
ALTER TABLE app.ops_alert_dedupe ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.ops_alert_dedupe FORCE ROW LEVEL SECURITY;
REVOKE ALL ON app.auth_rate_limits, app.ops_alert_dedupe
  FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime, audit_writer, sync_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.auth_rate_limits TO security_guard;
GRANT SELECT, INSERT, UPDATE ON app.ops_alert_dedupe TO security_guard;
CREATE POLICY auth_rate_limits_guard ON app.auth_rate_limits FOR ALL TO security_guard USING (true) WITH CHECK (true);
CREATE POLICY ops_alert_dedupe_guard ON app.ops_alert_dedupe FOR ALL TO security_guard USING (true) WITH CHECK (true);

-- ===========================================================================
-- C. Sign-in audit rows
-- ===========================================================================
-- 032 function; the allowlist gains auth.sign_in_rate_limited.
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
    'auth.login_failed', 'auth.login', 'auth.logout', 'auth.access_denied', 'auth.sign_in_rate_limited',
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
      'auth.login_failed', 'auth.login', 'auth.logout', 'auth.access_denied', 'auth.sign_in_rate_limited',
      'auth.password_reset_requested', 'auth.password_reset_completed', 'auth.password_changed',
      'auth.mfa_enabled', 'auth.mfa_disabled', 'auth.mfa_challenge_passed', 'auth.mfa_challenge_failed',
      'auth.mfa_recovery_used', 'auth.mfa_recovery_codes_regenerated', 'auth.mfa_reset_by_operator',
      'quote.accepted', 'quote.revision_requested', 'quote.converted', 'webhook.received'
    )
  );

-- A refused sign-in, before anyone is signed in. The typed address is only looked up, never stored: a known account's row
-- goes to its workspace (its first one, like app.account_event) with the user id; an unknown address stays platform-only.
CREATE FUNCTION app.sign_in_event(p_email text, p_action text, p_summary text, p_status text, p_metadata jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user uuid;
  v_tenant uuid;
BEGIN
  IF p_action NOT IN ('auth.login_failed', 'auth.sign_in_rate_limited') THEN
    RAISE EXCEPTION 'action not allowed for a sign-in event' USING ERRCODE = '42501';
  END IF;
  SELECT u.id INTO v_user FROM public.users u WHERE u.email = pg_catalog.lower(pg_catalog.btrim(p_email)) AND u.deleted_at IS NULL LIMIT 1;
  IF v_user IS NOT NULL THEN
    SELECT tm.tenant_id INTO v_tenant FROM public.tenant_memberships tm WHERE tm.user_id = v_user ORDER BY tm.created_at LIMIT 1;
  END IF;
  RETURN app.audit_log_nonsession('system', p_action, 'auth_session', NULL, v_tenant, p_summary, p_status, NULL, NULL,
    coalesce(p_metadata, '{}'::jsonb) || CASE WHEN v_user IS NULL THEN '{}'::jsonb ELSE pg_catalog.jsonb_build_object('user_ref', v_user) END);
END;
$$;

-- ===========================================================================
-- D. security.alert
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.notify_event_valid(p_event text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_event IN ('order.created', 'order.cancelled', 'order.sla_warning', 'return.created', 'inventory.low_stock',
                     'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed',
                     'crm.followup_due', 'ndr.action_needed', 'risk.dead_stock', 'risk.single_supplier',
                     'risk.overdue_receivable', 'risk.weight_discrepancy', 'risk.sync_failures', 'ai.digest_ready', 'security.alert');
$$;

CREATE OR REPLACE FUNCTION app.notify_event_roles(p_event text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_event IN ('order.created', 'order.cancelled', 'order.sla_warning')
      THEN ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff', 'viewer']
    WHEN p_event IN ('return.created', 'inventory.low_stock')
      THEN ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']
    WHEN p_event IN ('ndr.action_needed', 'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed',
                     'risk.dead_stock', 'risk.single_supplier', 'risk.overdue_receivable', 'risk.weight_discrepancy', 'risk.sync_failures',
                     'ai.digest_ready')
      THEN ARRAY['tenant_admin', 'operations_manager']
    WHEN p_event = 'security.alert' THEN ARRAY['tenant_admin']
    ELSE ARRAY[]::text[]
  END;
$$;

CREATE OR REPLACE FUNCTION app.notify_list_link(p_event text, p_channel text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_event
    WHEN 'order.created' THEN CASE WHEN p_channel ~ '^[a-z0-9_]{1,40}$' THEN '/orders?channel=' || p_channel ELSE '/orders' END
    WHEN 'order.cancelled' THEN '/orders?status=cancelled'
    WHEN 'order.sla_warning' THEN '/orders?sla=due_soon'
    WHEN 'return.created' THEN '/orders?status=return_rto'
    WHEN 'inventory.low_stock' THEN '/inventory?lowStockOnly=1'
    WHEN 'sync.failed' THEN '/integrations/sync'
    WHEN 'quote.accepted' THEN '/quotations?status=accepted'
    WHEN 'quote.revision_requested' THEN '/quotations?status=revision_requested'
    WHEN 'quote.margin_approval_needed' THEN '/quotations?status=pending_margin_approval'
    WHEN 'crm.followup_due' THEN '/crm'
    WHEN 'ndr.action_needed' THEN '/logistics/ndr'
    WHEN 'risk.dead_stock' THEN '/inventory'
    WHEN 'risk.single_supplier' THEN '/procurement/suppliers'
    WHEN 'risk.overdue_receivable' THEN '/b2b'
    WHEN 'risk.weight_discrepancy' THEN '/reconciliation/freight'
    WHEN 'risk.sync_failures' THEN '/integrations/sync'
    WHEN 'ai.digest_ready' THEN '/ai/digests'
    WHEN 'security.alert' THEN '/settings/audit-log'
  END;
$$;

-- 023 function. Added: only an owner decides who hears about security alerts.
CREATE OR REPLACE FUNCTION app.tg_notification_rules_validate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user = 'app_runtime' AND app.current_role() IS DISTINCT FROM 'tenant_admin'
     AND 'security.alert' IN (NEW.event_type, CASE WHEN TG_OP = 'UPDATE' THEN OLD.event_type END) THEN
    RAISE EXCEPTION 'only an owner can change security alerts' USING ERRCODE = '42501';
  END IF;
  NEW.channels := ARRAY(SELECT DISTINCT c FROM unnest(NEW.channels) c ORDER BY c);
  NEW.audience_roles := ARRAY(SELECT DISTINCT r FROM unnest(NEW.audience_roles) r ORDER BY r);
  IF current_user = 'app_runtime' THEN
    NEW.updated_by := app.current_app_user_id();
    IF TG_OP = 'INSERT' THEN NEW.created_by := app.current_app_user_id(); END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE POLICY notification_rules_security_delete ON public.notification_rules AS RESTRICTIVE FOR DELETE TO app_runtime
  USING (event_type <> 'security.alert' OR (SELECT app.current_role()) = 'tenant_admin');

-- Which audit rows alert the owners. The trigger's WHEN list below must name the same actions.
CREATE FUNCTION app.security_alert_kind(p_action text, p_status text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_action = 'auth.sign_in_rate_limited' THEN 'sign_in'
    WHEN p_status IS DISTINCT FROM 'success' THEN NULL
    WHEN p_action IN ('member.role_changed', 'member.removed') THEN 'access_change'
    WHEN p_action IN ('marketplace.credential_updated', 'marketplace.webhook_secret_rotated', 'courier.credential_updated',
                      'alert.channel_saved', 'alert.channel_credential_updated', 'alert.channel_removed') THEN 'key_change'
  END;
$$;

-- In the transaction of the change itself: no change without its alert, no alert without the change. Texts are fixed
-- here and never taken from the row, except role names and a masked address.
CREATE FUNCTION app.tg_audit_security_alert()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_kind text := app.security_alert_kind(NEW.action, NEW.status);
  v_pin text := coalesce(pg_catalog.current_setting('app.public_link_tenant', true), '');
  v_ref text := NEW.metadata->>'user_ref';
  v_account text;
  v_title text;
  v_body text;
  v_dedupe text;
BEGIN
  IF v_kind IS NULL THEN
    RETURN NULL;
  END IF;
  -- Sign-in rows are written on the audit_writer login without a workspace context: pin the row's own workspace.
  IF app.current_tenant_id() IS NULL THEN
    PERFORM pg_catalog.set_config('app.public_link_tenant', NEW.tenant_id::text, true);
  END IF;
  IF v_kind = 'sign_in' THEN
    IF v_ref ~ '^[0-9a-f-]{36}$' THEN
      SELECT pg_catalog.left(u.email, 1) || '***@' || pg_catalog.split_part(u.email, '@', 2) INTO v_account FROM public.users u WHERE u.id = v_ref::uuid;
    END IF;
    v_title := 'Too many failed sign-in attempts';
    v_body := 'Account ' || coalesce(v_account, 'unknown') || '. More tries are refused for up to 15 minutes.';
    v_dedupe := coalesce(v_ref, 'unknown') || ':' || pg_catalog.to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYYMMDDHH24');
  ELSE
    v_title := CASE NEW.action
      WHEN 'member.role_changed' THEN 'A team member''s role was changed'
      WHEN 'member.removed' THEN 'A team member was removed'
      WHEN 'marketplace.credential_updated' THEN 'Sales channel access keys were replaced'
      WHEN 'marketplace.webhook_secret_rotated' THEN 'A sales channel webhook key was replaced'
      WHEN 'courier.credential_updated' THEN 'Courier access keys were replaced'
      WHEN 'alert.channel_removed' THEN 'An alert channel was removed'
      ELSE 'An alert channel was changed' END;
    v_body := CASE WHEN v_kind = 'access_change' THEN pg_catalog.concat_ws(' to ', 'From ' || (NEW.old_values->>'role'), NEW.new_values->>'role') END;
    v_dedupe := coalesce(NEW.entity_id, NEW.id::text) || ':' || pg_catalog.pg_current_xact_id()::text;
  END IF;
  PERFORM app.notify_emit(NEW.tenant_id, 'security.alert', NULL, NULL, NULL, NULL, 'security:' || v_kind || ':' || v_dedupe,
    v_title, nullif(v_body, ''), '/settings/audit-log?action=' || NEW.action,
    pg_catalog.jsonb_build_object('kind', v_kind, 'action', NEW.action, 'audit_id', NEW.id), '{}'::uuid[]);
  PERFORM pg_catalog.set_config('app.public_link_tenant', v_pin, true);
  RETURN NULL;
END;
$$;
CREATE TRIGGER audit_logs_90_security_alert AFTER INSERT ON public.audit_logs
  FOR EACH ROW WHEN (NEW.tenant_id IS NOT NULL AND NEW.action IN (
    'auth.sign_in_rate_limited', 'member.role_changed', 'member.removed', 'marketplace.credential_updated',
    'marketplace.webhook_secret_rotated', 'courier.credential_updated', 'alert.channel_saved',
    'alert.channel_credential_updated', 'alert.channel_removed'))
  EXECUTE FUNCTION app.tg_audit_security_alert();

-- Whom to email about one committed audit row, or null: not an alert, too old, or an email went out already. The app
-- passes only the id, so it cannot invent an alert, and a rolled-back change has no row to find.
CREATE FUNCTION app.security_alert_claim(p_audit_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_a public.audit_logs;
  v_kind text;
  v_user uuid;
  v_gate record;
  v_to text[];
BEGIN
  SELECT a.* INTO v_a FROM public.audit_logs a WHERE a.id = p_audit_id AND a.created_at > pg_catalog.now() - interval '15 minutes';
  v_kind := app.security_alert_kind(v_a.action, v_a.status);
  IF v_kind IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_kind = 'sign_in' AND v_a.metadata->>'user_ref' ~ '^[0-9a-f-]{36}$' THEN
    v_user := (v_a.metadata->>'user_ref')::uuid;
  END IF;
  -- Owners of the workspace, and the person whose account is under attack.
  v_to := ARRAY(
    SELECT DISTINCT u.email FROM public.users u
    WHERE u.deleted_at IS NULL AND (u.id = v_user OR EXISTS (
      SELECT 1 FROM public.tenant_memberships tm WHERE tm.user_id = u.id AND tm.tenant_id = v_a.tenant_id AND tm.role = 'tenant_admin'))
    ORDER BY u.email LIMIT 10);
  IF pg_catalog.cardinality(v_to) = 0 THEN
    RETURN NULL;
  END IF;
  SELECT g.* INTO v_gate FROM app.ops_alert_admit(
    CASE v_kind WHEN 'sign_in' THEN 'security_sign_in' ELSE 'security_change' END,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.concat_ws('|', coalesce(v_a.tenant_id::text, '-'), v_a.action, v_user::text), 'UTF8')), 'hex')) g;
  IF NOT v_gate.send THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.jsonb_build_object('kind', v_kind, 'action', v_a.action, 'at', v_a.created_at, 'recipients', pg_catalog.to_jsonb(v_to),
    'workspace', (SELECT t.name FROM public.tenants t WHERE t.id = v_a.tenant_id));
END;
$$;

-- ===========================================================================
-- E. Security events
-- ===========================================================================
CREATE INDEX audit_logs_action_created_idx ON public.audit_logs (action, created_at DESC);

CREATE FUNCTION app.security_event_category(p_action text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_action IN ('auth.login_failed', 'auth.sign_in_rate_limited') THEN 'sign_in'
    WHEN p_action IN ('auth.mfa_enabled', 'auth.mfa_disabled', 'auth.mfa_challenge_failed', 'auth.mfa_recovery_used',
                      'auth.mfa_recovery_codes_regenerated', 'auth.mfa_reset_by_operator') THEN 'two_step'
    WHEN p_action IN ('auth.password_reset_requested', 'auth.password_reset_completed', 'auth.password_changed') THEN 'password'
    WHEN p_action IN ('member.role_changed', 'member.removed', 'member.invited', 'member.invitation_accepted', 'member.invitation_revoked') THEN 'team'
    WHEN p_action IN ('marketplace.credential_updated', 'marketplace.webhook_secret_rotated', 'courier.credential_updated',
                      'alert.channel_saved', 'alert.channel_credential_updated', 'alert.channel_removed') THEN 'keys'
    WHEN p_action IN ('impersonation.started', 'impersonation.ended') THEN 'support'
    WHEN p_action IN ('document.opened', 'invoice.pdf_downloaded') THEN 'documents'
  END;
$$;

-- The actions of one category, or of all: a list the action indexes can use.
CREATE FUNCTION app.security_event_actions(p_category text DEFAULT NULL)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(pg_catalog.array_agg(a), '{}'::text[]) FROM pg_catalog.unnest(ARRAY[
    'auth.login_failed', 'auth.sign_in_rate_limited',
    'auth.mfa_enabled', 'auth.mfa_disabled', 'auth.mfa_challenge_failed', 'auth.mfa_recovery_used', 'auth.mfa_recovery_codes_regenerated',
    'auth.mfa_reset_by_operator', 'auth.password_reset_requested', 'auth.password_reset_completed', 'auth.password_changed',
    'member.role_changed', 'member.removed', 'member.invited', 'member.invitation_accepted', 'member.invitation_revoked',
    'marketplace.credential_updated', 'marketplace.webhook_secret_rotated', 'courier.credential_updated',
    'alert.channel_saved', 'alert.channel_credential_updated', 'alert.channel_removed',
    'impersonation.started', 'impersonation.ended', 'document.opened', 'invoice.pdf_downloaded']) a
  WHERE p_category IS NULL OR app.security_event_category(a) = p_category;
$$;

-- The few details a list shows. Everything else in the row (address hashes, free text) stays behind.
CREATE FUNCTION app.security_event_details(p_old jsonb, p_new jsonb, p_metadata jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
    'reason', p_metadata->'reason', 'step', p_metadata->'step', 'limited_by', p_metadata->'limited_by',
    'suppressed_repeats', p_metadata->'suppressed_repeats',
    'document_type', coalesce(p_metadata->'document_type', p_metadata->'document'), 'reference', coalesce(p_metadata->'reference', p_metadata->'number'),
    'old_role', p_old->'role', 'new_role', p_new->'role', 'channel', coalesce(p_metadata->'channel', p_metadata->'provider', p_old->'channel', p_new->'channel')));
$$;

-- One logged row can stand for more attempts: repeats inside a minute are counted on the next row.
CREATE FUNCTION app.security_event_weight(p_metadata jsonb)
RETURNS bigint
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT 1 + CASE WHEN p_metadata->>'suppressed_repeats' ~ '^[0-9]{1,9}$' THEN (p_metadata->>'suppressed_repeats')::bigint ELSE 0 END;
$$;

CREATE FUNCTION app.rpc_admin_security_events(p_category text, p_tenant uuid, p_unassigned boolean, p_status text, p_from timestamptz, p_to timestamptz,
                                              p_limit integer, p_offset integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_out jsonb;
  v_day timestamptz := pg_catalog.now() - interval '24 hours';
BEGIN
  PERFORM app.require_super_admin(false);
  WITH hits AS (
    SELECT a.*, count(*) OVER () AS total_rows FROM public.audit_logs a
    WHERE a.action = ANY (app.security_event_actions(p_category))
      AND (p_tenant IS NULL OR a.tenant_id = p_tenant) AND (NOT coalesce(p_unassigned, false) OR a.tenant_id IS NULL)
      AND (p_status IS NULL OR a.status = p_status)
      AND (p_from IS NULL OR a.created_at >= p_from) AND (p_to IS NULL OR a.created_at < p_to)
    ORDER BY a.created_at DESC, a.id
    LIMIT least(greatest(coalesce(p_limit, 25), 1), 100) OFFSET greatest(coalesce(p_offset, 0), 0)
  ), week AS (
    SELECT a.action, a.created_at >= v_day AS today, app.security_event_weight(a.metadata) AS n FROM public.audit_logs a
    WHERE a.action = ANY (app.security_event_actions()) AND a.created_at >= pg_catalog.now() - interval '7 days' AND (p_tenant IS NULL OR a.tenant_id = p_tenant)
  )
  SELECT pg_catalog.jsonb_build_object(
    'total_rows', coalesce((SELECT max(h.total_rows) FROM hits h), 0),
    'summary', (SELECT pg_catalog.jsonb_build_object(
      'failed_sign_ins_24h', coalesce(sum(w.n) FILTER (WHERE w.action = 'auth.login_failed' AND w.today), 0),
      'failed_sign_ins_7d', coalesce(sum(w.n) FILTER (WHERE w.action = 'auth.login_failed'), 0),
      'blocked_sign_ins_24h', coalesce(sum(w.n) FILTER (WHERE w.action = 'auth.sign_in_rate_limited' AND w.today), 0),
      'blocked_sign_ins_7d', coalesce(sum(w.n) FILTER (WHERE w.action = 'auth.sign_in_rate_limited'), 0),
      'role_changes_7d', count(*) FILTER (WHERE w.action IN ('member.role_changed', 'member.removed')),
      'key_changes_7d', count(*) FILTER (WHERE app.security_event_category(w.action) = 'keys'),
      'support_sessions_7d', count(*) FILTER (WHERE w.action = 'impersonation.started')) FROM week w),
    'rows', coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', h.id, 'tenant_id', h.tenant_id, 'tenant_name', t.name, 'category', app.security_event_category(h.action), 'action', h.action,
        'status', h.status, 'summary', h.summary, 'entity_type', h.entity_type, 'entity_id', h.entity_id, 'actor_type', h.actor_type,
        'actor_email', u.email, 'account_email', s.email, 'ip', h.metadata->>'ip', 'user_agent', h.metadata->>'user_agent',
        'details', app.security_event_details(h.old_values, h.new_values, h.metadata), 'created_at', h.created_at) ORDER BY h.created_at DESC, h.id)
      FROM hits h
      LEFT JOIN public.tenants t ON t.id = h.tenant_id
      LEFT JOIN public.users u ON u.id = h.actor_user_id
      LEFT JOIN public.users s ON s.id = CASE WHEN h.metadata->>'user_ref' ~ '^[0-9a-f-]{36}$' THEN (h.metadata->>'user_ref')::uuid END), '[]'::jsonb))
  INTO v_out;
  RETURN v_out;
END;
$$;

-- ===========================================================================
-- F. Retention
-- ===========================================================================
-- The two histories stay append-only for everyone. Only the cleanup role may remove rows, and only old ones.
CREATE OR REPLACE FUNCTION app.tg_sync_logs_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_user = 'retention_worker' AND OLD.created_at < pg_catalog.now() - interval '90 days' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'sync_logs rows are immutable' USING ERRCODE = '42501';
END;
$$;
CREATE OR REPLACE FUNCTION app.tg_notification_delivery_logs_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_user = 'retention_worker' AND OLD.created_at < pg_catalog.now() - interval '90 days' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'notification delivery logs are append-only' USING ERRCODE = '42501';
END;
$$;

-- Three independent locks: these grants, the age in each policy, and the age in the function. No grant on any other table.
GRANT SELECT (id, tenant_id, created_at), DELETE ON public.sync_logs, public.notification_delivery_logs, public.catalog_import_batches TO retention_worker;
GRANT SELECT, DELETE ON app.auth_rate_limits, app.ops_alert_dedupe, app.context_claims TO retention_worker;
GRANT EXECUTE ON FUNCTION app.tenant_matches(uuid), app.current_tenant_id() TO retention_worker;  -- called by the tables' own policies
CREATE POLICY sync_logs_retention ON public.sync_logs FOR ALL TO retention_worker
  USING (created_at < pg_catalog.now() - interval '90 days') WITH CHECK (false);
CREATE POLICY notification_delivery_logs_retention ON public.notification_delivery_logs FOR ALL TO retention_worker
  USING (created_at < pg_catalog.now() - interval '90 days') WITH CHECK (false);
CREATE POLICY catalog_import_batches_retention ON public.catalog_import_batches FOR ALL TO retention_worker
  USING (created_at < pg_catalog.now() - interval '90 days') WITH CHECK (false);
CREATE POLICY auth_rate_limits_retention ON app.auth_rate_limits FOR ALL TO retention_worker
  USING (updated_at < pg_catalog.now() - interval '1 hour') WITH CHECK (false);
CREATE POLICY ops_alert_dedupe_retention ON app.ops_alert_dedupe FOR ALL TO retention_worker
  USING (sent_at < pg_catalog.now() - interval '24 hours') WITH CHECK (false);

-- Every row in these tables describes something finished: a call that was made, a message that was sent or given up, an
-- import that was committed. Jobs still waiting live in sync_jobs and notification_outbox, which are not touched.
-- At most 20,000 rows a table and run, so a backlog is worked off over some nights instead of in one long lock.
CREATE FUNCTION jobs.run_retention_cleanup()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '10s'
AS $$
DECLARE
  v_old constant timestamptz := pg_catalog.now() - interval '90 days';
  v_n integer;
  v_out jsonb := '{}'::jsonb;
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['sync_logs', 'notification_delivery_logs', 'catalog_import_batches'] LOOP
    EXECUTE pg_catalog.format(
      'DELETE FROM public.%1$I x WHERE x.id IN (SELECT y.id FROM public.%1$I y WHERE y.created_at < $1 ORDER BY y.created_at LIMIT 20000)', v_table) USING v_old;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_out := v_out || pg_catalog.jsonb_build_object(v_table, v_n);
  END LOOP;
  DELETE FROM app.context_claims c WHERE c.created_at < pg_catalog.now() - interval '24 hours';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_out := v_out || pg_catalog.jsonb_build_object('context_claims', v_n);
  DELETE FROM app.auth_rate_limits l WHERE l.updated_at < pg_catalog.now() - interval '1 hour';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_out := v_out || pg_catalog.jsonb_build_object('auth_rate_limits', v_n);
  DELETE FROM app.ops_alert_dedupe d WHERE d.sent_at < pg_catalog.now() - interval '24 hours';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_out || pg_catalog.jsonb_build_object('ops_alert_dedupe', v_n);
END;
$$;
COMMENT ON FUNCTION jobs.run_retention_cleanup() IS 'Removes expired temporary rows only (docs/data-retention.md). Statutory records are out of its reach.';

-- ===========================================================================
-- Ownership, grants, schedule, assertions
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO security_guard, ledger_writer;
GRANT CREATE ON SCHEMA jobs TO retention_worker;
ALTER FUNCTION app.auth_rate_limit_max(text, text) OWNER TO security_guard;
ALTER FUNCTION app.auth_rate_limit_take(text, text, text) OWNER TO security_guard;
ALTER FUNCTION app.auth_rate_limit_release(text, text, text) OWNER TO security_guard;
ALTER FUNCTION app.ops_alert_admit(text, text) OWNER TO security_guard;
ALTER FUNCTION app.tg_audit_security_alert() OWNER TO ledger_writer;
ALTER FUNCTION jobs.run_retention_cleanup() OWNER TO retention_worker;
REVOKE CREATE ON SCHEMA app FROM security_guard, ledger_writer;
REVOKE CREATE ON SCHEMA jobs FROM retention_worker;

REVOKE ALL ON FUNCTION
  app.auth_rate_limit_max(text, text), app.auth_rate_limit_take(text, text, text), app.auth_rate_limit_release(text, text, text),
  app.ops_alert_admit(text, text), app.sign_in_event(text, text, text, text, jsonb), app.security_alert_kind(text, text),
  app.tg_audit_security_alert(), app.security_alert_claim(uuid), app.security_event_category(text), app.security_event_actions(text),
  app.security_event_details(jsonb, jsonb, jsonb), app.security_event_weight(jsonb),
  app.rpc_admin_security_events(text, uuid, boolean, text, timestamptz, timestamptz, integer, integer), jobs.run_retention_cleanup()
FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime, audit_writer, sync_worker;
GRANT EXECUTE ON FUNCTION app.security_alert_kind(text, text) TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.ops_alert_admit(text, text) TO postgres, app_login;
GRANT EXECUTE ON FUNCTION app.auth_rate_limit_take(text, text, text), app.auth_rate_limit_release(text, text, text), app.security_alert_claim(uuid),
  app.rpc_admin_security_events(text, uuid, boolean, text, timestamptz, timestamptz, integer, integer) TO app_login;
GRANT EXECUTE ON FUNCTION app.security_event_category(text), app.security_event_actions(text), app.security_event_details(jsonb, jsonb, jsonb),
  app.security_event_weight(jsonb) TO app_runtime;
GRANT EXECUTE ON FUNCTION app.sign_in_event(text, text, text, text, jsonb) TO audit_writer;
GRANT EXECUTE ON FUNCTION jobs.run_retention_cleanup() TO postgres;

-- 01:50 in India, away from the other jobs.
SELECT cron.schedule('oms-retention-cleanup', '20 20 * * *', $$select jobs.run_retention_cleanup()$$);

DO $$
DECLARE
  r record;
  v_role text;
  v_roles text[] := ARRAY['anon', 'authenticated', 'service_role', 'app_login', 'app_runtime', 'audit_writer', 'sync_worker', 'sync_runner',
                          'ledger_writer', 'tenant_provisioner', 'ai_login', 'ai_readonly', 'mfa_guard'];
BEGIN
  FOREACH v_role IN ARRAY v_roles LOOP
    IF pg_has_role(v_role, 'security_guard', 'MEMBER') OR pg_has_role(v_role, 'retention_worker', 'MEMBER') THEN
      RAISE EXCEPTION '% must not be able to assume an internal role', v_role;
    END IF;
    IF has_function_privilege(v_role, 'jobs.run_retention_cleanup()', 'EXECUTE') THEN
      RAISE EXCEPTION '% can run the retention cleanup', v_role;
    END IF;
    FOR r IN SELECT c.oid, c.relname FROM pg_class c WHERE c.oid IN ('app.auth_rate_limits'::regclass, 'app.ops_alert_dedupe'::regclass) LOOP
      IF has_table_privilege(v_role, r.oid, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE') OR has_any_column_privilege(v_role, r.oid, 'SELECT, INSERT, UPDATE') THEN
        RAISE EXCEPTION '% has rights on %', v_role, r.relname;
      END IF;
    END LOOP;
  END LOOP;
  -- An allowlist, so a table added later is out of reach as well.
  FOR r IN SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'app', 'auth', 'storage')
             AND (n.nspname, c.relname) NOT IN (('public', 'sync_logs'), ('public', 'notification_delivery_logs'), ('public', 'catalog_import_batches'),
                                                ('app', 'context_claims'), ('app', 'auth_rate_limits'), ('app', 'ops_alert_dedupe'))
             AND has_table_privilege('retention_worker', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') LOOP
    RAISE EXCEPTION 'the retention cleanup can change %.%', r.nspname, r.relname;
  END LOOP;
END $$;

RESET lock_timeout;
