-- Phase 8 Part 1: procurement (RLS, soft delete, PO lifecycle, atomic receiving, WAC / FIFO, combo fan-out),
-- supplier payments, settlements, freight / COD, risk alerts, super-admin RPCs, plan downgrade, impersonation.
-- Same convention as phase 5a+: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` at the end.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, tier_rank, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers, prices_minor) VALUES
  ('c8000000-0000-4000-8000-000000000001', 'p8-small', 'P8 Small', false, 1, 2, 5, 20, 5, 500, 2, '{"INR": 100000, "USD": 2000}'),
  ('c8000000-0000-4000-8000-000000000002', 'p8-big', 'P8 Big', false, 2, 500, 5, 20, 5, 500, 2, '{"INR": 500000, "USD": 9000}');
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode, onboarding_completed_at) VALUES
  ('18000000-0000-4000-8000-00000000000a', 'p8-test-a', 'P8 Test A', 'IN', 'INR', true, now()),
  ('18000000-0000-4000-8000-00000000000b', 'p8-test-b', 'P8 Test B', 'IN', 'INR', false, now());
INSERT INTO public.subscriptions (tenant_id, plan_id, status, billing_provider) VALUES
  ('18000000-0000-4000-8000-00000000000a', 'c8000000-0000-4000-8000-000000000002', 'active', 'razorpay'),
  ('18000000-0000-4000-8000-00000000000b', 'c8000000-0000-4000-8000-000000000002', 'active', 'sandbox');
INSERT INTO public.users (id, email) VALUES
  ('28000000-0000-4000-8000-000000000001', 'admin@p8.test'), ('28000000-0000-4000-8000-000000000002', 'ops@p8.test'),
  ('28000000-0000-4000-8000-000000000003', 'wh@p8.test'), ('28000000-0000-4000-8000-000000000004', 'rep@p8.test'),
  ('28000000-0000-4000-8000-000000000005', 'viewer@p8.test'), ('28000000-0000-4000-8000-000000000006', 'adminb@p8.test'),
  ('28000000-0000-4000-8000-000000000009', 'root@p8.test'), ('28000000-0000-4000-8000-00000000000a', 'root2@p8.test');
INSERT INTO public.platform_admins (user_id) VALUES ('28000000-0000-4000-8000-000000000009'), ('28000000-0000-4000-8000-00000000000a');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('18000000-0000-4000-8000-00000000000a', '28000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('18000000-0000-4000-8000-00000000000a', '28000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('18000000-0000-4000-8000-00000000000a', '28000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('18000000-0000-4000-8000-00000000000a', '28000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('18000000-0000-4000-8000-00000000000a', '28000000-0000-4000-8000-000000000005', 'viewer'),
  ('18000000-0000-4000-8000-00000000000b', '28000000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('38000000-0000-4000-8000-000000000001', '18000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('38000000-0000-4000-8000-00000000000b', '18000000-0000-4000-8000-00000000000b', 'WB', 'WH B');
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, is_bundle, track_inventory) VALUES
  ('48000000-0000-4000-8000-000000000001', '18000000-0000-4000-8000-00000000000a', 'P8-A', 'Item A', 40, 100, false, true),
  ('48000000-0000-4000-8000-000000000002', '18000000-0000-4000-8000-00000000000a', 'P8-B', 'Item B', 20, 50, false, true),
  ('48000000-0000-4000-8000-000000000003', '18000000-0000-4000-8000-00000000000a', 'P8-NEW', 'Item New', NULL, 300, false, true),
  ('48000000-0000-4000-8000-000000000011', '18000000-0000-4000-8000-00000000000a', 'P8-KIT', 'Combo', NULL, 140, true, false),
  ('48000000-0000-4000-8000-00000000000b', '18000000-0000-4000-8000-00000000000b', 'P8-X', 'Product X', 10, 20, false, true);
INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) VALUES
  ('18000000-0000-4000-8000-00000000000a', '48000000-0000-4000-8000-000000000011', '48000000-0000-4000-8000-000000000001', 1),
  ('18000000-0000-4000-8000-00000000000a', '48000000-0000-4000-8000-000000000011', '48000000-0000-4000-8000-000000000002', 1);
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key, created_at) VALUES
  ('18000000-0000-4000-8000-00000000000a', '38000000-0000-4000-8000-000000000001', '48000000-0000-4000-8000-000000000001', 'available', 10, 0, 'opening', 'p8-seed-1', now()),
  ('18000000-0000-4000-8000-00000000000a', '38000000-0000-4000-8000-000000000001', '48000000-0000-4000-8000-000000000002', 'available', 50, 0, 'opening', 'p8-seed-2', now() - interval '90 days');
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('78000000-0000-4000-8000-000000000001', '18000000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', ARRAY['38000000-0000-4000-8000-000000000001']::uuid[]);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('88000000-0000-4000-8000-000000000001', '18000000-0000-4000-8000-00000000000a', '48000000-0000-4000-8000-000000000001', '78000000-0000-4000-8000-000000000001', 'X-A'),
  ('88000000-0000-4000-8000-000000000011', '18000000-0000-4000-8000-00000000000a', '48000000-0000-4000-8000-000000000011', '78000000-0000-4000-8000-000000000001', 'X-KIT');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('98000000-0000-4000-8000-000000000001', '18000000-0000-4000-8000-00000000000a', '78000000-0000-4000-8000-000000000001', '88000000-0000-4000-8000-000000000001', '48000000-0000-4000-8000-000000000001', 'live'),
  ('98000000-0000-4000-8000-000000000011', '18000000-0000-4000-8000-00000000000a', '78000000-0000-4000-8000-000000000001', '88000000-0000-4000-8000-000000000011', '48000000-0000-4000-8000-000000000011', 'live');
INSERT INTO public.orders (id, tenant_id, channel, currency, external_order_id, subtotal, grand_total, status) VALUES
  ('58000000-0000-4000-8000-000000000001', '18000000-0000-4000-8000-00000000000a', 'shopify', 'INR', 'EXT-1', 1000, 1000, 'delivered');
INSERT INTO public.shipments (id, tenant_id, route, provider, awb, carrier) VALUES
  ('68000000-0000-4000-8000-000000000001', '18000000-0000-4000-8000-00000000000a', 'marketplace', 'delhivery', 'P8AWB1', 'Delhivery'),
  ('68000000-0000-4000-8000-000000000002', '18000000-0000-4000-8000-00000000000a', 'marketplace', 'delhivery', 'P8AWB2', 'Delhivery');
INSERT INTO public.freight_reconciliation (tenant_id, shipment_id, currency, expected_amount, quoted_weight_kg, cod_expected_amount, status) VALUES
  ('18000000-0000-4000-8000-00000000000a', '68000000-0000-4000-8000-000000000001', 'INR', 100, 1, 500, 'quoted'),
  ('18000000-0000-4000-8000-00000000000a', '68000000-0000-4000-8000-000000000002', 'INR', 100, 1, 0, 'quoted');
INSERT INTO public.b2b_accounts (id, tenant_id, name) VALUES ('a8000000-0000-4000-8000-000000000001', '18000000-0000-4000-8000-00000000000a', 'Late Payer');
INSERT INTO public.invoices (tenant_id, invoice_number, currency, invoice_type, status, b2b_account_id, subtotal, grand_total, issued_at, due_date) VALUES
  ('18000000-0000-4000-8000-00000000000a', 'P8-INV-1', 'INR', 'tax_invoice', 'issued', 'a8000000-0000-4000-8000-000000000001', 900, 900, now(), (now() AT TIME ZONE 'UTC')::date - 12);
INSERT INTO public.sync_jobs (id, tenant_id, channel_connection_id, job_type, status, idempotency_key, last_error_code) VALUES
  ('b8000000-0000-4000-8000-000000000001', '18000000-0000-4000-8000-00000000000a', '78000000-0000-4000-8000-000000000001', 'connection_test', 'dead', 'p8-job-dead-1', 'timeout');
DELETE FROM public.sync_jobs WHERE tenant_id = '18000000-0000-4000-8000-00000000000a' AND job_type = 'inventory_push';

-- The ledger stamps created_at itself: age the P8-B opening row for the dead-stock check.
SET LOCAL session_replication_role = replica;
UPDATE public.stock_ledger SET created_at = now() - interval '90 days' WHERE idempotency_key = 'p8-seed-2';
SET LOCAL session_replication_role = origin;

GRANT app_login TO postgres;
CREATE FUNCTION public.t8_as(p_user uuid, p_tenant uuid DEFAULT '18000000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM set_config('app.platform_sig', '', true);
  PERFORM app.set_request_context(p_user, p_tenant);
END $$;
CREATE FUNCTION public.t8_root(p_user uuid DEFAULT '28000000-0000-4000-8000-000000000009') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM set_config('app.ctx_sig', '', true);
  PERFORM app.set_platform_context(p_user, 'd8000000-0000-4000-8000-000000000001');
END $$;
CREATE FUNCTION public.t8_imp(p_hash text, p_auth uuid DEFAULT 'd8000000-0000-4000-8000-000000000001', p_tenant uuid DEFAULT '18000000-0000-4000-8000-00000000000a',
                              p_user uuid DEFAULT '28000000-0000-4000-8000-000000000009') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM set_config('app.platform_sig', '', true);
  PERFORM set_config('app.ctx_sig', '', true);
  PERFORM app.set_impersonation_context(p_user, p_auth, p_tenant, p_hash);
END $$;
CREATE FUNCTION public.t8_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_state text; v_detail text; v_msg text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_detail = PG_EXCEPTION_DETAIL, v_msg = MESSAGE_TEXT;
  END;
  IF v_state IS DISTINCT FROM p_state OR (p_detail IS NOT NULL AND v_detail IS DISTINCT FROM p_detail) THEN
    RAISE EXCEPTION 'FAIL: % (wanted % %, got % % %)', p_what, p_state, p_detail, v_state, v_detail, v_msg;
  END IF;
END $$;
CREATE FUNCTION public.t8_eq(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
-- Owner readers, usable under any session role.
CREATE FUNCTION public.t8_cost(p uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT cost_price::text FROM public.products WHERE id = p $$;
CREATE FUNCTION public.t8_bal(p uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT coalesce(sum(available), 0)::numeric(14, 4)::text FROM public.stock_balances WHERE product_id = p $$;
CREATE FUNCTION public.t8_po(p_col text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE v text;
BEGIN
  EXECUTE format('SELECT %I::text FROM public.purchase_orders WHERE tenant_id = ''18000000-0000-4000-8000-00000000000a'' ORDER BY created_at, po_number LIMIT 1', p_col) INTO v;
  RETURN v;
END $$;
CREATE FUNCTION public.t8_item(p_product uuid) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $$ SELECT id FROM public.purchase_order_items WHERE product_id = p_product ORDER BY created_at LIMIT 1 $$;

-- ---------------------------------------------------------------------------
-- A. Suppliers and purchase orders: RBAC, isolation, optimistic locking, bundles
-- ---------------------------------------------------------------------------
SELECT public.t8_as('28000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb; v_sup uuid; v_doc jsonb; v_po uuid; v_at timestamptz;
BEGIN
  v := app.rpc_supplier_save('{"name": "Acme Mills", "currency": "USD", "contact": {"email": "a@acme.test"}, "tax_id": "US-99", "payment_terms_days": 45, "lead_time_days": 10,
        "products": [{"product_id": "48000000-0000-4000-8000-000000000001", "default_price": "1.0000"}]}', NULL, NULL);
  v_sup := (v->>'supplier_id')::uuid;
  PERFORM public.t8_fails('SELECT app.rpc_supplier_save(''{"name": "ACME mills", "currency": "USD"}'', NULL, NULL)', '23505', 'duplicate live supplier name');
  PERFORM public.t8_fails('SELECT app.rpc_supplier_save(''{"name": "S2", "currency": "USD", "products": [{"product_id": "48000000-0000-4000-8000-00000000000b"}]}'', NULL, NULL)', 'OM002', 'foreign product on a supplier');
  PERFORM public.t8_fails('SELECT app.rpc_supplier_save(''{"name": "S2", "currency": "USD", "products": [{"product_id": "48000000-0000-4000-8000-000000000011"}]}'', NULL, NULL)', 'OM022', 'combo supplied');
  PERFORM public.t8_fails('INSERT INTO public.suppliers (tenant_id, name, currency) VALUES (''18000000-0000-4000-8000-00000000000a'', ''raw'', ''INR'')', '42501', 'raw supplier insert');
  v_doc := jsonb_build_object('supplier_id', v_sup, 'warehouse_id', '38000000-0000-4000-8000-000000000001', 'currency', 'USD', 'exchange_rate', '80', 'shipping_total', '2.00',
    'lines', '[{"product_id": "48000000-0000-4000-8000-000000000001", "quantity": "10", "unit_price": "1.00", "tax_rate": "10"},
               {"product_id": "48000000-0000-4000-8000-000000000003", "quantity": "5", "unit_price": "2.00", "tax_rate": "10"}]'::jsonb);
  v := app.rpc_po_save(v_doc, NULL, NULL, 'p8-po-key-1');
  v_po := (v->>'purchase_order_id')::uuid;
  PERFORM public.t8_eq(v->>'po_number', 'PO-000001', 'first PO number');
  PERFORM public.t8_eq(v->>'total', '24.0000', 'PO total');
  PERFORM public.t8_eq(app.rpc_po_save(v_doc, NULL, NULL, 'p8-po-key-1')->>'purchase_order_id', v_po::text, 'PO create replay');
  PERFORM public.t8_eq((SELECT string_agg(landed_unit_cost_base::text, ',' ORDER BY line_no) FROM public.purchase_order_items WHERE purchase_order_id = v_po), '88.0000,176.0000', 'landed cost');
  PERFORM public.t8_eq((SELECT base_total::text FROM public.purchase_orders WHERE id = v_po), '1920.0000', 'base total');
  PERFORM public.t8_fails(format('SELECT app.rpc_po_save(%L, NULL, NULL, ''p8-po-key-2'')', jsonb_set(v_doc, '{lines,0,product_id}', '"48000000-0000-4000-8000-000000000011"')), 'OM022', 'combo on a PO', 'P8-KIT');
  PERFORM public.t8_fails(format('SELECT app.rpc_po_save(%L, NULL, NULL, ''p8-po-key-3'')', jsonb_set(v_doc, '{warehouse_id}', '"38000000-0000-4000-8000-00000000000b"')), 'OM002', 'foreign warehouse');
  SELECT updated_at INTO v_at FROM public.purchase_orders WHERE id = v_po;
  PERFORM public.t8_fails(format('SELECT app.rpc_po_save(%L, %L, %L, NULL)', v_doc, v_po, v_at - interval '1 second'), 'OM041', 'stale PO edit');
  PERFORM public.t8_fails(format('SELECT app.rpc_po_receive(%L, ''[{"item_id": "%s", "quantity": "1"}]'', NULL, NULL, NULL, ''p8-rcv-draft'')', v_po, public.t8_item('48000000-0000-4000-8000-000000000001')), 'OM080', 'receive a draft', 'draft');
  PERFORM app.rpc_po_transition(v_po, 'send', NULL, v_at);
  SELECT updated_at INTO v_at FROM public.purchase_orders WHERE id = v_po;
  PERFORM public.t8_fails(format('SELECT app.rpc_po_transition(%L, ''send'', NULL, %L)', v_po, v_at), 'OM080', 'send twice');
  PERFORM public.t8_eq((SELECT (due_date - (sent_at AT TIME ZONE 'UTC')::date)::text FROM public.purchase_orders WHERE id = v_po), '45', 'due date from terms');
  SELECT updated_at INTO v_at FROM public.suppliers WHERE id = v_sup;
  PERFORM public.t8_fails(format('SELECT app.rpc_supplier_delete(%L, %L)', v_sup, v_at), 'OM086', 'delete supplier with open PO');
  -- A supplier without open orders is soft deleted and its name becomes reusable.
  v := app.rpc_supplier_save('{"name": "Gone Ltd", "currency": "INR"}', NULL, NULL);
  SELECT updated_at INTO v_at FROM public.suppliers WHERE id = (v->>'supplier_id')::uuid;
  PERFORM app.rpc_supplier_delete((v->>'supplier_id')::uuid, v_at);
  IF (SELECT deleted_at FROM public.suppliers WHERE id = (v->>'supplier_id')::uuid) IS NULL THEN RAISE EXCEPTION 'FAIL: supplier not soft deleted'; END IF;
  PERFORM app.rpc_supplier_save('{"name": "Gone Ltd", "currency": "INR"}', NULL, NULL);
END $$;
RESET ROLE;

DO $$
DECLARE
  u text;
BEGIN
  FOREACH u IN ARRAY ARRAY['3', '4', '5'] LOOP
    PERFORM public.t8_as(('28000000-0000-4000-8000-00000000000' || u)::uuid);
    SET LOCAL ROLE app_runtime;
    IF EXISTS (SELECT 1 FROM public.suppliers) OR EXISTS (SELECT 1 FROM public.purchase_orders) OR EXISTS (SELECT 1 FROM public.purchase_order_items) THEN
      RAISE EXCEPTION 'FAIL: user % reads procurement prices', u;
    END IF;
    PERFORM public.t8_fails('SELECT app.rpc_supplier_save(''{"name": "No", "currency": "INR"}'', NULL, NULL)', '42501', 'supplier save by role ' || u);
    PERFORM public.t8_fails('SELECT app.inventory_valuation(NULL, 10, 0)', '42501', 'valuation by role ' || u);
    RESET ROLE;
  END LOOP;
  FOREACH u IN ARRAY ARRAY['4', '5'] LOOP
    PERFORM public.t8_as(('28000000-0000-4000-8000-00000000000' || u)::uuid);
    SET LOCAL ROLE app_runtime;
    PERFORM public.t8_fails('SELECT * FROM app.po_receiving_list(NULL, 10, 0)', '42501', 'receiving list by role ' || u);
    RESET ROLE;
  END LOOP;
  PERFORM public.t8_as('28000000-0000-4000-8000-000000000006', '18000000-0000-4000-8000-00000000000b');
  SET LOCAL ROLE app_runtime;
  IF EXISTS (SELECT 1 FROM public.suppliers) OR EXISTS (SELECT 1 FROM public.purchase_orders) THEN RAISE EXCEPTION 'FAIL: cross-tenant read'; END IF;
  PERFORM public.t8_fails(format('SELECT app.rpc_po_receive(%L, ''[{"item_id": "%s", "quantity": "1"}]'', NULL, NULL, NULL, ''p8-rcv-foreign'')', public.t8_po('id'), public.t8_item('48000000-0000-4000-8000-000000000001')), 'OM002', 'receive a foreign PO');
  RESET ROLE;
END $$;

-- ---------------------------------------------------------------------------
-- B. Goods receiving by cost-blind warehouse staff: WAC, partial, over-receive, replay, fan-out
-- ---------------------------------------------------------------------------
SELECT public.t8_as('28000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  A constant uuid := '48000000-0000-4000-8000-000000000001';
  N constant uuid := '48000000-0000-4000-8000-000000000003';
  v jsonb; v_all text; v_lines jsonb;
BEGIN
  v_all := (SELECT jsonb_agg(l)::text FROM app.po_receiving_list(NULL, 10, 0) l) || app.po_receiving_detail(public.t8_po('id')::uuid)::text;
  v_lines := jsonb_build_array(jsonb_build_object('item_id', public.t8_item(A), 'quantity', '4'));
  v := app.rpc_po_receive(public.t8_po('id')::uuid, v_lines, NULL, 'GRN-1', NULL, 'p8-rcv-1');
  v_all := v_all || v::text;
  IF v_all ~* '(price|cost|total"|currency|amount|landed)' AND regexp_replace(v_all, 'received_total', '', 'g') ~* '(price|cost|total"|currency|amount|landed)' THEN
    RAISE EXCEPTION 'FAIL: receiving payload leaks money fields: %', v_all;
  END IF;
  PERFORM public.t8_eq(v->>'status', 'partially_received', 'partial receipt status');
  PERFORM public.t8_eq(public.t8_cost(A), '53.7143', 'WAC after the first receipt');
  PERFORM public.t8_eq(public.t8_bal(A), '14.0000', 'available after the first receipt');
  PERFORM public.t8_eq(public.t8_po('received_total'), '4.8000', 'received value');
  v := app.rpc_po_receive(public.t8_po('id')::uuid, v_lines, NULL, 'GRN-1', NULL, 'p8-rcv-1');
  PERFORM public.t8_eq(v->>'replayed', 'true', 'receipt replay');
  PERFORM public.t8_eq(public.t8_bal(A), '14.0000', 'replay moves no stock');
  PERFORM public.t8_fails(format('SELECT app.rpc_po_receive(%L, ''[{"item_id": "%s", "quantity": "7"}]'', NULL, NULL, NULL, ''p8-rcv-over'')', public.t8_po('id'), public.t8_item(A)), 'OM081', 'over-receive');
  PERFORM public.t8_fails(format('SELECT app.rpc_po_receive(%L, ''[{"item_id": "%s", "quantity": "-1"}]'', NULL, NULL, NULL, ''p8-rcv-neg1'')', public.t8_po('id'), public.t8_item(A)), '22023', 'negative receipt');
  PERFORM public.t8_fails(format('SELECT app.rpc_po_receive(%L, ''[{"item_id": "%s", "quantity": "1"}]'', ''38000000-0000-4000-8000-00000000000b'', NULL, NULL, ''p8-rcv-wh'')', public.t8_po('id'), public.t8_item(A)), 'OM002', 'receive into a foreign warehouse');
  PERFORM public.t8_eq(public.t8_cost(A), '53.7143', 'failed receipts leave the cost alone');
  v := app.rpc_po_receive(public.t8_po('id')::uuid, jsonb_build_array(jsonb_build_object('item_id', public.t8_item(A), 'quantity', '6'), jsonb_build_object('item_id', public.t8_item(N), 'quantity', '5')), NULL, NULL, NULL, 'p8-rcv-2');
  PERFORM public.t8_eq(v->>'status', 'completed', 'full receipt status');
  PERFORM public.t8_eq(public.t8_cost(A), '64.0000', 'WAC after the second receipt');
  PERFORM public.t8_eq(public.t8_cost(N), '176.0000', 'first-time stock takes the landed cost');
  PERFORM public.t8_eq(public.t8_po('received_total'), '24.0000', 'fully received value');
  -- Staff can receive, not edit the catalog or its cost.
  UPDATE public.products SET cost_price = 1 WHERE id = A;  -- RLS hides the row from the update
  PERFORM public.t8_eq(public.t8_cost(A), '64.0000', 'warehouse staff edits a cost');
  IF EXISTS (SELECT 1 FROM public.purchase_receipt_items) OR EXISTS (SELECT 1 FROM public.v_sku_profitability) THEN RAISE EXCEPTION 'FAIL: staff reads cost layers'; END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
  PERFORM public.t8_eq((SELECT string_agg(l.product_id::text, ',' ORDER BY l.product_id) FROM public.sync_jobs j JOIN public.channel_listings l ON l.id = j.listing_id
    WHERE j.tenant_id = '18000000-0000-4000-8000-00000000000a' AND j.job_type = 'inventory_push' AND j.status = 'queued'),
    '48000000-0000-4000-8000-000000000001,48000000-0000-4000-8000-000000000011', 'push for the SKU and its combo');
  PERFORM public.t8_eq((SELECT count(*)::text FROM public.stock_ledger WHERE movement_type = 'purchase_receipt' AND tenant_id = '18000000-0000-4000-8000-00000000000a'), '3', 'ledger legs');
  PERFORM public.t8_fails('UPDATE public.purchase_receipt_items SET new_cost = 1', '42501', 'cost layers are immutable');
END $$;

-- ---------------------------------------------------------------------------
-- C. Valuation, supplier payments, settlements, freight
-- ---------------------------------------------------------------------------
SELECT public.t8_as('28000000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb; v_pay jsonb; v_id uuid; v_at timestamptz; v_doc jsonb;
BEGIN
  v := app.inventory_valuation('P8-A', 10, 0);
  PERFORM public.t8_eq(v#>>'{rows,0,wac_value}', '1280.0000', 'WAC value');
  PERFORM public.t8_eq(v#>>'{rows,0,fifo_value}', '1280.0000', 'FIFO value (10 at 88, 10 at the opening 40)');

  v_pay := jsonb_build_object('purchase_order_id', public.t8_po('id'), 'amount', '10.00', 'method', 'bank_transfer', 'paid_at', current_date);
  v := app.rpc_supplier_payment(v_pay, 'p8-pay-key-1');
  PERFORM public.t8_eq(v->>'balance_due', '14.0000', 'balance after payment');
  PERFORM public.t8_eq(app.rpc_supplier_payment(v_pay, 'p8-pay-key-1')->>'replayed', 'true', 'payment replay');
  PERFORM public.t8_eq(public.t8_po('amount_paid'), '10.0000', 'paid once');
  PERFORM public.t8_fails(format('SELECT app.rpc_supplier_payment(%L, ''p8-pay-key-2'')', jsonb_set(v_pay, '{amount}', '"14.01"')), 'OM044', 'overpayment');
  PERFORM app.rpc_supplier_payment_void((v->>'payment_id')::uuid, 'typed twice');
  PERFORM public.t8_eq(public.t8_po('amount_paid'), '0.0000', 'void restores the balance');
  PERFORM public.t8_fails(format('SELECT app.rpc_supplier_payment_void(%L, ''again'')', v->>'payment_id'), 'OM043', 'void twice');

  -- 1000 - 150 - 20 - 50 - 0 - 10 = 770; EXT-2 is unknown, commission is 30 above the agreed 120.
  v_doc := '{"channel": "shopify", "settlement_ref": "SET-1", "period_start": "2026-01-01", "period_end": "2026-01-15", "currency": "INR", "source": "sandbox", "actual_payout": "700.00",
    "lines": [{"line_type": "sale", "external_order_id": "EXT-1", "gross_amount": "1000", "commission": "150", "platform_fee": "20", "shipping_charge": "50", "tax_withheld": "10", "expected_commission": "120"},
              {"line_type": "rto", "external_order_id": "EXT-2", "return_deduction": "40"}]}';
  v := app.rpc_settlement_import(v_doc, 'p8-set-key-1');
  PERFORM public.t8_eq(v->>'expected_payout', '730.0000', 'expected payout');
  PERFORM public.t8_eq(v->>'payout_variance', '-30.0000', 'payout variance');
  PERFORM public.t8_eq(v->>'commission_variance', '30.0000', 'commission variance');
  PERFORM public.t8_eq(v->>'flagged_count', '2', 'flagged lines');
  PERFORM public.t8_fails(format('SELECT app.rpc_settlement_import(%L, ''p8-set-key-2'')', v_doc), '23505', 'settlement imported twice');
  v_id := (v->>'settlement_id')::uuid;
  SELECT updated_at INTO v_at FROM public.marketplace_settlements WHERE id = v_id;
  PERFORM public.t8_fails(format('SELECT app.rpc_settlement_review(%L, ''reconciled'', NULL, NULL, %L)', v_id, v_at), '22023', 'closing a variance needs a note', 'note');
  PERFORM public.t8_eq(app.rpc_settlement_review(v_id, 'reconciled', '730.00', 'second deposit found', v_at)->>'payout_variance', '0.0000', 'reviewed variance');

  v := app.rpc_freight_record('[{"awb": "P8AWB1", "billed_amount": "140", "billed_weight_kg": "2", "cod_remitted_amount": "200", "cod_remitted_at": "2026-01-10"},
                                {"awb": "P8AWB2", "billed_amount": "95", "billed_weight_kg": "1"}]', 'csv', 'p8-frt-key-1');
  PERFORM public.t8_eq(v->>'discrepancies', '1', 'one overcharged parcel');
  PERFORM public.t8_eq((SELECT string_agg(status || ':' || variance::numeric(14,2) || ':' || weight_variance_kg::numeric(14,2) || ':' || cod_remittance_status, ',' ORDER BY variance DESC)
    FROM public.freight_reconciliation), 'open:40.00:1.00:partial,resolved:-5.00:0.00:not_applicable', 'freight variances');
  PERFORM public.t8_fails('SELECT app.rpc_freight_record(''[{"awb": "P8AWB1", "cod_remitted_amount": "501"}]'', ''manual'', ''p8-frt-key-2'')', 'OM087', 'more COD than collected');
  PERFORM public.t8_fails('SELECT app.rpc_freight_record(''[{"awb": "NOPE", "billed_amount": "1"}]'', ''csv'', ''p8-frt-key-3'')', 'OM002', 'unknown parcel', 'row_1');
  SELECT id, updated_at INTO v_id, v_at FROM public.freight_reconciliation WHERE status = 'open';
  PERFORM public.t8_fails(format('SELECT app.rpc_freight_review(%L, ''dispute'', NULL, NULL, NULL, %L)', v_id, v_at), '22023', 'dispute needs a reason', 'note');
  PERFORM app.rpc_freight_review(v_id, 'dispute', NULL, NULL, 'Weighed 1 kg on our scale', v_at);
  SELECT updated_at INTO v_at FROM public.freight_reconciliation WHERE id = v_id;
  PERFORM public.t8_eq(app.rpc_freight_review(v_id, 'resolve', 'credited', '40', NULL, v_at)->>'status', 'resolved', 'credited dispute');
  -- Aligned read-only views.
  PERFORM public.t8_eq((SELECT days_overdue::text FROM public.v_b2b_receivables_aging), '12', 'AR ageing');
  PERFORM public.t8_eq((SELECT count(*)::text FROM public.v_freight_variances), '2', 'freight view');

  -- Risk scan: P8-B unsold for 90 days, P8-A has one supplier, one overdue account; a rescan raises nothing.
  v := app.rpc_risk_scan();
  PERFORM public.t8_eq((v - 'raised')::text, '{"dead_stock_skus": 1, "weight_carriers": 0, "overdue_accounts": 1, "failing_connections": 0, "single_supplier_skus": 1}', 'risk findings');
  PERFORM public.t8_eq(v->>'raised', '3', 'risk alerts raised');
  PERFORM public.t8_eq(app.rpc_risk_scan()->>'raised', '0', 'risk alerts deduplicated');
END $$;
RESET ROLE;
DO $$
BEGIN
  PERFORM public.t8_as('28000000-0000-4000-8000-000000000006', '18000000-0000-4000-8000-00000000000b');
  SET LOCAL ROLE app_runtime;
  PERFORM public.t8_fails('SELECT app.rpc_settlement_import(''{"channel": "shopify", "source": "sandbox", "lines": [{}]}'', ''p8-set-sbx'')', 'OM072', 'sandbox settlement outside sandbox mode');
  IF EXISTS (SELECT 1 FROM public.marketplace_settlements) OR EXISTS (SELECT 1 FROM public.freight_reconciliation) THEN RAISE EXCEPTION 'FAIL: cross-tenant reconciliation read'; END IF;
  RESET ROLE;
END $$;

-- ---------------------------------------------------------------------------
-- D. Super-admin control plane
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  f text;
BEGIN
  -- A tenant admin (also with the app_login role and a tenant context) is refused by every function.
  PERFORM public.t8_as('28000000-0000-4000-8000-000000000001');
  FOREACH f IN ARRAY ARRAY['rpc_admin_kpis()', 'rpc_admin_tenants(NULL, NULL, NULL, 10, 0)', 'rpc_admin_tenant_detail(''18000000-0000-4000-8000-00000000000a'')',
    'rpc_admin_plan_change(''18000000-0000-4000-8000-00000000000a'', ''p8-small'', ''because I can'', true)',
    'rpc_admin_quota_override_set(''18000000-0000-4000-8000-00000000000a'', ''skus'', ''set'', NULL, ''because I can'')',
    'rpc_admin_tenant_suspend(''18000000-0000-4000-8000-00000000000b'', true, ''because I can'')',
    'rpc_admin_feature_flag_set(NULL, ''some_flag'', false, ''because I can'')', 'rpc_admin_feature_flags()', 'rpc_admin_failures(''sync_job'', NULL, 10, 0)',
    'rpc_admin_requeue(''sync_job'', ''b8000000-0000-4000-8000-000000000001'', ''because I can'')', 'rpc_admin_usage(10, 0)', 'rpc_admin_audit_logs(NULL, NULL, 10, 0)',
    'rpc_admin_impersonation_start(''18000000-0000-4000-8000-00000000000b'', ''because I can'', repeat(''a'', 64), 30)', 'rpc_admin_impersonation_stop(''stopped'')',
    'rpc_admin_impersonation_sessions(10, 0)', 'rpc_admin_plans()'] LOOP
    SET LOCAL ROLE app_login;
    PERFORM public.t8_fails('SELECT app.' || f, '42501', 'tenant_admin calls ' || f);
    SET LOCAL ROLE app_runtime;
    PERFORM public.t8_fails('SELECT app.' || f, '42501', 'app_runtime calls ' || f);
    RESET ROLE;
  END LOOP;
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM public.t8_fails('SELECT app.set_platform_context(''28000000-0000-4000-8000-000000000001'', gen_random_uuid())', '42501', 'platform context for a tenant admin');
  -- A forged actor GUC has no valid signature.
  PERFORM set_config('app.platform_actor', '28000000-0000-4000-8000-000000000009', true);
  PERFORM set_config('app.platform_sig', 'forged', true);
  SET LOCAL ROLE app_login;
  PERFORM public.t8_fails('SELECT app.rpc_admin_kpis()', '42501', 'forged platform actor');
  RESET ROLE;
END $$;

SELECT public.t8_as('28000000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
SELECT public.t8_fails('SELECT * FROM app.rpc_change_plan(''p8-small'', ''sandbox'', ''ref-1'')', 'OM019', 'self-service downgrade stays blocked');
RESET ROLE;
SELECT public.t8_root();
SET LOCAL ROLE app_login;
DO $$
DECLARE
  T constant uuid := '18000000-0000-4000-8000-00000000000a';
  v jsonb;
BEGIN
  PERFORM public.t8_eq((SELECT e->>'mrr' FROM jsonb_array_elements(app.rpc_admin_kpis()->'revenue') e WHERE e->>'currency' = 'INR'), '5000.00', 'MRR counts live billing only');
  PERFORM public.t8_eq(app.rpc_admin_tenants('p8-test', NULL, NULL, 10, 0)->>'total_rows', '2', 'tenant search');
  PERFORM public.t8_fails(format('SELECT app.rpc_admin_plan_change(%L, ''p8-small'', ''  '', true)', T), '22023', 'reason is mandatory', 'reason');
  PERFORM public.t8_fails(format('SELECT app.rpc_admin_plan_change(%L, ''p8-small'', ''customer asked'', false)', T), 'OM017', 'usage above the target plan', 'skus');
  v := app.rpc_admin_plan_change(T, 'p8-small', 'customer asked', true);
  PERFORM public.t8_eq(v->>'kind' || ':' || (v->>'provider') || ':' || (v->>'billing_sync_required'), 'downgrade:razorpay:true', 'assisted downgrade');
  PERFORM public.t8_eq(app.rpc_admin_quota_override_set(T, 'skus', 'set', 5, 'migration window')->>'limit', '5', 'override');
  PERFORM public.t8_eq(app.rpc_admin_requeue('sync_job', 'b8000000-0000-4000-8000-000000000001', 'provider is back')->>'status', 'queued', 'requeue');
  PERFORM public.t8_fails('SELECT app.rpc_admin_requeue(''sync_job'', ''b8000000-0000-4000-8000-000000000001'', ''provider is back'')', 'OM033', 'requeue twice');
  PERFORM app.rpc_admin_feature_flag_set(NULL, 'p8_flag', false, 'staged rollout');
  PERFORM app.rpc_admin_tenant_suspend('18000000-0000-4000-8000-00000000000b', true, 'unpaid invoices');
  PERFORM app.rpc_admin_tenant_detail(T);
  PERFORM app.rpc_admin_failures('sync_job', NULL, 10, 0);
  PERFORM app.rpc_admin_failures('webhook', NULL, 10, 0);
  PERFORM app.rpc_admin_failures('notification', NULL, 10, 0);
  PERFORM app.rpc_admin_usage(10, 0);
  PERFORM app.rpc_admin_feature_flags();
  PERFORM public.t8_eq((app.rpc_admin_audit_logs(T, NULL, 10, 0)->>'total_rows'), '3', 'audited platform actions on A');
END $$;
RESET ROLE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.audit_logs WHERE action LIKE 'admin.%' AND (coalesce(metadata->>'reason', '') = '' OR actor_user_id <> '28000000-0000-4000-8000-000000000009')) THEN
    RAISE EXCEPTION 'FAIL: platform action without reason or actor';
  END IF;
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM public.t8_fails('SELECT app.set_request_context(''28000000-0000-4000-8000-000000000006'', ''18000000-0000-4000-8000-00000000000b'')', 'OM082', 'suspended workspace');
  -- The override (5) replaces the plan limit (2): 4 live SKUs + 1 fits, the next one does not. The flag is off.
  PERFORM public.t8_as('28000000-0000-4000-8000-000000000001');
  SET LOCAL ROLE app_runtime;
  IF app.feature_enabled('p8_flag') THEN RAISE EXCEPTION 'FAIL: platform flag ignored'; END IF;
  INSERT INTO public.products (tenant_id, sku, name) VALUES ('18000000-0000-4000-8000-00000000000a', 'P8-Q1', 'Q1');
  PERFORM public.t8_fails('INSERT INTO public.products (tenant_id, sku, name) VALUES (''18000000-0000-4000-8000-00000000000a'', ''P8-Q2'', ''Q2'')', 'OM011', 'quota override limit');
  PERFORM public.t8_fails('INSERT INTO public.platform_overrides (tenant_id, metric_key, reason, set_by) VALUES (''18000000-0000-4000-8000-00000000000a'', ''skus'', ''self made'', ''28000000-0000-4000-8000-000000000001'')', '42501', 'tenant writes its own override');
  RESET ROLE;
END $$;

-- ---------------------------------------------------------------------------
-- E. Audited impersonation
-- ---------------------------------------------------------------------------
SELECT public.t8_root();
SET LOCAL ROLE app_login;
DO $$
DECLARE
  T constant text := '18000000-0000-4000-8000-00000000000a';
BEGIN
  PERFORM public.t8_fails(format('SELECT app.rpc_admin_impersonation_start(%L, '''', repeat(''a'', 64), 30)', T), '22023', 'impersonation needs a reason', 'reason');
  PERFORM public.t8_fails(format('SELECT app.rpc_admin_impersonation_start(%L, ''help them'', repeat(''a'', 64), 61)', T), '22023', 'duration cap');
  PERFORM app.rpc_admin_impersonation_start(T::uuid, 'ticket 4411', repeat('a', 64), 30);
  PERFORM public.t8_fails(format('SELECT app.rpc_admin_impersonation_start(%L, ''nested one'', repeat(''b'', 64), 30)', T), 'OM084', 'nested impersonation');
  PERFORM public.t8_eq(app.rpc_admin_impersonation_stop('expired')::text, '0', 'expired cleanup leaves a live session open');
  PERFORM public.t8_fails(format('SELECT app.rpc_admin_tenant_suspend(%L, true, ''while inside'')', T), 'OM084', 'admin write while impersonating');
  PERFORM app.rpc_admin_kpis();
END $$;
RESET ROLE;
DO $$
DECLARE
  v record;
BEGIN
  PERFORM public.t8_fails('SELECT public.t8_imp(repeat(''b'', 64))', 'OM083', 'unknown session hash');
  PERFORM public.t8_fails('SELECT public.t8_imp(repeat(''a'', 64), gen_random_uuid())', 'OM083', 'hash replayed from another login');
  PERFORM public.t8_fails('SELECT public.t8_imp(repeat(''a'', 64), ''d8000000-0000-4000-8000-000000000001'', ''18000000-0000-4000-8000-00000000000b'')', 'OM083', 'hash used for another workspace');
  PERFORM public.t8_fails('SELECT public.t8_imp(repeat(''a'', 64), ''d8000000-0000-4000-8000-000000000001'', ''18000000-0000-4000-8000-00000000000a'', ''28000000-0000-4000-8000-00000000000a'')', 'OM083', 'hash used by another admin');
  PERFORM public.t8_fails('SELECT public.t8_imp(repeat(''a'', 64), ''d8000000-0000-4000-8000-000000000001'', ''18000000-0000-4000-8000-00000000000a'', ''28000000-0000-4000-8000-000000000001'')', '42501', 'hash used by a tenant admin');
  PERFORM public.t8_imp(repeat('a', 64));
  SET LOCAL ROLE app_runtime;
  IF app.current_tenant_id() <> '18000000-0000-4000-8000-00000000000a' OR app.current_role() <> 'tenant_admin' OR app.current_impersonation_id() IS NULL THEN
    RAISE EXCEPTION 'FAIL: impersonation context';
  END IF;
  PERFORM app.rpc_supplier_save('{"name": "Added by support", "currency": "INR"}', NULL, NULL);
  INSERT INTO public.audit_logs (tenant_id, actor_user_id, action, entity_type, summary)
  VALUES ('18000000-0000-4000-8000-00000000000a', '28000000-0000-4000-8000-000000000009', 'supplier.created', 'supplier', 'Supplier created');
  PERFORM public.t8_fails('SELECT * FROM app.rpc_change_plan(''p8-big'', ''sandbox'', ''ref-2'')', 'OM085', 'billing while impersonating');
  -- Dropping the impersonation id invalidates the whole context instead of hiding it.
  PERFORM set_config('app.impersonation_id', '', true);
  IF app.current_tenant_id() IS NOT NULL THEN RAISE EXCEPTION 'FAIL: impersonation marker can be stripped'; END IF;
  RESET ROLE;
  PERFORM public.t8_imp(repeat('a', 64));
  PERFORM public.t8_fails('UPDATE public.users SET full_name = ''x'' WHERE id = ''28000000-0000-4000-8000-000000000001''', 'OM085', 'account edit while impersonating');
  PERFORM public.t8_fails('UPDATE public.tenant_memberships SET role = ''viewer'' WHERE user_id = ''28000000-0000-4000-8000-000000000002''', 'OM085', 'member edit while impersonating');
  PERFORM public.t8_fails('UPDATE public.channel_connections SET credentials_ciphertext = ''x'' WHERE id = ''78000000-0000-4000-8000-000000000001''', 'OM085', 'credential edit while impersonating');
  PERFORM public.t8_fails('UPDATE public.tenants SET upi_id = ''thief@upi'' WHERE id = ''18000000-0000-4000-8000-00000000000a''', 'OM085', 'payee edit while impersonating');
  PERFORM public.t8_fails('INSERT INTO public.notification_channel_configs (tenant_id, channel, provider, target) VALUES (''18000000-0000-4000-8000-00000000000a'', ''telegram'', ''telegram'', ''{"chat_id": "1"}'')', 'OM085', 'alert destination while impersonating');
  SELECT a.* INTO v FROM public.audit_logs a WHERE a.action = 'supplier.created' AND a.actor_user_id = '28000000-0000-4000-8000-000000000009';
  IF v.actor_type <> 'impersonated_admin' OR v.impersonator_id <> '28000000-0000-4000-8000-000000000009' OR v.metadata->>'impersonated_by' IS NULL OR v.metadata->>'impersonation_session_id' IS NULL THEN
    RAISE EXCEPTION 'FAIL: impersonated row not stamped: %', v;
  END IF;

  -- Stop revokes at once.
  PERFORM public.t8_root();
  SET LOCAL ROLE app_login;
  PERFORM public.t8_eq(app.rpc_admin_impersonation_stop('stopped')::text, '1', 'stop');
  PERFORM public.t8_eq(app.rpc_admin_impersonation_stop('stopped')::text, '0', 'stop is repeatable');
  RESET ROLE;
  PERFORM public.t8_fails('SELECT public.t8_imp(repeat(''a'', 64))', 'OM083', 'revoked session');

  -- Expiry: refused on entry, and closed (with an audit row) by the next start.
  PERFORM public.t8_root();
  PERFORM app.rpc_admin_impersonation_start('18000000-0000-4000-8000-00000000000a', 'ticket 4412', repeat('c', 64), 30);
  UPDATE public.impersonation_sessions SET started_at = now() - interval '40 minutes', expires_at = now() - interval '10 minutes' WHERE session_hash = repeat('c', 64);
  PERFORM public.t8_fails('SELECT public.t8_imp(repeat(''c'', 64))', 'OM083', 'expired session');
  PERFORM public.t8_root();
  PERFORM app.rpc_admin_impersonation_start('18000000-0000-4000-8000-00000000000a', 'ticket 4413', repeat('d', 64), 30);
  PERFORM public.t8_eq((SELECT end_reason FROM public.impersonation_sessions WHERE session_hash = repeat('c', 64)), 'expired', 'expired session closed');
  PERFORM public.t8_eq((SELECT count(*) FILTER (WHERE action = 'impersonation.started') || ':' || count(*) FILTER (WHERE action = 'impersonation.ended') FROM public.audit_logs
    WHERE tenant_id = '18000000-0000-4000-8000-00000000000a'), '3:2', 'impersonation audit trail');
  -- Losing the platform grant ends access even though the session is still open.
  DELETE FROM public.platform_admins WHERE user_id = '28000000-0000-4000-8000-000000000009';
  PERFORM public.t8_fails('SELECT public.t8_imp(repeat(''d'', 64))', '42501', 'removed platform admin');
  -- Another platform admin's workspace is never a target.
  INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES ('18000000-0000-4000-8000-00000000000b', '28000000-0000-4000-8000-000000000009', 'viewer');
  INSERT INTO public.platform_admins (user_id) VALUES ('28000000-0000-4000-8000-000000000009');
  PERFORM public.t8_root('28000000-0000-4000-8000-00000000000a');
  PERFORM public.t8_fails('SELECT app.rpc_admin_impersonation_start(''18000000-0000-4000-8000-00000000000b'', ''look around'', repeat(''e'', 64), 30)', 'OM088', 'staff workspace', 'platform_staff');
END $$;

-- ---------------------------------------------------------------------------
-- F. Daily worker scan: no tenant context, skips suspended and recently scanned workspaces
-- ---------------------------------------------------------------------------
GRANT sync_worker TO postgres;
SELECT set_config('app.ctx_sig', '', true), set_config('app.platform_sig', '', true);
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  v jsonb := app.risk_scan_due(100);
BEGIN
  PERFORM public.t8_eq(v->>'failed', '0', 'worker scan failures');
  PERFORM public.t8_eq(app.risk_scan_due(100)->>'scanned', '0', 'rescan inside 20 hours');
END $$;
RESET ROLE;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.risk_settings WHERE tenant_id = '18000000-0000-4000-8000-00000000000b') THEN RAISE EXCEPTION 'FAIL: suspended workspace scanned'; END IF;
END $$;

SELECT app.audit_risk_scan('18000000-0000-4000-8000-00000000000a', 2);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.audit_logs WHERE action = 'risk.scan_completed' AND actor_type = 'system' AND actor_user_id IS NULL AND metadata->>'raised' = '2') THEN
    RAISE EXCEPTION 'FAIL: scheduled scan is not in the action log';
  END IF;
END $$;

SELECT ok(true, 'phase 8 procurement, reconciliation and control plane');
SELECT * FROM finish();
ROLLBACK;
