-- Phase 6: courier connections, encrypted keys, dispatch, webhooks, public tracking, NDR and RTO.
-- Same convention as phase5a / 5b: each DO block RAISEs 'FAIL: ...'.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);
-- 6.6: marketplace fan-out is flushed at commit; this suite checks the queue inside one transaction.
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels,
                          max_monthly_orders, max_pos_registers)
VALUES ('c6000000-0000-4000-8000-000000000001', 'p6-test', 'P6 Test', false, 50, 5, 20, 5, 500, 2);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode, support_email) VALUES
  ('16000000-0000-4000-8000-00000000000a', 'p6-test-a', 'P6 Test A', 'IN', 'INR', true, 'help@p6.test'),
  ('16000000-0000-4000-8000-00000000000b', 'p6-test-b', 'P6 Test B', 'IN', 'INR', true, NULL);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('16000000-0000-4000-8000-00000000000a', 'c6000000-0000-4000-8000-000000000001', 'active'),
  ('16000000-0000-4000-8000-00000000000b', 'c6000000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('26000000-0000-4000-8000-000000000001', 'admin@p6.test'),
  ('26000000-0000-4000-8000-000000000002', 'ops@p6.test'),
  ('26000000-0000-4000-8000-000000000003', 'wh@p6.test'),
  ('26000000-0000-4000-8000-000000000004', 'rep@p6.test'),
  ('26000000-0000-4000-8000-000000000005', 'viewer@p6.test'),
  ('26000000-0000-4000-8000-000000000006', 'adminb@p6.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('16000000-0000-4000-8000-00000000000a', '26000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('16000000-0000-4000-8000-00000000000a', '26000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('16000000-0000-4000-8000-00000000000a', '26000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('16000000-0000-4000-8000-00000000000a', '26000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('16000000-0000-4000-8000-00000000000a', '26000000-0000-4000-8000-000000000005', 'viewer'),
  ('16000000-0000-4000-8000-00000000000b', '26000000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('36000000-0000-4000-8000-000000000001', '16000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('36000000-0000-4000-8000-00000000000b', '16000000-0000-4000-8000-00000000000b', 'WB', 'WH B');
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, track_inventory) VALUES
  ('46000000-0000-4000-8000-000000000001', '16000000-0000-4000-8000-00000000000a', 'P1', 'Product 1', 77.77, 100, true);
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key) VALUES
  ('16000000-0000-4000-8000-00000000000a', '36000000-0000-4000-8000-000000000001', '46000000-0000-4000-8000-000000000001', 'available', 50, 0, 'opening', 'p6-seed-p1');
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('76000000-0000-4000-8000-000000000001', '16000000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', ARRAY['36000000-0000-4000-8000-000000000001']::uuid[]),
  ('76000000-0000-4000-8000-000000000002', '16000000-0000-4000-8000-00000000000a', 'flipkart', 'IN', true, 'sandbox', ARRAY['36000000-0000-4000-8000-000000000001']::uuid[]),
  ('76000000-0000-4000-8000-000000000003', '16000000-0000-4000-8000-00000000000a', 'amazon', 'IN', true, 'sandbox', ARRAY['36000000-0000-4000-8000-000000000001']::uuid[]);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('86000000-0000-4000-8000-000000000001', '16000000-0000-4000-8000-00000000000a', '46000000-0000-4000-8000-000000000001', '76000000-0000-4000-8000-000000000001', 'SHOP-P1');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('96000000-0000-4000-8000-000000000001', '16000000-0000-4000-8000-00000000000a', '76000000-0000-4000-8000-000000000001',
   '86000000-0000-4000-8000-000000000001', '46000000-0000-4000-8000-000000000001', 'live');

-- Orders 1-5 and 7: storefront / manual self-ship. 6: Flipkart. 8: Amazon. 9: rep's own.
INSERT INTO public.orders (id, tenant_id, channel, source, external_order_id, order_number, channel_connection_id, status, payment_type, warehouse_id, currency,
                           subtotal, grand_total, customer_name, customer_phone, customer_email, shipping_address, created_by)
SELECT ('a6000000-0000-4000-8000-00000000000' || n)::uuid, '16000000-0000-4000-8000-00000000000a', ch, src, 'EXT-' || n, 'SO-P6-' || n, conn::uuid, 'confirmed', pay,
       '36000000-0000-4000-8000-000000000001', 'INR', 500, 500, 'Asha Secretname', '+919876543210', 'asha@buyer.test',
       '{"line1": "12 Hidden Street", "city": "Pune", "region": "27", "postal_code": "411001", "country_code": "IN"}'::jsonb,
       CASE WHEN n = 9 THEN '26000000-0000-4000-8000-000000000004'::uuid END
FROM (VALUES
  (1, 'shopify', 'marketplace', '76000000-0000-4000-8000-000000000001', 'cod'),
  (2, 'manual', 'manual', NULL, 'prepaid'),
  (3, 'manual', 'manual', NULL, 'prepaid'),
  (4, 'manual', 'manual', NULL, 'prepaid'),
  (6, 'flipkart', 'marketplace', '76000000-0000-4000-8000-000000000002', 'prepaid'),
  (8, 'amazon', 'marketplace', '76000000-0000-4000-8000-000000000003', 'prepaid'),
  (9, 'manual', 'manual', NULL, 'prepaid')) AS v(n, ch, src, conn, pay);
INSERT INTO public.order_items (id, tenant_id, order_id, line_no, product_id, sku, name, quantity, unit_price, taxable_value, line_total)
SELECT ('b6000000-0000-4000-8000-00000000000' || right(o.id::text, 1))::uuid, o.tenant_id, o.id, 1, '46000000-0000-4000-8000-000000000001', 'P1', 'Product 1', 5, 100, 500, 500
FROM public.orders o WHERE o.tenant_id = '16000000-0000-4000-8000-00000000000a';
DELETE FROM public.sync_jobs WHERE tenant_id = '16000000-0000-4000-8000-00000000000a';

GRANT app_login, sync_worker, audit_writer TO postgres;
CREATE FUNCTION public.t6_as(p_user uuid, p_tenant uuid DEFAULT '16000000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(p_user, p_tenant);
END $$;
CREATE FUNCTION public.t6_none() RETURNS void LANGUAGE sql AS $$
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  SELECT set_config('app.current_tenant_id', '', true), set_config('app.current_role', '', true), set_config('app.public_link_tenant', '', true);
  SELECT NULL::void;
$$;
-- Runs p_sql and insists on one SQLSTATE (and DETAIL when given).
CREATE FUNCTION public.t6_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_state text;
  v_detail text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_detail = PG_EXCEPTION_DETAIL;
  END;
  IF v_state IS DISTINCT FROM p_state OR (p_detail IS NOT NULL AND v_detail IS DISTINCT FROM p_detail) THEN
    RAISE EXCEPTION 'FAIL: % (wanted % %, got % %)', p_what, p_state, p_detail, v_state, v_detail;
  END IF;
END $$;
CREATE FUNCTION public.t6_ship(p_order integer, p_conn uuid, p_extra jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('route', 'courier', 'order_id', 'a6000000-0000-4000-8000-00000000000' || p_order, 'courier_connection_id', p_conn,
    'service_code', 'express', 'carrier', 'Delhivery', 'quoted_freight', '88.50', 'quoted_currency', 'INR',
    'boxes', jsonb_build_array(
      jsonb_build_object('weight_kg', '1', 'length_cm', '30', 'width_cm', '20', 'height_cm', '10',
        'contents', jsonb_build_array(jsonb_build_object('order_item_id', 'b6000000-0000-4000-8000-00000000000' || p_order, 'quantity', '2'))),
      jsonb_build_object('weight_kg', '5', 'length_cm', '30', 'width_cm', '20', 'height_cm', '10', 'contents', '[]'::jsonb))) || p_extra
$$;
CREATE FUNCTION public.t6_bal(p_bucket text) RETURNS numeric LANGUAGE sql SECURITY DEFINER AS $$
  SELECT CASE p_bucket WHEN 'available' THEN available WHEN 'damaged' THEN damaged ELSE reserved END FROM public.stock_balances
  WHERE warehouse_id = '36000000-0000-4000-8000-000000000001' AND product_id = '46000000-0000-4000-8000-000000000001'
$$;
-- One carrier that always says yes: drains the courier queue as the worker role.
CREATE FUNCTION public.t6_work() RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  j record;
  n integer := 0;
  v_awb text;
BEGIN
  LOOP
    SELECT * INTO j FROM app.courier_claim_jobs(1, 120, '16000000-0000-4000-8000-00000000000a', true);
    EXIT WHEN NOT FOUND;
    n := n + 1;
    IF n > 50 THEN RAISE EXCEPTION 'FAIL: courier queue does not drain'; END IF;
    v_awb := 'SBXT' || upper(right(replace(j.shipment_id::text, '-', ''), 12));
    IF app.courier_job_finish(j.job_id, j.lease_token, jsonb_build_object('ok', true, 'http_status', 200, 'result', CASE j.job_type
         WHEN 'shipment_create' THEN jsonb_build_object('awb', v_awb, 'child_awbs', jsonb_build_array(v_awb || '-1', v_awb || '-2'), 'carrier', 'Delhivery')
         WHEN 'label_fetch' THEN jsonb_build_object('label_path', j.tenant_id || '/labels/' || j.shipment_id || '/label.pdf', 'awb', v_awb)
         WHEN 'pickup_schedule' THEN jsonb_build_object('pickup_reference', 'PU1')
         ELSE '{}'::jsonb END)) <> 'succeeded' THEN
      RAISE EXCEPTION 'FAIL: % job did not succeed', j.job_type;
    END IF;
  END LOOP;
  RETURN n;
END $$;

-- ---------------------------------------------------------------------------
-- Static privilege surface
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
  t text;
BEGIN
  FOR r IN SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.proacl::text AS acl FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'app' AND (p.proname IN ('rpc_shipment_create', 'rpc_shipment_cancel', 'rpc_pickup_schedule', 'rpc_manifest_create',
             'rpc_manifest_handover', 'rpc_shipment_sync', 'rpc_shipment_record_event', 'rpc_ndr_action', 'rpc_rto_receive', 'rpc_courier_test',
             'rpc_courier_disconnect', 'courier_claim_jobs', 'courier_job_context', 'courier_job_credentials', 'courier_job_finish',
             'courier_webhook_secret', 'courier_webhook_ingest', 'courier_credential_previews', 'public_tracking_get', 'public_tracking_resolve'))
  LOOP
    IF NOT r.prosecdef OR NOT ('search_path=""' = ANY (r.proconfig)) OR r.acl ~ '[{,]=' OR has_function_privilege('anon', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'FAIL: % is not a locked-down definer (%)', r.proname, r.acl;
    END IF;
  END LOOP;
  IF has_function_privilege('app_runtime', 'app.courier_job_credentials(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.public_tracking_get(text, text)', 'EXECUTE')
     OR has_function_privilege('audit_writer', 'app.public_tracking_resolve(text, text)', 'EXECUTE')
     OR has_function_privilege('sync_worker', 'app.rpc_shipment_create(jsonb, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: logistics function reachable from the wrong role';
  END IF;
  FOREACH t IN ARRAY ARRAY['courier_connections', 'shipping_rules', 'shipments', 'shipment_boxes', 'tracking_events', 'ndr_cases', 'pickup_manifests',
                           'freight_reconciliation', 'rto_receipts', 'rto_receipt_items'] LOOP
    IF NOT (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_class c WHERE c.oid = ('public.' || t)::regclass) THEN
      RAISE EXCEPTION 'FAIL: public.% lacks RLS FORCE', t;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
                   WHERE i.indrelid = ('public.' || t)::regclass AND a.attname = 'tenant_id') THEN
      RAISE EXCEPTION 'FAIL: public.% has no tenant_id-first index', t;
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Courier connections: RBAC, cross-tenant references, unreadable keys
-- ---------------------------------------------------------------------------
SELECT public.t6_as('26000000-0000-4000-8000-000000000006', '16000000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
INSERT INTO public.courier_connections (id, tenant_id, provider, profile, region, sandbox)
VALUES ('d6000000-0000-4000-8000-00000000000b', '16000000-0000-4000-8000-00000000000b', 'delhivery', 'b2c_express', 'IN', true);
RESET ROLE;

SELECT public.t6_as('26000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_ins text := 'INSERT INTO public.courier_connections (id, tenant_id, provider, profile, region, sandbox, pickup_warehouse_id) VALUES (gen_random_uuid(), %L, %L, %L, %L, true, %s)';
  a text := '16000000-0000-4000-8000-00000000000a';
BEGIN
  INSERT INTO public.courier_connections (id, tenant_id, provider, profile, region, sandbox) VALUES
    ('d6000000-0000-4000-8000-000000000001', a::uuid, 'delhivery', 'b2c_express', 'IN', true),
    ('d6000000-0000-4000-8000-000000000002', a::uuid, 'delhivery', 'b2b_surface', 'IN', true);
  INSERT INTO public.courier_connections (id, tenant_id, provider, profile, region, sandbox, credentials_ciphertext, credentials_key_version, credentials_preview, credentials_updated_at)
  VALUES ('d6000000-0000-4000-8000-000000000003', a::uuid, 'bluedart', 'b2c_express', 'IN', false, decode(repeat('ab', 48), 'hex'), 1, '{"licenceKey": "••••wxyz"}', now());
  IF (SELECT string_agg(status, ',' ORDER BY id) FROM public.courier_connections) <> 'sandbox,sandbox,pending' THEN
    RAISE EXCEPTION 'FAIL: initial status is not derived by the database';
  END IF;
  PERFORM public.t6_fails(format(v_ins, a, 'delhivery', 'b2c_express', 'IN', 'NULL'), '23505', 'duplicate carrier profile');
  PERFORM public.t6_fails(format(v_ins, a, 'usps', 'b2c_express', 'IN', 'NULL'), '23514', 'carrier outside its region');
  PERFORM public.t6_fails(format(v_ins, a, 'dtdc', 'b2c_express', 'IN', '''36000000-0000-4000-8000-00000000000b'''), 'OM002', 'foreign pickup warehouse');
  PERFORM public.t6_fails(format(v_ins, '16000000-0000-4000-8000-00000000000b', 'dtdc', 'b2c_express', 'IN', 'NULL'), '42501', 'insert into another tenant');
  PERFORM public.t6_fails('SELECT credentials_ciphertext FROM public.courier_connections', '42501', 'key column readable');
  PERFORM public.t6_fails('SELECT webhook_secret_ciphertext FROM public.courier_connections', '42501', 'webhook key column readable');
  PERFORM public.t6_fails('SELECT credentials_preview FROM public.courier_connections', '42501', 'preview readable from the table');
  PERFORM public.t6_fails('SELECT * FROM public.courier_connections', '42501', 'select star on courier_connections');
  PERFORM public.t6_fails('UPDATE public.courier_connections SET status = ''connected'' WHERE id = ''d6000000-0000-4000-8000-000000000003''', '42501', 'status forged');
  PERFORM public.t6_fails('SELECT * FROM app.courier_job_credentials(gen_random_uuid(), gen_random_uuid())', '42501', 'tenant role reads courier keys');
  IF (SELECT count(*) FROM app.courier_credential_previews()) <> 3 THEN RAISE EXCEPTION 'FAIL: previews for ops'; END IF;
  INSERT INTO public.shipping_rules (id, tenant_id, name, priority, conditions, courier_connection_id, is_active)
  VALUES ('e6000000-0000-4000-8000-000000000001', a::uuid, 'Default', 100, '{}', 'd6000000-0000-4000-8000-000000000001', true);
  PERFORM public.t6_fails(format('INSERT INTO public.shipping_rules (id, tenant_id, name, priority, conditions, courier_connection_id, is_active)
    VALUES (gen_random_uuid(), %L, ''x'', 1, ''{}'', ''d6000000-0000-4000-8000-00000000000b'', true)', a), 'OM002', 'rule on a foreign courier');
  UPDATE public.courier_connections SET webhook_secret_ciphertext = decode(repeat('cd', 48), 'hex'), webhook_secret_key_version = 1
  WHERE id = 'd6000000-0000-4000-8000-000000000001';
  PERFORM set_config('t6.test_job', app.rpc_courier_test('d6000000-0000-4000-8000-000000000003', 'p6key-conn-test-1')::text, true);
END $$;
RESET ROLE;

SELECT public.t6_as('26000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
BEGIN
  IF (SELECT count(*) FROM public.courier_connections) <> 3 THEN RAISE EXCEPTION 'FAIL: warehouse staff cannot pick a courier'; END IF;
  PERFORM public.t6_fails('INSERT INTO public.courier_connections (id, tenant_id, provider, profile, region, sandbox)
    VALUES (gen_random_uuid(), ''16000000-0000-4000-8000-00000000000a'', ''dtdc'', ''b2c_express'', ''IN'', true)', '42501', 'warehouse staff adds a courier');
  UPDATE public.courier_connections SET display_name = 'x';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse staff edits couriers'; END IF;
  UPDATE public.shipping_rules SET priority = 1;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse staff edits rules'; END IF;
  PERFORM public.t6_fails('SELECT * FROM app.courier_credential_previews()', '42501', 'warehouse staff sees previews');
  PERFORM public.t6_fails('SELECT app.rpc_courier_disconnect(''d6000000-0000-4000-8000-000000000001'')', '42501', 'warehouse staff disconnects');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Lease-gated credentials
-- ---------------------------------------------------------------------------
SELECT public.t6_none();
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  j record;
BEGIN
  PERFORM public.t6_fails('SELECT credentials_ciphertext FROM public.courier_connections', '42501', 'worker reads the table directly');
  PERFORM public.t6_fails(format('SELECT * FROM app.courier_job_credentials(%L, gen_random_uuid())', current_setting('t6.test_job')), 'OM034', 'keys without a lease');
  IF EXISTS (SELECT 1 FROM app.courier_claim_jobs(5, 60, '16000000-0000-4000-8000-00000000000a', true)) THEN RAISE EXCEPTION 'FAIL: sandbox-only run claimed a live job'; END IF;
  IF EXISTS (SELECT 1 FROM app.sync_claim_jobs(5, 60, '16000000-0000-4000-8000-00000000000a', false)) THEN RAISE EXCEPTION 'FAIL: marketplace worker claimed a courier job'; END IF;
  SELECT * INTO j FROM app.courier_claim_jobs(5, 60, '16000000-0000-4000-8000-00000000000a', false);
  IF j.job_type IS DISTINCT FROM 'courier_test' THEN RAISE EXCEPTION 'FAIL: test job not claimed'; END IF;
  IF (SELECT octet_length(c.ciphertext) FROM app.courier_job_credentials(j.job_id, j.lease_token) c) <> 48 THEN RAISE EXCEPTION 'FAIL: leased keys not returned'; END IF;
  IF app.courier_job_finish(j.job_id, j.lease_token, '{"ok": false, "retryable": false, "error_code": "courier_live_not_enabled"}') <> 'failed' THEN
    RAISE EXCEPTION 'FAIL: closed live call not recorded as failed';
  END IF;
  PERFORM public.t6_fails(format('SELECT * FROM app.courier_job_credentials(%L, %L)', j.job_id, j.lease_token), 'OM034', 'keys after the lease ended');
END $$;
RESET ROLE;
DO $$
BEGIN
  IF (SELECT status || '/' || last_error_code FROM public.courier_connections WHERE id = 'd6000000-0000-4000-8000-000000000003') <> 'error/courier_live_not_enabled' THEN
    RAISE EXCEPTION 'FAIL: live connection not left in error';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Dispatch (warehouse staff): routing guard, idempotency, weights, cartons
-- ---------------------------------------------------------------------------
SELECT public.t6_as('26000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  c uuid := 'd6000000-0000-4000-8000-000000000001';
  r jsonb;
  r2 jsonb;
BEGIN
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-fk'')', public.t6_ship(6, c)), 'OM062', 'second AWB on a Flipkart order', 'marketplace_managed');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-amz'')', public.t6_ship(8, c)), 'OM062', 'second AWB on an Amazon-managed order', 'marketplace_managed');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-mkt'')', public.t6_ship(2, c) || '{"route": "marketplace", "courier_connection_id": null}'),
    'OM062', 'marketplace label for a self-ship order', 'self_ship');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-foreign'')', public.t6_ship(1, 'd6000000-0000-4000-8000-00000000000b')), 'OM002', 'foreign courier account');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-inactive'')', public.t6_ship(1, 'd6000000-0000-4000-8000-000000000003')), 'OM060', 'courier in error state');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-over'')',
    jsonb_set(public.t6_ship(1, c), '{boxes,0,contents,0,quantity}', '"6"')), '22023', 'cartons hold more than the order', 'contents');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-neg'')',
    jsonb_set(public.t6_ship(1, c), '{boxes,0,weight_kg}', '"-1"')), '22023', 'negative weight');

  r := app.rpc_shipment_create(public.t6_ship(1, c), 'p6key-ship-1');
  IF r->>'status' <> 'pending' OR (r->>'billable_weight_kg')::numeric <> 6.2 THEN RAISE EXCEPTION 'FAIL: shipment %', r; END IF;
  PERFORM set_config('t6.s1', r->>'shipment_id', true);
  -- A retry re-quotes; the new price must not turn the replay into a conflict.
  r2 := app.rpc_shipment_create(public.t6_ship(1, c, '{"quoted_freight": "99"}'), 'p6key-ship-1');
  IF r2->>'shipment_id' <> r->>'shipment_id' OR NOT (r2->>'replayed')::boolean THEN RAISE EXCEPTION 'FAIL: replay booked again'; END IF;
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-1'')', public.t6_ship(2, c)), 'OM003', 'key reused for another order');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-1b'')', public.t6_ship(1, c)), 'OM063', 'second active shipment');

  r := app.rpc_shipment_create(public.t6_ship(2, c), 'p6key-ship-2');
  PERFORM set_config('t6.s2', r->>'shipment_id', true);
  r := app.rpc_shipment_create(public.t6_ship(6, c) || '{"route": "marketplace", "courier_connection_id": null, "boxes": []}', 'p6key-ship-6');
  PERFORM set_config('t6.s6', r->>'shipment_id', true);
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-3f'')',
    public.t6_ship(3, c) || '{"route": "manual", "courier_connection_id": null, "transporter_name": "Local Lorry"}'), '42501', 'warehouse staff records manual freight');
  r := app.rpc_shipment_create((public.t6_ship(3, c) - 'quoted_freight') || '{"route": "manual", "courier_connection_id": null, "transporter_name": "Local Lorry",
    "vehicle_number": "MH12AB1234", "lr_number": "LR-9", "eway_bill_number": "123456789012", "eway_bill_valid_until": "2099-01-01T00:00:00Z"}', 'p6key-ship-3');
  IF r->>'status' <> 'created' OR r->>'awb' !~ '^MT[0-9A-F]{12}$' THEN RAISE EXCEPTION 'FAIL: manual transport %', r; END IF;
  PERFORM set_config('t6.s3', r->>'shipment_id', true);

  IF (SELECT count(*) FROM public.freight_reconciliation) <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse staff sees freight'; END IF;
  PERFORM public.t6_fails('INSERT INTO public.shipments (tenant_id) VALUES (''16000000-0000-4000-8000-00000000000a'')', '42501', 'direct shipment write');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_cancel(%L, now(), ''x'', ''p6key-cancel-wh'')', current_setting('t6.s2')), '42501', 'warehouse staff cancels');
  PERFORM public.t6_fails('SELECT action_payload FROM public.ndr_cases', '42501', 'corrected buyer contact readable');
END $$;
RESET ROLE;

-- Booking, labels, pickup, manifest
SELECT public.t6_none();
SET LOCAL ROLE sync_worker;
DO $$ BEGIN
  -- Two bookings, then their labels, plus the Flipkart label.
  IF public.t6_work() <> 5 THEN RAISE EXCEPTION 'FAIL: unexpected number of courier jobs'; END IF;
END $$;
RESET ROLE;
DO $$
DECLARE
  s record;
BEGIN
  SELECT * INTO s FROM public.shipments WHERE id = current_setting('t6.s1')::uuid;
  IF s.status <> 'created' OR s.awb IS NULL OR s.label_storage_path IS NULL OR s.cod_amount <> 500 OR s.box_count <> 2 THEN RAISE EXCEPTION 'FAIL: booked shipment %', s; END IF;
  IF (SELECT string_agg(child_awb, ',' ORDER BY box_number) FROM public.shipment_boxes WHERE shipment_id = s.id) <> s.awb || '-1,' || s.awb || '-2' THEN
    RAISE EXCEPTION 'FAIL: child AWBs';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.freight_reconciliation f WHERE f.shipment_id = s.id AND f.expected_amount = 88.5 AND f.quoted_weight_kg = 6.2 AND f.cod_expected_amount = 500) THEN
    RAISE EXCEPTION 'FAIL: freight baseline not recorded';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = current_setting('t6.s6')::uuid AND x.route = 'marketplace' AND x.courier_connection_id IS NULL
                 AND x.status = 'created' AND x.label_storage_path IS NOT NULL) THEN
    RAISE EXCEPTION 'FAIL: marketplace label path';
  END IF;
  IF public.t6_bal('available') <> 50 THEN RAISE EXCEPTION 'FAIL: booking moved stock'; END IF;
END $$;

SELECT public.t6_as('26000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  r jsonb;
  s1 uuid := current_setting('t6.s1')::uuid;
  s2 uuid := current_setting('t6.s2')::uuid;
BEGIN
  PERFORM public.t6_fails(format('SELECT app.rpc_manifest_create(ARRAY[%L, %L]::uuid[], ''p6key-mf-mix'')', s1, current_setting('t6.s3')), 'OM061', 'mixed carriers on a manifest', 'mixed_carriers');
  PERFORM app.rpc_pickup_schedule(ARRAY[s1], now() + interval '2 hours', 'p6key-pickup-1');
  r := app.rpc_manifest_create(ARRAY[s1, s2], 'p6key-mf-1');
  IF r->>'manifest_number' <> 'MF-000001' THEN RAISE EXCEPTION 'FAIL: manifest number %', r; END IF;
  PERFORM set_config('t6.mf', r->>'manifest_id', true);
  PERFORM public.t6_fails(format('SELECT app.rpc_manifest_document_set(%L, ''16000000-0000-4000-8000-00000000000b/manifests/x.pdf'')', r->>'manifest_id'), '23514', 'manifest stored under another tenant');
END $$;
RESET ROLE;
SELECT public.t6_none();
SET LOCAL ROLE sync_worker;
SELECT public.t6_work();
RESET ROLE;

-- Ops cancels shipment 2 (carrier confirms), then the order-cancel guard.
SELECT public.t6_as('26000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  s2 uuid := current_setting('t6.s2')::uuid;
BEGIN
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_cancel(%L, now() - interval ''1 day'', ''x'', ''p6key-cancel-old'')', s2), 'OM041', 'stale cancel');
  IF app.rpc_shipment_cancel(s2, (SELECT updated_at FROM public.shipments WHERE id = s2), 'Buyer changed mind', 'p6key-cancel-2')->>'status' <> 'cancel_requested' THEN
    RAISE EXCEPTION 'FAIL: cancel not queued';
  END IF;
END $$;
RESET ROLE;
SELECT public.t6_none();
SET LOCAL ROLE sync_worker;
SELECT public.t6_work();
RESET ROLE;
DO $$
BEGIN
  IF (SELECT status FROM public.shipments WHERE id = current_setting('t6.s2')::uuid) <> 'cancelled' THEN RAISE EXCEPTION 'FAIL: shipment not cancelled'; END IF;
  IF (SELECT status FROM public.freight_reconciliation WHERE shipment_id = current_setting('t6.s2')::uuid) <> 'void' THEN RAISE EXCEPTION 'FAIL: cancelled freight still counted'; END IF;
  IF (SELECT status FROM public.shipments WHERE id = current_setting('t6.s1')::uuid) <> 'pickup_scheduled' THEN RAISE EXCEPTION 'FAIL: pickup not scheduled'; END IF;
END $$;

SELECT public.t6_as('26000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  PERFORM app.rpc_manifest_handover(current_setting('t6.mf')::uuid, 'p6key-handover-1');
  PERFORM public.t6_fails(format('SELECT app.rpc_manifest_handover(%L, ''p6key-handover-2'')', current_setting('t6.mf')), 'OM061', 'manifest handed over twice', 'handed_over');
  IF (SELECT status || ' ' || carrier FROM public.orders WHERE id = 'a6000000-0000-4000-8000-000000000001') <> 'shipped Delhivery' THEN RAISE EXCEPTION 'FAIL: order did not ship'; END IF;
  IF (SELECT status FROM public.orders WHERE id = 'a6000000-0000-4000-8000-000000000002') <> 'confirmed' THEN RAISE EXCEPTION 'FAIL: cancelled shipment shipped its order'; END IF;
  IF public.t6_bal('available') <> 45 THEN RAISE EXCEPTION 'FAIL: stock after handover %', public.t6_bal('available'); END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
  IF (SELECT count(*) FROM public.sync_jobs WHERE order_id = 'a6000000-0000-4000-8000-000000000001' AND job_type = 'fulfillment_update') <> 1 THEN
    RAISE EXCEPTION 'FAIL: marketplace write-back not queued once';
  END IF;
  DELETE FROM public.sync_jobs WHERE tenant_id = '16000000-0000-4000-8000-00000000000a' AND job_type = 'inventory_push';
END $$;
-- Trigger-level guard: an order with a live AWB cannot be cancelled inside a tenant session.
SELECT public.t6_fails('UPDATE public.orders SET status = ''cancelled'' WHERE id = ''a6000000-0000-4000-8000-000000000003''', 'OM061', 'order cancelled under a live shipment', 'order_has_shipment');

-- ---------------------------------------------------------------------------
-- Signed webhook ingestion (worker role, signature already verified in Node)
-- ---------------------------------------------------------------------------
SELECT public.t6_fails('SELECT app.courier_webhook_ingest(''d6000000-0000-4000-8000-000000000001'', ''[{}]'')', '42501', 'webhook ingest inside a tenant session');
SELECT set_config('t6.awb', (SELECT awb FROM public.shipments WHERE id = current_setting('t6.s1')::uuid), true);
SELECT public.t6_none();
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  v_events jsonb := jsonb_build_array(
    jsonb_build_object('awb', current_setting('t6.awb'), 'status', 'in_transit', 'event_code', 'it', 'event_at', now(), 'location', 'Pune Hub', 'description', 'Handed to Asha Secretname', 'dedupe_key', 'wh:1'),
    jsonb_build_object('awb', 'UNKNOWN-1', 'status', 'delivered', 'event_code', 'dl', 'event_at', now(), 'dedupe_key', 'wh:2'));
  r jsonb;
BEGIN
  IF (SELECT octet_length(s.ciphertext) FROM app.courier_webhook_secret('d6000000-0000-4000-8000-000000000001') s) <> 48 THEN RAISE EXCEPTION 'FAIL: webhook key not available to the worker'; END IF;
  PERFORM public.t6_fails('SELECT app.courier_webhook_ingest(''d6000000-0000-4000-8000-000000000002'', ''[{}]'')', 'OM002', 'connection without a webhook key');
  r := app.courier_webhook_ingest('d6000000-0000-4000-8000-000000000001', v_events);
  IF r <> '{"applied": 1, "recorded": 0, "duplicate": 0, "unmatched": 1}' THEN RAISE EXCEPTION 'FAIL: webhook result %', r; END IF;
  r := app.courier_webhook_ingest('d6000000-0000-4000-8000-000000000001', v_events);
  IF r <> '{"applied": 0, "recorded": 0, "duplicate": 1, "unmatched": 1}' THEN RAISE EXCEPTION 'FAIL: redelivered webhook %', r; END IF;
  -- Late scan: history only, never backwards.
  r := app.courier_webhook_ingest('d6000000-0000-4000-8000-000000000001', jsonb_build_array(jsonb_build_object('awb', current_setting('t6.awb'), 'status', 'out_for_delivery',
    'event_code', 'ofd', 'event_at', now() - interval '3 days', 'dedupe_key', 'wh:3')));
  IF r->>'recorded' <> '1' THEN RAISE EXCEPTION 'FAIL: late scan moved the shipment %', r; END IF;
  r := app.courier_webhook_ingest('d6000000-0000-4000-8000-000000000001', jsonb_build_array(jsonb_build_object('awb', current_setting('t6.awb'), 'status', 'ndr',
    'event_code', 'ndr', 'event_at', now(), 'reason_code', 'customer_unavailable', 'attempt', 1, 'dedupe_key', 'wh:4')));
  IF r->>'applied' <> '1' THEN RAISE EXCEPTION 'FAIL: ndr scan %', r; END IF;
END $$;
RESET ROLE;

DO $$
BEGIN
  IF (SELECT count(*) FROM public.audit_logs WHERE tenant_id = '16000000-0000-4000-8000-00000000000a' AND action = 'webhook.received'
      AND entity_id = 'd6000000-0000-4000-8000-000000000001') = 0 THEN
    RAISE EXCEPTION 'FAIL: applied webhook left no action log';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Public tracking: allowlist only
-- ---------------------------------------------------------------------------
SET LOCAL ROLE audit_writer;
DO $$
DECLARE
  v jsonb := app.public_tracking_get('p6-test-a', current_setting('t6.awb'));
  w text;
BEGIN
  IF v->>'status' <> 'ndr' OR v->'seller'->>'name' <> 'P6 Test A' OR v->'seller'->>'support_email' <> 'help@p6.test' THEN RAISE EXCEPTION 'FAIL: tracking payload %', v; END IF;
  IF v->'destination'->>'city' <> 'Pu•••' THEN RAISE EXCEPTION 'FAIL: city not masked'; END IF;
  FOREACH w IN ARRAY ARRAY['Secretname', 'Hidden Street', '9876543210', 'buyer.test', '411001', '88.5', '77.77', 'cost', 'margin', 'freight', 'cod', 'cipher', 'credential', 'phone_number', 'SO-P6'] LOOP
    IF v::text ILIKE '%' || w || '%' THEN RAISE EXCEPTION 'FAIL: public tracking leaks "%"', w; END IF;
  END LOOP;
  IF (SELECT string_agg(k, ',' ORDER BY k) FROM jsonb_object_keys(v) k) <> 'awb,box_count,carrier,delivered_at,destination,estimated_delivery_at,events,sandbox,seller,server,status' THEN
    RAISE EXCEPTION 'FAIL: public tracking keys changed';
  END IF;
END $$;
RESET ROLE;
SELECT public.t6_none();
SET LOCAL ROLE audit_writer;
DO $$
BEGIN
  IF app.public_tracking_get('p6-test-b', current_setting('t6.awb')) IS NOT NULL THEN RAISE EXCEPTION 'FAIL: AWB resolves under another workspace'; END IF;
  IF app.public_tracking_get('p6-test-a', 'NOPE12345') IS NOT NULL THEN RAISE EXCEPTION 'FAIL: unknown AWB'; END IF;
  PERFORM public.t6_fails('SELECT 1 FROM public.shipments', '42501', 'public role reads shipments');
END $$;
RESET ROLE;
DO $$
DECLARE
  v_awb text := (SELECT awb FROM public.shipments WHERE id = current_setting('t6.s2')::uuid);
BEGIN
  PERFORM set_config('t6.awb2', v_awb, true);
END $$;
SET LOCAL ROLE audit_writer;
DO $$ BEGIN
  IF app.public_tracking_get('p6-test-a', current_setting('t6.awb2')) IS NOT NULL THEN RAISE EXCEPTION 'FAIL: cancelled shipment still public'; END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- NDR desk
-- ---------------------------------------------------------------------------
SELECT public.t6_as('26000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  c record;
BEGIN
  SELECT id, status, reason_code, attempt_count, action_deadline_at INTO c FROM public.ndr_cases WHERE shipment_id = current_setting('t6.s1')::uuid;
  IF c.status <> 'open' OR c.reason_code <> 'customer_unavailable' OR c.attempt_count <> 1 OR c.action_deadline_at IS NULL THEN RAISE EXCEPTION 'FAIL: NDR case %', c; END IF;
  PERFORM set_config('t6.case', c.id::text, true);
  PERFORM public.t6_fails(format('SELECT app.rpc_ndr_action(%L, ''reattempt'', ''{}'', now(), ''p6key-ndr-wh'')', c.id), '42501', 'warehouse staff overrides NDR');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_record_event(%L, ''rto_in_transit'', NULL, NULL, ''p6key-wh-rto'')', current_setting('t6.s1')), '42501', 'warehouse staff confirms a return');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_record_event(%L, ''delivered'', NULL, NULL, ''p6key-wh-dlv'')', current_setting('t6.s1')), '42501', 'warehouse staff closes an open delivery case');
  PERFORM public.t6_fails(format('SELECT app.rpc_rto_receive(%L, ''p6key-rto-early'')', jsonb_build_object('awb', current_setting('t6.awb'), 'items', '[]'::jsonb)), 'OM065', 'receiving a parcel that is not returning', 'not_in_rto');
END $$;
RESET ROLE;
SELECT public.t6_as('26000000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  c uuid := current_setting('t6.case')::uuid;
  u timestamptz := (SELECT updated_at FROM public.ndr_cases WHERE id = current_setting('t6.case')::uuid);
  r jsonb;
BEGIN
  PERFORM public.t6_fails(format('SELECT app.rpc_ndr_action(%L, ''update_contact'', ''{}'', %L, ''p6key-ndr-empty'')', c, u), '22023', 'contact update without a contact');
  r := app.rpc_ndr_action(c, 'confirm_rto', '{}', u, 'p6key-ndr-1');
  IF r->>'status' <> 'action_requested' THEN RAISE EXCEPTION 'FAIL: ndr action %', r; END IF;
  IF NOT (app.rpc_ndr_action(c, 'confirm_rto', '{}', u, 'p6key-ndr-1')->>'replayed')::boolean THEN RAISE EXCEPTION 'FAIL: ndr replay'; END IF;
  PERFORM public.t6_fails(format('SELECT app.rpc_ndr_action(%L, ''reattempt'', ''{}'', %L, ''p6key-ndr-2'')', c, u), 'OM064', 'second action while one is pending', 'action_requested');
  PERFORM app.rpc_shipment_record_event(current_setting('t6.s1')::uuid, 'rto_in_transit', 'Pune Hub', NULL, 'p6key-sim-rto');
  IF (SELECT status FROM public.ndr_cases WHERE id = c) <> 'rto' THEN RAISE EXCEPTION 'FAIL: case not closed as RTO'; END IF;
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_record_event(%L, ''delivered'', NULL, NULL, ''p6key-sim-bad'')', current_setting('t6.s1')), 'OM061', 'returning parcel marked delivered');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- RTO receiving: over-receive, partial, replay, double receive
-- ---------------------------------------------------------------------------
SELECT public.t6_as('26000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  r jsonb;
  v_awb text := current_setting('t6.awb');
  v_p jsonb;
BEGIN
  v_p := jsonb_build_object('awb', v_awb, 'items', '[{"order_item_id": "b6000000-0000-4000-8000-000000000001", "available_qty": "4", "damaged_qty": "2"}]'::jsonb);
  PERFORM public.t6_fails(format('SELECT app.rpc_rto_receive(%L, ''p6key-rto-over'')', v_p), 'OM049', 'received more than shipped');
  IF public.t6_bal('available') <> 45 OR public.t6_bal('damaged') <> 0 THEN RAISE EXCEPTION 'FAIL: refused receipt moved stock'; END IF;
  PERFORM public.t6_fails(format('SELECT app.rpc_rto_receive(%L, ''p6key-rto-foreign'')', jsonb_set(v_p, '{items,0,order_item_id}', '"b6000000-0000-4000-8000-000000000002"')), 'OM002', 'item of another order');
  PERFORM public.t6_fails(format('SELECT app.rpc_rto_receive(%L, ''p6key-rto-cn'')', v_p || '{"credit_note_id": "b6000000-0000-4000-8000-000000000002"}'), 'OM002', 'unrelated credit note', 'credit_note_id');
  PERFORM public.t6_fails(format('SELECT app.rpc_rto_receive(%L, ''p6key-rto-neg'')', jsonb_set(v_p, '{items,0,available_qty}', '"-1"')), '22023', 'negative receipt');

  v_p := jsonb_set(jsonb_set(v_p, '{items,0,available_qty}', '"2"'), '{items,0,damaged_qty}', '"1"');
  r := app.rpc_rto_receive(v_p, 'p6key-rto-1');
  IF (r->>'completed')::boolean OR (r->>'remaining')::numeric <> 2 THEN RAISE EXCEPTION 'FAIL: partial receipt %', r; END IF;
  IF public.t6_bal('available') <> 47 OR public.t6_bal('damaged') <> 1 THEN RAISE EXCEPTION 'FAIL: partial receipt stock'; END IF;
  -- Double scan of the same submission.
  IF NOT (app.rpc_rto_receive(v_p, 'p6key-rto-1')->>'replayed')::boolean OR public.t6_bal('available') <> 47 THEN RAISE EXCEPTION 'FAIL: replay received twice'; END IF;
  -- A new submission can only take what is left.
  PERFORM public.t6_fails(format('SELECT app.rpc_rto_receive(%L, ''p6key-rto-2'')', v_p), 'OM049', 'two receipts add up to more than shipped');
  PERFORM public.t6_fails(format('SELECT app.rpc_rto_receive(%L, ''p6key-rto-short'')', jsonb_build_object('awb', v_awb, 'items', '[]'::jsonb, 'complete', true)), '22023', 'short close without a reason', 'reason');
  r := app.rpc_rto_receive(jsonb_set(jsonb_set(v_p, '{items,0,available_qty}', '"2"'), '{items,0,damaged_qty}', '"0"'), 'p6key-rto-3');
  IF NOT (r->>'completed')::boolean THEN RAISE EXCEPTION 'FAIL: final receipt %', r; END IF;
  PERFORM public.t6_fails(format('SELECT app.rpc_rto_receive(%L, ''p6key-rto-4'')', v_p), 'OM065', 'received again after completion', 'already_received');
  IF public.t6_bal('available') <> 49 OR public.t6_bal('damaged') <> 1 THEN RAISE EXCEPTION 'FAIL: final stock'; END IF;
  IF (SELECT status FROM public.orders WHERE id = 'a6000000-0000-4000-8000-000000000001') <> 'return_rto' THEN RAISE EXCEPTION 'FAIL: order not marked RTO'; END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.sync_jobs WHERE tenant_id = '16000000-0000-4000-8000-00000000000a' AND job_type = 'inventory_push' AND status = 'queued') THEN
    RAISE EXCEPTION 'FAIL: restock did not queue an inventory push';
  END IF;
  IF (SELECT count(*) FROM public.stock_ledger WHERE reference_id = 'a6000000-0000-4000-8000-000000000001' AND movement_type = 'return') <> 3 THEN
    RAISE EXCEPTION 'FAIL: RTO ledger rows';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Self-ship Amazon order, manual transport status, views
-- ---------------------------------------------------------------------------
SELECT public.t6_as('26000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  u timestamptz := (SELECT updated_at FROM public.orders WHERE id = 'a6000000-0000-4000-8000-000000000008');
BEGIN
  PERFORM public.t6_fails(format('SELECT app.rpc_order_shipping_mode_set(''a6000000-0000-4000-8000-000000000002'', ''self_ship'', %L)', u), 'OM062', 'mode on a manual order', 'route_fixed');
  IF app.rpc_order_shipping_mode_set('a6000000-0000-4000-8000-000000000008', 'self_ship', u) IS NULL THEN RAISE EXCEPTION 'FAIL: mode change'; END IF;
  PERFORM app.rpc_shipment_create(public.t6_ship(8, 'd6000000-0000-4000-8000-000000000001'), 'p6key-ship-8');
  PERFORM app.rpc_shipment_create(public.t6_ship(9, 'd6000000-0000-4000-8000-000000000001'), 'p6key-ship-9');
  PERFORM app.rpc_shipment_record_event(current_setting('t6.s3')::uuid, 'delivered', NULL, NULL, 'p6key-man-dlv');
  IF (SELECT status FROM public.orders WHERE id = 'a6000000-0000-4000-8000-000000000003') <> 'delivered' THEN RAISE EXCEPTION 'FAIL: manual delivery'; END IF;
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_record_event(%L, ''in_transit'', NULL, NULL, ''p6key-mkt-ev'')', current_setting('t6.s1')), 'OM061', 'event after the return closed');
  IF (SELECT rto_count FROM public.v_channel_rto_metrics WHERE channel = 'shopify') <> 1 THEN RAISE EXCEPTION 'FAIL: RTO metric'; END IF;
  IF (SELECT count(*) FROM public.v_freight_variances) < 3 THEN RAISE EXCEPTION 'FAIL: freight view for ops'; END IF;
  PERFORM public.t6_fails('SELECT app.rpc_courier_disconnect(''d6000000-0000-4000-8000-000000000001'')', 'OM060', 'disconnect with bookings in flight', 'jobs_in_progress');
  PERFORM app.rpc_courier_disconnect('d6000000-0000-4000-8000-000000000003');
END $$;
RESET ROLE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.courier_connections WHERE id = 'd6000000-0000-4000-8000-000000000003' AND (credentials_ciphertext IS NOT NULL OR credentials_preview <> '{}')) THEN
    RAISE EXCEPTION 'FAIL: disconnect kept the keys';
  END IF;
END $$;

SELECT public.t6_none();
SET LOCAL ROLE sync_worker;
SELECT public.t6_work();
RESET ROLE;
SELECT public.t6_as('26000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
SELECT public.t6_fails('SELECT app.rpc_courier_disconnect(''d6000000-0000-4000-8000-000000000001'')', 'OM060', 'disconnect with parcels still moving', 'shipments_open');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Viewer, sales rep, other tenant
-- ---------------------------------------------------------------------------
SELECT public.t6_as('26000000-0000-4000-8000-000000000005');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  IF (SELECT count(*) FROM public.shipments) < 5 THEN RAISE EXCEPTION 'FAIL: viewer sees no shipments'; END IF;
  IF (SELECT count(*) FROM public.courier_connections) + (SELECT count(*) FROM public.freight_reconciliation) + (SELECT count(*) FROM public.v_freight_variances) <> 0 THEN
    RAISE EXCEPTION 'FAIL: viewer sees couriers or freight';
  END IF;
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-viewer'')', public.t6_ship(4, 'd6000000-0000-4000-8000-000000000001')), '42501', 'viewer books');
  PERFORM public.t6_fails('SELECT app.rpc_rto_receive(''{}'', ''p6key-rto-viewer'')', '42501', 'viewer receives stock');
END $$;
RESET ROLE;
SELECT public.t6_as('26000000-0000-4000-8000-000000000004');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  IF (SELECT string_agg(order_id::text, ',') FROM public.shipments) <> 'a6000000-0000-4000-8000-000000000009' THEN RAISE EXCEPTION 'FAIL: rep sees other shipments'; END IF;
  IF (SELECT count(DISTINCT shipment_id) FROM public.shipment_boxes) <> 1 OR EXISTS (SELECT 1 FROM public.ndr_cases) THEN RAISE EXCEPTION 'FAIL: rep sees other shipment details'; END IF;
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-ship-rep'')', public.t6_ship(4, 'd6000000-0000-4000-8000-000000000001')), '42501', 'rep books');
END $$;
RESET ROLE;
SELECT public.t6_as('26000000-0000-4000-8000-000000000006', '16000000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  IF (SELECT count(*) FROM public.shipments) + (SELECT count(*) FROM public.tracking_events) + (SELECT count(*) FROM public.ndr_cases)
     + (SELECT count(*) FROM public.pickup_manifests) + (SELECT count(*) FROM public.rto_receipts) + (SELECT count(*) FROM public.shipping_rules) <> 0 THEN
    RAISE EXCEPTION 'FAIL: cross-tenant logistics rows visible';
  END IF;
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_cancel(%L, now(), ''x'', ''p6key-b-cancel'')', current_setting('t6.s1')), 'OM002', 'cancel in another tenant');
  PERFORM public.t6_fails(format('SELECT app.rpc_rto_receive(%L, ''p6key-b-rto'')', jsonb_build_object('awb', current_setting('t6.awb'), 'items', '[]'::jsonb)), 'OM002', 'receive another tenant''s parcel');
  PERFORM public.t6_fails(format('SELECT app.rpc_shipment_create(%L, ''p6key-b-ship'')', public.t6_ship(4, 'd6000000-0000-4000-8000-00000000000b')), 'OM002', 'ship another tenant''s order');
END $$;
RESET ROLE;

-- A finished journey's link expires after 90 days, even if the row is touched later.
SELECT public.t6_none();
SELECT set_config('t6.awb3', (SELECT awb FROM public.shipments WHERE id = current_setting('t6.s3')::uuid), true);
SET LOCAL ROLE audit_writer;
DO $$ BEGIN
  IF app.public_tracking_get('p6-test-a', current_setting('t6.awb3'))->>'status' IS DISTINCT FROM 'delivered' THEN RAISE EXCEPTION 'FAIL: recent delivery not public'; END IF;
  IF app.public_tracking_get('p6-test-a', current_setting('t6.awb3'))->>'carrier' IS NOT NULL THEN RAISE EXCEPTION 'FAIL: free-text transporter is public'; END IF;
END $$;
RESET ROLE;
SET LOCAL session_replication_role = replica;
UPDATE public.shipments SET delivered_at = now() - interval '91 days', updated_at = now() WHERE id = current_setting('t6.s3')::uuid;
SET LOCAL session_replication_role = origin;
SET LOCAL ROLE audit_writer;
DO $$ BEGIN
  IF app.public_tracking_get('p6-test-a', current_setting('t6.awb3')) IS NOT NULL THEN RAISE EXCEPTION 'FAIL: expired link still resolves'; END IF;
END $$;
RESET ROLE;

SELECT ok(true, 'Phase 6 courier, dispatch, tracking, NDR and RTO checks passed');
SELECT * FROM finish();
ROLLBACK;
