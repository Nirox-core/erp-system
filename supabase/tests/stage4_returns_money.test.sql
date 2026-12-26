-- Stage 4 Step 1 (migration 038): returns desk, refunds, supplier returns, payment reminders.
-- Same convention as the other suites: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` at the end.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('c4b00000-0000-4000-8000-000000000001', 'stage4-test', 'S4 Test', false, 500, 5, 20, 5, 500, 2);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, timezone) VALUES
  ('14b00000-0000-4000-8000-00000000000a', 'stage4-test-a', 'S4 Test A', 'IN', 'INR', 'Asia/Kolkata'),
  ('14b00000-0000-4000-8000-00000000000b', 'stage4-test-b', 'S4 Test B', 'IN', 'INR', NULL);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('14b00000-0000-4000-8000-00000000000a', 'c4b00000-0000-4000-8000-000000000001', 'active'),
  ('14b00000-0000-4000-8000-00000000000b', 'c4b00000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('24b00000-0000-4000-8000-000000000001', 'admin@s4.test'), ('24b00000-0000-4000-8000-000000000002', 'ops@s4.test'),
  ('24b00000-0000-4000-8000-000000000003', 'wh@s4.test'), ('24b00000-0000-4000-8000-000000000004', 'rep@s4.test'),
  ('24b00000-0000-4000-8000-000000000005', 'viewer@s4.test'), ('24b00000-0000-4000-8000-000000000006', 'adminb@s4.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('14b00000-0000-4000-8000-00000000000a', '24b00000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('14b00000-0000-4000-8000-00000000000a', '24b00000-0000-4000-8000-000000000002', 'operations_manager'),
  ('14b00000-0000-4000-8000-00000000000a', '24b00000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('14b00000-0000-4000-8000-00000000000a', '24b00000-0000-4000-8000-000000000004', 'sales_rep'),
  ('14b00000-0000-4000-8000-00000000000a', '24b00000-0000-4000-8000-000000000005', 'viewer'),
  ('14b00000-0000-4000-8000-00000000000b', '24b00000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('14b00000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "tax_id": "27AAAAA0000A1Z5"}');
INSERT INTO public.warehouses (id, tenant_id, code, name, created_at) VALUES
  ('34b00000-0000-4000-8000-000000000001', '14b00000-0000-4000-8000-00000000000a', 'W1', 'WH One', now() - interval '2 days'),
  ('34b00000-0000-4000-8000-000000000002', '14b00000-0000-4000-8000-00000000000a', 'W2', 'WH Two', now() - interval '1 day'),
  ('34b00000-0000-4000-8000-00000000000b', '14b00000-0000-4000-8000-00000000000b', 'WB', 'WH B', now());
INSERT INTO public.warehouse_bins (id, tenant_id, warehouse_id, code) VALUES
  ('54b00000-0000-4000-8000-000000000001', '14b00000-0000-4000-8000-00000000000a', '34b00000-0000-4000-8000-000000000001', 'A1');
-- 01 MILK (tracked), 02 BOX (plain), 03 GIFT = 2 x MILK + 1 x BOX, 04 MADE (buy when ordered), 05 NEW (never stocked, reorder 6).
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, hsn_sac, is_bundle, track_inventory, track_expiry, replenishment_mode, reorder_point) VALUES
  ('44b00000-0000-4000-8000-000000000001', '14b00000-0000-4000-8000-00000000000a', 'MILK', 'Milk', 40, 100, '6109', false, true, true, 'keep_in_stock', 0),
  ('44b00000-0000-4000-8000-000000000002', '14b00000-0000-4000-8000-00000000000a', 'BOX', 'Box', 20, 50, '6109', false, true, false, 'keep_in_stock', 0),
  ('44b00000-0000-4000-8000-000000000003', '14b00000-0000-4000-8000-00000000000a', 'GIFT', 'Gift set', NULL, 240, '6109', true, false, false, 'keep_in_stock', 0),
  ('44b00000-0000-4000-8000-000000000004', '14b00000-0000-4000-8000-00000000000a', 'MADE', 'Made to order', 70, 150, '6109', false, true, false, 'buy_when_ordered', 0),
  ('44b00000-0000-4000-8000-000000000005', '14b00000-0000-4000-8000-00000000000a', 'NEW', 'Never stocked', NULL, 10, '6109', false, true, false, 'keep_in_stock', 6),
  ('44b00000-0000-4000-8000-00000000000b', '14b00000-0000-4000-8000-00000000000b', 'PB', 'Product B', 10, 20, NULL, false, true, true, 'keep_in_stock', 0);
INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) VALUES
  ('14b00000-0000-4000-8000-00000000000a', '44b00000-0000-4000-8000-000000000003', '44b00000-0000-4000-8000-000000000001', 2),
  ('14b00000-0000-4000-8000-00000000000a', '44b00000-0000-4000-8000-000000000003', '44b00000-0000-4000-8000-000000000002', 1);
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('74b00000-0000-4000-8000-000000000001', '14b00000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', ARRAY['34b00000-0000-4000-8000-000000000001']::uuid[]);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('84b00000-0000-4000-8000-000000000001', '14b00000-0000-4000-8000-00000000000a', '44b00000-0000-4000-8000-000000000001', '74b00000-0000-4000-8000-000000000001', 'S-MILK'),
  ('84b00000-0000-4000-8000-000000000003', '14b00000-0000-4000-8000-00000000000a', '44b00000-0000-4000-8000-000000000003', '74b00000-0000-4000-8000-000000000001', 'S-GIFT');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('94b00000-0000-4000-8000-000000000001', '14b00000-0000-4000-8000-00000000000a', '74b00000-0000-4000-8000-000000000001', '84b00000-0000-4000-8000-000000000001', '44b00000-0000-4000-8000-000000000001', 'live'),
  ('94b00000-0000-4000-8000-000000000003', '14b00000-0000-4000-8000-00000000000a', '74b00000-0000-4000-8000-000000000001', '84b00000-0000-4000-8000-000000000003', '44b00000-0000-4000-8000-000000000003', 'live');
INSERT INTO public.suppliers (id, tenant_id, name, currency) VALUES
  ('a4b00000-0000-4000-8000-000000000001', '14b00000-0000-4000-8000-00000000000a', 'Dairy Co', 'INR');
INSERT INTO public.supplier_products (tenant_id, supplier_id, product_id, default_price, is_preferred) VALUES
  ('14b00000-0000-4000-8000-00000000000a', 'a4b00000-0000-4000-8000-000000000001', '44b00000-0000-4000-8000-000000000001', 35, true);

GRANT app_login TO postgres;
CREATE FUNCTION public.s4_as(p_user text, p_tenant uuid DEFAULT '14b00000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(('24b00000-0000-4000-8000-00000000000' || p_user)::uuid, p_tenant);
END $$;
CREATE FUNCTION public.s4_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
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
CREATE FUNCTION public.s4_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
-- 'B1:10/0/0/0 B2:...' = available/reserved/damaged/in transit per batch, first expiry first.
CREATE FUNCTION public.s4_batches(p_wh text DEFAULT '1', p_product text DEFAULT '1') RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT string_agg(batch_number || ':' || concat_ws('/', available_qty::float, reserved_qty::float, damaged_qty::float, in_transit_qty::float), ' ' ORDER BY expiry_date, batch_number)
  FROM public.stock_batches WHERE warehouse_id = ('34b00000-0000-4000-8000-00000000000' || p_wh)::uuid AND product_id = ('44b00000-0000-4000-8000-00000000000' || p_product)::uuid
    AND available_qty + reserved_qty + damaged_qty + in_transit_qty > 0
$$;
CREATE FUNCTION public.s4_parity(p_what text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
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
CREATE FUNCTION public.s4_expire(p_batch text, p_date date) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE public.stock_batches SET expiry_date = p_date, mfg_date = NULL WHERE batch_number = p_batch AND tenant_id = '14b00000-0000-4000-8000-00000000000a';
$$;
CREATE FUNCTION public.s4_ledger(p_ref text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT string_agg(concat_ws(' ', l.movement_type, l.bucket, coalesce(s.batch_number, '-'), l.quantity_delta::float), ', ' ORDER BY l.seq)
  FROM public.stock_ledger l LEFT JOIN public.stock_batches s ON s.id = l.batch_id WHERE l.reference_id = p_ref;
$$;
CREATE FUNCTION public.s4_today() RETURNS date LANGUAGE sql AS $$ SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date $$;
CREATE FUNCTION public.s4_b(p_no text, p_days integer, p_qty text, p_extra jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('batch_number', p_no, 'expiry_date', public.s4_today() + p_days, 'quantity', p_qty) || p_extra $$;
CREATE FUNCTION public.s4_order(p_product text, p_qty numeric, p_wh text DEFAULT '1', p_confirm boolean DEFAULT true) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('channel', 'manual', 'warehouse_id', '34b00000-0000-4000-8000-00000000000' || p_wh, 'confirm', p_confirm, 'place_of_supply', '27',
    'lines', jsonb_build_array(jsonb_build_object('product_id', '44b00000-0000-4000-8000-00000000000' || p_product, 'quantity', p_qty, 'unit_price', 100, 'discount', 0,
      'taxable_value', p_qty * 100, 'tax_rate', 18, 'tax_amount', p_qty * 18, 'line_total', p_qty * 118,
      'tax_components', jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', 9, 'amount', p_qty * 9), jsonb_build_object('code', 'SGST', 'rate', 9, 'amount', p_qty * 9)))),
    'totals', jsonb_build_object('subtotal', p_qty * 100, 'tax_total', p_qty * 18, 'discount_total', 0, 'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', p_qty * 118));
$$;
CREATE FUNCTION public.s4_move(p_order uuid, p_to text, p_key text, p_condition text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.rpc_order_transition(p_order, p_to, (SELECT updated_at FROM public.orders WHERE id = p_order), CASE WHEN p_to = 'cancelled' THEN 'changed mind' END, p_condition, NULL, NULL, p_key);
END $$;

CREATE FUNCTION public.s4_try(p_role text, p_sql text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  EXECUTE p_sql;
  RESET ROLE;
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  RETURN SQLSTATE;
END $$;
CREATE FUNCTION public.s4_make(p_product text, p_qty numeric, p_key text, p_wh text DEFAULT '1', p_confirm boolean DEFAULT true) RETURNS uuid LANGUAGE sql AS $$
  SELECT order_id FROM app.rpc_order_create(public.s4_order(p_product, p_qty, p_wh, p_confirm), p_key) $$;
CREATE FUNCTION public.s4_batch_id(p_no text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT id::text FROM public.stock_batches WHERE batch_number = p_no AND tenant_id = '14b00000-0000-4000-8000-00000000000a' $$;
-- 's4_scan('1', 'L1', 2)' = one scan of product 1, batch L1.
CREATE FUNCTION public.s4_scan(p_product text, p_batch text, p_qty text) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('product_id', '44b00000-0000-4000-8000-00000000000' || p_product, 'batch_id', public.s4_batch_id(p_batch), 'quantity', p_qty) $$;
CREATE FUNCTION public.s4_pack(p_order uuid, p_scans jsonb, p_key text, p_manual boolean DEFAULT false) RETURNS jsonb LANGUAGE sql AS $$
  SELECT app.rpc_order_pack_verify(p_order, (SELECT updated_at FROM public.orders WHERE id = p_order), p_scans, p_manual, p_key) $$;
CREATE FUNCTION public.s4_pack_fails(p_order uuid, p_scans jsonb, p_state text, p_detail text, p_what text) RETURNS void LANGUAGE sql AS $$
  SELECT public.s4_fails(format('SELECT public.s4_pack(%L, %L, %L)', p_order, p_scans, 'stage4-bad-' || md5(p_what)), p_state, p_what, p_detail) $$;
CREATE FUNCTION public.s4_status(p_order uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT status FROM public.orders WHERE id = p_order $$;
CREATE FUNCTION public.s4_file(p_preset text, p_hash text, p_orders jsonb, p_confirm boolean DEFAULT true, p_wh text DEFAULT '1') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('preset', p_preset, 'warehouse_id', '34b00000-0000-4000-8000-00000000000' || p_wh, 'confirm', p_confirm, 'request_hash', repeat(p_hash, 64),
    'manual_store_id', CASE WHEN p_preset = 'generic' THEN 'b4b00000-0000-4000-8000-000000000001' END, 'orders', p_orders) $$;
CREATE FUNCTION public.s4_line(p_ref text, p_product text, p_qty numeric, p_extra jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT (public.s4_order(p_product, p_qty) - 'channel' - 'confirm' - 'warehouse_id') || jsonb_build_object('ref', p_ref) || p_extra $$;

INSERT INTO public.manual_stores (id, tenant_id, name) VALUES
  ('b4b00000-0000-4000-8000-000000000001', '14b00000-0000-4000-8000-00000000000a', 'Web shop'),
  ('b4b00000-0000-4000-8000-00000000000b', '14b00000-0000-4000-8000-00000000000b', 'Shop B');


-- Packs and ships an order; products with batches are scanned the way they were reserved.
CREATE FUNCTION public.s4_scans(p_order uuid) RETURNS jsonb LANGUAGE sql SECURITY DEFINER AS $$
  SELECT jsonb_agg(jsonb_build_object('product_id', x.product_id, 'batch_id', x.batch_id, 'quantity', x.qty::numeric(14, 4)::text)) FROM (
    SELECT p.id AS product_id, a.batch_id, coalesce(a.reserved_qty, i.quantity * coalesce(c.qty_per_bundle, 1)) AS qty
    FROM public.order_items i LEFT JOIN public.order_item_components c ON c.order_item_id = i.id
    JOIN public.products p ON p.id = coalesce(c.component_product_id, i.product_id)
    LEFT JOIN public.stock_batch_allocations a ON p.track_expiry AND a.reference_type = 'order' AND a.reference_id = i.order_id AND a.product_id = p.id AND a.reserved_qty > 0
    WHERE i.order_id = p_order) x $$;
CREATE FUNCTION public.s4_ship(p_order uuid, p_key text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.s4_pack(p_order, public.s4_scans(p_order), p_key || '-pack', true);
  PERFORM public.s4_move(p_order, 'shipped', p_key || '-ship');
END $$;
CREATE FUNCTION public.s4_item(p_order uuid) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $$ SELECT id FROM public.order_items WHERE order_id = p_order ORDER BY line_no LIMIT 1 $$;
CREATE FUNCTION public.s4_open(p_order uuid, p_qty text, p_key text) RETURNS uuid LANGUAGE sql AS $$
  SELECT (app.rpc_return_create(jsonb_build_object('order_id', p_order, 'reason', 'does not fit', 'items', jsonb_build_array(jsonb_build_object('order_item_id', public.s4_item(p_order), 'quantity', p_qty))), p_key)->>'return_request_id')::uuid $$;
CREATE FUNCTION public.s4_ra(p_id uuid) RETURNS timestamptz LANGUAGE sql SECURITY DEFINER AS $$ SELECT updated_at FROM public.return_requests WHERE id = p_id $$;
CREATE FUNCTION public.s4_sa(p_id uuid) RETURNS timestamptz LANGUAGE sql SECURITY DEFINER AS $$ SELECT updated_at FROM public.supplier_returns WHERE id = p_id $$;
-- Good and damaged units of the first line (or of the line for p_product).
CREATE FUNCTION public.s4_grade(p_id uuid, p_good text, p_bad text, p_product text DEFAULT NULL) RETURNS jsonb LANGUAGE sql SECURITY DEFINER AS $$
  SELECT jsonb_build_object('item_id', x.id, 'good_qty', p_good, 'damaged_qty', p_bad) FROM public.return_request_items x
  WHERE x.return_request_id = p_id AND (p_product IS NULL OR coalesce(x.component_product_id, x.product_id) = ('44b00000-0000-4000-8000-00000000000' || p_product)::uuid) LIMIT 1 $$;
CREATE FUNCTION public.s4_receive(p_id uuid, p_items jsonb, p_key text, p_batches jsonb DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT app.rpc_return_receive(p_id, jsonb_strip_nulls(jsonb_build_object('items', p_items, 'batches', p_batches)), public.s4_ra(p_id), p_key) $$;
CREATE FUNCTION public.s4_resolve(p_id uuid, p jsonb, p_key text) RETURNS jsonb LANGUAGE sql AS $$ SELECT app.rpc_return_resolve(p_id, p, public.s4_ra(p_id), p_key) $$;
CREATE FUNCTION public.s4_bal(p_product text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT concat_ws('/', available::float, reserved::float, damaged::float) FROM public.stock_balances
  WHERE warehouse_id = '34b00000-0000-4000-8000-000000000001' AND product_id = ('44b00000-0000-4000-8000-00000000000' || p_product)::uuid $$;
CREATE FUNCTION public.s4_inv(p_invoice uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT concat_ws('|', status, amount_paid::float, amount_credited::float, amount_refunded::float, balance_due::float) FROM public.invoices WHERE id = p_invoice $$;
-- A shipped order of boxes with an issued invoice, paid in full when p_paid.
CREATE FUNCTION public.s4_sale(p_qty numeric, p_key text, p_paid boolean DEFAULT true, OUT order_id uuid, OUT invoice_id uuid) LANGUAGE plpgsql AS $$
BEGIN
  order_id := public.s4_make('2', p_qty, p_key || '-order');
  PERFORM public.s4_ship(order_id, p_key);
  SELECT x.invoice_id INTO invoice_id FROM app.rpc_invoice_issue(order_id, 'tax_invoice', public.s4_today() + 5, false, NULL, p_key || '-inv') x;
  IF p_paid THEN PERFORM app.rpc_payment_record(invoice_id, 'upi', p_qty * 118, 'UPI-IN', NULL, p_key || '-pay'); END IF;
END $$;

INSERT INTO public.pos_registers (id, tenant_id, warehouse_id, code, name) VALUES
  ('64b00000-0000-4000-8000-000000000001', '14b00000-0000-4000-8000-00000000000a', '34b00000-0000-4000-8000-000000000001', 'R1', 'Till');
SELECT public.s4_as('2');
SET LOCAL ROLE app_runtime;
SELECT count(*) FROM app.rpc_stock_adjust('34b00000-0000-4000-8000-000000000001', '44b00000-0000-4000-8000-000000000001', 'available', 34, 'receipt', 'r', NULL, 'stage4-in-milk',
  jsonb_build_array(public.s4_b('L1', 10, '4'), public.s4_b('L2', 40, '30')));
SELECT count(*) FROM app.rpc_stock_adjust('34b00000-0000-4000-8000-000000000001', '44b00000-0000-4000-8000-000000000002', 'available', 50, 'receipt', 'r', NULL, 'stage4-in-box', NULL);

-- ---------------------------------------------------------------------------
-- A. Return, grading, UPI refund in parts
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  s record;
  r uuid;
  j jsonb;
  v_at timestamptz;
BEGIN
  SELECT * INTO s FROM public.s4_sale(4, 'stage4-a');
  PERFORM public.s4_is(public.s4_bal('2'), '46/0/0', 'four boxes shipped');
  -- A sales rep gets the same answer for a colleague's order as for one that does not exist.
  PERFORM public.s4_as('4');
  PERFORM public.s4_fails(format('SELECT public.s4_open(%L, ''1'', ''stage4-a-rep-1'')', s.order_id), 'OM002', 'return on a colleague''s order', 'order_id');
  PERFORM public.s4_as('5');
  PERFORM public.s4_fails(format('SELECT public.s4_open(%L, ''1'', ''stage4-a-view'')', s.order_id), '42501', 'viewer opens a return');
  -- Warehouse staff open and grade.
  PERFORM public.s4_as('3');
  PERFORM public.s4_fails(format('SELECT public.s4_open(%L, ''5'', ''stage4-a-over'')', s.order_id), 'OM049', 'more than was shipped', 'quantity');
  PERFORM public.s4_fails(format('SELECT public.s4_open(%L, ''0'', ''stage4-a-zero'')', s.order_id), '22023', 'zero units');
  r := public.s4_open(s.order_id, '3', 'stage4-a-open');
  PERFORM public.s4_is(public.s4_open(s.order_id, '3', 'stage4-a-open')::text, r::text, 'same key, same return');
  PERFORM public.s4_is((SELECT return_number FROM public.return_requests WHERE id = r), 'RET-000001', 'number');
  PERFORM public.s4_fails(format('SELECT public.s4_open(%L, ''2'', ''stage4-a-more'')', s.order_id), 'OM049', 'an open return holds its units', 'quantity');
  PERFORM public.s4_is(app.return_open_qty('14b00000-0000-4000-8000-00000000000a', public.s4_item(s.order_id), NULL)::float::text, '1', 'one unit left to ask back');
  PERFORM public.s4_fails(format('SELECT * FROM app.return_request_money(%L)', r), '42501', 'warehouse staff read refund amounts');
  PERFORM public.s4_fails(format('SELECT app.rpc_return_refund_quote(%L)', r), '42501', 'warehouse staff read the refund quote');
  PERFORM public.s4_fails('SELECT unit_refund_amount FROM public.return_request_items', '42501', 'the amount column is not granted');
  v_at := public.s4_ra(r);
  PERFORM public.s4_fails(format('SELECT app.rpc_return_receive(%L, %L, %L, ''stage4-a-stale'')', r, jsonb_build_object('items', jsonb_build_array(public.s4_grade(r, '1', '0'))), v_at - interval '1 second'), 'OM041', 'stale grading');
  PERFORM public.s4_fails(format('SELECT public.s4_receive(%L, %L, ''stage4-a-toomany'')', r, jsonb_build_array(public.s4_grade(r, '3', '1'))), 'OM049', 'more than was asked back', 'quantity');
  j := public.s4_receive(r, jsonb_build_array(public.s4_grade(r, '2', '0')), 'stage4-a-part');
  PERFORM public.s4_is(concat_ws('|', j->>'status', (j->>'remaining')::float), 'received|1', 'first part');
  PERFORM public.s4_is((SELECT string_agg(k, ',' ORDER BY k) FROM jsonb_object_keys(j) k WHERE k ~ 'amount|price|cost|total|currency|refund'), NULL, 'grading answers without money');
  j := public.s4_receive(r, jsonb_build_array(public.s4_grade(r, '0', '1')), 'stage4-a-rest');
  PERFORM public.s4_is(j->>'status', 'inspected', 'all graded');
  PERFORM public.s4_is(public.s4_bal('2'), '48/0/1', 'two on sale, one damaged');
  PERFORM public.s4_fails(format('SELECT public.s4_receive(%L, ''[]'', ''stage4-a-again'')', r), 'OM057', 'graded twice', 'return_status');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "refund"}'', ''stage4-a-wh'')', r), '42501', 'warehouse staff resolve');
  PERFORM public.s4_as('4');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "refund"}'', ''stage4-a-rep-2'')', r), '42501', 'sales rep resolves');

  PERFORM public.s4_as('2');
  PERFORM public.s4_is((SELECT unit_refund_amount::float::text FROM app.return_request_money(r)), '118', 'refund per unit');
  j := app.rpc_return_refund_quote(r);
  PERFORM public.s4_is(concat_ws('|', (j->>'credit_amount')::float, (j->>'refund_due')::float), '354|354', 'quote');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "refund"}'', ''stage4-a-r1'')', r), 'OM044', 'refund without a method', 'method_required');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "refund", "method": "upi"}'', ''stage4-a-r2'')', r), 'OM044', 'UPI without a reference', 'reference_required');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "refund", "method": "upi", "reference": "UTR1001", "amount": "354.01"}'', ''stage4-a-r3'')', r), 'OM044', 'more than is owed', 'refund_exceeds_due');
  PERFORM public.s4_is((SELECT count(*)::text FROM public.credit_notes), '0', 'a refused refund leaves no credit note');
  j := public.s4_resolve(r, '{"resolution": "refund", "method": "upi", "reference": "UTR1001", "amount": "300"}', 'stage4-a-ok');
  PERFORM public.s4_is(concat_ws('|', j->>'status', (j->>'credit_amount')::float, (j#>>'{refund,amount}')::float, (j#>>'{refund,still_owed}')::float), 'resolved|354|300|54', 'credit and part of the refund');
  PERFORM public.s4_is(public.s4_resolve(r, '{"resolution": "refund", "method": "upi", "reference": "UTR1001", "amount": "300"}', 'stage4-a-ok')->>'replayed', 'true', 'same key pays once');
  PERFORM public.s4_is(public.s4_inv(s.invoice_id), 'paid|472|354|300|0', 'invoice after the first part');
  -- The rest, against the credit note, never past what is owed.
  PERFORM public.s4_fails(format('SELECT app.rpc_order_refund(%L, ''stage4-a-f1'')', jsonb_build_object('return_request_id', r, 'method', 'bank_transfer', 'reference', 'NEFT-9', 'amount', '54.01')), 'OM044', 'past the credit note', 'refund_exceeds_due');
  PERFORM public.s4_fails(format('SELECT app.rpc_order_refund(%L, ''stage4-a-f2'')', jsonb_build_object('return_request_id', r, 'method', 'card', 'reference', 'x')), '22023', 'reference too short', 'reference');
  PERFORM public.s4_fails(format('SELECT app.rpc_order_refund(%L, ''stage4-a-f3'')', jsonb_build_object('return_request_id', r, 'method', 'cheque', 'reference', 'CHQ-100')), 'OM044', 'method outside the list', 'method');
  PERFORM public.s4_fails(format('SELECT app.rpc_order_refund(%L, ''stage4-a-dup'')', jsonb_build_object('invoice_id', s.invoice_id, 'method', 'upi', 'reference', 'utr1001', 'amount', '1')), 'OM044', 'the same transfer twice', 'duplicate_reference');
  j := app.rpc_order_refund(jsonb_build_object('return_request_id', r, 'method', 'bank_transfer', 'reference', 'NEFT-9'), 'stage4-a-f4');
  PERFORM public.s4_is(concat_ws('|', (j->>'amount')::float, (j->>'still_owed')::float), '54|0', 'the rest');
  PERFORM public.s4_fails(format('SELECT app.rpc_order_refund(%L, ''stage4-a-f5'')', jsonb_build_object('invoice_id', s.invoice_id, 'method', 'upi', 'reference', 'UTR1002', 'amount', '1')), 'OM044', 'nothing is owed any more', 'nothing_to_refund');
  PERFORM public.s4_is(public.s4_inv(s.invoice_id), 'paid|472|354|354|0', 'balance never goes below zero');
  PERFORM public.s4_is((SELECT string_agg(method || ' ' || reference_utr || ' ' || amount::float || ' ' || base_amount::float, ', ' ORDER BY amount DESC) FROM public.payment_refunds WHERE return_request_id = r),
    'upi UTR1001 300 300, bank_transfer NEFT-9 54 54', 'refunds on file');
  PERFORM public.s4_as('3');
  PERFORM public.s4_is((SELECT count(*)::text FROM public.payment_refunds), '0', 'warehouse staff see no refunds');
  PERFORM public.s4_fails(format('SELECT app.rpc_order_refund(%L, ''stage4-a-f6'')', jsonb_build_object('invoice_id', s.invoice_id, 'method', 'cash')), '42501', 'warehouse staff pay back');
END $$;

-- ---------------------------------------------------------------------------
-- B. Cash refunds, own orders of a sales rep, the RTO desk
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  s record;
  c record;
  r uuid;
BEGIN
  PERFORM public.s4_as('2');
  PERFORM app.rpc_pos_session_open('64b00000-0000-4000-8000-000000000001', 100, 'stage4-b-till');
  SELECT * INTO s FROM public.s4_sale(1, 'stage4-b');
  SELECT * INTO c FROM app.rpc_credit_note_issue(s.invoice_id, (SELECT jsonb_build_array(jsonb_build_object('invoice_item_id', i.id, 'quantity', '1')) FROM public.invoice_items i WHERE i.invoice_id = s.invoice_id), 'price match', NULL, 'stage4-b-cn', NULL);
  PERFORM public.s4_fails(format('SELECT app.rpc_order_refund(%L, ''stage4-b-f1'')', jsonb_build_object('credit_note_id', c.credit_note_id, 'method', 'cash', 'register_id', '64b00000-0000-4000-8000-000000000001')), 'OM048', 'the till holds less', 'insufficient_cash');
  PERFORM app.rpc_order_refund(jsonb_build_object('credit_note_id', c.credit_note_id, 'method', 'cash', 'register_id', '64b00000-0000-4000-8000-000000000001', 'amount', '60'), 'stage4-b-f2');
  -- The till now holds 40; the drawer sum counts this refund.
  PERFORM public.s4_fails(format('SELECT app.rpc_order_refund(%L, ''stage4-b-f3'')', jsonb_build_object('credit_note_id', c.credit_note_id, 'method', 'cash', 'register_id', '64b00000-0000-4000-8000-000000000001')), 'OM048', 'the till was already used', 'insufficient_cash');
  PERFORM app.rpc_order_refund(jsonb_build_object('order_id', s.order_id, 'method', 'cash'), 'stage4-b-f4');
  PERFORM public.s4_is(public.s4_inv(s.invoice_id), 'paid|118|118|118|0', 'cash with and without a till');
  -- Unpaid invoice: crediting the goods is all there is to do.
  SELECT * INTO s FROM public.s4_sale(2, 'stage4-bu', false);
  r := public.s4_open(s.order_id, '1', 'stage4-bu-open');
  PERFORM public.s4_receive(r, jsonb_build_array(public.s4_grade(r, '1', '0')), 'stage4-bu-rec');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "refund", "method": "upi", "reference": "UTR7777"}'', ''stage4-bu-r1'')', r), 'OM044', 'paying back an unpaid invoice', 'nothing_to_refund');
  PERFORM public.s4_is(public.s4_resolve(r, '{"resolution": "refund"}', 'stage4-bu-r2')->>'refund', NULL, 'credit note only');
  PERFORM public.s4_is(public.s4_inv(s.invoice_id), 'issued|0|118|0|118', 'the buyer owes less');
  -- Credited goods were paid back: no free replacement on top. What was never credited can still be exchanged.
  SELECT * INTO s FROM public.s4_sale(2, 'stage4-bx');
  r := public.s4_open(s.order_id, '1', 'stage4-bx-open');
  PERFORM public.s4_receive(r, jsonb_build_array(public.s4_grade(r, '1', '0')), 'stage4-bx-rec');
  PERFORM app.rpc_credit_note_issue(s.invoice_id, (SELECT jsonb_build_array(jsonb_build_object('invoice_item_id', i.id, 'quantity', '2')) FROM public.invoice_items i WHERE i.invoice_id = s.invoice_id), 'paid back by hand', NULL, 'stage4-bx-cn', NULL);
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "exchange"}'', ''stage4-bx-r1'')', r), 'OM057', 'refund and replacement', 'already_credited');
  -- One unit exchanged, the other credited by hand: nothing is left for a second replacement.
  SELECT * INTO s FROM public.s4_sale(2, 'stage4-by');
  r := public.s4_open(s.order_id, '1', 'stage4-by-o1');
  PERFORM public.s4_receive(r, jsonb_build_array(public.s4_grade(r, '1', '0')), 'stage4-by-g1');
  PERFORM public.s4_resolve(r, '{"resolution": "exchange"}', 'stage4-by-x1');
  PERFORM app.rpc_credit_note_issue(s.invoice_id, (SELECT jsonb_build_array(jsonb_build_object('invoice_item_id', i.id, 'quantity', '1')) FROM public.invoice_items i WHERE i.invoice_id = s.invoice_id), 'paid back by hand', NULL, 'stage4-by-cn', NULL);
  r := public.s4_open(s.order_id, '1', 'stage4-by-o2');
  PERFORM public.s4_receive(r, jsonb_build_array(public.s4_grade(r, '1', '0')), 'stage4-by-g2');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "exchange"}'', ''stage4-by-x2'')', r), 'OM057', 'credit plus two replacements', 'already_credited');
  -- A parcel the whole order comes back in, received by the order desk, cannot be received again here.
  SELECT * INTO s FROM public.s4_sale(2, 'stage4-bt');
  r := public.s4_open(s.order_id, '2', 'stage4-bt-open');
  PERFORM public.s4_move(s.order_id, 'return_rto', 'stage4-bt-rto', 'resellable');
  PERFORM public.s4_fails(format('SELECT public.s4_receive(%L, %L, ''stage4-bt-rec'')', r, jsonb_build_array(public.s4_grade(r, '2', '0'))), 'OM049', 'returned at two desks');
  PERFORM public.s4_fails(format('SELECT app.rpc_return_close(%L, ''cancelled'', ''no'', %L, ''stage4-bt-c0'')', r, public.s4_ra(r)), '22023', 'close without a reason', 'reason');
  PERFORM app.rpc_return_close(r, 'cancelled', 'came back with the courier', public.s4_ra(r), 'stage4-bt-c1');
  PERFORM public.s4_fails(format('SELECT app.rpc_return_close(%L, ''rejected'', ''again'', %L, ''stage4-bt-c2'')', r, public.s4_ra(r)), 'OM057', 'closed twice', 'return_status');
  PERFORM set_config('s4.reporder', s.order_id::text, true);
END $$;
RESET ROLE;
-- An order the sales rep created.
SELECT public.s4_as('2');
SET LOCAL ROLE app_runtime;
SELECT set_config('s4.rep', order_id::text, true) FROM public.s4_sale(1, 'stage4-br');
RESET ROLE;
UPDATE public.orders SET created_by = '24b00000-0000-4000-8000-000000000004' WHERE id = current_setting('s4.rep')::uuid;
SELECT public.s4_as('4');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE r uuid;
BEGIN
  r := public.s4_open(current_setting('s4.rep')::uuid, '1', 'stage4-br-open');
  PERFORM public.s4_is((SELECT string_agg(id::text, ',') FROM public.return_requests), r::text, 'a sales rep sees only returns of their own orders');
  PERFORM public.s4_is((SELECT count(*)::text FROM public.return_request_items), '1', 'and only their lines');
  PERFORM public.s4_is((SELECT unit_refund_amount::float::text FROM app.return_request_money(r)), '118', 'own amounts');
  PERFORM public.s4_is((SELECT count(*)::text FROM app.return_request_money((SELECT x.id FROM public.return_requests x WHERE x.id <> r LIMIT 1))), '0', 'no other amounts');
  PERFORM public.s4_fails(format('SELECT public.s4_receive(%L, %L, ''stage4-br-rec'')', r, jsonb_build_array(public.s4_grade(r, '1', '0'))), '42501', 'a sales rep grades');
  PERFORM public.s4_fails(format('SELECT app.rpc_return_close(%L, ''rejected'', ''nope'', %L, ''stage4-br-cl'')', r, public.s4_ra(r)), '42501', 'a sales rep closes');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- C. Expiry batches and combos
-- ---------------------------------------------------------------------------
SELECT public.s4_as('2');
SET LOCAL ROLE app_runtime;
SELECT set_config('s4.milk', public.s4_make('1', 5, 'stage4-c-order')::text, true);
SELECT public.s4_ship(current_setting('s4.milk')::uuid, 'stage4-c');
SELECT public.s4_is(public.s4_batches(), 'L2:29/0/0/0', 'four of L1 and one of L2 shipped');
RESET ROLE;
SELECT public.s4_expire('L1', public.s4_today() - 1);
SELECT public.s4_as('3');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o uuid := current_setting('s4.milk')::uuid;
  r uuid;
  j jsonb;
  m uuid := '44b00000-0000-4000-8000-000000000001';
BEGIN
  r := public.s4_open(o, '5', 'stage4-c-open');
  PERFORM public.s4_fails(format('SELECT public.s4_receive(%L, %L, ''stage4-c-1'')', r, jsonb_build_array(public.s4_grade(r, '5', '0'))), 'OM037', 'good units without a batch');
  PERFORM public.s4_fails(format('SELECT public.s4_receive(%L, %L, ''stage4-c-2'', %L)', r, jsonb_build_array(public.s4_grade(r, '5', '0')),
    jsonb_build_array(jsonb_build_object('product_id', m, 'bucket', 'available', 'batch_id', public.s4_batch_id('L2'), 'quantity', '5'))), 'OM038', 'more of a batch than was shipped');
  j := public.s4_receive(r, jsonb_build_array(public.s4_grade(r, '5', '0')), 'stage4-c-3', jsonb_build_array(
    jsonb_build_object('product_id', m, 'bucket', 'available', 'batch_id', public.s4_batch_id('L1'), 'quantity', '4'),
    jsonb_build_object('product_id', m, 'bucket', 'available', 'batch_id', public.s4_batch_id('L2'), 'quantity', '1')));
  PERFORM public.s4_is(concat_ws('|', j->>'status', (j->>'good')::float, (j->>'damaged')::float, (j->>'expired_moved')::float), 'inspected|1|4|4', 'expired units are not sellable');
  PERFORM public.s4_is(public.s4_batches(), 'L1:0/0/4/0 L2:30/0/0/0', 'batches after grading');
  PERFORM public.s4_parity('graded batches');
  PERFORM public.s4_is((SELECT status FROM public.orders WHERE id = o), 'return_rto', 'everything is back');
END $$;
SELECT public.s4_as('2');
DO $$
DECLARE
  o uuid;
  r uuid;
  j jsonb;
  x record;
BEGIN
  o := public.s4_make('3', 2, 'stage4-c-gift');
  PERFORM public.s4_ship(o, 'stage4-cg');
  PERFORM public.s4_is(public.s4_batches(), 'L1:0/0/4/0 L2:26/0/0/0', 'two sets took four');
  r := public.s4_open(o, '1', 'stage4-c-gopen');
  PERFORM public.s4_is((SELECT string_agg(requested_qty::float::text, ',' ORDER BY component_product_id) FROM public.return_request_items WHERE return_request_id = r), '2,1', 'one set, product by product');
  -- 118 for the set, shared 200:50 by list price: 47.20 per milk, 23.60 per box.
  PERFORM public.s4_is((SELECT string_agg(unit_refund_amount::float::text, ',' ORDER BY unit_refund_amount) FROM app.return_request_money(r)), '23.6,47.2', 'set price shared out');
  PERFORM public.s4_fails(format('SELECT public.s4_open(%L, ''1.5'', ''stage4-c-ghalf'')', o), '22023', 'half a set', 'quantity');
  PERFORM public.s4_fails(format('SELECT public.s4_open(%L, ''2'', ''stage4-c-gover'')', o), 'OM049', 'more sets than are left', 'quantity');
  PERFORM public.s4_receive(r, jsonb_build_array(public.s4_grade(r, '1', '1', '1'), public.s4_grade(r, '1', '0', '2')), 'stage4-c-grec', jsonb_build_array(
    jsonb_build_object('product_id', '44b00000-0000-4000-8000-000000000001', 'bucket', 'available', 'batch_id', public.s4_batch_id('L2'), 'quantity', '1'),
    jsonb_build_object('product_id', '44b00000-0000-4000-8000-000000000001', 'bucket', 'damaged', 'batch_id', public.s4_batch_id('L2'), 'quantity', '1')));
  PERFORM public.s4_is(public.s4_batches(), 'L1:0/0/4/0 L2:27/0/1/0', 'components graded apart');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "refund", "method": "upi", "reference": "UTR5555"}'', ''stage4-c-g1'')', r), 'OM057', 'refund without an invoice', 'invoice_required');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "marketplace_claim", "claimed_amount": "5"}'', ''stage4-c-g2'')', r), 'OM057', 'claim on a direct order', 'not_marketplace');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "exchange", "lines": [{"product_id": "44b00000-0000-4000-8000-000000000002", "quantity": "2"}]}'', ''stage4-c-g3'')', r), 'OM057', 'two out for one in', 'exchange_exceeds_return');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "exchange", "lines": [{"product_id": "44b00000-0000-4000-8000-00000000000b", "quantity": "1"}]}'', ''stage4-c-g4'')', r), 'OM002', 'product of another workspace');
  j := public.s4_resolve(r, '{"resolution": "exchange"}', 'stage4-c-g5');
  SELECT n.status, n.grand_total::float AS total, n.payment_status, n.metadata->>'exchange_return_id' AS ret, (SELECT string_agg(concat_ws(' ', i.sku, i.quantity::float, i.line_total::float), ',') FROM public.order_items i WHERE i.order_id = n.id) AS lines INTO x
  FROM public.orders n WHERE n.id = (j->>'replacement_order_id')::uuid;
  PERFORM public.s4_is(concat_ws('|', j->>'status', x.status, x.total, x.payment_status, x.ret, x.lines), 'resolved|confirmed|0|paid|' || r || '|GIFT 1 0', 'replacement set, nothing to pay');
  PERFORM public.s4_is(public.s4_batches(), 'L1:0/0/4/0 L2:25/2/1/0', 'the replacement holds its stock');
  PERFORM public.s4_parity('exchange');
END $$;

-- ---------------------------------------------------------------------------
-- D. Marketplace claim
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  o uuid;
  r uuid;
  c uuid;
  j jsonb;
  v_at timestamptz;
BEGIN
  o := (app.rpc_order_import_commit(public.s4_file('amazon', 'e', jsonb_build_array(public.s4_line('403-9', '2', 2))), 'stage4-d-file')#>>'{orders,0,order_id}')::uuid;
  PERFORM public.s4_ship(o, 'stage4-d');
  r := public.s4_open(o, '2', 'stage4-d-open');
  PERFORM public.s4_is((SELECT source FROM public.return_requests WHERE id = r), 'marketplace', 'source');
  PERFORM public.s4_receive(r, jsonb_build_array(public.s4_grade(r, '0', '2')), 'stage4-d-rec');
  PERFORM public.s4_fails(format('SELECT public.s4_resolve(%L, ''{"resolution": "marketplace_claim", "claimed_amount": "236.01"}'', ''stage4-d-1'')', r), '22023', 'claim above the order', 'claimed_amount');
  j := public.s4_resolve(r, '{"resolution": "marketplace_claim", "claimed_amount": "200", "evidence_notes": "crushed box"}', 'stage4-d-2');
  c := (j->>'claim_id')::uuid;
  PERFORM public.s4_is(concat_ws('|', j->>'status', j->>'claim_status'), 'approved|draft', 'claim without a number is a draft');
  SELECT updated_at INTO v_at FROM public.marketplace_claims WHERE id = c;
  PERFORM public.s4_fails(format('SELECT app.rpc_marketplace_claim_update(%L, ''{"status": "submitted"}'', %L, ''stage4-d-3'')', c, v_at), 'OM058', 'submitted without a number', 'claim_reference_required');
  PERFORM public.s4_fails(format('SELECT app.rpc_marketplace_claim_update(%L, ''{"status": "reimbursed", "reimbursed_amount": "10"}'', %L, ''stage4-d-4'')', c, v_at), 'OM058', 'steps skipped', 'claim_transition');
  j := app.rpc_marketplace_claim_update(c, '{"status": "submitted", "claim_reference": "SAFE-T 1"}', v_at, 'stage4-d-5');
  PERFORM public.s4_fails(format('SELECT app.rpc_marketplace_claim_update(%L, ''{"status": "under_review"}'', %L, ''stage4-d-6'')', c, (j->>'updated_at')::timestamptz - interval '1 second'), 'OM041', 'stale claim');
  j := app.rpc_marketplace_claim_update(c, '{"status": "under_review"}', (j->>'updated_at')::timestamptz, 'stage4-d-7');
  PERFORM public.s4_fails(format('SELECT app.rpc_marketplace_claim_update(%L, ''{"claimed_amount": "210"}'', %L, ''stage4-d-8'')', c, j->>'updated_at'), 'OM058', 'amount changed under review', 'claim_transition');
  j := app.rpc_marketplace_claim_update(c, '{"status": "approved"}', (j->>'updated_at')::timestamptz, 'stage4-d-9');
  PERFORM public.s4_fails(format('SELECT app.rpc_marketplace_claim_update(%L, ''{"status": "reimbursed", "reimbursed_amount": "200.01"}'', %L, ''stage4-d-10'')', c, j->>'updated_at'), '22023', 'paid more than claimed', 'reimbursed_amount');
  PERFORM public.s4_is((SELECT status FROM public.return_requests WHERE id = r), 'approved', 'the return waits for the claim');
  j := app.rpc_marketplace_claim_update(c, '{"status": "reimbursed", "reimbursed_amount": "150"}', (j->>'updated_at')::timestamptz, 'stage4-d-11');
  PERFORM public.s4_is(concat_ws('|', j->>'status', (j->>'reimbursed_amount')::float, (SELECT status FROM public.return_requests WHERE id = r)), 'reimbursed|150|resolved', 'claim paid, return done');
  PERFORM public.s4_fails(format('SELECT app.rpc_marketplace_claim_update(%L, ''{"evidence_notes": "x"}'', %L, ''stage4-d-12'')', c, j->>'updated_at'), 'OM058', 'a finished claim is final', 'claim_transition');
  PERFORM public.s4_as('5');
  PERFORM public.s4_is((SELECT count(*)::text FROM public.marketplace_claims), '1', 'a viewer reads claims');
  PERFORM public.s4_fails(format('SELECT app.rpc_marketplace_claim_update(%L, ''{}'', now(), ''stage4-d-13'')', c), '42501', 'a viewer changes a claim');
  PERFORM public.s4_as('3');
  PERFORM public.s4_is((SELECT count(*)::text FROM public.marketplace_claims), '0', 'warehouse staff see no claims');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- E. Supplier returns and debit notes
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.s4_sr(p_product text, p_qty text, p_cost text, p_extra jsonb DEFAULT '{}', p_line jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('supplier_id', 'a4b00000-0000-4000-8000-000000000001', 'warehouse_id', '34b00000-0000-4000-8000-000000000001', 'reason', 'damaged',
    'lines', jsonb_build_array(jsonb_build_object('product_id', '44b00000-0000-4000-8000-00000000000' || p_product, 'source_bucket', 'available', 'quantity', p_qty, 'unit_cost', p_cost, 'tax_rate', '18') || p_line)) || p_extra $$;
UPDATE public.sync_jobs SET status = 'succeeded', completed_at = now() WHERE tenant_id = '14b00000-0000-4000-8000-00000000000a' AND job_type = 'inventory_push' AND status = 'queued';
SELECT public.s4_as('2');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_po uuid;
  p record;
  r uuid;
  r2 uuid;
  j jsonb;
  v_bal text;
  v_link jsonb;
BEGIN
  v_po := (app.rpc_po_save('{"supplier_id": "a4b00000-0000-4000-8000-000000000001", "warehouse_id": "34b00000-0000-4000-8000-000000000001", "currency": "INR",
    "lines": [{"product_id": "44b00000-0000-4000-8000-000000000002", "quantity": "10", "unit_price": "20", "tax_rate": "18"}]}', NULL, NULL, 'stage4-e-po')->>'purchase_order_id')::uuid;
  PERFORM app.rpc_po_transition(v_po, 'send', NULL, (SELECT updated_at FROM public.purchase_orders WHERE id = v_po));
  PERFORM app.rpc_po_receive(v_po, (SELECT jsonb_build_array(jsonb_build_object('item_id', i.id, 'quantity', '10')) FROM public.purchase_order_items i WHERE i.purchase_order_id = v_po), NULL, NULL, NULL, 'stage4-e-rcv');
  v_link := jsonb_build_object('purchase_order_id', v_po);
  v_bal := public.s4_bal('2');
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_create(%L, ''stage4-e-1'')', public.s4_sr('2', '11', '20', v_link)), 'OM059', 'more than was received', 'exceeds_received');
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_create(%L, ''stage4-e-2'')', public.s4_sr('1', '1', '20', v_link, jsonb_build_object('batch_id', public.s4_batch_id('L2')))), 'OM059', 'never ordered there', 'not_on_purchase_order');
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_create(%L, ''stage4-e-3'')', public.s4_sr('1', '1', '20')), 'OM037', 'tracked product without a batch', 'batch_required');
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_create(%L, ''stage4-e-4'')', public.s4_sr('3', '1', '20')), 'OM022', 'a combo holds no stock');
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_create(%L, ''stage4-e-5'')', public.s4_sr('b', '1', '20')), 'OM002', 'product of another workspace');
  j := app.rpc_supplier_return_create(public.s4_sr('2', '4', '20', v_link), 'stage4-e-6');
  r := (j->>'supplier_return_id')::uuid;
  PERFORM public.s4_is(concat_ws('|', j->>'status', (j->>'grand_total')::float, public.s4_bal('2') = v_bal), 'draft|94.4|t', 'a draft moves nothing');
  PERFORM public.s4_is(app.rpc_supplier_return_create(public.s4_sr('2', '4', '20', v_link), 'stage4-e-6')->>'replayed', 'true', 'draft replay');
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_issue(%L, %L, ''stage4-e-7'')', r, public.s4_sa(r) - interval '1 second'), 'OM041', 'stale issue');
  j := app.rpc_supplier_return_issue(r, public.s4_sa(r), 'stage4-e-8');
  PERFORM public.s4_is(concat_ws('|', j->>'debit_note_number', (j->>'applied_amount')::float, (j->>'credit_amount')::float), 'DN-000001|94.4|0', 'issued against the order');
  PERFORM public.s4_is(app.rpc_supplier_return_issue(r, public.s4_sa(r), 'stage4-e-8')->>'replayed', 'true', 'issue replay');
  PERFORM public.s4_is(public.s4_ledger(r::text), 'supplier_return available - -4', 'ledger');
  PERFORM public.s4_is(split_part(public.s4_bal('2'), '/', 1)::int::text, (split_part(v_bal, '/', 1)::int - 4)::text, 'four fewer on the shelf');
  SELECT app.po_payable(po.status, po.total, po.received_total)::float AS payable, po.amount_debited::float AS debited INTO p FROM public.purchase_orders po WHERE po.id = v_po;
  PERFORM public.s4_is(concat_ws('|', p.payable, p.debited), '236|94.4', 'the order owes 141.60 now');
  PERFORM public.s4_is((SELECT concat_ws('|', seller->>'tax_id', supplier->>'name') FROM public.supplier_returns WHERE id = r), '27AAAAA0000A1Z5|Dairy Co', 'printed parties are stored');
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_issue(%L, %L, ''stage4-e-9'')', r, public.s4_sa(r)), 'OM059', 'issued twice', 'not_draft');
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_cancel(%L, %L)', r, public.s4_sa(r)), 'OM059', 'issued notes stay', 'not_draft');
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_create(%L, ''stage4-e-10'')', public.s4_sr('2', '7', '20', v_link)), 'OM059', 'four of ten already went back', 'exceeds_received');
  -- Payment stops at what is left, and a return after payment becomes supplier credit.
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_payment(%L, ''stage4-e-p1'')', jsonb_build_object('purchase_order_id', v_po, 'amount', '141.61', 'method', 'upi', 'paid_at', public.s4_today())), 'OM044', 'paying past the debit note');
  PERFORM app.rpc_supplier_payment(jsonb_build_object('purchase_order_id', v_po, 'amount', '141.60', 'method', 'upi', 'paid_at', public.s4_today()), 'stage4-e-p2');
  -- A discarded draft between two issued notes leaves no gap in the numbers.
  r2 := (app.rpc_supplier_return_create(public.s4_sr('2', '1', '20'), 'stage4-e-11')->>'supplier_return_id')::uuid;
  PERFORM app.rpc_supplier_return_cancel(r2, public.s4_sa(r2));
  r2 := (app.rpc_supplier_return_create(public.s4_sr('2', '3', '20', v_link), 'stage4-e-12')->>'supplier_return_id')::uuid;
  j := app.rpc_supplier_return_issue(r2, public.s4_sa(r2), 'stage4-e-13');
  PERFORM public.s4_is(concat_ws('|', j->>'debit_note_number', (j->>'applied_amount')::float, (j->>'credit_amount')::float), 'DN-000002|0|70.8', 'already paid: the supplier owes it');
  -- Expired units go back from the damaged shelf, by batch.
  r2 := (app.rpc_supplier_return_create(public.s4_sr('1', '4', '35', '{"reason": "expired"}', jsonb_build_object('source_bucket', 'damaged', 'batch_id', public.s4_batch_id('L1'))), 'stage4-e-14')->>'supplier_return_id')::uuid;
  PERFORM app.rpc_supplier_return_issue(r2, public.s4_sa(r2), 'stage4-e-15');
  PERFORM public.s4_is(public.s4_ledger(r2::text), 'supplier_return damaged L1 -4', 'the batch in the ledger');
  PERFORM public.s4_is((SELECT concat_ws('|', batch_number, expiry_date) FROM public.supplier_return_items WHERE supplier_return_id = r2), 'L1|' || (public.s4_today() - 1), 'batch on the document');
  PERFORM public.s4_parity('supplier return');
  r2 := (app.rpc_supplier_return_create(public.s4_sr('2', '900', '20'), 'stage4-e-16')->>'supplier_return_id')::uuid;
  PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_issue(%L, %L, ''stage4-e-17'')', r2, public.s4_sa(r2)), 'OM001', 'not that many here');
  PERFORM public.s4_is((SELECT concat_ws('|', status, debit_note_number) FROM public.supplier_returns WHERE id = r2), 'draft', 'a refused issue changes nothing');
  -- Supplier prices stay with managers.
  FOREACH v_bal IN ARRAY ARRAY['3', '4', '5'] LOOP
    PERFORM public.s4_as(v_bal);
    PERFORM public.s4_is((SELECT count(*) FROM public.supplier_returns)::text || (SELECT count(*) FROM public.supplier_return_items), '00', 'supplier returns hidden from role ' || v_bal);
    PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_create(%L, ''stage4-e-role-%s'')', public.s4_sr('2', '1', '20'), v_bal), '42501', 'supplier return by role ' || v_bal);
    PERFORM public.s4_fails(format('SELECT app.rpc_supplier_return_issue(%L, now(), ''stage4-e-iss-%s'')', r2, v_bal), '42501', 'issue by role ' || v_bal);
  END LOOP;
  PERFORM set_config('s4.sr', r::text, true);
END $$;
RESET ROLE;
SELECT public.s4_is((count(*) > 0)::text, 'true', 'fewer sellable units are pushed to the channel') FROM public.sync_jobs WHERE tenant_id = '14b00000-0000-4000-8000-00000000000a' AND job_type = 'inventory_push' AND status = 'queued';
SELECT public.s4_fails(format('UPDATE public.supplier_returns SET notes = ''x'' WHERE id = %L', current_setting('s4.sr')), 'OM059', 'an issued debit note cannot be edited by anyone', 'not_draft');

-- ---------------------------------------------------------------------------
-- F. Payment reminders
-- ---------------------------------------------------------------------------
SELECT public.s4_as('2');
SET LOCAL ROLE app_runtime;
SELECT set_config('s4.i1', a.invoice_id::text, true), set_config('s4.i2', b.invoice_id::text, true), set_config('s4.i3', c.invoice_id::text, true)
FROM public.s4_sale(1, 'stage4-f1', false) a, public.s4_sale(1, 'stage4-f2', false) b, public.s4_sale(1, 'stage4-f3') c;
SELECT public.s4_fails(format('SELECT app.rpc_payment_reminder_begin(%L, ''email'', ''stage4-f-early'')', current_setting('s4.i1')), 'OM067', 'not due yet', 'not_overdue');
RESET ROLE;
UPDATE public.tenants SET upi_id = 'shop@okaxis' WHERE id = '14b00000-0000-4000-8000-00000000000a';
UPDATE public.invoices SET due_date = public.s4_today() - 10, buyer = buyer || '{"name": "Asha", "email": "asha@example.test", "phone": "+91 98765 43210"}' WHERE id IN (current_setting('s4.i1')::uuid, current_setting('s4.i2')::uuid, current_setting('s4.i3')::uuid);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  i1 uuid := current_setting('s4.i1')::uuid;
  j jsonb;
BEGIN
  j := app.rpc_payment_reminder_begin(i1, 'email', 'stage4-f-1');
  PERFORM public.s4_is(concat_ws('|', j->>'status', j->>'days_overdue', (j->>'balance_due')::float, j->>'buyer_email', j->>'upi_id'), 'reserved|10|118|asha@example.test|shop@okaxis', 'what to send');
  PERFORM public.s4_is(app.rpc_payment_reminder_begin(i1, 'email', 'stage4-f-1')->>'replayed', 'true', 'same key, same reminder');
  PERFORM public.s4_fails(format('SELECT app.rpc_payment_reminder_begin(%L, ''email'', ''stage4-f-2'')', i1), 'OM066', 'reserved counts for the cooldown', 'reminder_cooldown');
  PERFORM app.rpc_payment_reminder_finish((j->>'reminder_id')::uuid, 'failed', NULL, 'rejected');
  j := app.rpc_payment_reminder_begin(i1, 'email', 'stage4-f-3');
  PERFORM app.rpc_payment_reminder_finish((j->>'reminder_id')::uuid, 'sent', 'msg-1', NULL);
  PERFORM public.s4_fails(format('SELECT app.rpc_payment_reminder_finish(%L, ''failed'', NULL, NULL)', j->>'reminder_id'), 'OM002', 'a finished reminder is final');
  PERFORM public.s4_fails(format('SELECT app.rpc_payment_reminder_begin(%L, ''email'', ''stage4-f-4'')', i1), 'OM066', 'three days between e-mails', 'reminder_cooldown');
  PERFORM public.s4_is(app.rpc_payment_reminder_begin(i1, 'whatsapp_link', 'stage4-f-5')->>'status', 'sent', 'a WhatsApp link is always possible');
  PERFORM public.s4_fails(format('SELECT app.rpc_payment_reminder_begin(%L, ''email'', ''stage4-f-6'')', current_setting('s4.i3')), 'OM067', 'a paid invoice', 'not_overdue');
  PERFORM public.s4_is((SELECT string_agg(DISTINCT recipient_masked, ',') FROM public.invoice_payment_reminders), 'a***@example.test', 'no address is stored');
  PERFORM public.s4_as('3');
  PERFORM public.s4_is((SELECT count(*)::text FROM public.invoice_payment_reminders), '0', 'warehouse staff see no reminders');
  PERFORM public.s4_fails(format('SELECT app.rpc_payment_reminder_begin(%L, ''email'', ''stage4-f-7'')', i1), '42501', 'warehouse staff remind');
  PERFORM public.s4_as('6', '14b00000-0000-4000-8000-00000000000b');
  PERFORM public.s4_fails(format('SELECT app.rpc_payment_reminder_begin(%L, ''email'', ''stage4-f-8'')', i1), 'OM002', 'invoice of another workspace');
  PERFORM public.s4_is((SELECT count(*) FROM public.return_requests)::text || (SELECT count(*) FROM public.supplier_returns) || (SELECT count(*) FROM public.payment_refunds) || (SELECT count(*) FROM public.invoice_payment_reminders)
    || (SELECT count(*) FROM public.marketplace_claims) || (SELECT count(*) FROM public.return_request_items), '000000', 'another workspace sees nothing');
END $$;
RESET ROLE;
SELECT set_config('app.ctx_sig', '', true), set_config('app.current_tenant_id', '', true), set_config('app.current_role', '', true);
GRANT sync_worker TO postgres;
CREATE FUNCTION public.s4_claim() RETURNS text LANGUAGE sql AS $$
  SELECT coalesce(string_agg(e->>'invoice_id', ','), '-') FROM jsonb_array_elements(app.payment_reminders_claim(5)) e WHERE e->>'tenant_id' = '14b00000-0000-4000-8000-00000000000a' $$;
SELECT public.s4_is(public.s4_claim(), '-', 'nothing goes out until the workspace turns it on');
INSERT INTO public.notification_settings (tenant_id, payment_reminders_enabled) VALUES ('14b00000-0000-4000-8000-00000000000a', true)
ON CONFLICT (tenant_id) DO UPDATE SET payment_reminders_enabled = true;
UPDATE public.tenants SET sandbox_mode = true WHERE id = '14b00000-0000-4000-8000-00000000000a';
SELECT public.s4_is(public.s4_claim(), '-', 'demo workspaces send nothing');
SELECT public.s4_is(app.reminder_payload('14b00000-0000-4000-8000-00000000000a', current_setting('s4.i1')::uuid, NULL)->>'sandbox', 'true', 'the server knows it must not send for a demo workspace');
UPDATE public.tenants SET sandbox_mode = false WHERE id = '14b00000-0000-4000-8000-00000000000a';
-- Reminders by hand and demo sends elsewhere leave the scheduled day of this workspace alone.
SET LOCAL session_replication_role = replica;
INSERT INTO public.invoice_payment_reminders (tenant_id, invoice_id, channel, trigger_source, status, days_overdue, balance_due, currency)
SELECT '14b00000-0000-4000-8000-00000000000b', gen_random_uuid(), 'email', CASE WHEN n % 2 = 0 THEN 'manual' ELSE 'scheduled' END, CASE WHEN n % 2 = 0 THEN 'sent' ELSE 'stubbed' END, 1, 1, 'INR' FROM generate_series(1, 120) n;
SET LOCAL session_replication_role = origin;
SELECT public.s4_is(public.s4_claim(), current_setting('s4.i2'), 'the one invoice nobody reminded about');
SET LOCAL session_replication_role = replica;
DELETE FROM public.invoice_payment_reminders WHERE tenant_id = '14b00000-0000-4000-8000-00000000000b';
SET LOCAL session_replication_role = origin;
SELECT public.s4_is(public.s4_claim(), '-', 'the next run finds it reserved');
SELECT app.payment_reminder_job_finish(id, 'stubbed', NULL, 'live_disabled') FROM public.invoice_payment_reminders WHERE trigger_source = 'scheduled' AND tenant_id = '14b00000-0000-4000-8000-00000000000a';
SELECT public.s4_is(concat_ws('|', actor_type, status, entity_id, metadata->>'delivery'), concat_ws('|', 'system', 'success', current_setting('s4.i2'), 'stubbed'), 'scheduled reminder in the action log')
FROM public.audit_logs WHERE action = 'invoice.payment_reminder' AND tenant_id = '14b00000-0000-4000-8000-00000000000a';
SELECT public.s4_is(public.s4_claim(), '-', 'the cooldown holds after the send');
UPDATE public.invoice_payment_reminders SET sent_at = now() - interval '4 days' WHERE trigger_source = 'scheduled';
SELECT public.s4_is(public.s4_claim(), current_setting('s4.i2'), 'due again after the cooldown');
-- Daily limit of the workspace: 20 e-mails, manual and scheduled together.
INSERT INTO public.invoice_payment_reminders (tenant_id, invoice_id, channel, trigger_source, status, days_overdue, balance_due, currency)
SELECT '14b00000-0000-4000-8000-00000000000a', current_setting('s4.i3')::uuid, 'email', 'manual', 'sent', 1, 1, 'INR' FROM generate_series(1, 20);
UPDATE public.invoice_payment_reminders SET sent_at = now() - interval '4 days' WHERE invoice_id <> current_setting('s4.i3')::uuid;
SELECT public.s4_is(public.s4_claim(), '-', 'daily limit reached');
SELECT public.s4_as('2');
SET LOCAL ROLE app_runtime;
SELECT public.s4_fails(format('SELECT app.rpc_payment_reminder_begin(%L, ''email'', ''stage4-f-cap'')', current_setting('s4.i1')), 'OM067', 'daily limit for people too', 'reminder_daily_cap');
RESET ROLE;
-- A send whose outcome is unknown is not repeated once the money is no longer due.
UPDATE public.invoice_payment_reminders SET sent_at = now() - interval '4 days';
SET LOCAL ROLE app_runtime;
SELECT public.s4_is(app.rpc_payment_reminder_begin(current_setting('s4.i1')::uuid, 'email', 'stage4-f-late')->>'status', 'reserved', 'reserved');
RESET ROLE;
UPDATE public.invoices SET due_date = public.s4_today() + 5 WHERE id = current_setting('s4.i1')::uuid;
SET LOCAL ROLE app_runtime;
SELECT public.s4_fails(format('SELECT app.rpc_payment_reminder_begin(%L, ''email'', ''stage4-f-late'')', current_setting('s4.i1')), 'OM067', 'repeat after the due date moved', 'not_overdue');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- G. Row security, grants, tenant guard
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['return_requests', 'return_request_items', 'marketplace_claims', 'supplier_returns', 'supplier_return_items', 'invoice_payment_reminders', 'payment_refunds'] LOOP
    IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN RAISE EXCEPTION 'FAIL: % has no forced RLS', t; END IF;
    PERFORM public.s4_is(public.s4_try('app_runtime', format('INSERT INTO public.%I (tenant_id) VALUES (gen_random_uuid())', t)), '42501', 'session writes ' || t);
    PERFORM public.s4_is(public.s4_try('app_runtime', format('DELETE FROM public.%I', t)), '42501', 'session deletes ' || t);
    PERFORM public.s4_is(public.s4_try('authenticated', format('SELECT 1 FROM public.%I', t)), '42501', 'browser role reads ' || t);
    PERFORM public.s4_is(public.s4_try('sync_worker', format('SELECT 1 FROM public.%I', t)), '42501', 'worker reads ' || t);
  END LOOP;
  PERFORM public.s4_is(public.s4_try('app_runtime', 'SELECT app.payment_reminders_claim(1)'), '42501', 'a session runs the reminder job');
  PERFORM public.s4_is(public.s4_try('sync_worker', 'SELECT app.rpc_order_refund(''{}'', ''stage4-g-1'')'), '42501', 'the worker pays refunds');
  PERFORM public.s4_is(public.s4_try('app_runtime', 'SELECT app.refund_post(NULL, NULL, NULL, NULL, ''cash'', 1, NULL, NULL, ''k'')'), '42501', 'the refund helper is internal');
END $$;
SELECT public.s4_is((public.s4_try('postgres', format('INSERT INTO public.return_requests (tenant_id, return_number, order_id, warehouse_id, source, reason) VALUES (''14b00000-0000-4000-8000-00000000000b'', ''X'', %L, ''34b00000-0000-4000-8000-00000000000b'', ''customer'', ''cross'')', current_setting('s4.milk'))) <> 'ok')::text,
  'true', 'a return cannot point at another workspace''s order');
SELECT public.s4_fails('UPDATE public.tenants SET upi_id = ''not a vpa'' WHERE id = ''14b00000-0000-4000-8000-00000000000a''', '23514', 'UPI ID format');

SELECT ok(true, 'stage 4 returns, refunds, debit notes, reminders');
SELECT * FROM finish();
ROLLBACK;
