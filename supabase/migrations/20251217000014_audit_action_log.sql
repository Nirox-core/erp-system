-- Application action log columns on the existing immutable public.audit_logs table.
-- Does not replace the table, and does not weaken 013 actor/timestamp/immutability rules.
-- Already present: action, entity_type, entity_id, metadata, (tenant_id, created_at DESC).

ALTER TABLE public.audit_logs
  ADD COLUMN IF NOT EXISTS summary text,
  ADD COLUMN IF NOT EXISTS old_values jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS new_values jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS actor_type text NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS impersonator_id uuid,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'success';

ALTER TABLE public.audit_logs
  DROP CONSTRAINT IF EXISTS audit_logs_actor_type_check,
  DROP CONSTRAINT IF EXISTS audit_logs_status_check;

ALTER TABLE public.audit_logs
  ADD CONSTRAINT audit_logs_actor_type_check
    CHECK (actor_type IN ('user', 'system', 'webhook', 'public_link', 'impersonated_admin')),
  ADD CONSTRAINT audit_logs_status_check
    CHECK (status IN ('success', 'denied', 'failed'));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'audit_logs_impersonator_id_fkey'
  ) THEN
    ALTER TABLE public.audit_logs
      ADD CONSTRAINT audit_logs_impersonator_id_fkey
      FOREIGN KEY (impersonator_id) REFERENCES public.users (id) ON DELETE RESTRICT;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS audit_logs_tenant_entity_idx
  ON public.audit_logs (tenant_id, entity_type, entity_id);
CREATE INDEX IF NOT EXISTS audit_logs_tenant_action_idx
  ON public.audit_logs (tenant_id, action);
CREATE INDEX IF NOT EXISTS audit_logs_created_at_brin
  ON public.audit_logs USING BRIN (created_at);

-- Dedicated writer. app_login cannot SET ROLE to this account (RESET ROLE must stay powerless).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_writer') THEN
    CREATE ROLE audit_writer LOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  -- A pre-existing role skips CREATE above, so check its attributes and fail closed.
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname = 'audit_writer'
      AND (rolbypassrls OR rolsuper OR rolcreaterole OR rolcreatedb OR rolinherit)
  ) THEN
    RAISE EXCEPTION 'audit_writer must be NOBYPASSRLS NOSUPERUSER NOCREATEROLE NOCREATEDB NOINHERIT';
  END IF;
END $$;
GRANT USAGE ON SCHEMA public, app TO audit_writer;
GRANT INSERT ON public.audit_logs TO audit_writer;
GRANT EXECUTE ON FUNCTION app.current_app_user_id() TO audit_writer;
GRANT EXECUTE ON FUNCTION app.verified_context() TO audit_writer;
GRANT audit_writer TO postgres;

-- Secret key names. Keep in sync with SENSITIVE_KEY in lib/audit/redact.ts.
-- otp / pin / mpin match only as a whole name segment ("user_pin", "otpCode"), never inside
-- "shipping" or "mapping". "pin_code" / "pinCode" is an Indian postal code and is not redacted.
-- token covers access_token / refresh_token; secret covers client_secret / webhook_secret.
CREATE OR REPLACE FUNCTION app.audit_key_is_sensitive(p_key text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(
    p_key ~* '(password|passwd|token|secret|api[_-]?key|private[_-]?key|credential|authorization|cookie|jwt|service[_-]?role)'
    OR p_key ~* '(^|[_-])(otp|m?pin(?![_-]?code))($|[_-])'
    OR p_key ~ '^(otp|m?pin(?!Code))[A-Z]|[a-z](Otp|M?Pin(?!Code))($|[A-Z_-])',
    false
  );
$$;
REVOKE ALL ON FUNCTION app.audit_key_is_sensitive(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.audit_key_is_sensitive(text) TO app_runtime, ledger_writer, audit_writer;

-- Recursive redaction. Tenant sessions may call it only via the insert trigger.
CREATE OR REPLACE FUNCTION app.redact_audit_json(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_key text;
  v_val jsonb;
  v_out jsonb;
BEGIN
  IF p_input IS NULL OR jsonb_typeof(p_input) = 'null' THEN
    RETURN '{}'::jsonb;
  END IF;
  IF jsonb_typeof(p_input) = 'object' THEN
    v_out := '{}'::jsonb;
    FOR v_key, v_val IN SELECT key, value FROM jsonb_each(p_input)
    LOOP
      IF app.audit_key_is_sensitive(v_key) THEN
        v_out := v_out || jsonb_build_object(v_key, '[redacted]');
      ELSE
        v_out := v_out || jsonb_build_object(v_key, app.redact_audit_json(v_val));
      END IF;
    END LOOP;
    RETURN v_out;
  END IF;
  IF jsonb_typeof(p_input) = 'array' THEN
    SELECT coalesce(jsonb_agg(app.redact_audit_json(elem)), '[]'::jsonb)
      INTO v_out
    FROM jsonb_array_elements(p_input) AS elem;
    RETURN v_out;
  END IF;
  RETURN p_input;
END;
$$;

REVOKE ALL ON FUNCTION app.redact_audit_json(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.redact_audit_json(jsonb) TO app_runtime, ledger_writer, audit_writer;

-- Keep DB-stamped created_at (013) and reject a forged session actor.
CREATE OR REPLACE FUNCTION app.audit_logs_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.created_at := pg_catalog.now();
  NEW.actor_type := coalesce(NEW.actor_type, 'user');
  NEW.status := coalesce(NEW.status, 'success');
  NEW.old_values := app.redact_audit_json(coalesce(NEW.old_values, '{}'::jsonb));
  NEW.new_values := app.redact_audit_json(coalesce(NEW.new_values, '{}'::jsonb));
  NEW.metadata := app.redact_audit_json(coalesce(NEW.metadata, '{}'::jsonb));
  -- otp / pin only as whole words, so "Updated shipping address" is kept.
  IF NEW.summary ~* '(password|passwd|token|secret|api[_-]?key|private[_-]?key|credential|authorization|cookie|jwt|service[_-]?role)'
     OR NEW.summary ~* '(^|[^a-z0-9])(otp|m?pin(?![_[:space:]-]?code))([^a-z0-9]|$)' THEN
    NEW.summary := '[redacted]';
  END IF;
  IF NEW.actor_type = 'user'
     AND NEW.actor_user_id IS DISTINCT FROM app.current_app_user_id() THEN
    RAISE EXCEPTION 'audit actor must match the verified session user' USING ERRCODE = '42501';
  END IF;
  IF NEW.actor_type = 'impersonated_admin' THEN
    RAISE EXCEPTION 'impersonated audit rows are not writable from this path' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

-- Session inserts stay actor-bound. Non-session types are not insertable under RLS.
DROP POLICY IF EXISTS audit_logs_insert ON public.audit_logs;
CREATE POLICY audit_logs_insert ON public.audit_logs
  FOR INSERT WITH CHECK (
    app.tenant_matches(tenant_id)
    AND actor_type = 'user'
    AND status IN ('success', 'denied', 'failed')
    AND actor_user_id IS NOT NULL
    AND actor_user_id = (SELECT app.current_app_user_id())
    AND impersonator_id IS NULL
  );

-- Session reads: operations managers do not see billing, auth, or credential actions.
CREATE OR REPLACE FUNCTION app.settings_audit_action_visible(p_role text, p_action text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_role = 'tenant_admin' THEN true
    WHEN p_role = 'operations_manager' THEN
      p_action ~ '^(catalog|stock|marketplace|order|pos|invoice|crm|quote|courier|shipment|alert|export)\.'
      AND p_action !~* 'credential'
    ELSE false
  END;
$$;
REVOKE ALL ON FUNCTION app.settings_audit_action_visible(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.settings_audit_action_visible(text, text) TO app_runtime, app_login;

-- Entity drawers (product, connection, order, ...). Every non-admin role gets the operations
-- manager allowlist, so billing, auth, member, and credential actions never show on a timeline.
-- can_read_entity_history and entity_history_assigned narrow it further by entity type and owner.
CREATE OR REPLACE FUNCTION app.entity_history_action_visible(p_role text, p_action text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_role = 'tenant_admin' THEN true
    WHEN p_role IN ('operations_manager', 'warehouse_staff', 'sales_rep') THEN
      app.settings_audit_action_visible('operations_manager', p_action)
    ELSE false
  END;
$$;
REVOKE ALL ON FUNCTION app.entity_history_action_visible(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.entity_history_action_visible(text, text) TO app_runtime, app_login;

-- Sales reps only see history for records assigned to the session user.
CREATE OR REPLACE FUNCTION app.entity_history_assigned(p_entity_type text, p_entity_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN app.current_role() IS DISTINCT FROM 'sales_rep' THEN true
    WHEN p_entity_type = 'crm_lead' THEN EXISTS (
      SELECT 1 FROM public.crm_leads l
      WHERE l.tenant_id = app.current_tenant_id()
        AND l.id::text = p_entity_id
        AND l.assigned_user_id = app.current_app_user_id()
        AND l.deleted_at IS NULL
    )
    WHEN p_entity_type = 'crm_deal' THEN EXISTS (
      SELECT 1 FROM public.crm_deals d
      WHERE d.tenant_id = app.current_tenant_id()
        AND d.id::text = p_entity_id
        AND d.assigned_user_id = app.current_app_user_id()
        AND d.deleted_at IS NULL
    )
    WHEN p_entity_type = 'crm_contact' THEN EXISTS (
      SELECT 1 FROM public.crm_contacts c
      JOIN public.crm_leads l ON l.id = c.lead_id AND l.tenant_id = c.tenant_id
      WHERE c.tenant_id = app.current_tenant_id()
        AND c.id::text = p_entity_id
        AND l.assigned_user_id = app.current_app_user_id()
        AND l.deleted_at IS NULL
    )
    WHEN p_entity_type = 'quotation' THEN EXISTS (
      SELECT 1 FROM public.quotations q
      JOIN public.crm_deals d ON d.id = q.deal_id AND d.tenant_id = q.tenant_id
      WHERE q.tenant_id = app.current_tenant_id()
        AND q.id::text = p_entity_id
        AND d.assigned_user_id = app.current_app_user_id()
        AND q.deleted_at IS NULL
        AND d.deleted_at IS NULL
    )
    ELSE false
  END;
$$;
REVOKE ALL ON FUNCTION app.entity_history_assigned(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.entity_history_assigned(text, text) TO app_runtime;

-- Failed logins, webhooks, cron, and public quote links.
-- Owned by audit_writer (NOBYPASSRLS). Not executable by app_login or app_runtime.
-- search_path is empty, so every name inside is schema-qualified.
--
-- Unknown-email failed logins: there is no user and no membership, so p_tenant_id is NULL
-- (audit_logs.tenant_id is nullable since 002). app.tenant_matches(NULL) is false, so no tenant
-- session can read these rows; only platform tooling outside tenant RLS sees them. The caller
-- must not put the typed email or password in metadata. Send a hash of the email if needed.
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
    'auth.login_failed', 'auth.login', 'auth.logout',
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

-- CREATE is required only so audit_writer can own the function. It is removed immediately.
GRANT CREATE ON SCHEMA app TO audit_writer;
ALTER FUNCTION app.audit_log_nonsession(text, text, text, text, uuid, text, text, jsonb, jsonb, jsonb, uuid)
  OWNER TO audit_writer;
REVOKE CREATE ON SCHEMA app FROM audit_writer;
REVOKE ALL ON FUNCTION app.audit_log_nonsession(text, text, text, text, uuid, text, text, jsonb, jsonb, jsonb, uuid)
  FROM PUBLIC, anon, authenticated, app_runtime, app_login, service_role;
GRANT EXECUTE ON FUNCTION app.audit_log_nonsession(text, text, text, text, uuid, text, text, jsonb, jsonb, jsonb, uuid)
  TO audit_writer;

CREATE POLICY audit_logs_writer_insert ON public.audit_logs
  FOR INSERT TO audit_writer
  WITH CHECK (
    actor_type IN ('system', 'webhook', 'public_link')
    AND actor_user_id IS NULL
    AND impersonator_id IS NULL
    AND status IN ('success', 'denied', 'failed')
    AND action IN (
      'auth.login_failed', 'auth.login', 'auth.logout',
      'quote.accepted', 'quote.converted', 'webhook.received'
    )
  );

CREATE OR REPLACE FUNCTION app.can_read_settings_audit_log(p_role text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_role IN ('tenant_admin', 'operations_manager');
$$;

REVOKE ALL ON FUNCTION app.can_read_settings_audit_log(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_read_settings_audit_log(text) TO app_runtime, app_login;

CREATE OR REPLACE FUNCTION app.can_read_entity_history(p_role text, p_entity_type text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_role
    WHEN 'tenant_admin' THEN true
    WHEN 'operations_manager' THEN p_entity_type IN (
      'product', 'stock_ledger', 'channel_connection', 'order', 'invoice', 'credit_note',
      'quotation', 'crm_lead', 'crm_deal', 'crm_contact', 'shipment', 'notification'
    )
    WHEN 'warehouse_staff' THEN p_entity_type IN ('product', 'order', 'shipment', 'stock_ledger')
    WHEN 'sales_rep' THEN p_entity_type IN ('quotation', 'crm_lead', 'crm_deal', 'crm_contact')
    ELSE false
  END;
$$;

REVOKE ALL ON FUNCTION app.can_read_entity_history(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.can_read_entity_history(text, text) TO app_runtime, app_login;
