-- Stage 3A Step 1: batches, FEFO, expired-stock block, batch / balance parity, expiry scan, buying list, stock counts.
-- Same convention as the other suites: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` at the end.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('c3a00000-0000-4000-8000-000000000001', 's3a-test', 'S3A Test', false, 500, 5, 20, 5, 500, 2);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, timezone) VALUES
  ('13a00000-0000-4000-8000-00000000000a', 's3a-test-a', 'S3A Test A', 'IN', 'INR', 'Asia/Kolkata'),
  ('13a00000-0000-4000-8000-00000000000b', 's3a-test-b', 'S3A Test B', 'IN', 'INR', NULL);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('13a00000-0000-4000-8000-00000000000a', 'c3a00000-0000-4000-8000-000000000001', 'active'),
  ('13a00000-0000-4000-8000-00000000000b', 'c3a00000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('23a00000-0000-4000-8000-000000000001', 'admin@s3a.test'), ('23a00000-0000-4000-8000-000000000002', 'ops@s3a.test'),
  ('23a00000-0000-4000-8000-000000000003', 'wh@s3a.test'), ('23a00000-0000-4000-8000-000000000004', 'rep@s3a.test'),
  ('23a00000-0000-4000-8000-000000000005', 'viewer@s3a.test'), ('23a00000-0000-4000-8000-000000000006', 'adminb@s3a.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('13a00000-0000-4000-8000-00000000000a', '23a00000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('13a00000-0000-4000-8000-00000000000a', '23a00000-0000-4000-8000-000000000002', 'operations_manager'),
  ('13a00000-0000-4000-8000-00000000000a', '23a00000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('13a00000-0000-4000-8000-00000000000a', '23a00000-0000-4000-8000-000000000004', 'sales_rep'),
  ('13a00000-0000-4000-8000-00000000000a', '23a00000-0000-4000-8000-000000000005', 'viewer'),
  ('13a00000-0000-4000-8000-00000000000b', '23a00000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('13a00000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "tax_id": "27AAAAA0000A1Z5"}');
INSERT INTO public.warehouses (id, tenant_id, code, name, created_at) VALUES
  ('33a00000-0000-4000-8000-000000000001', '13a00000-0000-4000-8000-00000000000a', 'W1', 'WH One', now() - interval '2 days'),
  ('33a00000-0000-4000-8000-000000000002', '13a00000-0000-4000-8000-00000000000a', 'W2', 'WH Two', now() - interval '1 day'),
  ('33a00000-0000-4000-8000-00000000000b', '13a00000-0000-4000-8000-00000000000b', 'WB', 'WH B', now());
INSERT INTO public.warehouse_bins (id, tenant_id, warehouse_id, code) VALUES
  ('53a00000-0000-4000-8000-000000000001', '13a00000-0000-4000-8000-00000000000a', '33a00000-0000-4000-8000-000000000001', 'A1');
-- 01 MILK (tracked), 02 BOX (plain), 03 GIFT = 2 x MILK + 1 x BOX, 04 MADE (buy when ordered), 05 NEW (never stocked, reorder 6).
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, hsn_sac, is_bundle, track_inventory, track_expiry, replenishment_mode, reorder_point) VALUES
  ('43a00000-0000-4000-8000-000000000001', '13a00000-0000-4000-8000-00000000000a', 'MILK', 'Milk', 40, 100, '6109', false, true, true, 'keep_in_stock', 0),
  ('43a00000-0000-4000-8000-000000000002', '13a00000-0000-4000-8000-00000000000a', 'BOX', 'Box', 20, 50, '6109', false, true, false, 'keep_in_stock', 0),
  ('43a00000-0000-4000-8000-000000000003', '13a00000-0000-4000-8000-00000000000a', 'GIFT', 'Gift set', NULL, 240, '6109', true, false, false, 'keep_in_stock', 0),
  ('43a00000-0000-4000-8000-000000000004', '13a00000-0000-4000-8000-00000000000a', 'MADE', 'Made to order', 70, 150, '6109', false, true, false, 'buy_when_ordered', 0),
  ('43a00000-0000-4000-8000-000000000005', '13a00000-0000-4000-8000-00000000000a', 'NEW', 'Never stocked', NULL, 10, '6109', false, true, false, 'keep_in_stock', 6),
  ('43a00000-0000-4000-8000-00000000000b', '13a00000-0000-4000-8000-00000000000b', 'PB', 'Product B', 10, 20, NULL, false, true, true, 'keep_in_stock', 0);
INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) VALUES
  ('13a00000-0000-4000-8000-00000000000a', '43a00000-0000-4000-8000-000000000003', '43a00000-0000-4000-8000-000000000001', 2),
  ('13a00000-0000-4000-8000-00000000000a', '43a00000-0000-4000-8000-000000000003', '43a00000-0000-4000-8000-000000000002', 1);
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('73a00000-0000-4000-8000-000000000001', '13a00000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', ARRAY['33a00000-0000-4000-8000-000000000001']::uuid[]);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('83a00000-0000-4000-8000-000000000001', '13a00000-0000-4000-8000-00000000000a', '43a00000-0000-4000-8000-000000000001', '73a00000-0000-4000-8000-000000000001', 'S-MILK'),
  ('83a00000-0000-4000-8000-000000000003', '13a00000-0000-4000-8000-00000000000a', '43a00000-0000-4000-8000-000000000003', '73a00000-0000-4000-8000-000000000001', 'S-GIFT');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('93a00000-0000-4000-8000-000000000001', '13a00000-0000-4000-8000-00000000000a', '73a00000-0000-4000-8000-000000000001', '83a00000-0000-4000-8000-000000000001', '43a00000-0000-4000-8000-000000000001', 'live'),
  ('93a00000-0000-4000-8000-000000000003', '13a00000-0000-4000-8000-00000000000a', '73a00000-0000-4000-8000-000000000001', '83a00000-0000-4000-8000-000000000003', '43a00000-0000-4000-8000-000000000003', 'live');
INSERT INTO public.suppliers (id, tenant_id, name, currency) VALUES
  ('a3a00000-0000-4000-8000-000000000001', '13a00000-0000-4000-8000-00000000000a', 'Dairy Co', 'INR');
INSERT INTO public.supplier_products (tenant_id, supplier_id, product_id, default_price, is_preferred) VALUES
  ('13a00000-0000-4000-8000-00000000000a', 'a3a00000-0000-4000-8000-000000000001', '43a00000-0000-4000-8000-000000000001', 35, true);

GRANT app_login TO postgres;
CREATE FUNCTION public.s3_as(p_user text, p_tenant uuid DEFAULT '13a00000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(('23a00000-0000-4000-8000-00000000000' || p_user)::uuid, p_tenant);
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
  FROM public.stock_batches WHERE warehouse_id = ('33a00000-0000-4000-8000-00000000000' || p_wh)::uuid AND product_id = ('43a00000-0000-4000-8000-00000000000' || p_product)::uuid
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
  SELECT jsonb_build_object('channel', 'manual', 'warehouse_id', '33a00000-0000-4000-8000-00000000000' || p_wh, 'confirm', p_confirm, 'place_of_supply', '27',
    'lines', jsonb_build_array(jsonb_build_object('product_id', '43a00000-0000-4000-8000-00000000000' || p_product, 'quantity', p_qty, 'unit_price', 100, 'discount', 0,
      'taxable_value', p_qty * 100, 'tax_rate', 18, 'tax_amount', p_qty * 18, 'line_total', p_qty * 118,
      'tax_components', jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', 9, 'amount', p_qty * 9), jsonb_build_object('code', 'SGST', 'rate', 9, 'amount', p_qty * 9)))),
    'totals', jsonb_build_object('subtotal', p_qty * 100, 'tax_total', p_qty * 18, 'discount_total', 0, 'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', p_qty * 118));
$$;
CREATE FUNCTION public.s3_move(p_order uuid, p_to text, p_key text, p_condition text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.rpc_order_transition(p_order, p_to, (SELECT updated_at FROM public.orders WHERE id = p_order), CASE WHEN p_to = 'cancelled' THEN 'changed mind' END, p_condition, NULL, NULL, p_key);
END $$;

-- ---------------------------------------------------------------------------
-- A. Constraints, tenant guard, toggle lock
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  T constant text := '13a00000-0000-4000-8000-00000000000a';
  W constant text := '33a00000-0000-4000-8000-000000000001';
  M constant text := '43a00000-0000-4000-8000-000000000001';
  q constant text := 'INSERT INTO public.stock_batches (tenant_id, warehouse_id, product_id, batch_number, mfg_date, expiry_date, available_qty) VALUES (%L, %L, %L, %L, %L, %L, %s)';
BEGIN
  PERFORM public.s3_fails(format(q, T, W, M, 'X', '2030-02-01', '2030-01-01', '0'), '23514', 'made after it expires');
  PERFORM public.s3_fails(format(q, T, W, M, 'X', NULL, '2030-01-01', '-1'), '23514', 'negative batch');
  PERFORM public.s3_fails(format(q, T, W, M, ' X', NULL, '2030-01-01', '0'), '23514', 'untrimmed batch number');
  PERFORM public.s3_fails(format(q, T, '33a00000-0000-4000-8000-00000000000b', M, 'X', NULL, '2030-01-01', '0'), '23503', 'another tenant''s warehouse');
  PERFORM public.s3_fails(format(q || '; ' || q, T, W, M, 'Dup', NULL, '2030-01-01', '0', T, W, M, 'dUP', NULL, '2030-01-01', '0'), '23505', 'same batch in other capitals');
  PERFORM public.s3_fails('UPDATE public.products SET track_expiry = true WHERE sku = ''GIFT'' AND tenant_id = ''' || T || '''', 'OM022', 'combo tracks expiry', 'track_expiry');
  PERFORM public.s3_fails('UPDATE public.products SET track_inventory = false WHERE sku = ''PB''', 'OM022', 'untracked product with expiry', 'track_expiry');
  PERFORM public.s3_fails('UPDATE public.products SET expiry_warning_days = 366 WHERE sku = ''MILK'' AND tenant_id = ''' || T || '''', '23514', 'warning days over a year');
  PERFORM public.s3_fails('UPDATE public.products SET replenishment_mode = ''x'' WHERE sku = ''MILK'' AND tenant_id = ''' || T || '''', '23514', 'unknown mode');
END $$;
SELECT public.s3_as('3');
SET LOCAL ROLE ledger_writer;
SELECT public.s3_fails('INSERT INTO public.stock_batches (tenant_id, warehouse_id, product_id, batch_number, expiry_date) VALUES (''13a00000-0000-4000-8000-00000000000b'', ''33a00000-0000-4000-8000-00000000000b'', ''43a00000-0000-4000-8000-00000000000b'', ''X'', ''2030-01-01'')', '42501', 'tenant guard');
SELECT public.s3_fails('UPDATE public.stock_batches SET expiry_date = ''2040-01-01''', '42501', 'the identity of a batch is fixed');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- B. Stock-in needs a batch; plain products are untouched
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  W1 constant uuid := '33a00000-0000-4000-8000-000000000001';
  M constant uuid := '43a00000-0000-4000-8000-000000000001';
  X constant uuid := '43a00000-0000-4000-8000-000000000002';
  D date := public.s3_today();
  adj constant text := 'SELECT * FROM app.rpc_stock_adjust(''33a00000-0000-4000-8000-000000000001'', %L, ''available'', %s, %L, ''r'', NULL, %L, %L)';
  r record;
BEGIN
  PERFORM public.s3_fails(format(adj, M, '5', 'receipt', 's3-in-none', NULL), 'OM037', 'tracked stock-in without a batch', 'batch_required');
  PERFORM public.s3_fails(format(adj, M, '5', 'receipt', 's3-in-half', '[{"batch_number": "B1", "quantity": "5"}]'), 'OM037', 'no expiry date', 'batch_required');
  PERFORM public.s3_fails(format(adj, M, '5', 'receipt', 's3-in-sum', jsonb_build_array(public.s3_b('B1', 9, '4'))), 'OM038', 'batches add up to less', 'batch_quantity_mismatch');
  PERFORM public.s3_fails(format(adj, M, '5', 'receipt', 's3-in-sum2', jsonb_build_array(public.s3_b('B1', 9, '6'))), 'OM038', 'batches add up to more', 'batch_quantity_mismatch');
  PERFORM public.s3_fails(format(adj, M, '5', 'receipt', 's3-in-date', '[{"batch_number": "B1", "expiry_date": "2030-02-31", "quantity": "5"}]'), '22023', 'a day that does not exist', 'batches');
  PERFORM public.s3_fails(format(adj, X, '5', 'receipt', 's3-in-plain', jsonb_build_array(public.s3_b('B1', 9, '5'))), 'OM038', 'batch on a plain product', 'expiry_not_tracked');

  PERFORM app.rpc_stock_adjust(W1, X, 'available', 50, 'opening', NULL, NULL, 's3-box-open');
  PERFORM public.s3_is((SELECT (request - 'op_type')::text FROM public.stock_operations WHERE idempotency_key = 's3-box-open'),
    (jsonb_build_object('warehouse_id', W1, 'product_id', X, 'bucket', 'available', 'quantity', '50.0000', 'movement_type', 'opening'))::text, 'plain request is unchanged');
  PERFORM public.s3_is((SELECT concat_ws('|', idempotency_key, batch_id) FROM public.stock_ledger WHERE product_id = X), 'op:s3-box-open:1', 'plain ledger row is unchanged');

  -- Later expiry first, on purpose; one receipt with two batches; one expired batch.
  PERFORM app.rpc_stock_adjust(W1, M, 'available', 10, 'receipt', NULL, NULL, 's3-in-late', jsonb_build_array(public.s3_b('LATE', 60, '10')));
  SELECT * INTO r FROM app.rpc_stock_adjust(W1, M, 'available', 9, 'receipt', NULL, NULL, 's3-in-two', jsonb_build_array(public.s3_b('SOON', 5, '4'), public.s3_b('MID', 30, '5', '{"mfg_date": "2020-01-01"}')));
  PERFORM public.s3_is((SELECT string_agg(idempotency_key, ' ' ORDER BY seq) FROM public.stock_ledger WHERE movement_group_id = r.operation_id), 'op:s3-in-two:1 op:s3-in-two:1.b2', 'one row per batch');
  IF NOT (SELECT x.replayed FROM app.rpc_stock_adjust(W1, M, 'available', 9, 'receipt', NULL, NULL, 's3-in-two', jsonb_build_array(public.s3_b('SOON', 5, '4'), public.s3_b('MID', 30, '5', '{"mfg_date": "2020-01-01"}'))) x) THEN
    RAISE EXCEPTION 'FAIL: replay';
  END IF;
  PERFORM public.s3_fails(format(adj, M, '9', 'receipt', 's3-in-two', jsonb_build_array(public.s3_b('SOON', 5, '9'))), 'OM003', 'same key, other batches');
  PERFORM app.rpc_stock_adjust(W1, M, 'available', 3, 'adjustment', 'found', NULL, 's3-in-old', jsonb_build_array(public.s3_b('OLD', -1, '3')));
  PERFORM public.s3_fails(format(adj, M, '1', 'receipt', 's3-in-mfg', jsonb_build_array(public.s3_b('mid', 30, '1', '{"mfg_date": "2020-01-02"}'))), 'OM038', 'other manufacturing date', 'mfg_date_mismatch');
  PERFORM public.s3_is(public.s3_batches(), 'OLD:3/0/0/0 SOON:4/0/0/0 MID:5/0/0/0 LATE:10/0/0/0', 'stock per batch');

  -- Expired units count nowhere they could be sold.
  PERFORM public.s3_is(concat_ws('|', app.sellable_units('13a00000-0000-4000-8000-00000000000a', M)::float, app.stock_expired_qty('13a00000-0000-4000-8000-00000000000a', W1, M)::float,
    (SELECT available::float FROM public.stock_balances WHERE product_id = M), app.sellable_units('13a00000-0000-4000-8000-00000000000a', '43a00000-0000-4000-8000-000000000003')::float), '19|3|22|9', 'sellable, expired, on hand, combos');
  -- Good through the expiry date itself.
  PERFORM app.rpc_stock_adjust(W1, M, 'available', 1, 'receipt', NULL, NULL, 's3-in-today', jsonb_build_array(public.s3_b('TODAY', 0, '1')));
  PERFORM public.s3_is(app.stock_sellable('13a00000-0000-4000-8000-00000000000a', W1, M)::float::text, '20', 'expires today: still sellable');
  PERFORM public.s3_fails(format(adj, M, '-1', 'adjustment', 's3-out-none', NULL), 'OM037', 'write-off without a batch', 'batch_required');
  PERFORM public.s3_fails(format(adj, M, '-1', 'adjustment', 's3-out-ghost', jsonb_build_array(public.s3_b('GHOST', 1, '1'))), 'OM038', 'write-off of an unknown batch', 'batch_not_here');
  PERFORM app.rpc_stock_adjust(W1, M, 'available', -1, 'adjustment', 'sample', NULL, 's3-out-today', jsonb_build_array(public.s3_b('today', 0, '1')));
  -- Staff can write an expired batch off.
  PERFORM app.rpc_stock_move_bucket(W1, M, 'available', 'damaged', 1, 'expired', NULL, 's3-mv-old', jsonb_build_array(jsonb_build_object('batch_id', (SELECT id FROM public.stock_batches WHERE batch_number = 'OLD'), 'quantity', '1')));
  PERFORM public.s3_is(public.s3_batches(), 'OLD:2/0/1/0 SOON:4/0/0/0 MID:5/0/0/0 LATE:10/0/0/0', 'expired unit moved to damaged');
  PERFORM public.s3_parity('stock-in');
END $$;
RESET ROLE;
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
SELECT public.s3_fails('UPDATE public.products SET track_expiry = false WHERE sku = ''MILK''', 'OM039', 'tracking off with stock', 'track_expiry');
SELECT public.s3_fails('UPDATE public.products SET track_expiry = true WHERE sku = ''BOX''', 'OM039', 'tracking on with stock', 'track_expiry');
SELECT public.s3_fails('UPDATE public.stock_batches SET available_qty = 99', '42501', 'batches are read-only for the app');
SELECT public.s3_fails('INSERT INTO public.stock_count_sessions (tenant_id, warehouse_id, count_number) VALUES (app.current_tenant_id(), ''33a00000-0000-4000-8000-000000000001'', ''X'')', '42501', 'counts are written by RPC only');

-- ---------------------------------------------------------------------------
-- C. FEFO reservation, exact release, expired hard block, combos
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  M constant uuid := '43a00000-0000-4000-8000-000000000001';
  o uuid;
  g uuid;
BEGIN
  SELECT order_id INTO o FROM app.rpc_order_create(public.s3_order('1', 6), 's3-order-1');
  PERFORM public.s3_is(public.s3_batches(), 'OLD:2/0/1/0 SOON:0/4/0/0 MID:3/2/0/0 LATE:10/0/0/0', 'first expiry first, expired skipped');
  PERFORM public.s3_is(public.s3_ledger(o::text), 'reservation available SOON -4, reservation available MID -2, reservation reserved SOON 4, reservation reserved MID 2', 'reservation rows');
  -- New stock with a shorter life arrives; the cancelled order still gives back its own batches.
  PERFORM app.rpc_stock_adjust('33a00000-0000-4000-8000-000000000001', M, 'available', 2, 'receipt', NULL, NULL, 's3-in-fresh', jsonb_build_array(public.s3_b('FAST', 2, '2')));
  PERFORM public.s3_move(o, 'cancelled', 's3-cancel-1');
  PERFORM public.s3_is(public.s3_batches(), 'OLD:2/0/1/0 FAST:2/0/0/0 SOON:4/0/0/0 MID:5/0/0/0 LATE:10/0/0/0', 'exact batches restored');
  PERFORM public.s3_parity('cancel');

  -- 21 unexpired + 2 expired.
  PERFORM public.s3_fails(format('SELECT app.rpc_order_create(%L, ''s3-order-23'')', public.s3_order('1', 23)), 'OM036', 'only enough with expired stock', 'insufficient_unexpired_stock');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_create(%L, ''s3-order-99'')', public.s3_order('2', 99)), 'OM001', 'plain shortage keeps its code', 'available');
  -- Combo: 2 MILK + 1 BOX each. 10 sets fit, 11 do not.
  PERFORM public.s3_fails(format('SELECT app.rpc_order_create(%L, ''s3-order-gift11'')', public.s3_order('3', 11)), 'OM036', 'combo with an expired component', 'insufficient_unexpired_stock');
  SELECT order_id INTO g FROM app.rpc_order_create(public.s3_order('3', 2), 's3-order-gift');
  PERFORM public.s3_is(public.s3_batches(), 'OLD:2/0/1/0 FAST:0/2/0/0 SOON:2/2/0/0 MID:5/0/0/0 LATE:10/0/0/0', 'combo component in FEFO order');
  PERFORM public.s3_move(g, 'shipped', 's3-ship-gift');
  PERFORM public.s3_is(public.s3_batches(), 'OLD:2/0/1/0 SOON:2/0/0/0 MID:5/0/0/0 LATE:10/0/0/0', 'shipped from the reserved batches');
  PERFORM public.s3_is((SELECT string_agg(concat_ws('/', reserved_qty::float, fulfilled_qty::float, returned_qty::float), ' ') FROM public.stock_batch_allocations WHERE reference_id = g), '0/2/0 0/2/0', 'allocation of the shipped combo');
  -- A return decided at the desk goes to what was shipped, shortest life first.
  PERFORM public.s3_move(g, 'return_rto', 's3-rto-gift', 'resellable');
  PERFORM public.s3_is(public.s3_batches(), 'OLD:2/0/1/0 FAST:2/0/0/0 SOON:4/0/0/0 MID:5/0/0/0 LATE:10/0/0/0', 'returned to the shipped batches');
  PERFORM public.s3_parity('combo round trip');
END $$;

-- ---------------------------------------------------------------------------
-- D. A reserved batch expires; reallocation; expired-only stock; channel sees no expired unit
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  o uuid;
  r jsonb;
  u timestamptz;
BEGIN
  SELECT order_id INTO o FROM app.rpc_order_create(public.s3_order('1', 2), 's3-order-exp');
  PERFORM set_config('s3.o', o::text, false);
  PERFORM public.s3_expire('FAST', public.s3_today() - 2);
  PERFORM public.s3_fails(format('SELECT public.s3_move(%L, ''shipped'', ''s3-ship-exp'')', o), 'OM036', 'dispatch of an expired reserved batch', 'reserved_batch_expired');
  u := (SELECT updated_at FROM public.orders WHERE id = o);
  PERFORM public.s3_fails(format('SELECT app.rpc_order_reallocate_batches(%L, now() - interval ''1 day'', ''s3-realloc-old'')', o), 'OM041', 'stale reallocation');
  r := app.rpc_order_reallocate_batches(o, u, 's3-realloc-1');
  PERFORM public.s3_is(public.s3_batches(), 'FAST:2/0/0/0 OLD:2/0/1/0 SOON:2/2/0/0 MID:5/0/0/0 LATE:10/0/0/0', 'expired batch given back, next one held');
  IF NOT (app.rpc_order_reallocate_batches(o, u, 's3-realloc-1')->>'replayed')::boolean THEN RAISE EXCEPTION 'FAIL: reallocation replay'; END IF;
  PERFORM public.s3_move(o, 'shipped', 's3-ship-ok');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_reallocate_batches(%L, %L, ''s3-realloc-2'')', o, (SELECT updated_at FROM public.orders WHERE id = o)), 'OM043', 'nothing held', 'no_reserved_batches');
  PERFORM public.s3_parity('reallocation');

  -- W2 holds nothing but expired units.
  PERFORM app.rpc_stock_transfer_dispatch('33a00000-0000-4000-8000-000000000001', '33a00000-0000-4000-8000-000000000002', '43a00000-0000-4000-8000-000000000001', 1, NULL, 's3-tr-old', jsonb_build_array(jsonb_build_object('batch_id', (SELECT id FROM public.stock_batches WHERE batch_number = 'OLD' AND warehouse_id = '33a00000-0000-4000-8000-000000000001'), 'quantity', '1')));
  PERFORM app.rpc_stock_transfer_receive((SELECT id FROM public.stock_transfers WHERE status = 'in_transit'), 0, 0, NULL, 's3-tr-old-in');
  PERFORM public.s3_is(public.s3_batches('2'), 'OLD:1/0/0/0', 'expired batch parked in W2');
  PERFORM public.s3_fails(format('SELECT app.rpc_order_create(%L, ''s3-order-w2'')', public.s3_order('1', 1, '2')), 'OM036', 'expired stock only', 'expired_stock_only');
END $$;
RESET ROLE;
-- The table trigger refuses it as well, whoever writes the row.
SELECT public.s3_fails($q$INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, batch_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
  SELECT tenant_id, warehouse_id, product_id, id, 'available', -1, 0, 'sale', 's3-direct' FROM public.stock_batches WHERE batch_number = 'OLD' AND available_qty > 0 LIMIT 1$q$, 'OM036', 'direct sale of an expired batch');
SELECT public.s3_fails($q$INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
  VALUES ('13a00000-0000-4000-8000-00000000000a', '33a00000-0000-4000-8000-000000000001', '43a00000-0000-4000-8000-000000000001', 'available', 1, 0, 'receipt', 's3-direct-2')$q$, 'OM037', 'ledger row without a batch');

-- ---------------------------------------------------------------------------
-- E. Transfers and returns with batches
-- ---------------------------------------------------------------------------
SELECT public.s3_as('3');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  W1 constant uuid := '33a00000-0000-4000-8000-000000000001';
  W2 constant uuid := '33a00000-0000-4000-8000-000000000002';
  M constant uuid := '43a00000-0000-4000-8000-000000000001';
  o text := current_setting('s3.o');
  v_t uuid;
BEGIN
  -- FEFO across two batches: SOON 2 + MID 2. Damage in a mixed parcel must name its batch.
  SELECT transfer_id INTO v_t FROM app.rpc_stock_transfer_dispatch(W1, W2, M, 4, NULL, 's3-trf-1');
  PERFORM public.s3_is(public.s3_batches('2'), 'OLD:1/0/0/0 SOON:0/0/0/2 MID:0/0/0/2', 'batches in transit');
  PERFORM public.s3_fails(format('SELECT * FROM app.rpc_stock_transfer_receive(%L, 1, 0, NULL, ''s3-tr-1-dmg'')', v_t), 'OM037', 'damage without a batch', 'batch_required');
  PERFORM public.s3_fails(format('SELECT * FROM app.rpc_stock_transfer_receive(%L, 1, 0, NULL, ''s3-tr-1-over'', %L)', v_t,
    jsonb_build_array(public.s3_b('SOON', 5, '3'), public.s3_b('MID', 30, '1', '{"bucket": "damaged"}'))), 'OM038', 'more of a batch than was sent', 'batch_quantity_mismatch');
  PERFORM app.rpc_stock_transfer_receive(v_t, 1, 1, 'one missing', 's3-tr-1-in', jsonb_build_array(public.s3_b('SOON', 5, '2'), public.s3_b('MID', 30, '1', '{"bucket": "damaged"}')));
  PERFORM public.s3_is(public.s3_batches('2'), 'OLD:1/0/0/0 SOON:2/0/0/0 MID:0/0/1/0', 'received per batch, one lost');
  -- Cancelled transfer: back to the very same batches.
  SELECT transfer_id INTO v_t FROM app.rpc_stock_transfer_dispatch(W1, W2, M, 5, NULL, 's3-trf-2');
  PERFORM app.rpc_stock_transfer_cancel(v_t, 'wrong van', 's3-tr-2-no');
  PERFORM public.s3_is(public.s3_batches(), 'FAST:2/0/0/0 OLD:1/0/1/0 MID:3/0/0/0 LATE:10/0/0/0', 'cancelled transfer restores batches');
  PERFORM public.s3_parity('transfers');

  -- Goods in hand going back on sale: the batch is read off the pack and must be one the order shipped (SOON 2).
  PERFORM public.s3_fails(format('SELECT * FROM app.rpc_stock_return(%L, %L, 1, ''resellable'', ''order'', %L, NULL, NULL, NULL, ''s3-ret-none'')', W1, M, o), 'OM037', 'sellable return without a batch', 'batch_required');
  PERFORM public.s3_fails(format('SELECT * FROM app.rpc_stock_return(%L, %L, 1, ''resellable'', ''order'', %L, NULL, NULL, NULL, ''s3-ret-bad'', %L)', W1, M, o, jsonb_build_array(public.s3_b('LATE', 60, '1'))), 'OM038', 'a batch the order never had', 'batch_not_in_order');
  PERFORM app.rpc_stock_return(W1, M, 1, 'resellable', 'order', o, NULL, NULL, NULL, 's3-ret-1', jsonb_build_array(public.s3_b('SOON', 5, '1')));
  PERFORM app.rpc_stock_return(W1, M, 1, 'damaged', 'order', o, NULL, 'crushed', NULL, 's3-ret-2');
  PERFORM public.s3_is(public.s3_batches(), 'FAST:2/0/0/0 OLD:1/0/1/0 SOON:1/0/1/0 MID:3/0/0/0 LATE:10/0/0/0', 'returns per batch');
  PERFORM public.s3_is((SELECT returned_qty::float::text FROM public.stock_batch_allocations WHERE reference_id = o::uuid AND fulfilled_qty > 0), '2', 'returned quantity on the allocation');
  PERFORM public.s3_parity('returns');
END $$;
RESET ROLE;

-- RTO parcel, combo with a tracked component.
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  g uuid;
BEGIN
  SELECT order_id INTO g FROM app.rpc_order_create(public.s3_order('3', 1), 's3-order-rto');
  PERFORM public.s3_move(g, 'shipped', 's3-ship-rto');
  PERFORM set_config('s3.g', g::text, false);
END $$;
RESET ROLE;
INSERT INTO public.shipments (tenant_id, order_id, provider, route, status, awb)
VALUES ('13a00000-0000-4000-8000-00000000000a', current_setting('s3.g')::uuid, 'manual_transport', 'manual', 'rto_in_transit', 'S3A-RTO-0001');
SELECT public.s3_as('3');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  M constant text := '43a00000-0000-4000-8000-000000000001';
  p jsonb := jsonb_build_object('awb', 'S3A-RTO-0001', 'items', jsonb_build_array(jsonb_build_object('order_item_id',
    (SELECT id FROM public.order_items WHERE order_id = current_setting('s3.g')::uuid), 'available_qty', '1')));
  v_good jsonb;
BEGIN
  -- The order shipped SOON 1 + MID 1.
  PERFORM public.s3_fails(format('SELECT app.rpc_rto_receive(%L, ''s3-rto-none'')', p), 'OM037', 'RTO restock without batches', 'batch_required');
  v_good := p || jsonb_build_object('batches', jsonb_build_array(public.s3_b('SOON', 5, '1', jsonb_build_object('product_id', M)), public.s3_b('MID', 30, '1', jsonb_build_object('product_id', M))));
  PERFORM public.s3_fails(format('SELECT app.rpc_rto_receive(%L, ''s3-rto-short'')', jsonb_set(v_good, '{batches,1}', public.s3_b('MID', 30, '2', jsonb_build_object('product_id', M)))), 'OM038', 'RTO batches do not add up');
  PERFORM app.rpc_rto_receive(v_good, 's3-rto-ok');
  IF NOT (app.rpc_rto_receive(v_good, 's3-rto-ok')->>'replayed')::boolean THEN RAISE EXCEPTION 'FAIL: RTO replay'; END IF;
  PERFORM public.s3_is(public.s3_batches(), 'FAST:2/0/0/0 OLD:1/0/1/0 SOON:1/0/1/0 MID:3/0/0/0 LATE:10/0/0/0', 'RTO into the shipped batches');
  PERFORM public.s3_parity('RTO');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- F. CSV stock-in
-- ---------------------------------------------------------------------------
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  D text := (public.s3_today() + 90)::text;
  r jsonb;
BEGIN
  r := app.rpc_catalog_import(jsonb_build_array(
    jsonb_build_object('row', 1, 'sku', 'MILK', 'stock_qty', '5'),
    jsonb_build_object('row', 2, 'sku', 'BOX', 'stock_qty', '5', 'batch_number', 'B', 'expiry_date', D),
    jsonb_build_object('row', 3, 'sku', 'MILK', 'warehouse_code', 'W2', 'stock_qty', '5', 'batch_number', 'B'),
    jsonb_build_object('row', 4, 'sku', 'MILK', 'batch_number', 'B', 'expiry_date', D),
    jsonb_build_object('row', 5, 'sku', 'MILK', 'stock_qty', '5', 'batch_number', 'B5', 'expiry_date', D, 'mfg_date', '2099-01-01')), false, NULL);
  PERFORM public.s3_is((SELECT string_agg(e->'errors'->0->>'code', ' ' ORDER BY (e->>'row')::int) FROM jsonb_array_elements(r->'rows') e),
    'batch_required expiry_not_tracked batch_incomplete batch_needs_stock mfg_after_expiry', 'CSV batch errors');
  r := app.rpc_catalog_import(jsonb_build_array(
    jsonb_build_object('row', 1, 'sku', 'CURD', 'name', 'Curd', 'selling_price', '30', 'stock_qty', '5', 'batch_number', 'C1', 'expiry_date', D),
    jsonb_build_object('row', 2, 'sku', 'CURD', 'stock_qty', '7', 'batch_number', 'C2', 'expiry_date', D),
    jsonb_build_object('row', 3, 'sku', 'CURD', 'stock_qty', '7', 'batch_number', 'c2', 'expiry_date', D)), false, NULL);
  PERFORM public.s3_is(r->'rows'->2->'errors'->0->>'code', 'duplicate_row', 'same batch twice');
  r := app.rpc_catalog_import(jsonb_build_array(
    jsonb_build_object('row', 1, 'sku', 'CURD', 'name', 'Curd', 'selling_price', '30', 'stock_qty', '5', 'batch_number', 'C1', 'expiry_date', D),
    jsonb_build_object('row', 2, 'sku', 'CURD', 'stock_qty', '7', 'batch_number', 'C2', 'expiry_date', D)), true, 's3-csv-0001');
  PERFORM public.s3_is(r->>'status', 'committed', 'CSV commit');
  PERFORM public.s3_is((SELECT string_agg(s.batch_number || ':' || s.available_qty::float, ' ' ORDER BY s.batch_number) FROM public.stock_batches s JOIN public.products p ON p.id = s.product_id AND p.sku = 'CURD' AND p.track_expiry), 'C1:5 C2:7', 'a new SKU with batches tracks expiry');
  PERFORM public.s3_parity('CSV');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- G. Goods receipt with batches; buying list and one-click draft
-- ---------------------------------------------------------------------------
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  W1 constant uuid := '33a00000-0000-4000-8000-000000000001';
  M constant uuid := '43a00000-0000-4000-8000-000000000001';
  S constant uuid := 'a3a00000-0000-4000-8000-000000000001';
  v_po jsonb;
  v_item uuid;
  v_p jsonb;
  v_list jsonb;
  v_draft jsonb;
BEGIN
  v_po := app.rpc_po_save(jsonb_build_object('supplier_id', S, 'warehouse_id', W1, 'currency', 'INR', 'lines', jsonb_build_array(jsonb_build_object('product_id', M, 'quantity', '6', 'unit_price', '35'))), NULL, NULL, 's3-po-0001');
  PERFORM app.rpc_po_transition((v_po->>'purchase_order_id')::uuid, 'send', NULL, (SELECT updated_at FROM public.purchase_orders WHERE id = (v_po->>'purchase_order_id')::uuid));
  SELECT id INTO v_item FROM public.purchase_order_items WHERE purchase_order_id = (v_po->>'purchase_order_id')::uuid;
  PERFORM public.s3_is(app.po_receiving_detail((v_po->>'purchase_order_id')::uuid)->'lines'->0->>'track_expiry', 'true', 'receiving screen knows a batch is needed');
  PERFORM public.s3_fails(format('SELECT app.rpc_po_receive(%L, %L, NULL, NULL, NULL, ''s3-rcv-none'')', v_po->>'purchase_order_id', jsonb_build_array(jsonb_build_object('item_id', v_item, 'quantity', '5'))), 'OM037', 'receipt without batches', 'batch_required');
  PERFORM public.s3_fails(format('SELECT app.rpc_po_receive(%L, %L, NULL, NULL, NULL, ''s3-rcv-sum'')', v_po->>'purchase_order_id',
    jsonb_build_array(jsonb_build_object('item_id', v_item, 'quantity', '5', 'batches', jsonb_build_array(public.s3_b('P1', 40, '4'))))), 'OM038', 'receipt batches do not add up', 'batch_quantity_mismatch');
  PERFORM app.rpc_po_receive((v_po->>'purchase_order_id')::uuid, jsonb_build_array(jsonb_build_object('item_id', v_item, 'quantity', '5', 'batches',
    jsonb_build_array(public.s3_b('P1', 40, '3'), public.s3_b('P2', 41, '2')))), NULL, NULL, NULL, 's3-rcv-ok');
  PERFORM public.s3_is(public.s3_batches(), 'FAST:2/0/0/0 OLD:1/0/1/0 SOON:1/0/1/0 MID:3/0/0/0 P1:3/0/0/0 P2:2/0/0/0 LATE:10/0/0/0', 'two batches on one receipt line');
  PERFORM public.s3_parity('goods receipt');

  -- Sellable 19, 3 expired on the shelf, 1 still on order: 20 < 25, so buy max(reorder 4, shortfall 5).
  PERFORM app.rpc_stock_set_reorder(W1, M, 25, 4, '53a00000-0000-4000-8000-000000000001');
  PERFORM app.rpc_order_create(public.s3_order('4', 3, '1', false), 's3-order-made');
  v_list := app.buying_list_facts();
  PERFORM public.s3_is((SELECT string_agg(concat_ws('/', e->>'sku', e->>'warehouse_code', (e->>'demand_qty')::float, (e->>'available_qty')::float, (e->>'expired_qty')::float, (e->>'on_order_qty')::float, (e->>'reorder_point')::float, coalesce(e->>'supplier_name', '-'), coalesce(e->>'supplier_price', '-')), ' ')
    FROM jsonb_array_elements(v_list->'items') e), 'MADE/W1/3/0/0/0/0/-/- MILK/W1/0/19/3/1/25/Dairy Co/35.0000 NEW/W1/0/0/0/0/6/-/-', 'buying list facts');
  v_p := jsonb_build_object('supplier_id', S, 'warehouse_id', W1, 'lines', jsonb_build_array(jsonb_build_object('product_id', M, 'quantity', '5'), jsonb_build_object('product_id', '43a00000-0000-4000-8000-000000000004', 'quantity', '3'),
    jsonb_build_object('product_id', '43a00000-0000-4000-8000-000000000005', 'quantity', '6')));
  PERFORM public.s3_fails(format('SELECT app.rpc_buying_list_draft_po(%L, false, ''s3-buy-stale'')', v_p), 'OM041', 'line no longer on the list', 'buying_list_changed');
  v_draft := app.rpc_buying_list_draft_po(v_p, true, 's3-buy-0001');
  PERFORM public.s3_is(concat_ws('|', v_draft->>'status', v_draft->>'unpriced_skus', (SELECT string_agg(sku || '@' || unit_price::float, ' ' ORDER BY line_no) FROM public.purchase_order_items WHERE purchase_order_id = (v_draft->>'purchase_order_id')::uuid)),
    'draft|["NEW"]|MILK@35 MADE@70 NEW@0', 'draft priced from supplier, then own cost');
  PERFORM public.s3_is(app.rpc_buying_list_draft_po(v_p, false, 's3-buy-0001')->>'purchase_order_id', v_draft->>'purchase_order_id', 'replay after the list moved on');
  PERFORM public.s3_is(jsonb_array_length(app.buying_list_facts()->'items')::text, '0', 'drafted lines leave the list');
END $$;
RESET ROLE;
SELECT public.s3_as('3');
SET LOCAL ROLE app_runtime;
SELECT public.s3_fails('SELECT app.rpc_buying_list_draft_po(''{}'', true, ''s3-buy-staff'')', '42501', 'staff drafts a purchase order');
RESET ROLE;
UPDATE public.purchase_orders SET deleted_at = now() WHERE tenant_id = '13a00000-0000-4000-8000-00000000000a' AND status = 'draft';
SELECT public.s3_as('3');
SET LOCAL ROLE app_runtime;
SELECT public.s3_is((SELECT string_agg(DISTINCT concat_ws('/', coalesce(e->>'supplier_price', '-'), coalesce(e->>'unit_cost', '-'), coalesce(e->>'supplier_currency', '-')), ' ') FROM jsonb_array_elements(app.buying_list_facts()->'items') e), '-/-/-', 'staff sees no cost');
RESET ROLE;
SELECT public.s3_as('4');
SET LOCAL ROLE app_runtime;
SELECT public.s3_fails('SELECT app.buying_list_facts()', '42501', 'sales rep opens the buying list');
SELECT public.s3_is((SELECT count(*)::text FROM public.stock_count_sessions), '0', 'sales rep sees no counts');
SELECT public.s3_is((SELECT count(*)::text FROM public.stock_batch_allocations), '0', 'sales rep sees no allocations');
RESET ROLE;

-- Combo demand on a buy-when-ordered component.
UPDATE public.products SET replenishment_mode = 'buy_when_ordered' WHERE id = '43a00000-0000-4000-8000-000000000002';
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
SELECT app.rpc_order_create(public.s3_order('3', 60, '1', false), 's3-order-many');
SELECT public.s3_is((SELECT concat_ws('/', (e->>'demand_qty')::float, (e->>'combo_demand_qty')::float, (e->>'available_qty')::float) FROM jsonb_array_elements(app.buying_list_facts()->'items') e WHERE e->>'sku' = 'BOX'), '60/60/50', 'combo demand is exploded');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- H. Stock counts
-- ---------------------------------------------------------------------------
SELECT public.s3_as('3');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  W1 constant uuid := '33a00000-0000-4000-8000-000000000001';
  r jsonb;
  s uuid;
  n integer;
BEGIN
  PERFORM public.s3_fails('SELECT app.rpc_stock_count_create(''{"warehouse_id": "33a00000-0000-4000-8000-00000000000b"}'', ''s3-count-far'')', 'OM002', 'count in another tenant''s warehouse', 'warehouse_id');
  -- By bin: only MILK sits in A1. One line per batch with units on the shelf.
  r := app.rpc_stock_count_create(jsonb_build_object('warehouse_id', W1, 'bin_id', '53a00000-0000-4000-8000-000000000001'), 's3-count-bin');
  PERFORM public.s3_is(concat_ws('|', r->>'count_number', r->>'line_count'), 'SC-000001|7', 'bin count');
  PERFORM app.rpc_stock_count_cancel((r->>'session_id')::uuid, (SELECT updated_at FROM public.stock_count_sessions WHERE id = (r->>'session_id')::uuid), 'wrong bin');
  r := app.rpc_stock_count_create(jsonb_build_object('warehouse_id', W1, 'product_ids', jsonb_build_array('43a00000-0000-4000-8000-000000000001', '43a00000-0000-4000-8000-000000000002')), 's3-count-1');
  s := (r->>'session_id')::uuid;
  PERFORM set_config('s3.s', s::text, false);
  PERFORM public.s3_is((app.rpc_stock_count_create(jsonb_build_object('warehouse_id', W1, 'product_ids', jsonb_build_array('43a00000-0000-4000-8000-000000000001', '43a00000-0000-4000-8000-000000000002')), 's3-count-1'))->>'session_id', s::text, 'double click');
  PERFORM public.s3_is((SELECT string_agg(coalesce(b.batch_number, 'BOX') || ':' || l.expected_qty::float, ' ' ORDER BY b.expiry_date NULLS FIRST, b.batch_number) FROM public.stock_count_lines l LEFT JOIN public.stock_batches b ON b.id = l.batch_id WHERE l.session_id = s),
    'BOX:50 FAST:2 OLD:1 SOON:1 MID:3 P1:3 P2:2 LATE:10', 'expected per batch');
  PERFORM public.s3_fails(format('SELECT app.rpc_stock_count_submit(%L, %L, true)', s, (SELECT updated_at FROM public.stock_count_sessions WHERE id = s)), 'OM035', 'nothing counted', 'uncounted_lines');

  -- LATE one short, MID exact, BOX two more, and a batch nobody knew about.
  r := app.rpc_stock_count_save(s, (SELECT jsonb_agg(jsonb_build_object('line_id', l.id, 'counted_qty', CASE coalesce(b.batch_number, 'BOX') WHEN 'LATE' THEN '9' WHEN 'MID' THEN '3' ELSE '52' END, 'reason', 'shelf check'))
    FROM public.stock_count_lines l LEFT JOIN public.stock_batches b ON b.id = l.batch_id WHERE l.session_id = s AND coalesce(b.batch_number, 'BOX') IN ('LATE', 'MID', 'BOX')));
  PERFORM public.s3_is(concat_ws('|', r->>'status', r->>'saved_count', r->>'moved_line_ids'), 'in_progress|3|[]', 'saved');
  PERFORM public.s3_fails(format('SELECT app.rpc_stock_count_save(%L, ''[{"product_id": "43a00000-0000-4000-8000-000000000001", "counted_qty": "4"}]'')', s), 'OM037', 'found units without a batch');
  PERFORM app.rpc_stock_count_save(s, jsonb_build_array(jsonb_build_object('product_id', '43a00000-0000-4000-8000-000000000001', 'counted_qty', '4') || (public.s3_b('FOUND', 20, '1') - 'quantity')));
  PERFORM public.s3_is((SELECT string_agg(variance_qty::float::text, ' ' ORDER BY variance_qty) FROM public.stock_count_lines WHERE session_id = s), '-1 0 2 4', 'variances');
  PERFORM public.s3_fails(format('SELECT app.rpc_stock_count_submit(%L, %L, false)', s, (SELECT updated_at FROM public.stock_count_sessions WHERE id = s)), 'OM035', 'lines left out', 'uncounted_lines');
  PERFORM app.rpc_stock_count_submit(s, (SELECT updated_at FROM public.stock_count_sessions WHERE id = s), true);
  PERFORM public.s3_fails(format('SELECT app.rpc_stock_count_approve(%L, %L, ''s3-approve-staff'')', s, (SELECT updated_at FROM public.stock_count_sessions WHERE id = s)), '42501', 'staff approves a count');
  SELECT count(*) INTO n FROM public.stock_ledger WHERE movement_type = 'stock_count';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: stock moved before approval'; END IF;
END $$;
RESET ROLE;
DELETE FROM public.sync_jobs WHERE tenant_id = '13a00000-0000-4000-8000-00000000000a';
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  s uuid := current_setting('s3.s')::uuid;
  u timestamptz := (SELECT updated_at FROM public.stock_count_sessions WHERE id = current_setting('s3.s')::uuid);
  o uuid;
  r jsonb;
  v_line uuid;
BEGIN
  -- An order reserves units: they are still on the shelf, so the count holds. A write-off is a real movement.
  SELECT order_id INTO o FROM app.rpc_order_create(public.s3_order('2', 1), 's3-order-mid');
  PERFORM app.rpc_stock_adjust('33a00000-0000-4000-8000-000000000001', '43a00000-0000-4000-8000-000000000002', 'available', -1, 'adjustment', 'broken', NULL, 's3-box-broken');
  PERFORM public.s3_fails(format('SELECT app.rpc_stock_count_approve(%L, %L, ''s3-approve-moved'')', s, u), 'OM035', 'stock moved after the count', 'stock_moved');
  PERFORM public.s3_is((SELECT status FROM public.stock_count_sessions WHERE id = s), 'pending_approval', 'refused approval changes nothing');
  SELECT id INTO v_line FROM public.stock_count_lines WHERE session_id = s AND batch_id IS NULL;
  r := app.rpc_stock_count_save(s, jsonb_build_array(jsonb_build_object('line_id', v_line, 'counted_qty', '51')));
  PERFORM public.s3_is(concat_ws('|', r->>'reopened', r->'moved_line_ids'->>0), 'true|' || v_line, 'a moved line says so');
  -- Counted next to another stock level than the 49 of now: not a recount of this moment.
  r := app.rpc_stock_count_save(s, jsonb_build_array(jsonb_build_object('line_id', v_line, 'counted_qty', '51', 'seen_qty', '48')));
  PERFORM public.s3_is((r->'moved_line_ids'->>0) || (SELECT '|' || expected_qty::float FROM public.stock_count_lines WHERE id = v_line), v_line || '|50', 'a late recount is refused as moved');
  PERFORM app.rpc_stock_count_save(s, jsonb_build_array(jsonb_build_object('line_id', v_line, 'counted_qty', '51', 'seen_qty', '49.0000')));
  PERFORM public.s3_is((SELECT concat_ws('/', expected_qty::float, variance_qty::float) FROM public.stock_count_lines WHERE id = v_line), '49/2', 'recount reads the stock again');
  PERFORM app.rpc_stock_count_submit(s, (SELECT updated_at FROM public.stock_count_sessions WHERE id = s), true);
  PERFORM public.s3_fails(format('SELECT app.rpc_stock_count_approve(%L, %L, ''s3-approve-stale'')', s, now() - interval '1 day'), 'OM041', 'stale approval');
  r := app.rpc_stock_count_approve(s, (SELECT updated_at FROM public.stock_count_sessions WHERE id = s), 's3-approve-ok');
  PERFORM public.s3_is(concat_ws('|', r->>'status', r->>'adjusted_lines', r->>'units_added', r->>'units_removed', r->>'counted_by_approver', r->>'replayed'), 'posted|3|6.0000|1.0000|true|false', 'approval');
  PERFORM public.s3_is(app.rpc_stock_count_approve(s, NULL, 's3-approve-ok')->>'replayed', 'true', 'double approval');
  PERFORM public.s3_is(public.s3_batches(), 'FAST:2/0/0/0 OLD:1/0/1/0 SOON:1/0/1/0 FOUND:4/0/0/0 MID:3/0/0/0 P1:3/0/0/0 P2:2/0/0/0 LATE:9/0/0/0', 'batches after the count');
  PERFORM public.s3_is((SELECT concat_ws('/', available::float, reserved::float) FROM public.stock_balances WHERE product_id = '43a00000-0000-4000-8000-000000000002' AND warehouse_id = '33a00000-0000-4000-8000-000000000001'), '50/1', 'plain product after the count');
  PERFORM public.s3_is((SELECT count(*)::text FROM public.stock_ledger WHERE reference_type = 'stock_count' AND reference_id = s::text AND movement_type = 'stock_count'), '3', 'one ledger row per variance');
  PERFORM public.s3_fails(format('SELECT app.rpc_stock_count_cancel(%L, now(), ''late'')', s), 'OM035', 'cancel a posted count', 'posted');
  PERFORM public.s3_fails(format('SELECT app.rpc_stock_count_save(%L, ''[{"line_id": "%s", "counted_qty": "1"}]'')', s, v_line), 'OM035', 'edit a posted count', 'posted');
  PERFORM public.s3_parity('stock count');

  -- Units held for an order cannot be counted away.
  r := app.rpc_stock_count_create('{"warehouse_id": "33a00000-0000-4000-8000-000000000001", "product_ids": ["43a00000-0000-4000-8000-000000000002"]}', 's3-count-2');
  s := (r->>'session_id')::uuid;
  PERFORM app.rpc_stock_count_save(s, (SELECT jsonb_agg(jsonb_build_object('line_id', id, 'counted_qty', '0')) FROM public.stock_count_lines WHERE session_id = s));
  PERFORM app.rpc_stock_count_submit(s, (SELECT updated_at FROM public.stock_count_sessions WHERE id = s), false);
  PERFORM public.s3_fails(format('SELECT app.rpc_stock_count_approve(%L, %L, ''s3-approve-held'')', s, (SELECT updated_at FROM public.stock_count_sessions WHERE id = s)), 'OM035', 'reserved units counted away', 'variance_exceeds_available');
END $$;
RESET ROLE;
SELECT public.s3_is((SELECT count(*)::text FROM public.sync_jobs WHERE listing_id = '93a00000-0000-4000-8000-000000000001' AND job_type = 'inventory_push' AND status = 'queued'), '1', 'a count updates the sales channels');

-- ---------------------------------------------------------------------------
-- I. Expiry scan: each batch once, digests, channel push
-- ---------------------------------------------------------------------------
DELETE FROM public.sync_jobs WHERE tenant_id = '13a00000-0000-4000-8000-00000000000a';
DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
GRANT sync_worker TO postgres;
SELECT set_config('app.ctx_sig', '', true);
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  v jsonb := app.expiry_scan_due(100);
BEGIN
  IF (v->>'scanned')::integer < 1 OR (v->>'failed')::integer <> 0 THEN RAISE EXCEPTION 'FAIL: scan %', v; END IF;
  PERFORM public.s3_is(app.expiry_scan_due(100)->>'scanned', '0', 'once per day');
END $$;
RESET ROLE;
SELECT public.s3_is((SELECT string_agg(concat_ws('|', event_type, title, deep_link, array_to_string(audience_roles, ',')), E'\n' ORDER BY event_type) FROM public.notifications
    WHERE tenant_id = '13a00000-0000-4000-8000-00000000000a' AND event_type IN ('inventory.expired', 'inventory.expiring_soon')),
  E'inventory.expired|3 batches expired: do not sell|/inventory?expiry=expired|operations_manager,tenant_admin,warehouse_staff\ninventory.expiring_soon|4 batches close to expiry|/inventory?expiry=expiring_soon|operations_manager,tenant_admin,warehouse_staff', 'one digest per event');
SELECT public.s3_is((SELECT count(*)::text FROM public.sync_jobs WHERE tenant_id = '13a00000-0000-4000-8000-00000000000a' AND job_type = 'inventory_push'), '2', 'product and combo listings are refreshed');
-- Next day: one more batch runs out, the ones already announced stay quiet.
SELECT public.s3_expire('P1', public.s3_today() - 1);
UPDATE public.expiry_scan_state SET last_scan_on = last_scan_on - 1, last_scan_at = now() - interval '1 day' WHERE tenant_id = '13a00000-0000-4000-8000-00000000000a';
DELETE FROM public.notifications WHERE tenant_id = '13a00000-0000-4000-8000-00000000000a';
SET LOCAL ROLE sync_worker;
SELECT app.expiry_scan_due(100);
RESET ROLE;
SELECT public.s3_is((SELECT string_agg(title || ' ' || (payload->'batches'->0->>'batch'), '; ') FROM public.notifications WHERE tenant_id = '13a00000-0000-4000-8000-00000000000a' AND event_type LIKE 'inventory.exp%'),
  '1 batch expired: do not sell P1', 'only the new batch is announced');
SELECT public.s3_as('2');
SET LOCAL ROLE app_runtime;
SELECT public.s3_fails('SELECT app.expiry_scan_due(1)', '42501', 'a session runs the scan');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- J. Tenant isolation
-- ---------------------------------------------------------------------------
SELECT public.s3_as('6', '13a00000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
SELECT public.s3_is(concat_ws('|', (SELECT count(*) FROM public.stock_batches), (SELECT count(*) FROM public.stock_batch_allocations), (SELECT count(*) FROM public.stock_count_sessions),
  (SELECT count(*) FROM public.stock_count_lines), jsonb_array_length(app.buying_list_facts()->'items')), '0|0|0|0|0', 'another workspace reads nothing');
SELECT public.s3_fails(format('SELECT app.rpc_stock_count_save(%L, ''[{"line_id": "%s", "counted_qty": "1"}]'')', current_setting('s3.s'), gen_random_uuid()), 'OM002', 'count of another workspace');
SELECT public.s3_fails(format('SELECT app.rpc_order_reallocate_batches(%L, now(), ''s3-realloc-b'')', current_setting('s3.o')), 'OM002', 'order of another workspace');
SELECT public.s3_fails('SELECT * FROM app.rpc_stock_adjust(''33a00000-0000-4000-8000-00000000000b'', ''43a00000-0000-4000-8000-00000000000b'', ''available'', 1, ''receipt'', NULL, NULL, ''s3-b-batch'', ''[{"batch_id": "'
  || (SELECT public.s3_ledger('none') IS NULL)::text || '", "quantity": "1"}]'')', '22P02', 'junk batch id');
RESET ROLE;

SELECT ok(true, 'stage 3a batches, buying list, stock counts');
SELECT * FROM finish();
ROLLBACK;
