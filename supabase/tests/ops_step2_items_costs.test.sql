-- Ops Step 2A (migration 040): item types, associated items on orders, services, purchase cost and extra costs.
-- Same convention as the other suites: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` per section.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(9);
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('c5200000-0000-4000-8000-000000000001', 'ops2-test', 'O2 Test', false, 500, 5, 20, 5, 500, 2);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, timezone) VALUES
  ('15200000-0000-4000-8000-00000000000a', 'ops2-test-a', 'O2 Test A', 'IN', 'INR', 'Asia/Kolkata'),
  ('15200000-0000-4000-8000-00000000000b', 'ops2-test-b', 'O2 Test B', 'IN', 'INR', NULL);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('15200000-0000-4000-8000-00000000000a', 'c5200000-0000-4000-8000-000000000001', 'active'),
  ('15200000-0000-4000-8000-00000000000b', 'c5200000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('25200000-0000-4000-8000-000000000001', 'admin@o2.test'), ('25200000-0000-4000-8000-000000000002', 'ops@o2.test'),
  ('25200000-0000-4000-8000-000000000003', 'wh@o2.test'), ('25200000-0000-4000-8000-000000000004', 'rep@o2.test'),
  ('25200000-0000-4000-8000-000000000005', 'viewer@o2.test'), ('25200000-0000-4000-8000-000000000006', 'adminb@o2.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('15200000-0000-4000-8000-00000000000a', '25200000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('15200000-0000-4000-8000-00000000000a', '25200000-0000-4000-8000-000000000002', 'operations_manager'),
  ('15200000-0000-4000-8000-00000000000a', '25200000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('15200000-0000-4000-8000-00000000000a', '25200000-0000-4000-8000-000000000004', 'sales_rep'),
  ('15200000-0000-4000-8000-00000000000a', '25200000-0000-4000-8000-000000000005', 'viewer'),
  ('15200000-0000-4000-8000-00000000000b', '25200000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('15200000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true, '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "tax_id": "27AAAAA0000A1Z5"}');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('35200000-0000-4000-8000-000000000001', '15200000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('35200000-0000-4000-8000-000000000002', '15200000-0000-4000-8000-00000000000a', 'W2', 'WH Two');
INSERT INTO public.pos_registers (id, tenant_id, warehouse_id, code, name) VALUES
  ('65200000-0000-4000-8000-000000000001', '15200000-0000-4000-8000-00000000000a', '35200000-0000-4000-8000-000000000001', 'R1', 'Till');
-- 1 SOAP, 2 GBOX (associated, counted), 3 TAPE (associated, not counted), 4 WRAP (service), 5 SET = 2 SOAP + 1 GBOX + 1 TAPE, 6 PLAIN, 7 SPARE.
-- SOAP and PLAIN only give cost_price, the way seed data and older code do.
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, is_bundle, item_kind, is_sellable, track_inventory, reorder_point) VALUES
  ('45200000-0000-4000-8000-000000000001', '15200000-0000-4000-8000-00000000000a', 'SOAP', 'Soap', 100, 200, false, 'goods', true, true, 0),
  ('45200000-0000-4000-8000-000000000002', '15200000-0000-4000-8000-00000000000a', 'GBOX', 'Gift box', 12, NULL, false, 'associated', false, true, 5),
  ('45200000-0000-4000-8000-000000000003', '15200000-0000-4000-8000-00000000000a', 'TAPE', 'Tape', 0, NULL, false, 'associated', false, false, 0),
  ('45200000-0000-4000-8000-000000000004', '15200000-0000-4000-8000-00000000000a', 'WRAP', 'Gift wrapping', NULL, 50, false, 'service', true, false, 0),
  ('45200000-0000-4000-8000-000000000005', '15200000-0000-4000-8000-00000000000a', 'SET', 'Soap gift set', NULL, 500, true, 'goods', true, false, 0),
  ('45200000-0000-4000-8000-000000000006', '15200000-0000-4000-8000-00000000000a', 'PLAIN', 'Plain', 10, 100, false, 'goods', true, true, 0),
  ('45200000-0000-4000-8000-000000000007', '15200000-0000-4000-8000-00000000000a', 'SPARE', 'Spare', 10, 100, false, 'goods', true, true, 0),
  ('45200000-0000-4000-8000-00000000000b', '15200000-0000-4000-8000-00000000000b', 'PB', 'Product B', 10, 20, false, 'goods', true, true, 0);
INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
SELECT '15200000-0000-4000-8000-00000000000a', '45200000-0000-4000-8000-000000000005', ('45200000-0000-4000-8000-00000000000' || c.n)::uuid, c.q
FROM (VALUES (1, 2), (2, 1), (3, 1)) c(n, q);
SET CONSTRAINTS public.product_bundle_items_selling_item IMMEDIATE;
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('75200000-0000-4000-8000-000000000001', '15200000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', ARRAY['35200000-0000-4000-8000-000000000001']::uuid[]);
INSERT INTO public.manual_stores (id, tenant_id, name) VALUES ('b5200000-0000-4000-8000-000000000001', '15200000-0000-4000-8000-00000000000a', 'Web shop');

GRANT app_login TO postgres;
CREATE FUNCTION public.o2_as(p_user integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(('25200000-0000-4000-8000-00000000000' || p_user)::uuid,
    CASE p_user WHEN 6 THEN '15200000-0000-4000-8000-00000000000b' ELSE '15200000-0000-4000-8000-00000000000a' END::uuid);
END $$;
CREATE FUNCTION public.o2_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
CREATE FUNCTION public.o2_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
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
CREATE FUNCTION public.o2_p(n integer) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT ('45200000-0000-4000-8000-00000000000' || n)::uuid $$;
-- purchase cost / full cost as stored.
CREATE FUNCTION public.o2_cost(n integer) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT concat_ws('/', purchase_cost, cost_price) FROM public.products WHERE id = public.o2_p(n) $$;
-- available/reserved in W1.
CREATE FUNCTION public.o2_bal(n integer) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT coalesce((SELECT concat_ws('/', available::float, reserved::float) FROM public.stock_balances WHERE product_id = public.o2_p(n) AND warehouse_id = '35200000-0000-4000-8000-000000000001'), '-') $$;
CREATE FUNCTION public.o2_ledger(n integer) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT count(*)::text FROM public.stock_ledger WHERE product_id = public.o2_p(n) $$;
CREATE FUNCTION public.o2_doc(p_lines integer[][], p_extra jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  WITH l AS (SELECT p_lines[i][1] AS n, p_lines[i][2]::numeric AS q FROM generate_subscripts(p_lines, 1) i)
  SELECT jsonb_build_object('channel', 'manual', 'warehouse_id', '35200000-0000-4000-8000-000000000001', 'payment_type', 'prepaid', 'confirm', true,
    'place_of_supply', '27', 'supply_type', 'intra_state', 'buyer', '{"name": "Asha"}'::jsonb,
    'lines', (SELECT jsonb_agg(jsonb_build_object('product_id', public.o2_p(l.n), 'quantity', l.q, 'unit_price', 100, 'discount', 0, 'taxable_value', l.q * 100, 'tax_rate', 18,
      'tax_amount', l.q * 18, 'line_total', l.q * 118, 'tax_components', jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', 9, 'amount', l.q * 9), jsonb_build_object('code', 'SGST', 'rate', 9, 'amount', l.q * 9)))) FROM l),
    'totals', (SELECT jsonb_build_object('subtotal', sum(l.q) * 100, 'tax_total', sum(l.q) * 18, 'discount_total', 0, 'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', sum(l.q) * 118) FROM l)) || p_extra $$;
CREATE FUNCTION public.o2_move(p_order uuid, p_to text, p_key text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM app.rpc_order_transition(p_order, p_to, (SELECT updated_at FROM public.orders WHERE id = p_order), CASE WHEN p_to = 'cancelled' THEN 'changed mind' END, NULL, NULL, NULL, p_key);
END $$;
-- needed:taken of an order's associated items, by SKU.
CREATE FUNCTION public.o2_assoc(p_order uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT string_agg(p.sku || ' ' || a.quantity_needed::float || ':' || a.quantity_taken::float, ', ' ORDER BY p.sku)
  FROM public.order_associated_items a JOIN public.products p ON p.id = a.product_id WHERE a.order_id = p_order $$;
CREATE FUNCTION public.o2_box(p_qty numeric, p_key text) RETURNS void LANGUAGE sql AS $$
  SELECT count(*) FROM app.rpc_stock_adjust('35200000-0000-4000-8000-000000000001', public.o2_p(2), 'available', p_qty, CASE WHEN p_qty > 0 THEN 'receipt' ELSE 'adjustment' END, 'r', NULL, p_key, NULL) $$;

-- ---------------------------------------------------------------------------
-- 1. Types and recipes
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('SOAP', 'is_sellable = false', 'goods are sold'), ('GBOX', 'is_sellable = true', 'associated items are not sold'), ('SOAP', 'is_transport_service = true', 'transport is a service'),
    ('GBOX', 'service_tax_mode = ''same_as_goods''', 'tax mode is for services'), ('WRAP', 'track_inventory = true', 'services hold no stock'), ('SET', 'track_inventory = true', 'Products hold no stock'),
    ('SET', 'item_kind = ''service''', 'a Product is goods'), ('SOAP', 'item_kind = ''combo''', 'unknown type'), ('SOAP', 'purchase_cost = -1', 'negative cost')) t(sku, change, what) LOOP
    PERFORM public.o2_fails(format('UPDATE public.products SET %s WHERE sku = %L AND tenant_id = ''15200000-0000-4000-8000-00000000000a''', c.change, c.sku), '23514', c.what);
  END LOOP;
  UPDATE public.products SET is_transport_service = true, service_tax_mode = 'same_as_goods' WHERE id = public.o2_p(4);
  PERFORM public.o2_fails(format('INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) VALUES (''15200000-0000-4000-8000-00000000000a'', %L, %L, 1)', public.o2_p(5), public.o2_p(4)),
    'OM024', 'service in a Product', 'service_item');
  PERFORM public.o2_fails(format('DELETE FROM public.product_bundle_items WHERE bundle_product_id = %L AND component_product_id = %L', public.o2_p(5), public.o2_p(1)), 'OM024', 'only boxes left', 'selling_item_required');
  PERFORM public.o2_fails(format('UPDATE public.product_bundle_items SET quantity = 1.5 WHERE bundle_product_id = %L', public.o2_p(5)), '22023', 'whole quantities');
  PERFORM public.o2_is((SELECT count(*)::text FROM public.product_bundle_items WHERE bundle_product_id = public.o2_p(5)), '3', 'recipe untouched');
END $$;
SELECT ok(true, 'types and recipes');

-- ---------------------------------------------------------------------------
-- 2. Costs
-- ---------------------------------------------------------------------------
SELECT public.o2_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb;
BEGIN
  PERFORM public.o2_is(public.o2_cost(1), '100.0000/100.0000', 'cost_price alone means the price paid');
  PERFORM app.rpc_product_extra_costs_set(public.o2_p(1), '[{"label": "Shipping", "basis": "percent", "value": "8"}, {"label": "Packing charge", "basis": "amount", "value": "3.00"}]');
  PERFORM public.o2_is(public.o2_cost(1), '100.0000/111.0000', 'item: 100 + 8% + 3');
  PERFORM app.rpc_product_extra_costs_set(public.o2_p(5), '[{"label": "Packing charge", "basis": "amount", "value": "3.00"}]');
  PERFORM public.o2_is((SELECT concat_ws('/', component_cost, extra_cost, cost_price, purchase_cost) FROM app.product_costs(ARRAY[public.o2_p(5)])), '234.0000/3.0000/237.0000', 'Product: 2 x 111 + 12 + 0 + 3');
  PERFORM public.o2_is((SELECT concat_ws('/', component_cost, extra_cost, full_cost) FROM app.bundle_component_costs(ARRAY[public.o2_p(5), public.o2_p(1)])), '234.0000/3.0000/237.0000', 'component helper: Products only, same numbers');
  -- A percentage on a Product counts from its components, never from the other extras.
  PERFORM app.rpc_product_extra_costs_set(public.o2_p(5), '[{"label": "a", "basis": "amount", "value": "100"}, {"label": "b", "basis": "percent", "value": "10"}, {"label": "c", "basis": "percent", "value": "10"}]');
  PERFORM public.o2_is((SELECT cost_price::text FROM app.product_costs(ARRAY[public.o2_p(5)])), '380.8000', 'no compounding');
  PERFORM app.rpc_product_extra_costs_set(public.o2_p(5), '[{"label": "Packing charge", "basis": "amount", "value": "3"}]');
  -- Extras stay on top when only the price paid changes, and go when their lines go.
  UPDATE public.products SET purchase_cost = 0.0333 WHERE id = public.o2_p(1);
  PERFORM public.o2_is(public.o2_cost(1), '0.0333/3.0360', '0.0333 x 8% = 0.002664, rounded to 0.0027');
  UPDATE public.products SET cost_price = 100 WHERE id = public.o2_p(1);
  PERFORM public.o2_is(public.o2_cost(1), '100.0000/111.0000', 'an old writer sets the price paid');
  UPDATE public.products SET name = 'Soap bar' WHERE id = public.o2_p(1);
  PERFORM public.o2_is(public.o2_cost(1), '100.0000/111.0000', 'other edits leave costs alone');
  UPDATE public.products SET purchase_cost = 10 WHERE id = public.o2_p(6);
  -- One component without a cost: the Product's cost is unknown, not too low.
  UPDATE public.products SET purchase_cost = NULL WHERE id = public.o2_p(2);
  PERFORM public.o2_is((SELECT concat_ws('/', component_cost, cost_price) FROM app.product_costs(ARRAY[public.o2_p(5)])), '', 'unknown component cost');
  UPDATE public.products SET purchase_cost = 12 WHERE id = public.o2_p(2);

  PERFORM public.o2_fails(format('SELECT app.rpc_product_extra_costs_set(%L, (SELECT jsonb_agg(''{"label": "x", "basis": "amount", "value": "1"}''::jsonb) FROM generate_series(1, 21)))', public.o2_p(1)), '22023', '21 lines', 'extra_costs');
  FOREACH v IN ARRAY ARRAY['{"label": "", "basis": "amount", "value": "1"}', '{"label": "x", "basis": "tax", "value": "1"}', '{"label": "x", "basis": "amount", "value": "-1"}',
                           '{"label": "x", "basis": "percent", "value": "1001"}', '{"label": "x", "basis": "amount"}']::jsonb[] LOOP
    PERFORM public.o2_fails(format('SELECT app.rpc_product_extra_costs_set(%L, jsonb_build_array(%L::jsonb))', public.o2_p(1), v), '22023', 'bad line ' || v::text);
  END LOOP;
  PERFORM public.o2_is((SELECT lines::text FROM app.product_extra_cost_lines(ARRAY[public.o2_p(1)])),
    '[{"basis": "percent", "label": "Shipping", "value": "8.0000", "sortOrder": 0}, {"basis": "amount", "label": "Packing charge", "value": "3.0000", "sortOrder": 1}]', 'failed saves keep the lines');
  PERFORM public.o2_fails(format('SELECT app.rpc_product_extra_costs_set(%L, ''[]'')', '45200000-0000-4000-8000-00000000000b'), 'OM002', 'another workspace''s product');

  v := app.rpc_tenant_default_extra_costs_set('[{"label": "Shipping", "basis": "percent", "value": "8"}]', NULL);
  PERFORM public.o2_is(v#>>'{lines,0,value}', '8.0000', 'default lines');
  PERFORM public.o2_fails('SELECT app.rpc_tenant_default_extra_costs_set(''[]'', NULL)', 'OM041', 'stale defaults');
  PERFORM app.rpc_tenant_default_extra_costs_set('[]', (v->>'updatedAt')::timestamptz);
  PERFORM public.o2_is(app.tenant_default_extra_cost_lines()::text, '{"lines": [], "updatedAt": null}', 'defaults emptied');
  PERFORM app.rpc_tenant_default_extra_costs_set('[{"label": "Shipping", "basis": "percent", "value": "8"}]', NULL);
END $$;
RESET ROLE;
SELECT ok(true, 'item 111.00, Product 237.00, percentages never compound');

-- ---------------------------------------------------------------------------
-- 3. Purchase orders: weighted average on the price paid; boxes and tape can be bought
-- ---------------------------------------------------------------------------
SELECT public.o2_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb; v_sup uuid; v_po uuid; v_doc jsonb; i integer;
BEGIN
  v_sup := (app.rpc_supplier_save('{"name": "Soap Works", "currency": "INR"}', NULL, NULL)->>'supplier_id')::uuid;
  v_doc := jsonb_build_object('supplier_id', v_sup, 'warehouse_id', '35200000-0000-4000-8000-000000000001', 'currency', 'INR', 'exchange_rate', '1', 'lines', jsonb_build_array(
    jsonb_build_object('product_id', public.o2_p(1), 'quantity', '20', 'unit_price', '100', 'tax_rate', '0'),
    jsonb_build_object('product_id', public.o2_p(2), 'quantity', '2', 'unit_price', '12', 'tax_rate', '0'),
    jsonb_build_object('product_id', public.o2_p(3), 'quantity', '50', 'unit_price', '4', 'tax_rate', '0')));
  PERFORM public.o2_fails(format('SELECT app.rpc_po_save(%L, NULL, NULL, ''o2-po-svc-1'')', jsonb_set(v_doc, '{lines,0,product_id}', to_jsonb(public.o2_p(4)))), 'OM024', 'service on a purchase order', 'service_item');
  PERFORM public.o2_fails(format('SELECT app.rpc_po_save(%L, NULL, NULL, ''o2-po-set-1'')', jsonb_set(v_doc, '{lines,0,product_id}', to_jsonb(public.o2_p(5)))), 'OM022', 'Product on a purchase order');
  v_po := (app.rpc_po_save(v_doc, NULL, NULL, 'o2-po-key-1')->>'purchase_order_id')::uuid;
  PERFORM app.rpc_po_transition(v_po, 'send', NULL, (SELECT updated_at FROM public.purchase_orders WHERE id = v_po));
  -- Two receipts at the price already paid: the extras are not added again and again.
  FOR i IN 1..2 LOOP
    v := app.rpc_po_receive(v_po, (SELECT jsonb_agg(jsonb_build_object('item_id', x.id, 'quantity', (x.quantity_ordered / 2)::numeric(14, 4)::text)) FROM public.purchase_order_items x WHERE x.purchase_order_id = v_po), NULL, NULL, NULL, 'o2-rcv-' || i);
    PERFORM public.o2_is(public.o2_cost(1), '100.0000/111.0000', 'cost after receipt ' || i);
  END LOOP;
  PERFORM public.o2_is(v->>'status', 'completed', 'everything received');
  PERFORM public.o2_is(public.o2_bal(1) || ' ' || public.o2_bal(2), '20/0 2/0', 'stock in');
  PERFORM public.o2_is(public.o2_cost(3), '4.0000/4.0000', 'uncounted tape takes the latest price');
  PERFORM public.o2_is(public.o2_ledger(3) || public.o2_bal(3), '0-', 'and moves no stock');
  UPDATE public.products SET purchase_cost = 0 WHERE id = public.o2_p(3);
  -- Stock is worth what was paid for it.
  v := app.inventory_valuation(NULL, 50, 0);
  PERFORM public.o2_is((SELECT string_agg(r->>'sku' || ' ' || (r->>'unit_cost') || ' ' || (r->>'wac_value'), ', ' ORDER BY r->>'sku') FROM jsonb_array_elements(v->'rows') r),
    'GBOX 12.0000 24.0000, SOAP 100.0000 2000.0000', 'valuation on purchase cost; no services');

  PERFORM public.o2_fails(format('SELECT * FROM app.rpc_stock_adjust(''35200000-0000-4000-8000-000000000001'', %L, ''available'', 1, ''opening'', NULL, NULL, ''o2-adj-svc'', NULL)', public.o2_p(4)), 'OM022', 'stock of a service');
  PERFORM public.o2_fails(format('SELECT * FROM app.rpc_stock_transfer_dispatch(''35200000-0000-4000-8000-000000000001'', ''35200000-0000-4000-8000-000000000002'', %L, 1, NULL, ''o2-xfer-svc'', NULL)', public.o2_p(4)), 'OM022', 'transfer of a service');
  PERFORM public.o2_fails(format('SELECT app.rpc_stock_count_create(jsonb_build_object(''warehouse_id'', ''35200000-0000-4000-8000-000000000001'', ''product_ids'', jsonb_build_array(%L)), ''o2-count-svc'')', public.o2_p(4)), 'OM002', 'count of a service', 'product_ids');
  v := app.rpc_stock_count_create(jsonb_build_object('warehouse_id', '35200000-0000-4000-8000-000000000001', 'product_ids', jsonb_build_array(public.o2_p(2))), 'o2-count-box');
  PERFORM public.o2_is((SELECT count(*)::text FROM public.stock_count_lines WHERE session_id = (v->>'session_id')::uuid), '1', 'boxes are counted');
END $$;
RESET ROLE;
SELECT ok(true, 'receiving twice adds no extras twice; valuation on purchase cost; services refused');

-- ---------------------------------------------------------------------------
-- 4. Selling: who may be on a document
-- ---------------------------------------------------------------------------
SELECT public.o2_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  r record; o record;
  h jsonb := '{"register_id": "65200000-0000-4000-8000-000000000001", "payments": [{"method": "cash", "amount": "118"}]}';
BEGIN
  PERFORM public.o2_fails(format('SELECT app.rpc_order_create(%L, ''o2-ord-box-1'')', public.o2_doc(ARRAY[[2, 1]])), 'OM024', 'box on an order', 'associated_item');
  PERFORM public.o2_fails(format('SELECT app.rpc_quote_save(%L, ''o2-quo-box-1'')', public.o2_doc(ARRAY[[2, 1]])), 'OM024', 'box on a quotation', 'associated_item');
  PERFORM app.rpc_pos_session_open('65200000-0000-4000-8000-000000000001', 0, 'o2-sess-0001');
  PERFORM public.o2_fails(format('SELECT app.rpc_pos_checkout(%L, ''o2-pos-box-1'')', public.o2_doc(ARRAY[[2, 1]], h)), 'OM024', 'box at the till', 'associated_item');
  SELECT * INTO r FROM app.rpc_pos_checkout(public.o2_doc(ARRAY[[4, 1]], h), 'o2-pos-svc-1');
  PERFORM public.o2_is((SELECT status || stock_short::text FROM public.orders WHERE id = r.order_id), 'deliveredfalse', 'service sold at the till');

  -- Quotation: margin on the full cost (237), not on the price paid.
  SELECT * INTO r FROM app.rpc_quote_save(public.o2_doc(ARRAY[[5, 1], [1, 1], [4, 1]]), 'o2-quo-0001');
  PERFORM public.o2_is((SELECT string_agg(coalesce(m.cost_price::text, '?'), ',' ORDER BY i.line_no) FROM public.quotation_items i JOIN app.quote_margins(ARRAY[r.quotation_id]) m ON m.item_id = i.id), '237.0000,111.0000,?', 'quote costs');

  -- A service and an item on one order: nothing to reserve, pick or scan for the service.
  SELECT * INTO o FROM app.rpc_order_create(public.o2_doc(ARRAY[[4, 1], [1, 1]]), 'o2-ord-svc-1');
  PERFORM public.o2_is(o.status || o.stock_short::text || public.o2_bal(1), 'confirmedfalse19/1', 'service on an order');
  PERFORM public.o2_is((SELECT string_agg(product_id::text || quantity::float, ',') FROM app.order_pack_requirements(app.current_tenant_id(), o.order_id)), public.o2_p(1)::text || '1', 'only the item is packed');
  PERFORM app.rpc_order_pack_verify(o.order_id, (SELECT updated_at FROM public.orders WHERE id = o.order_id), jsonb_build_array(jsonb_build_object('product_id', public.o2_p(1), 'quantity', '1')), false, 'o2-pack-svc-1');
  PERFORM public.o2_is((SELECT status FROM public.orders WHERE id = o.order_id), 'packed', 'packed without a scan of the service');
  PERFORM public.o2_move(o.order_id, 'shipped', 'o2-ship-svc-1');
  -- It cannot come back into the warehouse; the item can.
  PERFORM public.o2_fails(format('SELECT app.rpc_return_create(jsonb_build_object(''order_id'', %L, ''reason'', ''not needed'', ''items'', jsonb_build_array(jsonb_build_object(''order_item_id'', %L, ''quantity'', 1))), ''o2-ret-svc-1'')', o.order_id,
    (SELECT id FROM public.order_items WHERE order_id = o.order_id AND product_id = public.o2_p(4))), 'OM024', 'return of a service', 'service_item');
  PERFORM app.rpc_return_create(jsonb_build_object('order_id', o.order_id, 'reason', 'does not fit', 'items', jsonb_build_array(jsonb_build_object('order_item_id',
    (SELECT id FROM public.order_items WHERE order_id = o.order_id AND product_id = public.o2_p(1)), 'quantity', 1))), 'o2-ret-item-1');
  -- An order of services alone ships too.
  SELECT * INTO o FROM app.rpc_order_create(public.o2_doc(ARRAY[[4, 2]]), 'o2-ord-svc-2');
  PERFORM public.o2_move(o.order_id, 'packed', 'o2-pack-svc-2');
  PERFORM public.o2_move(o.order_id, 'shipped', 'o2-ship-svc-2');
  PERFORM public.o2_is(public.o2_ledger(4), '0', 'a service never moves stock');
  -- Money can still be given back for it.
  SELECT * INTO r FROM app.rpc_invoice_issue(o.order_id, 'tax_invoice', NULL, false, NULL, 'o2-inv-svc-2');
  PERFORM app.rpc_credit_note_issue(r.invoice_id, (SELECT jsonb_build_array(jsonb_build_object('invoice_item_id', i.id, 'quantity', '1')) FROM public.invoice_items i WHERE i.invoice_id = r.invoice_id), 'not done', NULL, 'o2-cn-svc-2', NULL);
END $$;
RESET ROLE;
DO $$
DECLARE
  t text; n integer;
BEGIN
  -- Listings and price lists, whatever writes them.
  FOREACH n IN ARRAY ARRAY[2, 4] LOOP
    t := CASE n WHEN 2 THEN 'associated_item' ELSE 'service_item' END;
    PERFORM public.o2_fails(format('INSERT INTO public.sku_mappings (tenant_id, product_id, channel_connection_id, external_sku) VALUES (''15200000-0000-4000-8000-00000000000a'', %L, ''75200000-0000-4000-8000-000000000001'', ''X'')', public.o2_p(n)), 'OM024', 'mapping ' || t, t);
    PERFORM public.o2_fails(format('INSERT INTO public.store_listings (tenant_id, manual_store_id, product_id) VALUES (''15200000-0000-4000-8000-00000000000a'', ''b5200000-0000-4000-8000-000000000001'', %L)', public.o2_p(n)), 'OM024', 'store listing ' || t, t);
  END LOOP;
END $$;
SELECT ok(true, 'associated items refused, services sold and skipped by the warehouse');

-- ---------------------------------------------------------------------------
-- 5. Boxes on orders: never in the way, never below zero, put back exactly
-- ---------------------------------------------------------------------------
SELECT public.o2_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o record; o2 record; inv record;
BEGIN
  PERFORM public.o2_box(-2, 'o2-box-out-1');
  PERFORM public.o2_is(public.o2_bal(2) || ' ' || app.bundle_available_qty(app.current_tenant_id(), public.o2_p(5), NULL)::float, '0/0 9', 'no boxes: still 9 sets of 2 out of 19 soaps');
  SELECT * INTO o FROM app.rpc_order_create(public.o2_doc(ARRAY[[5, 2]]), 'o2-set-0001');
  PERFORM public.o2_is(o.status || o.stock_short::text, 'confirmedfalse', 'no boxes: not short');
  PERFORM public.o2_is(public.o2_assoc(o.order_id), 'GBOX 2:0, TAPE 2:0', 'snapshot');
  PERFORM public.o2_is((SELECT string_agg(product_id::text || quantity::float, ',') FROM app.order_pack_requirements(app.current_tenant_id(), o.order_id)), public.o2_p(1)::text || '4', 'boxes are not scanned');
  PERFORM public.o2_is((SELECT count(*)::text FROM public.order_item_components c WHERE c.order_id = o.order_id), '1', 'components stay selling items');
  PERFORM public.o2_move(o.order_id, 'packed', 'o2-set-pack-1');
  PERFORM public.o2_move(o.order_id, 'shipped', 'o2-set-ship-1');
  PERFORM public.o2_is(public.o2_bal(2) || ' ' || public.o2_assoc(o.order_id), '0/0 GBOX 2:0, TAPE 2:0', 'shipped without boxes');

  -- One box, two needed: the invoice takes one, the void gives one back.
  PERFORM public.o2_box(1, 'o2-box-in-1');
  SELECT * INTO o FROM app.rpc_order_create(public.o2_doc(ARRAY[[5, 2]]), 'o2-set-0002');
  PERFORM public.o2_is(public.o2_bal(2), '1/0', 'boxes are not reserved');
  SELECT * INTO inv FROM app.rpc_invoice_issue(o.order_id, 'tax_invoice', NULL, false, NULL, 'o2-set-inv-2');
  PERFORM public.o2_is(public.o2_bal(2) || ' ' || public.o2_assoc(o.order_id), '0/0 GBOX 2:1, TAPE 2:0', 'took what was there');
  PERFORM public.o2_box(5, 'o2-box-in-2');
  PERFORM app.rpc_invoice_void(inv.invoice_id, 'keyed in error', 'o2-set-void-2');
  PERFORM public.o2_is(public.o2_bal(2) || ' ' || public.o2_assoc(o.order_id), '6/0 GBOX 2:0, TAPE 2:0', 'put back exactly one');
  PERFORM public.o2_move(o.order_id, 'cancelled', 'o2-set-cancel-2');
  PERFORM public.o2_is(public.o2_bal(2), '6/0', 'cancelling gives nothing twice');

  -- A changed recipe does not change orders already taken; a customer return brings no box back.
  SELECT * INTO o2 FROM app.rpc_order_create(public.o2_doc(ARRAY[[5, 1]]), 'o2-set-0003');
  UPDATE public.product_bundle_items SET quantity = 3 WHERE bundle_product_id = public.o2_p(5) AND component_product_id = public.o2_p(2);
  PERFORM public.o2_move(o2.order_id, 'packed', 'o2-set-pack-3');
  PERFORM public.o2_move(o2.order_id, 'shipped', 'o2-set-ship-3');
  PERFORM public.o2_is(public.o2_bal(2) || ' ' || public.o2_assoc(o2.order_id), '5/0 GBOX 1:1, TAPE 1:0', 'old recipe on the old order');
  UPDATE public.product_bundle_items SET quantity = 1 WHERE bundle_product_id = public.o2_p(5) AND component_product_id = public.o2_p(2);
  PERFORM app.rpc_order_transition(o2.order_id, 'return_rto', (SELECT updated_at FROM public.orders WHERE id = o2.order_id), NULL, 'resellable', NULL, NULL, 'o2-set-rto-3');
  PERFORM public.o2_is(public.o2_bal(2), '5/0', 'a parcel that comes back returns no box');
  PERFORM public.o2_is((SELECT (sum(quantity_delta) = 5 AND min(balance_after) >= 0)::text FROM public.stock_ledger WHERE product_id = public.o2_p(2) AND bucket = 'available'), 'true', 'ledger agrees, never below zero');

  -- Two sets waiting, five boxes on the shelf, reorder point 5: three left after packing, so the buyer sees it.
  PERFORM app.rpc_order_create(public.o2_doc(ARRAY[[5, 2]]), 'o2-set-0004');
  PERFORM public.o2_is((SELECT concat_ws('/', (x->>'packing_demand_qty')::float, (x->>'reorder_point')::float) FROM jsonb_array_elements(app.buying_list_facts('35200000-0000-4000-8000-000000000001')->'items') x WHERE x->>'sku' = 'GBOX'), '2/5', 'buying list');
  PERFORM public.o2_is((SELECT count(*)::text FROM jsonb_array_elements(app.buying_list_facts('35200000-0000-4000-8000-000000000001')->'items') x WHERE x->>'sku' IN ('WRAP', 'TAPE', 'SET')), '0', 'nothing uncounted on it');
  PERFORM public.o2_is((SELECT count(*)::text FROM public.stock_alerts WHERE product_id = public.o2_p(2) AND status = 'open'), '1', 'low-stock alert for boxes');
END $$;
RESET ROLE;
SELECT ok(true, 'boxes never block, never go negative, come back exactly');

-- ---------------------------------------------------------------------------
-- 6. Changing the type
-- ---------------------------------------------------------------------------
SELECT public.o2_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o record; q record;
  assoc constant text := 'UPDATE public.products SET item_kind = ''associated'', is_sellable = false WHERE id = ''45200000-0000-4000-8000-000000000006''';
  svc constant text := 'UPDATE public.products SET item_kind = ''service'', track_inventory = false WHERE id = ''45200000-0000-4000-8000-000000000006''';
BEGIN
  PERFORM app.rpc_stock_adjust('35200000-0000-4000-8000-000000000001', public.o2_p(6), 'available', 5, 'opening', NULL, NULL, 'o2-plain-open', NULL);
  PERFORM public.o2_fails(svc, 'OM023', 'stock on hand', 'stock');
  SELECT * INTO o FROM app.rpc_order_create(public.o2_doc(ARRAY[[6, 1]]), 'o2-plain-1');
  PERFORM public.o2_fails(assoc, 'OM023', 'open order', 'open_orders');
  PERFORM public.o2_move(o.order_id, 'cancelled', 'o2-plain-cancel');
  SELECT * INTO q FROM app.rpc_quote_save(public.o2_doc(ARRAY[[6, 1]]), 'o2-plain-quo');
  PERFORM public.o2_fails(assoc, 'OM023', 'open quotation', 'open_quotations');
  PERFORM app.rpc_quote_transition(q.quotation_id, (SELECT updated_at FROM public.quotations WHERE id = q.quotation_id), 'cancel', 'no');
  PERFORM public.o2_fails('UPDATE public.products SET item_kind = ''associated'', is_sellable = false WHERE id = ''45200000-0000-4000-8000-000000000001''', 'OM023', 'the selling item of a Product, with orders');
END $$;
RESET ROLE;
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('85200000-0000-4000-8000-000000000001', '15200000-0000-4000-8000-00000000000a', '45200000-0000-4000-8000-000000000006', '75200000-0000-4000-8000-000000000001', 'S-PLAIN');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('95200000-0000-4000-8000-000000000001', '15200000-0000-4000-8000-00000000000a', '75200000-0000-4000-8000-000000000001', '85200000-0000-4000-8000-000000000001', '45200000-0000-4000-8000-000000000006', 'live');
SELECT public.o2_fails('UPDATE public.products SET item_kind = ''associated'', is_sellable = false WHERE id = ''45200000-0000-4000-8000-000000000006''', 'OM023', 'live listing', 'live_listings');
UPDATE public.channel_listings SET status = 'draft', on_channel = false WHERE id = '95200000-0000-4000-8000-000000000001';
UPDATE public.products SET item_kind = 'associated', is_sellable = false WHERE id = '45200000-0000-4000-8000-000000000006';
-- A delivered order is closed, its return is not: the type waits for the return.
SELECT public.o2_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o record; r record;
  svc constant text := 'UPDATE public.products SET item_kind = ''service'', track_inventory = false WHERE id = ''45200000-0000-4000-8000-000000000007''';
BEGIN
  PERFORM app.rpc_stock_adjust('35200000-0000-4000-8000-000000000001', public.o2_p(7), 'available', 1, 'opening', NULL, NULL, 'o2-spare-open', NULL);
  SELECT * INTO o FROM app.rpc_order_create(public.o2_doc(ARRAY[[7, 1]]), 'o2-spare-ord');
  PERFORM public.o2_move(o.order_id, 'packed', 'o2-spare-pack');
  PERFORM public.o2_move(o.order_id, 'shipped', 'o2-spare-ship');
  PERFORM public.o2_move(o.order_id, 'delivered', 'o2-spare-done');
  PERFORM app.rpc_return_create(jsonb_build_object('order_id', o.order_id, 'reason', 'does not fit', 'items', jsonb_build_array(jsonb_build_object('order_item_id',
    (SELECT id FROM public.order_items WHERE order_id = o.order_id), 'quantity', 1))), 'o2-spare-ret');
  PERFORM public.o2_fails(svc, 'OM023', 'open return', 'open_returns');
END $$;
RESET ROLE;
SELECT public.o2_fails('UPDATE public.channel_listings SET status = ''queued'' WHERE id = ''95200000-0000-4000-8000-000000000001''', 'OM024', 'an old draft listing is sent after the change', 'associated_item');
SELECT ok(true, 'type changes refused while something depends on them');

-- ---------------------------------------------------------------------------
-- 7. CSV import
-- ---------------------------------------------------------------------------
SELECT public.o2_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb;
  f constant jsonb := '[{"row": 1, "sku": "C-SOAP", "name": "Soap", "cost_price": "100", "selling_price": "150", "stock_qty": "10"},
    {"row": 2, "sku": "C-BOX", "name": "Box", "type": "associated", "cost_price": "12", "stock_qty": "5"},
    {"row": 3, "sku": "C-WRAP", "name": "Wrap", "type": "service", "selling_price": "49"},
    {"row": 4, "sku": "C-SET", "name": "Set", "selling_price": "299", "bundle_items": [{"sku": "C-SOAP", "quantity": 2}, {"sku": "C-BOX", "quantity": 1}]}]';
BEGIN
  v := app.rpc_catalog_import(f, true, 'o2-csv-0001');
  PERFORM public.o2_is(v->>'status', 'committed', 'import ' || v::text);
  PERFORM public.o2_is((SELECT string_agg(concat_ws(' ', sku, item_kind, is_bundle, is_sellable, track_inventory), ', ' ORDER BY sku) FROM public.products WHERE sku LIKE 'C-%'),
    'C-BOX associated f f t, C-SET goods t t f, C-SOAP goods f t t, C-WRAP service f t f', 'types');
  PERFORM public.o2_is((SELECT string_agg(coalesce(c.purchase_cost::text, '-') || ' ' || coalesce(c.cost_price::text, '-'), ', ' ORDER BY p.sku) FROM public.products p, app.product_costs(ARRAY[p.id]) c WHERE p.sku LIKE 'C-%'),
    '12.0000 12.0000, - 212.0000, 100.0000 100.0000, - -', 'cost_price of the file is the price paid');
  v := app.rpc_catalog_import('[{"row": 1, "sku": "E-1", "name": "a", "type": "product", "selling_price": "1"},
    {"row": 2, "sku": "E-2", "name": "a", "type": "service", "selling_price": "1", "stock_qty": "3"},
    {"row": 3, "sku": "E-3", "name": "a", "selling_price": "1", "bundle_items": [{"sku": "C-BOX", "quantity": 1}]},
    {"row": 4, "sku": "E-4", "name": "a", "selling_price": "1", "bundle_items": [{"sku": "C-SOAP", "quantity": 1}, {"sku": "C-WRAP", "quantity": 1}]},
    {"row": 5, "sku": "C-SOAP", "type": "associated", "stock_qty": "1"},
    {"row": 6, "sku": "E-6", "name": "a", "type": "selling", "selling_price": "1", "bundle_items": [{"sku": "C-SOAP", "quantity": 1}]}]', false, NULL);
  PERFORM public.o2_is((SELECT string_agg(r->>'row' || ' ' || (r#>>'{errors,0,code}'), ', ' ORDER BY (r->>'row')::int) FROM jsonb_array_elements(v->'rows') r),
    '1 bundle_items_required, 2 service_not_stockable, 3 selling_item_required, 4 component_is_service, 5 type_change, 6 type_has_no_components', 'refused rows');
END $$;
RESET ROLE;
SELECT ok(true, 'CSV types');

-- ---------------------------------------------------------------------------
-- 8. Profit reports use the full cost
-- ---------------------------------------------------------------------------
SELECT public.o2_as(1);
SET LOCAL ROLE ai_readonly;
SELECT public.o2_is((SELECT string_agg(sku || ' ' || coalesce(cost_price::float::text, '?'), ', ' ORDER BY sku) FROM public.v_sku_profitability WHERE sku IN ('SET', 'SOAP', 'GBOX', 'WRAP')), 'SET 237, SOAP 111, WRAP ?', 'profitability: full cost, sellable rows only');
RESET ROLE;
DO $$
BEGIN
  PERFORM public.o2_is((SELECT full_cost::text FROM app.product_full_costs('15200000-0000-4000-8000-00000000000a', ARRAY[public.o2_p(5)])), '237.0000', 'the one helper');
  PERFORM public.o2_is((pg_get_functiondef('app.quote_apply_margin(uuid,uuid)'::regprocedure) LIKE '%app.product_full_costs(%' AND pg_get_functiondef('app.ai_detect_anomalies(uuid,integer)'::regprocedure) LIKE '%app.product_full_costs(%'
    AND pg_get_functiondef('app.product_costs(uuid[])'::regprocedure) LIKE '%app.product_full_costs(%' AND pg_get_functiondef('app.bundle_component_costs(uuid[])'::regprocedure) LIKE '%app.product_full_costs(%')::text, 'true', 'every cost reader uses the helper');
END $$;
-- The daily digest has no workspace in session: a Product's own extras still count.
GRANT sync_worker, ledger_writer TO postgres;
DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
SET LOCAL ROLE ledger_writer;
SELECT public.o2_is((SELECT extra_cost::float || ' of ' || full_cost::float FROM app.product_full_costs('15200000-0000-4000-8000-00000000000a', ARRAY['45200000-0000-4000-8000-000000000005']::uuid[])), '3 of 237', 'digest cost');
RESET ROLE;
SELECT ok(true, 'profit reports');

-- ---------------------------------------------------------------------------
-- 9. Who sees what
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  u integer; t text; s text;
  o uuid;
BEGIN
  FOREACH u IN ARRAY ARRAY[3, 4, 5] LOOP
    PERFORM public.o2_as(u);
    SET LOCAL ROLE app_runtime;
    PERFORM public.o2_is((SELECT count(*)::text FROM app.product_costs(NULL)), '0', 'costs for role ' || u);
    PERFORM public.o2_is((SELECT count(*)::text FROM app.product_extra_cost_lines(ARRAY[public.o2_p(1)])), '0', 'extra lines for role ' || u);
    PERFORM public.o2_is((SELECT count(*)::text FROM app.bundle_component_costs(ARRAY[public.o2_p(5)])), '0', 'component costs for role ' || u);
    PERFORM public.o2_fails('SELECT app.tenant_default_extra_cost_lines()', '42501', 'defaults for role ' || u);
    PERFORM public.o2_fails(format('SELECT app.rpc_product_extra_costs_set(%L, ''[]'')', public.o2_p(1)), '42501', 'extras saved by role ' || u);
    PERFORM public.o2_fails('SELECT app.rpc_tenant_default_extra_costs_set(''[]'', NULL)', '42501', 'defaults saved by role ' || u);
    RESET ROLE;
  END LOOP;
  -- Not even an admin's session reads the columns or tables directly, or changes the snapshot.
  PERFORM public.o2_as(1);
  SET LOCAL ROLE app_runtime;
  FOREACH s IN ARRAY ARRAY['SELECT purchase_cost FROM public.products', 'SELECT cost_price FROM public.products', 'SELECT 1 FROM public.product_extra_costs', 'SELECT 1 FROM public.tenant_default_extra_costs',
    'DELETE FROM public.product_extra_costs', 'UPDATE public.order_associated_items SET quantity_taken = 0', 'DELETE FROM public.order_associated_items',
    'SELECT * FROM app.product_full_costs(''15200000-0000-4000-8000-00000000000b'', NULL)', 'SELECT app.extra_cost_total(NULL, NULL, 1)'] LOOP
    PERFORM public.o2_fails(s, '42501', s);
  END LOOP;
  SELECT order_id INTO o FROM public.order_associated_items LIMIT 1;
  PERFORM public.o2_is((o IS NOT NULL)::text, 'true', 'the reminder list is readable');
  RESET ROLE;
  -- The other workspace sees none of it.
  PERFORM public.o2_as(6);
  SET LOCAL ROLE app_runtime;
  PERFORM public.o2_is((SELECT count(*)::text FROM public.order_associated_items), '0', 'foreign order boxes');
  PERFORM public.o2_is((SELECT count(*)::text FROM app.product_costs(ARRAY[public.o2_p(1), public.o2_p(5)])), '0', 'foreign costs');
  PERFORM public.o2_is((SELECT count(*)::text FROM app.product_extra_cost_lines(ARRAY[public.o2_p(1)])), '0', 'foreign extra lines');
  PERFORM public.o2_is(app.tenant_default_extra_cost_lines()->>'lines', '[]', 'foreign defaults');
  PERFORM public.o2_fails(format('SELECT app.rpc_product_extra_costs_set(%L, ''[]'')', public.o2_p(1)), 'OM002', 'foreign extras saved');
  RESET ROLE;
  FOREACH t IN ARRAY ARRAY['order_associated_items', 'product_extra_costs', 'tenant_default_extra_costs'] LOOP
    PERFORM public.o2_is((SELECT (relrowsecurity AND relforcerowsecurity)::text FROM pg_class WHERE oid = ('public.' || t)::regclass), 'true', 'RLS forced on ' || t);
  END LOOP;
  PERFORM public.o2_fails(format('INSERT INTO public.product_extra_costs (tenant_id, product_id, label, basis, value) VALUES (''15200000-0000-4000-8000-00000000000b'', %L, ''x'', ''amount'', 1)', public.o2_p(1)), '23503', 'extra line on another workspace''s product');
END $$;
SELECT ok(true, 'costs stay with admins and operations managers of their own workspace');
SELECT * FROM finish();
ROLLBACK;
