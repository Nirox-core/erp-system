-- Phase 5B: sales_rep RLS, price lists, quotation margin guardrail, public links, soft reservation,
-- revisions and idempotent conversion. Same convention as phase5a: each DO block RAISEs 'FAIL: ...'.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);
-- 6.6: marketplace fan-out is flushed at commit; this suite checks the queue inside one transaction.
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels,
                          max_monthly_orders, max_pos_registers)
VALUES ('c5b00000-0000-4000-8000-000000000001', 'p5b-test', 'P5B Test', false, 50, 5, 20, 3, 500, 2);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode) VALUES
  ('1b000000-0000-4000-8000-00000000000a', 'p5b-test-a', 'P5B Test A', 'IN', 'INR', true),
  ('1b000000-0000-4000-8000-00000000000b', 'p5b-test-b', 'P5B Test B', 'IN', 'INR', false);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('1b000000-0000-4000-8000-00000000000a', 'c5b00000-0000-4000-8000-000000000001', 'active'),
  ('1b000000-0000-4000-8000-00000000000b', 'c5b00000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('2b000000-0000-4000-8000-000000000001', 'admin@p5b.test'),
  ('2b000000-0000-4000-8000-000000000002', 'ops@p5b.test'),
  ('2b000000-0000-4000-8000-000000000003', 'wh@p5b.test'),
  ('2b000000-0000-4000-8000-000000000004', 'rep1@p5b.test'),
  ('2b000000-0000-4000-8000-000000000005', 'viewer@p5b.test'),
  ('2b000000-0000-4000-8000-000000000006', 'adminb@p5b.test'),
  ('2b000000-0000-4000-8000-000000000007', 'rep2@p5b.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('1b000000-0000-4000-8000-00000000000a', '2b000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('1b000000-0000-4000-8000-00000000000a', '2b000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('1b000000-0000-4000-8000-00000000000a', '2b000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('1b000000-0000-4000-8000-00000000000a', '2b000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('1b000000-0000-4000-8000-00000000000a', '2b000000-0000-4000-8000-000000000007', 'sales_rep'),
  ('1b000000-0000-4000-8000-00000000000a', '2b000000-0000-4000-8000-000000000005', 'viewer'),
  ('1b000000-0000-4000-8000-00000000000b', '2b000000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('3b000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('3b000000-0000-4000-8000-00000000000b', '1b000000-0000-4000-8000-00000000000b', 'WB', 'WH B');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('1b000000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "tax_id": "27AAAAA0000A1Z5"}'),
  ('1b000000-0000-4000-8000-00000000000b', 'GST', 'IN', 'IN_GST', true, '{"default_rate": "18"}');
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, mrp, selling_price, hsn_sac, track_inventory) VALUES
  ('4b000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-00000000000a', 'P1', 'Product 1', 40, 120, 100, '6109', true),
  ('4b000000-0000-4000-8000-000000000002', '1b000000-0000-4000-8000-00000000000a', 'P2', 'No cost', NULL, 60, 50, '6109', true),
  ('4b000000-0000-4000-8000-00000000000b', '1b000000-0000-4000-8000-00000000000b', 'PB', 'Product B', 10, 20, 20, NULL, true);
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key) VALUES
  ('1b000000-0000-4000-8000-00000000000a', '3b000000-0000-4000-8000-000000000001', '4b000000-0000-4000-8000-000000000001', 'available', 20, 0, 'opening', 'p5b-seed-p1');
INSERT INTO public.b2b_accounts (id, tenant_id, name, tax_id, credit_limit, credit_terms, place_of_supply, country_code, assigned_user_id) VALUES
  ('5b000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-00000000000a', 'Rep1 Account', '27BBBBB1111B1Z5', 100000, 'net_30', '27', 'IN',
   '2b000000-0000-4000-8000-000000000004'),
  ('5b000000-0000-4000-8000-00000000000b', '1b000000-0000-4000-8000-00000000000b', 'B Account', NULL, NULL, 'due_on_receipt', NULL, 'IN', NULL);
INSERT INTO public.crm_leads (id, tenant_id, title, assigned_user_id) VALUES
  ('6b000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-00000000000a', 'Lead rep1', '2b000000-0000-4000-8000-000000000004'),
  ('6b000000-0000-4000-8000-000000000002', '1b000000-0000-4000-8000-00000000000a', 'Lead rep2', '2b000000-0000-4000-8000-000000000007'),
  ('6b000000-0000-4000-8000-00000000000b', '1b000000-0000-4000-8000-00000000000b', 'Lead B', NULL);
INSERT INTO public.crm_contacts (id, tenant_id, lead_id, full_name) VALUES
  ('7b000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-00000000000a', '6b000000-0000-4000-8000-000000000001', 'Contact 1'),
  ('7b000000-0000-4000-8000-000000000002', '1b000000-0000-4000-8000-00000000000a', '6b000000-0000-4000-8000-000000000002', 'Contact 2');
INSERT INTO public.crm_deals (id, tenant_id, lead_id, name, assigned_user_id, stage, currency) VALUES
  ('8b000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-00000000000a', '6b000000-0000-4000-8000-000000000001', 'Deal 1', '2b000000-0000-4000-8000-000000000004', 'qualification', 'INR'),
  ('8b000000-0000-4000-8000-000000000002', '1b000000-0000-4000-8000-00000000000a', '6b000000-0000-4000-8000-000000000002', 'Deal 2', '2b000000-0000-4000-8000-000000000007', 'qualification', 'INR');
INSERT INTO public.crm_activities (tenant_id, lead_id, activity_type, subject) VALUES
  ('1b000000-0000-4000-8000-00000000000a', '6b000000-0000-4000-8000-000000000001', 'call', 'A1'),
  ('1b000000-0000-4000-8000-00000000000a', '6b000000-0000-4000-8000-000000000002', 'call', 'A2');
INSERT INTO public.exchange_rates (tenant_id, base_currency, quote_currency, rate) VALUES
  ('1b000000-0000-4000-8000-00000000000a', 'USD', 'INR', 80);

-- A live sandbox listing for P1: quoting must never push stock; a hold or a sale must.
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, stock_warehouse_ids) VALUES
  ('ab000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox',
   ARRAY['3b000000-0000-4000-8000-000000000001']::uuid[]);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('bb000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-00000000000a', '4b000000-0000-4000-8000-000000000001',
   'ab000000-0000-4000-8000-000000000001', 'SHOP-P1');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('cb000000-0000-4000-8000-000000000001', '1b000000-0000-4000-8000-00000000000a', 'ab000000-0000-4000-8000-000000000001',
   'bb000000-0000-4000-8000-000000000001', '4b000000-0000-4000-8000-000000000001', 'live');
DELETE FROM public.sync_jobs WHERE tenant_id = '1b000000-0000-4000-8000-00000000000a';

GRANT app_login TO postgres;
CREATE FUNCTION public.t5b_as(p_user uuid, p_tenant uuid DEFAULT '1b000000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(p_user, p_tenant);
END $$;
CREATE FUNCTION public.t5b_none() RETURNS void LANGUAGE sql AS $$
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  SELECT set_config('app.current_tenant_id', '', true), set_config('app.current_role', '', true);
  SELECT NULL::void;
$$;
-- One line at 18% (CGST + SGST), tax exclusive, INR unless told otherwise.
CREATE FUNCTION public.t5b_quote(p_product uuid, p_qty numeric, p_price numeric, p_extra jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE sql AS $$
  WITH v AS (SELECT round(p_qty * p_price, 2) AS taxable), t AS (SELECT taxable, round(taxable * 0.09, 2) AS half FROM v)
  SELECT jsonb_build_object(
    'buyer', '{"name": "Asha Traders", "email": "buyer@example.test"}'::jsonb, 'internal_notes', 'SECRET-NOTE-XYZ', 'buyer_notes', 'Hello',
    'warehouse_id', '3b000000-0000-4000-8000-000000000001', 'place_of_supply', '27',
    'lines', jsonb_build_array(jsonb_build_object('product_id', p_product, 'quantity', p_qty, 'unit_price', p_price, 'discount', 0,
      'mrp', '120', 'list_unit_price', '100', 'price_source', 'override',
      'taxable_value', taxable, 'tax_rate', 18, 'tax_amount', half * 2, 'line_total', taxable + half * 2,
      'tax_components', jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', 9, 'amount', half),
                                          jsonb_build_object('code', 'SGST', 'rate', 9, 'amount', half)))),
    'totals', jsonb_build_object('subtotal', taxable, 'tax_total', half * 2, 'discount_total', 0, 'rounding_adjustment', 0,
                                 'shipping_total', 0, 'grand_total', taxable + half * 2)) || p_extra
  FROM t
$$;
CREATE FUNCTION public.t5b_bal() RETURNS public.stock_balances LANGUAGE sql SECURITY DEFINER AS $$
  SELECT * FROM public.stock_balances WHERE warehouse_id = '3b000000-0000-4000-8000-000000000001'
    AND product_id = '4b000000-0000-4000-8000-000000000001'
$$;
CREATE FUNCTION public.t5b_upd(p_id uuid) RETURNS timestamptz LANGUAGE sql SECURITY DEFINER AS $$
  SELECT updated_at FROM public.quotations WHERE id = p_id
$$;

-- ---------------------------------------------------------------------------
-- Static privilege surface
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner, p.proacl::text AS acl
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'app' AND (p.proname LIKE 'rpc_quote%' OR p.proname LIKE 'public_quote%' OR p.proname IN ('quote_margins', 'quote_min_margin'))
  LOOP
    IF NOT r.prosecdef OR NOT ('search_path=""' = ANY (r.proconfig)) OR r.acl ~ '[{,]=' THEN
      RAISE EXCEPTION 'FAIL: % is not a locked-down definer (%)', r.proname, r.acl;
    END IF;
  END LOOP;
  IF has_function_privilege('app_runtime', 'app.public_quote_get(text, text)', 'EXECUTE')
     OR has_function_privilege('anon', 'app.public_quote_get(text, text)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.public_quote_resolve(text, text)', 'EXECUTE')
     OR has_function_privilege('audit_writer', 'app.public_quote_resolve(text, text)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.quote_apply_margin(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.quote_apply_response(uuid, uuid, text, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: internal / public quote function reachable from the wrong role';
  END IF;
  IF to_regprocedure('app.rpc_quote_convert_stub(uuid, text)') IS NOT NULL THEN RAISE EXCEPTION 'FAIL: Phase 1 stub still there'; END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Admin: price lists, settings, a quote for rep2, cross-tenant references
-- ---------------------------------------------------------------------------
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_list uuid := '9b000000-0000-4000-8000-000000000001';
  r record;
BEGIN
  INSERT INTO public.price_lists (id, tenant_id, name, currency, is_default)
  VALUES (v_list, '1b000000-0000-4000-8000-00000000000a', 'Wholesale', 'INR', true);
  INSERT INTO public.price_list_items (tenant_id, price_list_id, product_id, min_qty, unit_price) VALUES
    ('1b000000-0000-4000-8000-00000000000a', v_list, '4b000000-0000-4000-8000-000000000001', 1, 95),
    ('1b000000-0000-4000-8000-00000000000a', v_list, '4b000000-0000-4000-8000-000000000001', 10, 90);
  BEGIN
    INSERT INTO public.price_list_items (tenant_id, price_list_id, product_id, min_qty, unit_price)
    VALUES ('1b000000-0000-4000-8000-00000000000a', v_list, '4b000000-0000-4000-8000-000000000001', 10, 80);
    RAISE EXCEPTION 'FAIL: duplicate quantity break accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.price_list_items (tenant_id, price_list_id, product_id, min_qty, unit_price)
    VALUES ('1b000000-0000-4000-8000-00000000000a', v_list, '4b000000-0000-4000-8000-00000000000b', 1, 80);
    RAISE EXCEPTION 'FAIL: foreign product on a price list';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    INSERT INTO public.crm_leads (tenant_id, title, b2b_account_id)
    VALUES ('1b000000-0000-4000-8000-00000000000a', 'x', '5b000000-0000-4000-8000-00000000000b');
    RAISE EXCEPTION 'FAIL: foreign account on a lead';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    INSERT INTO public.crm_leads (tenant_id, title, assigned_user_id)
    VALUES ('1b000000-0000-4000-8000-00000000000a', 'x', '2b000000-0000-4000-8000-000000000006');
    RAISE EXCEPTION 'FAIL: lead assigned to a non-member';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  INSERT INTO public.quote_settings (tenant_id, min_margin_pct) VALUES ('1b000000-0000-4000-8000-00000000000a', 20);
  IF app.quote_min_margin() <> 20 THEN RAISE EXCEPTION 'FAIL: floor not readable by admin'; END IF;

  SELECT * INTO r FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 1, 100,
    '{"deal_id": "8b000000-0000-4000-8000-000000000002", "assigned_user_id": "2b000000-0000-4000-8000-000000000007"}'), 'p5b-q-rep2');
  IF r.quote_number <> 'QT-000001' OR r.status <> 'draft' OR r.margin_status <> 'ok' THEN RAISE EXCEPTION 'FAIL: first quote %', r; END IF;
  PERFORM set_config('t5b.q_rep2', r.quotation_id::text, true);
  -- Linked to rep1's B2B account only: visible to rep1 through the account, no deal needed.
  SELECT * INTO r FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 1, 100,
    '{"b2b_account_id": "5b000000-0000-4000-8000-000000000001"}'), 'p5b-q-acct');
  IF r.quote_number <> 'QT-000002' THEN RAISE EXCEPTION 'FAIL: numbering is not gap-free (%)', r.quote_number; END IF;
  PERFORM set_config('t5b.q_acct', r.quotation_id::text, true);
  -- Linked to rep1's lead only.
  SELECT * INTO r FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 1, 100,
    '{"lead_id": "6b000000-0000-4000-8000-000000000001"}'), 'p5b-q-lead');
  PERFORM set_config('t5b.q_lead', r.quotation_id::text, true);
  BEGIN
    PERFORM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-00000000000b', 1, 100), 'p5b-q-foreign');
    RAISE EXCEPTION 'FAIL: foreign product quoted';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_quote_save(jsonb_set(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 1, 100), '{totals,grand_total}', '1'), 'p5b-q-tamper');
    RAISE EXCEPTION 'FAIL: tampered total accepted';
  EXCEPTION WHEN SQLSTATE 'OM047' THEN NULL;
  END;
  IF (public.t5b_bal()).available <> 20 OR (public.t5b_bal()).reserved <> 0 THEN RAISE EXCEPTION 'FAIL: creating quotes moved stock'; END IF;
  BEGIN
    UPDATE public.quotations SET status = 'accepted';
    RAISE EXCEPTION 'FAIL: direct quotation write';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- sales_rep 1: isolation, hidden cost, no self-approval
-- ---------------------------------------------------------------------------
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000004');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
  r record;
  q text;
BEGIN
  IF (SELECT string_agg(title, ',') FROM public.crm_leads) <> 'Lead rep1' THEN RAISE EXCEPTION 'FAIL: rep sees other leads'; END IF;
  IF (SELECT string_agg(name, ',') FROM public.crm_deals) <> 'Deal 1' THEN RAISE EXCEPTION 'FAIL: rep sees other deals'; END IF;
  IF (SELECT string_agg(full_name, ',') FROM public.crm_contacts) <> 'Contact 1' THEN RAISE EXCEPTION 'FAIL: rep sees other contacts'; END IF;
  IF (SELECT string_agg(subject, ',') FROM public.crm_activities) <> 'A1' THEN RAISE EXCEPTION 'FAIL: rep sees other activities'; END IF;
  SELECT count(*) INTO n FROM public.quotations;
  IF n <> 2 OR EXISTS (SELECT 1 FROM public.quotations WHERE id = current_setting('t5b.q_rep2')::uuid) THEN
    RAISE EXCEPTION 'FAIL: rep quote scope wrong (%)', n;
  END IF;
  IF (SELECT count(*) FROM public.quotation_items) <> 2 THEN RAISE EXCEPTION 'FAIL: rep item scope wrong'; END IF;

  -- History: assigned lead / account is enough, no deal row; someone else's quote stays hidden.
  IF NOT app.entity_history_assigned('quotation', current_setting('t5b.q_acct')) OR NOT app.entity_history_assigned('quotation', current_setting('t5b.q_lead')) THEN
    RAISE EXCEPTION 'FAIL: rep cannot see history of a quote linked to an assigned lead / account';
  END IF;
  IF app.entity_history_assigned('quotation', current_setting('t5b.q_rep2')) OR app.entity_history_assigned('crm_lead', '6b000000-0000-4000-8000-000000000002') THEN
    RAISE EXCEPTION 'FAIL: rep sees history of unassigned records';
  END IF;

  -- Cost and margin are unreachable on every path.
  FOREACH q IN ARRAY ARRAY[
    'SELECT cost_price FROM public.products', 'SELECT cost_price FROM public.quotation_items', 'SELECT margin_pct FROM public.quotation_items',
    'SELECT margin_pct FROM public.quotations', 'SELECT cost_total FROM public.quotations', 'SELECT public_token_hash FROM public.quotations',
    'SELECT min_margin_pct FROM public.quote_settings',
    'UPDATE public.quotations SET margin_decision = ''approved''', 'DELETE FROM public.quotation_revisions'] LOOP
    BEGIN
      EXECUTE q;
      RAISE EXCEPTION 'FAIL: rep could run %', q;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  IF EXISTS (SELECT 1 FROM app.quote_margins(ARRAY[current_setting('t5b.q_acct')::uuid])) OR app.quote_min_margin() IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: rep read margins through the helper';
  END IF;

  -- Cannot hand over, take over, or create for someone else.
  UPDATE public.crm_leads SET title = 'hijack' WHERE id = '6b000000-0000-4000-8000-000000000002';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: rep updated an unassigned lead'; END IF;
  BEGIN
    UPDATE public.crm_leads SET assigned_user_id = '2b000000-0000-4000-8000-000000000007' WHERE id = '6b000000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'FAIL: rep reassigned a lead';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.crm_leads (tenant_id, title, assigned_user_id) VALUES ('1b000000-0000-4000-8000-00000000000a', 'x', '2b000000-0000-4000-8000-000000000007');
    RAISE EXCEPTION 'FAIL: rep created a lead for someone else';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.price_list_items (tenant_id, price_list_id, product_id, min_qty, unit_price)
    VALUES ('1b000000-0000-4000-8000-00000000000a', '9b000000-0000-4000-8000-000000000001', '4b000000-0000-4000-8000-000000000001', 5, 1);
    RAISE EXCEPTION 'FAIL: rep changed a price list';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_adjust('3b000000-0000-4000-8000-000000000001', '4b000000-0000-4000-8000-000000000001', 'available', 1, 'receipt', NULL, NULL, 'p5b-rep-stock');
    RAISE EXCEPTION 'FAIL: rep wrote stock';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  IF (SELECT count(*) FROM public.stock_balances) = 0 THEN RAISE EXCEPTION 'FAIL: rep has no read-only stock availability'; END IF;

  -- Linking a quote to another rep's deal / lead is refused like a missing record.
  BEGIN
    PERFORM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 1, 100, '{"deal_id": "8b000000-0000-4000-8000-000000000002"}'), 'p5b-rep-deal2');
    RAISE EXCEPTION 'FAIL: rep quoted on an unassigned deal';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;

  -- 45 against cost 40 = 11.1% < 20% floor.
  SELECT * INTO r FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 2, 45,
    '{"deal_id": "8b000000-0000-4000-8000-000000000001", "reserve_on_accept": true, "assigned_user_id": "2b000000-0000-4000-8000-000000000007"}'), 'p5b-rep-low1');
  IF r.margin_status <> 'below_floor' OR NOT r.requires_margin_approval THEN RAISE EXCEPTION 'FAIL: below-floor quote not flagged %', r; END IF;
  PERFORM set_config('t5b.q', r.quotation_id::text, true);
  IF (SELECT assigned_user_id FROM public.quotations WHERE id = r.quotation_id) <> '2b000000-0000-4000-8000-000000000004' THEN
    RAISE EXCEPTION 'FAIL: rep assigned a quote to someone else';
  END IF;
  -- A product without a cost sold under the catalog price also needs a manager; at catalog price it does not.
  IF (SELECT margin_status FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000002', 1, 49), 'p5b-rep-nocost1')) <> 'below_floor'
     OR (SELECT margin_status FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000002', 1, 50), 'p5b-rep-nocost2')) <> 'ok' THEN
    RAISE EXCEPTION 'FAIL: unknown-cost rule';
  END IF;
  BEGIN
    PERFORM app.rpc_quote_send(r.quotation_id, r.updated_at, repeat('a', 64), NULL);
    RAISE EXCEPTION 'FAIL: below-floor quote sent without approval';
  EXCEPTION WHEN SQLSTATE 'OM052' THEN NULL;
  END;
  SELECT * INTO r FROM app.rpc_quote_transition(r.quotation_id, r.updated_at, 'submit_margin', NULL);
  IF r.status <> 'pending_margin_approval' THEN RAISE EXCEPTION 'FAIL: submit %', r; END IF;
  BEGIN
    PERFORM app.rpc_quote_margin_decide(r.quotation_id, r.updated_at, true, 'me');
    RAISE EXCEPTION 'FAIL: rep approved own margin';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_quote_send(r.quotation_id, r.updated_at, repeat('a', 64), NULL);
    RAISE EXCEPTION 'FAIL: pending quote sent';
  EXCEPTION WHEN SQLSTATE 'OM050' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_quote_convert(r.quotation_id, r.updated_at, 'sales_order', NULL, NULL, false, NULL, 'p5b-rep-conv');
    RAISE EXCEPTION 'FAIL: rep converted a quote';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_quote_transition(current_setting('t5b.q_rep2')::uuid, public.t5b_upd(current_setting('t5b.q_rep2')::uuid), 'cancel', NULL);
    RAISE EXCEPTION 'FAIL: rep cancelled an unassigned quote';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
END $$;
RESET ROLE;

-- viewer reads, never writes; warehouse staff see no CRM; tenant B sees nothing of A.
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000005');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  IF (SELECT count(*) FROM public.crm_leads) <> 2 THEN RAISE EXCEPTION 'FAIL: viewer read'; END IF;
  IF EXISTS (SELECT 1 FROM app.quote_margins(ARRAY(SELECT id FROM public.quotations))) THEN RAISE EXCEPTION 'FAIL: viewer sees margins'; END IF;
  BEGIN
    INSERT INTO public.crm_leads (tenant_id, title) VALUES ('1b000000-0000-4000-8000-00000000000a', 'x');
    RAISE EXCEPTION 'FAIL: viewer wrote a lead';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 1, 100), 'p5b-viewer-q');
    RAISE EXCEPTION 'FAIL: viewer created a quote';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000003');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.crm_leads) OR EXISTS (SELECT 1 FROM public.quotations) OR EXISTS (SELECT 1 FROM public.quotation_items)
     OR EXISTS (SELECT 1 FROM public.price_lists) OR EXISTS (SELECT 1 FROM public.v_crm_quote_funnel) THEN
    RAISE EXCEPTION 'FAIL: warehouse staff see CRM data';
  END IF;
END $$;
RESET ROLE;
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000006', '1b000000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.quotations) OR EXISTS (SELECT 1 FROM app.quote_margins(ARRAY[current_setting('t5b.q')::uuid])) THEN
    RAISE EXCEPTION 'FAIL: cross-tenant quote visible';
  END IF;
  BEGIN
    PERFORM app.rpc_quote_margin_decide(current_setting('t5b.q')::uuid, now(), true, NULL);
    RAISE EXCEPTION 'FAIL: cross-tenant approval';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_quote_sandbox_respond(current_setting('t5b.q')::uuid, 'accept', NULL);
    RAISE EXCEPTION 'FAIL: simulator outside sandbox mode';
  EXCEPTION WHEN SQLSTATE 'OM050' THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Operations manager: sees cost, rejects with a reason, approves, sends
-- ---------------------------------------------------------------------------
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000002');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v uuid := current_setting('t5b.q')::uuid;
  r record;
BEGIN
  SELECT * INTO r FROM app.quote_margins(ARRAY[v]) WHERE item_id IS NULL;
  IF r.cost_price <> 80 OR r.margin_pct <> 11.1111 THEN RAISE EXCEPTION 'FAIL: manager margin %', r; END IF;
  BEGIN
    PERFORM app.rpc_quote_margin_decide(v, public.t5b_upd(v), false, '  ');
    RAISE EXCEPTION 'FAIL: rejected without a reason';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_quote_margin_decide(v, public.t5b_upd(v) - interval '1 second', true, NULL);
    RAISE EXCEPTION 'FAIL: stale approval';
  EXCEPTION WHEN SQLSTATE 'OM041' THEN NULL;
  END;
  SELECT * INTO r FROM app.rpc_quote_margin_decide(v, public.t5b_upd(v), true, 'strategic');
  IF r.status <> 'approved' THEN RAISE EXCEPTION 'FAIL: approve %', r; END IF;
  SELECT * INTO r FROM app.rpc_quote_send(v, public.t5b_upd(v), encode(sha256('tok-1'), 'hex'), NULL);
  IF r.status <> 'sent' OR r.tenant_slug <> 'p5b-test-a' THEN RAISE EXCEPTION 'FAIL: send %', r; END IF;
  IF (SELECT stage FROM public.crm_deals WHERE id = '8b000000-0000-4000-8000-000000000001') <> 'proposal' THEN RAISE EXCEPTION 'FAIL: deal not advanced'; END IF;
  BEGIN
    PERFORM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 2, 45,
      jsonb_build_object('quotation_id', v, 'expected_updated_at', public.t5b_upd(v))), 'p5b-edit-sent');
    RAISE EXCEPTION 'FAIL: sent quote edited in place';
  EXCEPTION WHEN SQLSTATE 'OM050' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_quote_convert(v, public.t5b_upd(v), 'sales_order', NULL, NULL, false, NULL, 'p5b-conv-early');
    RAISE EXCEPTION 'FAIL: unaccepted quote converted';
  EXCEPTION WHEN SQLSTATE 'OM050' THEN NULL;
  END;
  -- The public surface is closed to tenant sessions.
  BEGIN
    PERFORM app.public_quote_get('p5b-test-a', encode(sha256('tok-1'), 'hex'));
    RAISE EXCEPTION 'FAIL: tenant session used the public function';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---------------------------------------------------------------------------
-- Public link (audit_writer, no context)
-- ---------------------------------------------------------------------------
SELECT public.t5b_none();
SET LOCAL ROLE audit_writer;
DO $$
DECLARE
  h text := encode(sha256('tok-1'), 'hex');
  j jsonb;
BEGIN
  j := app.public_quote_get('p5b-test-a', h);
  IF j->>'state' <> 'open' OR j->>'grand_total' <> '106.2000' OR jsonb_array_length(j->'lines') <> 1 THEN RAISE EXCEPTION 'FAIL: public read %', j; END IF;
  IF j::text ~* 'cost|margin|internal|floor|SECRET-NOTE|assigned|reserv|quotation_id|product_id|token' THEN RAISE EXCEPTION 'FAIL: public payload leaks %', j; END IF;
  IF app.public_quote_get('p5b-test-b', h) IS NOT NULL OR app.public_quote_get('p5b-test-a', encode(sha256('nope'), 'hex')) IS NOT NULL
     OR app.public_quote_get('p5b-test-a', 'tok-1') IS NOT NULL OR app.public_quote_get('p5b-test-a', NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: wrong slug / hash resolved';
  END IF;
  BEGIN
    PERFORM 1 FROM public.quotations;
    RAISE EXCEPTION 'FAIL: audit_writer reads quotations';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.public_quote_respond('p5b-test-a', h, 'request_changes', 'Asha', '  ', NULL);
    RAISE EXCEPTION 'FAIL: change request without a message';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM app.public_quote_respond('p5b-test-a', h, 'convert', 'Asha', 'x', NULL);
    RAISE EXCEPTION 'FAIL: unknown public action';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM app.public_quote_respond('p5b-test-a', repeat('0', 64), 'accept', 'Asha', NULL, NULL);
    RAISE EXCEPTION 'FAIL: unknown link accepted';
  EXCEPTION WHEN SQLSTATE 'OM053' THEN NULL;
  END;
  IF NOT (app.public_quote_respond('p5b-test-a', h, 'request_changes', 'Asha', 'Cheaper please', NULL)->>'applied')::boolean
     OR (app.public_quote_respond('p5b-test-a', h, 'request_changes', 'Asha', 'Cheaper please', NULL)->>'applied')::boolean THEN
    RAISE EXCEPTION 'FAIL: change request / repeat';
  END IF;
  IF app.public_quote_get('p5b-test-a', h)->>'state' <> 'revision_requested' THEN RAISE EXCEPTION 'FAIL: state after change request'; END IF;
END $$;
RESET ROLE;
DO $$
DECLARE
  v text := current_setting('t5b.q');
BEGIN
  IF (SELECT count(*) FROM public.audit_logs WHERE entity_id = v AND actor_type = 'public_link' AND action = 'quote.revision_requested') <> 1 THEN
    RAISE EXCEPTION 'FAIL: public link audit rows';
  END IF;
  IF (SELECT count(*) FROM public.notifications WHERE event_type = 'quote.revision_requested' AND tenant_id = '1b000000-0000-4000-8000-00000000000a') <> 1 THEN
    RAISE EXCEPTION 'FAIL: notification missing or duplicated';
  END IF;
  IF (SELECT stage FROM public.crm_deals WHERE id = '8b000000-0000-4000-8000-000000000001') <> 'negotiation' THEN RAISE EXCEPTION 'FAIL: deal stage'; END IF;
  IF (public.t5b_bal()).reserved <> 0 THEN RAISE EXCEPTION 'FAIL: stock moved before acceptance'; END IF;
  IF EXISTS (SELECT 1 FROM public.sync_jobs WHERE tenant_id = '1b000000-0000-4000-8000-00000000000a') THEN
    RAISE EXCEPTION 'FAIL: quoting pushed inventory to a marketplace';
  END IF;
END $$;

-- Rep opens v2 at an OK price: old link dies, snapshot is kept and buyer-safe.
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000004');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v uuid := current_setting('t5b.q')::uuid;
  r record;
  s jsonb;
BEGIN
  SELECT * INTO r FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 2, 90, jsonb_build_object(
    'quotation_id', v, 'expected_updated_at', public.t5b_upd(v), 'revise', true, 'change_summary', 'new price', 'reserve_on_accept', true,
    'deal_id', '8b000000-0000-4000-8000-000000000001')), 'p5b-revise-1');
  IF r.revision <> 2 OR r.status <> 'draft' OR r.margin_status <> 'ok' OR r.quote_number <> (SELECT quote_number FROM public.quotations WHERE id = v) THEN
    RAISE EXCEPTION 'FAIL: revision %', r;
  END IF;
  SELECT snapshot INTO s FROM public.quotation_revisions WHERE quotation_id = v AND from_revision = 1 AND to_revision = 2;
  IF (s->>'grand_total')::numeric <> 106.2 OR s::text ~* 'cost|margin|internal|SECRET-NOTE' THEN RAISE EXCEPTION 'FAIL: snapshot %', s; END IF;
  SELECT * INTO r FROM app.rpc_quote_send(v, r.updated_at, encode(sha256('tok-2'), 'hex'), NULL);
  IF r.status <> 'sent' THEN RAISE EXCEPTION 'FAIL: rep cannot send an ok quote'; END IF;
  -- Revoke, then re-issue.
  PERFORM app.rpc_quote_transition(v, public.t5b_upd(v), 'revoke_link', NULL);
END $$;
RESET ROLE;
SELECT public.t5b_none();
SET LOCAL ROLE audit_writer;
DO $$
BEGIN
  IF app.public_quote_get('p5b-test-a', encode(sha256('tok-1'), 'hex')) IS NOT NULL THEN RAISE EXCEPTION 'FAIL: superseded link works'; END IF;
  IF app.public_quote_get('p5b-test-a', encode(sha256('tok-2'), 'hex')) IS NOT NULL THEN RAISE EXCEPTION 'FAIL: revoked link works'; END IF;
  BEGIN
    PERFORM app.public_quote_respond('p5b-test-a', encode(sha256('tok-2'), 'hex'), 'accept', 'Asha', NULL, NULL);
    RAISE EXCEPTION 'FAIL: revoked link accepted';
  EXCEPTION WHEN SQLSTATE 'OM053' THEN NULL;
  END;
END $$;
RESET ROLE;
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000004');
SET LOCAL ROLE app_runtime;
SELECT app.rpc_quote_send(current_setting('t5b.q')::uuid, public.t5b_upd(current_setting('t5b.q')::uuid), encode(sha256('tok-3'), 'hex'), NULL);
RESET ROLE;

-- Expired: number + state only, and no acceptance.
UPDATE public.quotations SET expires_at = now() - interval '1 minute' WHERE id = current_setting('t5b.q')::uuid;
SELECT public.t5b_none();
SET LOCAL ROLE audit_writer;
DO $$
DECLARE
  j jsonb := app.public_quote_get('p5b-test-a', encode(sha256('tok-3'), 'hex'));
BEGIN
  IF j->>'state' <> 'expired' OR j ? 'lines' OR j ? 'grand_total' OR j ? 'buyer' THEN RAISE EXCEPTION 'FAIL: expired payload %', j; END IF;
  BEGIN
    PERFORM app.public_quote_respond('p5b-test-a', encode(sha256('tok-3'), 'hex'), 'accept', 'Asha', NULL, NULL);
    RAISE EXCEPTION 'FAIL: expired quote accepted';
  EXCEPTION WHEN SQLSTATE 'OM053' THEN NULL;
  END;
END $$;
RESET ROLE;
UPDATE public.quotations SET expires_at = now() + interval '5 days' WHERE id = current_setting('t5b.q')::uuid;

-- Accept: soft reservation, deal won, one audit row however often the buyer clicks.
SET LOCAL ROLE audit_writer;
DO $$
BEGIN
  IF NOT (app.public_quote_respond('p5b-test-a', encode(sha256('tok-3'), 'hex'), 'accept', 'Asha', NULL, '{"channel": "web"}')->>'applied')::boolean THEN
    RAISE EXCEPTION 'FAIL: accept not applied';
  END IF;
  IF (app.public_quote_respond('p5b-test-a', encode(sha256('tok-3'), 'hex'), 'accept', 'Asha', NULL, NULL)->>'applied')::boolean THEN
    RAISE EXCEPTION 'FAIL: repeated accept applied';
  END IF;
  BEGIN
    PERFORM app.public_quote_respond('p5b-test-a', encode(sha256('tok-3'), 'hex'), 'request_changes', 'Asha', 'late', NULL);
    RAISE EXCEPTION 'FAIL: change request after acceptance';
  EXCEPTION WHEN SQLSTATE 'OM050' THEN NULL;
  END;
END $$;
RESET ROLE;
DO $$
DECLARE
  q public.quotations;
BEGIN
  SELECT * INTO q FROM public.quotations WHERE id = current_setting('t5b.q')::uuid;
  IF q.status <> 'accepted' OR q.accepted_via <> 'public' OR q.reservation_state <> 'reserved' THEN RAISE EXCEPTION 'FAIL: accepted row %', q; END IF;
  IF (public.t5b_bal()).available <> 18 OR (public.t5b_bal()).reserved <> 2 THEN RAISE EXCEPTION 'FAIL: soft reservation'; END IF;
  IF (SELECT stage FROM public.crm_deals WHERE id = q.deal_id) <> 'won' THEN RAISE EXCEPTION 'FAIL: deal not won'; END IF;
  -- The hold lowers Available, so the listing is re-pushed (and that works from a context-less public link).
  IF (SELECT count(*) FROM public.sync_jobs WHERE listing_id = 'cb000000-0000-4000-8000-000000000001' AND job_type = 'inventory_push') <> 1 THEN
    RAISE EXCEPTION 'FAIL: a hold taken by the public link did not queue an inventory push';
  END IF;
  IF (SELECT count(*) FROM public.audit_logs WHERE entity_id = q.id::text AND action = 'quote.accepted') <> 1 THEN RAISE EXCEPTION 'FAIL: accept audit'; END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Conversion (admin): once, prices kept, stock deducted exactly once
-- ---------------------------------------------------------------------------
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v uuid := current_setting('t5b.q')::uuid;
  v_seen timestamptz := public.t5b_upd(v);
  r record;
  r2 record;
  o record;
  v_id uuid;
  k text;
  v_low uuid;
BEGIN
  SELECT * INTO r FROM app.rpc_quote_convert(v, v_seen, 'tax_invoice', NULL, NULL, false, NULL, 'p5b-conv-1');
  IF r.replayed OR r.order_id IS NULL OR r.invoice_id IS NULL THEN RAISE EXCEPTION 'FAIL: convert %', r; END IF;
  IF (public.t5b_bal()).available <> 18 OR (public.t5b_bal()).reserved <> 0 THEN
    RAISE EXCEPTION 'FAIL: invoice conversion stock (% / %)', (public.t5b_bal()).available, (public.t5b_bal()).reserved;
  END IF;
  IF (SELECT grand_total FROM public.invoices WHERE id = r.invoice_id) <> (SELECT grand_total FROM public.quotations WHERE id = v)
     OR (SELECT unit_price FROM public.invoice_items WHERE invoice_id = r.invoice_id) <> 90
     OR (SELECT unit_price FROM public.order_items WHERE order_id = r.order_id) <> 90 THEN
    RAISE EXCEPTION 'FAIL: negotiated price / total not preserved';
  END IF;
  SELECT * INTO r2 FROM app.rpc_quote_convert(v, v_seen, 'tax_invoice', NULL, NULL, false, NULL, 'p5b-conv-1');
  IF NOT r2.replayed OR r2.order_id <> r.order_id OR r2.invoice_id <> r.invoice_id THEN RAISE EXCEPTION 'FAIL: replay %', r2; END IF;
  BEGIN
    PERFORM app.rpc_quote_convert(v, v_seen, 'sales_order', NULL, NULL, false, NULL, 'p5b-conv-2');
    RAISE EXCEPTION 'FAIL: double conversion';
  EXCEPTION WHEN SQLSTATE 'OM051' THEN NULL;
  END;
  IF (SELECT count(*) FROM public.orders WHERE source = 'quote') <> 1 OR (public.t5b_bal()).available <> 18 THEN RAISE EXCEPTION 'FAIL: second order / stock'; END IF;
  BEGIN
    PERFORM app.rpc_quote_transition(v, public.t5b_upd(v), 'delete', NULL);
    RAISE EXCEPTION 'FAIL: converted quote deleted';
  EXCEPTION WHEN SQLSTATE 'OM050' THEN NULL;
  END;

  -- The other three targets, via the sandbox simulator. Only the challan is a goods movement.
  FOREACH k IN ARRAY ARRAY['sales_order', 'proforma', 'delivery_challan'] LOOP
    SELECT * INTO r FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 1, 100,
      '{"b2b_account_id": "5b000000-0000-4000-8000-000000000001"}'), 'p5b-k-' || k);
    v_id := r.quotation_id;
    PERFORM app.rpc_quote_send(v_id, r.updated_at, encode(sha256(convert_to('tok-' || k, 'UTF8')), 'hex'), NULL);
    IF (SELECT status FROM app.rpc_quote_sandbox_respond(v_id, 'accept', NULL)) <> 'accepted' THEN RAISE EXCEPTION 'FAIL: simulator'; END IF;
    SELECT * INTO r FROM app.rpc_quote_convert(v_id, public.t5b_upd(v_id), k, NULL, NULL, false, NULL, 'p5b-conv-' || k);
    IF (r.invoice_id IS NULL) <> (k = 'sales_order') THEN RAISE EXCEPTION 'FAIL: % documents %', k, r; END IF;
  END LOOP;
  -- 20 - 2 (invoice) - 1 (challan) - 1 reserved by the sales order.
  IF (public.t5b_bal()).available <> 16 OR (public.t5b_bal()).reserved <> 1 THEN
    RAISE EXCEPTION 'FAIL: stock after conversions (% / %)', (public.t5b_bal()).available, (public.t5b_bal()).reserved;
  END IF;

  -- Locked FX: the quote keeps 80 although the rate moves to 90 before conversion.
  SELECT * INTO r FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 1, 2, '{"currency": "USD"}'), 'p5b-usd-1');
  IF r.margin_status <> 'ok' THEN RAISE EXCEPTION 'FAIL: USD margin not converted'; END IF;
  v_id := r.quotation_id;
  PERFORM app.rpc_quote_send(v_id, r.updated_at, encode(sha256('tok-usd'), 'hex'), NULL);
  PERFORM app.rpc_quote_sandbox_respond(v_id, 'accept', NULL);
  PERFORM set_config('t5b.q_usd', v_id::text, true);

  -- Reservation that cannot be covered: accepted, marked short, no stock moved.
  SELECT * INTO r FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 500, 100, '{"reserve_on_accept": true}'), 'p5b-short-1');
  v_low := r.quotation_id;
  PERFORM app.rpc_quote_send(v_low, r.updated_at, encode(sha256('tok-short'), 'hex'), NULL);
  PERFORM app.rpc_quote_sandbox_respond(v_low, 'accept', NULL);
  IF (SELECT reservation_state FROM public.quotations WHERE id = v_low) <> 'short' OR (public.t5b_bal()).available <> 16 THEN RAISE EXCEPTION 'FAIL: short reservation'; END IF;
  -- ... and an invoice for it rolls back completely.
  BEGIN
    PERFORM app.rpc_quote_convert(v_low, public.t5b_upd(v_low), 'tax_invoice', NULL, NULL, false, NULL, 'p5b-conv-short');
    RAISE EXCEPTION 'FAIL: oversold conversion';
  EXCEPTION WHEN SQLSTATE 'OM001' THEN NULL;
  END;
  IF (SELECT status FROM public.quotations WHERE id = v_low) <> 'accepted' THEN RAISE EXCEPTION 'FAIL: failed conversion left a trace'; END IF;

  -- Cancel gives a held reservation back.
  SELECT * INTO r FROM app.rpc_quote_save(public.t5b_quote('4b000000-0000-4000-8000-000000000001', 3, 100, '{"reserve_on_accept": true}'), 'p5b-cancel-1');
  PERFORM app.rpc_quote_send(r.quotation_id, r.updated_at, encode(sha256('tok-cancel'), 'hex'), NULL);
  PERFORM app.rpc_quote_sandbox_respond(r.quotation_id, 'accept', NULL);
  IF (public.t5b_bal()).reserved <> 4 THEN RAISE EXCEPTION 'FAIL: hold before cancel'; END IF;
  PERFORM app.rpc_quote_transition(r.quotation_id, public.t5b_upd(r.quotation_id), 'cancel', NULL);
  IF (public.t5b_bal()).reserved <> 1 OR (public.t5b_bal()).available <> 16 THEN RAISE EXCEPTION 'FAIL: cancel did not release'; END IF;
END $$;
RESET ROLE;
UPDATE public.exchange_rates SET rate = 90 WHERE tenant_id = '1b000000-0000-4000-8000-00000000000a';
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v uuid := current_setting('t5b.q_usd')::uuid;
  r record;
BEGIN
  SELECT * INTO r FROM app.rpc_quote_convert(v, public.t5b_upd(v), 'tax_invoice', NULL, NULL, false, NULL, 'p5b-conv-usd');
  IF (SELECT exchange_rate FROM public.orders WHERE id = r.order_id) <> 80 OR (SELECT exchange_rate FROM public.invoices WHERE id = r.invoice_id) <> 80
     OR (SELECT currency FROM public.invoices WHERE id = r.invoice_id) <> 'USD' THEN
    RAISE EXCEPTION 'FAIL: FX rate was not locked';
  END IF;
  IF (SELECT sum(quote_count) FROM public.v_crm_quote_funnel) <> (SELECT count(*) FROM public.quotations WHERE deleted_at IS NULL) THEN
    RAISE EXCEPTION 'FAIL: funnel view counts';
  END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
  UPDATE public.quotation_revisions SET change_summary = 'x';
  RAISE EXCEPTION 'FAIL: revisions are mutable';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;

-- Plan gate: price_lists switched off blocks price list writes.
INSERT INTO public.feature_flags (tenant_id, flag_key, enabled) VALUES ('1b000000-0000-4000-8000-00000000000a', 'price_lists', false);
SELECT public.t5b_as('2b000000-0000-4000-8000-000000000001');
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  INSERT INTO public.price_lists (tenant_id, name, currency) VALUES ('1b000000-0000-4000-8000-00000000000a', 'Blocked', 'INR');
  RAISE EXCEPTION 'FAIL: feature gate';
EXCEPTION WHEN SQLSTATE 'OM054' THEN NULL;
END $$;
RESET ROLE;

SELECT ok(true, 'Phase 5B CRM, price list, quotation, public link and conversion checks passed');
SELECT * FROM finish();
ROLLBACK;
