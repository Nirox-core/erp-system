-- Stage 1D, Step 2: what the Security Events pages need, and corrections to 033 from its audit.
--   1. Security alerts lead to the page.  2. An event names the person it is about.  3. The daily limit counts emails.
--   4. A refused client stores nothing more; asking for the confirmation email again is limited too.
-- CREATE OR REPLACE keeps the owner and the rights each function got in 033.

-- ===========================================================================
-- 1. Alert links. Alerts stored earlier keep their old link, which still works.
-- ===========================================================================
-- 033 function. Changed: 'security.alert'.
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
    WHEN 'security.alert' THEN '/settings/security-events'
  END;
$$;

-- 033 function. Changed: the link, which opens the list filtered by the kind of event.
CREATE OR REPLACE FUNCTION app.tg_audit_security_alert()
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
    v_title, nullif(v_body, ''), '/settings/security-events?category=' || CASE v_kind WHEN 'access_change' THEN 'team' WHEN 'key_change' THEN 'keys' ELSE 'sign_in' END,
    pg_catalog.jsonb_build_object('kind', v_kind, 'action', NEW.action, 'audit_id', NEW.id), '{}'::uuid[]);
  PERFORM pg_catalog.set_config('app.public_link_tenant', v_pin, true);
  RETURN NULL;
END;
$$;

-- 033 function. Changed: with more than ten owners, the person whose account is attacked is never the one left out.
CREATE OR REPLACE FUNCTION app.security_alert_claim(p_audit_id uuid)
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
    SELECT x.email FROM (SELECT u.email FROM public.users u
    WHERE u.deleted_at IS NULL AND (u.id = v_user OR EXISTS (
      SELECT 1 FROM public.tenant_memberships tm WHERE tm.user_id = u.id AND tm.tenant_id = v_a.tenant_id AND tm.role = 'tenant_admin'))
    ORDER BY (u.id IS NOT DISTINCT FROM v_user) DESC, u.email LIMIT 10) x ORDER BY x.email);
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
-- 2. Whose account an event is about: the account signed in to, the member changed or removed, the address invited
-- ===========================================================================
CREATE FUNCTION app.security_event_user_ref(p_old jsonb, p_new jsonb, p_metadata jsonb)
RETURNS uuid
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN r.ref ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN r.ref::uuid END
  FROM (SELECT coalesce(p_metadata->>'user_ref', p_old->>'user_id', p_new->>'user_id') AS ref) r;
$$;

-- For one row of the caller's own workspace, and only for its owners. SECURITY DEFINER, because a member who was removed is
-- no longer visible to the workspace, and that is the person this row is about.
CREATE FUNCTION app.security_event_account(p_audit_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(u.email, CASE WHEN a.entity_type = 'tenant_invitation' THEN coalesce(a.new_values->>'email', a.old_values->>'email') END)
  FROM public.audit_logs a
  LEFT JOIN public.users u ON u.id = app.security_event_user_ref(a.old_values, a.new_values, a.metadata)
  WHERE a.id = p_audit_id AND a.tenant_id = app.current_tenant_id() AND app.current_role() = 'tenant_admin'
    AND a.action = ANY (app.security_event_actions());
$$;

-- 033 function. Changed: only a code is a reason here. Operators also write free text (support visits, two-step resets); that
-- was written for the platform and stays in audit_logs.
CREATE OR REPLACE FUNCTION app.security_event_details(p_old jsonb, p_new jsonb, p_metadata jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
    'reason', CASE WHEN p_metadata->>'reason' ~ '^[a-z0-9_]{1,60}$' THEN p_metadata->'reason' END, 'step', p_metadata->'step', 'limited_by', p_metadata->'limited_by',
    'suppressed_repeats', p_metadata->'suppressed_repeats',
    'document_type', coalesce(p_metadata->'document_type', p_metadata->'document'), 'reference', coalesce(p_metadata->'reference', p_metadata->'number'),
    'old_role', p_old->'role', 'new_role', p_new->'role', 'channel', coalesce(p_metadata->'channel', p_metadata->'provider', p_old->'channel', p_new->'channel')));
$$;

-- 033 function. Changed: account_email as above, and no summary: the page never showed that free text.
CREATE OR REPLACE FUNCTION app.rpc_admin_security_events(p_category text, p_tenant uuid, p_unassigned boolean, p_status text, p_from timestamptz, p_to timestamptz,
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
        'status', h.status, 'entity_type', h.entity_type, 'entity_id', h.entity_id, 'actor_type', h.actor_type,
        'actor_email', u.email, 'account_email', coalesce(s.email, CASE WHEN h.entity_type = 'tenant_invitation' THEN coalesce(h.new_values->>'email', h.old_values->>'email') END), 'ip', h.metadata->>'ip', 'user_agent', h.metadata->>'user_agent',
        'details', app.security_event_details(h.old_values, h.new_values, h.metadata), 'created_at', h.created_at) ORDER BY h.created_at DESC, h.id)
      FROM hits h
      LEFT JOIN public.tenants t ON t.id = h.tenant_id
      LEFT JOIN public.users u ON u.id = h.actor_user_id
      LEFT JOIN public.users s ON s.id = app.security_event_user_ref(h.old_values, h.new_values, h.metadata)), '[]'::jsonb))
  INTO v_out;
  RETURN v_out;
END;
$$;

-- ===========================================================================
-- 3. At most 30 operator emails a day. 033 counted problems: one that lasted a day sent 48 emails and counted as one.
-- ===========================================================================
ALTER TABLE app.ops_alert_dedupe ADD COLUMN sent_log timestamptz[] NOT NULL DEFAULT '{}';
COMMENT ON COLUMN app.ops_alert_dedupe.sent_log IS 'Every email about this problem in the last 24 hours.';

-- 033 function. Changed: the operator limit counts emails, and one problem gets at most 10 of the 30.
CREATE OR REPLACE FUNCTION app.ops_alert_admit(p_kind text, p_fingerprint text)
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
  v_log timestamptz[];
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ops_alert', 0));
  v_now := pg_catalog.clock_timestamp();
  SELECT d.* INTO v_row FROM app.ops_alert_dedupe d WHERE d.kind = p_kind AND d.fingerprint = p_fingerprint;
  v_known := FOUND;
  send := NOT v_known OR v_row.sent_at <= v_now - v_window;
  suppressed_before := coalesce(v_row.suppressed, 0);
  v_log := ARRAY(SELECT t FROM pg_catalog.unnest(v_row.sent_log) t WHERE t > v_now - interval '24 hours' ORDER BY t);
  IF send AND p_kind = ANY (v_ops) AND (pg_catalog.cardinality(v_log) >= 10
     OR (SELECT count(*) FROM app.ops_alert_dedupe d, pg_catalog.unnest(d.sent_log) t WHERE d.kind = ANY (v_ops) AND t > v_now - interval '24 hours') >= 30) THEN
    send := false;
  END IF;
  IF send THEN
    INSERT INTO app.ops_alert_dedupe AS d (kind, fingerprint, sent_at, sent_log) VALUES (p_kind, p_fingerprint, v_now, ARRAY[v_now])
    ON CONFLICT (kind, fingerprint) DO UPDATE SET sent_at = v_now, suppressed = 0, sent_log = v_log || v_now;
  ELSIF v_known THEN
    UPDATE app.ops_alert_dedupe d SET suppressed = d.suppressed + 1 WHERE d.kind = p_kind AND d.fingerprint = p_fingerprint;
  END IF;
  RETURN NEXT;
END;
$$;

-- ===========================================================================
-- 4. Attempt limits
-- ===========================================================================
-- Another kind of attempt: asking for the confirmation email again.
ALTER TABLE app.auth_rate_limits DROP CONSTRAINT auth_rate_limits_scope_check;
ALTER TABLE app.auth_rate_limits ADD CONSTRAINT auth_rate_limits_scope_check
  CHECK (scope IN ('sign_in', 'password_reset', 'reset_confirm', 'resend_confirmation'));

CREATE OR REPLACE FUNCTION app.auth_rate_limit_max(p_scope text, p_kind text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_scope || ':' || p_kind
    WHEN 'sign_in:client' THEN 30 WHEN 'sign_in:account' THEN 10
    WHEN 'password_reset:client' THEN 10 WHEN 'password_reset:account' THEN 3
    WHEN 'reset_confirm:client' THEN 10
    WHEN 'resend_confirmation:client' THEN 10 WHEN 'resend_confirmation:account' THEN 3
  END;
$$;

-- 033 function. Changed: the client is checked first, and a client over its limit never reaches the account. Before, each
-- refused request with another address still stored a row for it.
CREATE OR REPLACE FUNCTION app.auth_rate_limit_take(p_scope text, p_client_hash text, p_account_hash text DEFAULT NULL)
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
BEGIN
  IF v_client_max IS NULL OR p_client_hash IS NULL OR (p_account_hash IS NULL) <> (v_account_max IS NULL) THEN
    RAISE EXCEPTION 'invalid rate limit scope or key' USING ERRCODE = '22023';
  END IF;
  allowed := true;
  retry_after_seconds := 0;
  hit_limit_now := false;
  -- Always the client's row before the account's, here and in auth_rate_limit_release, so two attempts cannot wait for each other.
  FOR v_k IN SELECT k.h, k.kind, k.max FROM (VALUES (1, p_client_hash, 'client', v_client_max), (2, p_account_hash, 'account', v_account_max)) k(n, h, kind, max)
             WHERE k.h IS NOT NULL ORDER BY k.n LOOP
    INSERT INTO app.auth_rate_limits AS l (scope, key_hash) VALUES (p_scope, v_k.h)
    ON CONFLICT (scope, key_hash) DO UPDATE SET updated_at = l.updated_at
    RETURNING l.* INTO v_row;
    v_now := pg_catalog.clock_timestamp();
    v_fresh := ARRAY(SELECT h FROM pg_catalog.unnest(v_row.hits) h WHERE h > v_now - v_window ORDER BY h);
    allowed := pg_catalog.cardinality(v_fresh) < v_k.max;
    IF NOT allowed THEN
      hit_limit_now := v_row.limited_at IS NULL OR v_row.limited_at <= v_now - v_window;
      limited_by := v_k.kind;
      remaining := 0;
      retry_after_seconds := greatest(1, pg_catalog.ceil(extract(epoch FROM v_fresh[1] + v_window - v_now))::integer);
    ELSE
      remaining := least(coalesce(remaining, v_k.max), v_k.max - pg_catalog.cardinality(v_fresh) - 1);
    END IF;
    UPDATE app.auth_rate_limits l SET hits = v_fresh, updated_at = v_now, limited_at = CASE WHEN hit_limit_now THEN v_now ELSE l.limited_at END
    WHERE l.scope = p_scope AND l.key_hash = v_k.h;
    EXIT WHEN NOT allowed;
  END LOOP;
  IF allowed THEN
    UPDATE app.auth_rate_limits l SET hits = l.hits || v_now
    WHERE l.scope = p_scope AND l.key_hash IN (p_client_hash, p_account_hash);
  END IF;
  RETURN NEXT;
END;
$$;

-- 033 function. Changed: the order, see above.
CREATE OR REPLACE FUNCTION app.auth_rate_limit_release(p_scope text, p_client_hash text, p_account_hash text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
SET lock_timeout = '5s'
AS $$
  UPDATE app.auth_rate_limits l SET hits = l.hits[1:pg_catalog.cardinality(l.hits) - 1] WHERE l.scope = p_scope AND l.key_hash = p_client_hash;
  DELETE FROM app.auth_rate_limits l WHERE l.scope = p_scope AND l.key_hash = p_account_hash;
$$;

-- ===========================================================================
-- Grants, assertions
-- ===========================================================================
REVOKE ALL ON FUNCTION app.security_event_user_ref(jsonb, jsonb, jsonb), app.security_event_account(uuid)
  FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime, audit_writer, sync_worker;
GRANT EXECUTE ON FUNCTION app.security_event_account(uuid) TO app_runtime;

DO $$
DECLARE
  f record;
  v_role text;
BEGIN
  FOR f IN SELECT p.oid, p.proname, p.prosecdef, pg_catalog.pg_get_userbyid(p.proowner) AS owner FROM pg_proc p
           WHERE p.oid IN ('app.tg_audit_security_alert()'::regprocedure, 'app.notify_list_link(text, text)'::regprocedure,
                           'app.security_event_account(uuid)'::regprocedure, 'app.ops_alert_admit(text, text)'::regprocedure,
                           'app.auth_rate_limit_take(text, text, text)'::regprocedure, 'app.auth_rate_limit_release(text, text, text)'::regprocedure,
                           'app.security_alert_claim(uuid)'::regprocedure,
                           'app.rpc_admin_security_events(text, uuid, boolean, text, timestamptz, timestamptz, integer, integer)'::regprocedure) LOOP
    IF f.owner <> (CASE f.proname WHEN 'tg_audit_security_alert' THEN 'ledger_writer' WHEN 'ops_alert_admit' THEN 'security_guard'
                      WHEN 'auth_rate_limit_take' THEN 'security_guard' WHEN 'auth_rate_limit_release' THEN 'security_guard' ELSE f.owner END)
       OR (f.proname <> 'notify_list_link' AND NOT f.prosecdef) THEN
      RAISE EXCEPTION '% runs with the wrong rights', f.proname;
    END IF;
    FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
      IF has_function_privilege(v_role, f.oid, 'EXECUTE') THEN
        RAISE EXCEPTION '% can run %', v_role, f.proname;
      END IF;
    END LOOP;
  END LOOP;
END;
$$;
