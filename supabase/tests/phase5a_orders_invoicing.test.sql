-- Phase 5A: orders, POS, B2B credit, invoices / credit notes / payments, numbering, FX, returns,
-- lost-in-transit, marketplace order + document ingestion, RBAC denials and tenant isolation.
-- Convention (rls_smoke / phase4): each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` at the end.
-- Role switches: as the migration owner we clear the one-shot context claim (test-only) so one
-- transaction can act as several members and keep the rows each step created.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels,
                          max_monthly_orders, max_pos_registers)
VALUES ('c5000000-0000-4000-8000-000000000001', 'p5a-test', 'P5A Test', false, 50, 5, 20, 3, 500, 2);

INSERT INTO public.tenants (id, slug, name, country_code, base_currency) VALUES
  ('15000000-0000-4000-8000-00000000000a', 'p5a-test-a', 'P5A Test A', 'IN', 'INR'),
  ('15000000-0000-4000-8000-00000000000b', 'p5a-test-b', 'P5A Test B', 'IN', 'INR');
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('15000000-0000-4000-8000-00000000000a', 'c5000000-0000-4000-8000-000000000001', 'active'),
  ('15000000-0000-4000-8000-00000000000b', 'c5000000-0000-4000-8000-000000000001', 'active');

INSERT INTO public.users (id, email) VALUES
  ('25000000-0000-4000-8000-000000000001', 'admin@p5a.test'),
  ('25000000-0000-4000-8000-000000000002', 'ops@p5a.test'),
  ('25000000-0000-4000-8000-000000000003', 'wh@p5a.test'),
  ('25000000-0000-4000-8000-000000000004', 'rep@p5a.test'),
  ('25000000-0000-4000-8000-000000000005', 'viewer@p5a.test'),
  ('25000000-0000-4000-8000-000000000006', 'adminb@p5a.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('15000000-0000-4000-8000-00000000000a', '25000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('15000000-0000-4000-8000-00000000000a', '25000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('15000000-0000-4000-8000-00000000000a', '25000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('15000000-0000-4000-8000-00000000000a', '25000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('15000000-0000-4000-8000-00000000000a', '25000000-0000-4000-8000-000000000005', 'viewer'),
  ('15000000-0000-4000-8000-00000000000b', '25000000-0000-4000-8000-000000000006', 'tenant_admin');

INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('35000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('35000000-0000-4000-8000-000000000002', '15000000-0000-4000-8000-00000000000a', 'W2', 'WH Two'),
  ('35000000-0000-4000-8000-00000000000b', '15000000-0000-4000-8000-00000000000b', 'WB', 'WH B');

INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('15000000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "tax_id": "27AAAAA0000A1Z5"}'),
  ('15000000-0000-4000-8000-00000000000b', 'GST', 'IN', 'IN_GST', true, '{"default_rate": "18"}');

INSERT INTO public.products (id, tenant_id, sku, name, cost_price, mrp, selling_price, hsn_sac, is_bundle, track_inventory) VALUES
  ('45000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-00000000000a', 'P1', 'Product 1', 40, 120, 100, '6109', false, true),
  ('45000000-0000-4000-8000-000000000002', '15000000-0000-4000-8000-00000000000a', 'P2', 'Product 2', 20, 60, 50, '6109', false, true),
  ('45000000-0000-4000-8000-000000000003', '15000000-0000-4000-8000-00000000000a', 'P3', 'Product 3', 5, 10, 10, NULL, false, true),
  ('45000000-0000-4000-8000-00000000000b', '15000000-0000-4000-8000-00000000000b', 'PB', 'Product B', 10, 20, 20, NULL, false, true);

INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key) VALUES
  ('15000000-0000-4000-8000-00000000000a', '35000000-0000-4000-8000-000000000001', '45000000-0000-4000-8000-000000000001', 'available', 20, 0, 'opening', 'p5a-seed-p1'),
  ('15000000-0000-4000-8000-00000000000a', '35000000-0000-4000-8000-000000000001', '45000000-0000-4000-8000-000000000002', 'available', 10, 0, 'opening', 'p5a-seed-p2');

INSERT INTO public.b2b_accounts (id, tenant_id, name, tax_id, credit_limit, credit_terms, place_of_supply, country_code) VALUES
  ('55000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-00000000000a', 'Wholesale One', '27BBBBB1111B1Z5', 300, 'net_30', '27', 'IN'),
  ('55000000-0000-4000-8000-000000000002', '15000000-0000-4000-8000-00000000000a', 'Gone Wholesale', NULL, NULL, 'due_on_receipt', NULL, 'IN');

INSERT INTO public.pos_registers (id, tenant_id, warehouse_id, code, name) VALUES
  ('65000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-00000000000a', '35000000-0000-4000-8000-000000000001', 'R1', 'Counter 1'),
  ('65000000-0000-4000-8000-000000000002', '15000000-0000-4000-8000-00000000000a', '35000000-0000-4000-8000-000000000001', 'R2', 'Counter 2');

-- Sandbox marketplace connection: SKU SHOP-P2 -> P2; P3 has a live listing (delete -> deactivate job).
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('75000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox',
   ARRAY['35000000-0000-4000-8000-000000000001']::uuid[]);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('85000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-00000000000a', '45000000-0000-4000-8000-000000000002',
   '75000000-0000-4000-8000-000000000001', 'SHOP-P2'),
  ('85000000-0000-4000-8000-000000000003', '15000000-0000-4000-8000-00000000000a', '45000000-0000-4000-8000-000000000003',
   '75000000-0000-4000-8000-000000000001', 'SHOP-P3');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('95000000-0000-4000-8000-000000000003', '15000000-0000-4000-8000-00000000000a', '75000000-0000-4000-8000-000000000001',
   '85000000-0000-4000-8000-000000000003', '45000000-0000-4000-8000-000000000003', 'live');

GRANT app_login TO postgres;
GRANT sync_worker TO postgres;

-- Test helpers (rolled back with the transaction).
CREATE FUNCTION public.t5a_as(p_user uuid, p_tenant uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(p_user, p_tenant);
END $$;

-- One-line document at 18% GST (intra-state CGST/SGST split by default), exclusive prices.
CREATE FUNCTION public.t5a_doc(p_product uuid, p_qty numeric, p_price numeric, p_split boolean DEFAULT true)
RETURNS jsonb LANGUAGE sql AS $$
  WITH v AS (SELECT round(p_qty * p_price, 2) AS taxable),
  t AS (SELECT taxable, round(taxable * 0.09, 2) AS half, round(taxable * 0.18, 2) AS whole FROM v),
  x AS (SELECT taxable, half, CASE WHEN p_split THEN half * 2 ELSE whole END AS tax, whole FROM t)
  SELECT jsonb_build_object(
    'lines', jsonb_build_array(jsonb_build_object(
      'product_id', p_product, 'quantity', p_qty, 'unit_price', p_price, 'discount', 0,
      'taxable_value', taxable, 'tax_rate', 18, 'tax_amount', tax, 'line_total', taxable + tax,
      'tax_components', CASE WHEN p_split
        THEN jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', 9, 'amount', half),
                               jsonb_build_object('code', 'SGST', 'rate', 9, 'amount', half))
        ELSE jsonb_build_array(jsonb_build_object('code', 'IGST', 'rate', 18, 'amount', whole)) END)),
    'totals', jsonb_build_object('subtotal', taxable, 'tax_total', tax, 'discount_total', 0,
                                 'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', taxable + tax))
  FROM x
$$;

CREATE FUNCTION public.t5a_bal(p_wh uuid, p_product uuid) RETURNS public.stock_balances LANGUAGE sql AS $$
  SELECT * FROM public.stock_balances WHERE warehouse_id = p_wh AND product_id = p_product
$$;

-- ---------------------------------------------------------------------------
-- Static privilege surface
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  t text;
BEGIN
  IF has_column_privilege('app_runtime', 'public.products', 'cost_price', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL: app_runtime can SELECT products.cost_price';
  END IF;
  -- Worker ingestion policies: ledger_writer only, and only the context-less sync_worker scope.
  IF (SELECT count(*) FROM pg_policy WHERE polname LIKE '%\_ledger\_worker%') < 23 THEN
    RAISE EXCEPTION 'FAIL: ledger_writer worker policies missing';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policy p WHERE p.polname LIKE '%\_ledger\_worker%'
             AND (p.polroles <> ARRAY['ledger_writer'::regrole::oid]
                  OR pg_get_expr(p.polqual, p.polrelid) NOT LIKE '%app.sync_runner_scope(%'
                  OR (p.polwithcheck IS NOT NULL AND pg_get_expr(p.polwithcheck, p.polrelid) NOT LIKE '%app.sync_runner_scope(%'))) THEN
    RAISE EXCEPTION 'FAIL: a ledger_worker policy is wider than the sync_worker scope';
  END IF;
  IF has_function_privilege('sync_worker', 'app.order_ingest_one(uuid, uuid, text, uuid, jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: worker can call order_ingest_one directly';
  END IF;
  FOREACH t IN ARRAY ARRAY['orders', 'order_items', 'invoices', 'invoice_items', 'credit_notes', 'credit_note_items',
                           'payments', 'pos_sessions', 'invoice_number_series', 'document_operations'] LOOP
    IF has_table_privilege('app_runtime', 'public.' || t, 'INSERT') OR has_table_privilege('app_runtime', 'public.' || t, 'UPDATE')
       OR has_table_privilege('app_runtime', 'public.' || t, 'DELETE') THEN
      RAISE EXCEPTION 'FAIL: app_runtime can write public.% directly', t;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['orders', 'order_items', 'invoices', 'invoice_items', 'credit_notes', 'credit_note_items',
                           'payments', 'pos_registers', 'pos_sessions', 'b2b_accounts', 'exchange_rates',
                           'invoice_number_series', 'document_operations'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = ('public.' || t)::regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'FAIL: public.% lacks RLS FORCE', t;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'app' AND p.proname IN ('rpc_order_create', 'rpc_order_transition', 'rpc_pos_checkout',
                   'rpc_invoice_issue', 'rpc_invoice_void', 'rpc_credit_note_issue', 'rpc_payment_record')
               AND (NOT p.prosecdef OR pg_get_userbyid(p.proowner) <> 'ledger_writer'
                    OR NOT ('search_path=""' = ANY (p.proconfig)))) THEN
    RAISE EXCEPTION 'FAIL: document RPCs must be ledger_writer-owned definers with an empty search_path';
  END IF;
  IF has_function_privilege('app_runtime', 'app.sync_schedule_order_polls(integer, integer)', 'EXECUTE')
     OR NOT has_function_privilege('sync_worker', 'app.sync_schedule_order_polls(integer, integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: poll scheduler grants wrong';
  END IF;
  IF has_function_privilege('app_runtime', 'app.order_ingest_one(uuid, uuid, text, uuid, jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: ingestion internals executable by app_runtime';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Marketplace: worker ingests orders (reserve), status sync (ship = sale), invoice documents
-- ---------------------------------------------------------------------------
INSERT INTO public.sync_jobs (id, tenant_id, channel_connection_id, job_type, idempotency_key) VALUES
  ('a5000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-00000000000a', '75000000-0000-4000-8000-000000000001',
   'order_fetch', 'p5a-fetch-0001');
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  v_claim record;
  v_ctx jsonb;
  v_status text;
  v_order jsonb := '{"external_order_id": "SHOP-1001", "status": "pending", "external_status": "OPEN", "currency": "INR",
    "payment_type": "prepaid", "customer": {"name": "Asha"}, "shipping_address": {"city": "Pune", "region": "27"},
    "lines": [{"external_line_id": "L1", "external_sku": "SHOP-P2", "quantity": "2", "unit_price": "59", "tax_rate": "18",
               "tax_amount": "18", "line_total": "118"},
              {"external_line_id": "L2", "external_sku": "NOT-MAPPED", "quantity": "1", "unit_price": "10",
               "line_total": "10"}],
    "totals": {"grand_total": "128"}}';
BEGIN
  SELECT * INTO v_claim FROM app.sync_claim_jobs(10, 60, NULL, true) WHERE job_id = 'a5000000-0000-4000-8000-000000000001';
  IF v_claim.job_id IS NULL THEN RAISE EXCEPTION 'FAIL: order_fetch not claimed'; END IF;
  v_ctx := app.sync_job_context(v_claim.job_id, v_claim.lease_token);
  IF jsonb_array_length(v_ctx->'sandbox_skus') <> 2 OR v_ctx->'sandbox_skus'->0->>'external_sku' <> 'SHOP-P2' THEN
    RAISE EXCEPTION 'FAIL: sandbox SKU hints %', v_ctx->'sandbox_skus';
  END IF;
  IF v_ctx::text LIKE '%cost_price%' THEN RAISE EXCEPTION 'FAIL: job context leaks cost'; END IF;
  v_status := app.sync_job_finish(v_claim.job_id, v_claim.lease_token, jsonb_build_object(
    'ok', true, 'orders', jsonb_build_array(v_order, '{"external_order_id": "", "status": "pending"}'::jsonb),
    'next_cursor', 'sbx:1', 'log_payload', '{}'::jsonb));
  IF v_status <> 'succeeded' THEN RAISE EXCEPTION 'FAIL: fetch finish status %', v_status; END IF;
  IF app.sync_schedule_order_polls(10, 60) < 0 THEN RAISE EXCEPTION 'FAIL: poll scheduler'; END IF;
END $$;
RESET ROLE;
DO $$
DECLARE
  v_o record;
  v_job record;
BEGIN
  SELECT * INTO v_o FROM public.orders WHERE external_order_id = 'SHOP-1001';
  IF v_o.id IS NULL OR v_o.source <> 'marketplace' OR v_o.status <> 'pending' OR v_o.grand_total <> 128 THEN
    RAISE EXCEPTION 'FAIL: marketplace order not ingested (%)', v_o;
  END IF;
  IF (SELECT count(*) FROM public.order_items WHERE order_id = v_o.id) <> 2 THEN RAISE EXCEPTION 'FAIL: order lines missing'; END IF;
  IF (public.t5a_bal('35000000-0000-4000-8000-000000000001', '45000000-0000-4000-8000-000000000002')).reserved <> 2 THEN
    RAISE EXCEPTION 'FAIL: marketplace order did not reserve the mapped SKU';
  END IF;
  SELECT * INTO v_job FROM public.sync_jobs WHERE id = 'a5000000-0000-4000-8000-000000000001';
  IF (v_job.result->'ingest'->>'created')::int <> 1 OR (v_job.result->'ingest'->>'failed')::int <> 1 THEN
    RAISE EXCEPTION 'FAIL: ingest summary %', v_job.result->'ingest';
  END IF;
  -- One order failed to ingest: the cursor is held so the next poll fetches it again.
  IF (SELECT orders_cursor IS NOT NULL OR orders_synced_at IS NOT NULL OR orders_polled_at IS NULL OR orders_failed_polls <> 1
      FROM public.channel_connections WHERE id = '75000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL: cursor advanced past a failed order';
  END IF;
  PERFORM set_config('t5a.mko', v_o.id::text, false);
  -- Invoice fetch job for this order (as the transition would enqueue on ship).
  PERFORM app.sync_enqueue_order_job('15000000-0000-4000-8000-00000000000a', '75000000-0000-4000-8000-000000000001',
                                     v_o.id, 'invoice_fetch', 'p5a-invfetch-01');
END $$;

-- Second page: the same order moves to shipped (forward-only, stock reserved -> sold).
INSERT INTO public.sync_jobs (id, tenant_id, channel_connection_id, job_type, idempotency_key) VALUES
  ('a5000000-0000-4000-8000-000000000002', '15000000-0000-4000-8000-00000000000a', '75000000-0000-4000-8000-000000000001',
   'order_fetch', 'p5a-fetch-0002');
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  c record;
  v_seen integer := 0;
BEGIN
  -- One claim leases every due job: handle each by type (anything unexpected is skipped).
  FOR c IN SELECT * FROM app.sync_claim_jobs(10, 60, NULL, true) LOOP
    IF c.job_id = 'a5000000-0000-4000-8000-000000000002' THEN
      PERFORM app.sync_job_finish(c.job_id, c.lease_token, jsonb_build_object('ok', true,
        'orders', '[{"external_order_id": "SHOP-1001", "status": "shipped", "external_status": "SHIPPED"}]'::jsonb,
        'next_cursor', 'sbx:2', 'log_payload', '{}'::jsonb));
      v_seen := v_seen + 1;
    ELSIF c.job_type = 'invoice_fetch' THEN
      IF app.sync_job_context(c.job_id, c.lease_token)->'order'->>'external_order_id' <> 'SHOP-1001' THEN
        RAISE EXCEPTION 'FAIL: invoice_fetch context has no order';
      END IF;
      PERFORM app.sync_job_finish(c.job_id, c.lease_token, jsonb_build_object('ok', true,
        'documents', jsonb_build_array(jsonb_build_object('kind', 'invoice', 'external_id', 'SBX-INV-SHOP-1001',
          'external_order_id', 'SHOP-1001', 'number', 'SBXINV-1',
          'storage_path', '15000000-0000-4000-8000-00000000000a/75000000-0000-4000-8000-000000000001/invoice/SBX-INV-SHOP-1001.pdf'),
          jsonb_build_object('kind', 'invoice', 'external_id', 'EVIL', 'number', 'X', 'currency', 'INR',
          'storage_path', '15000000-0000-4000-8000-00000000000b/75000000-0000-4000-8000-000000000001/invoice/evil.pdf')),
        'log_payload', '{}'::jsonb));
      v_seen := v_seen + 1;
    ELSE
      PERFORM app.sync_job_finish(c.job_id, c.lease_token, '{"ok": true, "skipped": true, "log_payload": {}}'::jsonb);
    END IF;
  END LOOP;
  IF v_seen <> 2 THEN RAISE EXCEPTION 'FAIL: expected the status page and the invoice fetch, handled %', v_seen; END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
  IF (SELECT orders_cursor IS DISTINCT FROM 'sbx:2' OR orders_failed_polls <> 0
      FROM public.channel_connections WHERE id = '75000000-0000-4000-8000-000000000001') THEN
    RAISE EXCEPTION 'FAIL: clean page did not advance the cursor';
  END IF;
END $$;
DO $$
DECLARE
  b public.stock_balances := public.t5a_bal('35000000-0000-4000-8000-000000000001', '45000000-0000-4000-8000-000000000002');
  v_inv record;
BEGIN
  IF (SELECT status FROM public.orders WHERE id = current_setting('t5a.mko')::uuid) <> 'shipped' OR b.reserved <> 0 THEN
    RAISE EXCEPTION 'FAIL: marketplace status sync did not post the sale (reserved %)', b.reserved;
  END IF;
  SELECT * INTO v_inv FROM public.invoices WHERE external_invoice_id = 'SBX-INV-SHOP-1001';
  IF v_inv.id IS NULL OR v_inv.source <> 'marketplace' OR v_inv.grand_total <> 128 OR v_inv.currency <> 'INR'
     OR v_inv.order_id <> current_setting('t5a.mko')::uuid THEN
    RAISE EXCEPTION 'FAIL: marketplace invoice not ingested with order amounts (%)', v_inv;
  END IF;
  IF EXISTS (SELECT 1 FROM public.invoices WHERE external_invoice_id = 'EVIL') THEN
    RAISE EXCEPTION 'FAIL: document with a foreign storage path accepted';
  END IF;
END $$;


-- ---------------------------------------------------------------------------
-- Tenant admin: orders, stock, numbering, invoices, payments, credit notes, FX, B2B, returns
-- ---------------------------------------------------------------------------
SELECT public.t5a_as('25000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-00000000000a');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  W1 constant uuid := '35000000-0000-4000-8000-000000000001';
  P1 constant uuid := '45000000-0000-4000-8000-000000000001';
  d jsonb := public.t5a_doc('45000000-0000-4000-8000-000000000001', 2, 100);
  v_order jsonb;
  r record;
  r2 record;
  b public.stock_balances;
  v_detail text;
  n bigint;
BEGIN
  v_order := jsonb_build_object('channel', 'manual', 'warehouse_id', W1, 'confirm', true,
                                'lines', d->'lines', 'totals', d->'totals', 'place_of_supply', '27');
  SELECT * INTO r FROM app.rpc_order_create(v_order, 'p5a-order-0001');
  IF r.replayed OR r.status <> 'confirmed' OR r.order_number !~ '^SO-[0-9]{6}$' THEN
    RAISE EXCEPTION 'FAIL: order create returned %', r;
  END IF;
  PERFORM set_config('t5a.order1', r.order_id::text, false);
  b := public.t5a_bal(W1, P1);
  IF b.available <> 18 OR b.reserved <> 2 THEN RAISE EXCEPTION 'FAIL: confirm did not reserve (% / %)', b.available, b.reserved; END IF;

  -- Idempotent replay returns the same order and moves no stock; a changed payload is refused.
  SELECT * INTO r2 FROM app.rpc_order_create(v_order, 'p5a-order-0001');
  IF NOT r2.replayed OR r2.order_id <> r.order_id THEN RAISE EXCEPTION 'FAIL: replay did not return the first order'; END IF;
  IF (public.t5a_bal(W1, P1)).reserved <> 2 THEN RAISE EXCEPTION 'FAIL: replay reserved twice'; END IF;
  BEGIN
    PERFORM app.rpc_order_create(v_order || '{"notes": "changed"}', 'p5a-order-0001');
    RAISE EXCEPTION 'FAIL: idempotency key reused with a different payload';
  EXCEPTION WHEN SQLSTATE 'OM003' THEN NULL;
  END;
  -- Tampered totals are refused (server re-verifies every line and total).
  BEGIN
    PERFORM app.rpc_order_create(jsonb_set(v_order, '{totals,grand_total}', '1'), 'p5a-order-bad1');
    RAISE EXCEPTION 'FAIL: tampered grand total accepted';
  EXCEPTION WHEN SQLSTATE 'OM047' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_order_create(jsonb_set(v_order, '{lines,0,tax_amount}', '1'), 'p5a-order-bad2');
    RAISE EXCEPTION 'FAIL: tampered line tax accepted';
  EXCEPTION WHEN SQLSTATE 'OM047' OR SQLSTATE '22023' THEN NULL;
  END;

  -- Tax invoice: gap-free number, stock moves reserved -> sold.
  SELECT * INTO r2 FROM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'p5a-inv-0001');
  IF r2.invoice_number <> 'INV-000001' THEN RAISE EXCEPTION 'FAIL: first invoice number %', r2.invoice_number; END IF;
  PERFORM set_config('t5a.inv1', r2.invoice_id::text, false);
  b := public.t5a_bal(W1, P1);
  IF b.available <> 18 OR b.reserved <> 0 THEN RAISE EXCEPTION 'FAIL: invoice did not post the sale (% / %)', b.available, b.reserved; END IF;
  BEGIN
    PERFORM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'p5a-inv-dup1');
    RAISE EXCEPTION 'FAIL: second active tax invoice for one order';
  EXCEPTION WHEN SQLSTATE 'OM043' THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF v_detail <> 'active_document' THEN RAISE EXCEPTION 'FAIL: wrong duplicate detail %', v_detail; END IF;
  END;
  -- An invoiced order cannot be cancelled.
  BEGIN
    PERFORM app.rpc_order_transition(r.order_id, 'cancelled', (SELECT updated_at FROM public.orders WHERE id = r.order_id),
                                     'test', NULL, NULL, NULL, 'p5a-cancel-0001');
    RAISE EXCEPTION 'FAIL: invoiced order cancelled';
  EXCEPTION WHEN SQLSTATE 'OM043' THEN NULL;
  END;

  -- Second order + invoice: next number, no gaps.
  d := public.t5a_doc(P1, 1, 100);
  SELECT * INTO r FROM app.rpc_order_create(jsonb_build_object('channel', 'manual', 'warehouse_id', W1, 'confirm', true,
                                                                'lines', d->'lines', 'totals', d->'totals'), 'p5a-order-0002');
  SELECT * INTO r2 FROM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'p5a-inv-0002');
  IF r2.invoice_number <> 'INV-000002' THEN RAISE EXCEPTION 'FAIL: second invoice number %', r2.invoice_number; END IF;
  -- Void an unpaid, unshipped invoice: allowed, goods go back.
  PERFORM app.rpc_invoice_void(r2.invoice_id, 'keyed in error', 'p5a-void-0002');
  IF (SELECT status FROM public.invoices WHERE id = r2.invoice_id) <> 'void' THEN RAISE EXCEPTION 'FAIL: void not applied'; END IF;
  IF (public.t5a_bal(W1, P1)).available + (public.t5a_bal(W1, P1)).reserved <> 18 THEN
    RAISE EXCEPTION 'FAIL: void did not return stock';
  END IF;

  -- Payments: partial, then overpayment refused.
  SELECT * INTO r2 FROM app.rpc_payment_record(current_setting('t5a.inv1')::uuid, 'upi', 100, 'UPI-1', NULL, 'p5a-pay-0001');
  IF r2.invoice_status <> 'partially_paid' OR r2.receipt_number !~ '^RCPT-' THEN RAISE EXCEPTION 'FAIL: partial payment %', r2; END IF;
  BEGIN
    PERFORM app.rpc_payment_record(current_setting('t5a.inv1')::uuid, 'cash', 500, NULL, NULL, 'p5a-pay-0002');
    RAISE EXCEPTION 'FAIL: overpayment accepted';
  EXCEPTION WHEN SQLSTATE 'OM044' THEN NULL;
  END;
  -- A paid invoice cannot be voided (credit note only).
  BEGIN
    PERFORM app.rpc_invoice_void(current_setting('t5a.inv1')::uuid, 'oops', 'p5a-void-0001');
    RAISE EXCEPTION 'FAIL: paid invoice voided';
  EXCEPTION WHEN SQLSTATE 'OM043' THEN NULL;
  END;

  -- Restock before dispatch is refused (the shipment would otherwise post no sale).
  BEGIN
    PERFORM app.rpc_credit_note_issue(
      current_setting('t5a.inv1')::uuid,
      jsonb_build_array(jsonb_build_object('invoice_item_id',
        (SELECT id FROM public.invoice_items WHERE invoice_id = current_setting('t5a.inv1')::uuid), 'quantity', 1)),
      'too early', 'resellable', 'p5a-cn-early');
    RAISE EXCEPTION 'FAIL: restocked goods that never left';
  EXCEPTION WHEN SQLSTATE 'OM043' THEN NULL;
  END;
  PERFORM app.rpc_order_transition(o.id, 'shipped', o.updated_at, NULL, NULL, 'Delhivery', 'AWB0', 'p5a-ship-inv1')
  FROM public.orders o
  WHERE o.id = (SELECT order_id FROM public.invoices WHERE id = current_setting('t5a.inv1')::uuid);

  -- Credit note for one unit with restock.
  n := (public.t5a_bal(W1, P1)).available;
  SELECT * INTO r2 FROM app.rpc_credit_note_issue(
    current_setting('t5a.inv1')::uuid,
    jsonb_build_array(jsonb_build_object('invoice_item_id',
      (SELECT id FROM public.invoice_items WHERE invoice_id = current_setting('t5a.inv1')::uuid), 'quantity', 1)),
    'damaged in transit', 'resellable', 'p5a-cn-0001');
  IF r2.amount <> 118 OR r2.credit_number !~ '^CN-' THEN RAISE EXCEPTION 'FAIL: credit note %', r2; END IF;
  IF (public.t5a_bal(W1, P1)).available <> n + 1 THEN RAISE EXCEPTION 'FAIL: credit note restock missing'; END IF;
  BEGIN
    PERFORM app.rpc_credit_note_issue(current_setting('t5a.inv1')::uuid,
      jsonb_build_array(jsonb_build_object('invoice_item_id',
        (SELECT id FROM public.invoice_items WHERE invoice_id = current_setting('t5a.inv1')::uuid), 'quantity', 2)),
      'again', NULL, 'p5a-cn-0002');
    RAISE EXCEPTION 'FAIL: credited more than invoiced';
  EXCEPTION WHEN SQLSTATE 'OM049' OR SQLSTATE '22023' THEN NULL;
  END;

  -- B2B credit limit (300): first 236 fits, second is refused, override is allowed and flagged.
  d := public.t5a_doc(P1, 2, 100);
  SELECT * INTO r FROM app.rpc_order_create(jsonb_build_object('channel', 'b2b_wholesale', 'warehouse_id', W1, 'confirm', true,
    'b2b_account_id', '55000000-0000-4000-8000-000000000001', 'payment_type', 'credit',
    'lines', d->'lines', 'totals', d->'totals'), 'p5a-b2b-order-01');
  SELECT * INTO r2 FROM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'p5a-b2b-inv-01');
  IF r2.invoice_number <> 'B2B-000001' OR r2.credit_overridden THEN RAISE EXCEPTION 'FAIL: first B2B invoice %', r2; END IF;
  IF (SELECT due_date FROM public.invoices WHERE id = r2.invoice_id) <> (now() AT TIME ZONE 'UTC')::date + 30 THEN
    RAISE EXCEPTION 'FAIL: net_30 due date not applied';
  END IF;
  SELECT * INTO r FROM app.rpc_order_create(jsonb_build_object('channel', 'b2b_wholesale', 'warehouse_id', W1, 'confirm', true,
    'b2b_account_id', '55000000-0000-4000-8000-000000000001', 'payment_type', 'credit',
    'lines', d->'lines', 'totals', d->'totals'), 'p5a-b2b-order-02');
  BEGIN
    PERFORM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'p5a-b2b-inv-02');
    RAISE EXCEPTION 'FAIL: credit limit not enforced';
  EXCEPTION WHEN SQLSTATE 'OM042' THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF v_detail <> 'credit_limit' THEN RAISE EXCEPTION 'FAIL: wrong credit detail %', v_detail; END IF;
  END;
  SELECT * INTO r2 FROM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, true, NULL, 'p5a-b2b-inv-03');
  IF NOT r2.credit_overridden THEN RAISE EXCEPTION 'FAIL: override not flagged'; END IF;

  -- Uninvoiced challans count toward the limit: room for one more 236 order, not two. Rolled back.
  BEGIN
    UPDATE public.b2b_accounts SET credit_limit = 472 + 300 WHERE id = '55000000-0000-4000-8000-000000000001';
    SELECT * INTO r FROM app.rpc_order_create(jsonb_build_object('channel', 'b2b_wholesale', 'warehouse_id', W1, 'confirm', true,
      'b2b_account_id', '55000000-0000-4000-8000-000000000001', 'payment_type', 'credit',
      'lines', d->'lines', 'totals', d->'totals'), 'p5a-chal-order-01');
    PERFORM app.rpc_invoice_issue(r.order_id, 'delivery_challan', NULL, false, NULL, 'p5a-chal-doc-01');
    SELECT * INTO r2 FROM app.rpc_order_create(jsonb_build_object('channel', 'b2b_wholesale', 'warehouse_id', W1, 'confirm', true,
      'b2b_account_id', '55000000-0000-4000-8000-000000000001', 'payment_type', 'credit',
      'lines', d->'lines', 'totals', d->'totals'), 'p5a-chal-order-02');
    BEGIN
      PERFORM app.rpc_invoice_issue(r2.order_id, 'delivery_challan', NULL, false, NULL, 'p5a-chal-doc-02');
      RAISE EXCEPTION 'FAIL: second challan exceeded the credit limit';
    EXCEPTION WHEN SQLSTATE 'OM042' THEN NULL;
    END;
    -- Invoicing the first challan must not count that order twice.
    PERFORM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'p5a-chal-doc-03');
    RAISE EXCEPTION 'probe done' USING ERRCODE = 'P9999';
  EXCEPTION WHEN SQLSTATE 'P9999' THEN NULL;
  END;

  -- Soft-deleted B2B account: hidden from default reads and refused on new orders.
  UPDATE public.b2b_accounts SET deleted_at = now() WHERE id = '55000000-0000-4000-8000-000000000002';
  SELECT count(*) INTO n FROM public.b2b_accounts WHERE deleted_at IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: soft-deleted account still listed (%)', n; END IF;
  BEGIN
    PERFORM app.rpc_order_create(jsonb_build_object('channel', 'b2b_wholesale', 'warehouse_id', W1,
      'b2b_account_id', '55000000-0000-4000-8000-000000000002', 'lines', d->'lines', 'totals', d->'totals'), 'p5a-b2b-gone-01');
    RAISE EXCEPTION 'FAIL: order on a deleted account';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;

  -- FX: documents lock the rate at finalisation; a missing rate is refused.
  INSERT INTO public.exchange_rates (tenant_id, base_currency, quote_currency, rate, source)
  VALUES (app.current_tenant_id(), 'USD', 'INR', 83.5, 'manual');
  SELECT * INTO r FROM app.rpc_order_create(jsonb_build_object('channel', 'manual', 'warehouse_id', W1, 'currency', 'USD',
    'lines', d->'lines', 'totals', d->'totals'), 'p5a-usd-order-01');
  SELECT exchange_rate, base_grand_total INTO r2 FROM public.orders WHERE id = r.order_id;
  IF r2.exchange_rate <> 83.5 OR r2.base_grand_total <> 19706 THEN RAISE EXCEPTION 'FAIL: FX not locked (%)', r2; END IF;
  BEGIN
    PERFORM app.rpc_order_create(jsonb_build_object('channel', 'manual', 'warehouse_id', W1, 'currency', 'EUR',
      'lines', d->'lines', 'totals', d->'totals'), 'p5a-eur-order-01');
    RAISE EXCEPTION 'FAIL: order without an FX rate';
  EXCEPTION WHEN SQLSTATE 'OM045' THEN NULL;
  END;

  -- Transitions: invalid jump refused, then confirm -> packed -> shipped -> RTO (damaged).
  d := public.t5a_doc('45000000-0000-4000-8000-000000000002', 2, 50);
  SELECT * INTO r FROM app.rpc_order_create(jsonb_build_object('channel', 'manual', 'warehouse_id', W1,
    'lines', d->'lines', 'totals', d->'totals'), 'p5a-order-0003');
  IF r.status <> 'pending' THEN RAISE EXCEPTION 'FAIL: unconfirmed order status %', r.status; END IF;
  BEGIN
    PERFORM app.rpc_order_transition(r.order_id, 'shipped', (SELECT updated_at FROM public.orders WHERE id = r.order_id),
                                     NULL, NULL, NULL, NULL, 'p5a-tr-bad-01');
    RAISE EXCEPTION 'FAIL: pending -> shipped allowed';
  EXCEPTION WHEN SQLSTATE 'OM040' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_order_transition(r.order_id, 'confirmed', now() - interval '1 day', NULL, NULL, NULL, NULL, 'p5a-tr-stale');
    RAISE EXCEPTION 'FAIL: stale transition accepted';
  EXCEPTION WHEN SQLSTATE 'OM041' THEN NULL;
  END;
  PERFORM app.rpc_order_transition(r.order_id, 'confirmed', (SELECT updated_at FROM public.orders WHERE id = r.order_id),
                                   NULL, NULL, NULL, NULL, 'p5a-tr-0001');
  IF (public.t5a_bal(W1, '45000000-0000-4000-8000-000000000002')).reserved <> 2 THEN RAISE EXCEPTION 'FAIL: confirm reserve'; END IF;
  PERFORM app.rpc_order_transition(r.order_id, 'packed', (SELECT updated_at FROM public.orders WHERE id = r.order_id),
                                   NULL, NULL, NULL, NULL, 'p5a-tr-0002');
  n := (public.t5a_bal(W1, '45000000-0000-4000-8000-000000000002')).available;
  PERFORM app.rpc_order_transition(r.order_id, 'shipped', (SELECT updated_at FROM public.orders WHERE id = r.order_id),
                                   NULL, NULL, 'Delhivery', 'AWB1', 'p5a-tr-0003');
  b := public.t5a_bal(W1, '45000000-0000-4000-8000-000000000002');
  IF b.available <> n OR b.reserved <> 0 THEN RAISE EXCEPTION 'FAIL: ship did not post the sale (% / %)', b.available, b.reserved; END IF;
  PERFORM set_config('t5a.order3', r.order_id::text, false);

  -- Returns against an order: only shipped quantity, never more.
  BEGIN
    PERFORM app.rpc_stock_return(W1, '45000000-0000-4000-8000-000000000002', 3, 'resellable', 'order', r.order_id::text,
                                 NULL, NULL, NULL, 'p5a-ret-bad-01');
    RAISE EXCEPTION 'FAIL: returned more than shipped';
  EXCEPTION WHEN SQLSTATE 'OM049' THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF v_detail <> 'quantity' THEN RAISE EXCEPTION 'FAIL: return detail %', v_detail; END IF;
  END;
  PERFORM app.rpc_stock_return(W1, '45000000-0000-4000-8000-000000000002', 1, 'resellable', 'order', r.order_id::text,
                               NULL, NULL, NULL, 'p5a-ret-0001');
  BEGIN
    PERFORM app.rpc_stock_return(W1, '45000000-0000-4000-8000-000000000001', 1, 'resellable', 'order',
                                 (SELECT id::text FROM public.orders WHERE status = 'pending' LIMIT 1),
                                 NULL, NULL, NULL, 'p5a-ret-bad-02');
    RAISE EXCEPTION 'FAIL: return against an unshipped order';
  EXCEPTION WHEN SQLSTATE 'OM049' THEN NULL;
  END;
  -- RTO of the remaining shipped unit lands in the damaged bucket.
  PERFORM app.rpc_order_transition(r.order_id, 'return_rto', (SELECT updated_at FROM public.orders WHERE id = r.order_id),
                                   'customer refused', 'damaged', NULL, NULL, 'p5a-tr-0004');
  IF (public.t5a_bal(W1, '45000000-0000-4000-8000-000000000002')).damaged < 1 THEN RAISE EXCEPTION 'FAIL: RTO not in damaged'; END IF;

  -- Lost in transit: notes required; good -> available, damaged -> damaged, in_transit cleared.
  SELECT * INTO r FROM app.rpc_stock_transfer_dispatch(W1, '35000000-0000-4000-8000-000000000002', P1, 3, NULL, 'p5a-xfer-0001');
  BEGIN
    PERFORM app.rpc_stock_transfer_receive(r.transfer_id, 1, 1, NULL, 'p5a-recv-bad1');
    RAISE EXCEPTION 'FAIL: lost units without notes';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;
  PERFORM app.rpc_stock_transfer_receive(r.transfer_id, 1, 1, 'one carton missing', 'p5a-recv-0001');
  b := public.t5a_bal('35000000-0000-4000-8000-000000000002', P1);
  IF b.available <> 1 OR b.damaged <> 1 THEN RAISE EXCEPTION 'FAIL: transfer receipt split (% / %)', b.available, b.damaged; END IF;
  IF (SELECT sum(in_transit) FROM public.stock_balances WHERE product_id = P1) <> 0 THEN RAISE EXCEPTION 'FAIL: in-transit not cleared'; END IF;
  IF (SELECT lost_quantity FROM public.stock_transfers WHERE id = r.transfer_id) <> 1 THEN RAISE EXCEPTION 'FAIL: lost qty not stored'; END IF;

  -- POS: session, split payment, change, mismatch, double cash, close with variance.
  SELECT * INTO r FROM app.rpc_pos_session_open('65000000-0000-4000-8000-000000000001', 500, 'p5a-sess-0001');
  PERFORM set_config('t5a.session', r.session_id::text, false);
  d := public.t5a_doc(P1, 1, 100);
  SELECT * INTO r2 FROM app.rpc_pos_checkout(jsonb_build_object('register_id', '65000000-0000-4000-8000-000000000001',
    'lines', d->'lines', 'totals', d->'totals',
    'payments', '[{"method": "cash", "amount": "100", "tendered": "100"}, {"method": "upi", "amount": "18", "reference": "UPI9"}]'::jsonb),
    'p5a-pos-0001');
  IF r2.invoice_number <> 'POS-000001' OR r2.grand_total <> 118 OR r2.change_due <> 0 THEN RAISE EXCEPTION 'FAIL: POS bill %', r2; END IF;
  IF (SELECT count(*) FROM public.payments WHERE invoice_id = r2.invoice_id) <> 2 THEN RAISE EXCEPTION 'FAIL: split payments not recorded'; END IF;
  IF (SELECT status FROM public.orders WHERE id = r2.order_id) <> 'delivered' THEN RAISE EXCEPTION 'FAIL: POS order not delivered'; END IF;
  SELECT * INTO r2 FROM app.rpc_pos_checkout(jsonb_build_object('register_id', '65000000-0000-4000-8000-000000000001',
    'lines', d->'lines', 'totals', d->'totals', 'payments', '[{"method": "cash", "amount": "118", "tendered": "200"}]'::jsonb),
    'p5a-pos-0002');
  IF r2.change_due <> 82 THEN RAISE EXCEPTION 'FAIL: change due %', r2.change_due; END IF;
  BEGIN
    PERFORM app.rpc_pos_checkout(jsonb_build_object('register_id', '65000000-0000-4000-8000-000000000001',
      'lines', d->'lines', 'totals', d->'totals', 'payments', '[{"method": "card", "amount": "50"}]'::jsonb), 'p5a-pos-bad1');
    RAISE EXCEPTION 'FAIL: short payment accepted';
  EXCEPTION WHEN SQLSTATE 'OM044' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_pos_checkout(jsonb_build_object('register_id', '65000000-0000-4000-8000-000000000001',
      'lines', d->'lines', 'totals', d->'totals',
      'payments', '[{"method": "cash", "amount": "18"}, {"method": "cash", "amount": "100"}]'::jsonb), 'p5a-pos-bad2');
    RAISE EXCEPTION 'FAIL: two cash tenders accepted';
  EXCEPTION WHEN SQLSTATE 'OM044' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_pos_checkout(jsonb_build_object('register_id', '65000000-0000-4000-8000-000000000001',
      'lines', d->'lines', 'totals', d->'totals', 'payments', '[{"method": "card", "amount": "118", "tendered": "200"}]'::jsonb),
      'p5a-pos-bad3');
    RAISE EXCEPTION 'FAIL: card over-tender accepted';
  EXCEPTION WHEN SQLSTATE 'OM044' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_pos_checkout(jsonb_build_object('register_id', '65000000-0000-4000-8000-000000000002',
      'lines', d->'lines', 'totals', d->'totals', 'payments', '[{"method": "card", "amount": "118"}]'::jsonb), 'p5a-pos-bad4');
    RAISE EXCEPTION 'FAIL: checkout on a register without an open session';
  EXCEPTION WHEN SQLSTATE 'OM048' THEN NULL;
  END;
  SELECT * INTO r2 FROM app.rpc_pos_session_close(r.session_id, 700, 'short by 18', 'p5a-sess-close-01');
  IF r2.expected_cash <> 718 OR r2.variance <> -18 THEN RAISE EXCEPTION 'FAIL: session close %', r2; END IF;

  -- Numbering series: only tenant_admin may change it; counters never reset.
  SELECT * INTO r2 FROM app.rpc_document_series_set('tax_invoice', 'TI-', 4);
  IF r2.old_prefix <> 'INV-' THEN RAISE EXCEPTION 'FAIL: series old prefix %', r2.old_prefix; END IF;
  IF EXISTS (SELECT 1 FROM public.invoices GROUP BY invoice_number HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'FAIL: duplicate invoice numbers';
  END IF;
END $$;
RESET ROLE;

-- Invoice-number uniqueness is enforced by the database too (not only by the series lock).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE tablename = 'invoices' AND indexname = 'invoices_tenant_erp_number_key'
                 AND indexdef LIKE '%UNIQUE%(tenant_id, invoice_number)%') THEN
    RAISE EXCEPTION 'FAIL: no unique index on ERP invoice numbers';
  END IF;
  -- Every successful 5A document call above wrote its own document_operations row (idempotency).
  IF (SELECT count(*) FROM public.document_operations WHERE tenant_id = '15000000-0000-4000-8000-00000000000a') < 10 THEN
    RAISE EXCEPTION 'FAIL: document operations not recorded';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Operations manager: same document rights, but not the numbering series
-- ---------------------------------------------------------------------------
SELECT public.t5a_as('25000000-0000-4000-8000-000000000002', '15000000-0000-4000-8000-00000000000a');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  BEGIN
    PERFORM app.rpc_document_series_set('tax_invoice', 'HACK-', 4);
    RAISE EXCEPTION 'FAIL: operations_manager changed a numbering series';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF (SELECT count(*) FROM app.product_costs(ARRAY['45000000-0000-4000-8000-000000000001'::uuid])) <> 1 THEN
    RAISE EXCEPTION 'FAIL: operations_manager cannot read cost through product_costs';
  END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Warehouse staff: pick / pack / ship only; no confirm, money, invoices or payments
-- ---------------------------------------------------------------------------
SELECT public.t5a_as('25000000-0000-4000-8000-000000000003', '15000000-0000-4000-8000-00000000000a');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_pending uuid;
  v_confirmed uuid;
  n bigint;
BEGIN
  SELECT id INTO v_pending FROM public.orders WHERE status = 'pending' LIMIT 1;
  SELECT id INTO v_confirmed FROM public.orders WHERE status = 'confirmed' AND source = 'manual' LIMIT 1;
  IF v_pending IS NULL OR v_confirmed IS NULL THEN RAISE EXCEPTION 'FAIL: warehouse_staff cannot see orders'; END IF;
  BEGIN
    PERFORM app.rpc_order_transition(v_pending, 'confirmed', (SELECT updated_at FROM public.orders WHERE id = v_pending),
                                     NULL, NULL, NULL, NULL, 'p5a-wh-confirm');
    RAISE EXCEPTION 'FAIL: warehouse_staff confirmed an order';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM app.rpc_order_transition(v_confirmed, 'packed', (SELECT updated_at FROM public.orders WHERE id = v_confirmed),
                                   NULL, NULL, NULL, NULL, 'p5a-wh-pack');
  SELECT count(*) INTO n FROM public.invoices;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse_staff reads invoices (%)', n; END IF;
  SELECT count(*) INTO n FROM public.payments;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse_staff reads payments'; END IF;
  SELECT count(*) INTO n FROM public.b2b_accounts;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse_staff reads B2B accounts'; END IF;
  BEGIN
    PERFORM app.rpc_payment_record(gen_random_uuid(), 'cash', 1, NULL, NULL, 'p5a-wh-pay-01');
    RAISE EXCEPTION 'FAIL: warehouse_staff recorded a payment';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_pos_session_open('65000000-0000-4000-8000-000000000002', 0, 'p5a-wh-sess-01');
    RAISE EXCEPTION 'FAIL: warehouse_staff opened a till';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Sales rep: list-price POS only, no cost, no orders / voids / payments, own rows only
-- ---------------------------------------------------------------------------
SELECT public.t5a_as('25000000-0000-4000-8000-000000000004', '15000000-0000-4000-8000-00000000000a');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  d jsonb := public.t5a_doc('45000000-0000-4000-8000-000000000001', 1, 100);
  d_cheap jsonb := public.t5a_doc('45000000-0000-4000-8000-000000000001', 1, 90);
  r record;
  n bigint;
BEGIN
  BEGIN
    PERFORM * FROM public.products;
    RAISE EXCEPTION 'FAIL: SELECT * on products allowed (cost_price exposed)';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF (SELECT count(*) FROM app.product_costs(ARRAY['45000000-0000-4000-8000-000000000001'::uuid])) <> 0 THEN
    RAISE EXCEPTION 'FAIL: sales_rep read cost through product_costs';
  END IF;
  SELECT count(*) INTO n FROM public.orders;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sales_rep reads orders they did not create (%)', n; END IF;
  SELECT count(*) INTO n FROM public.invoices;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sales_rep reads invoices they did not create'; END IF;
  BEGIN
    PERFORM app.rpc_order_create(jsonb_build_object('channel', 'manual', 'warehouse_id', '35000000-0000-4000-8000-000000000001',
      'lines', d->'lines', 'totals', d->'totals'), 'p5a-rep-order1');
    RAISE EXCEPTION 'FAIL: sales_rep created an order';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_invoice_void(current_setting('t5a.inv1')::uuid, 'rep', 'p5a-rep-void-1');
    RAISE EXCEPTION 'FAIL: sales_rep voided an invoice';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- POS at list price works; any price override is refused.
  SELECT * INTO r FROM app.rpc_pos_session_open('65000000-0000-4000-8000-000000000002', 0, 'p5a-rep-sess-01');
  SELECT * INTO r FROM app.rpc_pos_checkout(jsonb_build_object('register_id', '65000000-0000-4000-8000-000000000002',
    'lines', d->'lines', 'totals', d->'totals', 'payments', '[{"method": "card", "amount": "118"}]'::jsonb), 'p5a-rep-pos-01');
  IF r.grand_total <> 118 THEN RAISE EXCEPTION 'FAIL: sales_rep list-price bill %', r; END IF;
  BEGIN
    PERFORM app.rpc_pos_checkout(jsonb_build_object('register_id', '65000000-0000-4000-8000-000000000002',
      'lines', d_cheap->'lines', 'totals', d_cheap->'totals', 'payments', '[{"method": "card", "amount": "106.20"}]'::jsonb),
      'p5a-rep-pos-02');
    RAISE EXCEPTION 'FAIL: sales_rep overrode a price';
  EXCEPTION WHEN SQLSTATE 'OM046' THEN NULL;
  END;
  SELECT count(*) INTO n FROM public.orders;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: sales_rep should see exactly their own POS order (%)', n; END IF;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Viewer: reads money, writes nothing
-- ---------------------------------------------------------------------------
SELECT public.t5a_as('25000000-0000-4000-8000-000000000005', '15000000-0000-4000-8000-00000000000a');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  IF (SELECT count(*) FROM public.invoices) = 0 THEN RAISE EXCEPTION 'FAIL: viewer cannot read invoices'; END IF;
  BEGIN
    PERFORM app.rpc_payment_record(current_setting('t5a.inv1')::uuid, 'cash', 1, NULL, NULL, 'p5a-view-pay-1');
    RAISE EXCEPTION 'FAIL: viewer recorded a payment';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.b2b_accounts SET credit_limit = 1000000;
    IF FOUND THEN RAISE EXCEPTION 'FAIL: viewer raised a credit limit'; END IF;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Tenant B: complete isolation from tenant A documents
-- ---------------------------------------------------------------------------
SELECT public.t5a_as('25000000-0000-4000-8000-000000000006', '15000000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.orders;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: tenant B sees tenant A orders'; END IF;
  SELECT count(*) INTO n FROM public.invoices;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: tenant B sees tenant A invoices'; END IF;
  BEGIN
    PERFORM app.rpc_invoice_issue(current_setting('t5a.order3')::uuid, 'proforma', NULL, false, NULL, 'p5a-b-inv-0001');
    RAISE EXCEPTION 'FAIL: tenant B issued a document on tenant A order';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_payment_record(current_setting('t5a.inv1')::uuid, 'cash', 1, NULL, NULL, 'p5a-b-pay-0001');
    RAISE EXCEPTION 'FAIL: tenant B paid a tenant A invoice';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_pos_session_open('65000000-0000-4000-8000-000000000001', 0, 'p5a-b-sess-0001');
    RAISE EXCEPTION 'FAIL: tenant B opened tenant A register';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    INSERT INTO public.b2b_accounts (tenant_id, name) VALUES ('15000000-0000-4000-8000-00000000000a', 'Cross');
    RAISE EXCEPTION 'FAIL: cross-tenant B2B account insert';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- Admin: marketplace orders are invoiced by the channel; P3 delete queues listing deactivation.
SELECT public.t5a_as('25000000-0000-4000-8000-000000000001', '15000000-0000-4000-8000-00000000000a');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  BEGIN
    PERFORM app.rpc_invoice_issue(current_setting('t5a.mko')::uuid, 'tax_invoice', NULL, false, NULL, 'p5a-mko-inv-01');
    RAISE EXCEPTION 'FAIL: ERP invoice on a marketplace order';
  EXCEPTION WHEN SQLSTATE 'OM043' THEN NULL;
  END;
  UPDATE public.products SET deleted_at = now() WHERE id = '45000000-0000-4000-8000-000000000003';
END $$;
RESET ROLE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.sync_jobs WHERE listing_id = '95000000-0000-4000-8000-000000000003'
                 AND job_type = 'listing_deactivate' AND status = 'queued') THEN
    RAISE EXCEPTION 'FAIL: product soft delete did not queue listing_deactivate';
  END IF;
END $$;

SELECT ok(true, 'all Phase 5A order / POS / invoice / sync assertions passed');
SELECT * FROM finish();
ROLLBACK;
