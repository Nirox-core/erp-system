-- Phase 6.6 Part 1: virtual bundles / combos. Virtual availability, recipe rules, derived cost
-- visibility, order recipe snapshot + stock explosion, marketplace fan-out, component-level RTO and
-- returns, two-phase CSV bundle import, tenant isolation.
-- Same convention as phase5a / 6 / 6.5: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` at the end.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);
-- Fan-out is flushed at commit; this suite inspects the queue inside one transaction.
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels,
                          max_monthly_orders, max_pos_registers)
VALUES ('c6600000-0000-4000-8000-000000000001', 'p66-test', 'P66 Test', false, 500, 5, 20, 5, 500, 2);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency) VALUES
  ('16600000-0000-4000-8000-00000000000a', 'p66-test-a', 'P66 Test A', 'IN', 'INR'),
  ('16600000-0000-4000-8000-00000000000b', 'p66-test-b', 'P66 Test B', 'IN', 'INR');
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('16600000-0000-4000-8000-00000000000a', 'c6600000-0000-4000-8000-000000000001', 'active'),
  ('16600000-0000-4000-8000-00000000000b', 'c6600000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('26600000-0000-4000-8000-000000000001', 'admin@p66.test'),
  ('26600000-0000-4000-8000-000000000002', 'ops@p66.test'),
  ('26600000-0000-4000-8000-000000000003', 'wh@p66.test'),
  ('26600000-0000-4000-8000-000000000004', 'rep@p66.test'),
  ('26600000-0000-4000-8000-000000000005', 'viewer@p66.test'),
  ('26600000-0000-4000-8000-000000000006', 'adminb@p66.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('16600000-0000-4000-8000-00000000000a', '26600000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('16600000-0000-4000-8000-00000000000a', '26600000-0000-4000-8000-000000000002', 'operations_manager'),
  ('16600000-0000-4000-8000-00000000000a', '26600000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('16600000-0000-4000-8000-00000000000a', '26600000-0000-4000-8000-000000000004', 'sales_rep'),
  ('16600000-0000-4000-8000-00000000000a', '26600000-0000-4000-8000-000000000005', 'viewer'),
  ('16600000-0000-4000-8000-00000000000b', '26600000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('16600000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "tax_id": "27AAAAA0000A1Z5"}'),
  ('16600000-0000-4000-8000-00000000000b', 'GST', 'IN', 'IN_GST', true, '{"default_rate": "18"}');
-- W1 first: default location for a blank CSV warehouse_code.
INSERT INTO public.warehouses (id, tenant_id, code, name, created_at) VALUES
  ('36600000-0000-4000-8000-000000000001', '16600000-0000-4000-8000-00000000000a', 'W1', 'WH One', now() - interval '2 days'),
  ('36600000-0000-4000-8000-000000000002', '16600000-0000-4000-8000-00000000000a', 'W2', 'WH Two', now() - interval '1 day'),
  ('36600000-0000-4000-8000-00000000000b', '16600000-0000-4000-8000-00000000000b', 'WB', 'WH B', now());
-- 01 SKU1, 02 SKU2 (tracked); 03 UNTR (untracked); 04 DEL (deleted); 11 CSKU1 = SKU2 + SKU1;
-- 12 CSKU2 = 2 x SKU2; 13 EMPTY (bundle, no recipe); 14 KITX (explicit cost 55, = SKU1); 15 BIG (50 components).
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, hsn_sac, is_bundle, track_inventory) VALUES
  ('46600000-0000-4000-8000-000000000001', '16600000-0000-4000-8000-00000000000a', 'SKU1', 'Sku One', 40, 100, '6109', false, true),
  ('46600000-0000-4000-8000-000000000002', '16600000-0000-4000-8000-00000000000a', 'SKU2', 'Sku Two', 20, 50, '6109', false, true),
  ('46600000-0000-4000-8000-000000000003', '16600000-0000-4000-8000-00000000000a', 'UNTR', 'Service', 1, 5, NULL, false, false),
  ('46600000-0000-4000-8000-000000000004', '16600000-0000-4000-8000-00000000000a', 'DEL', 'Deleted', 1, 5, NULL, false, true),
  ('46600000-0000-4000-8000-000000000011', '16600000-0000-4000-8000-00000000000a', 'CSKU1', 'Combo One', NULL, 140, '6109', true, false),
  ('46600000-0000-4000-8000-000000000012', '16600000-0000-4000-8000-00000000000a', 'CSKU2', 'Combo Two', NULL, 90, '6109', true, false),
  ('46600000-0000-4000-8000-000000000013', '16600000-0000-4000-8000-00000000000a', 'EMPTY', 'Empty Kit', NULL, 10, NULL, true, false),
  ('46600000-0000-4000-8000-000000000014', '16600000-0000-4000-8000-00000000000a', 'KITX', 'Costed Kit', 55, 120, NULL, true, false),
  ('46600000-0000-4000-8000-000000000015', '16600000-0000-4000-8000-00000000000a', 'BIG', 'Big Kit', NULL, 999, NULL, true, false),
  ('46600000-0000-4000-8000-00000000000b', '16600000-0000-4000-8000-00000000000b', 'PB', 'Product B', 10, 20, NULL, false, true);
INSERT INTO public.products (tenant_id, sku, name, selling_price, is_bundle, track_inventory)
SELECT '16600000-0000-4000-8000-00000000000a', 'G' || lpad(n::text, 2, '0'), 'Part ' || n, 1, false, true FROM generate_series(1, 51) n;
UPDATE public.products SET deleted_at = now() WHERE id = '46600000-0000-4000-8000-000000000004';
INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) VALUES
  ('16600000-0000-4000-8000-00000000000a', '46600000-0000-4000-8000-000000000011', '46600000-0000-4000-8000-000000000002', 1),
  ('16600000-0000-4000-8000-00000000000a', '46600000-0000-4000-8000-000000000011', '46600000-0000-4000-8000-000000000001', 1),
  ('16600000-0000-4000-8000-00000000000a', '46600000-0000-4000-8000-000000000012', '46600000-0000-4000-8000-000000000002', 2),
  ('16600000-0000-4000-8000-00000000000a', '46600000-0000-4000-8000-000000000014', '46600000-0000-4000-8000-000000000001', 1);
INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
SELECT p.tenant_id, '46600000-0000-4000-8000-000000000015', p.id, 1 FROM public.products p
WHERE p.tenant_id = '16600000-0000-4000-8000-00000000000a' AND p.sku ~ '^G[0-9]{2}$' AND p.sku <> 'G51';
-- Stock: SKU1 10 @W1 (no row @W2), SKU2 20 @W1 + 5 @W2.
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key) VALUES
  ('16600000-0000-4000-8000-00000000000a', '36600000-0000-4000-8000-000000000001', '46600000-0000-4000-8000-000000000001', 'available', 10, 0, 'opening', 'p66-seed-1'),
  ('16600000-0000-4000-8000-00000000000a', '36600000-0000-4000-8000-000000000001', '46600000-0000-4000-8000-000000000002', 'available', 20, 0, 'opening', 'p66-seed-2'),
  ('16600000-0000-4000-8000-00000000000a', '36600000-0000-4000-8000-000000000002', '46600000-0000-4000-8000-000000000002', 'available', 5, 0, 'opening', 'p66-seed-3');
-- Live listings on W1: SKU1, CSKU1, CSKU2.
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('76600000-0000-4000-8000-000000000001', '16600000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox',
   ARRAY['36600000-0000-4000-8000-000000000001']::uuid[]);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('86600000-0000-4000-8000-000000000001', '16600000-0000-4000-8000-00000000000a', '46600000-0000-4000-8000-000000000001', '76600000-0000-4000-8000-000000000001', 'SHOP-SKU1'),
  ('86600000-0000-4000-8000-000000000011', '16600000-0000-4000-8000-00000000000a', '46600000-0000-4000-8000-000000000011', '76600000-0000-4000-8000-000000000001', 'SHOP-CSKU1'),
  ('86600000-0000-4000-8000-000000000012', '16600000-0000-4000-8000-00000000000a', '46600000-0000-4000-8000-000000000012', '76600000-0000-4000-8000-000000000001', 'SHOP-CSKU2');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('96600000-0000-4000-8000-000000000001', '16600000-0000-4000-8000-00000000000a', '76600000-0000-4000-8000-000000000001', '86600000-0000-4000-8000-000000000001', '46600000-0000-4000-8000-000000000001', 'live'),
  ('96600000-0000-4000-8000-000000000011', '16600000-0000-4000-8000-00000000000a', '76600000-0000-4000-8000-000000000001', '86600000-0000-4000-8000-000000000011', '46600000-0000-4000-8000-000000000011', 'live'),
  ('96600000-0000-4000-8000-000000000012', '16600000-0000-4000-8000-00000000000a', '76600000-0000-4000-8000-000000000001', '86600000-0000-4000-8000-000000000012', '46600000-0000-4000-8000-000000000012', 'live');
DELETE FROM public.sync_jobs WHERE tenant_id = '16600000-0000-4000-8000-00000000000a';

GRANT app_login TO postgres;
CREATE FUNCTION public.t66_as(p_user uuid, p_tenant uuid DEFAULT '16600000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(p_user, p_tenant);
END $$;
CREATE FUNCTION public.t66_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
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
-- Balance reader that bypasses RLS (owner) so checks work under any session role.
CREATE FUNCTION public.t66_bal(p_wh uuid, p_product uuid, p_bucket text DEFAULT 'available') RETURNS numeric
LANGUAGE sql SECURITY DEFINER AS $$
  SELECT coalesce((SELECT CASE p_bucket WHEN 'available' THEN available WHEN 'damaged' THEN damaged ELSE reserved END
                   FROM public.stock_balances WHERE warehouse_id = p_wh AND product_id = p_product), 0)
$$;
CREATE FUNCTION public.t66_queued(p_listing uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT request->>'reason' FROM public.sync_jobs WHERE listing_id = p_listing AND job_type = 'inventory_push' AND status = 'queued'
$$;
CREATE FUNCTION public.t66_clear_jobs() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
  DELETE FROM public.sync_jobs WHERE tenant_id = '16600000-0000-4000-8000-00000000000a';
$$;
-- Order / invoice document builder: [{product_id, quantity, unit_price}] -> lines + totals (CGST+SGST 18%).
CREATE FUNCTION public.t66_doc(p_lines jsonb) RETURNS jsonb LANGUAGE sql AS $$
  WITH l AS (
    SELECT e.value AS v, round((e.value->>'quantity')::numeric * (e.value->>'unit_price')::numeric, 2) AS taxable
    FROM jsonb_array_elements(p_lines) e
  ), t AS (SELECT v, taxable, round(taxable * 0.09, 2) AS half FROM l)
  SELECT jsonb_build_object(
    'lines', jsonb_agg(jsonb_build_object(
      'product_id', v->>'product_id', 'quantity', v->'quantity', 'unit_price', v->'unit_price', 'discount', 0,
      'taxable_value', taxable, 'tax_rate', 18, 'tax_amount', half * 2, 'line_total', taxable + half * 2,
      'tax_components', jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', 9, 'amount', half),
                                          jsonb_build_object('code', 'SGST', 'rate', 9, 'amount', half)))),
    'totals', jsonb_build_object('subtotal', sum(taxable), 'tax_total', sum(half * 2), 'discount_total', 0,
                                 'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', sum(taxable + half * 2)))
  FROM t
$$;

-- ---------------------------------------------------------------------------
-- A. Virtual availability: floor(min(component available / qty)) per warehouse, summed
-- ---------------------------------------------------------------------------
SELECT public.t66_as('26600000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  T constant uuid := '16600000-0000-4000-8000-00000000000a';
  W1 constant uuid := '36600000-0000-4000-8000-000000000001';
  W2 constant uuid := '36600000-0000-4000-8000-000000000002';
  v jsonb;
BEGIN
  -- csku1 = min(20/1, 10/1) @W1 = 10, SKU1 missing @W2 -> 0 there.
  IF app.bundle_available_qty(T, '46600000-0000-4000-8000-000000000011') <> 10 THEN
    RAISE EXCEPTION 'FAIL: csku1 total %', app.bundle_available_qty(T, '46600000-0000-4000-8000-000000000011');
  END IF;
  -- csku2 = floor(20/2) + floor(5/2) = 12; only W2 = 2.
  IF app.bundle_available_qty(T, '46600000-0000-4000-8000-000000000012') <> 12
     OR app.bundle_available_qty(T, '46600000-0000-4000-8000-000000000012', ARRAY[W2]) <> 2 THEN
    RAISE EXCEPTION 'FAIL: csku2 floor math';
  END IF;
  SELECT jsonb_object_agg(warehouse_id, available) INTO v
  FROM app.bundle_available_by_warehouse(T, '46600000-0000-4000-8000-000000000011');
  IF (v->>W1::text)::numeric <> 10 OR (v->>W2::text)::numeric <> 0 THEN RAISE EXCEPTION 'FAIL: per-warehouse %', v; END IF;
  -- A bundle without components builds 0; a simple product id is not a bundle (0 too).
  IF app.bundle_available_qty(T, '46600000-0000-4000-8000-000000000013') <> 0 THEN RAISE EXCEPTION 'FAIL: empty bundle not 0'; END IF;
  -- Virtual: no balance rows ever exist for bundles.
  IF EXISTS (SELECT 1 FROM public.stock_balances b JOIN public.products p ON p.id = b.product_id WHERE p.is_bundle) THEN
    RAISE EXCEPTION 'FAIL: bundle has a stock_balances row';
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- B. Recipe rules (ops via app_runtime, same path as setBundleItemsAction)
-- ---------------------------------------------------------------------------
SELECT public.t66_as('26600000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  ins text := 'INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) VALUES (app.current_tenant_id(), %L, %L, %s)';
  KIT constant uuid := '46600000-0000-4000-8000-000000000013';
BEGIN
  PERFORM public.t66_fails(format(ins, KIT, '46600000-0000-4000-8000-000000000011', 1), 'OM002', 'nested bundle component');
  PERFORM public.t66_fails(format(ins, KIT, KIT, 1), 'OM002', 'self-referencing bundle');
  PERFORM public.t66_fails(format(ins, KIT, '46600000-0000-4000-8000-000000000003', 1), 'OM022', 'untracked component', 'component_product_id');
  PERFORM public.t66_fails(format(ins, KIT, '46600000-0000-4000-8000-000000000004', 1), 'OM002', 'deleted component');
  PERFORM public.t66_fails(format(ins, KIT, '46600000-0000-4000-8000-000000000001', '1.5'), '22023', 'fractional component qty', 'quantity');
  PERFORM public.t66_fails(format(ins, KIT, '46600000-0000-4000-8000-000000000001', 10000), '22023', 'qty over 9999', 'quantity');
  PERFORM public.t66_fails(format(ins, KIT, '46600000-0000-4000-8000-000000000001', 0), '22023', 'zero qty', 'quantity');
  PERFORM public.t66_fails(format(ins, '46600000-0000-4000-8000-000000000015', (SELECT id FROM public.products WHERE sku = 'G51'), 1),
                           '22023', '51st component', 'items');
  -- A live component cannot stop tracking stock while a bundle uses it.
  -- (G01 holds no stock, so the older "SKU with stock" guard does not answer first.)
  PERFORM public.t66_fails('UPDATE public.products SET track_inventory = false WHERE sku = ''G01''',
                           'OM020', 'untrack a live component', 'bundle_component');
  IF (SELECT count(*) FROM public.product_bundle_items WHERE bundle_product_id = '46600000-0000-4000-8000-000000000015') <> 50 THEN
    RAISE EXCEPTION 'FAIL: 50-component bundle changed';
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- C. Derived cost: admin / ops only; sales_rep, viewer, warehouse_staff are cost-blind
-- ---------------------------------------------------------------------------
SELECT public.t66_as('26600000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb;
BEGIN
  SELECT jsonb_object_agg(product_id, component_cost) INTO v FROM app.bundle_component_costs(ARRAY[
    '46600000-0000-4000-8000-000000000011', '46600000-0000-4000-8000-000000000012', '46600000-0000-4000-8000-000000000014',
    '46600000-0000-4000-8000-000000000013']::uuid[]);
  -- csku1 = 20 + 40, csku2 = 2 x 20, kitx derived = 40 (its explicit 55 wins in the app layer); empty: no row.
  IF (v->>'46600000-0000-4000-8000-000000000011')::numeric <> 60 OR (v->>'46600000-0000-4000-8000-000000000012')::numeric <> 40
     OR (v->>'46600000-0000-4000-8000-000000000014')::numeric <> 40 OR v ? '46600000-0000-4000-8000-000000000013' THEN
    RAISE EXCEPTION 'FAIL: derived costs %', v;
  END IF;
END $$;
RESET ROLE;
SELECT public.t66_as('26600000-0000-4000-8000-000000000004');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM app.bundle_component_costs(ARRAY['46600000-0000-4000-8000-000000000011']::uuid[])) THEN
    RAISE EXCEPTION 'FAIL: sales_rep sees derived bundle cost';
  END IF;
  -- Read-only availability is still visible to the rep (quote stock badge).
  IF app.bundle_available_qty(app.current_tenant_id(), '46600000-0000-4000-8000-000000000011') <> 10 THEN
    RAISE EXCEPTION 'FAIL: sales_rep cannot read virtual availability';
  END IF;
END $$;
RESET ROLE;
SELECT public.t66_as('26600000-0000-4000-8000-000000000005');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM app.bundle_component_costs(ARRAY['46600000-0000-4000-8000-000000000011']::uuid[])) THEN
    RAISE EXCEPTION 'FAIL: viewer sees derived bundle cost';
  END IF;
END $$;
RESET ROLE;
SELECT public.t66_as('26600000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM app.bundle_component_costs(ARRAY['46600000-0000-4000-8000-000000000011']::uuid[])) THEN
    RAISE EXCEPTION 'FAIL: warehouse_staff sees derived bundle cost';
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- D. Order: one combo line, recipe snapshot, exploded reservations / fulfilment, oversell guard
-- ---------------------------------------------------------------------------
SELECT public.t66_as('26600000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  W1 constant uuid := '36600000-0000-4000-8000-000000000001';
  S1 constant uuid := '46600000-0000-4000-8000-000000000001';
  S2 constant uuid := '46600000-0000-4000-8000-000000000002';
  d jsonb := public.t66_doc('[{"product_id": "46600000-0000-4000-8000-000000000011", "quantity": 2, "unit_price": 140},
                              {"product_id": "46600000-0000-4000-8000-000000000012", "quantity": 3, "unit_price": 90}]');
  r record;
  n bigint;
BEGIN
  PERFORM public.t66_clear_jobs();
  -- Oversell: 11 x csku1 needs 11 x SKU1 but only 10 exist.
  PERFORM public.t66_fails(format('SELECT app.rpc_order_create(%L, ''p66-order-over'')',
    jsonb_build_object('channel', 'manual', 'warehouse_id', W1, 'confirm', true, 'place_of_supply', '27')
    || public.t66_doc('[{"product_id": "46600000-0000-4000-8000-000000000011", "quantity": 11, "unit_price": 140}]')),
    'OM001', 'combo oversell');
  IF public.t66_bal(W1, S1, 'reserved') <> 0 THEN RAISE EXCEPTION 'FAIL: refused order reserved stock'; END IF;

  SELECT * INTO r FROM app.rpc_order_create(jsonb_build_object('channel', 'manual', 'warehouse_id', W1, 'confirm', true,
    'lines', d->'lines', 'totals', d->'totals', 'place_of_supply', '27'), 'p66-order-0001');
  PERFORM set_config('t66.order', r.order_id::text, false);
  -- Still one line per combo on the order.
  IF (SELECT count(*) FROM public.order_items WHERE order_id = r.order_id) <> 2 THEN RAISE EXCEPTION 'FAIL: combo lines expanded on order_items'; END IF;
  -- Snapshot: csku1 -> SKU1 x1 + SKU2 x1 (total 2 each), csku2 -> SKU2 x2 (total 6).
  SELECT count(*) INTO n FROM public.order_item_components c JOIN public.order_items i ON i.id = c.order_item_id
  WHERE c.order_id = r.order_id AND ((i.product_id = '46600000-0000-4000-8000-000000000011' AND c.qty_per_bundle = 1 AND c.total_component_qty = 2)
     OR (i.product_id = '46600000-0000-4000-8000-000000000012' AND c.component_product_id = S2 AND c.qty_per_bundle = 2 AND c.total_component_qty = 6));
  IF n <> 3 THEN RAISE EXCEPTION 'FAIL: recipe snapshot rows (% of 3)', n; END IF;
  -- Reservations land on components: SKU1 2, SKU2 2 + 6.
  IF public.t66_bal(W1, S1, 'reserved') <> 2 OR public.t66_bal(W1, S2, 'reserved') <> 8
     OR public.t66_bal(W1, S1) <> 8 OR public.t66_bal(W1, S2) <> 12 THEN
    RAISE EXCEPTION 'FAIL: exploded reservation (SKU1 %/%, SKU2 %/%)', public.t66_bal(W1, S1), public.t66_bal(W1, S1, 'reserved'),
      public.t66_bal(W1, S2), public.t66_bal(W1, S2, 'reserved');
  END IF;
  -- Virtual availability follows: csku1 = min(12, 8) = 8 @W1; csku2 = 6 @W1 + 2 @W2.
  IF app.bundle_available_qty(app.current_tenant_id(), '46600000-0000-4000-8000-000000000011') <> 8
     OR app.bundle_available_qty(app.current_tenant_id(), '46600000-0000-4000-8000-000000000012') <> 8 THEN
    RAISE EXCEPTION 'FAIL: availability after reservation';
  END IF;
  -- Fan-out: SKU1 and SKU2 moved -> SKU1 listing and both parent bundle listings queued once each.
  IF public.t66_queued('96600000-0000-4000-8000-000000000001') <> 'stock_change'
     OR public.t66_queued('96600000-0000-4000-8000-000000000011') IS NULL
     OR public.t66_queued('96600000-0000-4000-8000-000000000012') IS NULL THEN
    RAISE EXCEPTION 'FAIL: component / parent bundle fan-out not queued';
  END IF;

  -- Ship: fulfilment consumes the reserved component units; no ledger row ever names a bundle.
  PERFORM app.rpc_order_transition(r.order_id, 'shipped', (SELECT updated_at FROM public.orders WHERE id = r.order_id),
                                   NULL, NULL, 'Manual', 'P66-AWB-0001', 'p66-ship-0001');
  IF public.t66_bal(W1, S1, 'reserved') <> 0 OR public.t66_bal(W1, S2, 'reserved') <> 0
     OR public.t66_bal(W1, S1) <> 8 OR public.t66_bal(W1, S2) <> 12 THEN
    RAISE EXCEPTION 'FAIL: exploded fulfilment';
  END IF;
  IF EXISTS (SELECT 1 FROM public.order_items WHERE order_id = r.order_id AND fulfilled_qty <> quantity) THEN
    RAISE EXCEPTION 'FAIL: combo lines not fulfilled';
  END IF;
END $$;
RESET ROLE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.stock_ledger l JOIN public.products p ON p.id = l.product_id WHERE p.is_bundle) THEN
    RAISE EXCEPTION 'FAIL: ledger row for a bundle product';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- E. Snapshot immutability; recipe edits leave existing orders alone and fan out
-- ---------------------------------------------------------------------------
SELECT public.t66_as('26600000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o uuid := current_setting('t66.order')::uuid;
BEGIN
  PERFORM public.t66_fails(format('UPDATE public.order_item_components SET qty_per_bundle = 5 WHERE order_id = %L', o), '42501', 'app_runtime edits snapshot');
  PERFORM public.t66_fails(format('DELETE FROM public.order_item_components WHERE order_id = %L', o), '42501', 'app_runtime deletes snapshot');
  PERFORM public.t66_fails(format('INSERT INTO public.order_item_components (tenant_id, order_id, order_item_id, component_product_id, sku, name, uom, qty_per_bundle, total_component_qty) SELECT tenant_id, order_id, id, ''46600000-0000-4000-8000-000000000001'', ''X'', ''X'', ''ea'', 1, 1 FROM public.order_items WHERE order_id = %L LIMIT 1', o), '42501', 'app_runtime forges snapshot');
  PERFORM public.t66_clear_jobs();
  UPDATE public.product_bundle_items SET quantity = 3
  WHERE bundle_product_id = '46600000-0000-4000-8000-000000000011' AND component_product_id = '46600000-0000-4000-8000-000000000001';
  IF public.t66_queued('96600000-0000-4000-8000-000000000011') <> 'recipe_change' THEN
    RAISE EXCEPTION 'FAIL: recipe change did not queue the bundle listing (%)', public.t66_queued('96600000-0000-4000-8000-000000000011');
  END IF;
  IF public.t66_queued('96600000-0000-4000-8000-000000000012') IS NOT NULL THEN RAISE EXCEPTION 'FAIL: unrelated bundle queued'; END IF;
  IF EXISTS (SELECT 1 FROM public.order_item_components WHERE order_id = o AND qty_per_bundle = 3) THEN
    RAISE EXCEPTION 'FAIL: recipe edit rewrote an existing order snapshot';
  END IF;
  UPDATE public.product_bundle_items SET quantity = 1
  WHERE bundle_product_id = '46600000-0000-4000-8000-000000000011' AND component_product_id = '46600000-0000-4000-8000-000000000001';
END $$;
RESET ROLE;
-- Even the owner cannot rewrite the frozen columns (trigger), and returned_qty never decreases.
DO $$ BEGIN
  PERFORM public.t66_fails(format('UPDATE public.order_item_components SET qty_per_bundle = 5 WHERE order_id = %L', current_setting('t66.order')),
                           '42501', 'owner edits snapshot');
END $$;

-- ---------------------------------------------------------------------------
-- F. RTO receiving per component: Good / Damaged split, over-receive cap, replay
-- ---------------------------------------------------------------------------
INSERT INTO public.shipments (tenant_id, order_id, route, provider, status, awb)
VALUES ('16600000-0000-4000-8000-00000000000a', current_setting('t66.order')::uuid, 'manual', 'manual_transport', 'rto_in_transit', 'P66-RTO-0001');
DO $$
DECLARE
  o uuid := current_setting('t66.order')::uuid;
BEGIN
  PERFORM set_config('t66.l1', (SELECT id::text FROM public.order_items WHERE order_id = o AND product_id = '46600000-0000-4000-8000-000000000011'), false);
  PERFORM set_config('t66.l2', (SELECT id::text FROM public.order_items WHERE order_id = o AND product_id = '46600000-0000-4000-8000-000000000012'), false);
  PERFORM set_config('t66.c11', (SELECT c.id::text FROM public.order_item_components c WHERE c.order_item_id = current_setting('t66.l1')::uuid
                                 AND c.component_product_id = '46600000-0000-4000-8000-000000000001'), false);
  PERFORM set_config('t66.c12', (SELECT c.id::text FROM public.order_item_components c WHERE c.order_item_id = current_setting('t66.l1')::uuid
                                 AND c.component_product_id = '46600000-0000-4000-8000-000000000002'), false);
  PERFORM set_config('t66.c22', (SELECT c.id::text FROM public.order_item_components c WHERE c.order_item_id = current_setting('t66.l2')::uuid), false);
END $$;
SELECT public.t66_as('26600000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  W1 constant uuid := '36600000-0000-4000-8000-000000000001';
  S1 constant uuid := '46600000-0000-4000-8000-000000000001';
  S2 constant uuid := '46600000-0000-4000-8000-000000000002';
  l1 text := current_setting('t66.l1');
  l2 text := current_setting('t66.l2');
  v_p jsonb;
  r jsonb;
BEGIN
  PERFORM public.t66_clear_jobs();
  -- Over-receive: csku1 shipped 2 sets = 2 x SKU2.
  PERFORM public.t66_fails(format('SELECT app.rpc_rto_receive(%L, ''p66-rto-over'')', jsonb_build_object('awb', 'P66-RTO-0001', 'items',
    jsonb_build_array(jsonb_build_object('order_item_id', l1, 'component_id', current_setting('t66.c12'), 'available_qty', '3')))),
    'OM049', 'component over-receive');
  -- A component of another line, a non-uuid component, and mixed per-set / per-component grading.
  PERFORM public.t66_fails(format('SELECT app.rpc_rto_receive(%L, ''p66-rto-wrong'')', jsonb_build_object('awb', 'P66-RTO-0001', 'items',
    jsonb_build_array(jsonb_build_object('order_item_id', l1, 'component_id', current_setting('t66.c22'), 'available_qty', '1')))),
    'OM002', 'component of another line', 'component_id');
  PERFORM public.t66_fails(format('SELECT app.rpc_rto_receive(%L, ''p66-rto-junk'')', jsonb_build_object('awb', 'P66-RTO-0001', 'items',
    jsonb_build_array(jsonb_build_object('order_item_id', l1, 'component_id', 'not-a-uuid', 'available_qty', '1')))),
    'OM002', 'junk component id', 'component_id');
  PERFORM public.t66_fails(format('SELECT app.rpc_rto_receive(%L, ''p66-rto-mixed'')', jsonb_build_object('awb', 'P66-RTO-0001', 'items',
    jsonb_build_array(jsonb_build_object('order_item_id', l1, 'available_qty', '1'),
                      jsonb_build_object('order_item_id', l1, 'component_id', current_setting('t66.c11'), 'available_qty', '1')))),
    '22023', 'mixed grading on one combo line', 'items');
  IF public.t66_bal(W1, S1) <> 8 OR public.t66_bal(W1, S2) <> 12 THEN RAISE EXCEPTION 'FAIL: refused receipt moved stock'; END IF;

  -- csku1: SKU1 1 good + 1 damaged, SKU2 2 good; csku2: 1 set good (= 2 x SKU2).
  v_p := jsonb_build_object('awb', 'P66-RTO-0001', 'items', jsonb_build_array(
    jsonb_build_object('order_item_id', l1, 'component_id', current_setting('t66.c11'), 'available_qty', '1', 'damaged_qty', '1'),
    jsonb_build_object('order_item_id', l1, 'component_id', current_setting('t66.c12'), 'available_qty', '2'),
    jsonb_build_object('order_item_id', l2, 'available_qty', '1')));
  r := app.rpc_rto_receive(v_p, 'p66-rto-1');
  -- Remaining physical units: csku2 6 shipped - 2 back = 4.
  IF (r->>'completed')::boolean OR (r->>'remaining')::numeric <> 4 THEN RAISE EXCEPTION 'FAIL: partial receipt %', r; END IF;
  IF public.t66_bal(W1, S1) <> 9 OR public.t66_bal(W1, S1, 'damaged') <> 1 OR public.t66_bal(W1, S2) <> 16 THEN
    RAISE EXCEPTION 'FAIL: component split stock (SKU1 %/%, SKU2 %)', public.t66_bal(W1, S1), public.t66_bal(W1, S1, 'damaged'), public.t66_bal(W1, S2);
  END IF;
  IF (SELECT returned_qty FROM public.order_items WHERE id = l1::uuid) <> 2 OR (SELECT returned_qty FROM public.order_items WHERE id = l2::uuid) <> 1 THEN
    RAISE EXCEPTION 'FAIL: combo line returned_qty not synced from components';
  END IF;
  IF public.t66_queued('96600000-0000-4000-8000-000000000011') IS NULL THEN RAISE EXCEPTION 'FAIL: good components did not fan out'; END IF;
  -- Replay moves nothing.
  IF NOT (app.rpc_rto_receive(v_p, 'p66-rto-1')->>'replayed')::boolean OR public.t66_bal(W1, S2) <> 16 THEN RAISE EXCEPTION 'FAIL: replay received twice'; END IF;
  -- csku2 per set: 2 sets left; 3 is too many.
  PERFORM public.t66_fails(format('SELECT app.rpc_rto_receive(%L, ''p66-rto-over2'')', jsonb_build_object('awb', 'P66-RTO-0001', 'items',
    jsonb_build_array(jsonb_build_object('order_item_id', l2, 'available_qty', '3')))), 'OM049', 'set over-receive');
  -- Finish with the remaining 4 SKU2 units graded damaged through the component.
  r := app.rpc_rto_receive(jsonb_build_object('awb', 'P66-RTO-0001', 'items', jsonb_build_array(
    jsonb_build_object('order_item_id', l2, 'component_id', current_setting('t66.c22'), 'damaged_qty', '4'))), 'p66-rto-2');
  IF NOT (r->>'completed')::boolean OR public.t66_bal(W1, S2, 'damaged') <> 4 THEN RAISE EXCEPTION 'FAIL: final component receipt %', r; END IF;
  IF (SELECT count(*) FROM public.rto_receipt_items WHERE order_item_component_id IS NOT NULL) <> 3 THEN
    RAISE EXCEPTION 'FAIL: receipt items do not record components';
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- G. Counter returns: bundles explode (whole sets), empty bundles refused
-- ---------------------------------------------------------------------------
SELECT public.t66_as('26600000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  W2 constant uuid := '36600000-0000-4000-8000-000000000002';
BEGIN
  PERFORM app.rpc_stock_return(W2, '46600000-0000-4000-8000-000000000011', 2, 'resellable', NULL, NULL, NULL, NULL, NULL, 'p66-ret-0001');
  IF public.t66_bal(W2, '46600000-0000-4000-8000-000000000001') <> 2 OR public.t66_bal(W2, '46600000-0000-4000-8000-000000000002') <> 7 THEN
    RAISE EXCEPTION 'FAIL: bundle return did not explode into components';
  END IF;
  PERFORM public.t66_fails(format('SELECT * FROM app.rpc_stock_return(%L, ''46600000-0000-4000-8000-000000000011'', 1.5, ''resellable'', NULL, NULL, NULL, NULL, NULL, ''p66-ret-frac'')', W2),
                           '22023', 'fractional bundle return', 'quantity');
  PERFORM public.t66_fails(format('SELECT * FROM app.rpc_stock_return(%L, ''46600000-0000-4000-8000-000000000013'', 1, ''resellable'', NULL, NULL, NULL, NULL, NULL, ''p66-ret-empty'')', W2),
                           '22023', 'empty bundle return', 'product_id');
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- H. CSV bundle_items: classification, two-phase commit in one batch
-- ---------------------------------------------------------------------------
SELECT public.t66_as('26600000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb;
  v_res jsonb;
  v_bad jsonb := '[
    {"row": 1, "sku": "NC3", "name": "Kit", "selling_price": "1", "stock_qty": "1", "bundle_items": [{"sku": "SKU1", "quantity": 1}]},
    {"row": 2, "sku": "SKU1", "bundle_items": [{"sku": "SKU2", "quantity": 1}]},
    {"row": 3, "sku": "NC4", "name": "Kit", "selling_price": "1", "bundle_items": [{"sku": "csku1", "quantity": 1}]},
    {"row": 4, "sku": "NC5", "name": "Kit", "selling_price": "1", "bundle_items": [{"sku": "UNTR", "quantity": 1}]},
    {"row": 5, "sku": "NC6", "name": "Kit", "selling_price": "1", "bundle_items": [{"sku": "DEL", "quantity": 1}]},
    {"row": 6, "sku": "NC7", "name": "Kit", "selling_price": "1", "bundle_items": [{"sku": "NOPE", "quantity": 1}]},
    {"row": 7, "sku": "NC8", "name": "Kit", "selling_price": "1", "bundle_items": [{"sku": "nc8", "quantity": 1}]},
    {"row": 8, "sku": "NC9", "name": "Kit", "selling_price": "1", "bundle_items": [{"sku": "sku1", "quantity": 1}, {"sku": "SKU1", "quantity": 2}]},
    {"row": 9, "sku": "CSKU2", "bundle_items": [{"sku": "sku2", "quantity": 2}]},
    {"row": 10, "sku": "CSKU2", "warehouse_code": "W2", "stock_qty": "4"},
    {"row": 11, "sku": "KITX", "bundle_items": [{"sku": "SKU2", "quantity": 1}]}
  ]';
  v_good jsonb := '[
    {"row": 1, "sku": "NSKU2", "name": "New Two", "selling_price": "50", "cost_price": "20", "stock_qty": "20"},
    {"row": 2, "sku": "NC1", "name": "New Combo One", "selling_price": "140", "bundle_items": [{"sku": " nsku2 ", "quantity": 1}, {"sku": "NSKU1", "quantity": 1}]},
    {"row": 3, "sku": "NSKU1", "name": "New One", "selling_price": "100", "cost_price": "40", "stock_qty": "10"},
    {"row": 4, "sku": "NC2", "name": "New Combo Two", "selling_price": "90", "bundle_items": [{"sku": "NSKU2", "quantity": 2}]}
  ]';
  v_nc1 uuid;
  v_nc2 uuid;
BEGIN
  v := app.rpc_catalog_import(v_bad, false, NULL);
  SELECT jsonb_object_agg(r->>'row', concat_ws(':', r->>'action', r->'errors'->0->>'code', r->'warnings'->>0))
    INTO v_res FROM jsonb_array_elements(v->'rows') r;
  IF v_res->>'1' <> 'error:bundle_not_stockable' OR v_res->>'2' <> 'error:bundle_type_change'
     OR v_res->>'3' <> 'error:component_is_bundle' OR v_res->>'4' <> 'error:component_not_stockable'
     OR v_res->>'5' <> 'error:component_deleted' OR v_res->>'6' <> 'error:component_not_found'
     OR v_res->>'7' <> 'error:component_self' OR v_res->>'8' <> 'error:component_duplicate'
     OR v_res->>'9' <> 'noop:bundle_unchanged' OR v_res->>'10' <> 'error:bundle_not_stockable'
     OR v_res->>'11' <> 'bundle_update' THEN
    RAISE EXCEPTION 'FAIL: bundle classification %', v_res;
  END IF;
  IF (v->'rows'->2->'errors'->0->>'sku') IS DISTINCT FROM 'csku1' THEN RAISE EXCEPTION 'FAIL: component error does not name the sku'; END IF;

  -- Two phases in one atomic batch: NC1 references NSKU1 which appears on a later row.
  v := app.rpc_catalog_import(v_good, false, NULL);
  IF v->>'status' <> 'preview' OR (v->'summary'->>'errors')::int <> 0 OR (v->'summary'->>'bundle_create')::int <> 2 THEN
    RAISE EXCEPTION 'FAIL: good preview %', v;
  END IF;
  v := app.rpc_catalog_import(v_good, true, 'csv:p66-good-0001');
  IF v->>'status' <> 'committed' OR (v->'summary'->>'create')::int <> 4 OR (v->'summary'->>'bundle_create')::int <> 2
     OR (v->'summary'->>'units_in')::numeric <> 30 THEN
    RAISE EXCEPTION 'FAIL: commit %', v;
  END IF;
  SELECT id INTO v_nc1 FROM public.products WHERE sku = 'NC1' AND deleted_at IS NULL AND is_bundle AND NOT track_inventory;
  SELECT id INTO v_nc2 FROM public.products WHERE sku = 'NC2' AND deleted_at IS NULL AND is_bundle;
  IF v_nc1 IS NULL OR v_nc2 IS NULL THEN RAISE EXCEPTION 'FAIL: bundles not created'; END IF;
  IF (SELECT count(*) FROM public.product_bundle_items WHERE bundle_product_id = v_nc1) <> 2 THEN RAISE EXCEPTION 'FAIL: NC1 recipe'; END IF;
  -- nc1 = min(20, 10) = 10, nc2 = floor(20 / 2) = 10 at the default location.
  IF app.bundle_available_qty(app.current_tenant_id(), v_nc1) <> 10 OR app.bundle_available_qty(app.current_tenant_id(), v_nc2) <> 10 THEN
    RAISE EXCEPTION 'FAIL: imported bundle availability';
  END IF;
  -- Recipe replace on an existing bundle.
  v := app.rpc_catalog_import('[{"row": 1, "sku": "KITX", "bundle_items": [{"sku": "SKU2", "quantity": 3}]}]', true, 'csv:p66-upd-0001');
  IF v->>'status' <> 'committed' OR (v->'summary'->>'bundle_update')::int <> 1 THEN RAISE EXCEPTION 'FAIL: recipe update %', v; END IF;
  IF (SELECT string_agg(component_product_id::text || 'x' || quantity::int, ',') FROM public.product_bundle_items
      WHERE bundle_product_id = '46600000-0000-4000-8000-000000000014') <> '46600000-0000-4000-8000-000000000002x3' THEN
    RAISE EXCEPTION 'FAIL: recipe not replaced';
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- I. Tenant isolation
-- ---------------------------------------------------------------------------
SELECT public.t66_as('26600000-0000-4000-8000-000000000006', '16600000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  IF app.bundle_available_qty('16600000-0000-4000-8000-00000000000a', '46600000-0000-4000-8000-000000000011') <> 0 THEN
    RAISE EXCEPTION 'FAIL: cross-tenant virtual availability';
  END IF;
  IF EXISTS (SELECT 1 FROM public.order_item_components) THEN RAISE EXCEPTION 'FAIL: cross-tenant snapshot rows'; END IF;
  IF EXISTS (SELECT 1 FROM app.bundle_component_costs(ARRAY['46600000-0000-4000-8000-000000000011']::uuid[])) THEN
    RAISE EXCEPTION 'FAIL: cross-tenant derived cost';
  END IF;
  PERFORM public.t66_fails('SELECT app.rpc_rto_receive(''{"awb": "P66-RTO-0001", "items": []}'', ''p66-b-rto'')', 'OM002', 'receive another tenant''s parcel');
END $$;
RESET ROLE;

SELECT ok(true, 'phase 6.6 virtual bundles');
SELECT * FROM finish();
ROLLBACK;
