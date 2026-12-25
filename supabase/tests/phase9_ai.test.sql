-- Phase 9 Part 1: ai_readonly privileges, tenant isolation and role scope of the six views, combo cost, credit
-- metering, Copilot storage, digests, forecast inputs and draft purchase orders, admin grants.
-- Same convention as phase 5a+: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` at the end.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, tier_rank, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, ai_credits_monthly, prices_minor) VALUES
  ('c9000000-0000-4000-8000-000000000001', 'p9-five', 'P9 Five', false, 1, 100, 5, 20, 5, 500, 5, '{"INR": 100000}'),
  ('c9000000-0000-4000-8000-000000000002', 'p9-free', 'P9 Unlimited', false, 2, 100, 5, 20, 5, 500, NULL, '{"INR": 200000}');
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode, onboarding_completed_at) VALUES
  ('19000000-0000-4000-8000-00000000000a', 'p9-test-a', 'P9 Test A', 'IN', 'INR', true, now()),
  ('19000000-0000-4000-8000-00000000000b', 'p9-test-b', 'P9 Test B', 'IN', 'INR', true, now());
INSERT INTO public.subscriptions (tenant_id, plan_id, status, billing_provider) VALUES
  ('19000000-0000-4000-8000-00000000000a', 'c9000000-0000-4000-8000-000000000001', 'active', 'sandbox'),
  ('19000000-0000-4000-8000-00000000000b', 'c9000000-0000-4000-8000-000000000002', 'active', 'sandbox');
INSERT INTO public.users (id, email) VALUES
  ('29000000-0000-4000-8000-000000000001', 'admin@p9.test'), ('29000000-0000-4000-8000-000000000002', 'ops@p9.test'),
  ('29000000-0000-4000-8000-000000000003', 'wh@p9.test'), ('29000000-0000-4000-8000-000000000004', 'rep@p9.test'),
  ('29000000-0000-4000-8000-000000000005', 'viewer@p9.test'), ('29000000-0000-4000-8000-000000000006', 'adminb@p9.test'),
  ('29000000-0000-4000-8000-000000000009', 'root@p9.test');
INSERT INTO public.platform_admins (user_id) VALUES ('29000000-0000-4000-8000-000000000009');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('19000000-0000-4000-8000-00000000000a', '29000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('19000000-0000-4000-8000-00000000000a', '29000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('19000000-0000-4000-8000-00000000000a', '29000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('19000000-0000-4000-8000-00000000000a', '29000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('19000000-0000-4000-8000-00000000000a', '29000000-0000-4000-8000-000000000005', 'viewer'),
  ('19000000-0000-4000-8000-00000000000b', '29000000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('39000000-0000-4000-8000-000000000001', '19000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('39000000-0000-4000-8000-00000000000b', '19000000-0000-4000-8000-00000000000b', 'WB', 'WH B');
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, is_bundle, track_inventory) VALUES
  ('49000000-0000-4000-8000-000000000001', '19000000-0000-4000-8000-00000000000a', 'P9-A', 'Item A', 40, 100, false, true),
  ('49000000-0000-4000-8000-000000000002', '19000000-0000-4000-8000-00000000000a', 'P9-B', 'Item B', 20, 50, false, true),
  ('49000000-0000-4000-8000-000000000003', '19000000-0000-4000-8000-00000000000a', 'P9-DEAD', 'Item Dead', 10, 50, false, true),
  ('49000000-0000-4000-8000-000000000011', '19000000-0000-4000-8000-00000000000a', 'P9-KIT', 'Combo', NULL, 140, true, false),
  ('49000000-0000-4000-8000-00000000000b', '19000000-0000-4000-8000-00000000000b', 'P9-X', 'Product X', 10, 20, false, true);
INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity) VALUES
  ('19000000-0000-4000-8000-00000000000a', '49000000-0000-4000-8000-000000000011', '49000000-0000-4000-8000-000000000001', 1),
  ('19000000-0000-4000-8000-00000000000a', '49000000-0000-4000-8000-000000000011', '49000000-0000-4000-8000-000000000002', 1);
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key) VALUES
  ('19000000-0000-4000-8000-00000000000a', '39000000-0000-4000-8000-000000000001', '49000000-0000-4000-8000-000000000001', 'available', 30, 0, 'opening', 'p9-open-1'),
  ('19000000-0000-4000-8000-00000000000a', '39000000-0000-4000-8000-000000000001', '49000000-0000-4000-8000-000000000002', 'available', 50, 0, 'opening', 'p9-open-2'),
  ('19000000-0000-4000-8000-00000000000a', '39000000-0000-4000-8000-000000000001', '49000000-0000-4000-8000-000000000003', 'available', 7, 0, 'opening', 'p9-open-3'),
  ('19000000-0000-4000-8000-00000000000a', '39000000-0000-4000-8000-000000000001', '49000000-0000-4000-8000-000000000001', 'available', -12, 0, 'sale', 'p9-sale-1'),
  ('19000000-0000-4000-8000-00000000000a', '39000000-0000-4000-8000-000000000001', '49000000-0000-4000-8000-000000000002', 'available', -2, 0, 'sale', 'p9-sale-2');
-- The ledger stamps created_at itself: age the opening rows.
SET LOCAL session_replication_role = replica;
UPDATE public.stock_ledger SET created_at = now() - interval '80 days' WHERE idempotency_key LIKE 'p9-open-%';
SET LOCAL session_replication_role = origin;
INSERT INTO public.orders (id, tenant_id, channel, currency, external_order_id, subtotal, grand_total, status, placed_at) VALUES
  ('59000000-0000-4000-8000-000000000001', '19000000-0000-4000-8000-00000000000a', 'shopify', 'INR', 'P9-1', 1000, 1000, 'delivered', now() - interval '2 days'),
  ('59000000-0000-4000-8000-000000000002', '19000000-0000-4000-8000-00000000000a', 'amazon', 'INR', 'P9-2', 280, 280, 'delivered', now() - interval '3 days'),
  ('59000000-0000-4000-8000-000000000003', '19000000-0000-4000-8000-00000000000a', 'amazon', 'INR', 'P9-3', 100, 100, 'return_rto', now() - interval '3 days'),
  ('59000000-0000-4000-8000-00000000000b', '19000000-0000-4000-8000-00000000000b', 'flipkart', 'INR', 'P9-B', 99, 99, 'delivered', now());
INSERT INTO public.order_items (tenant_id, order_id, line_no, product_id, sku, name, quantity, unit_price, taxable_value, line_total) VALUES
  ('19000000-0000-4000-8000-00000000000a', '59000000-0000-4000-8000-000000000001', 1, '49000000-0000-4000-8000-000000000001', 'P9-A', 'Item A', 10, 100, 1000, 1000),
  ('19000000-0000-4000-8000-00000000000a', '59000000-0000-4000-8000-000000000002', 1, '49000000-0000-4000-8000-000000000011', 'P9-KIT', 'Combo', 2, 140, 280, 280),
  ('19000000-0000-4000-8000-00000000000b', '59000000-0000-4000-8000-00000000000b', 1, '49000000-0000-4000-8000-00000000000b', 'P9-X', 'Product X', 1, 99, 99, 99);
INSERT INTO public.shipments (id, tenant_id, order_id, route, provider, awb, carrier, status) VALUES
  ('69000000-0000-4000-8000-000000000001', '19000000-0000-4000-8000-00000000000a', '59000000-0000-4000-8000-000000000001', 'marketplace', 'delhivery', 'P9AWB1', 'Delhivery', 'delivered'),
  ('69000000-0000-4000-8000-00000000000b', '19000000-0000-4000-8000-00000000000b', '59000000-0000-4000-8000-00000000000b', 'marketplace', 'delhivery', 'P9AWBB', 'Bravo', 'delivered');
INSERT INTO public.freight_reconciliation (tenant_id, shipment_id, currency, expected_amount, billed_amount, variance, quoted_weight_kg, billed_weight_kg, status, billed_at) VALUES
  ('19000000-0000-4000-8000-00000000000a', '69000000-0000-4000-8000-000000000001', 'INR', 100, 700, 600, 1, 5, 'open', now()),
  ('19000000-0000-4000-8000-00000000000b', '69000000-0000-4000-8000-00000000000b', 'INR', 50, 50, 0, 1, 1, 'open', now());
INSERT INTO public.b2b_accounts (id, tenant_id, name) VALUES
  ('a9000000-0000-4000-8000-000000000001', '19000000-0000-4000-8000-00000000000a', 'Late Payer'),
  ('a9000000-0000-4000-8000-00000000000b', '19000000-0000-4000-8000-00000000000b', 'Other Tenant Buyer');
INSERT INTO public.invoices (tenant_id, invoice_number, currency, invoice_type, status, b2b_account_id, subtotal, grand_total, issued_at, due_date, created_by) VALUES
  ('19000000-0000-4000-8000-00000000000a', 'P9-INV-1', 'INR', 'tax_invoice', 'issued', 'a9000000-0000-4000-8000-000000000001', 900, 900, now(), (now() AT TIME ZONE 'UTC')::date - 40, '29000000-0000-4000-8000-000000000001'),
  ('19000000-0000-4000-8000-00000000000a', 'P9-INV-2', 'INR', 'tax_invoice', 'issued', 'a9000000-0000-4000-8000-000000000001', 100, 100, now(), (now() AT TIME ZONE 'UTC')::date + 9, '29000000-0000-4000-8000-000000000004'),
  ('19000000-0000-4000-8000-00000000000b', 'P9-INV-B', 'INR', 'tax_invoice', 'issued', 'a9000000-0000-4000-8000-00000000000b', 5, 5, now(), (now() AT TIME ZONE 'UTC')::date - 5, NULL);
INSERT INTO public.quotations (tenant_id, quote_number, currency, status, subtotal, grand_total, expires_at, created_by) VALUES
  ('19000000-0000-4000-8000-00000000000a', 'P9-QT-1', 'INR', 'sent', 5000, 5000, now() + interval '2 days', '29000000-0000-4000-8000-000000000001'),
  ('19000000-0000-4000-8000-00000000000a', 'P9-QT-2', 'INR', 'draft', 10, 10, NULL, '29000000-0000-4000-8000-000000000004'),
  ('19000000-0000-4000-8000-00000000000b', 'P9-QT-B', 'INR', 'sent', 77, 77, now() + interval '2 days', NULL);
INSERT INTO public.suppliers (id, tenant_id, name, currency, lead_time_days) VALUES
  ('b9000000-0000-4000-8000-000000000001', '19000000-0000-4000-8000-00000000000a', 'Acme', 'INR', 9);
INSERT INTO public.supplier_products (tenant_id, supplier_id, product_id, supplier_sku, default_price, is_preferred) VALUES
  ('19000000-0000-4000-8000-00000000000a', 'b9000000-0000-4000-8000-000000000001', '49000000-0000-4000-8000-000000000001', 'AC-1', 38, true);

GRANT app_login, ai_readonly, ai_login TO postgres;
CREATE FUNCTION public.t9_as(p_user uuid, p_tenant uuid DEFAULT '19000000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM set_config('app.platform_sig', '', true), set_config('app.ctx_sig', '', true);
  PERFORM app.set_request_context(p_user, p_tenant);
END $$;
-- Runs one query as a database role on behalf of a user; the last digit of the user id picks the user.
CREATE FUNCTION public.t9_run(p_role text, p_user integer, p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v text;
BEGIN
  PERFORM public.t9_as(('29000000-0000-4000-8000-00000000000' || p_user)::uuid,
    CASE p_user WHEN 6 THEN '19000000-0000-4000-8000-00000000000b' ELSE '19000000-0000-4000-8000-00000000000a' END::uuid);
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  EXECUTE p_sql INTO v;
  RESET ROLE;
  RETURN v;
END $$;
CREATE FUNCTION public.t9_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
CREATE FUNCTION public.t9_fails(p_role text, p_user integer, p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_state text; v_detail text; v_msg text;
BEGIN
  BEGIN
    PERFORM public.t9_run(p_role, p_user, p_sql);
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_detail = PG_EXCEPTION_DETAIL, v_msg = MESSAGE_TEXT;
  END;
  IF v_state IS DISTINCT FROM p_state OR (p_detail IS NOT NULL AND v_detail IS DISTINCT FROM p_detail) THEN
    RAISE EXCEPTION 'FAIL: % (wanted % %, got % % %)', p_what, p_state, p_detail, v_state, v_detail, v_msg;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. ai_readonly: nothing but SELECT on six views
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v text;
  v_views constant text[] := ARRAY['v_sku_profitability', 'v_channel_rto_metrics', 'v_inventory_velocity', 'v_b2b_receivables_aging', 'v_freight_variances', 'v_crm_quote_funnel'];
BEGIN
  -- Exactly the six views are readable, in any schema.
  SELECT string_agg(n.nspname || '.' || c.relname, ',' ORDER BY c.relname) INTO v FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\_%'
    AND has_schema_privilege('ai_readonly', n.oid, 'USAGE') AND has_any_column_privilege('ai_readonly', c.oid, 'SELECT')
    AND NOT (n.nspname = 'public' AND c.relname = ANY (v_views)) AND NOT (n.nspname = 'extensions');
  PERFORM public.t9_is(v, NULL, 'ai_readonly can read more than the six views');
  SELECT string_agg(c.relname, ',') INTO v FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
    AND (has_table_privilege('ai_readonly', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') OR has_table_privilege('ai_login', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,SELECT'))
    -- pg_cron grants PUBLIC on its tables and only its owner could change that: unreachable without USAGE on the schema.
    AND (n.nspname <> 'cron' OR has_schema_privilege('ai_readonly', n.oid, 'USAGE') OR has_schema_privilege('ai_login', n.oid, 'USAGE'))
    AND n.nspname <> 'extensions' AND c.relname <> '__tcache__'; -- pgTAP's own temp table
  PERFORM public.t9_is(v, NULL, 'ai roles have table privileges');
  -- No rpc_* (write) function may be executed.
  SELECT string_agg(p.proname, ',') INTO v FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'app' AND p.prorettype <> 'trigger'::regtype AND (p.proname LIKE 'rpc\_%' OR p.proname LIKE 'notify\_%' OR p.proname LIKE '%audit%') AND has_function_privilege('ai_readonly', p.oid, 'EXECUTE');
  PERFORM public.t9_is(v, NULL, 'ai_readonly can execute write functions');

  FOREACH v IN ARRAY ARRAY['products', 'orders', 'order_items', 'invoices', 'quotations', 'users', 'courier_connections', 'channel_credentials', 'audit_logs', 'stock_ledger', 'tenants', 'ai_messages', 'ai_usage_logs', 'suppliers'] LOOP
    IF to_regclass('public.' || v) IS NOT NULL THEN
      PERFORM public.t9_fails('ai_readonly', 1, format('SELECT count(*) FROM public.%I', v), '42501', 'select from ' || v);
    END IF;
  END LOOP;
  PERFORM public.t9_fails('ai_readonly', 1, 'SELECT count(*) FROM auth.users', '42501', 'select from auth.users');
  FOREACH v IN ARRAY v_views LOOP
    -- Joined / grouped views are not updatable at all, which Postgres reports before it checks privileges.
    PERFORM public.t9_fails('ai_readonly', 1, format('DELETE FROM public.%I', v), '55000', 'delete from ' || v);
  END LOOP;
  PERFORM public.t9_fails('ai_readonly', 1, $q$INSERT INTO public.products (tenant_id, sku, name) VALUES ('19000000-0000-4000-8000-00000000000a', 'x', 'x')$q$, '42501', 'insert');
  PERFORM public.t9_fails('ai_readonly', 1, 'UPDATE public.products SET cost_price = 0', '42501', 'update');
  PERFORM public.t9_fails('ai_readonly', 1, 'DELETE FROM public.products', '42501', 'delete');
  PERFORM public.t9_fails('ai_readonly', 1, 'DROP TABLE public.products', '42501', 'drop table');
  PERFORM public.t9_fails('ai_readonly', 1, 'DROP VIEW public.v_sku_profitability', '42501', 'drop view');
  PERFORM public.t9_fails('ai_readonly', 1, 'CREATE TABLE public.t9_x (a int)', '42501', 'create table');
  PERFORM public.t9_fails('ai_readonly', 1, 'TRUNCATE public.orders', '42501', 'truncate');
  PERFORM public.t9_fails('ai_readonly', 1, $q$SELECT app.rpc_ai_credit_reserve('copilot', 1, 'abcdefgh1', '{}')$q$, '42501', 'rpc');

  SELECT rolsuper::text || rolbypassrls::text || rolcreaterole::text INTO v FROM pg_roles WHERE rolname = 'ai_login';
  PERFORM public.t9_is(v, 'falsefalsefalse', 'ai_login attributes');
  SELECT string_agg(s, ',' ORDER BY s) INTO v FROM pg_roles r, unnest(r.rolconfig) s WHERE r.rolname = 'ai_login' AND (s LIKE 'default_transaction_read_only%' OR s LIKE 'statement_timeout%');
  PERFORM public.t9_is(v, 'default_transaction_read_only=on,statement_timeout=5s', 'ai_login defaults');
END $$;

-- ---------------------------------------------------------------------------
-- 2. Role -> view matrix and tenant isolation
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_view text;
  v_role record;
  v_n text;
BEGIN
  FOR v_role IN SELECT * FROM (VALUES
      (1, ARRAY['v_sku_profitability', 'v_channel_rto_metrics', 'v_inventory_velocity', 'v_b2b_receivables_aging', 'v_freight_variances', 'v_crm_quote_funnel']),
      (2, ARRAY['v_sku_profitability', 'v_channel_rto_metrics', 'v_inventory_velocity', 'v_b2b_receivables_aging', 'v_freight_variances', 'v_crm_quote_funnel']),
      (3, ARRAY['v_channel_rto_metrics', 'v_inventory_velocity']),
      (4, ARRAY['v_b2b_receivables_aging', 'v_crm_quote_funnel']),
      (5, ARRAY['v_channel_rto_metrics', 'v_inventory_velocity'])) AS t (who, allowed) LOOP
    FOREACH v_view IN ARRAY ARRAY['v_sku_profitability', 'v_channel_rto_metrics', 'v_inventory_velocity', 'v_b2b_receivables_aging', 'v_freight_variances', 'v_crm_quote_funnel'] LOOP
      -- Every view holds rows for tenant A, so an empty result can only come from the role rule.
      v_n := public.t9_run('ai_readonly', v_role.who, format('SELECT count(*) FROM public.%I', v_view));
      IF (v_n <> '0') IS DISTINCT FROM (v_view = ANY (v_role.allowed)) THEN
        RAISE EXCEPTION 'FAIL: user % sees % rows in %', v_role.who, v_n, v_view;
      END IF;
      IF v_view = ANY (v_role.allowed) THEN
        PERFORM public.t9_run('ai_readonly', v_role.who, format('SELECT app.ai_assert_views(ARRAY[%L])', v_view));
      ELSE
        PERFORM public.t9_fails('ai_readonly', v_role.who, format('SELECT app.ai_assert_views(ARRAY[%L])', v_view), 'OM094', 'assert ' || v_view, v_view);
      END IF;
      PERFORM public.t9_is(public.t9_run('ai_readonly', v_role.who, format($q$SELECT count(*) FROM public.%I WHERE tenant_id <> '19000000-0000-4000-8000-00000000000a'$q$, v_view)), '0', 'foreign rows in ' || v_view);
    END LOOP;
  END LOOP;
  FOREACH v_view IN ARRAY ARRAY['v_sku_profitability', 'v_channel_rto_metrics', 'v_b2b_receivables_aging', 'v_freight_variances', 'v_crm_quote_funnel'] LOOP
    PERFORM public.t9_is(public.t9_run('ai_readonly', 6, format('SELECT count(*) FROM public.%I', v_view)), '1', 'tenant B rows in ' || v_view);
  END LOOP;
  PERFORM public.t9_fails('ai_readonly', 1, $q$SELECT app.ai_assert_views(ARRAY['products'])$q$, 'OM094', 'unknown view');
  PERFORM public.t9_fails('ai_readonly', 1, $q$SELECT app.ai_assert_views('{}')$q$, 'OM094', 'no view');
  -- Reps read only their own invoices and quotes.
  PERFORM public.t9_is(public.t9_run('ai_readonly', 4, 'SELECT string_agg(invoice_number, '','') FROM public.v_b2b_receivables_aging'), 'P9-INV-2', 'rep receivables');
  PERFORM public.t9_is(public.t9_run('ai_readonly', 4, 'SELECT string_agg(status, '','') FROM public.v_crm_quote_funnel'), 'draft', 'rep quotes');
END $$;

-- No context, no rows.
DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
SELECT set_config('app.ctx_sig', '', true);
SET LOCAL ROLE ai_readonly;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.v_sku_profitability) OR EXISTS (SELECT 1 FROM public.v_inventory_velocity) OR EXISTS (SELECT 1 FROM public.v_crm_quote_funnel) THEN
    RAISE EXCEPTION 'FAIL: rows without a tenant context';
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- 3. View figures: combos, weighted cost, billed freight, velocity
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  q constant text := 'SELECT concat_ws(''|'', trim_scale(cost_price), trim_scale(units_sold_30d), trim_scale(revenue_30d), trim_scale(freight_30d), trim_scale(net_profit_30d)) FROM public.v_sku_profitability WHERE sku = ';
BEGIN
  PERFORM public.t9_is(public.t9_run('ai_readonly', 1, q || '''P9-A'''), '40|10|1000|700|-100', 'P9-A profitability uses the billed freight');
  PERFORM public.t9_is(public.t9_run('ai_readonly', 1, q || '''P9-KIT'''), '60|2|280|0|160', 'combo cost is the sum of its components');
  PERFORM public.t9_is(public.t9_run('ai_readonly', 1, 'SELECT concat_ws(''|'', trim_scale(units_sold_30d), trim_scale(available_qty), trim_scale(days_of_cover)) FROM public.v_inventory_velocity WHERE sku = ''P9-A'''), '12|18|45', 'velocity');
  PERFORM public.t9_is(public.t9_run('ai_readonly', 1, 'SELECT count(*) FROM public.v_inventory_velocity WHERE sku = ''P9-KIT'''), '0', 'combos hold no stock');
  PERFORM public.t9_is(public.t9_run('ai_readonly', 1, 'SELECT carrier || ''|'' || trim_scale(variance_pct) FROM public.v_freight_variances'), 'Delhivery|600', 'freight variance');
  PERFORM public.t9_is(public.t9_run('ai_readonly', 1, 'SELECT rto_count || ''|'' || order_count FROM public.v_channel_rto_metrics WHERE channel = ''amazon'''), '1|2', 'rto');
  PERFORM public.t9_is(public.t9_run('ai_readonly', 1, 'SELECT aging_bucket FROM public.v_b2b_receivables_aging WHERE invoice_number = ''P9-INV-1'''), '31-60', 'aging bucket');
END $$;

-- ---------------------------------------------------------------------------
-- 4. Credits: reserve, settle, refund, exhaustion, idempotency
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_id uuid;
  v_id2 uuid;
  r constant text := 'SELECT app.rpc_ai_credit_reserve(%L, %s, %L, ''{}'')->>%L';
BEGIN
  v_id := public.t9_run('app_runtime', 1, format(r, 'bill_ocr', 3, 'p9-key-0001', 'usage_id'))::uuid;
  PERFORM public.t9_is((SELECT credits_remaining::text FROM public.ai_credit_balances WHERE tenant_id = '19000000-0000-4000-8000-00000000000a'), '2', 'reservation reduces the balance');
  PERFORM public.t9_fails('app_runtime', 1, format(r, 'bill_ocr', 3, 'p9-key-0001', 'usage_id'), 'OM003', 'same key while running');
  PERFORM public.t9_fails('app_runtime', 1, format(r, 'bill_ocr', 3, 'p9-key-0002', 'usage_id'), 'OM090', 'more than what is left', 'ai_credits');
  -- The lock is per workspace: it is held now, by this transaction.
  IF NOT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
                 AND ((classid::bigint << 32) | objid::bigint) = hashtextextended('ai_credits:19000000-0000-4000-8000-00000000000a', 0)) THEN
    RAISE EXCEPTION 'FAIL: reservation does not hold the workspace credit lock';
  END IF;

  -- Provider failure: everything comes back and the same key may be tried again.
  PERFORM public.t9_fails('app_runtime', 2, format('SELECT app.rpc_ai_credit_settle(%L, ''{"ok": true}'')', v_id), 'OM002', 'someone else''s reservation');
  PERFORM public.t9_is(public.t9_run('app_runtime', 1, format('SELECT app.rpc_ai_credit_settle(%L, ''{"ok": false, "error_code": "unavailable"}'')->>''remaining''', v_id)), '5', 'refund');
  PERFORM public.t9_is((SELECT status || credits_used || error_code FROM public.ai_usage_logs WHERE id = v_id), 'refunded0unavailable', 'refund row');
  PERFORM public.t9_is(public.t9_run('app_runtime', 1, format('SELECT app.rpc_ai_credit_settle(%L, ''{"ok": true}'')->>''status''', v_id)), 'refunded', 'a refund is final');
  v_id2 := public.t9_run('app_runtime', 1, format(r, 'bill_ocr', 3, 'p9-key-0001', 'usage_id'))::uuid;
  PERFORM public.t9_run('app_runtime', 1, format('SELECT app.rpc_ai_credit_settle(%L, ''{"ok": true, "provider": "sandbox", "model": "m", "sandbox": true, "input_tokens": 10, "output_tokens": 5}'')', v_id2));
  PERFORM public.t9_fails('app_runtime', 1, format(r, 'bill_ocr', 3, 'p9-key-0001', 'usage_id'), 'OM003', 'same key after success');

  -- Everyone may ask; only managers may use the cost features.
  PERFORM public.t9_run('app_runtime', 5, format(r, 'copilot', 1, 'p9-key-0010', 'usage_id'));
  PERFORM public.t9_fails('app_runtime', 4, format(r, 'forecast', 1, 'p9-key-0011', 'usage_id'), '42501', 'rep forecast');
  PERFORM public.t9_fails('app_runtime', 3, format(r, 'bill_ocr', 1, 'p9-key-0012', 'usage_id'), '42501', 'warehouse OCR');
  PERFORM public.t9_fails('app_runtime', 1, format(r, 'anything', 1, 'p9-key-0013', 'usage_id'), '42501', 'unknown feature');
  PERFORM public.t9_fails('app_runtime', 1, format(r, 'copilot', 0, 'p9-key-0014', 'usage_id'), '22023', 'free request', 'credits');
  PERFORM public.t9_run('app_runtime', 3, format(r, 'copilot', 1, 'p9-key-0015', 'usage_id'));
  PERFORM public.t9_fails('app_runtime', 3, format(r, 'copilot', 1, 'p9-key-0016', 'usage_id'), 'OM090', 'balance is zero', 'ai_credits');

  -- A crashed request gives its credit back after 15 minutes.
  UPDATE public.ai_usage_logs SET created_at = now() - interval '16 minutes' WHERE request_key = 'p9-key-0015';
  PERFORM public.t9_run('app_runtime', 3, format(r, 'copilot', 1, 'p9-key-0016', 'usage_id'));
  PERFORM public.t9_is((SELECT status || error_code FROM public.ai_usage_logs WHERE request_key = 'p9-key-0015'), 'refundedabandoned', 'sweep');

  -- Unlimited plan.
  PERFORM public.t9_is(public.t9_run('app_runtime', 6, format(r, 'forecast', 100, 'p9-key-0020', 'unlimited')), 'true', 'unlimited plan');
  -- Direct writes and foreign rows.
  PERFORM public.t9_fails('app_runtime', 1, 'UPDATE public.ai_credit_balances SET credits_remaining = 999', '42501', 'direct balance write');
  PERFORM public.t9_fails('app_runtime', 1, 'DELETE FROM public.ai_usage_logs', '42501', 'direct log delete');
  PERFORM public.t9_is(public.t9_run('app_runtime', 1, 'SELECT count(*) FROM public.ai_usage_logs WHERE tenant_id <> ''19000000-0000-4000-8000-00000000000a'''), '0', 'foreign usage');
  PERFORM public.t9_is(public.t9_run('app_runtime', 5, 'SELECT count(*) FROM public.ai_usage_logs'), '1', 'viewer sees only their own usage');
  PERFORM public.t9_is(public.t9_run('app_runtime', 2, 'SELECT app.rpc_ai_usage_overview(30)->''balance''->>''used'''), '5', 'overview');
  PERFORM public.t9_fails('app_runtime', 5, 'SELECT app.rpc_ai_usage_overview(30)', '42501', 'viewer overview');
END $$;

-- Repeated failures are capped even though each one is refunded.
DO $$
BEGIN
  INSERT INTO public.ai_usage_logs (tenant_id, user_id, feature, credits_used, status, error_code)
  SELECT '19000000-0000-4000-8000-00000000000b', '29000000-0000-4000-8000-000000000006', 'copilot', 0, 'refunded', 'unavailable' FROM generate_series(1, 30);
  PERFORM public.t9_fails('app_runtime', 6, $q$SELECT app.rpc_ai_credit_reserve('copilot', 1, 'p9-key-0021', '{}')$q$, 'OM093', 'failure cap', 'too_many_failures');
  INSERT INTO public.feature_flags (tenant_id, flag_key, enabled) VALUES ('19000000-0000-4000-8000-00000000000b', 'ai', false);
  PERFORM public.t9_fails('app_runtime', 6, $q$SELECT app.rpc_ai_credit_reserve('copilot', 1, 'p9-key-0022', '{}')$q$, 'OM054', 'feature off', 'ai');
END $$;

-- ---------------------------------------------------------------------------
-- 5. /admin: grant and telemetry
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v jsonb;
BEGIN
  PERFORM public.t9_fails('app_runtime', 1, $q$SELECT app.rpc_admin_ai_credit_grant('19000000-0000-4000-8000-00000000000a', 10, 'because I can', 'p9-grant-0001')$q$, '42501', 'tenant admin grants credits');
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM set_config('app.ctx_sig', '', true);
  PERFORM app.set_platform_context('29000000-0000-4000-8000-000000000009', 'd9000000-0000-4000-8000-000000000001');
  v := app.rpc_admin_ai_credit_grant('19000000-0000-4000-8000-00000000000a', 10, 'goodwill for outage', 'p9-grant-0002');
  PERFORM public.t9_is(concat_ws('|', v->>'bonus', v->>'used', v->>'remaining'), '10|5|10', 'grant');
  PERFORM public.t9_is((SELECT concat_ws('|', actor_user_id, metadata->>'reason') FROM public.audit_logs WHERE action = 'admin.ai_credits_granted' AND tenant_id = '19000000-0000-4000-8000-00000000000a'),
    '29000000-0000-4000-8000-000000000009|goodwill for outage', 'grant audit');
  SELECT x INTO v FROM jsonb_array_elements(app.rpc_admin_usage(100, 0)->'rows') x WHERE x->>'id' = '19000000-0000-4000-8000-00000000000a';
  PERFORM public.t9_is(concat_ws('|', v->>'ai_credits', v->>'ai_limit', v->>'ai_bonus', v->>'ai_tokens', v->>'ai_refunded'), '5|5|10|15|2', 'platform usage');
END $$;

-- ---------------------------------------------------------------------------
-- 6. Copilot storage: private, tenant-guarded, follows the role
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v jsonb;
  p constant text := '{"request_key": "p9-msg-0001", "question": "Profit?", "answer": "See rows.", "sql": "select 1", "views": ["v_sku_profitability"], "result": {"columns": [], "rows": [], "truncated": false}}';
BEGIN
  v := public.t9_run('app_runtime', 1, format('SELECT app.rpc_ai_message_save(%L)', p))::jsonb;
  PERFORM public.t9_is(public.t9_run('app_runtime', 1, 'SELECT count(*) FROM public.ai_messages'), '2', 'own messages');
  PERFORM public.t9_is(public.t9_run('app_runtime', 2, 'SELECT count(*) FROM public.ai_messages'), '0', 'a colleague''s messages');
  PERFORM public.t9_is(public.t9_run('app_runtime', 6, 'SELECT count(*) FROM public.ai_conversations'), '0', 'another tenant''s conversations');
  PERFORM public.t9_fails('app_runtime', 2, format('SELECT app.rpc_ai_message_save(%L)', p::jsonb || jsonb_build_object('conversation_id', v->>'conversation_id')), 'OM002', 'append to a colleague''s conversation');
  PERFORM public.t9_fails('app_runtime', 6, format('SELECT app.rpc_ai_message_save(%L)', p::jsonb || jsonb_build_object('conversation_id', v->>'conversation_id')), 'OM002', 'append across tenants');
  PERFORM public.t9_fails('app_runtime', 5, format('SELECT app.rpc_ai_message_save(%L)', p), 'OM094', 'store a forbidden view');
  -- Demotion hides answers built on views the role no longer has.
  UPDATE public.tenant_memberships SET role = 'viewer' WHERE user_id = '29000000-0000-4000-8000-000000000002';
  PERFORM public.t9_is(public.t9_run('app_runtime', 2, 'SELECT app.current_role()'), 'viewer', 'demoted');
  UPDATE public.ai_conversations SET user_id = '29000000-0000-4000-8000-000000000002' WHERE id = (v->>'conversation_id')::uuid;
  PERFORM public.t9_is(public.t9_run('app_runtime', 2, 'SELECT count(*) FROM public.ai_messages WHERE result IS NOT NULL'), '0', 'old answers after demotion');
  UPDATE public.tenant_memberships SET role = 'operations_manager' WHERE user_id = '29000000-0000-4000-8000-000000000002';
  PERFORM public.t9_is(public.t9_run('app_runtime', 2, 'SELECT count(*) FROM public.ai_messages WHERE result IS NOT NULL'), '1', 'answers with the role back');
  PERFORM public.t9_run('app_runtime', 2, format('SELECT app.rpc_ai_conversation_delete(%L)', v->>'conversation_id'));
  PERFORM public.t9_is(public.t9_run('app_runtime', 2, 'SELECT count(*) FROM public.ai_messages'), '0', 'deleted conversation');
  -- The guard trigger rejects a cross-tenant parent for every writer.
  BEGIN
    INSERT INTO public.ai_messages (tenant_id, conversation_id, role, content) VALUES ('19000000-0000-4000-8000-00000000000b', (v->>'conversation_id')::uuid, 'user', 'x');
    RAISE EXCEPTION 'FAIL: message attached to another tenant''s conversation';
  EXCEPTION WHEN foreign_key_violation OR insufficient_privilege OR check_violation OR no_data_found THEN NULL;
  END;
END $$;

-- ---------------------------------------------------------------------------
-- 7. Digest: findings, cache, parity with the view, narration guard
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v jsonb;
  s jsonb;
  f jsonb;
  t text;
BEGIN
  PERFORM public.t9_fails('app_runtime', 5, 'SELECT app.rpc_ai_digest_build(''daily'', false, false)', '42501', 'viewer digest');
  v := public.t9_run('app_runtime', 1, 'SELECT app.rpc_ai_digest_build(''daily'', false, true)')::jsonb;
  SELECT d.summary INTO s FROM public.ai_insights_digests d WHERE d.id = (v->>'digest_id')::uuid;
  SELECT string_agg(x->>'type', ',' ORDER BY x->>'type') INTO t FROM jsonb_array_elements(s->'findings') x;
  PERFORM public.t9_is(t, 'dead_stock,expiring_quotes,negative_margin,overdue_b2b', 'finding types');
  SELECT x INTO f FROM jsonb_array_elements(s->'findings') x WHERE x->>'type' = 'negative_margin';
  PERFORM public.t9_is(f->'items'->0->>'label', 'P9-A', 'losing SKU');
  PERFORM public.t9_is(((f->'items'->0->>'value')::numeric)::numeric(20, 2)::text,
    public.t9_run('ai_readonly', 1, 'SELECT net_profit_30d::numeric(20, 2) FROM public.v_sku_profitability WHERE sku = ''P9-A'''), 'detector and view agree');
  PERFORM public.t9_is(f->>'count', public.t9_run('ai_readonly', 1, 'SELECT count(*) FROM public.v_sku_profitability WHERE net_profit_30d < 0'), 'detector and view count');
  SELECT x INTO f FROM jsonb_array_elements(s->'findings') x WHERE x->>'type' = 'overdue_b2b';
  PERFORM public.t9_is(f->>'total', '900.00', 'overdue total');
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(s->'findings') x, LATERAL (SELECT x->>'link' AS l UNION ALL SELECT i->>'link' FROM jsonb_array_elements(x->'items') i) k
             WHERE k.l !~ '^/(catalog|logistics/ndr|reconciliation/freight|b2b|crm|quotations|procurement)([?][A-Za-z]+=[A-Za-z0-9-]+)?$') THEN
    RAISE EXCEPTION 'FAIL: unsafe or unknown deep link in %', s;
  END IF;
  PERFORM public.t9_is((SELECT count(*)::text FROM public.notifications WHERE tenant_id = '19000000-0000-4000-8000-00000000000a' AND event_type = 'ai.digest_ready'), '1', 'digest alert');
  PERFORM public.t9_is((SELECT deep_link FROM public.notifications WHERE tenant_id = '19000000-0000-4000-8000-00000000000a' AND event_type = 'ai.digest_ready'), '/ai/digests', 'digest alert link');
  PERFORM public.t9_run('app_runtime', 1, 'SELECT app.rpc_ai_digest_build(''weekly'', false, true)');
  PERFORM public.t9_is((SELECT deep_link FROM public.notifications WHERE tenant_id = '19000000-0000-4000-8000-00000000000a' AND event_type = 'ai.digest_ready' AND payload->>'kind' = 'weekly'), '/ai/digests?kind=weekly', 'weekly digest alert link');
  PERFORM public.t9_is(app.notify_list_link('ai.digest_ready', NULL), '/ai/digests', 'digest list link');
  DELETE FROM public.ai_insights_digests WHERE kind = 'weekly';

  PERFORM public.t9_is(public.t9_run('app_runtime', 2, 'SELECT app.rpc_ai_digest_build(''daily'', false, false)->>''cached'''), 'true', 'cache');
  PERFORM public.t9_fails('app_runtime', 1, format('SELECT app.rpc_ai_digest_narrate(%L, now() - interval ''1 day'', ''{"narrative": "x"}'')', v->>'digest_id'), 'OM041', 'stale narration');
  PERFORM public.t9_fails('app_runtime', 6, format('SELECT app.rpc_ai_digest_narrate(%L, now(), ''{"narrative": "x"}'')', v->>'digest_id'), 'OM041', 'narrate across tenants');
  PERFORM public.t9_run('app_runtime', 1, format('SELECT app.rpc_ai_digest_narrate(%L, (SELECT updated_at FROM public.ai_insights_digests WHERE id = %1$L), ''{"narrative": "Look at P9-A."}'')', v->>'digest_id'));
  PERFORM public.t9_is(public.t9_run('app_runtime', 1, 'SELECT source || narrative FROM public.ai_insights_digests'), 'aiLook at P9-A.', 'narrated');
  PERFORM public.t9_is(public.t9_run('app_runtime', 1, 'SELECT app.rpc_ai_digest_build(''daily'', true, false)->>''cached'''), 'false', 'refresh');
  PERFORM public.t9_is(public.t9_run('app_runtime', 1, 'SELECT source || coalesce(narrative, ''-'') FROM public.ai_insights_digests'), 'deterministic-', 'refresh drops old wording');
  PERFORM public.t9_is(public.t9_run('app_runtime', 5, 'SELECT count(*) FROM public.ai_insights_digests'), '0', 'viewer digests');
  PERFORM public.t9_fails('app_runtime', 1, 'SELECT app.ai_digest_due(5)', '42501', 'cron function from the app');
END $$;

-- The cron path as sync_worker, with no user context: digest, notification and system audit row in one go.
GRANT sync_worker TO postgres;
DELETE FROM public.ai_insights_digests WHERE kind = 'daily';
SELECT set_config('app.ctx_sig', '', true), set_config('app.platform_sig', '', true);
SET LOCAL ROLE sync_worker;
SELECT set_config('t9.due', app.ai_digest_due(100)::text, true);
RESET ROLE;
DO $$
DECLARE
  r jsonb := current_setting('t9.due')::jsonb;
BEGIN
  PERFORM public.t9_is(r->>'failed', '0', 'scheduled digests failed');
  PERFORM public.t9_is((SELECT source || (findings_count > 0)::text FROM public.ai_insights_digests
    WHERE tenant_id = '19000000-0000-4000-8000-00000000000a' AND kind = 'daily'), 'deterministictrue', 'scheduled digest');
  PERFORM public.t9_is((SELECT count(*)::text FROM public.audit_logs
    WHERE tenant_id = '19000000-0000-4000-8000-00000000000a' AND action = 'ai.digest_scheduled' AND actor_type = 'system'), '1', 'scheduled digest audit row');
END $$;

-- ---------------------------------------------------------------------------
-- 8. Forecast inputs and draft purchase orders
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v jsonb;
  i jsonb;
  v_run uuid;
  v_po jsonb;
  s constant text := '{"horizon_days": 30, "result": {"items": [{"product_id": "%s"}]}}';
  o constant text := '{"supplier_id": "b9000000-0000-4000-8000-000000000001", "warehouse_id": "39000000-0000-4000-8000-000000000001", "currency": "INR", "shipping_total": "0", "lines": [{"product_id": "%s", "quantity": "%s", "unit_price": "38", "tax_rate": "0"}]}';
BEGIN
  v := public.t9_run('app_runtime', 2, 'SELECT app.rpc_ai_forecast_inputs(''{"horizon_days": 30}'')')::jsonb;
  SELECT x INTO i FROM jsonb_array_elements(v->'items') x WHERE x->>'sku' = 'P9-A';
  PERFORM public.t9_is(concat_ws('|', trim_scale((i->>'sold_30d')::numeric), trim_scale((i->>'combo_30d')::numeric), trim_scale((i->>'available')::numeric), i->>'supplier_sku', i->>'lead_time_days', trim_scale((i->>'supplier_price')::numeric)),
    '12|2|18|AC-1|9|38', 'component demand includes combos');
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v->'items') x WHERE x->>'sku' IN ('P9-KIT', 'P9-X')) THEN RAISE EXCEPTION 'FAIL: combo or foreign SKU forecast'; END IF;
  PERFORM public.t9_fails('app_runtime', 4, 'SELECT app.rpc_ai_forecast_inputs(''{"horizon_days": 30}'')', '42501', 'rep forecast inputs');

  PERFORM public.t9_fails('app_runtime', 1, format('SELECT app.rpc_ai_forecast_save(%L)', format(s, '49000000-0000-4000-8000-000000000011')), '22023', 'forecast a combo', 'items');
  PERFORM public.t9_fails('app_runtime', 1, format('SELECT app.rpc_ai_forecast_save(%L)', format(s, '49000000-0000-4000-8000-00000000000b')), '22023', 'forecast a foreign SKU', 'items');
  v_run := public.t9_run('app_runtime', 1, format('SELECT app.rpc_ai_forecast_save(%L)', format(s, '49000000-0000-4000-8000-000000000001')))::uuid;

  v_po := public.t9_run('app_runtime', 1, format('SELECT app.rpc_ai_forecast_draft_po(%L, %L, ''p9-po-key-1'')', v_run, format(o, '49000000-0000-4000-8000-000000000001', 24)))::jsonb;
  PERFORM public.t9_is(v_po->>'status', 'draft', 'forecast PO status');
  PERFORM public.t9_is((SELECT concat_ws('|', po.status, po.sent_at IS NULL, trim_scale(po.total)) FROM public.purchase_orders po WHERE po.id = (v_po->>'purchase_order_id')::uuid), 'draft|t|912', 'stored PO is an unsent draft');
  PERFORM public.t9_is((SELECT draft_po_ids[1]::text FROM public.ai_forecast_runs WHERE id = v_run), v_po->>'purchase_order_id', 'run links its PO');
  PERFORM public.t9_is(public.t9_run('app_runtime', 1, format('SELECT app.rpc_ai_forecast_draft_po(%L, %L, ''p9-po-key-1'')->>''replayed''', v_run, format(o, '49000000-0000-4000-8000-000000000001', 24))), 'true', 'replay');
  PERFORM public.t9_is((SELECT count(*)::text FROM public.purchase_orders WHERE tenant_id = '19000000-0000-4000-8000-00000000000a'), '1', 'one PO after a replay');
  PERFORM public.t9_fails('app_runtime', 1, format('SELECT app.rpc_ai_forecast_draft_po(%L, %L, ''p9-po-key-2'')', v_run, format(o, '49000000-0000-4000-8000-000000000002', 1)), '22023', 'SKU outside the run', 'lines');
  PERFORM public.t9_fails('app_runtime', 6, format('SELECT app.rpc_ai_forecast_draft_po(%L, %L, ''p9-po-key-3'')', v_run, format(o, '49000000-0000-4000-8000-000000000001', 1)), 'OM002', 'another tenant''s run');
  PERFORM public.t9_fails('app_runtime', 3, format('SELECT app.rpc_ai_forecast_draft_po(%L, %L, ''p9-po-key-4'')', v_run, format(o, '49000000-0000-4000-8000-000000000001', 1)), '42501', 'warehouse PO');
  PERFORM public.t9_is(public.t9_run('app_runtime', 4, 'SELECT count(*) FROM public.ai_forecast_runs'), '0', 'rep reads forecasts');
END $$;

-- ---------------------------------------------------------------------------
-- 9. FORCE RLS on every AI table
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relrowsecurity AND c.relforcerowsecurity
      AND c.relname IN ('ai_conversations', 'ai_messages', 'ai_insights_digests', 'ai_forecast_runs', 'ai_credit_balances', 'ai_usage_logs')) <> 6 THEN
    RAISE EXCEPTION 'FAIL: RLS is not forced on every AI table';
  END IF;
END $$;

SELECT ok(true, 'phase 9 analytics role, credits, copilot storage, digests and forecasts');
SELECT * FROM finish();
ROLLBACK;
