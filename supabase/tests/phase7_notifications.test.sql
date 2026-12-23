-- Phase 7 Part 1: alerts, per-user read receipts, encrypted channel configs, outbox worker,
-- quiet hours, surge batching, metered quota, marketplace webhook ingest, Sandbox Simulator.
-- Same convention as phase5a / 5b / 6: each DO block RAISEs 'FAIL: ...'.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels,
                          max_monthly_orders, max_pos_registers, whatsapp_credits_monthly)
VALUES ('c7000000-0000-4000-8000-000000000001', 'p7-test', 'P7 Test', false, 50, 5, 20, 5, 500, 2, 1);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode, timezone) VALUES
  ('17000000-0000-4000-8000-00000000000a', 'p7-test-a', 'P7 Test A', 'IN', 'INR', true, 'Asia/Kolkata'),
  ('17000000-0000-4000-8000-00000000000b', 'p7-test-b', 'P7 Test B', 'IN', 'INR', false, 'UTC');
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('17000000-0000-4000-8000-00000000000a', 'c7000000-0000-4000-8000-000000000001', 'active'),
  ('17000000-0000-4000-8000-00000000000b', 'c7000000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('27000000-0000-4000-8000-000000000001', 'admin@p7.test'),
  ('27000000-0000-4000-8000-000000000002', 'ops@p7.test'),
  ('27000000-0000-4000-8000-000000000003', 'wh@p7.test'),
  ('27000000-0000-4000-8000-000000000004', 'rep@p7.test'),
  ('27000000-0000-4000-8000-000000000005', 'viewer@p7.test'),
  ('27000000-0000-4000-8000-000000000006', 'adminb@p7.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('17000000-0000-4000-8000-00000000000a', '27000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('17000000-0000-4000-8000-00000000000a', '27000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('17000000-0000-4000-8000-00000000000a', '27000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('17000000-0000-4000-8000-00000000000a', '27000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('17000000-0000-4000-8000-00000000000a', '27000000-0000-4000-8000-000000000005', 'viewer'),
  ('17000000-0000-4000-8000-00000000000b', '27000000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('37000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-00000000000a', 'W1', 'WH One');
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, track_inventory) VALUES
  ('47000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-00000000000a', 'P7SKU', 'Product 7', 70, 100, true);
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('77000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-00000000000a', 'amazon', 'IN', true, 'sandbox', ARRAY['37000000-0000-4000-8000-000000000001']::uuid[]),
  ('77000000-0000-4000-8000-000000000002', '17000000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', ARRAY['37000000-0000-4000-8000-000000000001']::uuid[]);
-- Surge stays off in A (its order checks count single alerts); B keeps the defaults (5 in 300 s).
INSERT INTO public.notification_settings (tenant_id, surge_enabled) VALUES ('17000000-0000-4000-8000-00000000000a', false);

GRANT app_login, sync_worker, audit_writer TO postgres;
CREATE FUNCTION public.t7_as(p_user uuid, p_tenant uuid DEFAULT '17000000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(p_user, p_tenant);
END $$;
CREATE FUNCTION public.t7_none() RETURNS void LANGUAGE sql AS $$
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  SELECT set_config('app.current_tenant_id', '', true), set_config('app.current_role', '', true), set_config('app.public_link_tenant', '', true);
  SELECT NULL::void;
$$;
CREATE FUNCTION public.t7_fails(p_sql text, p_state text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_state text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE;
  END;
  IF v_state IS DISTINCT FROM p_state THEN
    RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_state, v_state;
  END IF;
END $$;
-- Emits as the trusted (context-less worker-member) caller.
CREATE FUNCTION public.t7_emit(p_tenant uuid, p_event text, p_dedupe text, p_src text DEFAULT NULL, p_ref text DEFAULT NULL,
                               p_payload jsonb DEFAULT '{}', p_users uuid[] DEFAULT '{}') RETURNS uuid LANGUAGE sql AS $$
  SELECT app.notify_emit(p_tenant, p_event, NULL, NULL, p_src, p_ref, p_dedupe, 'T7 ' || p_event, NULL, '/orders', p_payload, p_users);
$$;

-- ---------------------------------------------------------------------------
-- Static surface: RLS FORCE, tenant-first indexes, secrets never selectable
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['notifications', 'notification_reads', 'notification_rules', 'notification_settings', 'user_notification_preferences',
                           'notification_channel_configs', 'push_subscriptions', 'notification_outbox', 'notification_delivery_logs',
                           'marketplace_webhook_events'] LOOP
    IF NOT (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_class c WHERE c.oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'FAIL: public.% lacks RLS FORCE', t;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
                   WHERE i.indrelid = ('public.' || t)::regclass AND a.attname = 'tenant_id') THEN
      RAISE EXCEPTION 'FAIL: public.% has no tenant_id-first index', t;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = t AND c.column_name = 'tenant_id' AND c.is_nullable = 'YES') THEN
      RAISE EXCEPTION 'FAIL: public.%.tenant_id is nullable', t;
    END IF;
  END LOOP;
  IF has_function_privilege('app_runtime', 'app.notify_job_credentials(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.marketplace_event_ingest(uuid, jsonb)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.notify_emit(uuid, text, text, uuid, text, text, text, text, text, text, jsonb, uuid[], text)', 'EXECUTE')
     OR has_function_privilege('sync_worker', 'app.rpc_notification_simulate(text, text, integer)', 'EXECUTE')
     OR has_function_privilege('anon', 'app.notify_claim_jobs(integer, integer, uuid, boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: notification function reachable from the wrong role';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Ingestion triggers + DB-level dedupe
-- ---------------------------------------------------------------------------
INSERT INTO public.orders (id, tenant_id, channel, source, external_order_id, order_number, channel_connection_id, status, payment_type,
                           warehouse_id, currency, subtotal, grand_total, customer_name, sla_due_at)
VALUES
  ('a7000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-00000000000a', 'amazon', 'marketplace', '403-1111111-2222222', 'SO-P7-1',
   '77000000-0000-4000-8000-000000000001', 'confirmed', 'prepaid', '37000000-0000-4000-8000-000000000001', 'INR', 1299, 1299, 'Buyer One', NULL),
  ('a7000000-0000-4000-8000-000000000002', '17000000-0000-4000-8000-00000000000a', 'manual', 'manual', NULL, 'SO-P7-2',
   NULL, 'confirmed', 'prepaid', '37000000-0000-4000-8000-000000000001', 'INR', 500, 500, 'Buyer Two', now() + interval '1 hour');

DO $$
DECLARE
  a uuid := '17000000-0000-4000-8000-00000000000a';
BEGIN
  IF (SELECT count(*) FROM public.notifications WHERE tenant_id = a AND dedupe_key = 'order.created:amazon:403-1111111-2222222'
        AND entity_id = 'a7000000-0000-4000-8000-000000000001' AND deep_link = '/orders?orderId=a7000000-0000-4000-8000-000000000001'
        AND payload->>'amount' = '1299.0000') <> 1 THEN
    RAISE EXCEPTION 'FAIL: order insert did not raise one canonical order.created alert';
  END IF;
  -- Same marketplace order from another path (poll / webhook): no second row.
  IF public.t7_emit(a, 'order.created', 'whatever', 'amazon', '403-1111111-2222222') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: duplicate order.created emitted a new row';
  END IF;
  IF (SELECT count(*) FROM public.notifications WHERE tenant_id = a AND event_type = 'order.created' AND external_order_id = '403-1111111-2222222') <> 1 THEN
    RAISE EXCEPTION 'FAIL: order-scoped dedupe broken';
  END IF;
  PERFORM public.t7_fails($q$INSERT INTO public.notifications (tenant_id, event_type, source_channel, external_order_id, title, dedupe_key)
    VALUES ('17000000-0000-4000-8000-00000000000a', 'order.created', 'amazon', '403-1111111-2222222', 'x', 'other-key')$q$, '23505', 'unique order event index');
  PERFORM public.t7_fails($q$INSERT INTO public.notifications (tenant_id, event_type, title, dedupe_key) VALUES
    ('17000000-0000-4000-8000-00000000000a', 'stock.low', 'x', 'k:1')$q$, '23514', 'unknown event type');
  PERFORM public.t7_fails($q$INSERT INTO public.notifications (tenant_id, event_type, title, dedupe_key, deep_link) VALUES
    ('17000000-0000-4000-8000-00000000000a', 'sync.failed', 'x', 'k:2', '//evil.example')$q$, '23514', 'protocol-relative deep link');
  -- POS orders never alert.
  IF EXISTS (SELECT 1 FROM public.notifications WHERE tenant_id = a AND entity_id = 'a7000000-0000-4000-8000-000000000002' AND event_type = 'order.created') = false THEN
    RAISE EXCEPTION 'FAIL: manual order did not alert';
  END IF;
END $$;

-- Low stock from public.stock_alerts: one alert per open alert + type.
INSERT INTO public.stock_alerts (id, tenant_id, warehouse_id, product_id, alert_type, threshold, available_at_open, available_now)
VALUES ('e7000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-00000000000a', '37000000-0000-4000-8000-000000000001',
        '47000000-0000-4000-8000-000000000001', 'low_stock', 10, 4, 4);
UPDATE public.stock_alerts SET available_now = 3 WHERE id = 'e7000000-0000-4000-8000-000000000001';
UPDATE public.stock_alerts SET alert_type = 'out_of_stock', available_now = 0 WHERE id = 'e7000000-0000-4000-8000-000000000001';
DO $$ BEGIN
  IF (SELECT string_agg(severity, ',' ORDER BY severity) FROM public.notifications
      WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND event_type = 'inventory.low_stock') <> 'critical,warning' THEN
    RAISE EXCEPTION 'FAIL: low stock alerts flood or miss the out-of-stock escalation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND event_type = 'inventory.low_stock'
                 AND deep_link = '/catalog?productId=47000000-0000-4000-8000-000000000001' AND audience_roles @> ARRAY['warehouse_staff']) THEN
    RAISE EXCEPTION 'FAIL: low stock deep link / audience';
  END IF;
END $$;

-- Scheduled scan (worker login, no context): SLA warning + CRM follow-up addressed to the owner.
INSERT INTO public.crm_leads (id, tenant_id, title, assigned_user_id) VALUES
  ('f7000000-0000-4000-8000-000000000001', '17000000-0000-4000-8000-00000000000a', 'Lead Seven', '27000000-0000-4000-8000-000000000004');
INSERT INTO public.crm_activities (id, tenant_id, lead_id, activity_type, subject, due_at) VALUES
  ('f7000000-0000-4000-8000-000000000002', '17000000-0000-4000-8000-00000000000a', 'f7000000-0000-4000-8000-000000000001', 'call', 'Call back', now() - interval '1 hour');
SELECT public.t7_none();
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  r jsonb := app.notify_scan_due(500);
BEGIN
  IF (r->>'sla_warnings')::int < 1 OR (r->>'followups')::int < 1 THEN RAISE EXCEPTION 'FAIL: scan found nothing (%)', r; END IF;
  r := app.notify_scan_due(500);
  IF (r->>'sla_warnings')::int <> 0 OR (r->>'followups')::int <> 0 THEN RAISE EXCEPTION 'FAIL: scan is not idempotent (%)', r; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND event_type = 'crm.followup_due'
                 AND audience_user_ids = ARRAY['27000000-0000-4000-8000-000000000004']::uuid[]
                 AND deep_link = '/crm?lead=f7000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL: follow-up alert not addressed to the lead owner';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND event_type = 'order.sla_warning'
                 AND entity_id = 'a7000000-0000-4000-8000-000000000002' AND severity = 'warning') THEN
    RAISE EXCEPTION 'FAIL: SLA warning missing';
  END IF;
END $$;

-- A tenant with in-app off must not fill the global scan batch and starve other tenants.
INSERT INTO public.notification_rules (tenant_id, event_type, in_app) VALUES
  ('17000000-0000-4000-8000-00000000000a', 'crm.followup_due', false);
INSERT INTO public.crm_leads (id, tenant_id, title, assigned_user_id) VALUES
  ('f7000000-0000-4000-8000-000000000011', '17000000-0000-4000-8000-00000000000b', 'Lead B', '27000000-0000-4000-8000-000000000006');
INSERT INTO public.crm_activities (id, tenant_id, lead_id, activity_type, subject, due_at) VALUES
  ('f7000000-0000-4000-8000-000000000012', '17000000-0000-4000-8000-00000000000a', 'f7000000-0000-4000-8000-000000000001', 'call', 'Muted', now() - interval '2 hours'),
  ('f7000000-0000-4000-8000-000000000013', '17000000-0000-4000-8000-00000000000b', 'f7000000-0000-4000-8000-000000000011', 'call', 'Other tenant', now() - interval '30 minutes');
SELECT public.t7_none();
SET LOCAL ROLE sync_worker;
DO $$
BEGIN
  IF (app.notify_scan_due(1)->>'followups')::int <> 1 THEN RAISE EXCEPTION 'FAIL: scan batch'; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000b' AND event_type = 'crm.followup_due') THEN
    RAISE EXCEPTION 'FAIL: muted tenant starves the scan';
  END IF;
END $$;
DELETE FROM public.notification_rules WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND event_type = 'crm.followup_due';
SELECT set_config('t7.quote', public.t7_emit('17000000-0000-4000-8000-00000000000a', 'quote.accepted', 'quote.accept:t7:v1')::text, true);
SELECT set_config('t7.order', (SELECT id::text FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000a'
  AND dedupe_key = 'order.created:amazon:403-1111111-2222222'), true);
SELECT set_config('t7.crm', (SELECT id::text FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000a'
  AND event_type = 'crm.followup_due'), true);

-- ---------------------------------------------------------------------------
-- Role-scoped visibility (RESTRICTIVE notifications_audience)
-- ---------------------------------------------------------------------------
SELECT public.t7_as('27000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.notifications WHERE id = current_setting('t7.quote')::uuid) THEN RAISE EXCEPTION 'FAIL: warehouse staff sees a quote alert'; END IF;
  IF EXISTS (SELECT 1 FROM public.notifications WHERE event_type IN ('quote.accepted', 'quote.margin_approval_needed', 'sync.failed', 'crm.followup_due')) THEN
    RAISE EXCEPTION 'FAIL: warehouse staff sees manager-only alerts';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE id = current_setting('t7.order')::uuid) THEN RAISE EXCEPTION 'FAIL: warehouse staff misses order alert'; END IF;
  PERFORM public.t7_fails('SELECT dedupe_key FROM public.notifications', '42501', 'dedupe_key selectable');
END $$;
RESET ROLE;
SELECT public.t7_as('27000000-0000-4000-8000-000000000004');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE id = current_setting('t7.crm')::uuid) THEN RAISE EXCEPTION 'FAIL: rep misses own follow-up'; END IF;
  IF EXISTS (SELECT 1 FROM public.notifications WHERE id IN (current_setting('t7.order')::uuid, current_setting('t7.quote')::uuid)) THEN
    RAISE EXCEPTION 'FAIL: sales rep sees alerts outside their own records';
  END IF;
END $$;
RESET ROLE;
SELECT public.t7_as('27000000-0000-4000-8000-000000000005');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.notifications WHERE id = current_setting('t7.crm')::uuid) THEN RAISE EXCEPTION 'FAIL: viewer sees a rep follow-up'; END IF;
END $$;
RESET ROLE;
SELECT public.t7_as('27000000-0000-4000-8000-000000000006', '17000000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000a') THEN RAISE EXCEPTION 'FAIL: cross-tenant alert visible'; END IF;
  PERFORM public.t7_fails(format('INSERT INTO public.notification_reads (tenant_id, notification_id) VALUES (%L, %L)',
    '17000000-0000-4000-8000-00000000000a', current_setting('t7.order')), '42501', 'read receipt into another tenant');
  PERFORM public.t7_fails(format('INSERT INTO public.notification_reads (tenant_id, notification_id) VALUES (%L, %L)',
    '17000000-0000-4000-8000-00000000000b', current_setting('t7.order')), 'OM002', 'read receipt for a foreign notification id');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Per-user read receipts
-- ---------------------------------------------------------------------------
SELECT public.t7_as('27000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  INSERT INTO public.notification_reads (tenant_id, notification_id) VALUES ('17000000-0000-4000-8000-00000000000a', current_setting('t7.order')::uuid);
  IF (SELECT user_id FROM public.notification_reads WHERE notification_id = current_setting('t7.order')::uuid) <> '27000000-0000-4000-8000-000000000002' THEN
    RAISE EXCEPTION 'FAIL: receipt not owned by the session user';
  END IF;
  PERFORM public.t7_fails(format('INSERT INTO public.notification_reads (tenant_id, notification_id, user_id) VALUES (%L, %L, %L)',
    '17000000-0000-4000-8000-00000000000a', current_setting('t7.quote'), '27000000-0000-4000-8000-000000000001'), '42501', 'receipt for someone else');
  PERFORM public.t7_fails('UPDATE public.notification_reads SET read_at = now()', '42501', 'receipts are mutable');
  PERFORM public.t7_fails('DELETE FROM public.notification_reads', '42501', 'receipts are deletable');
  PERFORM public.t7_fails('INSERT INTO public.notifications (tenant_id, event_type, title, dedupe_key) VALUES (''17000000-0000-4000-8000-00000000000a'', ''sync.failed'', ''x'', ''x:1'')',
    '42501', 'app_runtime inserts notifications');
END $$;
RESET ROLE;
SELECT public.t7_as('27000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  PERFORM public.t7_fails(format('INSERT INTO public.notification_reads (tenant_id, notification_id) VALUES (%L, %L)',
    '17000000-0000-4000-8000-00000000000a', current_setting('t7.quote')), 'OM002', 'warehouse staff reads an invisible alert');
END $$;
RESET ROLE;
SELECT public.t7_as('27000000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.notification_reads) THEN RAISE EXCEPTION 'FAIL: admin sees another member''s receipts'; END IF;
  IF EXISTS (SELECT 1 FROM public.notifications n WHERE n.id = current_setting('t7.order')::uuid
             AND EXISTS (SELECT 1 FROM public.notification_reads r WHERE r.notification_id = n.id)) THEN
    RAISE EXCEPTION 'FAIL: one member reading cleared the alert for another';
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Rules, settings, preferences, channel configs, push subscriptions (RBAC + tenant guards)
-- ---------------------------------------------------------------------------
SELECT public.t7_as('27000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  PERFORM public.t7_fails($q$INSERT INTO public.notification_rules (tenant_id, event_type, channels) VALUES ('17000000-0000-4000-8000-00000000000a', 'sync.failed', '{slack}')$q$,
    '42501', 'warehouse staff writes a rule');
  PERFORM public.t7_fails($q$INSERT INTO public.notification_channel_configs (tenant_id, channel, provider, sandbox) VALUES ('17000000-0000-4000-8000-00000000000a', 'slack', 'slack_webhook', true)$q$,
    '42501', 'warehouse staff adds a channel');
  PERFORM public.t7_fails('SELECT * FROM app.notify_channel_previews()', '42501', 'warehouse staff reads previews');
  PERFORM public.t7_fails($q$INSERT INTO public.user_notification_preferences (tenant_id, muted_channels) VALUES ('17000000-0000-4000-8000-00000000000a', '{"stock.low": ["email"]}')$q$,
    '22023', 'invalid muted map');
  INSERT INTO public.user_notification_preferences (tenant_id, muted_channels, phone_e164) VALUES ('17000000-0000-4000-8000-00000000000a', '{"order.created": ["email"]}', '+919800000003');
  IF (SELECT user_id FROM public.user_notification_preferences) <> '27000000-0000-4000-8000-000000000003' THEN RAISE EXCEPTION 'FAIL: preferences owner'; END IF;
  IF EXISTS (SELECT 1 FROM public.notification_rules) OR EXISTS (SELECT 1 FROM public.notification_outbox) THEN
    RAISE EXCEPTION 'FAIL: manager-only tables visible to warehouse staff';
  END IF;
END $$;
RESET ROLE;

SELECT public.t7_as('27000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  a uuid := '17000000-0000-4000-8000-00000000000a';
BEGIN
  IF EXISTS (SELECT 1 FROM public.user_notification_preferences) THEN RAISE EXCEPTION 'FAIL: ops sees another member''s preferences'; END IF;
  INSERT INTO public.notification_channel_configs (id, tenant_id, channel, provider, sandbox) VALUES
    ('d7000000-0000-4000-8000-000000000001', a, 'slack', 'slack_webhook', true),
    ('d7000000-0000-4000-8000-000000000003', a, 'sms', 'twilio', true);
  INSERT INTO public.notification_channel_configs (id, tenant_id, channel, provider, sandbox, target, credentials_ciphertext, credentials_key_version,
                                                   credentials_preview, credentials_updated_at)
  VALUES ('d7000000-0000-4000-8000-000000000002', a, 'telegram', 'telegram_bot', false, '{"chat_id": "-100123"}', decode(repeat('ab', 48), 'hex'), 1,
          '{"bot_token": "••••wxyz"}', now());
  PERFORM public.t7_fails('SELECT credentials_ciphertext FROM public.notification_channel_configs', '42501', 'channel ciphertext selectable');
  PERFORM public.t7_fails('SELECT credentials_preview FROM public.notification_channel_configs', '42501', 'preview selectable from the table');
  PERFORM public.t7_fails('SELECT webhook_secret_ciphertext FROM public.channel_connections', '42501', 'marketplace webhook secret selectable');
  PERFORM public.t7_fails($q$INSERT INTO public.notification_channel_configs (tenant_id, channel, provider, sandbox) VALUES ('17000000-0000-4000-8000-00000000000a', 'whatsapp', 'whatsapp_cloud', false)$q$,
    '23514', 'live channel without secrets');
  PERFORM public.t7_fails($q$INSERT INTO public.notification_channel_configs (tenant_id, channel, provider, sandbox, credentials_ciphertext, credentials_key_version) VALUES ('17000000-0000-4000-8000-00000000000a', 'email', 'smtp', true, decode(repeat('ab', 48), 'hex'), 1)$q$,
    '23514', 'sandbox channel holding secrets');
  PERFORM public.t7_fails($q$INSERT INTO public.notification_channel_configs (tenant_id, channel, provider, sandbox) VALUES ('17000000-0000-4000-8000-00000000000b', 'email', 'smtp', true)$q$,
    '42501', 'channel config for another tenant');
  PERFORM public.t7_fails($q$INSERT INTO public.notification_channel_configs (tenant_id, channel, provider, sandbox) VALUES ('17000000-0000-4000-8000-00000000000a', 'email', 'twilio', true)$q$,
    '23514', 'provider for the wrong channel');
  PERFORM public.t7_fails($q$UPDATE public.notification_channel_configs SET status = 'error' WHERE id = 'd7000000-0000-4000-8000-000000000001'$q$,
    '42501', 'tenant marks a channel as failing');
  IF (SELECT preview->>'bot_token' FROM app.notify_channel_previews() WHERE config_id = 'd7000000-0000-4000-8000-000000000002') <> '••••wxyz' THEN
    RAISE EXCEPTION 'FAIL: masked preview not available to managers';
  END IF;
  INSERT INTO public.notification_rules (tenant_id, event_type, channels) VALUES
    (a, 'sync.failed', '{telegram,slack}'), (a, 'order.sla_warning', '{sms}'), (a, 'inventory.low_stock', '{slack}'), (a, 'order.cancelled', '{slack}');
  IF (SELECT channels FROM public.notification_rules WHERE event_type = 'sync.failed') <> '{slack,telegram}' THEN RAISE EXCEPTION 'FAIL: rule channels not normalised'; END IF;
  PERFORM public.t7_fails($q$INSERT INTO public.notification_rules (tenant_id, event_type, channels) VALUES ('17000000-0000-4000-8000-00000000000a', 'sync.failed', '{email}')$q$,
    '23505', 'second rule for the same event');
  PERFORM public.t7_fails($q$INSERT INTO public.notification_rules (tenant_id, event_type, channels) VALUES ('17000000-0000-4000-8000-00000000000a', 'quote.accepted', '{pager}')$q$,
    '23514', 'unknown channel in a rule');
  PERFORM public.t7_fails($q$UPDATE public.notification_settings SET surge_threshold = 1$q$, '23514', 'surge threshold below 2');
  PERFORM public.t7_fails('UPDATE public.notification_outbox SET status = ''sent''', '42501', 'app_runtime writes the outbox');
  -- Webhook verification secret (definer RPC; plaintext never stored, ciphertext never selectable).
  IF app.rpc_channel_webhook_secret_set('77000000-0000-4000-8000-000000000002', decode(repeat('cd', 48), 'hex'), 1::smallint) IS NULL THEN
    RAISE EXCEPTION 'FAIL: webhook secret not stored';
  END IF;
  PERFORM public.t7_fails($q$SELECT app.rpc_channel_webhook_secret_set('77000000-0000-4000-8000-000000000001', decode(repeat('cd', 48), 'hex'), 1::smallint)$q$,
    'OM002', 'webhook secret on an Amazon (SQS) connection');
END $$;
RESET ROLE;

-- Own preferences for the two metered recipients (phones), as each user.
SELECT public.t7_as('27000000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
INSERT INTO public.user_notification_preferences (tenant_id, phone_e164) VALUES ('17000000-0000-4000-8000-00000000000a', '+919800000001');
RESET ROLE;
SELECT public.t7_as('27000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
INSERT INTO public.user_notification_preferences (tenant_id, phone_e164) VALUES ('17000000-0000-4000-8000-00000000000a', '+919800000002');
RESET ROLE;
-- The warehouse member muted nothing for SLA warnings but has a phone too: 3 metered recipients.

-- Push subscriptions: own rows only, endpoint + keys only as ciphertext.
SELECT public.t7_as('27000000-0000-4000-8000-000000000004');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  INSERT INTO public.push_subscriptions (id, tenant_id, endpoint_hash, endpoint_host, ciphertext, key_version)
  VALUES ('d7000000-0000-4000-8000-000000000010', '17000000-0000-4000-8000-00000000000a', repeat('a', 64), 'fcm.googleapis.com', decode(repeat('ef', 64), 'hex'), 1);
  IF (SELECT user_id FROM public.push_subscriptions) <> '27000000-0000-4000-8000-000000000004' THEN RAISE EXCEPTION 'FAIL: push subscription owner'; END IF;
  PERFORM public.t7_fails('SELECT ciphertext FROM public.push_subscriptions', '42501', 'push ciphertext selectable');
  PERFORM public.t7_fails('SELECT endpoint_hash FROM public.push_subscriptions', '42501', 'push endpoint hash selectable');
END $$;
RESET ROLE;
SELECT public.t7_as('27000000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.push_subscriptions) THEN RAISE EXCEPTION 'FAIL: admin sees another member''s devices'; END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Outbox: fan-out, lease-gated credentials, sandbox vs live outcomes
-- ---------------------------------------------------------------------------
SELECT set_config('t7.sync', public.t7_emit('17000000-0000-4000-8000-00000000000a', 'sync.failed', 'sync.failed:t7:1')::text, true);
DO $$ BEGIN
  IF (SELECT string_agg(channel, ',' ORDER BY channel) FROM public.notification_outbox WHERE notification_id = current_setting('t7.sync')::uuid AND status = 'queued'
        AND recipient_user_id IS NULL) <> 'slack,telegram' THEN
    RAISE EXCEPTION 'FAIL: workspace channels not fanned out once each';
  END IF;
END $$;
SELECT public.t7_none();
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  j record;
  n integer := 0;
  v_status text;
BEGIN
  PERFORM public.t7_fails($q$SELECT * FROM app.notify_job_credentials(gen_random_uuid(), gen_random_uuid())$q$, 'OM034', 'credentials without a lease');
  FOR j IN SELECT * FROM app.notify_claim_jobs(10, 60, '17000000-0000-4000-8000-00000000000a', false) LOOP
    n := n + 1;
    IF j.message ? 'amount' OR j.message ? 'payload' THEN RAISE EXCEPTION 'FAIL: job message carries amounts / payload'; END IF;
    IF j.channel = 'telegram' THEN
      IF (SELECT count(*) FROM app.notify_job_credentials(j.outbox_id, j.lease_token) c WHERE c.ciphertext IS NOT NULL) <> 1 THEN
        RAISE EXCEPTION 'FAIL: leased live job cannot read its sealed credentials';
      END IF;
      -- A live channel can never report a simulated send.
      v_status := app.notify_job_finish(j.outbox_id, j.lease_token, '{"ok": true, "sandbox": true}');
      IF v_status <> 'failed' THEN RAISE EXCEPTION 'FAIL: sandbox outcome accepted on a live channel (%)', v_status; END IF;
      PERFORM public.t7_fails(format('SELECT * FROM app.notify_job_credentials(%L, %L)', j.outbox_id, j.lease_token), 'OM034', 'credentials after the lease ended');
    ELSE
      IF EXISTS (SELECT 1 FROM app.notify_job_credentials(j.outbox_id, j.lease_token)) THEN RAISE EXCEPTION 'FAIL: sandbox job returned credentials'; END IF;
      v_status := app.notify_job_finish(j.outbox_id, j.lease_token, '{"ok": true, "sandbox": true, "response": {"message_id": "sbx_1"}}');
      IF v_status <> 'sent_sandbox' THEN RAISE EXCEPTION 'FAIL: sandbox send status %', v_status; END IF;
    END IF;
  END LOOP;
  IF n <> 2 THEN RAISE EXCEPTION 'FAIL: claimed % jobs, wanted 2', n; END IF;
  PERFORM public.t7_fails('SELECT count(*) FROM public.notification_outbox', '42501', 'worker login reads tables');
END $$;
RESET ROLE;
DO $$ BEGIN
  IF (SELECT string_agg(status || ':' || coalesce(error_code, '-') || ':' || sandbox, ',' ORDER BY channel) FROM public.notification_delivery_logs
      WHERE notification_id = current_setting('t7.sync')::uuid) <> 'sent_sandbox:-:true,failed:sandbox_on_live_channel:false' THEN
    RAISE EXCEPTION 'FAIL: delivery log rows %', (SELECT string_agg(status || ':' || coalesce(error_code, '-'), ',') FROM public.notification_delivery_logs
      WHERE notification_id = current_setting('t7.sync')::uuid);
  END IF;
  PERFORM public.t7_fails('UPDATE public.notification_delivery_logs SET status = ''sent''', '42501', 'delivery logs mutable');
END $$;

-- ---------------------------------------------------------------------------
-- Metered quota: one message allowed this month, reserved under the per-tenant lock
-- ---------------------------------------------------------------------------
SELECT set_config('t7.sla', public.t7_emit('17000000-0000-4000-8000-00000000000a', 'order.sla_warning', 'order.sla_warning:t7:2')::text, true);
DO $$ BEGIN
  IF (SELECT count(*) FROM public.notification_outbox WHERE notification_id = current_setting('t7.sla')::uuid AND channel = 'sms' AND metered) <> 3 THEN
    RAISE EXCEPTION 'FAIL: metered fan-out should reach the 3 members with phones, got %',
      (SELECT count(*) FROM public.notification_outbox WHERE notification_id = current_setting('t7.sla')::uuid);
  END IF;
END $$;
SELECT public.t7_none();
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  j record;
  n integer := 0;
BEGIN
  FOR j IN SELECT * FROM app.notify_claim_jobs(10, 60, '17000000-0000-4000-8000-00000000000a', false) LOOP
    n := n + 1;
    IF NOT (j.recipient ? 'phone') OR j.recipient ? 'email' THEN RAISE EXCEPTION 'FAIL: metered recipient shape %', j.recipient; END IF;
    PERFORM set_config('t7.metered_job', j.outbox_id::text || '|' || j.lease_token::text, true);
  END LOOP;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: % metered jobs claimed with an allowance of 1', n; END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF (SELECT used_value FROM public.usage_counters WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND metric_key = 'metered_messages') <> 1 THEN
    RAISE EXCEPTION 'FAIL: metered message not reserved';
  END IF;
  IF (SELECT count(*) FROM public.notification_outbox WHERE notification_id = current_setting('t7.sla')::uuid AND status = 'quota_exceeded'
        AND last_error_code = 'messaging_quota_exhausted') <> 2 THEN
    RAISE EXCEPTION 'FAIL: exhausted allowance not rejected cleanly';
  END IF;
END $$;
SELECT public.t7_none();
SET LOCAL ROLE sync_worker;
SELECT app.notify_job_finish(split_part(current_setting('t7.metered_job'), '|', 1)::uuid, split_part(current_setting('t7.metered_job'), '|', 2)::uuid,
                             '{"ok": false, "retryable": false, "error_code": "provider_rejected"}');
RESET ROLE;
DO $$ BEGIN
  IF (SELECT used_value FROM public.usage_counters WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND metric_key = 'metered_messages') <> 0 THEN
    RAISE EXCEPTION 'FAIL: failed metered send was not refunded';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Quiet hours (tenant timezone): non-critical deferred, critical immediate; in-app row unaffected
-- ---------------------------------------------------------------------------
UPDATE public.notification_settings SET quiet_hours_enabled = true,
  quiet_start = ((now() AT TIME ZONE 'Asia/Kolkata') - interval '1 hour')::time,
  quiet_end = ((now() AT TIME ZONE 'Asia/Kolkata') + interval '1 hour')::time
WHERE tenant_id = '17000000-0000-4000-8000-00000000000a';
SELECT set_config('t7.quiet_warn', public.t7_emit('17000000-0000-4000-8000-00000000000a', 'inventory.low_stock', 'inventory.low_stock:t7:q')::text, true);
SELECT set_config('t7.quiet_crit', public.t7_emit('17000000-0000-4000-8000-00000000000a', 'order.cancelled', NULL, 'shopify', 'SHP-Q1')::text, true);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.notification_outbox WHERE notification_id = current_setting('t7.quiet_warn')::uuid
                 AND deferred_reason = 'quiet_hours' AND run_after > now() + interval '50 minutes' AND run_after <= now() + interval '61 minutes') THEN
    RAISE EXCEPTION 'FAIL: warning not deferred to the end of quiet hours';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notification_outbox WHERE notification_id = current_setting('t7.quiet_crit')::uuid
                 AND deferred_reason IS NULL AND run_after <= now()) THEN
    RAISE EXCEPTION 'FAIL: critical alert held by quiet hours';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE id = current_setting('t7.quiet_warn')::uuid) THEN
    RAISE EXCEPTION 'FAIL: quiet hours hid the in-app alert';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Surge batching (tenant B defaults: more than 5 within 300 s)
-- ---------------------------------------------------------------------------
INSERT INTO public.notification_channel_configs (id, tenant_id, channel, provider, sandbox)
VALUES ('d7000000-0000-4000-8000-00000000000b', '17000000-0000-4000-8000-00000000000b', 'slack', 'slack_webhook', true);
INSERT INTO public.notification_rules (tenant_id, event_type, channels) VALUES ('17000000-0000-4000-8000-00000000000b', 'order.created', '{slack}');
SELECT public.t7_emit('17000000-0000-4000-8000-00000000000b', 'order.created', NULL, 'flipkart', 'OD' || g,
                      jsonb_build_object('amount', (100 * g)::text || '.5000', 'currency', 'INR'))
FROM generate_series(1, 7) g;
DO $$
DECLARE
  b record;
BEGIN
  SELECT * INTO b FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000b' AND is_batch;
  IF NOT FOUND THEN RAISE EXCEPTION 'FAIL: burst did not open a summary'; END IF;
  IF b.batch_count <> 7 OR b.payload->'totals'->>'INR' <> '2803.5000' OR b.deep_link <> '/orders?channel=flipkart'
     OR b.title <> '7 new orders in the last 5 minutes' THEN
    RAISE EXCEPTION 'FAIL: summary row % % % %', b.batch_count, b.payload, b.deep_link, b.title;
  END IF;
  IF (SELECT count(*) FROM public.notifications WHERE tenant_id = b.tenant_id AND batch_of = b.id) <> 7 THEN
    RAISE EXCEPTION 'FAIL: burst members not attached to the summary';
  END IF;
  IF (SELECT count(*) FROM public.notification_outbox WHERE tenant_id = b.tenant_id AND status = 'skipped' AND last_error_code = 'batched') <> 5 THEN
    RAISE EXCEPTION 'FAIL: queued member sends not collapsed';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notification_outbox WHERE tenant_id = b.tenant_id AND notification_id = b.id AND status = 'queued'
                 AND deferred_reason = 'surge_window' AND run_after = b.batch_window_end) THEN
    RAISE EXCEPTION 'FAIL: summary not sent once at the end of its window';
  END IF;
  IF (SELECT count(*) FROM public.notification_outbox WHERE tenant_id = b.tenant_id) <> 6 THEN
    RAISE EXCEPTION 'FAIL: members joining an open summary still queued sends';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Marketplace webhook ingest (worker login): inbox dedupe, alert dedupe with the order trigger, poll queued
-- ---------------------------------------------------------------------------
SELECT public.t7_none();
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  r jsonb;
  ev jsonb := '[{"event_id": "evt-amz-1", "topic": "ORDER_CHANGE OrderStatusChange", "event_type": "order.created", "external_order_id": "403-1111111-2222222"},
                {"event_id": "evt-amz-2", "topic": "ORDER_CHANGE OrderStatusChange", "event_type": "order.created", "external_order_id": "403-3333333-4444444"}]';
BEGIN
  IF (SELECT ciphertext FROM app.marketplace_webhook_secret('77000000-0000-4000-8000-000000000002')) IS NULL THEN
    RAISE EXCEPTION 'FAIL: worker cannot load the webhook verification key';
  END IF;
  IF app.marketplace_connection_for_seller('amazon', 'A3TH9S8BH6GOGM') IS NOT NULL THEN RAISE EXCEPTION 'FAIL: sandbox connection routed by SellerId'; END IF;
  r := app.marketplace_event_ingest('77000000-0000-4000-8000-000000000001', ev);
  IF r <> '{"new": 2, "received": 2, "duplicate": 0}'::jsonb THEN RAISE EXCEPTION 'FAIL: first delivery %', r; END IF;
  r := app.marketplace_event_ingest('77000000-0000-4000-8000-000000000001', ev);
  IF r <> '{"new": 0, "received": 2, "duplicate": 2}'::jsonb THEN RAISE EXCEPTION 'FAIL: redelivery %', r; END IF;
  PERFORM public.t7_fails($q$SELECT app.marketplace_event_ingest('77000000-0000-4000-8000-000000000001', '[{"event_id": "x;drop", "topic": "t"}]')$q$,
    '22023', 'malformed event id');
  PERFORM public.t7_fails($q$SELECT app.marketplace_event_ingest(gen_random_uuid(), '[{"event_id": "e", "topic": "t"}]')$q$, 'OM002', 'unknown connection');
END $$;
RESET ROLE;
DO $$ BEGIN
  IF (SELECT count(*) FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND event_type = 'order.created'
        AND external_order_id = '403-1111111-2222222') <> 1 THEN
    RAISE EXCEPTION 'FAIL: webhook duplicated the trigger alert';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000a'
                 AND dedupe_key = 'order.created:amazon:403-3333333-4444444' AND deep_link = '/orders?q=403-3333333-4444444') THEN
    RAISE EXCEPTION 'FAIL: webhook-first alert missing';
  END IF;
  IF (SELECT count(*) FROM public.sync_jobs WHERE channel_connection_id = '77000000-0000-4000-8000-000000000001' AND job_type = 'order_fetch'
        AND idempotency_key LIKE 'wh:%') <> 1 THEN
    RAISE EXCEPTION 'FAIL: webhook did not queue exactly one order poll';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.audit_logs WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND action = 'webhook.received'
                 AND entity_id = '77000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL: webhook ingest not action-logged';
  END IF;
END $$;
-- The order arriving later (poll) enriches the webhook-first alert instead of duplicating it.
INSERT INTO public.orders (id, tenant_id, channel, source, external_order_id, order_number, channel_connection_id, status, payment_type,
                           warehouse_id, currency, subtotal, grand_total, customer_name)
VALUES ('a7000000-0000-4000-8000-000000000003', '17000000-0000-4000-8000-00000000000a', 'amazon', 'marketplace', '403-3333333-4444444', 'SO-P7-3',
        '77000000-0000-4000-8000-000000000001', 'confirmed', 'prepaid', '37000000-0000-4000-8000-000000000001', 'INR', 10, 10, 'Buyer Three');
DO $$ BEGIN
  IF (SELECT count(*) FROM public.notifications WHERE tenant_id = '17000000-0000-4000-8000-00000000000a' AND external_order_id = '403-3333333-4444444'
        AND event_type = 'order.created' AND entity_id = 'a7000000-0000-4000-8000-000000000003'
        AND deep_link = '/orders?orderId=a7000000-0000-4000-8000-000000000003') <> 1 THEN
    RAISE EXCEPTION 'FAIL: polled order did not enrich the webhook-first alert';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Sandbox Simulator
-- ---------------------------------------------------------------------------
SELECT public.t7_as('27000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF app.rpc_notification_simulate('order_burst', 'shopify', 3) <> 3 THEN RAISE EXCEPTION 'FAIL: simulator burst'; END IF;
  IF (SELECT count(*) FROM public.notifications WHERE event_type = 'order.created' AND source_channel = 'shopify' AND external_order_id LIKE 'SBX-%') <> 3 THEN
    RAISE EXCEPTION 'FAIL: simulated alerts not visible';
  END IF;
  PERFORM public.t7_fails($q$SELECT app.rpc_notification_simulate('order_burst', 'shopify', 99)$q$, '22023', 'oversized burst');
  PERFORM public.t7_fails($q$SELECT app.rpc_notification_simulate('drop_tables', 'shopify', 1)$q$, '22023', 'unknown scenario');
END $$;
RESET ROLE;
SELECT public.t7_as('27000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  PERFORM public.t7_fails($q$SELECT app.rpc_notification_simulate('order_drop', 'amazon', 1)$q$, '42501', 'warehouse staff runs the simulator');
END $$;
RESET ROLE;
SELECT public.t7_as('27000000-0000-4000-8000-000000000006', '17000000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  PERFORM public.t7_fails($q$SELECT app.rpc_notification_simulate('order_drop', 'amazon', 1)$q$, 'OM072', 'simulator outside sandbox mode');
END $$;
RESET ROLE;

SELECT ok(true, 'Phase 7 alerts, read receipts, encrypted channels, outbox, quiet hours, surge, quota, webhooks and simulator checks passed');
SELECT * FROM finish();
ROLLBACK;
