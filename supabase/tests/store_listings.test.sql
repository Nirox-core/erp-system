-- Migration 029: manual_stores, store_listings (RLS, tenant guard, one store, roles, constraints), app.store_stock and
-- orders from a manual store. Each DO block RAISEs 'FAIL: ...' and stops the file; the `ok` after it names what held.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(13);

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('ce000000-0000-4000-8000-000000000001', 'stl-test', 'STL Test', false, 50, 5, 20, 1, 500, 3);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode, onboarding_completed_at, registered_address) VALUES
  ('1e000000-0000-4000-8000-00000000000a', 'stl-test-a', 'STL Test A', 'IN', 'INR', true, now(), '{"countryCode": "IN"}'),
  ('1e000000-0000-4000-8000-00000000000b', 'stl-test-b', 'STL Test B', 'IN', 'INR', true, now(), '{"countryCode": "IN"}');
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('1e000000-0000-4000-8000-00000000000a', 'ce000000-0000-4000-8000-000000000001', 'active'),
  ('1e000000-0000-4000-8000-00000000000b', 'ce000000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('2e000000-0000-4000-8000-000000000001', 'admin@stl.test'), ('2e000000-0000-4000-8000-000000000002', 'ops@stl.test'),
  ('2e000000-0000-4000-8000-000000000003', 'wh@stl.test'), ('2e000000-0000-4000-8000-000000000004', 'rep@stl.test'),
  ('2e000000-0000-4000-8000-000000000005', 'viewer@stl.test'), ('2e000000-0000-4000-8000-000000000006', 'adminb@stl.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000005', 'viewer'),
  ('1e000000-0000-4000-8000-00000000000b', '2e000000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('3e000000-0000-4000-8000-000000000001', '1e000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('3e000000-0000-4000-8000-000000000002', '1e000000-0000-4000-8000-00000000000a', 'W2', 'WH Two');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('1e000000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "rates": {}}');
INSERT INTO public.products (id, tenant_id, sku, name, selling_price, track_inventory, is_bundle, variant_of) VALUES
  ('4e000000-0000-4000-8000-000000000001', '1e000000-0000-4000-8000-00000000000a', 'STL-1', 'Shirt S', 100, true, false, NULL),
  ('4e000000-0000-4000-8000-000000000002', '1e000000-0000-4000-8000-00000000000a', 'STL-2', 'Shirt M', 100, true, false, '4e000000-0000-4000-8000-000000000001'),
  ('4e000000-0000-4000-8000-000000000003', '1e000000-0000-4000-8000-00000000000a', 'STL-3', 'Two shirts', 180, false, true, NULL),
  ('4e000000-0000-4000-8000-000000000004', '1e000000-0000-4000-8000-00000000000a', 'STL-4', 'Service', 50, false, false, NULL),
  ('4e000000-0000-4000-8000-00000000000b', '1e000000-0000-4000-8000-00000000000b', 'STL-B', 'Item B', 20, true, false, NULL);
INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) VALUES
  ('1e000000-0000-4000-8000-00000000000a', '4e000000-0000-4000-8000-000000000003', '4e000000-0000-4000-8000-000000000001', 2);
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key) VALUES
  ('1e000000-0000-4000-8000-00000000000a', '3e000000-0000-4000-8000-000000000001', '4e000000-0000-4000-8000-000000000001', 'available', 6, 0, 'opening', 'stl-seed-1'),
  ('1e000000-0000-4000-8000-00000000000a', '3e000000-0000-4000-8000-000000000002', '4e000000-0000-4000-8000-000000000001', 'available', 3, 0, 'opening', 'stl-seed-2');
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, buffer_stock, stock_warehouse_ids) VALUES
  ('6e000000-0000-4000-8000-000000000001', '1e000000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', 2, '{3e000000-0000-4000-8000-000000000001}');
INSERT INTO public.manual_stores (id, tenant_id, name) VALUES
  ('5e000000-0000-4000-8000-00000000000b', '1e000000-0000-4000-8000-00000000000b', 'Store B');

GRANT app_login TO postgres;
GRANT ledger_writer TO postgres WITH SET TRUE;
CREATE FUNCTION public.st_as(p_user integer, p_tenant uuid DEFAULT '1e000000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(('2e000000-0000-4000-8000-00000000000' || p_user)::uuid, p_tenant);
END $$;
CREATE FUNCTION public.st_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_state text; v_detail text; v_con text; v_msg text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_detail = PG_EXCEPTION_DETAIL, v_con = CONSTRAINT_NAME, v_msg = MESSAGE_TEXT;
  END;
  -- p_detail is our own DETAIL, or the constraint that refused.
  IF v_state IS DISTINCT FROM p_state OR (p_detail IS NOT NULL AND p_detail NOT IN (coalesce(v_detail, ''), coalesce(v_con, ''))) THEN
    RAISE EXCEPTION 'FAIL: % (wanted % %, got % % % %)', p_what, p_state, p_detail, v_state, v_detail, v_con, v_msg;
  END IF;
END $$;
CREATE FUNCTION public.st_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
CREATE FUNCTION public.st_store(p_name text, p_url text DEFAULT NULL, p_tenant text DEFAULT 'a') RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.manual_stores (tenant_id, name, url) VALUES (('1e000000-0000-4000-8000-00000000000' || p_tenant)::uuid, p_name, p_url) RETURNING id
$$;
CREATE FUNCTION public.st_id(p_name text) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS $$
  SELECT id FROM public.manual_stores WHERE name = p_name
$$;
CREATE FUNCTION public.st_list(p_store uuid, p_product integer, p_qty integer DEFAULT NULL, p_url text DEFAULT NULL) RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.store_listings (tenant_id, manual_store_id, product_id, website_qty, item_url)
  VALUES ('1e000000-0000-4000-8000-00000000000a', p_store, ('4e000000-0000-4000-8000-00000000000' || p_product)::uuid, p_qty, p_url) RETURNING id
$$;
-- "available/shown/expected/status" of a product on its only listed store.
CREATE FUNCTION public.st_stock(p_product integer) RETURNS text LANGUAGE sql AS $$
  SELECT string_agg(concat_ws('/', coalesce(trim_scale(s.available)::text, '-'), coalesce(s.shown_qty::text, '-'), coalesce(s.expected_qty::text, '-'), s.status), ',' ORDER BY s.live, s.store_name)
  FROM app.store_stock(ARRAY[('4e000000-0000-4000-8000-00000000000' || p_product)::uuid]) s
$$;
CREATE FUNCTION public.st_order(p_store uuid, p_ref text, p_qty integer DEFAULT 1) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('channel', 'manual', 'warehouse_id', '3e000000-0000-4000-8000-000000000001', 'payment_type', 'prepaid', 'confirm', true,
    'place_of_supply', '27', 'supply_type', 'intra_state', 'manual_store_id', p_store, 'store_order_ref', p_ref,
    'lines', jsonb_build_array(jsonb_build_object('product_id', '4e000000-0000-4000-8000-000000000001', 'quantity', p_qty, 'unit_price', 100, 'discount', 0,
      'taxable_value', 100 * p_qty, 'tax_rate', 18, 'tax_amount', 18 * p_qty, 'line_total', 118 * p_qty,
      'tax_components', jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', 9, 'amount', 9 * p_qty), jsonb_build_object('code', 'SGST', 'rate', 9, 'amount', 9 * p_qty)))),
    'totals', jsonb_build_object('subtotal', 100 * p_qty, 'tax_total', 18 * p_qty, 'discount_total', 0, 'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', 118 * p_qty))
$$;

-- ---------------------------------------------------------------------------
-- 1. Constraints
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_a constant text := '''1e000000-0000-4000-8000-00000000000a''';
  v_p constant text := '''4e000000-0000-4000-8000-000000000001''';
BEGIN
  PERFORM public.st_fails(format('SELECT public.st_store(''X'', %L)', 'http://x.test'), '23514', 'plain http', 'manual_stores_url_https');
  PERFORM public.st_fails(format('SELECT public.st_store(''X'', %L)', 'javascript:alert(1)//https://'), '23514', 'script url', 'manual_stores_url_https');
  PERFORM public.st_fails('SELECT public.st_store(''  '')', '23514', 'blank name', 'manual_stores_name_check');
  PERFORM public.st_fails(format('INSERT INTO public.manual_stores (tenant_id, name, deleted_at) VALUES (%s, ''X'', now())', v_a), '23514',
    'archived but active', 'manual_stores_archive_shape');
  PERFORM public.st_fails(format('INSERT INTO public.store_listings (tenant_id, product_id) VALUES (%s, %s)', v_a, v_p), '23514', 'no store', 'store_listings_one_store');
  PERFORM public.st_store('Two parents');
  PERFORM public.st_fails(format('INSERT INTO public.store_listings (tenant_id, product_id, manual_store_id, channel_connection_id) VALUES (%s, %s, %L, ''6e000000-0000-4000-8000-000000000001'')',
    v_a, v_p, public.st_id('Two parents')), '23514', 'two stores', 'store_listings_one_store');
  PERFORM public.st_fails(format('SELECT public.st_list(%L, 1, 5, %L)', public.st_id('Two parents'), 'http://x.test/1'), '23514', 'item http', 'store_listings_url_https');
  PERFORM public.st_fails(format('SELECT public.st_list(%L, 1, -1)', public.st_id('Two parents')), '23514', 'negative quantity', 'store_listings_qty_range');
  -- Composite tenant keys, even for the owner who skips RLS and the guard.
  PERFORM public.st_fails(format('SELECT public.st_list(%L, 1)', public.st_id('Store B')), '23503', 'store of another tenant', 'store_listings_store_fkey');
END $$;
SELECT ok(true, 'https only, one store per listing, quantity range and tenant-scoped keys');

DO $$
BEGIN
  PERFORM public.st_list(public.st_id('Two parents'), 1);
  PERFORM public.st_fails(format('SELECT public.st_list(%L, 1)', public.st_id('Two parents')), '23505', 'same SKU twice on a store', 'store_listings_manual_key');
  INSERT INTO public.store_listings (tenant_id, product_id, channel_connection_id)
  VALUES ('1e000000-0000-4000-8000-00000000000a', '4e000000-0000-4000-8000-000000000001', '6e000000-0000-4000-8000-000000000001');
  PERFORM public.st_fails('INSERT INTO public.store_listings (tenant_id, product_id, channel_connection_id)
    VALUES (''1e000000-0000-4000-8000-00000000000a'', ''4e000000-0000-4000-8000-000000000001'', ''6e000000-0000-4000-8000-000000000001'')',
    '23505', 'same SKU twice on a channel', 'store_listings_channel_key');
  DELETE FROM public.store_listings;
  DELETE FROM public.manual_stores WHERE name = 'Two parents';
END $$;
SELECT ok(true, 'one row per SKU per manual store and per channel');

-- ---------------------------------------------------------------------------
-- 2. Roles, RLS, tenant guard
-- ---------------------------------------------------------------------------
SELECT public.st_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  r record;
BEGIN
  PERFORM public.st_store('My site', 'https://my.site');
  PERFORM public.st_store('Other site');
  PERFORM public.st_list(public.st_id('My site'), 1, 5, 'https://my.site/1');
  SELECT * INTO r FROM public.store_listings;
  PERFORM public.st_is(r.created_by::text || r.last_checked_by, '2e000000-0000-4000-8000-0000000000022e000000-0000-4000-8000-000000000002', 'author and reader from the session');
  PERFORM public.st_is((r.last_checked_at = now())::text, 'true', 'check time is set');
  PERFORM public.st_fails('SELECT public.st_store('' my SITE '')', '23514', 'untrimmed name');
  PERFORM public.st_fails('SELECT public.st_store(''my SITE'')', '23505', 'same name, other capitals', 'manual_stores_tenant_name_live_key');
  PERFORM public.st_fails('DELETE FROM public.manual_stores', '42501', 'no delete');
  PERFORM public.st_fails('UPDATE public.store_listings SET product_id = ''4e000000-0000-4000-8000-000000000002''', '42501', 'listing moved to another SKU');
  PERFORM public.st_fails('UPDATE public.store_listings SET last_checked_by = NULL', '42501', 'forged reader');
  PERFORM public.st_fails('INSERT INTO public.manual_stores (tenant_id, name, created_by) VALUES (''1e000000-0000-4000-8000-00000000000a'', ''X'', NULL)', '42501', 'forged author');
  PERFORM public.st_fails('SELECT public.st_store(''Planted'', NULL, ''b'')', '42501', 'row for another tenant');
  PERFORM public.st_is((SELECT count(*)::text FROM public.manual_stores WHERE name = 'Store B'), '0', 'other tenant is invisible');
  UPDATE public.manual_stores SET name = 'Taken over' WHERE id = public.st_id('Store B');
  PERFORM public.st_is((public.st_id('Store B') IS NOT NULL)::text, 'true', 'other tenant cannot be renamed');
END $$;
RESET ROLE;
SELECT ok(true, 'ops manager: author stamped, no delete, no move, nothing across tenants');

SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  PERFORM public.st_fails(format('SELECT public.st_list(%L, 2)', public.st_id('Store B')), 'OM002', 'guard: store of another tenant', 'manual_store_id');
  PERFORM public.st_fails('INSERT INTO public.store_listings (tenant_id, product_id, manual_store_id) VALUES (''1e000000-0000-4000-8000-00000000000a'', ''4e000000-0000-4000-8000-00000000000b'', '
    || quote_literal(public.st_id('My site')) || ')', 'OM002', 'guard: product of another tenant', 'product_id');
END $$;
RESET ROLE;
SELECT ok(true, 'tenant guard refuses a store or product of another workspace');

DO $$
DECLARE
  u integer;
BEGIN
  FOREACH u IN ARRAY ARRAY[3, 4, 5] LOOP
    PERFORM public.st_as(u);
    SET LOCAL ROLE app_runtime;
    PERFORM public.st_is((SELECT count(*)::text FROM public.manual_stores), '2', 'every role reads the stores');
    PERFORM public.st_is(public.st_stock(1), '9/5/-/fewer', 'every role reads the stock comparison');
    PERFORM public.st_fails('SELECT public.st_store(''Role'')', '42501', 'store by role ' || u);
    PERFORM public.st_fails(format('SELECT public.st_list(%L, 2)', public.st_id('My site')), '42501', 'tick by role ' || u);
    UPDATE public.store_listings SET website_qty = 1;
    UPDATE public.manual_stores SET name = 'Changed';
    RESET ROLE;
    PERFORM public.st_is((SELECT string_agg(website_qty::text, ',') FROM public.store_listings), '5', 'quantity untouched by role ' || u);
    PERFORM public.st_is((SELECT count(*)::text FROM public.manual_stores WHERE name = 'Changed'), '0', 'name untouched by role ' || u);
  END LOOP;
END $$;
SELECT ok(true, 'warehouse staff, sales reps and viewers read but never write');

-- ---------------------------------------------------------------------------
-- 3. Stock comparison
-- ---------------------------------------------------------------------------
SELECT public.st_as(2);
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  PERFORM public.st_is(app.push_quantity(9.9, 2, NULL)::text || ',' || app.push_quantity(1, 2, NULL) || ',' || app.push_quantity(50, 0, 10) || ','
    || coalesce(app.push_quantity(NULL, 2, NULL)::text, '-') || ',' || app.push_quantity(NULL, 2, 7) || ',' || app.push_quantity(5000000, 0, NULL), '7,0,10,-,7,1000000', 'quantity to send');
  UPDATE public.store_listings SET website_qty = 10;
  PERFORM public.st_is(public.st_stock(1), '9/10/-/too_many', 'more on the site than we have');
  UPDATE public.store_listings SET website_qty = 9;
  PERFORM public.st_is(public.st_stock(1), '9/9/-/ok', 'equal');
  UPDATE public.store_listings SET website_qty = NULL;
  PERFORM public.st_is(public.st_stock(1), '9/-/-/not_checked', 'no quantity entered');
  PERFORM public.st_is((SELECT coalesce(last_checked_at::text, '-') || coalesce(last_checked_by::text, '-') FROM public.store_listings), '--', 'clearing the quantity clears the check');
  -- A variant is its own SKU: ticking one says nothing about the other.
  PERFORM public.st_is(public.st_stock(2), NULL, 'sibling variant stays unlisted');
  PERFORM public.st_list(public.st_id('My site'), 2, 1);
  PERFORM public.st_is(public.st_stock(2), '0/1/-/out_of_stock', 'nothing in stock');
  -- Combo of two: 3 sets in W1 + 1 in W2, from the shared pool.
  PERFORM public.st_list(public.st_id('My site'), 3, 5);
  PERFORM public.st_is(public.st_stock(3), '4/5/-/too_many', 'combo counts shared stock');
  PERFORM public.st_list(public.st_id('My site'), 4, 99);
  PERFORM public.st_is(public.st_stock(4), '-/99/-/ok', 'untracked SKU');
END $$;
RESET ROLE;
SELECT ok(true, 'manual store: not checked, too many, out of stock, equal, combo and untracked');

DO $$
BEGIN
  INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku)
  VALUES ('7e000000-0000-4000-8000-000000000001', '1e000000-0000-4000-8000-00000000000a', '4e000000-0000-4000-8000-000000000001', '6e000000-0000-4000-8000-000000000001', 'STL-1');
  INSERT INTO public.channel_listings (tenant_id, channel_connection_id, sku_mapping_id, product_id, status)
  VALUES ('1e000000-0000-4000-8000-00000000000a', '6e000000-0000-4000-8000-000000000001', '7e000000-0000-4000-8000-000000000001', '4e000000-0000-4000-8000-000000000001', 'draft');
  UPDATE public.store_listings SET is_listed = false WHERE product_id = '4e000000-0000-4000-8000-000000000001';
  PERFORM public.st_is(public.st_stock(1), NULL, 'a draft is not a listing');
  UPDATE public.channel_listings SET status = 'live', last_pushed_qty = 4;
  -- Only W1 (6) feeds this channel, minus the buffer of 2.
  PERFORM public.st_is(public.st_stock(1), '6/4/4/ok', 'live channel in step');
  UPDATE public.channel_listings SET last_pushed_qty = 3;
  PERFORM public.st_is(public.st_stock(1), '6/3/4/mismatch', 'last sent differs from what it should be');
  UPDATE public.channel_listings SET last_pushed_qty = 8;
  PERFORM public.st_is(public.st_stock(1), '6/8/4/too_many', 'oversell wins over mismatch');
  UPDATE public.channel_listings SET last_pushed_qty = 4;
  INSERT INTO public.stock_alerts (tenant_id, warehouse_id, product_id, alert_type, threshold, available_at_open, available_now)
  VALUES ('1e000000-0000-4000-8000-00000000000a', '3e000000-0000-4000-8000-000000000001', '4e000000-0000-4000-8000-000000000001', 'low_stock', 10, 6, 6);
  PERFORM public.st_is(public.st_stock(1), '6/4/4/low_stock', 'open reorder alert');
  UPDATE public.stock_alerts SET status = 'resolved', resolved_at = now() WHERE tenant_id = '1e000000-0000-4000-8000-00000000000a';
  UPDATE public.channel_listings SET status = 'error';
END $$;
SELECT ok(true, 'connected channel: drafts and errors excluded, own locations and buffer, mismatch, oversell, low stock');

-- ---------------------------------------------------------------------------
-- 4. Orders from a store
-- ---------------------------------------------------------------------------
SELECT public.st_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  r record;
  v_again record;
BEGIN
  UPDATE public.store_listings SET is_listed = true, website_qty = 8 WHERE product_id = '4e000000-0000-4000-8000-000000000001';
  PERFORM public.st_is(public.st_stock(1), '9/8/-/fewer', 'before the sale');
  SELECT * INTO r FROM app.rpc_order_create(public.st_order(public.st_id('My site'), ' WEB-1 ', 2), 'stl-order-1');
  PERFORM public.st_is((SELECT concat_ws('|', manual_store_id = public.st_id('My site'), store_order_ref, external_order_id IS NULL, status) FROM public.orders WHERE id = r.order_id),
    't|WEB-1|t|confirmed', 'store and trimmed reference saved, external id left alone');
  PERFORM public.st_is(public.st_stock(1), '7/8/-/too_many', 'reserving two units shows the oversell at once');
  SELECT * INTO v_again FROM app.rpc_order_create(public.st_order(public.st_id('My site'), ' WEB-1 ', 2), 'stl-order-1');
  PERFORM public.st_is(v_again.replayed::text || (v_again.order_id = r.order_id), 'truetrue', 'replay returns the same order');
END $$;
RESET ROLE;
SELECT ok(true, 'an order keeps its store and website number, and its reservation changes the stock status');

SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_q text := 'SELECT * FROM app.rpc_order_create(public.st_order(%L, %L), %L)';
BEGIN
  PERFORM public.st_fails(format(v_q, public.st_id('My site'), 'web-1', 'stl-order-2'), '23505', 'same reference, other capitals', 'orders_tenant_store_ref_key');
  PERFORM * FROM app.rpc_order_create(public.st_order(public.st_id('Other site'), 'WEB-1'), 'stl-order-3');
  PERFORM public.st_fails(format(v_q, public.st_id('My site'), '  ', 'stl-order-4'), '22023', 'store without a number', 'store_order_ref');
  PERFORM public.st_fails(format(v_q, NULL, 'WEB-9', 'stl-order-5'), '22023', 'number without a store', 'manual_store_id');
  PERFORM public.st_fails(format(v_q, public.st_id('Store B'), 'WEB-9', 'stl-order-6'), 'OM002', 'store of another tenant', 'manual_store_id');
  PERFORM * FROM app.rpc_order_create(public.st_order(NULL, NULL), 'stl-order-7');
END $$;
RESET ROLE;
SELECT ok(true, 'the number is unique per store, allowed on another store, and store and number go together');

DO $$
BEGIN
  PERFORM public.st_fails('UPDATE public.orders SET store_order_ref = NULL WHERE store_order_ref = ''WEB-1''', '23514', 'half a pair', 'orders_store_ref_pair');
  PERFORM public.st_fails('UPDATE public.orders SET store_order_ref = '' '' WHERE store_order_ref = ''WEB-1''', '23514', 'blank reference', 'orders_store_ref_pair');
  PERFORM public.st_fails(format('UPDATE public.orders SET manual_store_id = %L WHERE manual_store_id = %L', public.st_id('Store B'), public.st_id('My site')), '23503', 'tenant-scoped key', 'orders_manual_store_fkey');
END $$;
SELECT ok(true, 'CHECK and foreign key on orders hold for the owner too');

SELECT public.st_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_o record;
BEGIN
  SELECT id, updated_at INTO v_o FROM public.orders WHERE manual_store_id = public.st_id('My site');
  PERFORM * FROM app.rpc_order_transition(v_o.id, 'cancelled', v_o.updated_at, 'buyer cancelled', NULL, NULL, NULL, 'stl-cancel-1');
  PERFORM * FROM app.rpc_order_create(public.st_order(public.st_id('My site'), 'WEB-1'), 'stl-order-8');
  PERFORM public.st_is((SELECT string_agg(status, ',' ORDER BY status) FROM public.orders WHERE manual_store_id = public.st_id('My site')), 'cancelled,confirmed', 'both orders kept');
END $$;
RESET ROLE;
SELECT ok(true, 'a cancelled order frees its website number');

-- ---------------------------------------------------------------------------
-- 5. Archiving
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  UPDATE public.manual_stores SET is_active = false, deleted_at = now() WHERE name = 'My site';
  PERFORM public.st_is(public.st_stock(1), NULL, 'an archived store raises no stock warning');
  PERFORM public.st_is((SELECT count(*)::text FROM public.orders o JOIN public.manual_stores s ON s.id = o.manual_store_id WHERE s.name = 'My site'), '2', 'its orders keep it');
  PERFORM public.st_fails(format('SELECT * FROM app.rpc_order_create(public.st_order(%L, ''WEB-10''), ''stl-order-10'')', public.st_id('My site')), 'OM043', 'order on an archived store', 'store_archived');
  PERFORM public.st_fails(format('SELECT public.st_list(%L, 1)', public.st_id('My site')), 'OM043', 'tick on an archived store', 'store_archived');
END $$;
RESET ROLE;
SELECT ok(true, 'an archived store keeps its orders, takes no new ones and stops the warnings');

SELECT is((SELECT count(*)::integer FROM public.channel_connections WHERE tenant_id = '1e000000-0000-4000-8000-00000000000a'), 1,
  'manual stores never count as connected channels');

SELECT * FROM finish();
ROLLBACK;
