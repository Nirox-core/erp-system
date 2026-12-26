-- Stage 3B Step 1 (migration 037): orders from files, combined pick lists, packing scan, clean-up of the import log.
-- Same convention as the other suites: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` at the end.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('c3b00000-0000-4000-8000-000000000001', 's3b-test', 'S3B Test', false, 500, 5, 20, 5, 500, 2);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, timezone) VALUES
  ('13b00000-0000-4000-8000-00000000000a', 's3b-test-a', 'S3B Test A', 'IN', 'INR', 'Asia/Kolkata'),
  ('13b00000-0000-4000-8000-00000000000b', 's3b-test-b', 'S3B Test B', 'IN', 'INR', NULL);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('13b00000-0000-4000-8000-00000000000a', 'c3b00000-0000-4000-8000-000000000001', 'active'),
  ('13b00000-0000-4000-8000-00000000000b', 'c3b00000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('23b00000-0000-4000-8000-000000000001', 'admin@s3b.test'), ('23b00000-0000-4000-8000-000000000002', 'ops@s3b.test'),
  ('23b00000-0000-4000-8000-000000000003', 'wh@s3b.test'), ('23b00000-0000-4000-8000-000000000004', 'rep@s3b.test'),
  ('23b00000-0000-4000-8000-000000000005', 'viewer@s3b.test'), ('23b00000-0000-4000-8000-000000000006', 'adminb@s3b.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('13b00000-0000-4000-8000-00000000000a', '23b00000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('13b00000-0000-4000-8000-00000000000a', '23b00000-0000-4000-8000-000000000002', 'operations_manager'),
  ('13b00000-0000-4000-8000-00000000000a', '23b00000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('13b00000-0000-4000-8000-00000000000a', '23b00000-0000-4000-8000-000000000004', 'sales_rep'),
  ('13b00000-0000-4000-8000-00000000000a', '23b00000-0000-4000-8000-000000000005', 'viewer'),
  ('13b00000-0000-4000-8000-00000000000b', '23b00000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('13b00000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "tax_id": "27AAAAA0000A1Z5"}');
INSERT INTO public.warehouses (id, tenant_id, code, name, created_at) VALUES
  ('33b00000-0000-4000-8000-000000000001', '13b00000-0000-4000-8000-00000000000a', 'W1', 'WH One', now() - interval '2 days'),
  ('33b00000-0000-4000-8000-000000000002', '13b00000-0000-4000-8000-00000000000a', 'W2', 'WH Two', now() - interval '1 day'),
  ('33b00000-0000-4000-8000-00000000000b', '13b00000-0000-4000-8000-00000000000b', 'WB', 'WH B', now());
INSERT INTO public.warehouse_bins (id, tenant_id, warehouse_id, code) VALUES
  ('53b00000-0000-4000-8000-000000000001', '13b00000-0000-4000-8000-00000000000a', '33b00000-0000-4000-8000-000000000001', 'A1');
-- 01 MILK (tracked), 02 BOX (plain), 03 GIFT = 2 x MILK + 1 x BOX, 04 MADE (buy when ordered), 05 NEW (never stocked, reorder 6).
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, hsn_sac, is_bundle, track_inventory, track_expiry, replenishment_mode, reorder_point) VALUES
  ('43b00000-0000-4000-8000-000000000001', '13b00000-0000-4000-8000-00000000000a', 'MILK', 'Milk', 40, 100, '6109', false, true, true, 'keep_in_stock', 0),
  ('43b00000-0000-4000-8000-000000000002', '13b00000-0000-4000-8000-00000000000a', 'BOX', 'Box', 20, 50, '6109', false, true, false, 'keep_in_stock', 0),
  ('43b00000-0000-4000-8000-000000000003', '13b00000-0000-4000-8000-00000000000a', 'GIFT', 'Gift set', NULL, 240, '6109', true, false, false, 'keep_in_stock', 0),
  ('43b00000-0000-4000-8000-000000000004', '13b00000-0000-4000-8000-00000000000a', 'MADE', 'Made to order', 70, 150, '6109', false, true, false, 'buy_when_ordered', 0),
  ('43b00000-0000-4000-8000-000000000005', '13b00000-0000-4000-8000-00000000000a', 'NEW', 'Never stocked', NULL, 10, '6109', false, true, false, 'keep_in_stock', 6),
  ('43b00000-0000-4000-8000-00000000000b', '13b00000-0000-4000-8000-00000000000b', 'PB', 'Product B', 10, 20, NULL, false, true, true, 'keep_in_stock', 0);
INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) VALUES
  ('13b00000-0000-4000-8000-00000000000a', '43b00000-0000-4000-8000-000000000003', '43b00000-0000-4000-8000-000000000001', 2),
  ('13b00000-0000-4000-8000-00000000000a', '43b00000-0000-4000-8000-000000000003', '43b00000-0000-4000-8000-000000000002', 1);
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('73b00000-0000-4000-8000-000000000001', '13b00000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', ARRAY['33b00000-0000-4000-8000-000000000001']::uuid[]);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('83b00000-0000-4000-8000-000000000001', '13b00000-0000-4000-8000-00000000000a', '43b00000-0000-4000-8000-000000000001', '73b00000-0000-4000-8000-000000000001', 'S-MILK'),
  ('83b00000-0000-4000-8000-000000000003', '13b00000-0000-4000-8000-00000000000a', '43b00000-0000-4000-8000-000000000003', '73b00000-0000-4000-8000-000000000001', 'S-GIFT');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('93b00000-0000-4000-8000-000000000001', '13b00000-0000-4000-8000-00000000000a', '73b00000-0000-4000-8000-000000000001', '83b00000-0000-4000-8000-000000000001', '43b00000-0000-4000-8000-000000000001', 'live'),
  ('93b00000-0000-4000-8000-000000000003', '13b00000-0000-4000-8000-00000000000a', '73b00000-0000-4000-8000-000000000001', '83b00000-0000-4000-8000-000000000003', '43b00000-0000-4000-8000-000000000003', 'live');
INSERT INTO public.suppliers (id, tenant_id, name, currency) VALUES
  ('a3b00000-0000-4000-8000-000000000001', '13b00000-0000-4000-8000-00000000000a', 'Dairy Co', 'INR');
INSERT INTO public.supplier_products (tenant_id, supplier_id, product_id, default_price, is_preferred) VALUES
  ('13b00000-0000-4000-8000-00000000000a', 'a3b00000-0000-4000-8000-000000000001', '43b00000-0000-4000-8000-000000000001', 35, true);

GRANT app_login TO postgres;
CREATE FUNCTION public.s3_as(p_user text, p_tenant uuid DEFAULT '13b00000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(('23b00000-0000-4000-8000-00000000000' || p_user)::uuid, p_tenant);
END $$;
CREATE FUNCTION public.s3_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_state text;
  v_detail text;
  v_msg text;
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
CREATE FUNCTION public.s3_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
-- 'B1:10/0/0/0 B2:...' = available/reserved/damaged/in transit per batch, first expiry first.
CREATE FUNCTION public.s3_batches(p_wh text DEFAULT '1', p_product text DEFAULT '1') RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT string_agg(batch_number || ':' || concat_ws('/', available_qty::float, reserved_qty::float, damaged_qty::float, in_transit_qty::float), ' ' ORDER BY expiry_date, batch_number)
  FROM public.stock_batches WHERE warehouse_id = ('33b00000-0000-4000-8000-00000000000' || p_wh)::uuid AND product_id = ('43b00000-0000-4000-8000-00000000000' || p_product)::uuid
    AND available_qty + reserved_qty + damaged_qty + in_transit_qty > 0
$$;
CREATE FUNCTION public.s3_parity(p_what text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM (
    SELECT b.warehouse_id, b.product_id, b.available, b.reserved, b.damaged, b.in_transit FROM public.stock_balances b JOIN public.products p ON p.id = b.product_id AND p.track_expiry
  ) b FULL JOIN (
    SELECT warehouse_id, product_id, sum(available_qty) a, sum(reserved_qty) r, sum(damaged_qty) d, sum(in_transit_qty) t FROM public.stock_batches GROUP BY 1, 2
  ) s USING (warehouse_id, product_id)
  WHERE (coalesce(b.available, 0), coalesce(b.reserved, 0), coalesce(b.damaged, 0), coalesce(b.in_transit, 0)) IS DISTINCT FROM (coalesce(s.a, 0), coalesce(s.r, 0), coalesce(s.d, 0), coalesce(s.t, 0));
  IF n > 0 THEN RAISE EXCEPTION 'FAIL: batches and balances differ after %', p_what; END IF;
  SELECT count(*) INTO n FROM public.stock_batches s CROSS JOIN LATERAL (
    SELECT coalesce(sum(l.quantity_delta) FILTER (WHERE l.bucket = 'available'), 0) a, coalesce(sum(l.quantity_delta) FILTER (WHERE l.bucket = 'reserved'), 0) r,
           coalesce(sum(l.quantity_delta) FILTER (WHERE l.bucket = 'damaged'), 0) d, coalesce(sum(l.quantity_delta) FILTER (WHERE l.bucket = 'in_transit'), 0) t
    FROM public.stock_ledger l WHERE l.batch_id = s.id) x
  WHERE (s.available_qty, s.reserved_qty, s.damaged_qty, s.in_transit_qty) IS DISTINCT FROM (x.a, x.r, x.d, x.t);
  IF n > 0 THEN RAISE EXCEPTION 'FAIL: batches and ledger differ after %', p_what; END IF;
  -- What orders and quotations hold is what the batches say is reserved.
  SELECT count(*) INTO n FROM public.stock_batches s
  WHERE s.reserved_qty <> coalesce((SELECT sum(a.reserved_qty) FROM public.stock_batch_allocations a WHERE a.batch_id = s.id), 0);
  IF n > 0 THEN RAISE EXCEPTION 'FAIL: allocations and reserved batches differ after %', p_what; END IF;
END $$;
CREATE FUNCTION public.s3_expire(p_batch text, p_date date) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE public.stock_batches SET expiry_date = p_date, mfg_date = NULL WHERE batch_number = p_batch;
$$;
CREATE FUNCTION public.s3_ledger(p_ref text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT string_agg(concat_ws(' ', l.movement_type, l.bucket, coalesce(s.batch_number, '-'), l.quantity_delta::float), ', ' ORDER BY l.seq)
  FROM public.stock_ledger l LEFT JOIN public.stock_batches s ON s.id = l.batch_id WHERE l.reference_id = p_ref;
$$;
CREATE FUNCTION public.s3_today() RETURNS date LANGUAGE sql AS $$ SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date $$;
CREATE FUNCTION public.s3_b(p_no text, p_days integer, p_qty text, p_extra jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('batch_number', p_no, 'expiry_date', public.s3_today() + p_days, 'quantity', p_qty) || p_extra $$;
CREATE FUNCTION public.s3_order(p_product text, p_qty numeric, p_wh text DEFAULT '1', p_confirm boolean DEFAULT true) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('channel', 'manual', 'warehouse_id', '33b00000-0000-4000-8000-00000000000' || p_wh, 'confirm', p_confirm, 'place_of_supply', '27',
    'lines', jsonb_build_array(jsonb_build_object('product_id', '43b00000-0000-4000-8000-00000000000' || p_product, 'quantity', p_qty, 'unit_price', 100, 'discount', 0,
      'taxable_value', p_qty * 100, 'tax_rate', 18, 'tax_amount', p_qty * 18, 'line_total', p_qty * 118,
      'tax_components', jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', 9, 'amount', p_qty * 9), jsonb_build_object('code', 'SGST', 'rate', 9, 'amount', p_qty * 9)))),
    'totals', jsonb_build_object('subtotal', p_qty * 100, 'tax_total', p_qty * 18, 'discount_total', 0, 'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', p_qty * 118));
$$;
CREATE FUNCTION public.s3_move(p_order uuid, p_to text, p_key text, p_condition text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.rpc_order_transition(p_order, p_to, (SELECT updated_at FROM public.orders WHERE id = p_order), CASE WHEN p_to = 'cancelled' THEN 'changed mind' END, p_condition, NULL, NULL, p_key);
END $$;

CREATE FUNCTION public.s3_try(p_role text, p_sql text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  EXECUTE p_sql;
  RESET ROLE;
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE;
END $$;
CREATE FUNCTION public.s3_make(p_product text, p_qty numeric, p_key text, p_wh text DEFAULT '1', p_confirm boolean DEFAULT true) RETURNS uuid LANGUAGE sql AS $$
  SELECT order_id FROM app.rpc_order_create(public.s3_order(p_product, p_qty, p_wh, p_confirm), p_key) $$;
CREATE FUNCTION public.s3_batch_id(p_no text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT id::text FROM public.stock_batches WHERE batch_number = p_no $$;
-- 's3_scan('1', 'L1', 2)' = one scan of product 1, batch L1.
CREATE FUNCTION public.s3_scan(p_product text, p_batch text, p_qty text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('product_id', '43b00000-0000-4000-8000-00000000000' || p_product, 'batch_id', public.s3_batch_id(p_batch), 'quantity', p_qty) $$;
CREATE FUNCTION public.s3_pack(p_order uuid, p_scans jsonb, p_key text, p_manual boolean DEFAULT false) RETURNS jsonb LANGUAGE sql AS $$
  SELECT app.rpc_order_pack_verify(p_order, (SELECT updated_at FROM public.orders WHERE id = p_order), p_scans, p_manual, p_key) $$;
CREATE FUNCTION public.s3_pack_fails(p_order uuid, p_scans jsonb, p_state text, p_detail text, p_what text) RETURNS void LANGUAGE sql AS $$
  SELECT public.s3_fails(format('SELECT public.s3_pack(%L, %L, %L)', p_order, p_scans, 's3-bad-' || md5(p_what)), p_state, p_what, p_detail) $$;
CREATE FUNCTION public.s3_status(p_order uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT status FROM public.orders WHERE id = p_order $$;
CREATE FUNCTION public.s3_file(p_preset text, p_hash text, p_orders jsonb, p_confirm boolean DEFAULT true, p_wh text DEFAULT '1') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('preset', p_preset, 'warehouse_id', '33b00000-0000-4000-8000-00000000000' || p_wh, 'confirm', p_confirm, 'request_hash', repeat(p_hash, 64),
    'manual_store_id', CASE WHEN p_preset = 'generic' THEN 'b3b00000-0000-4000-8000-000000000001' END, 'orders', p_orders) $$;
CREATE FUNCTION public.s3_line(p_ref text, p_product text, p_qty numeric, p_extra jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT (public.s3_order(p_product, p_qty) - 'channel' - 'confirm' - 'warehouse_id') || jsonb_build_object('ref', p_ref) || p_extra $$;

INSERT INTO public.manual_stores (id, tenant_id, name) VALUES
  ('b3b00000-0000-4000-8000-000000000001', '13b00000-0000-4000-8000-00000000000a', 'Web shop'),
  ('b3b00000-0000-4000-8000-00000000000b', '13b00000-0000-4000-8000-00000000000b', 'Shop B');

-- 2 x L1 (expires first), 20 x L2, 20 boxes.
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
SELECT count(*) FROM app.rpc_stock_adjust('33b00000-0000-4000-8000-000000000001', '43b00000-0000-4000-8000-000000000001', 'available', 22, 'receipt', 'r', NULL, 's3-in-milk',
  jsonb_build_array(public.s3_b('L1', 10, '2'), public.s3_b('L2', 40, '20')));
SELECT count(*) FROM app.rpc_stock_adjust('33b00000-0000-4000-8000-000000000001', '43b00000-0000-4000-8000-000000000002', 'available', 20, 'receipt', 'r', NULL, 's3-in-box', NULL);

-- ---------------------------------------------------------------------------
-- A. Orders from a file
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  f jsonb;
  r jsonb;
  o record;
BEGIN
  f := public.s3_file('generic', 'a', jsonb_build_array(public.s3_line('WEB-1', '1', 3, '{"order_date": "2026-01-05"}'), public.s3_line('WEB-2', '3', 1)));
  -- Dates are checked against today, so take one that is always recent.
  f := jsonb_set(f, '{orders,0,order_date}', to_jsonb((public.s3_today() - 3)::text));
  PERFORM public.s3_is((app.rpc_order_import_begin('s3-file-1', repeat('a', 64)) IS NULL)::text, 'true', 'a new key has no result');
  r := app.rpc_order_import_commit(f, 's3-file-1');
  PERFORM public.s3_is(concat_ws('|', r->>'replayed', r->>'order_count', r->>'status', r#>>'{orders,0,ref}'), 'false|2|confirmed|WEB-1', 'file result');
  SELECT x.* INTO o FROM public.orders x WHERE x.id = (r#>>'{orders,0,order_id}')::uuid;
  PERFORM public.s3_is(concat_ws('|', o.channel, o.source, o.store_order_ref, o.external_order_id, o.status, (o.placed_at AT TIME ZONE 'Asia/Kolkata')::text, o.metadata->>'import_batch_id'),
    concat_ws('|', 'manual', 'manual', 'WEB-1', 'confirmed', (public.s3_today() - 3)::text || ' 00:00:00', r->>'batch_id'), 'order from a file');
  -- FEFO over the whole file: WEB-1 took both L1, the combo in WEB-2 took L2.
  PERFORM public.s3_is(public.s3_batches(), 'L1:0/2/0/0 L2:17/3/0/0', 'first expiry first');
  PERFORM public.s3_parity('file');
  PERFORM public.s3_is(app.rpc_order_import_commit(f, 's3-file-1')->>'replayed', 'true', 'repeat');
  PERFORM public.s3_is(app.rpc_order_import_begin('s3-file-1', repeat('a', 64))->>'batch_id', r->>'batch_id', 'repeat finds the batch');
  PERFORM public.s3_is((SELECT count(*)::text FROM public.orders WHERE store_order_ref LIKE 'WEB-%'), '2', 'a repeat creates nothing');
  PERFORM public.s3_fails('SELECT app.rpc_order_import_begin(''s3-file-1'', repeat(''b'', 64))', 'OM003', 'same key, other file');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_import_commit(%L, ''s3-file-2'')', f), '23505', 'the same orders under a new key');
  -- One refusal undoes the whole file.
  PERFORM public.s3_fails(format('SELECT app.rpc_order_import_commit(%L, ''s3-file-3'')', public.s3_file('generic', 'c', jsonb_build_array(public.s3_line('WEB-3', '2', 1), public.s3_line('WEB-4', '1', 99)))),
    'OM001', 'not enough stock in the second order');
  PERFORM public.s3_is((SELECT count(*)::text FROM public.orders WHERE store_order_ref IN ('WEB-3', 'WEB-4')) || (SELECT count(*) FROM public.order_import_batches)::text, '01', 'nothing left behind');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_import_commit(%L, ''s3-file-4'')', public.s3_file('generic', 'd', '[]')), '22023', 'no orders', 'orders');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_import_commit(%L, ''s3-file-5'')', public.s3_file('generic', 'd', jsonb_build_array(public.s3_line('W', '2', 1))) - 'manual_store_id'), '22023', 'generic without a store', 'manual_store_id');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_import_commit(%L, ''s3-file-6'')', public.s3_file('generic', 'd', jsonb_build_array(public.s3_line('W', '2', 1))) || '{"manual_store_id": "b3b00000-0000-4000-8000-00000000000b"}'), 'OM002', 'store of another workspace', 'manual_store_id');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_import_commit(%L, ''s3-file-7'')', public.s3_file('generic', 'd', jsonb_build_array(public.s3_line('W', '2', 1)), true, 'b')), 'OM002', 'location of another workspace', 'warehouse_id');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_import_commit(%L, ''s3-file-8'')', public.s3_file('generic', 'd', jsonb_build_array(public.s3_line('W', '2', 1, '{"order_date": "2100-01-01"}')))), '22023', 'order from the future', 'order_date');
  PERFORM public.s3_fails(format('SELECT * FROM app.rpc_order_create(%L, ''s3-form-1'')', public.s3_order('2', 1) || '{"channel": "amazon"}'), '22023', 'the form cannot create marketplace orders', 'channel');
END $$;
-- Marketplace file: channel and number; tax-inclusive prices (118 = 100 + 18% GST) in a workspace with net prices; cancelled numbers are free again.
DO $$
DECLARE
  l jsonb;
  r jsonb;
  v uuid;
  o record;
BEGIN
  l := public.s3_line('403-1', '2', 1, '{"prices_include_tax": true, "channel": "shopify", "external_order_id": "X", "b2b_account_id": "x"}');
  l := jsonb_set(l, '{lines,0,unit_price}', '118');
  r := app.rpc_order_import_commit(public.s3_file('amazon', 'e', jsonb_build_array(l), false), 's3-amz-1');
  v := (r#>>'{orders,0,order_id}')::uuid;
  SELECT x.* INTO o FROM public.orders x WHERE x.id = v;
  PERFORM public.s3_is(concat_ws('|', o.channel, o.external_order_id, o.source, o.status, o.prices_include_tax, o.grand_total::float), 'amazon|403-1|manual|pending|t|118', 'marketplace order');
  PERFORM public.s3_is((SELECT reserved::float::text FROM public.stock_balances WHERE product_id = '43b00000-0000-4000-8000-000000000002' AND warehouse_id = '33b00000-0000-4000-8000-000000000001'), '1', 'pending orders hold nothing');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_import_commit(%L, ''s3-amz-2'')', public.s3_file('amazon', 'f', jsonb_build_array(l), false)), '23505', 'same marketplace number');
  PERFORM public.s3_move(v, 'cancelled', 's3-amz-cancel');
  r := app.rpc_order_import_commit(public.s3_file('amazon', 'f', jsonb_build_array(l), false), 's3-amz-2');
  PERFORM set_config('s3.amz', r#>>'{orders,0,order_id}', true);
END $$;
RESET ROLE;
SELECT public.s3_is((SELECT count(*)::text FROM public.notifications WHERE tenant_id = '13b00000-0000-4000-8000-00000000000a' AND event_type = 'order.created'), '0', 'an upload sends no alert per order');
SELECT public.s3_is(app.stock_ref_order('13b00000-0000-4000-8000-00000000000a', 'order', '403-1', 'amazon')::text, current_setting('s3.amz'), 'a marketplace number means the live order');
-- The channel is connected later and confirms the uploaded order: it gets its stock then.
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('73b00000-0000-4000-8000-000000000002', '13b00000-0000-4000-8000-00000000000a', 'amazon', 'IN', true, 'sandbox', ARRAY['33b00000-0000-4000-8000-000000000001']::uuid[]);
SELECT public.s3_is(app.order_ingest_one('13b00000-0000-4000-8000-00000000000a', '73b00000-0000-4000-8000-000000000002', 'amazon', '33b00000-0000-4000-8000-000000000001',
  '{"external_order_id": "403-1", "status": "confirmed", "currency": "INR"}'), 'updated', 'the channel finds the uploaded order');
SELECT public.s3_is((SELECT concat_ws('|', o.status, i.reserved_qty::float) FROM public.orders o JOIN public.order_items i ON i.order_id = o.id WHERE o.id = current_setting('s3.amz')::uuid), 'confirmed|1', 'confirmed with stock');

-- ---------------------------------------------------------------------------
-- B. Pick lists
-- ---------------------------------------------------------------------------
SELECT public.s3_as('3');
SET LOCAL ROLE app_runtime;
SELECT public.s3_fails(format('SELECT app.rpc_order_import_commit(%L, ''s3-file-w'')', public.s3_file('generic', 'd', jsonb_build_array(public.s3_line('W', '2', 1)))), '42501', 'warehouse staff upload orders');
SELECT public.s3_is((SELECT count(*)::text FROM public.order_import_batches), '0', 'warehouse staff read no import log');
RESET ROLE;
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  W constant text := '33b00000-0000-4000-8000-000000000001';
  a uuid := (SELECT id FROM public.orders WHERE store_order_ref = 'WEB-1');
  b uuid := (SELECT id FROM public.orders WHERE store_order_ref = 'WEB-2');
  pend uuid := public.s3_make('2', 1, 's3-pend-1', '1', false);
  gone uuid := public.s3_make('2', 1, 's3-gone-1');
  far uuid;
  mk constant text := 'SELECT app.rpc_pick_list_create(%L, %L)';
  body jsonb;
  r jsonb;
BEGIN
  PERFORM app.rpc_stock_adjust('33b00000-0000-4000-8000-000000000002', '43b00000-0000-4000-8000-000000000002', 'available', 5, 'receipt', 'r', NULL, 's3-in-far', NULL);
  far := public.s3_make('2', 1, 's3-far-1', '2');
  PERFORM public.s3_move(gone, 'cancelled', 's3-gone-2');
  body := jsonb_build_object('warehouse_id', W, 'order_ids', jsonb_build_array(a, b, a));
  PERFORM public.s3_fails(format(mk, jsonb_set(body, '{order_ids}', jsonb_build_array(a, gone)), 's3-plist-bad1'), 'OM056', 'cancelled order', 'order_not_pickable');
  PERFORM public.s3_fails(format(mk, jsonb_set(body, '{order_ids}', jsonb_build_array(a, far)), 's3-plist-bad2'), 'OM056', 'other location', 'warehouse_mismatch');
  PERFORM public.s3_fails(format(mk, jsonb_set(body, '{order_ids}', jsonb_build_array(pend)), 's3-plist-bad3'), 'OM056', 'pending without stock', 'stock_not_reserved');
  PERFORM public.s3_fails(format(mk, jsonb_set(body, '{order_ids}', jsonb_build_array(gen_random_uuid())), 's3-plist-bad4'), 'OM002', 'unknown order', 'order_ids');
  PERFORM public.s3_fails(format(mk, jsonb_set(body, '{order_ids}', '[]'), 's3-plist-bad5'), '22023', 'no orders', 'order_ids');
  PERFORM public.s3_is((SELECT string_agg(x.reason, ',') FROM app.pick_list_problems(app.current_tenant_id(), W::uuid, ARRAY[a, gone, far, pend]) x), 'order_not_pickable,warehouse_mismatch,stock_not_reserved', 'the orders in the way');
  r := app.rpc_pick_list_create(body, 's3-plist-1');
  PERFORM public.s3_is(concat_ws('|', r->>'pick_list_number' LIKE 'PL-%', r->>'order_count', r->>'replayed'), 't|2|false', 'pick list');
  PERFORM public.s3_is(app.rpc_pick_list_create(body, 's3-plist-1')->>'pick_list_id', r->>'pick_list_id', 'repeat');
  PERFORM public.s3_fails(format(mk, body, 's3-plist-2'), 'OM056', 'order on two open lists', 'already_in_pick_list');
  PERFORM app.rpc_pick_list_close((r->>'pick_list_id')::uuid, 'cancelled');
  PERFORM public.s3_is(app.rpc_pick_list_close((r->>'pick_list_id')::uuid, 'cancelled')->>'replayed', 'true', 'closing twice');
  PERFORM public.s3_fails(format('SELECT app.rpc_pick_list_close(%L, ''completed'')', r->>'pick_list_id'), 'OM056', 'reopening by completing', 'pick_list_closed');
  PERFORM app.rpc_pick_list_create(body, 's3-plist-3');
  -- What the list shows: the batches the orders hold, combos as their parts.
  PERFORM public.s3_is((SELECT string_agg(concat_ws(' ', p.sku, s.batch_number, q.quantity::float), ', ' ORDER BY o.store_order_ref, p.sku, s.expiry_date)
    FROM public.orders o CROSS JOIN LATERAL app.order_pack_requirements(o.tenant_id, o.id) q JOIN public.products p ON p.id = q.product_id LEFT JOIN public.stock_batches s ON s.id = q.batch_id
    WHERE o.id IN (a, b)), 'MILK L1 2, MILK L2 1, BOX 1, MILK L2 2', 'requirements');
  PERFORM set_config('s3.a', a::text, true);
  PERFORM set_config('s3.b', b::text, true);
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- C. Packing scan
-- ---------------------------------------------------------------------------
SELECT public.s3_as('3');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  a uuid := current_setting('s3.a')::uuid;
  b uuid := current_setting('s3.b')::uuid;
  good jsonb := jsonb_build_array(public.s3_scan('1', 'L1', '1'), public.s3_scan('1', 'L1', '1'), public.s3_scan('1', 'L2', '1'));
  r jsonb;
BEGIN
  PERFORM public.s3_pack_fails(a, jsonb_build_array(public.s3_scan('1', 'L2', '3')), 'OM055', 'over_scanned', 'all from the later batch');
  PERFORM public.s3_pack_fails(b, jsonb_build_array(public.s3_scan('1', 'L1', '2'), public.s3_scan('2', 'none', '1')), 'OM055', 'wrong_batch', 'a batch held for another order');
  PERFORM public.s3_pack_fails(a, jsonb_build_array(public.s3_scan('1', 'none', '3')), 'OM055', 'batch_missing', 'no batch scanned');
  PERFORM public.s3_pack_fails(a, good || public.s3_scan('1', 'L2', '1'), 'OM055', 'over_scanned', 'one unit too many');
  PERFORM public.s3_pack_fails(a, good || public.s3_scan('2', 'none', '1'), 'OM055', 'unknown_item', 'an item of no line');
  PERFORM public.s3_pack_fails(a, good - 2, 'OM055', 'pack_incomplete', 'one unit missing');
  PERFORM public.s3_pack_fails(a, '[]', 'OM055', 'pack_incomplete', 'nothing scanned');
  PERFORM public.s3_pack_fails(b, jsonb_build_array(public.s3_scan('3', 'none', '1')), 'OM055', 'unknown_item', 'the combo itself instead of its parts');
  PERFORM public.s3_pack_fails(a, jsonb_build_array(public.s3_scan('1', 'L1', '-1')), '22023', 'scans', 'negative scan');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_pack_verify(%L, now() - interval ''1 day'', %L, false, ''s3-pack-old'')', a, good), 'OM041', 'stale tab');
  PERFORM public.s3_fails(format('SELECT public.s3_move(%L, ''packed'', ''s3-skip-1'')', a), 'OM055', 'staff pack without a scan', 'pack_scan_required');
  PERFORM public.s3_fails(format('SELECT public.s3_move(%L, ''shipped'', ''s3-skip-2'')', a), 'OM055', 'staff ship without a scan', 'pack_scan_required');
  PERFORM public.s3_fails(format('SELECT app.rpc_shipment_create(%L, ''s3-skip-3'')', jsonb_build_object('route', 'manual', 'order_id', a, 'transporter_name', 'T', 'boxes', '[]'::jsonb)), 'OM055', 'staff book a parcel without a scan', 'pack_scan_required');
  PERFORM public.s3_is(public.s3_status(a), 'confirmed', 'refusals change nothing');

  r := public.s3_pack(a, good, 's3-pack-1');
  PERFORM public.s3_is(concat_ws('|', r->>'status', (r->>'units')::float, r->>'batch_count', r->>'replayed', public.s3_status(a)), 'packed|3|2|false|packed', 'packed');
  PERFORM public.s3_is(public.s3_pack(a, good, 's3-pack-1')->>'replayed', 'true', 'repeat');
  PERFORM public.s3_is((SELECT concat_ws('|', v.packed_by, jsonb_array_length(v.snapshot), v.snapshot#>>'{0,batch_number}', v.snapshot::text ~ 'cost|price') FROM public.order_pack_verifications v WHERE v.order_id = a),
    '23b00000-0000-4000-8000-000000000003|2|L1|f', 'record of the scan');
  PERFORM public.s3_pack_fails(a, good, 'OM040', 'packed>packed', 'packing twice');
  PERFORM public.s3_move(a, 'shipped', 's3-ship-1');
  PERFORM public.s3_pack_fails(a, good, 'OM040', 'shipped>packed', 'packing a shipped order');
END $$;
RESET ROLE;
SELECT public.s3_parity('pack and ship');

-- An expired reserved batch leaves the building for nobody; after reallocation the order is scanned again.
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
SELECT set_config('s3.c', public.s3_make('1', 2, 's3-ordc-1')::text, true);
SELECT count(*) FROM app.rpc_stock_adjust('33b00000-0000-4000-8000-000000000001', '43b00000-0000-4000-8000-000000000001', 'available', 5, 'receipt', 'r', NULL, 's3-in-l3', jsonb_build_array(public.s3_b('L3', 60, '5')));
SELECT public.s3_pack(current_setting('s3.c')::uuid, jsonb_build_array(public.s3_scan('1', 'L2', '2')), 's3-c-pack');
SELECT public.s3_expire('L2', public.s3_today() - 1);
DO $$
DECLARE
  b uuid := current_setting('s3.b')::uuid;
  c uuid := current_setting('s3.c')::uuid;
BEGIN
  PERFORM public.s3_pack_fails(b, jsonb_build_array(public.s3_scan('1', 'L2', '2'), public.s3_scan('2', 'none', '1')), 'OM036', 'reserved_batch_expired', 'expired batch, right scan');
  PERFORM public.s3_fails(format('SELECT public.s3_move(%L, ''packed'', ''s3-exp-1'')', b), 'OM036', 'a manager packs an expired batch', 'reserved_batch_expired');
  PERFORM public.s3_fails(format('SELECT public.s3_move(%L, ''shipped'', ''s3-exp-2'')', c), 'OM036', 'packed before it expired', 'reserved_batch_expired');
  PERFORM app.rpc_order_reallocate_batches(c, (SELECT updated_at FROM public.orders WHERE id = c), 's3-c-realloc');
  PERFORM public.s3_is(app.order_pack_verified(app.current_tenant_id(), c)::text, 'false', 'new batches need a new scan');
  PERFORM public.s3_pack_fails(c, jsonb_build_array(public.s3_scan('1', 'L2', '2')), 'OM055', 'wrong_batch', 'the old batch');
  PERFORM public.s3_is(public.s3_pack(c, jsonb_build_array(public.s3_scan('1', 'L3', '2')), 's3-c-pack2')->>'from_status', 'packed', 'scanned again');
  PERFORM public.s3_is((SELECT count(*)::text FROM public.order_pack_verifications WHERE order_id = c) || app.order_pack_verified(app.current_tenant_id(), c), '2true', 'the latest scan counts');
END $$;
-- Lines without a product are confirmed by hand; a manager may still pack without a scan.
DO $$
DECLARE
  l jsonb := public.s3_order('2', 1);
  v uuid;
BEGIN
  l := jsonb_set(l, '{lines,0}', (l#>'{lines,0}') - 'product_id' || '{"description": "Gift card", "hsn_sac": null, "uom": "ea"}');
  SELECT order_id INTO v FROM app.rpc_order_create(l, 's3-manual-1');
  PERFORM public.s3_pack_fails(v, '[]', 'OM055', 'manual_check_required', 'unchecked line without a barcode');
  PERFORM public.s3_is(public.s3_pack(v, '[]', 's3-manual-2', true)->>'manual_items', '1', 'checked by hand');
  PERFORM public.s3_move(public.s3_make('1', 1, 's3-mgr-1'), 'packed', 's3-mgr-2');
END $$;
RESET ROLE;
SELECT public.s3_parity('reallocation');

-- ---------------------------------------------------------------------------
-- D. Roles, tenant guard, isolation
-- ---------------------------------------------------------------------------
SELECT public.s3_as('4');
SET LOCAL ROLE app_runtime;
SELECT public.s3_fails(format('SELECT app.rpc_order_pack_verify(%L, now(), ''[]'', false, ''s3-rep-pack'')', current_setting('s3.b')), '42501', 'a sales rep packs');
SELECT public.s3_fails(format('SELECT app.rpc_pick_list_create(%L, ''s3-rep-pick'')', jsonb_build_object('warehouse_id', '33b00000-0000-4000-8000-000000000001', 'order_ids', jsonb_build_array(current_setting('s3.b')))), '42501', 'a sales rep picks');
SELECT public.s3_is(concat_ws('|', (SELECT count(*) FROM public.pick_lists), (SELECT count(*) FROM public.pick_list_orders), (SELECT count(*) FROM public.order_pack_verifications)), '0|0|0', 'a sales rep reads nothing');
RESET ROLE;
SELECT public.s3_as('6', '13b00000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
SELECT public.s3_is(concat_ws('|', (SELECT count(*) FROM public.pick_lists), (SELECT count(*) FROM public.pick_list_orders), (SELECT count(*) FROM public.order_pack_verifications), (SELECT count(*) FROM public.order_import_batches),
  (SELECT count(*) FROM app.order_pack_requirements('13b00000-0000-4000-8000-00000000000a', current_setting('s3.b')::uuid))), '0|0|0|0|0', 'another workspace reads nothing');
SELECT public.s3_fails(format('SELECT app.rpc_order_pack_verify(%L, now(), ''[]'', false, ''s3-b-pack'')', current_setting('s3.b')), 'OM002', 'order of another workspace', 'order_id');
SELECT public.s3_fails(format('SELECT app.rpc_pick_list_create(%L, ''s3-b-pick'')', jsonb_build_object('warehouse_id', '33b00000-0000-4000-8000-00000000000b', 'order_ids', jsonb_build_array(current_setting('s3.b')))), 'OM002', 'pick list with an order of another workspace', 'order_ids');
SELECT public.s3_is((app.rpc_order_import_begin('s3-file-1', repeat('a', 64)) IS NULL)::text, 'true', 'keys belong to one workspace');
SET LOCAL ROLE ledger_writer;
SELECT public.s3_fails('INSERT INTO public.pick_lists (tenant_id, pick_list_number, warehouse_id) VALUES (''13b00000-0000-4000-8000-00000000000a'', ''X'', ''33b00000-0000-4000-8000-000000000001'')', '42501', 'tenant guard, pick list');
SELECT public.s3_fails('INSERT INTO public.pick_lists (tenant_id, pick_list_number, warehouse_id) VALUES (''13b00000-0000-4000-8000-00000000000b'', ''X'', ''33b00000-0000-4000-8000-000000000001'')', 'OM002', 'location of another workspace on a pick list');
SELECT public.s3_fails('INSERT INTO public.order_import_batches (tenant_id, idempotency_key, request_hash, preset, warehouse_id, summary_json) VALUES (''13b00000-0000-4000-8000-00000000000a'', ''s3-guard-1'', repeat(''a'', 64), ''amazon'', ''33b00000-0000-4000-8000-000000000001'', ''{}'')', '42501', 'tenant guard, import log');
SELECT public.s3_fails('UPDATE public.order_pack_verifications SET packed_by = NULL', '42501', 'a scan record is never changed');
SELECT public.s3_fails('UPDATE public.order_import_batches SET summary_json = ''{}''', '42501', 'the import log is never changed');
SELECT public.s3_fails('DELETE FROM public.pick_lists', '42501', 'pick lists are never deleted');
RESET ROLE;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['order_import_batches', 'pick_lists', 'pick_list_orders', 'order_pack_verifications'] LOOP
    IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN RAISE EXCEPTION 'FAIL: % has no forced RLS', t; END IF;
    PERFORM public.s3_is(public.s3_try('app_runtime', format('INSERT INTO public.%I (tenant_id) VALUES (gen_random_uuid())', t)), '42501', 'session writes ' || t);
    PERFORM public.s3_is(public.s3_try('authenticated', format('SELECT 1 FROM public.%I', t)), '42501', 'browser role reads ' || t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- E. Clean-up after 90 days
-- ---------------------------------------------------------------------------
INSERT INTO public.order_import_batches (tenant_id, idempotency_key, request_hash, preset, warehouse_id, summary_json, created_at)
SELECT '13b00000-0000-4000-8000-00000000000a', 's3-retention-' || d, repeat('a', 64), 'amazon', '33b00000-0000-4000-8000-000000000001', '{}', now() - make_interval(days => d) FROM unnest(ARRAY[89, 91]) d;
UPDATE public.orders SET created_at = now() - interval '400 days' WHERE id = current_setting('s3.b')::uuid;
CREATE TEMP TABLE kept AS SELECT (SELECT count(*) FROM public.orders) o, (SELECT count(*) FROM public.pick_lists) p, (SELECT count(*) FROM public.order_pack_verifications) v, (SELECT count(*) FROM public.stock_ledger) l;
SELECT public.s3_is(((jobs.run_retention_cleanup()->>'order_import_batches')::int >= 1)::text, 'true', 'old import log removed');
SELECT public.s3_is((SELECT string_agg(idempotency_key, ',') FROM public.order_import_batches WHERE idempotency_key LIKE 's3-retention%'), 's3-retention-89', 'only what is older than 90 days');
SELECT public.s3_is((SELECT ((SELECT count(*) FROM public.orders) = o AND (SELECT count(*) FROM public.pick_lists) = p AND (SELECT count(*) FROM public.order_pack_verifications) = v AND (SELECT count(*) FROM public.stock_ledger) = l)::text FROM kept), 'true', 'orders, lists, scans and ledger stay');
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['orders', 'order_items', 'pick_lists', 'pick_list_orders', 'order_pack_verifications', 'stock_ledger'] LOOP
    PERFORM public.s3_is(public.s3_try('retention_worker', format('DELETE FROM public.%I', t)), '42501', 'clean-up role deletes ' || t);
  END LOOP;
END $$;

SELECT ok(true, 'stage 3b orders from files, pick lists, packing scan');
SELECT * FROM finish();
ROLLBACK;
