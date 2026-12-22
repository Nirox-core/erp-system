-- Phase 6.5 Part 1: category normalization, bulk catalog / stock-in import, business & tax profile
-- RBAC, base-currency lock, self display name, and the plan downgrade block (OM019).
-- Same convention as phase5a / 6: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` at the end.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);
-- 6.6: marketplace fan-out is flushed at commit; this suite checks the queue inside one transaction.
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, tier_rank, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders) VALUES
  ('c6500000-0000-4000-8000-000000000001', 'p65-small', 'P65 Small', false, 11, 50, 5, 20, 5, 500),
  ('c6500000-0000-4000-8000-000000000002', 'p65-mid',   'P65 Mid',   false, 12, 6, 5, 20, 5, 500),
  ('c6500000-0000-4000-8000-000000000003', 'p65-big',   'P65 Big',   false, 13, 500, 5, 20, 5, 500);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode) VALUES
  ('16500000-0000-4000-8000-00000000000a', 'p65-test-a', 'P65 Test A', 'IN', 'INR', true),
  ('16500000-0000-4000-8000-00000000000b', 'p65-test-b', 'P65 Test B', 'GB', 'GBP', true);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('16500000-0000-4000-8000-00000000000a', 'c6500000-0000-4000-8000-000000000002', 'active'),
  ('16500000-0000-4000-8000-00000000000b', 'c6500000-0000-4000-8000-000000000002', 'active');
INSERT INTO public.users (id, email, full_name) VALUES
  ('26500000-0000-4000-8000-000000000001', 'admin@p65.test', 'Admin'),
  ('26500000-0000-4000-8000-000000000002', 'ops@p65.test', 'Ops'),
  ('26500000-0000-4000-8000-000000000003', 'wh@p65.test', 'Wh'),
  ('26500000-0000-4000-8000-000000000005', 'viewer@p65.test', 'Viewer'),
  ('26500000-0000-4000-8000-000000000006', 'adminb@p65.test', 'Admin B');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('16500000-0000-4000-8000-00000000000a', '26500000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('16500000-0000-4000-8000-00000000000a', '26500000-0000-4000-8000-000000000002', 'operations_manager'),
  ('16500000-0000-4000-8000-00000000000a', '26500000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('16500000-0000-4000-8000-00000000000a', '26500000-0000-4000-8000-000000000005', 'viewer'),
  ('16500000-0000-4000-8000-00000000000b', '26500000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.tax_profiles (id, tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('d6500000-0000-4000-8000-00000000000a', '16500000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"tax_id": "27AAPFU0939F1ZV", "home_region": "27", "default_rate": "18"}'::jsonb);
-- W1 is created first: it is the default location for a blank warehouse_code.
INSERT INTO public.warehouses (id, tenant_id, code, name, created_at) VALUES
  ('36500000-0000-4000-8000-000000000001', '16500000-0000-4000-8000-00000000000a', 'W1', 'WH One', now() - interval '2 days'),
  ('36500000-0000-4000-8000-000000000002', '16500000-0000-4000-8000-00000000000a', 'W2', 'WH Two', now() - interval '1 day'),
  ('36500000-0000-4000-8000-00000000000b', '16500000-0000-4000-8000-00000000000b', 'WB', 'WH B', now());
INSERT INTO public.products (id, tenant_id, sku, name, category, cost_price, selling_price, is_bundle, track_inventory, barcode) VALUES
  ('46500000-0000-4000-8000-000000000001', '16500000-0000-4000-8000-00000000000a', 'P1', 'Product 1', '  home   &  KITCHEN ', 10, 20, false, true, 'BC-P1'),
  ('46500000-0000-4000-8000-000000000002', '16500000-0000-4000-8000-00000000000a', 'KIT', 'Kit', 'men''s wear', 0, 50, true, false, NULL),
  ('46500000-0000-4000-8000-000000000003', '16500000-0000-4000-8000-00000000000a', 'DEL-1', 'Deleted', NULL, 1, 2, false, true, NULL),
  ('46500000-0000-4000-8000-00000000000b', '16500000-0000-4000-8000-00000000000b', 'PB', 'Product B', NULL, 1, 2, false, true, NULL);
UPDATE public.products SET deleted_at = now() WHERE id = '46500000-0000-4000-8000-000000000003';
-- Live listing on P1 so a stock-in must enqueue an inventory_push.
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('76500000-0000-4000-8000-000000000001', '16500000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox',
   ARRAY['36500000-0000-4000-8000-000000000001', '36500000-0000-4000-8000-000000000002']::uuid[]);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('86500000-0000-4000-8000-000000000001', '16500000-0000-4000-8000-00000000000a', '46500000-0000-4000-8000-000000000001',
   '76500000-0000-4000-8000-000000000001', 'SHOP-P1');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('96500000-0000-4000-8000-000000000001', '16500000-0000-4000-8000-00000000000a', '76500000-0000-4000-8000-000000000001',
   '86500000-0000-4000-8000-000000000001', '46500000-0000-4000-8000-000000000001', 'live');
DELETE FROM public.sync_jobs WHERE tenant_id = '16500000-0000-4000-8000-00000000000a';

GRANT app_login TO postgres;
CREATE FUNCTION public.t65_as(p_user uuid, p_tenant uuid DEFAULT '16500000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(p_user, p_tenant);
END $$;

-- ---------------------------------------------------------------------------
-- A. Category normalization: function, trigger, backfill invariant
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  n bigint;
BEGIN
  IF app.normalize_category('cat') <> 'Cat' OR app.normalize_category('CAT') <> 'Cat'
     OR app.normalize_category('cat dog') <> 'Cat Dog'
     OR app.normalize_category('  home   &  kitchen ') <> 'Home & Kitchen'
     OR app.normalize_category('men''s wear') <> 'Men''s Wear'
     OR app.normalize_category('t-shirts') <> 'T-Shirts'
     OR app.normalize_category(E'home\tgarden') <> 'Home Garden'
     OR app.normalize_category('   ') IS NOT NULL OR app.normalize_category(NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: normalize_category rules (%, %, %)', app.normalize_category('men''s wear'),
      app.normalize_category('  home   &  kitchen '), app.normalize_category('t-shirts');
  END IF;
  IF (SELECT category FROM public.products WHERE id = '46500000-0000-4000-8000-000000000001') <> 'Home & Kitchen'
     OR (SELECT category FROM public.products WHERE id = '46500000-0000-4000-8000-000000000002') <> 'Men''s Wear' THEN
    RAISE EXCEPTION 'FAIL: insert trigger did not normalize category';
  END IF;
  -- Backfill + trigger invariant: no stored category anywhere (seed included) is non-canonical.
  SELECT count(*) INTO n FROM public.products WHERE category IS DISTINCT FROM app.normalize_category(category);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: % non-canonical categories remain', n; END IF;
END $$;

SELECT public.t65_as('26500000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
BEGIN
  UPDATE public.products SET category = 'HOME & kitchen' WHERE id = '46500000-0000-4000-8000-000000000001';
  UPDATE public.products SET category = 'home &   KITCHEN' WHERE id = '46500000-0000-4000-8000-000000000002';
  -- Combobox facet: one entry per category regardless of input casing.
  SELECT count(DISTINCT category) INTO n FROM public.products WHERE deleted_at IS NULL AND category IS NOT NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected one distinct category, got %', n; END IF;
  UPDATE public.products SET category = 'men''s wear' WHERE id = '46500000-0000-4000-8000-000000000002';
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- D. Bulk catalog / stock-in import (operations manager)
-- ---------------------------------------------------------------------------
SELECT public.t65_as('26500000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb;
  v_bad jsonb := '[
    {"row": 1, "sku": "N1", "name": "New One", "category": "toys", "selling_price": "99.5", "stock_qty": "5"},
    {"row": 2, "sku": "P1", "name": "Renamed?", "warehouse_code": "W2", "stock_qty": "3"},
    {"row": 3, "sku": "KIT", "stock_qty": "1"},
    {"row": 4, "sku": "DEL-1", "name": "Again", "selling_price": "1"},
    {"row": 5, "sku": "P1", "warehouse_code": "ZZ", "stock_qty": "1"},
    {"row": 6, "sku": "N2", "selling_price": "1"},
    {"row": 7, "sku": "N3", "name": "No price"},
    {"row": 8, "sku": "N4", "name": "Dup barcode", "selling_price": "1", "barcode": "BC-P1"},
    {"row": 9, "sku": "P1", "warehouse_code": "W1"},
    {"row": 10, "sku": "P1", "stock_qty": "2"}
  ]';
  v_res jsonb;
  n bigint;
  v_products bigint;
BEGIN
  SELECT count(*) INTO v_products FROM public.products;
  v := app.rpc_catalog_import(v_bad, false, NULL);
  IF v->>'status' <> 'preview' THEN RAISE EXCEPTION 'FAIL: preview status %', v->>'status'; END IF;
  SELECT pg_catalog.jsonb_object_agg(r->>'row', concat_ws(':', r->>'action', r->'errors'->0->>'code', r->'warnings'->>0))
    INTO v_res FROM pg_catalog.jsonb_array_elements(v->'rows') r;
  IF v_res->>'1' <> 'create'
     OR v_res->>'2' <> 'stock_in:metadata_ignored'
     OR v_res->>'3' <> 'error:bundle_not_stockable'
     OR v_res->>'4' <> 'error:sku_deleted'
     OR v_res->>'5' <> 'error:unknown_warehouse'
     OR v_res->>'6' <> 'error:name_required'
     OR v_res->>'7' <> 'error:selling_price_required'
     OR v_res->>'8' <> 'error:barcode_taken'
     OR v_res->>'9' <> 'noop:no_stock_qty'
     -- Blank warehouse resolves to W1, same pair as row 9.
     OR v_res->>'10' <> 'error:duplicate_row' THEN
    RAISE EXCEPTION 'FAIL: classification %', v_res;
  END IF;
  IF (v->'rows'->0->>'warehouse_code') <> 'W1' THEN
    RAISE EXCEPTION 'FAIL: blank warehouse did not resolve to the default location (%)', v->'rows'->0;
  END IF;

  -- Commit with any error row writes nothing.
  v := app.rpc_catalog_import(v_bad, true, 'csv:p65-bad-0001');
  IF v->>'status' <> 'rejected' THEN RAISE EXCEPTION 'FAIL: commit with errors not rejected (%)', v->>'status'; END IF;
  IF (SELECT count(*) FROM public.products) <> v_products
     OR EXISTS (SELECT 1 FROM public.catalog_import_batches) THEN
    RAISE EXCEPTION 'FAIL: rejected commit wrote rows';
  END IF;
END $$;

DO $$
DECLARE
  v_rows jsonb := '[
    {"row": 1, "sku": "N1", "name": " New One ", "category": "  board   games ", "selling_price": "99.5",
     "cost_price": "40", "uom": "box", "weight_kg": "0.5", "stock_qty": "5", "reason": "Opening"},
    {"row": 2, "sku": "P1", "warehouse_code": "W2", "stock_qty": "3", "reason": "GRN 77"},
    {"row": 3, "sku": "N1", "warehouse_code": "W2", "stock_qty": "2"},
    {"row": 4, "sku": "N5", "name": "No stock", "selling_price": "10"}
  ]';
  v jsonb;
  v2 jsonb;
  v_n1 record;
  n bigint;
  v_bal numeric;
BEGIN
  v := app.rpc_catalog_import(v_rows, true, 'csv:p65-good-0001');
  IF v->>'status' <> 'committed' OR v->>'batch_id' IS NULL THEN RAISE EXCEPTION 'FAIL: commit %', v; END IF;
  IF (v->'summary'->>'create')::int <> 2 OR (v->'summary'->>'stock_in')::int <> 2
     OR (v->'summary'->>'units_in')::numeric <> 10 THEN
    RAISE EXCEPTION 'FAIL: summary %', v->'summary';
  END IF;
  -- Explicit columns: cost_price is not column-readable by app_runtime (Phase 5A boundary).
  SELECT id, name, category, uom, is_bundle, track_inventory, selling_price INTO v_n1
  FROM public.products WHERE sku = 'N1' AND deleted_at IS NULL;
  IF v_n1.name <> 'New One' OR v_n1.category <> 'Board Games' OR v_n1.uom <> 'box' OR v_n1.is_bundle
     OR NOT v_n1.track_inventory OR v_n1.selling_price <> 99.5 THEN
    RAISE EXCEPTION 'FAIL: created product %', row_to_json(v_n1);
  END IF;
  -- Created-row product id is returned for follow-up image uploads.
  IF (v->'rows'->0->>'product_id')::uuid IS DISTINCT FROM v_n1.id OR (v->'rows'->2->>'product_id')::uuid IS DISTINCT FROM v_n1.id THEN
    RAISE EXCEPTION 'FAIL: product ids not returned (%)', v->'rows';
  END IF;
  SELECT available INTO v_bal FROM public.stock_balances WHERE product_id = v_n1.id AND warehouse_id = '36500000-0000-4000-8000-000000000001';
  IF v_bal IS DISTINCT FROM 5::numeric THEN RAISE EXCEPTION 'FAIL: N1@W1 = %', v_bal; END IF;
  SELECT available INTO v_bal FROM public.stock_balances WHERE product_id = v_n1.id AND warehouse_id = '36500000-0000-4000-8000-000000000002';
  IF v_bal IS DISTINCT FROM 2::numeric THEN RAISE EXCEPTION 'FAIL: N1@W2 = %', v_bal; END IF;
  SELECT available INTO v_bal FROM public.stock_balances
  WHERE product_id = '46500000-0000-4000-8000-000000000001' AND warehouse_id = '36500000-0000-4000-8000-000000000002';
  IF v_bal IS DISTINCT FROM 3::numeric THEN RAISE EXCEPTION 'FAIL: P1@W2 = %', v_bal; END IF;
  -- Existing SKU metadata untouched.
  IF (SELECT name FROM public.products WHERE id = '46500000-0000-4000-8000-000000000001') <> 'Product 1' THEN
    RAISE EXCEPTION 'FAIL: existing product metadata overwritten';
  END IF;
  -- Ledger legs: opening for the new SKU, receipt for the existing one.
  SELECT count(*) INTO n FROM public.stock_ledger
  WHERE idempotency_key LIKE 'op:csv:p65-good-0001:r%'
    AND ((product_id = v_n1.id AND movement_type IN ('opening', 'receipt'))
      OR (product_id = '46500000-0000-4000-8000-000000000001' AND movement_type = 'receipt' AND reason = 'GRN 77'));
  IF n <> 3 THEN RAISE EXCEPTION 'FAIL: expected 3 ledger legs, got %', n; END IF;
  -- Double-click: same key + same rows replays the stored result, nothing new is written.
  v2 := app.rpc_catalog_import(v_rows, true, 'csv:p65-good-0001');
  IF v2->>'status' <> 'replayed' OR v2->>'batch_id' <> v->>'batch_id' THEN RAISE EXCEPTION 'FAIL: replay %', v2->>'status'; END IF;
  SELECT available INTO v_bal FROM public.stock_balances WHERE product_id = v_n1.id AND warehouse_id = '36500000-0000-4000-8000-000000000001';
  IF v_bal IS DISTINCT FROM 5::numeric THEN RAISE EXCEPTION 'FAIL: replay double-stocked (%)', v_bal; END IF;
  SELECT count(*) INTO n FROM public.products WHERE sku = 'N1';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: replay double-created'; END IF;
  -- Same key, different rows.
  BEGIN
    PERFORM app.rpc_catalog_import('[{"row": 1, "sku": "P1", "stock_qty": "9"}]'::jsonb, true, 'csv:p65-good-0001');
    RAISE EXCEPTION 'FAIL: key reused with other rows';
  EXCEPTION WHEN SQLSTATE 'OM003' THEN NULL;
  END;
  -- Batch rows are append-only.
  BEGIN
    UPDATE public.catalog_import_batches SET created_count = 0;
    RAISE EXCEPTION 'FAIL: batch row updatable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.catalog_import_batches;
    RAISE EXCEPTION 'FAIL: batch row deletable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF (SELECT created_by FROM public.catalog_import_batches) IS DISTINCT FROM '26500000-0000-4000-8000-000000000002'::uuid THEN
    RAISE EXCEPTION 'FAIL: created_by not stamped from the session';
  END IF;

  -- SKU quota (p65-mid: 6 SKUs; live now P1, KIT, N1, N5 = 4): third new SKU is refused in preview.
  v := app.rpc_catalog_import('[
    {"row": 1, "sku": "Q1", "name": "Q1", "selling_price": "1"},
    {"row": 2, "sku": "Q2", "name": "Q2", "selling_price": "1"},
    {"row": 3, "sku": "Q3", "name": "Q3", "selling_price": "1"}
  ]'::jsonb, false, NULL);
  IF v->'rows'->2->'errors'->0->>'code' IS DISTINCT FROM 'quota_exceeded' OR v->'rows'->1->>'action' <> 'create' THEN
    RAISE EXCEPTION 'FAIL: quota classification %', v->'rows';
  END IF;
  -- Defense in depth: malformed shapes the server never sends are refused outright.
  BEGIN
    PERFORM app.rpc_catalog_import('[{"row": 1, "sku": "=cmd", "stock_qty": "1"}]'::jsonb, false, NULL);
    RAISE EXCEPTION 'FAIL: bad sku accepted';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_catalog_import('[{"row": 1, "sku": "P1", "stock_qty": "-1"}]'::jsonb, false, NULL);
    RAISE EXCEPTION 'FAIL: negative stock accepted';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_catalog_import('[]'::jsonb, false, NULL);
    RAISE EXCEPTION 'FAIL: empty batch accepted';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;
END $$;
RESET ROLE;

-- Mapped live listing got an inventory push from the stock-in (checked as owner).
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.sync_jobs
                 WHERE listing_id = '96500000-0000-4000-8000-000000000001' AND job_type = 'inventory_push') THEN
    RAISE EXCEPTION 'FAIL: inventory_push not enqueued for the mapped listing';
  END IF;
END $$;

-- A commit with no SKU room left is rejected whole (the products_20_plan_quota trigger is the backstop).
UPDATE public.plans SET max_skus = 4 WHERE id = 'c6500000-0000-4000-8000-000000000002';
SELECT public.t65_as('26500000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb;
BEGIN
  v := app.rpc_catalog_import('[{"row": 1, "sku": "Q9", "name": "Q9", "selling_price": "1"}]'::jsonb, true, 'csv:p65-quota-0001');
  IF v->>'status' <> 'rejected' OR v->'rows'->0->'errors'->0->>'code' <> 'quota_exceeded' THEN
    RAISE EXCEPTION 'FAIL: commit over quota %', v;
  END IF;
END $$;
RESET ROLE;
UPDATE public.plans SET max_skus = 6 WHERE id = 'c6500000-0000-4000-8000-000000000002';

-- Warehouse staff and viewers cannot import; warehouse staff cannot read batches.
SELECT public.t65_as('26500000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
BEGIN
  BEGIN
    PERFORM app.rpc_catalog_import('[{"row": 1, "sku": "P1", "stock_qty": "1"}]'::jsonb, true, 'csv:p65-wh-00001');
    RAISE EXCEPTION 'FAIL: warehouse staff imported';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  SELECT count(*) INTO n FROM public.catalog_import_batches;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse staff read import batches'; END IF;
END $$;
RESET ROLE;
SELECT public.t65_as('26500000-0000-4000-8000-000000000005');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  BEGIN
    PERFORM app.rpc_catalog_import('[{"row": 1, "sku": "P1", "stock_qty": "1"}]'::jsonb, false, NULL);
    RAISE EXCEPTION 'FAIL: viewer previewed an import';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
-- Tenant B cannot see tenant A's batch, and its import resolves only its own catalog.
SELECT public.t65_as('26500000-0000-4000-8000-000000000006', '16500000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.catalog_import_batches) THEN RAISE EXCEPTION 'FAIL: cross-tenant batch visible'; END IF;
  v := app.rpc_catalog_import('[{"row": 1, "sku": "P1", "warehouse_code": "W1", "stock_qty": "1"}]'::jsonb, false, NULL);
  -- P1 / W1 belong to tenant A: for B this is an unknown warehouse on a new (nameless) SKU.
  IF v->'rows'->0->>'action' <> 'error' OR v->'rows'->0->'errors'->0->>'code' <> 'unknown_warehouse' THEN
    RAISE EXCEPTION 'FAIL: cross-tenant reference resolved %', v->'rows'->0;
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- C. Business & tax profile RBAC, base-currency lock, self display name
-- ---------------------------------------------------------------------------
SELECT public.t65_as('26500000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n integer;
BEGIN
  UPDATE public.tenants SET legal_name = 'Ops Hijack Ltd' WHERE id = app.current_tenant_id();
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: operations manager edited the business profile'; END IF;
  UPDATE public.tax_profiles SET config = config || '{"tax_id": "29AAGCB7383J1Z4"}'::jsonb;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: operations manager edited the tax registration'; END IF;
  -- Own display name only; email / other users are not writable.
  UPDATE public.users SET full_name = 'Ops Renamed' WHERE id = app.current_app_user_id();
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: self display name update blocked'; END IF;
  UPDATE public.users SET full_name = 'Hacked' WHERE id = '26500000-0000-4000-8000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: renamed another user'; END IF;
  BEGIN
    UPDATE public.users SET email = 'x@evil.test' WHERE id = app.current_app_user_id();
    RAISE EXCEPTION 'FAIL: email writable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

SELECT public.t65_as('26500000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n integer;
BEGIN
  UPDATE public.tenants SET
    legal_name = 'P65 Retail Pvt Ltd', support_email = 'help@p65.test', support_phone = '+91 22 1234 5678',
    registered_address = '{"line1": "1 Main Rd", "city": "Mumbai", "region": "MH", "postalCode": "400001", "countryCode": "IN"}',
    timezone = 'Asia/Kolkata', weight_unit = 'kg', dimension_unit = 'cm', invoice_footer = 'Thank you'
  WHERE id = app.current_tenant_id();
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: admin profile update blocked'; END IF;
  UPDATE public.tax_profiles SET config = (config - 'tax_id' - 'home_region') || '{"tax_id": "29AAGCB7383J1Z4", "home_region": "29"}'::jsonb
  WHERE id = 'd6500000-0000-4000-8000-00000000000a';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 OR (SELECT config->>'default_rate' FROM public.tax_profiles WHERE id = 'd6500000-0000-4000-8000-00000000000a') <> '18' THEN
    RAISE EXCEPTION 'FAIL: admin tax registration update (rows %, rates kept?)', n;
  END IF;
  BEGIN
    UPDATE public.tenants SET registered_address = '"not an object"' WHERE id = app.current_tenant_id();
    RAISE EXCEPTION 'FAIL: non-object address accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.tenants SET timezone = 'Robert''); DROP TABLE x;--' WHERE id = app.current_tenant_id();
    RAISE EXCEPTION 'FAIL: malformed timezone accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.tenants SET country_code = 'US' WHERE id = app.current_tenant_id();
    RAISE EXCEPTION 'FAIL: country writable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.tenants SET sandbox_mode = false WHERE id = app.current_tenant_id();
    RAISE EXCEPTION 'FAIL: sandbox flag writable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- No orders / invoices / quotations yet: base currency may still change, and back.
  UPDATE public.tenants SET base_currency = 'USD' WHERE id = app.current_tenant_id();
  UPDATE public.tenants SET base_currency = 'INR' WHERE id = app.current_tenant_id();
  -- Tenant B's row is invisible.
  UPDATE public.tenants SET legal_name = 'Cross' WHERE id = '16500000-0000-4000-8000-00000000000b';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: cross-tenant profile update'; END IF;
END $$;
RESET ROLE;

-- Once a document exists the base currency is locked (even for the owner path).
INSERT INTO public.orders (id, tenant_id, channel, source, order_number, status, payment_type, warehouse_id, currency, subtotal, grand_total)
VALUES ('a6500000-0000-4000-8000-000000000001', '16500000-0000-4000-8000-00000000000a', 'manual', 'manual', 'SO-P65-1', 'confirmed',
        'prepaid', '36500000-0000-4000-8000-000000000001', 'INR', 10, 10);
SELECT public.t65_as('26500000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  BEGIN
    UPDATE public.tenants SET base_currency = 'USD' WHERE id = app.current_tenant_id();
    RAISE EXCEPTION 'FAIL: base currency changed after an order exists';
  EXCEPTION WHEN SQLSTATE '22023' THEN
    IF SQLERRM LIKE 'FAIL:%' THEN RAISE; END IF;
  END;
  -- Other profile fields stay editable.
  UPDATE public.tenants SET invoice_footer = 'Thanks again' WHERE id = app.current_tenant_id();
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- B. Plan tiers and the downgrade block (OM019)
-- ---------------------------------------------------------------------------
DO $$ BEGIN
  IF (SELECT tier_rank FROM public.plans WHERE code = 'starter') >= (SELECT tier_rank FROM public.plans WHERE code = 'growth')
     OR (SELECT tier_rank FROM public.plans WHERE code = 'growth') >= (SELECT tier_rank FROM public.plans WHERE code = 'scale') THEN
    RAISE EXCEPTION 'FAIL: seeded plan tiers not ordered starter < growth < scale';
  END IF;
END $$;

SELECT public.t65_as('26500000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  r record;
BEGIN
  -- Sandbox path: p65-mid -> p65-small is a downgrade.
  BEGIN
    PERFORM app.rpc_change_plan('p65-small', 'sandbox', 'sbx_p65_down');
    RAISE EXCEPTION 'FAIL: sandbox downgrade allowed';
  EXCEPTION WHEN SQLSTATE 'OM019' THEN NULL;
  END;
  -- Live provider string: still the downgrade reason, not the live-billing one.
  BEGIN
    PERFORM app.rpc_change_plan('p65-small', 'stripe', 'sub_p65_down');
    RAISE EXCEPTION 'FAIL: live downgrade allowed';
  EXCEPTION WHEN SQLSTATE 'OM019' THEN NULL;
  END;
  -- Upgrade still works; afterwards the previous plan is a downgrade too.
  SELECT * INTO r FROM app.rpc_change_plan('p65-big', 'sandbox', 'sbx_p65_up');
  IF r.old_plan <> 'p65-mid' OR r.new_plan <> 'p65-big' THEN RAISE EXCEPTION 'FAIL: upgrade result %', r; END IF;
  BEGIN
    PERFORM app.rpc_change_plan('p65-mid', 'sandbox', 'sbx_p65_back');
    RAISE EXCEPTION 'FAIL: downgrade back to the previous plan allowed';
  EXCEPTION WHEN SQLSTATE 'OM019' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_change_plan('p65-big', 'sandbox', 'sbx_p65_same');
    RAISE EXCEPTION 'FAIL: same plan accepted';
  EXCEPTION WHEN SQLSTATE 'OM016' THEN NULL;
  END;
END $$;
RESET ROLE;

-- Operations manager cannot change plans at all.
SELECT public.t65_as('26500000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$ BEGIN
  BEGIN
    PERFORM app.rpc_change_plan('p65-big', 'sandbox', 'sbx_p65_ops');
    RAISE EXCEPTION 'FAIL: non-admin changed the plan';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

SELECT ok(true, 'phase 6.5 catalog import / profile / plan downgrade checks passed');
SELECT * FROM finish();
ROLLBACK;
