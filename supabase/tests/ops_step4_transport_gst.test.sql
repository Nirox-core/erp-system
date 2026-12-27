-- Ops Step 4A (migration 041): transport as a service item, "same as goods" GST, tax changes without a reason, courier cost net of transport income.
-- Same convention as the other suites: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` per section.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(10);
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('c5400000-0000-4000-8000-000000000001', 'ops4-test', 'O4 Test', false, 500, 5, 20, 5, 500, 2);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, timezone) VALUES
  ('15400000-0000-4000-8000-00000000000a', 'ops4-test-a', 'O4 Test A', 'IN', 'INR', 'Asia/Kolkata'),
  ('15400000-0000-4000-8000-00000000000b', 'ops4-test-b', 'O4 Test B', 'IN', 'INR', NULL);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('15400000-0000-4000-8000-00000000000a', 'c5400000-0000-4000-8000-000000000001', 'active'),
  ('15400000-0000-4000-8000-00000000000b', 'c5400000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('25400000-0000-4000-8000-000000000001', 'admin@o4.test'), ('25400000-0000-4000-8000-000000000002', 'ops@o4.test'),
  ('25400000-0000-4000-8000-000000000003', 'wh@o4.test'), ('25400000-0000-4000-8000-000000000004', 'rep@o4.test'),
  ('25400000-0000-4000-8000-000000000005', 'viewer@o4.test'), ('25400000-0000-4000-8000-000000000006', 'adminb@o4.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('15400000-0000-4000-8000-00000000000a', '25400000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('15400000-0000-4000-8000-00000000000a', '25400000-0000-4000-8000-000000000002', 'operations_manager'),
  ('15400000-0000-4000-8000-00000000000a', '25400000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('15400000-0000-4000-8000-00000000000a', '25400000-0000-4000-8000-000000000004', 'sales_rep'),
  ('15400000-0000-4000-8000-00000000000a', '25400000-0000-4000-8000-000000000005', 'viewer'),
  ('15400000-0000-4000-8000-00000000000b', '25400000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('15400000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true, '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "tax_id": "27AAAAA0000A1Z5", "rates": {"GST5": "5", "GST12": "12", "GST40": "40"}}'),
  ('15400000-0000-4000-8000-00000000000b', 'GST', 'IN', 'IN_GST', true, '{"home_region": "27", "default_rate": "18"}');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES ('35400000-0000-4000-8000-000000000001', '15400000-0000-4000-8000-00000000000a', 'W1', 'WH One');
INSERT INTO public.pos_registers (id, tenant_id, warehouse_id, code, name) VALUES
  ('65400000-0000-4000-8000-000000000001', '15400000-0000-4000-8000-00000000000a', '35400000-0000-4000-8000-000000000001', 'R1', 'Till');
-- 1 FIVE, 2 FORTY, 3 PLAIN (no code), 4 VAN (transport, same as goods), 5 WRAP (service, own code), 6 OLD (code without a rate), 7 VAN2 (own code), b other workspace.
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, item_kind, track_inventory, tax_code, hsn_sac, is_transport_service, service_tax_mode) VALUES
  ('45400000-0000-4000-8000-000000000001', '15400000-0000-4000-8000-00000000000a', 'FIVE', 'Five', 10, 100, 'goods', true, 'gst5', '6109', false, 'standard'),
  ('45400000-0000-4000-8000-000000000002', '15400000-0000-4000-8000-00000000000a', 'FORTY', 'Forty', 10, 100, 'goods', true, 'GST40', '2401', false, 'standard'),
  ('45400000-0000-4000-8000-000000000003', '15400000-0000-4000-8000-00000000000a', 'PLAIN', 'Plain', 10, 100, 'goods', true, NULL, '6109', false, 'standard'),
  ('45400000-0000-4000-8000-000000000004', '15400000-0000-4000-8000-00000000000a', 'VAN', 'Transport charge', NULL, 0, 'service', false, NULL, '9965', true, 'same_as_goods'),
  ('45400000-0000-4000-8000-000000000005', '15400000-0000-4000-8000-00000000000a', 'WRAP', 'Gift wrapping', NULL, 0, 'service', false, 'GST12', '9985', false, 'standard'),
  ('45400000-0000-4000-8000-000000000006', '15400000-0000-4000-8000-00000000000a', 'OLD', 'Old', 10, 100, 'goods', true, 'OLDVAT', '6109', false, 'standard'),
  ('45400000-0000-4000-8000-000000000007', '15400000-0000-4000-8000-00000000000a', 'VAN2', 'Express', NULL, 0, 'service', false, 'GST12', '9965', true, 'same_as_goods'),
  ('45400000-0000-4000-8000-00000000000b', '15400000-0000-4000-8000-00000000000b', 'VB', 'Van B', NULL, 0, 'service', false, NULL, '9965', true, 'same_as_goods');

GRANT app_login TO postgres;
CREATE FUNCTION public.o4_as(p_user integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(('25400000-0000-4000-8000-00000000000' || p_user)::uuid,
    CASE p_user WHEN 6 THEN '15400000-0000-4000-8000-00000000000b' ELSE '15400000-0000-4000-8000-00000000000a' END::uuid);
END $$;
CREATE FUNCTION public.o4_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
CREATE FUNCTION public.o4_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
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
CREATE FUNCTION public.o4_p(n text) RETURNS uuid LANGUAGE sql IMMUTABLE AS $$ SELECT ('45400000-0000-4000-8000-00000000000' || n)::uuid $$;
-- One priced line; tax-exclusive, inside the home state.
CREATE FUNCTION public.o4_amounts(p_price numeric, p_rate numeric) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('taxable_value', p_price, 'tax_rate', p_rate, 'tax_amount', trim_scale(p_price * p_rate / 100), 'line_total', trim_scale(p_price * (100 + p_rate) / 100),
    'tax_components', CASE WHEN p_rate = 0 THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', trim_scale(p_rate / 2), 'amount', trim_scale(p_price * p_rate / 200)),
      jsonb_build_object('code', 'SGST', 'rate', trim_scale(p_rate / 2), 'amount', trim_scale(p_price * p_rate / 200))) END) $$;
CREATE FUNCTION public.o4_line(p_product text, p_price numeric, p_rate numeric, p_code text, p_note jsonb DEFAULT NULL) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('product_id', public.o4_p(p_product), 'quantity', 1, 'unit_price', p_price, 'discount', 0, 'mrp', NULL, 'list_unit_price', NULL, 'price_source', 'override',
    'tax_code', p_code, 'tax_note', p_note) || public.o4_amounts(p_price, p_rate) $$;
CREATE FUNCTION public.o4_doc(p_lines jsonb, p_extra jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('channel', 'manual', 'warehouse_id', '35400000-0000-4000-8000-000000000001', 'payment_type', 'prepaid', 'confirm', true,
    'place_of_supply', '27', 'supply_type', 'intra_state', 'buyer', '{"name": "Asha"}'::jsonb, 'lines', p_lines,
    'totals', (SELECT jsonb_build_object('subtotal', sum((l->>'taxable_value')::numeric), 'tax_total', sum((l->>'tax_amount')::numeric), 'discount_total', 0,
      'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', sum((l->>'line_total')::numeric)) FROM jsonb_array_elements(p_lines) l)) || p_extra $$;
CREATE FUNCTION public.o4_order(p_lines jsonb, p_key text) RETURNS uuid LANGUAGE sql AS $$ SELECT order_id FROM app.rpc_order_create(public.o4_doc(p_lines), p_key) $$;
CREATE FUNCTION public.o4_seen(p_doc uuid) RETURNS timestamptz LANGUAGE sql SECURITY DEFINER AS $$
  SELECT updated_at FROM public.orders WHERE id = p_doc UNION ALL SELECT updated_at FROM public.quotations WHERE id = p_doc $$;
-- subtotal/tax/grand | sku:price:code:rate per line.
CREATE FUNCTION public.o4_show(p_order uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT concat_ws('/', o.subtotal::float, o.tax_total::float, o.grand_total::float) || ' | ' ||
    (SELECT string_agg(concat_ws(':', i.sku, i.unit_price::float, coalesce(i.tax_code, '-'), i.tax_rate::float), ' ' ORDER BY i.line_no) FROM public.order_items i WHERE i.order_id = o.id)
  FROM public.orders o WHERE o.id = p_order $$;
CREATE FUNCTION public.o4_notes(p_doc uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT coalesce(string_agg(concat_ws(':', line_no, kind, tax_code, trim_scale(rate_used), coalesce(reason, '-')), ',' ORDER BY line_no, created_at, kind), 'none')
  FROM public.document_tax_notes WHERE p_doc IN (order_id, quotation_id) $$;
CREATE FUNCTION public.o4_set(p_product text, p_price numeric, p_rate numeric, p_line integer DEFAULT NULL, p_extra jsonb DEFAULT '{}', p_priced jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('action', 'set', 'line_no', p_line, 'product_id', public.o4_p(p_product), 'unit_price', p_price, 'tax_mode', 'auto',
    'priced', public.o4_amounts(p_price, p_rate) || p_priced) || p_extra $$;
CREATE FUNCTION public.o4_try(p_order uuid, p_change jsonb, p_key text) RETURNS text LANGUAGE sql AS $$
  SELECT format('SELECT * FROM app.rpc_order_transport_set(%L, %L, %L, %L)', p_order, public.o4_seen(p_order), p_change, p_key) $$;

SELECT public.o4_as(1);
SET LOCAL ROLE app_runtime;
SELECT count(*) FROM (VALUES ('1'), ('2'), ('3'), ('6')) v(n), app.rpc_stock_adjust('35400000-0000-4000-8000-000000000001', public.o4_p(v.n), 'available', 50, 'receipt', 'r', NULL, 'o4-stock-000' || v.n, NULL);

-- ---------------------------------------------------------------------------
-- 1. Same as goods
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  o uuid;
  c record;
BEGIN
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5'), public.o4_line('4', 100, 5, 'GST5')), 'o4-same-0001');
  PERFORM public.o4_is(public.o4_show(o), '1100/55/1155 | FIVE:1000:GST5:5 VAN:100:GST5:5', 'the example of the request');
  PERFORM public.o4_is((SELECT hsn_sac || ':' || (tax_components#>>'{0,amount}') FROM public.order_items WHERE order_id = o AND line_no = 2), '9965:2.5', 'SAC and split');
  o := public.o4_order(jsonb_build_array(public.o4_line('4', 100, 40, 'GST40'), public.o4_line('1', 100, 5, 'GST5'), public.o4_line('2', 100, 40, 'GST40')), 'o4-same-0002');
  PERFORM public.o4_is(public.o4_show(o), '300/85/385 | VAN:100:GST40:40 FIVE:100:GST5:5 FORTY:100:GST40:40', 'mixed goods: highest rate, line order kept');
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 100, 40, 'GST40', '{"kind": "override"}'), public.o4_line('4', 100, 40, 'GST40'), public.o4_line('5', 10, 12, 'GST12')), 'o4-same-0003');
  PERFORM public.o4_is(public.o4_show(o), '210/81.2/291.2 | FIVE:100:GST40:40 VAN:100:GST40:40 WRAP:10:GST12:12', 'follows changed goods; another service keeps its own code');
  PERFORM public.o4_is(public.o4_notes(o), '1:override:GST40:40:-', 'following is no change by hand');
  o := public.o4_order(jsonb_build_array(public.o4_line('7', 100, 12, 'GST12'), public.o4_line('5', 10, 12, 'GST12')), 'o4-same-0004');
  PERFORM public.o4_is(public.o4_show(o), '110/13.2/123.2 | VAN2:100:GST12:12 WRAP:10:GST12:12', 'only services: own code');
  o := public.o4_order(jsonb_build_array(public.o4_line('4', 100, 18, NULL)), 'o4-same-0005');
  PERFORM public.o4_is(public.o4_show(o), '100/18/118 | VAN:100:-:18', 'only transport without a code: default rate');
  o := public.o4_order(jsonb_build_array(public.o4_line('6', 100, 18, 'OLDVAT', '{"kind": "fallback"}'), public.o4_line('4', 100, 18, NULL)), 'o4-same-0006');
  PERFORM public.o4_is(public.o4_notes(o), '1:fallback:OLDVAT:18:-', 'goods on the default rate: one note, on the goods');
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 100, 5, 'GST5'), public.o4_line('4', 100, 40, 'GST40', '{"kind": "override"}')), 'o4-same-0007');
  PERFORM public.o4_is(public.o4_show(o), '200/45/245 | FIVE:100:GST5:5 VAN:100:GST40:40', 'a manager''s own code wins');
  -- Export: everything at 0.
  o := (SELECT order_id FROM app.rpc_order_create(public.o4_doc(jsonb_build_array(public.o4_line('1', 1000, 0, 'GST5'), public.o4_line('4', 100, 0, 'GST5')), '{"supply_type": "export", "place_of_supply": null}'), 'o4-same-0008'));
  PERFORM public.o4_is(public.o4_show(o), '1100/0/1100 | FIVE:1000:GST5:0 VAN:100:GST5:0', 'export');

  FOR c IN SELECT * FROM (VALUES
    ('transport below the goods'' rate', jsonb_build_array(public.o4_line('2', 100, 40, 'GST40'), public.o4_line('4', 100, 5, 'GST5')), 'OM047', 'tax_rate'),
    ('transport untaxed beside taxed goods', jsonb_build_array(public.o4_line('1', 100, 5, 'GST5'), public.o4_line('4', 100, 0, 'GST5')), 'OM047', 'tax_rate'),
    ('right rate, wrong code', jsonb_build_array(public.o4_line('1', 100, 5, 'GST5'), public.o4_line('4', 100, 5, 'GST40')), 'OM047', 'tax_code'),
    ('a free rate on goods', jsonb_build_array(public.o4_line('1', 100, 7, 'GST5')), 'OM047', 'tax_rate'),
    ('a free rate on a service', jsonb_build_array(public.o4_line('5', 100, 5, 'GST12')), 'OM047', 'tax_rate'),
    ('an unknown code', jsonb_build_array(public.o4_line('1', 100, 5, 'NOPE', '{"kind": "override"}')), '22023', 'tax_code'),
    ('a free rate under a known code', jsonb_build_array(public.o4_line('1', 100, 7, 'GST40', '{"kind": "override"}')), 'OM047', 'tax_rate'),
    ('an item of another workspace', jsonb_build_array(public.o4_line('b', 100, 18, NULL)), 'OM002', NULL)
  ) v(what, lines, state, detail) LOOP
    PERFORM public.o4_fails(format('SELECT * FROM app.rpc_order_create(%L, %L)', public.o4_doc(c.lines), 'o4-bad-' || md5(c.what)), c.state, c.what, c.detail);
  END LOOP;
END $$;
RESET ROLE;
SELECT ok(true, 'transport follows the highest goods rate; free rates and unknown codes are refused');

-- ---------------------------------------------------------------------------
-- 2. Default transport item
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.o4_profile() RETURNS public.tax_profiles LANGUAGE sql SECURITY DEFINER AS $$ SELECT * FROM public.tax_profiles WHERE tenant_id = '15400000-0000-4000-8000-00000000000a' $$;
DO $$
DECLARE
  v_rates jsonb := (public.o4_profile()).config;
  v_role integer;
BEGIN
  FOREACH v_role IN ARRAY ARRAY[3, 4, 5] LOOP
    PERFORM public.o4_as(v_role);
    SET LOCAL ROLE app_runtime;
    PERFORM public.o4_fails(format('SELECT * FROM app.rpc_transport_default_set(%L, %L)', public.o4_p('4'), (public.o4_profile()).updated_at), '42501', 'default by role ' || v_role);
    PERFORM public.o4_fails(format('SELECT * FROM app.product_tax_code_save(%L, ''GST5'')', public.o4_p('4')), '42501', 'tax code by role ' || v_role);
    RESET ROLE;
  END LOOP;
  PERFORM public.o4_as(2);
  SET LOCAL ROLE app_runtime;
  PERFORM public.o4_fails(format('SELECT * FROM app.rpc_transport_default_set(%L, %L)', public.o4_p('1'), (public.o4_profile()).updated_at), 'OM024', 'goods as transport', 'service_required');
  PERFORM public.o4_fails(format('SELECT * FROM app.rpc_transport_default_set(%L, %L)', public.o4_p('b'), (public.o4_profile()).updated_at), 'OM002', 'item of another workspace', 'product_id');
  PERFORM public.o4_fails(format('SELECT * FROM app.rpc_transport_default_set(%L, now() - interval ''1 day'')', public.o4_p('4')), 'OM041', 'stale settings page');
  PERFORM public.o4_is((SELECT concat_ws('|', old_product_id, new_product_id) FROM app.rpc_transport_default_set(public.o4_p('4'), (public.o4_profile()).updated_at)), '|' || public.o4_p('4'), 'operations sets it');
  PERFORM public.o4_is(((public.o4_profile()).config - 'defaultTransportProductId')::text, v_rates::text, 'the rates stay');
  -- Operations still cannot touch anything else of the profile.
  UPDATE public.tax_profiles SET config = '{}' WHERE is_default;
  PERFORM public.o4_is((public.o4_profile()).config->>'defaultTransportProductId', public.o4_p('4')::text, 'no direct write by operations');
  RESET ROLE;
  -- Settings -> Tax rates merges its keys (updateTaxRatesAction): the choice stays.
  PERFORM public.o4_as(1);
  SET LOCAL ROLE app_runtime;
  UPDATE public.tax_profiles SET config = config || '{"default_rate": "18", "rates": {"GST5": "5", "GST12": "12", "GST40": "40"}}' WHERE is_default;
  PERFORM public.o4_is((public.o4_profile()).config->>'defaultTransportProductId', public.o4_p('4')::text, 'saving rates keeps the choice');
  PERFORM app.rpc_transport_default_set(NULL, (public.o4_profile()).updated_at);
  PERFORM public.o4_is((public.o4_profile()).config::text, v_rates::text, 'cleared, nothing else');
  RESET ROLE;
END $$;
SELECT ok(true, 'the default transport item is set apart from the rates');

-- ---------------------------------------------------------------------------
-- 3. Saved order: add, change, remove
-- ---------------------------------------------------------------------------
SELECT public.o4_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o uuid := public.o4_order(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5')), 'o4-set-order1');
  v_seen timestamptz := public.o4_seen(o);
  r record;
  c record;
BEGIN
  PERFORM set_config('o4.o', o::text, true);
  SELECT * INTO r FROM app.rpc_order_transport_set(o, v_seen, public.o4_set('4', 100, 5), 'o4-set-0001');
  PERFORM public.o4_is(public.o4_show(o), '1100/55/1155 | FIVE:1000:GST5:5 VAN:100:GST5:5', 'added');
  PERFORM public.o4_is(concat_ws('|', r.line_no, r.before->>'amount', r.after->>'amount', r.after->>'tax_rate', r.before->>'grand_total', r.after->>'grand_total', r.replayed), '2||100.0000|5.0000|1050.0000|1155.0000|f', 'before and after');
  -- Double click: the same key answers, a new one meets a newer order.
  SELECT * INTO r FROM app.rpc_order_transport_set(o, v_seen, public.o4_set('4', 100, 5), 'o4-set-0001');
  PERFORM public.o4_is(r.replayed || ' ' || r.line_no, 'true 2', 'replay');
  PERFORM public.o4_fails(format('SELECT * FROM app.rpc_order_transport_set(%L, now() - interval ''1 day'', %L, ''o4-set-stale'')', o, public.o4_set('4', 90, 5, 2)), 'OM041', 'stale tab');
  FOR c IN SELECT * FROM (VALUES
    ('the same item twice', public.o4_set('4', 50, 5), 'OM043', 'service_exists'),
    ('goods', public.o4_set('1', 50, 5), 'OM024', 'service_required'),
    ('the goods line', public.o4_set('4', 50, 5, 1), 'OM043', 'not_a_service'),
    ('no such line', public.o4_set('4', 50, 5, 9), 'OM002', 'line_no'),
    ('another workspace''s item', public.o4_set('b', 50, 5), 'OM002', 'product_id'),
    ('a free rate', public.o4_set('7', 50, 12), 'OM047', 'tax_rate'),
    ('an override with a free rate', public.o4_set('4', 100, 7, 2, '{"tax_mode": "override", "tax_code": "GST40"}'), 'OM047', 'tax_rate'),
    ('an override with an unknown code', public.o4_set('4', 100, 7, 2, '{"tax_mode": "override", "tax_code": "NOPE"}'), '22023', 'tax_code'),
    ('arithmetic', public.o4_set('4', 100, 5, 2, '{}', '{"tax_amount": 1}'), 'OM047', NULL),
    ('no change', public.o4_set('4', 100, 5, 2), 'OM043', 'service_unchanged'),
    ('a negative amount', public.o4_set('4', -5, 5, 2), '22023', NULL),
    ('nothing to keep', public.o4_set('7', 100, 5, NULL, '{"tax_mode": "keep"}'), '22023', 'tax_mode'),
    ('an unknown action', '{"action": "gift"}'::jsonb, '22023', 'action')
  ) v(what, change, state, detail) LOOP
    PERFORM public.o4_fails(public.o4_try(o, c.change, 'o4-no-' || md5(c.what)), c.state, c.what, c.detail);
  END LOOP;
  PERFORM public.o4_is(public.o4_show(o), '1100/55/1155 | FIVE:1000:GST5:5 VAN:100:GST5:5', 'refusals change nothing');
  -- A deliberate code without a reason, then only the amount.
  PERFORM app.rpc_order_transport_set(o, public.o4_seen(o), public.o4_set('4', 100, 12, 2, '{"tax_mode": "override", "tax_code": "gst12"}'), 'o4-set-0002');
  PERFORM app.rpc_order_transport_set(o, public.o4_seen(o), public.o4_set('4', 200, 12, 2, '{"tax_mode": "keep"}'), 'o4-set-0003');
  PERFORM public.o4_is(public.o4_show(o), '1200/74/1274 | FIVE:1000:GST5:5 VAN:200:gst12:12', 'changed');
  PERFORM public.o4_is(public.o4_notes(o), '2:override:gst12:12:-', 'one note for one decision');
  -- Goods tax changes later: the saved transport rate stays, and "keep" keeps it.
  PERFORM app.rpc_order_tax_override(o, public.o4_seen(o), public.o4_amounts(1000, 40) || '{"line_no": 1, "tax_code": "GST40", "quantity": 1, "unit_price": 1000, "discount": 0}', 'o4-set-0004');
  PERFORM public.o4_is(public.o4_show(o), '1200/424/1624 | FIVE:1000:GST40:40 VAN:200:gst12:12', 'transport untouched');
  PERFORM app.rpc_order_transport_set(o, public.o4_seen(o), public.o4_set('4', 200, 40, 2), 'o4-set-0005');
  PERFORM public.o4_is(public.o4_show(o), '1200/480/1680 | FIVE:1000:GST40:40 VAN:200:GST40:40', 'worked out again');
  SELECT * INTO r FROM app.rpc_order_transport_set(o, public.o4_seen(o), '{"action": "remove", "line_no": 2}', 'o4-set-0006');
  PERFORM public.o4_is(public.o4_show(o) || ' ' || (r.after->>'amount'), '1000/400/1400 | FIVE:1000:GST40:40 ', 'removed');
  PERFORM public.o4_fails(public.o4_try(o, '{"action": "remove", "line_no": 1}', 'o4-set-goods'), 'OM043', 'remove goods', 'not_a_service');
  o := public.o4_order(jsonb_build_array(public.o4_line('4', 100, 18, NULL)), 'o4-set-order2');
  PERFORM public.o4_fails(public.o4_try(o, '{"action": "remove", "line_no": 1}', 'o4-set-last'), 'OM043', 'the only line', 'last_line');
END $$;
RESET ROLE;
DO $$
DECLARE
  o uuid := current_setting('o4.o')::uuid;
  v_role integer;
BEGIN
  FOREACH v_role IN ARRAY ARRAY[3, 4, 5, 6] LOOP
    PERFORM public.o4_as(v_role);
    SET LOCAL ROLE app_runtime;
    PERFORM public.o4_fails(public.o4_try(o, public.o4_set('4', 100, 40), 'o4-role-000' || v_role), CASE v_role WHEN 6 THEN 'OM002' ELSE '42501' END, 'transport by user ' || v_role);
    PERFORM public.o4_fails(format('DELETE FROM public.order_items WHERE order_id = %L', o), '42501', 'direct delete');
    RESET ROLE;
  END LOOP;
END $$;
SELECT ok(true, 'transport on a saved order: totals, notes, replay, refusals, roles');

-- ---------------------------------------------------------------------------
-- 4. Invoice, void, credit notes, courier
-- ---------------------------------------------------------------------------
SELECT public.o4_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o uuid := public.o4_order(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5'), public.o4_line('4', 100, 5, 'GST5')), 'o4-inv-order1');
  v_inv uuid;
  v_printed text;
  r record;
BEGIN
  SELECT invoice_id INTO v_inv FROM app.rpc_invoice_issue(o, 'tax_invoice', NULL, false, NULL, 'o4-inv-0001');
  SELECT string_agg(concat_ws(':', line_no, sku, description, hsn_sac, quantity, unit_price, taxable_value, tax_rate, tax_amount, tax_components, line_total, tax_code), ' ' ORDER BY line_no) INTO v_printed FROM public.invoice_items WHERE invoice_id = v_inv;
  PERFORM public.o4_is((SELECT concat_ws('/', subtotal::float, tax_total::float, grand_total::float) FROM public.invoices WHERE id = v_inv), '1100/55/1155', 'invoice total');
  PERFORM public.o4_fails(public.o4_try(o, public.o4_set('4', 90, 5, 2), 'o4-inv-edit1'), 'OM043', 'invoiced order', 'order_invoiced');
  PERFORM app.rpc_invoice_void(v_inv, 'wrong transport', 'o4-inv-void1');
  PERFORM app.rpc_order_transport_set(o, public.o4_seen(o), public.o4_set('4', 60, 5, 2), 'o4-inv-edit2');
  PERFORM app.rpc_order_transport_set(o, public.o4_seen(o), '{"action": "remove", "line_no": 2}', 'o4-inv-edit3');
  PERFORM public.o4_is(public.o4_show(o), '1000/50/1050 | FIVE:1000:GST5:5', 'edited after the void');
  PERFORM public.o4_is((SELECT string_agg(concat_ws(':', line_no, sku, description, hsn_sac, quantity, unit_price, taxable_value, tax_rate, tax_amount, tax_components, line_total, tax_code), ' ' ORDER BY line_no) FROM public.invoice_items WHERE invoice_id = v_inv), v_printed, 'the voided invoice as printed');
  PERFORM public.o4_is((SELECT concat_ws('/', status, grand_total::float) FROM public.invoices WHERE id = v_inv), 'void/1155', 'the voided invoice');

  -- Partial credit (transport only), then the rest.
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5'), public.o4_line('4', 100, 5, 'GST5')), 'o4-inv-order2');
  SELECT invoice_id INTO v_inv FROM app.rpc_invoice_issue(o, 'tax_invoice', NULL, false, NULL, 'o4-inv-0002');
  SELECT * INTO r FROM app.rpc_credit_note_issue(v_inv, (SELECT jsonb_build_array(jsonb_build_object('invoice_item_id', id, 'quantity', '1')) FROM public.invoice_items WHERE invoice_id = v_inv AND line_no = 2), 'transport waived', NULL, 'o4-cn-0001', NULL);
  PERFORM public.o4_is(r.amount::float::text, '105', 'credit of the transport line');
  SELECT * INTO r FROM app.rpc_credit_note_issue(v_inv, (SELECT jsonb_build_array(jsonb_build_object('invoice_item_id', id, 'quantity', '1')) FROM public.invoice_items WHERE invoice_id = v_inv AND line_no = 1), 'goods too', NULL, 'o4-cn-0002', NULL);
  PERFORM public.o4_is(r.amount::float::text, '1050', 'credit of the rest');

  o := public.o4_order(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5')), 'o4-inv-order3');
  PERFORM set_config('o4.ship', o::text, true);
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5')), 'o4-inv-order4');
  PERFORM app.rpc_order_transition(o, 'cancelled', public.o4_seen(o), 'changed mind', NULL, NULL, NULL, 'o4-cancel-0001');
  PERFORM public.o4_fails(public.o4_try(o, public.o4_set('4', 90, 5), 'o4-cancel-edit'), 'OM043', 'cancelled order', 'order_closed');
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5')), 'o4-inv-order5');
  PERFORM app.rpc_invoice_issue(o, 'delivery_challan', NULL, false, NULL, 'o4-dc-0001');
  PERFORM public.o4_fails(public.o4_try(o, public.o4_set('4', 90, 5), 'o4-dc-edit1'), 'OM043', 'challan issued', 'order_invoiced');
END $$;
RESET ROLE;
INSERT INTO public.shipments (id, tenant_id, order_id, awb, carrier, status, route, provider, warehouse_id, payment_mode, currency) VALUES
  ('85400000-0000-4000-8000-000000000001', '15400000-0000-4000-8000-00000000000a', current_setting('o4.ship')::uuid, 'O4SHIP1', 'Van', 'created', 'manual', 'manual_transport', '35400000-0000-4000-8000-000000000001', 'prepaid', 'INR');
SELECT public.o4_fails(public.o4_try(current_setting('o4.ship')::uuid, public.o4_set('4', 90, 5), 'o4-ship-edit1'), 'OM043', 'courier booked', 'order_shipped');
UPDATE public.shipments SET status = 'cancelled' WHERE id = '85400000-0000-4000-8000-000000000001';
SELECT count(*) FROM app.rpc_order_transport_set(current_setting('o4.ship')::uuid, public.o4_seen(current_setting('o4.ship')::uuid), public.o4_set('4', 90, 5), 'o4-ship-edit2');
SELECT ok(true, 'an invoice, challan, courier or cancellation stops it; a voided invoice keeps its lines');

-- ---------------------------------------------------------------------------
-- 5. Quotation -> order -> invoice, and what a sales rep may type
-- ---------------------------------------------------------------------------
SELECT public.o4_as(4);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  d jsonb := public.o4_doc(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5'), public.o4_line('4', 100, 5, 'GST5')));
  r record;
BEGIN
  SELECT * INTO r FROM app.rpc_quote_save(d, 'o4-quote-0001');
  PERFORM set_config('o4.q', r.quotation_id::text, true);
  PERFORM public.o4_is(r.margin_status || r.requires_margin_approval, 'okfalse', 'a priced service needs no approval');
  PERFORM public.o4_fails(format('SELECT * FROM app.rpc_quote_save(%L, ''o4-quote-bad1'')', public.o4_doc(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5'), public.o4_line('4', 100, 40, 'GST40', '{"kind": "override"}')))),
    '42501', 'a rep changes GST on a quote', 'tax_override');
  PERFORM public.o4_fails(format('SELECT * FROM app.rpc_quote_save(%L, ''o4-quote-bad2'')', public.o4_doc(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5'), public.o4_line('4', 100, 40, 'GST40')))),
    'OM047', 'a rep changes GST without saying so', 'tax_rate');
  -- Below cost, a quote of goods still goes to a manager.
  SELECT * INTO r FROM app.rpc_quote_save(public.o4_doc(jsonb_build_array(public.o4_line('1', 8, 5, 'GST5'))), 'o4-quote-low1');
  PERFORM public.o4_is(r.margin_status, 'below_floor', 'goods below cost');
END $$;
RESET ROLE;
SELECT public.o4_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  q uuid := current_setting('o4.q')::uuid;
  r record;
BEGIN
  PERFORM app.rpc_quote_send(q, public.o4_seen(q), repeat('e', 64), NULL);
  PERFORM app.rpc_quote_transition(q, public.o4_seen(q), 'accept', 'Asha');
  SELECT * INTO r FROM app.rpc_quote_convert(q, public.o4_seen(q), 'sales_order', NULL, NULL, false, NULL, 'o4-conv-0001');
  PERFORM public.o4_is(public.o4_show(r.order_id), '1100/55/1155 | FIVE:1000:GST5:5 VAN:100:GST5:5', 'order from the quote');
  SELECT * INTO r FROM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'o4-conv-inv1');
  PERFORM public.o4_is((SELECT string_agg(concat_ws(':', sku, hsn_sac, line_total::float), ' ' ORDER BY line_no) FROM public.invoice_items WHERE invoice_id = r.invoice_id), 'FIVE:6109:1050 VAN:9965:105', 'invoice from the order');
END $$;
RESET ROLE;
SELECT ok(true, 'a rep quotes a service at its default GST; the line survives order and invoice');

-- ---------------------------------------------------------------------------
-- 6. POS
-- ---------------------------------------------------------------------------
SELECT public.o4_as(4);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  till constant jsonb := '{"register_id": "65400000-0000-4000-8000-000000000001"}';
  pay constant text := '{"payments": [{"method": "cash", "amount": "%s"}]}';
  c record;
  r record;
BEGIN
  PERFORM app.rpc_pos_session_open('65400000-0000-4000-8000-000000000001', 100, 'o4-sess-0001');
  SELECT * INTO r FROM app.rpc_pos_checkout(public.o4_doc(jsonb_build_array(public.o4_line('1', 100, 5, 'GST5'), public.o4_line('4', 40, 5, 'GST5')), till || format(pay, 147)::jsonb), 'o4-pos-0001');
  PERFORM public.o4_is(public.o4_show(r.order_id), '140/7/147 | FIVE:100:GST5:5 VAN:40:GST5:5', 'a rep types the transport price');
  FOR c IN SELECT * FROM (VALUES
    ('goods price', jsonb_build_array(public.o4_line('1', 90, 5, 'GST5')), 94.5, 'OM046', 'unit_price'),
    ('GST of goods', jsonb_build_array(public.o4_line('1', 100, 12, 'GST12', '{"kind": "override"}')), 112, '42501', 'tax_override'),
    ('GST of transport', jsonb_build_array(public.o4_line('1', 100, 5, 'GST5'), public.o4_line('4', 40, 12, 'GST12', '{"kind": "override"}')), 149.8, '42501', 'tax_override'),
    ('GST of transport, not marked', jsonb_build_array(public.o4_line('1', 100, 5, 'GST5'), public.o4_line('4', 40, 12, 'GST12')), 149.8, 'OM047', 'tax_rate'),
    ('discount on a service', jsonb_build_array(public.o4_line('5', 100, 12, 'GST12') || '{"discount": 50}' || public.o4_amounts(50, 12)), 56, 'OM046', NULL)
  ) v(what, lines, amount, state, detail) LOOP
    PERFORM public.o4_fails(format('SELECT * FROM app.rpc_pos_checkout(%L, %L)', public.o4_doc(c.lines, till || format(pay, c.amount)::jsonb), 'o4-pos-' || md5(c.what)), c.state, 'rep at the till: ' || c.what, c.detail);
  END LOOP;
END $$;
RESET ROLE;
DO $$
DECLARE
  v_role integer;
  r record;
BEGIN
  FOREACH v_role IN ARRAY ARRAY[1, 2] LOOP
    PERFORM public.o4_as(v_role);
    SET LOCAL ROLE app_runtime;
    SELECT * INTO r FROM app.rpc_pos_checkout(public.o4_doc(jsonb_build_array(public.o4_line('1', 100, 12, 'GST12', '{"kind": "override"}')),
      '{"register_id": "65400000-0000-4000-8000-000000000001", "payments": [{"method": "cash", "amount": "112"}]}'), 'o4-pos-mgr-' || v_role);
    PERFORM public.o4_is(public.o4_show(r.order_id) || ' ' || public.o4_notes(r.order_id), '100/12/112 | FIVE:100:GST12:12 1:override:GST12:12:-', 'manager ' || v_role || ' changes GST at the till');
    RESET ROLE;
  END LOOP;
END $$;
SELECT ok(true, 'POS: a rep prices services only; managers may change GST');

-- ---------------------------------------------------------------------------
-- 7. Packing
-- ---------------------------------------------------------------------------
SELECT public.o4_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  typed constant jsonb := '{"product_id": null, "description": "Loading", "hsn_sac": "9967", "uom": "ea", "tax_code": null, "tax_note": null}';
  scan jsonb := jsonb_build_array(jsonb_build_object('product_id', public.o4_p('1'), 'quantity', '1'));
  o uuid := public.o4_order(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5'), public.o4_line('4', 100, 5, 'GST5'), public.o4_line('5', 10, 18, NULL) || typed), 'o4-pack-order1');
BEGIN
  PERFORM app.rpc_order_pack_verify(o, public.o4_seen(o), scan, false, 'o4-pack-0001');
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 1000, 5, 'GST5'), public.o4_line('5', 10, 18, NULL) || typed || '{"hsn_sac": "6109"}'), 'o4-pack-order2');
  PERFORM public.o4_fails(format('SELECT app.rpc_order_pack_verify(%L, %L, %L, false, ''o4-pack-0002'')', o, public.o4_seen(o), scan), 'OM055', 'typed-in goods still need a look', 'manual_check_required');
END $$;
RESET ROLE;
SELECT ok(true, 'packing asks nothing about services');

-- ---------------------------------------------------------------------------
-- 8. "Check tax" and the tax code of the item
-- ---------------------------------------------------------------------------
SELECT public.o4_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  r record;
BEGIN
  PERFORM public.o4_is((SELECT string_agg(concat_ws('>', sku, old_code, new_code), ',') FROM app.product_tax_code_save(public.o4_p('3'), 'gst12')), 'PLAIN>>GST12', 'saved as the table spells it');
  PERFORM public.o4_is((SELECT tax_code FROM public.products WHERE id = public.o4_p('3')), 'GST12', 'on the item');
  PERFORM public.o4_is((SELECT count(*)::text FROM app.product_tax_code_save(public.o4_p('3'), 'GST12')), '0', 'no change, nothing to log');
  PERFORM public.o4_fails(format('SELECT * FROM app.product_tax_code_save(%L, ''NOPE'')', public.o4_p('3')), '22023', 'unknown code', 'tax_code');
  PERFORM public.o4_fails(format('SELECT * FROM app.product_tax_code_save(%L, ''GST5'')', public.o4_p('b')), 'OM002', 'item of another workspace', 'product_id');
END $$;
RESET ROLE;
SELECT public.o4_is((SELECT pg_get_expr(indpred, indrelid) LIKE '%fallback%' AND pg_get_expr(indpred, indrelid) NOT LIKE '%override%' FROM pg_index WHERE indexrelid = 'public.document_tax_notes_tenant_unchecked_idx'::regclass)::text, 'true', 'only a default rate waits for a check');
SELECT ok(true, 'the item takes the code only when asked');

-- ---------------------------------------------------------------------------
-- 9. Courier cost after transport income
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  -- A clean window: only the orders below count.
  UPDATE public.orders SET placed_at = now() - interval '60 days' WHERE tenant_id = '15400000-0000-4000-8000-00000000000a';
  PERFORM public.o4_as(1);
END $$;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o uuid;
BEGIN
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 300, 5, 'GST5'), public.o4_line('3', 100, 12, 'GST12'), public.o4_line('4', 100, 12, 'GST12')), 'o4-profit-0001');
  PERFORM set_config('o4.p1', o::text, true);
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 300, 5, 'GST5'), public.o4_line('4', 100, 5, 'GST5')), 'o4-profit-0002');
  PERFORM set_config('o4.p2', o::text, true);
  o := public.o4_order(jsonb_build_array(public.o4_line('1', 300, 5, 'GST5')), 'o4-profit-0003');
  PERFORM set_config('o4.p3', o::text, true);
END $$;
RESET ROLE;
INSERT INTO public.shipments (id, tenant_id, order_id, awb, carrier, status, route, provider, warehouse_id, payment_mode, currency)
SELECT ('85400000-0000-4000-8000-00000000001' || n)::uuid, '15400000-0000-4000-8000-00000000000a', current_setting('o4.p' || n)::uuid, 'O4P' || n, 'Van', 'created', 'manual', 'manual_transport', '35400000-0000-4000-8000-000000000001', 'prepaid', 'INR'
FROM generate_series(1, 3) n;
-- Bill 140 against 100 transport: 40 left, shared 3:1. Bill 80 against 100: nothing left. Bill 50 without transport: all of it.
INSERT INTO public.freight_reconciliation (tenant_id, shipment_id, currency, expected_amount, status)
SELECT '15400000-0000-4000-8000-00000000000a', ('85400000-0000-4000-8000-00000000001' || v.n)::uuid, 'INR', v.amount, 'open' FROM (VALUES (1, 140), (2, 80), (3, 50)) v(n, amount);
SELECT public.o4_as(1);
SET LOCAL ROLE ai_readonly;
SELECT public.o4_is((SELECT string_agg(concat_ws(':', sku, revenue_30d::float, freight_30d::float), ' ' ORDER BY sku) FROM public.v_sku_profitability WHERE sku IN ('FIVE', 'PLAIN', 'VAN')),
  'FIVE:900:80 PLAIN:100:10 VAN:200:180', 'courier cost net of transport income, never below zero, once in all');
RESET ROLE;
GRANT sync_worker, ledger_writer TO postgres;
UPDATE public.freight_reconciliation SET expected_amount = 1500 WHERE shipment_id = '85400000-0000-4000-8000-000000000011';
SELECT public.o4_is((SELECT string_agg(concat_ws(':', i->>'label', i->>'freight', i->>'value'), ' ' ORDER BY i->>'label') FROM jsonb_array_elements(app.ai_detect_anomalies('15400000-0000-4000-8000-00000000000a', 30)->'findings') f, jsonb_array_elements(f->'items') i WHERE f->>'type' = 'negative_margin'),
  'FIVE:1100.00:-230.00 PLAIN:350.00:-260.00', 'the loss warning uses the same split');
SELECT ok(true, 'transport income covers courier cost first');

-- ---------------------------------------------------------------------------
-- 10. Grants
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['app.rpc_order_transport_set(uuid,timestamptz,jsonb,text)', 'app.rpc_transport_default_set(uuid,timestamptz)', 'app.product_tax_code_save(uuid,text)', 'app.doc_goods_tax(uuid,jsonb,jsonb)'] LOOP
    PERFORM public.o4_is(concat_ws('|', has_function_privilege('anon', f, 'execute'), has_function_privilege('authenticated', f, 'execute'), has_function_privilege('service_role', f, 'execute'), has_function_privilege('app_runtime', f, 'execute')),
      'f|f|f|' || CASE WHEN f LIKE '%goods_tax%' THEN 'f' ELSE 't' END, 'execute on ' || f);
    PERFORM public.o4_is((SELECT array_to_string(proconfig, ',') FROM pg_proc WHERE oid = f::regprocedure), 'search_path=""', 'search_path of ' || f);
  END LOOP;
  PERFORM public.o4_is((SELECT count(*)::text FROM pg_proc WHERE pronamespace = 'app'::regnamespace AND proname = 'p41_patch'), '0', 'patch helper is gone');
END $$;
SELECT ok(true, 'only the app calls the new functions');

SELECT * FROM finish();
ROLLBACK;
