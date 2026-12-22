-- Phase 7 (Part 1): real-time alerts, per-user read receipts, NotificationAdapter outbox,
-- encrypted channel credentials, marketplace event ingestion. 013-022 are released and never edited.
--
--  N1  notifications: normalized event types, entity reference, severity, role / user audience,
--      a monotonic `seq` cursor for the SSE stream, surge batches. Idempotent by
--      (tenant_id, dedupe_key) and, for order-scoped events, (tenant_id, event_type,
--      source_channel, external_order_id). A RESTRICTIVE policy shows a row only to the roles /
--      users in its audience (sales reps: their own orders, quotes, leads, deals).
--  N2  notification_reads: per-user read receipts. A member marks only their own rows; another
--      member's unread count never changes. The legacy shared `read_at` column is dropped.
--  N3  notification_rules (tenant: which external channels per event, critical override),
--      notification_settings (tenant: quiet hours in tenants.timezone, surge batching),
--      user_notification_preferences (own row only: muted channels per event, chime, phone).
--  N4  notification_channel_configs / push_subscriptions: AES-256-GCM blobs sealed in Node
--      (CREDENTIALS_ENCRYPTION_KEY, AAD bound to tenant + row + channel + provider). app_runtime
--      has no SELECT on ciphertext or masked previews; previews come from a definer function
--      (admin / ops) and plaintext only from the leased worker RPC.
--  N5  Emission: app.notify_emit() (definer) is the only writer besides the 5B legacy insert.
--      AFTER triggers on orders, stock_alerts, quotations, ndr_cases and sync_jobs call it, so
--      Phases 3-6.6 RPCs are unchanged. A scheduled scan emits order.sla_warning / crm.followup_due.
--  N6  Fan-out (AFTER INSERT on notifications): surge batching (> threshold events of one type in
--      the window collapse into one summary row), quiet hours (defer external sends), per-channel
--      / per-recipient outbox rows with idempotency keys. In-app rows are never deferred.
--  N7  Worker (sync_worker login, owner sync_runner): lease-gated claim / credentials / finish.
--      Metered channels (whatsapp, sms) reserve one message of the monthly allowance
--      (plans.whatsapp_credits_monthly, usage_counters 'metered_messages') under a per-tenant
--      advisory lock at claim time; exhausted quota ends the job as quota_exceeded, never sends.
--  N8  Marketplace webhooks / SQS: verified in Node, ingested by a definer that dedupes by
--      (tenant, connection, external_event_id), emits the alert and queues an order_fetch.
--
--  Error codes: OM070 notification channel not usable, OM071 messaging quota exhausted,
--  OM072 sandbox-only action, OM073 notification rule / settings invalid.

-- ===========================================================================
-- Reference helpers (mirror lib/notifications/events.ts)
-- ===========================================================================
CREATE FUNCTION app.notify_event_valid(p_event text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_event IN ('order.created', 'order.cancelled', 'order.sla_warning', 'return.created', 'inventory.low_stock',
                     'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed',
                     'crm.followup_due', 'ndr.action_needed');
$$;

CREATE FUNCTION app.notify_channel_valid(p_channel text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_channel IN ('email', 'slack', 'telegram', 'web_push', 'whatsapp', 'sms');
$$;

CREATE FUNCTION app.notify_channel_metered(p_channel text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_channel IN ('whatsapp', 'sms');
$$;

CREATE FUNCTION app.notify_provider_valid(p_channel text, p_provider text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_channel
    WHEN 'email' THEN p_provider = 'smtp'
    WHEN 'slack' THEN p_provider = 'slack_webhook'
    WHEN 'telegram' THEN p_provider = 'telegram_bot'
    WHEN 'web_push' THEN p_provider = 'vapid'
    WHEN 'whatsapp' THEN p_provider = 'whatsapp_cloud'
    WHEN 'sms' THEN p_provider IN ('twilio', 'msg91')
    ELSE false
  END;
$$;

-- Roles that may see an event (everyone else only through audience_user_ids). Margin approvals
-- and sync failures are manager-only; follow-ups go to the assignee.
CREATE FUNCTION app.notify_event_roles(p_event text)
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
    WHEN p_event IN ('ndr.action_needed', 'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed')
      THEN ARRAY['tenant_admin', 'operations_manager']
    ELSE ARRAY[]::text[]
  END;
$$;

CREATE FUNCTION app.notify_event_severity(p_event text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_event IN ('order.cancelled', 'ndr.action_needed') THEN 'critical'
    WHEN p_event IN ('order.created', 'quote.accepted') THEN 'info'
    ELSE 'warning'
  END;
$$;

-- Filtered list a batch summary links to (exact query params of the Phase 3-6.6 pages).
CREATE FUNCTION app.notify_list_link(p_event text, p_channel text)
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
  END;
$$;

CREATE FUNCTION app.notify_channel_label(p_channel text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_channel
    WHEN 'amazon' THEN 'Amazon' WHEN 'flipkart' THEN 'Flipkart' WHEN 'shopify' THEN 'Shopify'
    WHEN 'woocommerce' THEN 'WooCommerce' WHEN 'meesho' THEN 'Meesho' WHEN 'ebay' THEN 'eBay'
    WHEN 'walmart' THEN 'Walmart' WHEN 'noon' THEN 'Noon' WHEN 'sandbox_simulator' THEN 'Sandbox'
    WHEN 'b2b_wholesale' THEN 'B2B' WHEN 'crm_direct' THEN 'Direct' WHEN 'manual' THEN 'Manual'
    ELSE pg_catalog.initcap(pg_catalog.replace(coalesce(p_channel, 'order'), '_', ' '))
  END;
$$;

-- Unknown / malformed IANA names fall back to UTC instead of failing the caller's transaction.
CREATE FUNCTION app.notify_safe_tz(p_tz text)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
  IF p_tz IS NULL OR p_tz !~ '^[A-Za-z]+(/[A-Za-z0-9_+-]+){0,2}$' THEN
    RETURN 'UTC';
  END IF;
  PERFORM pg_catalog.now() AT TIME ZONE p_tz;
  RETURN p_tz;
EXCEPTION WHEN invalid_parameter_value THEN
  RETURN 'UTC';
END;
$$;

-- When the quiet window that contains p_now ends (NULL = not in quiet hours). Handles overnight
-- windows (22:00 -> 07:00) in the tenant's wall-clock time. Mirrors lib/notifications/quiet-hours.ts.
CREATE FUNCTION app.notify_quiet_end(p_now timestamptz, p_tz text, p_start time, p_end time)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_tz text := app.notify_safe_tz(p_tz);
  v_local timestamp;
  v_t time;
  v_day date;
  v_end timestamp;
BEGIN
  IF p_now IS NULL OR p_start IS NULL OR p_end IS NULL OR p_start = p_end THEN
    RETURN NULL;
  END IF;
  v_local := p_now AT TIME ZONE v_tz;
  v_t := v_local::time;
  v_day := v_local::date;
  IF p_start < p_end THEN
    IF v_t >= p_start AND v_t < p_end THEN v_end := v_day + p_end; ELSE RETURN NULL; END IF;
  ELSIF v_t >= p_start THEN
    v_end := (v_day + 1) + p_end;
  ELSIF v_t < p_end THEN
    v_end := v_day + p_end;
  ELSE
    RETURN NULL;
  END IF;
  RETURN v_end AT TIME ZONE v_tz;
END;
$$;

-- Migration owner / seed only (no tenant context, superuser or BYPASSRLS session).
CREATE FUNCTION app.notify_privileged_session()
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user AND (r.rolsuper OR r.rolbypassrls));
$$;

-- ===========================================================================
-- N1: notifications
-- ===========================================================================
UPDATE public.notifications SET event_type = CASE event_type
  WHEN 'stock.low' THEN 'inventory.low_stock' WHEN 'channel.sync_error' THEN 'sync.failed' ELSE event_type END
WHERE event_type IN ('stock.low', 'channel.sync_error');
DELETE FROM public.notifications WHERE NOT app.notify_event_valid(event_type);

CREATE SEQUENCE public.notifications_seq_counter AS bigint;
ALTER TABLE public.notifications DROP COLUMN read_at;
ALTER TABLE public.notifications
  ADD COLUMN seq bigint NOT NULL DEFAULT nextval('public.notifications_seq_counter'),
  ADD COLUMN entity_type text,
  ADD COLUMN entity_id uuid,
  ADD COLUMN source_channel text,
  ADD COLUMN severity text NOT NULL DEFAULT 'info',
  ADD COLUMN audience_roles text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN audience_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN is_batch boolean NOT NULL DEFAULT false,
  ADD COLUMN batch_of uuid,
  ADD COLUMN batch_count integer,
  ADD COLUMN batch_window_end timestamptz,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER SEQUENCE public.notifications_seq_counter OWNED BY public.notifications.seq;
UPDATE public.notifications SET audience_roles = app.notify_event_roles(event_type), severity = app.notify_event_severity(event_type);

ALTER TABLE public.notifications

  ADD CONSTRAINT notifications_seq_key UNIQUE (seq),
  ADD CONSTRAINT notifications_event_check CHECK (app.notify_event_valid(event_type)),
  ADD CONSTRAINT notifications_severity_check CHECK (severity IN ('info', 'warning', 'critical')),
  ADD CONSTRAINT notifications_entity_type_check CHECK (
    entity_type IS NULL OR entity_type IN ('order', 'quotation', 'product', 'stock_alert', 'sync_job', 'ndr_case',
                                            'crm_lead', 'crm_deal', 'crm_activity', 'b2b_account', 'channel_connection', 'shipment')),
  ADD CONSTRAINT notifications_text_check CHECK (
    char_length(title) BETWEEN 1 AND 200 AND title !~ '[[:cntrl:]]'
    AND (body IS NULL OR (char_length(body) <= 500 AND body !~ '[\x01-\x08\x0b-\x1f\x7f]'))
    AND char_length(dedupe_key) BETWEEN 3 AND 200 AND dedupe_key ~ '^[[:graph:]]+$'
    AND (external_order_id IS NULL OR char_length(external_order_id) <= 120)
    AND (source_channel IS NULL OR source_channel ~ '^[a-z0-9_]{1,40}$')),
  ADD CONSTRAINT notifications_deep_link_check CHECK (
    deep_link IS NULL OR (char_length(deep_link) <= 300 AND deep_link ~ '^/[A-Za-z0-9/_?=&%.:-]*$' AND deep_link !~ '^//')),
  ADD CONSTRAINT notifications_audience_check CHECK (
    audience_roles <@ ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff', 'sales_rep', 'viewer']
    AND cardinality(audience_user_ids) <= 20),
  ADD CONSTRAINT notifications_payload_check CHECK (jsonb_typeof(payload) = 'object' AND char_length(payload::text) <= 4096),
  ADD CONSTRAINT notifications_batch_check CHECK (
    (is_batch = (batch_count IS NOT NULL)) AND (is_batch = (batch_window_end IS NOT NULL))
    AND (NOT is_batch OR (batch_of IS NULL AND batch_count >= 1))),
  ADD CONSTRAINT notifications_batch_fkey FOREIGN KEY (tenant_id, batch_of) REFERENCES public.notifications (tenant_id, id) ON DELETE SET NULL (batch_of);

-- DB-level idempotency for order-scoped events: one alert per (event, marketplace order), whatever
-- the source (webhook, SQS redelivery, poll, ingestion trigger). The normalize trigger derives the
-- dedupe key from the same columns, so both constraints always agree.
CREATE UNIQUE INDEX notifications_order_event_key ON public.notifications (tenant_id, event_type, source_channel, external_order_id)
  WHERE event_type IN ('order.created', 'order.cancelled', 'return.created') AND external_order_id IS NOT NULL
    AND source_channel IS NOT NULL AND NOT is_batch;
CREATE INDEX notifications_tenant_seq_idx ON public.notifications (tenant_id, seq);
CREATE INDEX notifications_tenant_event_idx ON public.notifications (tenant_id, event_type, created_at DESC);
CREATE INDEX notifications_tenant_open_batch_idx ON public.notifications (tenant_id, event_type, batch_window_end) WHERE is_batch;
CREATE INDEX notifications_tenant_batch_of_idx ON public.notifications (tenant_id, batch_of) WHERE batch_of IS NOT NULL;

CREATE TRIGGER notifications_updated_at BEFORE UPDATE ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Every insert path (definer emitter, 5B legacy public-link insert, seed): audience and severity
-- are derived here, never widened by the caller; order-scoped dedupe keys are canonical.
CREATE FUNCTION app.tg_notifications_normalize()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NOT NEW.is_batch AND NEW.event_type IN ('order.created', 'order.cancelled', 'return.created')
     AND NEW.external_order_id IS NOT NULL AND NEW.source_channel IS NOT NULL THEN
    NEW.dedupe_key := NEW.event_type || ':' || NEW.source_channel || ':' || NEW.external_order_id;
  END IF;
  -- Audience can only narrow the event's default roles.
  IF cardinality(NEW.audience_roles) = 0 AND cardinality(NEW.audience_user_ids) = 0 THEN
    NEW.audience_roles := app.notify_event_roles(NEW.event_type);
  ELSE
    NEW.audience_roles := ARRAY(SELECT r FROM unnest(NEW.audience_roles) r WHERE r = ANY (app.notify_event_roles(NEW.event_type)) ORDER BY r);
  END IF;
  IF cardinality(NEW.audience_roles) = 0 AND cardinality(NEW.audience_user_ids) = 0 THEN
    -- Nobody named: managers see it rather than nobody.
    NEW.audience_roles := ARRAY['operations_manager', 'tenant_admin'];
  END IF;
  NEW.severity := coalesce(NEW.severity, app.notify_event_severity(NEW.event_type));
  RETURN NEW;
END;
$$;
CREATE TRIGGER notifications_05_normalize BEFORE INSERT ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION app.tg_notifications_normalize();

-- ===========================================================================
-- N2: per-user read receipts
-- ===========================================================================
CREATE TABLE public.notification_reads (
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  notification_id uuid NOT NULL,
  read_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, notification_id),
  CONSTRAINT notification_reads_notification_fkey
    FOREIGN KEY (tenant_id, notification_id) REFERENCES public.notifications (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX notification_reads_tenant_notification_idx ON public.notification_reads (tenant_id, notification_id);

-- The reader is always the session user, and the notification must be visible to them (the
-- lookup below runs under the caller's RLS, so an admin-only alert id cannot be "read" by others).
CREATE FUNCTION app.tg_notification_reads_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'app_runtime' THEN
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;
  NEW.user_id := app.current_app_user_id();
  NEW.read_at := pg_catalog.now();
  IF NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.notification_id) THEN
    RAISE EXCEPTION 'notification not found' USING ERRCODE = 'OM002', DETAIL = 'notification_id';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notification_reads_05_guard BEFORE INSERT ON public.notification_reads
  FOR EACH ROW EXECUTE FUNCTION app.tg_notification_reads_guard();

-- ===========================================================================
-- N3: rules, tenant settings, user preferences
-- ===========================================================================
DELETE FROM public.notification_rules WHERE NOT app.notify_event_valid(event_type);
ALTER TABLE public.notification_rules DROP COLUMN channels, DROP COLUMN quiet_hours;
ALTER TABLE public.notification_rules
  ADD COLUMN channels text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN audience_roles text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN in_app boolean NOT NULL DEFAULT true,
  ADD COLUMN bypass_quiet_hours boolean NOT NULL DEFAULT false,
  ADD COLUMN created_by uuid,
  ADD COLUMN updated_by uuid;
DELETE FROM public.notification_rules r USING public.notification_rules r2
WHERE r.tenant_id = r2.tenant_id AND r.event_type = r2.event_type AND r.id > r2.id;
ALTER TABLE public.notification_rules
  ADD CONSTRAINT notification_rules_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT notification_rules_event_key UNIQUE (tenant_id, event_type),
  ADD CONSTRAINT notification_rules_event_check CHECK (app.notify_event_valid(event_type)),
  ADD CONSTRAINT notification_rules_channels_check CHECK (
    channels <@ ARRAY['email', 'slack', 'telegram', 'web_push', 'whatsapp', 'sms'] AND cardinality(channels) <= 6),
  ADD CONSTRAINT notification_rules_roles_check CHECK (
    audience_roles <@ ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff', 'sales_rep', 'viewer']);
DROP INDEX public.notification_rules_tenant_event_idx;

CREATE TABLE public.notification_settings (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
  quiet_hours_enabled boolean NOT NULL DEFAULT false,
  quiet_start time,
  quiet_end time,
  quiet_allow_critical boolean NOT NULL DEFAULT true,
  surge_enabled boolean NOT NULL DEFAULT true,
  surge_threshold integer NOT NULL DEFAULT 5,
  surge_window_seconds integer NOT NULL DEFAULT 300,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_settings_quiet_check CHECK (
    NOT quiet_hours_enabled OR (quiet_start IS NOT NULL AND quiet_end IS NOT NULL AND quiet_start <> quiet_end)),
  CONSTRAINT notification_settings_surge_check CHECK (
    surge_threshold BETWEEN 2 AND 100 AND surge_window_seconds BETWEEN 60 AND 3600)
);
CREATE TRIGGER notification_settings_updated_at BEFORE UPDATE ON public.notification_settings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.user_notification_preferences RENAME COLUMN channels TO muted_channels;
UPDATE public.user_notification_preferences SET muted_channels = '{}'::jsonb;
ALTER TABLE public.user_notification_preferences
  ADD COLUMN toast_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN phone_e164 text,
  ADD CONSTRAINT user_notification_preferences_muted_shape CHECK (
    jsonb_typeof(muted_channels) = 'object' AND char_length(muted_channels::text) <= 2048),
  ADD CONSTRAINT user_notification_preferences_phone_format CHECK (phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{6,14}$');
DROP INDEX public.user_notification_preferences_tenant_user_idx;

-- muted_channels = { "<event_type>": ["email", "web_push", ...] }; keys and values are validated.
CREATE FUNCTION app.tg_user_notification_preferences_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_key text;
  v_val jsonb;
BEGIN
  IF current_user = 'app_runtime' THEN
    IF NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
      RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
      NEW.user_id := app.current_app_user_id();
    ELSIF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'preferences belong to their owner' USING ERRCODE = '42501';
    END IF;
  END IF;
  FOR v_key, v_val IN SELECT k, v FROM jsonb_each(NEW.muted_channels) AS e(k, v) LOOP
    IF NOT app.notify_event_valid(v_key) OR jsonb_typeof(v_val) <> 'array' OR jsonb_array_length(v_val) > 6
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_val) x WHERE jsonb_typeof(x) <> 'string' OR NOT app.notify_channel_valid(x #>> '{}')) THEN
      RAISE EXCEPTION 'invalid muted channel map' USING ERRCODE = '22023', DETAIL = 'muted_channels';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER user_notification_preferences_05_guard BEFORE INSERT OR UPDATE ON public.user_notification_preferences
  FOR EACH ROW EXECUTE FUNCTION app.tg_user_notification_preferences_guard();

CREATE FUNCTION app.tg_notification_rules_validate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  NEW.channels := ARRAY(SELECT DISTINCT c FROM unnest(NEW.channels) c ORDER BY c);
  NEW.audience_roles := ARRAY(SELECT DISTINCT r FROM unnest(NEW.audience_roles) r ORDER BY r);
  IF current_user = 'app_runtime' THEN
    NEW.updated_by := app.current_app_user_id();
    IF TG_OP = 'INSERT' THEN NEW.created_by := app.current_app_user_id(); END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notification_rules_05_guard BEFORE INSERT OR UPDATE ON public.notification_rules
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager');
CREATE TRIGGER notification_rules_06_validate BEFORE INSERT OR UPDATE ON public.notification_rules
  FOR EACH ROW EXECUTE FUNCTION app.tg_notification_rules_validate();

CREATE FUNCTION app.tg_notification_settings_stamp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user = 'app_runtime' THEN
    NEW.updated_by := app.current_app_user_id();
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notification_settings_05_guard BEFORE INSERT OR UPDATE ON public.notification_settings
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager');
CREATE TRIGGER notification_settings_06_stamp BEFORE INSERT OR UPDATE ON public.notification_settings
  FOR EACH ROW EXECUTE FUNCTION app.tg_notification_settings_stamp();

-- ===========================================================================
-- N4: channel configs (encrypted) and Web Push subscriptions (encrypted)
-- ===========================================================================
CREATE TABLE public.notification_channel_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  channel text NOT NULL,
  provider text NOT NULL,
  sandbox boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active',
  display_name text,
  -- Non-secret routing values only (Telegram chat id, WhatsApp phone number id / template,
  -- sender ids, VAPID public key + subject, email from address). Secrets are in the ciphertext.
  target jsonb NOT NULL DEFAULT '{}'::jsonb,
  credentials_ciphertext bytea,
  credentials_key_version smallint,
  credentials_preview jsonb NOT NULL DEFAULT '{}'::jsonb,
  credentials_updated_at timestamptz,
  last_error_code text,
  last_error_at timestamptz,
  last_used_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_channel_configs_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT notification_channel_configs_channel_key UNIQUE (tenant_id, channel),
  CONSTRAINT notification_channel_configs_provider_check CHECK (app.notify_provider_valid(channel, provider)),
  CONSTRAINT notification_channel_configs_status_check CHECK (status IN ('active', 'disabled', 'error')),
  CONSTRAINT notification_channel_configs_cipher_pair CHECK ((credentials_ciphertext IS NULL) = (credentials_key_version IS NULL)),
  CONSTRAINT notification_channel_configs_sandbox_no_secrets CHECK (NOT sandbox OR credentials_ciphertext IS NULL),
  CONSTRAINT notification_channel_configs_live_needs_secret CHECK (sandbox OR credentials_ciphertext IS NOT NULL),
  CONSTRAINT notification_channel_configs_cipher_size CHECK (
    credentials_ciphertext IS NULL OR octet_length(credentials_ciphertext) BETWEEN 32 AND 8192),
  CONSTRAINT notification_channel_configs_key_version_check CHECK (coalesce(credentials_key_version, 1) >= 1),
  CONSTRAINT notification_channel_configs_shape CHECK (
    jsonb_typeof(target) = 'object' AND char_length(target::text) <= 2048
    AND jsonb_typeof(credentials_preview) = 'object' AND char_length(credentials_preview::text) <= 1024
    AND (display_name IS NULL OR display_name ~ '^[[:print:]]{1,80}$')
    AND (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,60}$'))
);
CREATE INDEX notification_channel_configs_tenant_status_idx ON public.notification_channel_configs (tenant_id, status);
CREATE TRIGGER notification_channel_configs_updated_at BEFORE UPDATE ON public.notification_channel_configs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE FUNCTION app.tg_notification_channel_configs_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'app_runtime' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := app.current_app_user_id();
    NEW.last_error_code := NULL;
    NEW.last_error_at := NULL;
    NEW.last_used_at := NULL;
    IF NEW.status = 'error' THEN NEW.status := 'active'; END IF;
  ELSE
    IF NEW.channel IS DISTINCT FROM OLD.channel OR NEW.sandbox IS DISTINCT FROM OLD.sandbox THEN
      RAISE EXCEPTION 'channel and mode cannot change; remove and re-add the channel' USING ERRCODE = '42501';
    END IF;
    -- Only the worker marks a channel as failing; tenants may enable / disable.
    IF NEW.status = 'error' AND OLD.status <> 'error' THEN
      RAISE EXCEPTION 'status transition not allowed' USING ERRCODE = '42501';
    END IF;
    IF NEW.credentials_ciphertext IS DISTINCT FROM OLD.credentials_ciphertext THEN
      NEW.last_error_code := NULL;
      NEW.last_error_at := NULL;
      IF NEW.status = 'error' THEN NEW.status := 'active'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notification_channel_configs_05_guard BEFORE INSERT OR UPDATE OR DELETE ON public.notification_channel_configs
  FOR EACH ROW EXECUTE FUNCTION app.tg_notification_channel_configs_guard();

CREATE TABLE public.push_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  -- SHA-256 of the endpoint URL (dedupe); the endpoint and its keys live only in the ciphertext.
  endpoint_hash text NOT NULL,
  endpoint_host text NOT NULL,
  label text,
  ciphertext bytea NOT NULL,
  key_version smallint NOT NULL,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT push_subscriptions_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT push_subscriptions_endpoint_key UNIQUE (tenant_id, endpoint_hash),
  CONSTRAINT push_subscriptions_shape CHECK (
    endpoint_hash ~ '^[0-9a-f]{64}$'
    AND endpoint_host ~ '^[a-z0-9.-]{3,253}$'
    AND (label IS NULL OR label ~ '^[[:print:]]{1,80}$')
    AND octet_length(ciphertext) BETWEEN 32 AND 4096 AND key_version >= 1)
);
CREATE INDEX push_subscriptions_tenant_user_idx ON public.push_subscriptions (tenant_id, user_id);

CREATE FUNCTION app.tg_push_subscriptions_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'app_runtime' THEN
    RETURN NEW;
  END IF;
  IF NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;
  NEW.user_id := app.current_app_user_id();
  NEW.last_used_at := NULL;
  IF (SELECT count(*) FROM public.push_subscriptions s WHERE s.tenant_id = NEW.tenant_id AND s.user_id = NEW.user_id) >= 10 THEN
    RAISE EXCEPTION 'too many push subscriptions' USING ERRCODE = 'OM011', DETAIL = 'push_subscriptions';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER push_subscriptions_05_guard BEFORE INSERT ON public.push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION app.tg_push_subscriptions_guard();

-- ===========================================================================
-- N6: outbox, delivery logs
-- ===========================================================================
CREATE TABLE public.notification_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  notification_id uuid NOT NULL,
  channel text NOT NULL,
  channel_config_id uuid NOT NULL,
  recipient_user_id uuid,
  push_subscription_id uuid,
  metered boolean NOT NULL DEFAULT false,
  quota_reserved boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'queued',
  deferred_reason text,
  idempotency_key text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  run_after timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  leased_until timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT notification_outbox_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT notification_outbox_idempotency_key UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT notification_outbox_notification_fkey
    FOREIGN KEY (tenant_id, notification_id) REFERENCES public.notifications (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT notification_outbox_config_fkey
    FOREIGN KEY (tenant_id, channel_config_id) REFERENCES public.notification_channel_configs (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT notification_outbox_user_fkey FOREIGN KEY (recipient_user_id) REFERENCES public.users (id) ON DELETE CASCADE,
  CONSTRAINT notification_outbox_push_fkey
    FOREIGN KEY (tenant_id, push_subscription_id) REFERENCES public.push_subscriptions (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT notification_outbox_channel_check CHECK (app.notify_channel_valid(channel)),
  CONSTRAINT notification_outbox_status_check CHECK (status IN (
    'queued', 'running', 'sent', 'sent_sandbox', 'failed', 'dead', 'skipped', 'quota_exceeded')),
  CONSTRAINT notification_outbox_recipient_check CHECK (
    (channel IN ('slack', 'telegram')) = (recipient_user_id IS NULL)
    AND (channel = 'web_push') = (push_subscription_id IS NOT NULL)
    AND metered = app.notify_channel_metered(channel) AND (quota_reserved <= metered)),
  CONSTRAINT notification_outbox_lease_pair CHECK ((status = 'running') = (lease_token IS NOT NULL AND leased_until IS NOT NULL)),
  CONSTRAINT notification_outbox_text_check CHECK (
    idempotency_key ~ '^[A-Za-z0-9:_-]{8,160}$'
    AND (deferred_reason IS NULL OR deferred_reason IN ('quiet_hours', 'surge_window'))
    AND (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,60}$')
    AND attempts >= 0 AND max_attempts BETWEEN 1 AND 10)
);
CREATE INDEX notification_outbox_claim_idx ON public.notification_outbox (run_after) WHERE status = 'queued';
CREATE INDEX notification_outbox_lease_idx ON public.notification_outbox (leased_until) WHERE status = 'running';
CREATE INDEX notification_outbox_tenant_notification_idx ON public.notification_outbox (tenant_id, notification_id);
CREATE INDEX notification_outbox_tenant_status_idx ON public.notification_outbox (tenant_id, status, created_at DESC);
CREATE TRIGGER notification_outbox_updated_at BEFORE UPDATE ON public.notification_outbox
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DELETE FROM public.notification_delivery_logs;
ALTER TABLE public.notification_delivery_logs
  ADD COLUMN outbox_id uuid,
  ADD COLUMN recipient_user_id uuid,
  ADD COLUMN provider text,
  ADD COLUMN sandbox boolean NOT NULL DEFAULT false,
  ADD COLUMN attempt integer,
  ADD COLUMN duration_ms integer,
  ADD COLUMN error_code text,
  ADD CONSTRAINT notification_delivery_logs_outbox_fkey
    FOREIGN KEY (tenant_id, outbox_id) REFERENCES public.notification_outbox (tenant_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT notification_delivery_logs_channel_check CHECK (app.notify_channel_valid(channel)),
  ADD CONSTRAINT notification_delivery_logs_status_check CHECK (status IN (
    'sent', 'sent_sandbox', 'retry', 'failed', 'dead', 'skipped', 'quota_exceeded')),
  ADD CONSTRAINT notification_delivery_logs_shape CHECK (
    jsonb_typeof(provider_response) = 'object' AND char_length(provider_response::text) <= 2048
    AND (error_code IS NULL OR error_code ~ '^[a-z0-9_]{1,60}$')
    AND (provider IS NULL OR provider ~ '^[a-z0-9_]{1,40}$'));
CREATE INDEX notification_delivery_logs_tenant_notification_idx ON public.notification_delivery_logs (tenant_id, notification_id, created_at DESC);

-- High-volume delivery history is append-only (like sync_logs).
CREATE FUNCTION app.tg_notification_delivery_logs_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'notification delivery logs are append-only' USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER notification_delivery_logs_immutable BEFORE UPDATE OR DELETE ON public.notification_delivery_logs
  FOR EACH ROW EXECUTE FUNCTION app.tg_notification_delivery_logs_immutable();

-- ===========================================================================
-- N8: marketplace webhook inbox + webhook secret on channel connections
-- ===========================================================================
ALTER TABLE public.channel_connections
  ADD COLUMN webhook_secret_ciphertext bytea,
  ADD COLUMN webhook_secret_key_version smallint,
  ADD COLUMN webhook_secret_updated_at timestamptz,
  ADD CONSTRAINT channel_connections_webhook_secret_pair CHECK (
    (webhook_secret_ciphertext IS NULL) = (webhook_secret_key_version IS NULL)
    AND (webhook_secret_ciphertext IS NULL OR octet_length(webhook_secret_ciphertext) BETWEEN 32 AND 1024));

CREATE TABLE public.marketplace_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  channel_connection_id uuid NOT NULL,
  channel text NOT NULL,
  external_event_id text NOT NULL,
  topic text NOT NULL,
  event_type text,
  external_order_id text,
  occurred_at timestamptz,
  notification_id uuid,
  received_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketplace_webhook_events_dedupe_key UNIQUE (tenant_id, channel_connection_id, external_event_id),
  CONSTRAINT marketplace_webhook_events_connection_fkey
    FOREIGN KEY (tenant_id, channel_connection_id) REFERENCES public.channel_connections (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT marketplace_webhook_events_notification_fkey
    FOREIGN KEY (tenant_id, notification_id) REFERENCES public.notifications (tenant_id, id) ON DELETE SET NULL (notification_id),
  CONSTRAINT marketplace_webhook_events_shape CHECK (
    external_event_id ~ '^[A-Za-z0-9_.:-]{1,120}$' AND topic ~ '^[A-Za-z0-9_./ -]{1,80}$'
    AND (event_type IS NULL OR app.notify_event_valid(event_type))
    AND (external_order_id IS NULL OR external_order_id ~ '^[A-Za-z0-9._-]{1,80}$'))
);
CREATE INDEX marketplace_webhook_events_tenant_idx ON public.marketplace_webhook_events (tenant_id, received_at DESC);

-- ===========================================================================
-- N5: emission core
-- ===========================================================================
-- The single writer of new alerts. Tenant comes from the trusted caller (trigger row, leased
-- job, verified webhook connection), never from a request body. Duplicate keys change nothing,
-- except that an alert raised before its order existed (webhook first) gains the order link.
CREATE FUNCTION app.notify_emit(
  p_tenant uuid,
  p_event text,
  p_entity_type text,
  p_entity_id uuid,
  p_source_channel text,
  p_external_ref text,
  p_dedupe text,
  p_title text,
  p_body text,
  p_deep_link text,
  p_payload jsonb,
  p_user_ids uuid[],
  p_severity text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_rule record;
  v_roles text[];
  v_users uuid[];
  v_id uuid;
BEGIN
  IF p_tenant IS NULL OR NOT app.notify_event_valid(p_event) THEN
    RAISE EXCEPTION 'invalid notification event' USING ERRCODE = '22023', DETAIL = 'event_type';
  END IF;
  IF NOT app.sync_runner_scope(p_tenant) THEN
    IF app.current_tenant_id() IS NULL AND app.notify_privileged_session() THEN
      RETURN NULL;  -- migration owner / seed
    END IF;
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;

  SELECT r.in_app, r.audience_roles INTO v_rule FROM public.notification_rules r
  WHERE r.tenant_id = p_tenant AND r.event_type = p_event;
  IF FOUND AND NOT v_rule.in_app THEN
    RETURN NULL;
  END IF;
  v_roles := app.notify_event_roles(p_event);
  IF FOUND AND cardinality(v_rule.audience_roles) > 0 THEN
    v_roles := ARRAY(SELECT r FROM unnest(v_roles) r WHERE r = ANY (v_rule.audience_roles));
  END IF;
  v_users := ARRAY(SELECT DISTINCT u FROM unnest(coalesce(p_user_ids, '{}'::uuid[])) u WHERE u IS NOT NULL LIMIT 20);
  IF cardinality(v_roles) = 0 AND cardinality(v_users) = 0 THEN
    v_roles := ARRAY['operations_manager', 'tenant_admin'];
  END IF;

  INSERT INTO public.notifications AS n (
    tenant_id, event_type, entity_type, entity_id, source_channel, external_order_id, title, body, deep_link,
    dedupe_key, severity, audience_roles, audience_user_ids, payload)
  VALUES (
    p_tenant, p_event, p_entity_type, p_entity_id, p_source_channel, p_external_ref,
    pg_catalog.left(pg_catalog.regexp_replace(p_title, '[[:cntrl:]]+', ' ', 'g'), 200),
    pg_catalog.left(pg_catalog.regexp_replace(p_body, '[\x01-\x08\x0b-\x1f\x7f]+', ' ', 'g'), 500),
    p_deep_link, coalesce(p_dedupe, p_event || ':' || coalesce(p_entity_id::text, p_external_ref)),
    coalesce(p_severity, app.notify_event_severity(p_event)), v_roles, v_users, coalesce(p_payload, '{}'::jsonb))
  ON CONFLICT (tenant_id, dedupe_key) DO UPDATE
    SET entity_type = EXCLUDED.entity_type, entity_id = EXCLUDED.entity_id, deep_link = EXCLUDED.deep_link,
        audience_user_ids = ARRAY(SELECT DISTINCT u FROM unnest(n.audience_user_ids || EXCLUDED.audience_user_ids) u LIMIT 20)
    WHERE n.entity_id IS NULL AND EXCLUDED.entity_id IS NOT NULL
  RETURNING n.id INTO v_id;
  RETURN v_id;
END;
$$;

-- Fan-out: surge batching, then outbox rows per enabled external channel and recipient.
CREATE FUNCTION app.tg_notifications_fanout()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_set public.notification_settings;
  v_tz text;
  v_threshold integer;
  v_window integer;
  v_n integer;
  v_batch uuid;
  v_batch_count integer;
  v_totals jsonb;
  v_channels text[];
  v_rule record;
  v_cfg record;
  v_quiet timestamptz;
  v_run timestamptz;
  v_reason text;
  v_ch text;
  v_u record;
  v_s record;
BEGIN
  IF NOT app.sync_runner_scope(NEW.tenant_id) THEN
    IF app.current_tenant_id() IS NULL AND app.notify_privileged_session() THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_set FROM public.notification_settings s WHERE s.tenant_id = NEW.tenant_id;
  v_threshold := coalesce(v_set.surge_threshold, 5);
  v_window := coalesce(v_set.surge_window_seconds, 300);

  -- Surge batching: the event that pushes a type over the threshold inside the window opens a
  -- summary row; every member's still-queued external sends are cancelled; later events of the
  -- window join it. The summary itself is sent once, when its window closes.
  -- The lock is try-only: alerts run inside business transactions (POS checkout, stock moves,
  -- order ingestion) and must never block or deadlock them. A transaction that cannot take the
  -- lock right now skips batching for this one alert (it is delivered individually); only the
  -- holder can open or join a summary, so a summary is never created twice.
  IF NOT NEW.is_batch AND coalesce(v_set.surge_enabled, true)
     AND pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('notify_surge:' || NEW.tenant_id::text || ':' || NEW.event_type, 0)) THEN
    SELECT n.id INTO v_batch FROM public.notifications n
    WHERE n.tenant_id = NEW.tenant_id AND n.event_type = NEW.event_type AND n.is_batch AND n.batch_window_end > pg_catalog.now()
    ORDER BY n.created_at DESC LIMIT 1 FOR UPDATE;
    IF v_batch IS NULL THEN
      SELECT count(*) INTO v_n FROM public.notifications n
      WHERE n.tenant_id = NEW.tenant_id AND n.event_type = NEW.event_type AND NOT n.is_batch AND n.batch_of IS NULL
        AND n.created_at > pg_catalog.now() - pg_catalog.make_interval(secs => v_window);
      IF v_n > v_threshold THEN
        INSERT INTO public.notifications (tenant_id, event_type, title, body, deep_link, dedupe_key, severity, audience_roles,
                                          payload, is_batch, batch_count, batch_window_end, source_channel)
        VALUES (NEW.tenant_id, NEW.event_type, 'Alert burst', NULL, app.notify_list_link(NEW.event_type, NEW.source_channel),
                'batch:' || NEW.event_type || ':' || pg_catalog.replace(NEW.id::text, '-', ''),
                NEW.severity, NEW.audience_roles, '{}'::jsonb, true, 1,
                pg_catalog.now() + pg_catalog.make_interval(secs => v_window), NEW.source_channel)
        RETURNING id INTO v_batch;
        UPDATE public.notifications n SET batch_of = v_batch
        WHERE n.tenant_id = NEW.tenant_id AND n.event_type = NEW.event_type AND NOT n.is_batch AND n.batch_of IS NULL
          AND n.created_at > pg_catalog.now() - pg_catalog.make_interval(secs => v_window);
        UPDATE public.notification_outbox o SET status = 'skipped', last_error_code = 'batched', completed_at = pg_catalog.now()
        WHERE o.tenant_id = NEW.tenant_id AND o.status = 'queued'
          AND o.notification_id IN (SELECT n.id FROM public.notifications n WHERE n.tenant_id = NEW.tenant_id AND n.batch_of = v_batch);
      END IF;
    ELSE
      UPDATE public.notifications n SET batch_of = v_batch WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.id;
    END IF;

    IF v_batch IS NOT NULL THEN
      -- Combined total per currency (NUMERIC, never float), distinct channels, member count.
      SELECT coalesce(jsonb_object_agg(t.cur, t.total::text), '{}'::jsonb) INTO v_totals
      FROM (
        SELECT n.payload->>'currency' AS cur, sum((n.payload->>'amount')::numeric) AS total
        FROM public.notifications n
        WHERE n.tenant_id = NEW.tenant_id AND n.batch_of = v_batch
          AND n.payload->>'currency' ~ '^[A-Z]{3}$' AND n.payload->>'amount' ~ '^-?[0-9]{1,14}(\.[0-9]{1,4})?$'
        GROUP BY 1
      ) t;
      v_channels := ARRAY(SELECT DISTINCT n2.source_channel FROM public.notifications n2
                          WHERE n2.tenant_id = NEW.tenant_id AND n2.batch_of = v_batch AND n2.source_channel IS NOT NULL ORDER BY 1);
      SELECT count(*)::integer INTO v_batch_count FROM public.notifications n WHERE n.tenant_id = NEW.tenant_id AND n.batch_of = v_batch;
      UPDATE public.notifications n SET
        batch_count = v_batch_count,
        seq = pg_catalog.nextval('public.notifications_seq_counter'),
        title = CASE n.event_type
          WHEN 'order.created' THEN v_batch_count || ' new orders in the last ' || (v_window / 60) || ' minutes'
          WHEN 'order.cancelled' THEN v_batch_count || ' orders cancelled in the last ' || (v_window / 60) || ' minutes'
          WHEN 'inventory.low_stock' THEN v_batch_count || ' SKUs went low on stock'
          WHEN 'sync.failed' THEN v_batch_count || ' sync jobs failed'
          ELSE v_batch_count || ' alerts in the last ' || (v_window / 60) || ' minutes' END,
        deep_link = app.notify_list_link(n.event_type, CASE WHEN cardinality(v_channels) = 1 THEN v_channels[1] END),
        payload = jsonb_build_object('count', v_batch_count, 'totals', v_totals, 'channels', to_jsonb(v_channels),
                                     'window_seconds', v_window)
      WHERE n.tenant_id = NEW.tenant_id AND n.id = v_batch;
      RETURN NULL;
    END IF;
  END IF;

  -- External delivery: only channels a manager enabled for this event, and only configured ones.
  SELECT r.channels, r.bypass_quiet_hours INTO v_rule FROM public.notification_rules r
  WHERE r.tenant_id = NEW.tenant_id AND r.event_type = NEW.event_type AND r.enabled;
  IF NOT FOUND OR cardinality(v_rule.channels) = 0 THEN
    RETURN NULL;
  END IF;
  v_run := pg_catalog.now();
  IF NEW.is_batch THEN
    v_run := NEW.batch_window_end;
    v_reason := 'surge_window';
  END IF;
  IF coalesce(v_set.quiet_hours_enabled, false) AND NOT v_rule.bypass_quiet_hours
     AND NOT (NEW.severity = 'critical' AND v_set.quiet_allow_critical) THEN
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = NEW.tenant_id;
    v_quiet := app.notify_quiet_end(v_run, v_tz, v_set.quiet_start, v_set.quiet_end);
    IF v_quiet IS NOT NULL THEN
      v_run := v_quiet;
      v_reason := 'quiet_hours';
    END IF;
  END IF;

  FOREACH v_ch IN ARRAY v_rule.channels LOOP
    SELECT c.id INTO v_cfg FROM public.notification_channel_configs c
    WHERE c.tenant_id = NEW.tenant_id AND c.channel = v_ch AND c.status = 'active';
    CONTINUE WHEN NOT FOUND;
    IF v_ch IN ('slack', 'telegram') THEN
      INSERT INTO public.notification_outbox (tenant_id, notification_id, channel, channel_config_id, metered, run_after,
                                              deferred_reason, idempotency_key)
      VALUES (NEW.tenant_id, NEW.id, v_ch, v_cfg.id, false, v_run, v_reason,
              'nt:' || pg_catalog.replace(NEW.id::text, '-', '') || ':' || v_ch)
      ON CONFLICT (tenant_id, idempotency_key) DO NOTHING;
      CONTINUE;
    END IF;
    -- Per-user channels: the same audience predicate as the RLS read policy.
    FOR v_u IN
      SELECT tm.user_id FROM public.tenant_memberships tm
      JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
      LEFT JOIN public.user_notification_preferences p ON p.tenant_id = tm.tenant_id AND p.user_id = tm.user_id
      WHERE tm.tenant_id = NEW.tenant_id
        AND (tm.role::text = ANY (NEW.audience_roles) OR tm.user_id = ANY (NEW.audience_user_ids))
        AND NOT coalesce((p.muted_channels -> NEW.event_type) ? v_ch, false)
        AND (v_ch NOT IN ('sms', 'whatsapp') OR p.phone_e164 IS NOT NULL)
      ORDER BY tm.created_at, tm.user_id
      LIMIT 50
    LOOP
      IF v_ch = 'web_push' THEN
        FOR v_s IN SELECT s.id FROM public.push_subscriptions s
                   WHERE s.tenant_id = NEW.tenant_id AND s.user_id = v_u.user_id ORDER BY s.created_at DESC LIMIT 5 LOOP
          INSERT INTO public.notification_outbox (tenant_id, notification_id, channel, channel_config_id, recipient_user_id,
                                                  push_subscription_id, metered, run_after, deferred_reason, idempotency_key)
          VALUES (NEW.tenant_id, NEW.id, v_ch, v_cfg.id, v_u.user_id, v_s.id, false, v_run, v_reason,
                  'nt:' || pg_catalog.replace(NEW.id::text, '-', '') || ':wp:' || pg_catalog.replace(v_s.id::text, '-', ''))
          ON CONFLICT (tenant_id, idempotency_key) DO NOTHING;
        END LOOP;
      ELSE
        INSERT INTO public.notification_outbox (tenant_id, notification_id, channel, channel_config_id, recipient_user_id,
                                                metered, run_after, deferred_reason, idempotency_key)
        VALUES (NEW.tenant_id, NEW.id, v_ch, v_cfg.id, v_u.user_id, app.notify_channel_metered(v_ch), v_run, v_reason,
                'nt:' || pg_catalog.replace(NEW.id::text, '-', '') || ':' || v_ch || ':' || pg_catalog.replace(v_u.user_id::text, '-', ''))
        ON CONFLICT (tenant_id, idempotency_key) DO NOTHING;
      END IF;
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER notifications_50_fanout AFTER INSERT ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION app.tg_notifications_fanout();

-- ===========================================================================
-- N5: domain triggers (Phases 3-6.6 transactions are untouched; these only append alerts)
-- ===========================================================================
CREATE FUNCTION app.tg_orders_notify()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ref text := coalesce(NEW.external_order_id, NEW.order_number, NEW.id::text);
  v_src text := CASE WHEN NEW.external_order_id IS NOT NULL THEN NEW.channel END;
  v_users uuid[] := CASE WHEN NEW.created_by IS NOT NULL THEN ARRAY[NEW.created_by] ELSE '{}'::uuid[] END;
  v_payload jsonb := jsonb_build_object('channel', NEW.channel, 'order_number', NEW.order_number,
                                        'amount', NEW.grand_total::text, 'currency', NEW.currency::text);
  v_link text := '/orders?orderId=' || NEW.id::text;
BEGIN
  IF NEW.deleted_at IS NOT NULL OR NEW.source = 'pos' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM app.notify_emit(NEW.tenant_id, 'order.created', 'order', NEW.id, v_src, NEW.external_order_id,
      'order.created:' || NEW.id::text,
      'New ' || app.notify_channel_label(NEW.channel) || ' order ' || v_ref, NULL, v_link, v_payload, v_users);
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'cancelled' THEN
    PERFORM app.notify_emit(NEW.tenant_id, 'order.cancelled', 'order', NEW.id, v_src, NEW.external_order_id,
      'order.cancelled:' || NEW.id::text,
      app.notify_channel_label(NEW.channel) || ' order ' || v_ref || ' cancelled', NULL, v_link, v_payload, v_users);
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'return_rto' THEN
    PERFORM app.notify_emit(NEW.tenant_id, 'return.created', 'order', NEW.id, v_src, NEW.external_order_id,
      'return.created:' || NEW.id::text,
      'Return on ' || app.notify_channel_label(NEW.channel) || ' order ' || v_ref, NULL, v_link, v_payload, v_users);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER orders_90_notify AFTER INSERT OR UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION app.tg_orders_notify();

-- One alert per open stock_alerts row and type (low -> out of stock is a new alert).
CREATE FUNCTION app.tg_stock_alerts_notify()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_sku text;
  v_wh text;
BEGIN
  IF NEW.status <> 'open' OR (TG_OP = 'UPDATE' AND NEW.alert_type IS NOT DISTINCT FROM OLD.alert_type) THEN
    RETURN NULL;
  END IF;
  SELECT p.sku INTO v_sku FROM public.products p WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id;
  SELECT w.code INTO v_wh FROM public.warehouses w WHERE w.tenant_id = NEW.tenant_id AND w.id = NEW.warehouse_id;
  PERFORM app.notify_emit(NEW.tenant_id, 'inventory.low_stock', 'product', NEW.product_id, NULL, NULL,
    'inventory.low_stock:' || NEW.id::text || ':' || NEW.alert_type,
    CASE NEW.alert_type WHEN 'out_of_stock' THEN 'Out of stock: ' ELSE 'Low stock: ' END || coalesce(v_sku, 'SKU')
      || coalesce(' at ' || v_wh, ''),
    NULL, '/catalog?productId=' || NEW.product_id::text,
    jsonb_build_object('sku', v_sku, 'warehouse_code', v_wh, 'alert_type', NEW.alert_type,
                       'available', NEW.available_now::text, 'threshold', NEW.threshold::text),
    '{}'::uuid[], CASE NEW.alert_type WHEN 'out_of_stock' THEN 'critical' ELSE 'warning' END);
  RETURN NULL;
END;
$$;
CREATE TRIGGER stock_alerts_90_notify AFTER INSERT OR UPDATE OF alert_type ON public.stock_alerts
  FOR EACH ROW EXECUTE FUNCTION app.tg_stock_alerts_notify();

-- Quote acceptance / change request (keys match the 5B public-link insert, which then no-ops)
-- and margin approval requests (managers only: the margin itself is never in the alert).
CREATE FUNCTION app.tg_quotations_notify()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_users uuid[] := ARRAY(SELECT DISTINCT u FROM unnest(ARRAY[NEW.assigned_user_id, NEW.created_by]) u WHERE u IS NOT NULL);
  v_link text := '/quotations?quotationId=' || NEW.id::text;
  v_payload jsonb := jsonb_build_object('quote_number', NEW.quote_number, 'revision', NEW.revision);
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.deleted_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  IF NEW.status = 'accepted' THEN
    PERFORM app.notify_emit(NEW.tenant_id, 'quote.accepted', 'quotation', NEW.id, NULL, NEW.quote_number,
      'quote.accept:' || NEW.id::text || ':v' || NEW.revision::text,
      'Quote ' || NEW.quote_number || ' accepted', 'Revision ' || NEW.revision::text, v_link, v_payload, v_users);
  ELSIF NEW.status = 'revision_requested' THEN
    PERFORM app.notify_emit(NEW.tenant_id, 'quote.revision_requested', 'quotation', NEW.id, NULL, NEW.quote_number,
      'quote.request_changes:' || NEW.id::text || ':v' || NEW.revision::text,
      'Changes requested on quote ' || NEW.quote_number, 'Revision ' || NEW.revision::text, v_link, v_payload, v_users);
  ELSIF NEW.status = 'pending_margin_approval' THEN
    PERFORM app.notify_emit(NEW.tenant_id, 'quote.margin_approval_needed', 'quotation', NEW.id, NULL, NEW.quote_number,
      'quote.margin_approval_needed:' || NEW.id::text || ':v' || NEW.revision::text,
      'Quote ' || NEW.quote_number || ' needs margin approval', 'Revision ' || NEW.revision::text, v_link, v_payload, '{}'::uuid[]);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER quotations_90_notify AFTER UPDATE OF status ON public.quotations
  FOR EACH ROW EXECUTE FUNCTION app.tg_quotations_notify();

CREATE FUNCTION app.tg_ndr_cases_notify()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_awb text;
BEGIN
  SELECT s.awb INTO v_awb FROM public.shipments s WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.shipment_id;
  PERFORM app.notify_emit(NEW.tenant_id, 'ndr.action_needed', 'ndr_case', NEW.id, NULL, v_awb,
    'ndr.action_needed:' || NEW.id::text,
    'Delivery exception' || coalesce(' on AWB ' || v_awb, '') || ': action needed', NULL,
    '/logistics/ndr?caseId=' || NEW.id::text,
    jsonb_build_object('awb', v_awb, 'reason_code', NEW.reason_code,
                       'action_deadline_at', NEW.action_deadline_at), '{}'::uuid[]);
  RETURN NULL;
END;
$$;
CREATE TRIGGER ndr_cases_90_notify AFTER INSERT ON public.ndr_cases
  FOR EACH ROW EXECUTE FUNCTION app.tg_ndr_cases_notify();

-- Terminal sync failures (marketplace + courier jobs). Error code only, never the message.
CREATE FUNCTION app.tg_sync_jobs_notify()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_channel text;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('failed', 'dead') THEN
    RETURN NULL;
  END IF;
  IF NEW.channel_connection_id IS NOT NULL THEN
    SELECT c.channel INTO v_channel FROM public.channel_connections c WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.channel_connection_id;
  END IF;
  PERFORM app.notify_emit(NEW.tenant_id, 'sync.failed', 'sync_job', NEW.id, NULL, NULL,
    'sync.failed:' || NEW.id::text,
    'Sync failed: ' || pg_catalog.replace(NEW.job_type, '_', ' ') || coalesce(' on ' || app.notify_channel_label(v_channel), ''),
    NEW.last_error_code,
    CASE WHEN NEW.shipment_id IS NOT NULL THEN '/logistics?shipmentId=' || NEW.shipment_id::text
         WHEN NEW.channel_connection_id IS NOT NULL THEN '/integrations/sync?connectionId=' || NEW.channel_connection_id::text
         ELSE '/integrations/sync' END,
    jsonb_build_object('job_type', NEW.job_type, 'error_code', NEW.last_error_code, 'channel', v_channel), '{}'::uuid[]);
  RETURN NULL;
END;
$$;
CREATE TRIGGER sync_jobs_90_notify AFTER UPDATE OF status ON public.sync_jobs
  FOR EACH ROW EXECUTE FUNCTION app.tg_sync_jobs_notify();

-- Scheduled checks (cron worker, no tenant context): SLA warnings and overdue CRM follow-ups.
CREATE FUNCTION app.notify_scan_due(p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_r record;
  v_sla integer := 0;
  v_crm integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'invalid scan limit' USING ERRCODE = '22023', DETAIL = 'limit';
  END IF;
  FOR v_r IN
    SELECT o.tenant_id, o.id, o.channel, o.external_order_id, o.order_number, o.sla_due_at, o.created_by
    FROM public.orders o
    WHERE o.status IN ('pending', 'confirmed', 'packed') AND o.deleted_at IS NULL AND o.source <> 'pos'
      AND o.sla_due_at IS NOT NULL AND o.sla_due_at <= pg_catalog.now() + interval '2 hours'
      AND o.sla_due_at > pg_catalog.now() - interval '24 hours'
      AND NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.tenant_id = o.tenant_id
                      AND n.dedupe_key = 'order.sla_warning:' || o.id::text || ':' || floor(extract(epoch FROM o.sla_due_at))::bigint)
    ORDER BY o.sla_due_at
    LIMIT p_limit
  LOOP
    PERFORM app.notify_emit(v_r.tenant_id, 'order.sla_warning', 'order', v_r.id, NULL, v_r.external_order_id,
      'order.sla_warning:' || v_r.id::text || ':' || floor(extract(epoch FROM v_r.sla_due_at))::bigint,
      app.notify_channel_label(v_r.channel) || ' order ' || coalesce(v_r.external_order_id, v_r.order_number, v_r.id::text)
        || CASE WHEN v_r.sla_due_at < pg_catalog.now() THEN ' missed its ship-by time' ELSE ' must ship soon' END,
      NULL, '/orders?orderId=' || v_r.id::text,
      jsonb_build_object('channel', v_r.channel, 'sla_due_at', v_r.sla_due_at),
      CASE WHEN v_r.created_by IS NOT NULL THEN ARRAY[v_r.created_by] ELSE '{}'::uuid[] END,
      CASE WHEN v_r.sla_due_at < pg_catalog.now() THEN 'critical' ELSE 'warning' END);
    v_sla := v_sla + 1;
  END LOOP;

  FOR v_r IN
    SELECT a.tenant_id, a.id, a.subject, a.due_at, a.lead_id, a.deal_id, a.b2b_account_id,
           coalesce(d.assigned_user_id, l.assigned_user_id, a.created_by) AS owner
    FROM public.crm_activities a
    LEFT JOIN public.crm_deals d ON d.tenant_id = a.tenant_id AND d.id = a.deal_id AND d.deleted_at IS NULL
    LEFT JOIN public.crm_leads l ON l.tenant_id = a.tenant_id AND l.id = a.lead_id AND l.deleted_at IS NULL
    WHERE a.completed_at IS NULL AND a.due_at IS NOT NULL
      AND a.due_at <= pg_catalog.now() AND a.due_at > pg_catalog.now() - interval '3 days'
      AND NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.tenant_id = a.tenant_id
                      AND n.dedupe_key = 'crm.followup_due:' || a.id::text || ':' || floor(extract(epoch FROM a.due_at))::bigint)
    ORDER BY a.due_at
    LIMIT p_limit
  LOOP
    PERFORM app.notify_emit(v_r.tenant_id, 'crm.followup_due', 'crm_activity', v_r.id, NULL, NULL,
      'crm.followup_due:' || v_r.id::text || ':' || floor(extract(epoch FROM v_r.due_at))::bigint,
      'Follow-up overdue' || coalesce(': ' || pg_catalog.left(v_r.subject, 120), ''), NULL,
      CASE WHEN v_r.deal_id IS NOT NULL THEN '/crm/deals?deal=' || v_r.deal_id::text
           WHEN v_r.lead_id IS NOT NULL THEN '/crm?lead=' || v_r.lead_id::text
           WHEN v_r.b2b_account_id IS NOT NULL THEN '/crm?account=' || v_r.b2b_account_id::text
           ELSE '/crm' END,
      jsonb_build_object('due_at', v_r.due_at),
      CASE WHEN v_r.owner IS NOT NULL THEN ARRAY[v_r.owner] ELSE '{}'::uuid[] END);
    v_crm := v_crm + 1;
  END LOOP;
  RETURN jsonb_build_object('sla_warnings', v_sla, 'followups', v_crm);
END;
$$;

-- ===========================================================================
-- Tenant RPCs (app_runtime)
-- ===========================================================================
-- Sandbox Simulator: realistic alerts without touching orders or stock. Sandbox workspaces only.
CREATE FUNCTION app.rpc_notification_simulate(p_scenario text, p_channel text, p_count integer)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_n integer := 0;
  v_i integer;
  v_ref text;
  v_cur text;
  v_ch text := coalesce(p_channel, 'amazon');
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant AND t.sandbox_mode) THEN
    RAISE EXCEPTION 'sandbox mode is off for this workspace' USING ERRCODE = 'OM072';
  END IF;
  IF p_scenario NOT IN ('order_drop', 'order_burst', 'sla_warning', 'low_stock', 'quote_accepted')
     OR v_ch NOT IN ('amazon', 'flipkart', 'shopify', 'woocommerce')
     OR (p_scenario = 'order_burst' AND (p_count IS NULL OR p_count NOT BETWEEN 2 AND 30)) THEN
    RAISE EXCEPTION 'invalid simulation' USING ERRCODE = '22023', DETAIL = 'scenario';
  END IF;
  SELECT coalesce(t.base_currency, 'INR') INTO v_cur FROM public.tenants t WHERE t.id = v_tenant;
  FOR v_i IN 1 .. CASE WHEN p_scenario = 'order_burst' THEN p_count ELSE 1 END LOOP
    v_ref := 'SBX-' || pg_catalog.upper(pg_catalog.left(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 10));
    IF p_scenario IN ('order_drop', 'order_burst') THEN
      PERFORM app.notify_emit(v_tenant, 'order.created', NULL, NULL, v_ch, v_ref, NULL,
        'New ' || app.notify_channel_label(v_ch) || ' order ' || v_ref, 'Sandbox order', '/orders?q=' || v_ref,
        jsonb_build_object('channel', v_ch, 'amount', (100 + (random() * 4900)::integer)::text || '.0000', 'currency', v_cur,
                           'sandbox', true), '{}'::uuid[]);
    ELSIF p_scenario = 'sla_warning' THEN
      PERFORM app.notify_emit(v_tenant, 'order.sla_warning', NULL, NULL, v_ch, v_ref, 'sbx:sla:' || v_ref,
        app.notify_channel_label(v_ch) || ' order ' || v_ref || ' must ship soon', 'Sandbox order', '/orders?sla=due_soon',
        jsonb_build_object('channel', v_ch, 'sandbox', true), '{}'::uuid[]);
    ELSIF p_scenario = 'low_stock' THEN
      PERFORM app.notify_emit(v_tenant, 'inventory.low_stock', NULL, NULL, NULL, NULL, 'sbx:stock:' || v_ref,
        'Low stock: SBX-SKU-' || pg_catalog.right(v_ref, 4), 'Sandbox alert', '/inventory?lowStockOnly=1',
        jsonb_build_object('sku', 'SBX-SKU-' || pg_catalog.right(v_ref, 4), 'available', '3', 'threshold', '10', 'sandbox', true), '{}'::uuid[]);
    ELSE
      PERFORM app.notify_emit(v_tenant, 'quote.accepted', NULL, NULL, NULL, v_ref, 'sbx:quote:' || v_ref,
        'Quote QT-' || pg_catalog.right(v_ref, 6) || ' accepted', 'Sandbox quote', '/quotations?status=accepted',
        jsonb_build_object('quote_number', 'QT-' || pg_catalog.right(v_ref, 6), 'sandbox', true), '{}'::uuid[]);
    END IF;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- Masked previews, admins and operations managers only.
CREATE FUNCTION app.notify_channel_previews()
RETURNS TABLE (config_id uuid, preview jsonb, credentials_set boolean, credentials_updated_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF app.current_role() IS NULL OR app.current_role() NOT IN ('tenant_admin', 'operations_manager') THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT c.id, c.credentials_preview, c.credentials_ciphertext IS NOT NULL, c.credentials_updated_at
  FROM public.notification_channel_configs c WHERE c.tenant_id = app.require_tenant();
END;
$$;

-- Any member: the VAPID public key the browser needs to subscribe (public by design).
CREATE FUNCTION app.notify_push_public_key()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT c.target->>'public_key' FROM public.notification_channel_configs c
  WHERE c.tenant_id = app.require_tenant() AND c.channel = 'web_push' AND c.status = 'active';
$$;

-- Webhook verification secret for a marketplace connection (admin / ops; plaintext never stored).
CREATE FUNCTION app.rpc_channel_webhook_secret_set(p_connection_id uuid, p_ciphertext bytea, p_key_version smallint)
RETURNS timestamptz
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_at timestamptz;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_ciphertext IS NULL OR octet_length(p_ciphertext) NOT BETWEEN 32 AND 1024 OR coalesce(p_key_version, 0) < 1 THEN
    RAISE EXCEPTION 'invalid webhook secret' USING ERRCODE = '22023', DETAIL = 'webhook_secret';
  END IF;
  UPDATE public.channel_connections c SET webhook_secret_ciphertext = p_ciphertext, webhook_secret_key_version = p_key_version,
    webhook_secret_updated_at = pg_catalog.now()
  WHERE c.tenant_id = v_tenant AND c.id = p_connection_id AND c.channel IN ('flipkart', 'shopify', 'woocommerce')
    AND c.status <> 'disconnected'
  RETURNING c.webhook_secret_updated_at INTO v_at;
  IF v_at IS NULL THEN
    RAISE EXCEPTION 'channel connection not found' USING ERRCODE = 'OM002', DETAIL = 'connection_id';
  END IF;
  RETURN v_at;
END;
$$;

-- ===========================================================================
-- N7: worker functions (owner sync_runner, EXECUTE sync_worker)
-- ===========================================================================
CREATE FUNCTION app.notify_lease(p_id uuid, p_lease uuid)
RETURNS public.notification_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.notification_outbox;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  SELECT o.* INTO v_row FROM public.notification_outbox o
  WHERE o.id = p_id AND o.status = 'running' AND o.lease_token = p_lease AND o.leased_until > pg_catalog.now()
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'lease lost' USING ERRCODE = 'OM034';
  END IF;
  RETURN v_row;
END;
$$;

-- Ends a job without sending (still recorded in the delivery log). Refunds a reserved message.
CREATE FUNCTION app.notify_close(p_row public.notification_outbox, p_status text, p_code text, p_sandbox boolean, p_provider text,
                                 p_response jsonb, p_duration integer)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.notification_outbox o SET status = p_status, lease_token = NULL, leased_until = NULL,
    last_error_code = p_code, quota_reserved = CASE WHEN p_status IN ('sent', 'sent_sandbox') THEN o.quota_reserved ELSE false END,
    completed_at = CASE WHEN p_status <> 'queued' THEN pg_catalog.now() END,
    run_after = CASE WHEN p_status = 'queued' THEN pg_catalog.now() + pg_catalog.make_interval(secs =>
      (least(30 * power(2, greatest(o.attempts - 1, 0)), 3600) * (0.9 + random() * 0.2))::double precision) ELSE o.run_after END
  WHERE o.tenant_id = p_row.tenant_id AND o.id = p_row.id;
  IF p_row.quota_reserved AND p_status NOT IN ('sent', 'sent_sandbox') THEN
    UPDATE public.usage_counters u SET used_value = greatest(u.used_value - 1, 0)
    WHERE u.tenant_id = p_row.tenant_id AND u.metric_key = 'metered_messages'
      AND u.period_start = pg_catalog.date_trunc('month', pg_catalog.now(), 'UTC');
  END IF;
  INSERT INTO public.notification_delivery_logs (tenant_id, notification_id, outbox_id, channel, status, recipient_user_id, provider,
                                                 sandbox, attempt, duration_ms, error_code, provider_response)
  VALUES (p_row.tenant_id, p_row.notification_id, p_row.id, p_row.channel, CASE WHEN p_status = 'queued' THEN 'retry' ELSE p_status END,
          p_row.recipient_user_id, p_provider, coalesce(p_sandbox, false), p_row.attempts, p_duration, p_code,
          CASE WHEN jsonb_typeof(p_response) = 'object' AND char_length(p_response::text) <= 2048 THEN p_response ELSE '{}'::jsonb END);
END;
$$;

CREATE FUNCTION app.notify_claim_jobs(p_limit integer, p_lease_seconds integer, p_tenant uuid DEFAULT NULL, p_sandbox_only boolean DEFAULT false)
RETURNS TABLE (
  outbox_id uuid, lease_token uuid, tenant_id uuid, channel text, provider text, sandbox boolean, config_id uuid,
  attempts integer, max_attempts integer, message jsonb, recipient jsonb, target jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_job record;
  v_row public.notification_outbox;
  v_cfg public.notification_channel_configs;
  v_n public.notifications;
  v_limit bigint;
  v_used bigint;
  v_period timestamptz;
  v_role text;
  v_email text;
  v_phone text;
  v_lease uuid;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  -- Expired leases: retry or give up (a reserved message is refunded on give-up).
  FOR v_row IN
    SELECT o.* FROM public.notification_outbox o
    WHERE o.status = 'running' AND o.leased_until < pg_catalog.now() AND (p_tenant IS NULL OR o.tenant_id = p_tenant)
    FOR UPDATE SKIP LOCKED
  LOOP
    PERFORM app.notify_close(v_row, CASE WHEN v_row.attempts >= v_row.max_attempts THEN 'dead' ELSE 'queued' END,
                             'lease_expired', false, NULL, '{}'::jsonb, NULL);
  END LOOP;

  FOR v_job IN
    SELECT o.id FROM public.notification_outbox o
    JOIN public.notification_channel_configs c ON c.tenant_id = o.tenant_id AND c.id = o.channel_config_id
    WHERE o.status = 'queued' AND o.run_after <= pg_catalog.now()
      AND (p_tenant IS NULL OR o.tenant_id = p_tenant) AND (NOT coalesce(p_sandbox_only, false) OR c.sandbox)
    ORDER BY o.run_after, o.created_at
    LIMIT least(greatest(coalesce(p_limit, 10), 1), 25)
    FOR UPDATE OF o SKIP LOCKED
  LOOP
    SELECT o.* INTO v_row FROM public.notification_outbox o WHERE o.id = v_job.id;
    SELECT c.* INTO v_cfg FROM public.notification_channel_configs c WHERE c.tenant_id = v_row.tenant_id AND c.id = v_row.channel_config_id;
    SELECT n.* INTO v_n FROM public.notifications n WHERE n.tenant_id = v_row.tenant_id AND n.id = v_row.notification_id;
    v_row.attempts := v_row.attempts + 1;
    UPDATE public.notification_outbox o SET attempts = v_row.attempts WHERE o.id = v_row.id;

    IF v_cfg.status <> 'active' THEN
      PERFORM app.notify_close(v_row, 'skipped', 'channel_inactive', v_cfg.sandbox, v_cfg.provider, '{}'::jsonb, NULL);
      CONTINUE;
    END IF;
    -- Recipient re-checked at send time: a removed / demoted member never receives the alert.
    IF v_row.recipient_user_id IS NOT NULL THEN
      SELECT tm.role::text, u.email, p.phone_e164 INTO v_role, v_email, v_phone
      FROM public.tenant_memberships tm
      JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
      LEFT JOIN public.user_notification_preferences p ON p.tenant_id = tm.tenant_id AND p.user_id = tm.user_id
      WHERE tm.tenant_id = v_row.tenant_id AND tm.user_id = v_row.recipient_user_id;
      IF NOT FOUND OR NOT (v_role = ANY (v_n.audience_roles) OR v_row.recipient_user_id = ANY (v_n.audience_user_ids)) THEN
        PERFORM app.notify_close(v_row, 'skipped', 'recipient_not_allowed', v_cfg.sandbox, v_cfg.provider, '{}'::jsonb, NULL);
        CONTINUE;
      END IF;
      IF v_row.metered AND v_phone IS NULL THEN
        PERFORM app.notify_close(v_row, 'skipped', 'recipient_unreachable', v_cfg.sandbox, v_cfg.provider, '{}'::jsonb, NULL);
        CONTINUE;
      END IF;
    END IF;
    -- Metered quota: reserve one message under the per-tenant lock (sandbox sends count too, so
    -- the quota path is exercised end to end). NULL allowance = unlimited (internal plan).
    IF v_row.metered AND NOT v_row.quota_reserved THEN
      PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('msg_quota:' || v_row.tenant_id::text, 0));
      SELECT CASE WHEN p.is_internal THEN NULL ELSE coalesce(p.whatsapp_credits_monthly, 0) END INTO v_limit
      FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
      WHERE s.tenant_id = v_row.tenant_id AND s.status IN ('trialing', 'active', 'past_due')
      ORDER BY s.created_at DESC LIMIT 1;
      IF NOT FOUND THEN
        v_limit := 0;
      END IF;
      v_period := pg_catalog.date_trunc('month', pg_catalog.now(), 'UTC');
      INSERT INTO public.usage_counters (tenant_id, metric_key, period_start, period_end, used_value, limit_value)
      VALUES (v_row.tenant_id, 'metered_messages', v_period, v_period + interval '1 month', 0, v_limit)
      ON CONFLICT (tenant_id, metric_key, period_start) DO UPDATE SET limit_value = EXCLUDED.limit_value;
      SELECT u.used_value INTO v_used FROM public.usage_counters u
      WHERE u.tenant_id = v_row.tenant_id AND u.metric_key = 'metered_messages' AND u.period_start = v_period FOR UPDATE;
      IF v_limit IS NOT NULL AND v_used >= v_limit THEN
        PERFORM app.notify_close(v_row, 'quota_exceeded', 'messaging_quota_exhausted', v_cfg.sandbox, v_cfg.provider,
                                 jsonb_build_object('limit', v_limit, 'used', v_used), NULL);
        CONTINUE;
      END IF;
      UPDATE public.usage_counters u SET used_value = u.used_value + 1
      WHERE u.tenant_id = v_row.tenant_id AND u.metric_key = 'metered_messages' AND u.period_start = v_period;
      v_row.quota_reserved := true;
    END IF;

    v_lease := pg_catalog.gen_random_uuid();
    UPDATE public.notification_outbox o SET status = 'running', lease_token = v_lease, quota_reserved = v_row.quota_reserved,
      leased_until = pg_catalog.now() + pg_catalog.make_interval(secs => least(greatest(coalesce(p_lease_seconds, 60), 30), 300))
    WHERE o.id = v_row.id;

    outbox_id := v_row.id;
    lease_token := v_lease;
    tenant_id := v_row.tenant_id;
    channel := v_row.channel;
    provider := v_cfg.provider;
    sandbox := v_cfg.sandbox;
    config_id := v_cfg.id;
    attempts := v_row.attempts;
    max_attempts := v_row.max_attempts;
    -- External messages carry no amounts: title, body, event, severity, link and batch count only.
    message := jsonb_build_object('notification_id', v_n.id, 'event_type', v_n.event_type, 'severity', v_n.severity,
      'title', v_n.title, 'body', v_n.body, 'deep_link', v_n.deep_link, 'batch_count', v_n.batch_count,
      'tenant_slug', (SELECT t.slug FROM public.tenants t WHERE t.id = v_row.tenant_id));
    recipient := CASE
      WHEN v_row.recipient_user_id IS NULL THEN '{}'::jsonb
      WHEN v_row.channel = 'email' THEN jsonb_build_object('user_id', v_row.recipient_user_id, 'email', v_email)
      WHEN v_row.metered THEN jsonb_build_object('user_id', v_row.recipient_user_id, 'phone', v_phone)
      ELSE jsonb_build_object('user_id', v_row.recipient_user_id, 'push_subscription_id', v_row.push_subscription_id) END;
    target := v_cfg.target;
    RETURN NEXT;
  END LOOP;
END;
$$;

-- The only reader of channel secrets: one live config, for a job the caller leases now.
CREATE FUNCTION app.notify_job_credentials(p_id uuid, p_lease uuid)
RETURNS TABLE (ciphertext bytea, key_version smallint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.notification_outbox := app.notify_lease(p_id, p_lease);
BEGIN
  RETURN QUERY SELECT c.credentials_ciphertext, c.credentials_key_version FROM public.notification_channel_configs c
  WHERE c.tenant_id = v_row.tenant_id AND c.id = v_row.channel_config_id AND NOT c.sandbox AND c.status = 'active'
    AND c.credentials_ciphertext IS NOT NULL;
END;
$$;

CREATE FUNCTION app.notify_job_push_subscription(p_id uuid, p_lease uuid)
RETURNS TABLE (ciphertext bytea, key_version smallint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.notification_outbox := app.notify_lease(p_id, p_lease);
BEGIN
  RETURN QUERY SELECT s.ciphertext, s.key_version FROM public.push_subscriptions s
  WHERE s.tenant_id = v_row.tenant_id AND s.id = v_row.push_subscription_id AND s.user_id = v_row.recipient_user_id;
END;
$$;

CREATE FUNCTION app.notify_job_finish(p_id uuid, p_lease uuid, p_outcome jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.notification_outbox := app.notify_lease(p_id, p_lease);
  v_ok boolean := coalesce((p_outcome->>'ok')::boolean, false);
  v_sandbox boolean := coalesce((p_outcome->>'sandbox')::boolean, false);
  v_retryable boolean := coalesce((p_outcome->>'retryable')::boolean, false);
  v_code text := nullif(p_outcome->>'error_code', '');
  v_status text;
  v_cfg record;
BEGIN
  IF jsonb_typeof(p_outcome) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'outcome must be an object' USING ERRCODE = '22023';
  END IF;
  SELECT c.sandbox, c.provider INTO v_cfg FROM public.notification_channel_configs c
  WHERE c.tenant_id = v_row.tenant_id AND c.id = v_row.channel_config_id;
  -- A live config can never report a simulated send (no silent simulation on a live channel).
  IF v_ok AND v_sandbox AND NOT v_cfg.sandbox THEN
    v_ok := false;
    v_retryable := false;
    v_code := 'sandbox_on_live_channel';
  END IF;
  IF NOT v_ok AND (v_code IS NULL OR v_code !~ '^[a-z0-9_]{1,60}$') THEN
    v_code := 'adapter_error';
  END IF;
  v_status := CASE WHEN v_ok AND v_cfg.sandbox THEN 'sent_sandbox' WHEN v_ok THEN 'sent'
                   WHEN v_retryable AND v_row.attempts < v_row.max_attempts THEN 'queued'
                   WHEN v_retryable THEN 'dead' ELSE 'failed' END;
  PERFORM app.notify_close(v_row, v_status, CASE WHEN v_ok THEN NULL ELSE v_code END, v_cfg.sandbox, v_cfg.provider,
    CASE WHEN jsonb_typeof(p_outcome->'response') = 'object' THEN p_outcome->'response' ELSE '{}'::jsonb END,
    CASE WHEN p_outcome->>'duration_ms' ~ '^[0-9]{1,7}$' THEN (p_outcome->>'duration_ms')::integer END);
  UPDATE public.notification_channel_configs c SET
    last_used_at = CASE WHEN v_ok THEN pg_catalog.now() ELSE c.last_used_at END,
    last_error_code = CASE WHEN v_ok THEN NULL WHEN v_status IN ('failed', 'dead') THEN v_code ELSE c.last_error_code END,
    last_error_at = CASE WHEN v_ok THEN NULL WHEN v_status IN ('failed', 'dead') THEN pg_catalog.now() ELSE c.last_error_at END,
    status = CASE WHEN v_code IN ('credentials_rejected', 'webhook_gone') AND v_status IN ('failed', 'dead') THEN 'error' ELSE c.status END
  WHERE c.tenant_id = v_row.tenant_id AND c.id = v_row.channel_config_id;
  -- The push service said the subscription is gone (404 / 410): drop it.
  IF v_code = 'subscription_gone' AND v_row.push_subscription_id IS NOT NULL THEN
    DELETE FROM public.push_subscriptions s WHERE s.tenant_id = v_row.tenant_id AND s.id = v_row.push_subscription_id;
  ELSIF v_ok AND v_row.push_subscription_id IS NOT NULL THEN
    UPDATE public.push_subscriptions s SET last_used_at = pg_catalog.now()
    WHERE s.tenant_id = v_row.tenant_id AND s.id = v_row.push_subscription_id;
  END IF;
  RETURN v_status;
END;
$$;

-- Webhook verification key of one active marketplace connection (never its API credentials).
CREATE FUNCTION app.marketplace_webhook_secret(p_connection_id uuid)
RETURNS TABLE (tenant_id uuid, channel text, region text, sandbox boolean, ciphertext bytea, key_version smallint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT c.tenant_id, c.channel, c.region, c.sandbox, c.webhook_secret_ciphertext, c.webhook_secret_key_version
  FROM public.channel_connections c WHERE c.id = p_connection_id AND c.status IN ('connected', 'sandbox');
END;
$$;

-- Amazon SQS routing: exactly one verified live connection may own a SellerId. Sandbox rows are
-- never matched (their account ref is not verified), and an ambiguous id routes nowhere.
CREATE FUNCTION app.marketplace_connection_for_seller(p_channel text, p_seller_id text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ids uuid[];
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_channel <> 'amazon' OR p_seller_id IS NULL OR p_seller_id !~ '^[A-Z0-9]{8,20}$' THEN
    RETURN NULL;
  END IF;
  v_ids := ARRAY(SELECT c.id FROM public.channel_connections c
                 WHERE c.channel = p_channel AND c.external_account_ref = p_seller_id AND c.status = 'connected' AND NOT c.sandbox
                 LIMIT 2);
  RETURN CASE WHEN cardinality(v_ids) = 1 THEN v_ids[1] END;
END;
$$;

-- Called after the signature (or the SQS relay secret) was verified in Node. Tenant comes from
-- the connection row. Redeliveries are no-ops; new events raise the alert and queue an order poll.
CREATE FUNCTION app.marketplace_event_ingest(p_connection_id uuid, p_events jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_conn record;
  v_e jsonb;
  v_id uuid;
  v_nid uuid;
  v_new integer := 0;
  v_dup integer := 0;
  v_event text;
  v_ref text;
  v_first text;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid events' USING ERRCODE = '22023', DETAIL = 'events';
  END IF;
  SELECT c.tenant_id, c.channel, c.sandbox INTO v_conn FROM public.channel_connections c
  WHERE c.id = p_connection_id AND c.status IN ('connected', 'sandbox');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel connection not found' USING ERRCODE = 'OM002', DETAIL = 'connection_id';
  END IF;

  FOR v_e IN SELECT x FROM jsonb_array_elements(p_events) x LOOP
    v_event := nullif(v_e->>'event_type', '');
    v_ref := nullif(v_e->>'external_order_id', '');
    IF (v_e->>'event_id') IS NULL OR (v_e->>'event_id') !~ '^[A-Za-z0-9_.:-]{1,120}$'
       OR coalesce(v_e->>'topic', '') !~ '^[A-Za-z0-9_./ -]{1,80}$'
       OR (v_event IS NOT NULL AND v_event NOT IN ('order.created', 'order.cancelled', 'return.created'))
       OR (v_ref IS NOT NULL AND v_ref !~ '^[A-Za-z0-9._-]{1,80}$') THEN
      RAISE EXCEPTION 'invalid event' USING ERRCODE = '22023', DETAIL = 'event';
    END IF;
    INSERT INTO public.marketplace_webhook_events (tenant_id, channel_connection_id, channel, external_event_id, topic, event_type,
                                                   external_order_id, occurred_at)
    VALUES (v_conn.tenant_id, p_connection_id, v_conn.channel, v_e->>'event_id', v_e->>'topic', v_event, v_ref,
            CASE WHEN (v_e->>'occurred_at') ~ '^\d{4}-\d{2}-\d{2}T' THEN (v_e->>'occurred_at')::timestamptz END)
    ON CONFLICT (tenant_id, channel_connection_id, external_event_id) DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      v_dup := v_dup + 1;
      CONTINUE;
    END IF;
    v_new := v_new + 1;
    v_first := coalesce(v_first, v_e->>'event_id');
    IF v_event IS NOT NULL AND v_ref IS NOT NULL THEN
      v_nid := app.notify_emit(v_conn.tenant_id, v_event, NULL, NULL, v_conn.channel, v_ref, NULL,
        CASE v_event
          WHEN 'order.created' THEN 'New ' || app.notify_channel_label(v_conn.channel) || ' order ' || v_ref
          WHEN 'order.cancelled' THEN app.notify_channel_label(v_conn.channel) || ' order ' || v_ref || ' cancelled'
          ELSE 'Return on ' || app.notify_channel_label(v_conn.channel) || ' order ' || v_ref END,
        NULL, '/orders?q=' || v_ref, jsonb_build_object('channel', v_conn.channel, 'via', 'webhook'), '{}'::uuid[]);
      UPDATE public.marketplace_webhook_events w SET notification_id = v_nid WHERE w.tenant_id = v_conn.tenant_id AND w.id = v_id;
    END IF;
  END LOOP;

  IF v_new > 0 THEN
    -- One poll per delivery batch pulls the full order (polling stays the source of truth).
    PERFORM app.sync_enqueue_order_job(v_conn.tenant_id, p_connection_id, NULL, 'order_fetch',
      'wh:' || pg_catalog.left(pg_catalog.md5(p_connection_id::text || ':' || v_first), 32));
    PERFORM app.audit_log_nonsession('webhook', 'webhook.received', 'channel_connection', p_connection_id::text, v_conn.tenant_id,
      'Marketplace order notification received', 'success', '{}'::jsonb, '{}'::jsonb,
      jsonb_build_object('new', v_new, 'duplicate', v_dup, 'channel', v_conn.channel));
  END IF;
  RETURN jsonb_build_object('received', v_new + v_dup, 'new', v_new, 'duplicate', v_dup);
END;
$$;

-- ===========================================================================
-- Audit visibility: operations managers see alert configuration history.
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.can_read_entity_history(p_role text, p_entity_type text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_role
    WHEN 'tenant_admin' THEN true
    WHEN 'operations_manager' THEN p_entity_type IN (
      'product', 'stock_ledger', 'stock_transfer', 'warehouse', 'channel_connection', 'sku_mapping',
      'channel_listing', 'sync_job', 'order', 'invoice', 'credit_note', 'payment', 'b2b_account', 'pos_register',
      'pos_session', 'exchange_rate', 'quotation', 'crm_lead', 'crm_deal', 'crm_contact', 'price_list', 'shipment', 'notification',
      'courier_connection', 'shipping_rule', 'ndr_case', 'pickup_manifest', 'notification_rule', 'notification_channel',
      'notification_settings'
    )
    WHEN 'warehouse_staff' THEN p_entity_type IN (
      'product', 'order', 'shipment', 'stock_ledger', 'stock_transfer', 'warehouse', 'pickup_manifest')
    WHEN 'sales_rep' THEN p_entity_type IN ('quotation', 'crm_lead', 'crm_deal', 'crm_contact')
    ELSE false
  END;
$$;

-- ===========================================================================
-- Ownership + EXECUTE
-- ===========================================================================
DO $$
DECLARE
  f text;
  v_ledger text[] := ARRAY[
    'notify_emit(uuid, text, text, uuid, text, text, text, text, text, text, jsonb, uuid[], text)',
    'tg_notifications_fanout()', 'tg_orders_notify()', 'tg_stock_alerts_notify()', 'tg_quotations_notify()',
    'tg_ndr_cases_notify()', 'notify_scan_due(integer)', 'rpc_notification_simulate(text, text, integer)'];
  v_runner text[] := ARRAY[
    'notify_channel_previews()', 'notify_push_public_key()',
    'tg_sync_jobs_notify()', 'rpc_channel_webhook_secret_set(uuid, bytea, smallint)',
    'notify_lease(uuid, uuid)',
    'notify_close(public.notification_outbox, text, text, boolean, text, jsonb, integer)',
    'notify_claim_jobs(integer, integer, uuid, boolean)', 'notify_job_credentials(uuid, uuid)',
    'notify_job_push_subscription(uuid, uuid)', 'notify_job_finish(uuid, uuid, jsonb)',
    'marketplace_webhook_secret(uuid)', 'marketplace_connection_for_seller(text, text)',
    'marketplace_event_ingest(uuid, jsonb)'];
  v_other text[] := ARRAY[
    'notify_event_valid(text)', 'notify_channel_valid(text)', 'notify_channel_metered(text)', 'notify_provider_valid(text, text)',
    'notify_event_roles(text)', 'notify_event_severity(text)', 'notify_list_link(text, text)', 'notify_channel_label(text)',
    'notify_safe_tz(text)', 'notify_quiet_end(timestamptz, text, time, time)', 'notify_privileged_session()',
    'tg_notifications_normalize()', 'tg_notification_reads_guard()', 'tg_user_notification_preferences_guard()',
    'tg_notification_rules_validate()', 'tg_notification_settings_stamp()', 'tg_notification_channel_configs_guard()',
    'tg_push_subscriptions_guard()', 'tg_notification_delivery_logs_immutable()'];
BEGIN
  GRANT CREATE ON SCHEMA app TO ledger_writer, sync_runner;
  FOREACH f IN ARRAY v_ledger LOOP EXECUTE format('ALTER FUNCTION app.%s OWNER TO ledger_writer', f); END LOOP;
  FOREACH f IN ARRAY v_runner LOOP EXECUTE format('ALTER FUNCTION app.%s OWNER TO sync_runner', f); END LOOP;
  REVOKE CREATE ON SCHEMA app FROM ledger_writer, sync_runner;
  FOREACH f IN ARRAY v_ledger || v_runner || v_other LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION app.%s FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime, sync_worker, audit_writer', f);
  END LOOP;
  -- Pure helpers: every role that evaluates CHECKs / triggers on these tables.
  FOREACH f IN ARRAY ARRAY['notify_event_valid(text)', 'notify_channel_valid(text)', 'notify_channel_metered(text)',
                           'notify_provider_valid(text, text)', 'notify_event_roles(text)', 'notify_event_severity(text)',
                           'notify_list_link(text, text)', 'notify_channel_label(text)', 'notify_safe_tz(text)',
                           'notify_quiet_end(timestamptz, text, time, time)', 'notify_privileged_session()'] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION app.%s TO app_runtime, ledger_writer, sync_runner, tenant_provisioner', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION app.rpc_notification_simulate(text, text, integer), app.notify_channel_previews(), app.notify_push_public_key(),
  app.rpc_channel_webhook_secret_set(uuid, bytea, smallint) TO app_runtime;
GRANT EXECUTE ON FUNCTION app.notify_scan_due(integer), app.notify_claim_jobs(integer, integer, uuid, boolean),
  app.notify_job_credentials(uuid, uuid), app.notify_job_push_subscription(uuid, uuid), app.notify_job_finish(uuid, uuid, jsonb),
  app.marketplace_webhook_secret(uuid), app.marketplace_connection_for_seller(text, text), app.marketplace_event_ingest(uuid, jsonb)
  TO sync_worker;
GRANT EXECUTE ON FUNCTION app.notify_emit(uuid, text, text, uuid, text, text, text, text, text, text, jsonb, uuid[], text) TO sync_runner;
GRANT EXECUTE ON FUNCTION app.notify_lease(uuid, uuid),
  app.notify_close(public.notification_outbox, text, text, boolean, text, jsonb, integer) TO sync_runner;
GRANT EXECUTE ON FUNCTION app.require_role_locked(text[]) TO sync_runner;
GRANT EXECUTE ON FUNCTION app.require_tenant() TO sync_runner;

-- ===========================================================================
-- Table privileges + RLS
-- ===========================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['notification_reads', 'notification_settings', 'notification_channel_configs', 'push_subscriptions',
                             'notification_outbox', 'marketplace_webhook_events'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))',
      tbl || '_tenant_isolation', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['notifications', 'notification_reads', 'notification_rules', 'notification_settings', 'user_notification_preferences',
                             'notification_channel_configs', 'push_subscriptions', 'notification_outbox', 'notification_delivery_logs',
                             'marketplace_webhook_events'] LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, app_runtime', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
  -- Definer emitters / fan-out (ledger_writer) and the queue worker (sync_runner): one tenant at a
  -- time inside a session, any tenant only on the context-less worker login.
  FOREACH tbl IN ARRAY ARRAY['notification_rules', 'notification_settings', 'user_notification_preferences',
                             'notification_channel_configs', 'push_subscriptions', 'notification_outbox'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO ledger_writer '
      'USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)))', tbl || '_ledger_notify', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['notifications', 'notification_channel_configs', 'push_subscriptions', 'notification_outbox',
                             'notification_delivery_logs', 'marketplace_webhook_events', 'user_notification_preferences',
                             'usage_counters', 'subscriptions'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO sync_runner '
      'USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)))', tbl || '_sync_runner_notify', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['tenant_memberships', 'crm_activities', 'crm_leads'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO ledger_writer USING ((SELECT app.sync_runner_scope(tenant_id)))',
      tbl || '_ledger_notify_read', tbl);
  END LOOP;
  CREATE POLICY tenant_memberships_sync_runner_notify_read ON public.tenant_memberships FOR SELECT TO sync_runner
    USING ((SELECT app.sync_runner_scope(tenant_id)));
END $$;
-- Recipients' user rows (email, soft delete) for the fan-out and the worker.
CREATE POLICY users_notify_read ON public.users FOR SELECT TO ledger_writer, sync_runner
  USING (EXISTS (SELECT 1 FROM public.tenant_memberships tm WHERE tm.user_id = users.id AND app.sync_runner_scope(tm.tenant_id)));

-- ledger_writer: emit + fan-out.
GRANT SELECT, INSERT, UPDATE (batch_of, batch_count, seq, title, deep_link, payload, entity_type, entity_id, audience_user_ids, updated_at)
  ON public.notifications TO ledger_writer;
GRANT USAGE ON SEQUENCE public.notifications_seq_counter TO ledger_writer, sync_runner;
GRANT SELECT ON public.notification_rules, public.notification_settings, public.user_notification_preferences TO ledger_writer;
GRANT SELECT (id, tenant_id, channel, status) ON public.notification_channel_configs TO ledger_writer;
GRANT SELECT (id, tenant_id, user_id, created_at) ON public.push_subscriptions TO ledger_writer;
GRANT SELECT, INSERT, UPDATE (status, last_error_code, completed_at, updated_at) ON public.notification_outbox TO ledger_writer;
GRANT SELECT (tenant_id, user_id, role, created_at) ON public.tenant_memberships TO ledger_writer;
GRANT SELECT (id, deleted_at) ON public.users TO ledger_writer;
GRANT SELECT (id, tenant_id, lead_id, deal_id, b2b_account_id, subject, due_at, completed_at, created_by) ON public.crm_activities TO ledger_writer;
GRANT SELECT (id, tenant_id, assigned_user_id, deleted_at) ON public.crm_leads TO ledger_writer;
GRANT SELECT (id, tenant_id, assigned_user_id, deleted_at) ON public.crm_deals TO ledger_writer;
GRANT SELECT (id, tenant_id, channel, external_order_id, order_number, status, source, sla_due_at, deleted_at, created_by)
  ON public.orders TO ledger_writer;
GRANT SELECT (id, base_currency, sandbox_mode, timezone) ON public.tenants TO ledger_writer;

-- sync_runner: worker + webhook ingest.
GRANT SELECT ON public.notifications TO sync_runner;
GRANT SELECT, UPDATE (status, last_error_code, last_error_at, last_used_at, updated_at) ON public.notification_channel_configs TO sync_runner;
GRANT EXECUTE ON FUNCTION app.current_role(), app.current_app_user_id(), app.current_tenant_id() TO sync_runner;
GRANT SELECT, UPDATE (last_used_at), DELETE ON public.push_subscriptions TO sync_runner;
GRANT SELECT, UPDATE (status, attempts, lease_token, leased_until, last_error_code, quota_reserved, completed_at, run_after, updated_at)
  ON public.notification_outbox TO sync_runner;
GRANT SELECT, INSERT ON public.notification_delivery_logs TO sync_runner;
GRANT SELECT, INSERT, UPDATE (notification_id) ON public.marketplace_webhook_events TO sync_runner;
GRANT SELECT (tenant_id, user_id, phone_e164) ON public.user_notification_preferences TO sync_runner;
GRANT SELECT (tenant_id, user_id, role) ON public.tenant_memberships TO sync_runner;
GRANT SELECT (id, email, deleted_at) ON public.users TO sync_runner;
GRANT SELECT (tenant_id, plan_id, status, created_at) ON public.subscriptions TO sync_runner;
GRANT SELECT (id, is_internal, whatsapp_credits_monthly) ON public.plans TO sync_runner;
GRANT SELECT, INSERT, UPDATE (used_value, limit_value) ON public.usage_counters TO sync_runner;
GRANT UPDATE (webhook_secret_ciphertext, webhook_secret_key_version, webhook_secret_updated_at) ON public.channel_connections TO sync_runner;
GRANT SELECT (slug) ON public.tenants TO sync_runner;

-- app_runtime: reads through RLS + column grants; writes only where a member acts on their own data.
GRANT SELECT (id, tenant_id, seq, event_type, entity_type, entity_id, source_channel, external_order_id, title, body, deep_link,
  severity, audience_roles, audience_user_ids, payload, is_batch, batch_of, batch_count, batch_window_end, created_at, updated_at)
  ON public.notifications TO app_runtime;
GRANT SELECT, INSERT (tenant_id, notification_id) ON public.notification_reads TO app_runtime;
GRANT SELECT, DELETE ON public.notification_rules TO app_runtime;
GRANT INSERT (tenant_id, event_type, channels, audience_roles, in_app, enabled, bypass_quiet_hours),
  UPDATE (channels, audience_roles, in_app, enabled, bypass_quiet_hours) ON public.notification_rules TO app_runtime;
GRANT SELECT ON public.notification_settings TO app_runtime;
GRANT INSERT (tenant_id, quiet_hours_enabled, quiet_start, quiet_end, quiet_allow_critical, surge_enabled, surge_threshold, surge_window_seconds),
  UPDATE (quiet_hours_enabled, quiet_start, quiet_end, quiet_allow_critical, surge_enabled, surge_threshold, surge_window_seconds)
  ON public.notification_settings TO app_runtime;
GRANT SELECT (id, tenant_id, user_id, muted_channels, chime_enabled, toast_enabled, phone_e164, created_at, updated_at),
  INSERT (tenant_id, muted_channels, chime_enabled, toast_enabled, phone_e164),
  UPDATE (muted_channels, chime_enabled, toast_enabled, phone_e164) ON public.user_notification_preferences TO app_runtime;
GRANT SELECT (id, tenant_id, channel, provider, sandbox, status, display_name, target, credentials_updated_at, last_error_code, last_error_at,
  last_used_at, created_by, created_at, updated_at) ON public.notification_channel_configs TO app_runtime;
GRANT INSERT (id, tenant_id, channel, provider, sandbox, status, display_name, target, credentials_ciphertext, credentials_key_version,
  credentials_preview, credentials_updated_at),
  UPDATE (status, display_name, target, credentials_ciphertext, credentials_key_version, credentials_preview, credentials_updated_at),
  DELETE ON public.notification_channel_configs TO app_runtime;
GRANT SELECT (id, tenant_id, user_id, endpoint_host, label, last_used_at, created_at),
  INSERT (id, tenant_id, endpoint_hash, endpoint_host, label, ciphertext, key_version), DELETE ON public.push_subscriptions TO app_runtime;
GRANT SELECT (id, tenant_id, notification_id, channel, recipient_user_id, metered, status, deferred_reason, attempts, run_after,
  last_error_code, created_at, completed_at) ON public.notification_outbox TO app_runtime;
GRANT SELECT (id, tenant_id, notification_id, outbox_id, channel, status, recipient_user_id, provider, sandbox, attempt, duration_ms,
  error_code, created_at) ON public.notification_delivery_logs TO app_runtime;
GRANT SELECT ON public.marketplace_webhook_events TO app_runtime;
GRANT SELECT (webhook_secret_updated_at) ON public.channel_connections TO app_runtime;

-- Visibility: audience roles / named users only. Read receipts and preferences: own rows only.
CREATE POLICY notifications_audience ON public.notifications AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) = ANY (audience_roles) OR (SELECT app.current_app_user_id()) = ANY (audience_user_ids));
CREATE POLICY notification_reads_own ON public.notification_reads AS RESTRICTIVE FOR ALL TO app_runtime
  USING (user_id = (SELECT app.current_app_user_id())) WITH CHECK (user_id = (SELECT app.current_app_user_id()));
CREATE POLICY user_notification_preferences_own ON public.user_notification_preferences AS RESTRICTIVE FOR ALL TO app_runtime
  USING (user_id = (SELECT app.current_app_user_id())) WITH CHECK (user_id = (SELECT app.current_app_user_id()));
CREATE POLICY push_subscriptions_own ON public.push_subscriptions AS RESTRICTIVE FOR ALL TO app_runtime
  USING (user_id = (SELECT app.current_app_user_id())) WITH CHECK (user_id = (SELECT app.current_app_user_id()));
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['notification_rules', 'notification_settings', 'notification_channel_configs', 'notification_outbox',
                             'notification_delivery_logs', 'marketplace_webhook_events'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR ALL TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'')) '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))', tbl || '_manager_scope', tbl);
  END LOOP;
END $$;

-- ===========================================================================
-- Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
  tbl text;
BEGIN
  IF has_column_privilege('app_runtime', 'public.notification_channel_configs', 'credentials_ciphertext', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.notification_channel_configs', 'credentials_preview', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.push_subscriptions', 'ciphertext', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.push_subscriptions', 'endpoint_hash', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.channel_connections', 'webhook_secret_ciphertext', 'SELECT')
     OR has_column_privilege('ledger_writer', 'public.notification_channel_configs', 'credentials_ciphertext', 'SELECT')
     OR has_column_privilege('ledger_writer', 'public.push_subscriptions', 'ciphertext', 'SELECT') THEN
    RAISE EXCEPTION 'notification secrets must not be readable outside sync_runner';
  END IF;
  FOREACH tbl IN ARRAY ARRAY['notifications', 'notification_outbox', 'notification_delivery_logs', 'marketplace_webhook_events'] LOOP
    IF has_table_privilege('app_runtime', 'public.' || tbl, 'INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege('app_runtime', 'public.' || tbl, 'INSERT,UPDATE') THEN
      RAISE EXCEPTION 'app_runtime must not write public.% directly', tbl;
    END IF;
  END LOOP;
  IF has_table_privilege('app_runtime', 'public.notification_reads', 'UPDATE,DELETE')
     OR has_column_privilege('app_runtime', 'public.notification_reads', 'user_id', 'INSERT') THEN
    RAISE EXCEPTION 'read receipts are insert-only and owned by the session user';
  END IF;
  FOR r IN SELECT p.oid, p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'app' AND (p.proname LIKE 'notify\_%' OR p.proname LIKE 'marketplace\_%') LOOP
    IF r.proname IN ('notify_claim_jobs', 'notify_job_credentials', 'notify_job_push_subscription', 'notify_job_finish', 'notify_emit',
                     'notify_scan_due', 'notify_lease', 'notify_close', 'marketplace_webhook_secret', 'marketplace_event_ingest',
                     'marketplace_connection_for_seller')
       AND has_function_privilege('app_runtime', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'app_runtime must not execute app.%', r.proname;
    END IF;
    IF has_function_privilege('audit_writer', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'audit_writer must not execute app.%', r.proname;
    END IF;
  END LOOP;
  IF has_any_column_privilege('sync_worker', 'public.notification_channel_configs', 'SELECT')
     OR has_any_column_privilege('sync_worker', 'public.notifications', 'SELECT')
     OR has_any_column_privilege('audit_writer', 'public.notifications', 'SELECT') THEN
    RAISE EXCEPTION 'worker / public logins must not hold notification table privileges';
  END IF;
  FOR r IN
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid) AS has_policy
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF NOT (r.relrowsecurity AND r.relforcerowsecurity AND r.has_policy) THEN
      RAISE EXCEPTION 'RLS coverage gap on public.%', r.relname;
    END IF;
  END LOOP;
END $$;
