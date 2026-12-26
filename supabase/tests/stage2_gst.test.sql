-- Migration 035: tax categories, series stamps, marketplace line tax, e-way bill details, financial-year prefixes.
-- Each DO block RAISEs 'FAIL: ...' and stops the file; the `ok` after it names what held.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(12);

INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('ce000000-0000-4000-8000-000000000001', 'gst-test', 'GST Test', false, 50, 5, 20, 5, 500, 3);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, timezone, sandbox_mode, onboarding_completed_at, registered_address) VALUES
  ('1e000000-0000-4000-8000-00000000000a', 'gst-test-a', 'GST Test A', 'IN', 'INR', 'Asia/Kolkata', true, now(), '{"countryCode": "IN"}'),
  ('1e000000-0000-4000-8000-00000000000b', 'gst-test-b', 'GST Test B', 'IN', 'INR', 'Asia/Kolkata', true, now(), '{"countryCode": "IN"}'),
  ('1e000000-0000-4000-8000-00000000000c', 'gst-test-c', 'GST Test C', 'AE', 'AED', 'Asia/Dubai', true, now(), '{"countryCode": "AE"}');
INSERT INTO public.subscriptions (tenant_id, plan_id, status)
SELECT t, 'ce000000-0000-4000-8000-000000000001', 'active' FROM unnest(ARRAY['1e000000-0000-4000-8000-00000000000a', '1e000000-0000-4000-8000-00000000000b', '1e000000-0000-4000-8000-00000000000c']::uuid[]) t;
INSERT INTO public.users (id, email) SELECT ('2e000000-0000-4000-8000-00000000000' || n)::uuid, 'u' || n || '@gst.test' FROM generate_series(1, 7) n;
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('1e000000-0000-4000-8000-00000000000a', '2e000000-0000-4000-8000-000000000005', 'viewer'),
  ('1e000000-0000-4000-8000-00000000000b', '2e000000-0000-4000-8000-000000000006', 'tenant_admin'),
  ('1e000000-0000-4000-8000-00000000000c', '2e000000-0000-4000-8000-000000000007', 'tenant_admin');
INSERT INTO public.tax_profiles (id, tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('7e000000-0000-4000-8000-000000000001', '1e000000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"home_region": "27", "default_rate": "18", "rates": {"MILK": "0", "FUEL": "0", "PLAIN": "0"}, "rate_categories": {"milk": "exempt", "FUEL": "non_gst"}}');
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status) VALUES
  ('8e000000-0000-4000-8000-000000000001', '1e000000-0000-4000-8000-00000000000a', 'flipkart', 'IN', true, 'sandbox');
INSERT INTO public.orders (id, tenant_id, channel, channel_connection_id, source, currency, external_order_id, subtotal, tax_total, grand_total) VALUES
  ('5e000000-0000-4000-8000-000000000001', '1e000000-0000-4000-8000-00000000000a', 'flipkart', '8e000000-0000-4000-8000-000000000001', 'marketplace', 'INR', 'GST-1', 200, 36, 236),
  ('5e000000-0000-4000-8000-000000000002', '1e000000-0000-4000-8000-00000000000a', 'manual', NULL, 'manual', 'INR', NULL, 60000, 0, 60000);
INSERT INTO public.order_items (tenant_id, order_id, line_no, external_line_id, name, quantity, unit_price, taxable_value, line_total) VALUES
  ('1e000000-0000-4000-8000-00000000000a', '5e000000-0000-4000-8000-000000000001', 1, 'GST-1-1', 'Tee', 2, 118, 236, 236);

GRANT app_login TO postgres;
GRANT ledger_writer TO postgres WITH SET TRUE;
CREATE FUNCTION public.g_as(p_user integer, p_tenant text DEFAULT 'a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(('2e000000-0000-4000-8000-00000000000' || p_user)::uuid, ('1e000000-0000-4000-8000-00000000000' || p_tenant)::uuid);
END $$;
CREATE FUNCTION public.g_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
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
CREATE FUNCTION public.g_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
-- An ERP invoice of workspace A as ledger_writer writes it.
CREATE FUNCTION public.g_invoice(p_no text, p_series text, p_over jsonb DEFAULT '{}') RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.invoices (tenant_id, order_id, invoice_number, invoice_type, status, source, series_key, currency, subtotal, tax_total, grand_total,
    supply_type, reverse_charge, tax_regime, tax_profile_id, issued_at, voided_at)
  VALUES ('1e000000-0000-4000-8000-00000000000a', (p_over->>'order_id')::uuid, p_no, coalesce(p_over->>'type', 'tax_invoice'), coalesce(p_over->>'status', 'issued'), 'erp', p_series, 'INR',
    coalesce((p_over->>'total')::numeric, 100), 0, coalesce((p_over->>'total')::numeric, 100), coalesce(p_over->>'supply', 'intra_state'),
    coalesce((p_over->>'reverse')::boolean, false), coalesce(p_over->>'regime', 'IN_GST'), '7e000000-0000-4000-8000-000000000001', now(),
    CASE WHEN p_over->>'status' = 'void' THEN now() END)
  RETURNING id
$$;
CREATE FUNCTION public.g_item(p_invoice uuid, p_code text, p_rate numeric DEFAULT 0) RETURNS text LANGUAGE sql AS $$
  INSERT INTO public.invoice_items (tenant_id, invoice_id, line_no, description, quantity, unit_price, taxable_value, tax_rate, tax_amount, line_total, tax_code)
  VALUES ('1e000000-0000-4000-8000-00000000000a', p_invoice, 1, 'Item', 1, 100, 100, p_rate, p_rate, 100 + p_rate, p_code)
  RETURNING coalesce(tax_category, 'none')
$$;
-- One marketplace document; p_tax and p_line override the valid intra-state one.
CREATE FUNCTION public.g_doc(p_ext text, p_over jsonb DEFAULT '{}', p_tax jsonb DEFAULT '{}', p_line jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('kind', 'invoice', 'external_id', p_ext, 'number', p_ext, 'currency', 'INR', 'external_order_id', 'GST-1',
    'tax', '{"regime": "IN_GST", "supply_type": "intra_state", "place_of_supply": "27", "seller_state": "27"}'::jsonb || p_tax,
    'lines', jsonb_build_array('{"external_line_id": "GST-1-1", "external_sku": "T", "description": "Tee", "hsn_sac": "6109", "uom": "ea", "quantity": "2",
      "unit_price": "118", "discount": "0", "taxable_value": "200", "tax_rate": "18", "tax_category": "taxable", "cgst_amount": "18", "sgst_amount": "18",
      "igst_amount": "0", "line_total": "236"}'::jsonb || p_line)) || p_over
$$;
CREATE FUNCTION public.g_ingest(p_doc jsonb) RETURNS boolean LANGUAGE sql AS $$
  SELECT app.marketplace_document_ingest('1e000000-0000-4000-8000-00000000000a', '8e000000-0000-4000-8000-000000000001', 'flipkart', NULL, p_doc)
$$;
CREATE FUNCTION public.g_state(p_ext text) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws('|', i.tax_lines_status, i.tax_lines_error, i.supply_type, i.place_of_supply, trim_scale(i.subtotal), trim_scale(i.tax_total),
    (SELECT count(*) FROM public.invoice_items x WHERE x.invoice_id = i.id))
  FROM public.invoices i WHERE i.external_invoice_id = p_ext
$$;

-- ---------------------------------------------------------------------------
-- 1-2. Categories and series stamps
-- ---------------------------------------------------------------------------
SELECT public.g_as(1);
SET LOCAL ROLE ledger_writer;
DO $$
BEGIN
  PERFORM public.g_is(public.g_item(public.g_invoice('C-1', 'tax_invoice'), 'x', 18), 'taxable', '18%');
  PERFORM public.g_is(public.g_item(public.g_invoice('C-2', 'tax_invoice'), 'PLAIN'), 'nil_rated', '0% without a category');
  PERFORM public.g_is(public.g_item(public.g_invoice('C-3', 'tax_invoice'), NULL), 'nil_rated', '0% without a code');
  PERFORM public.g_is(public.g_item(public.g_invoice('C-4', 'tax_invoice'), ' Milk '), 'exempt', 'exempt code, any capitals');
  PERFORM public.g_is(public.g_item(public.g_invoice('C-5', 'tax_invoice'), 'FUEL'), 'non_gst', 'non-GST code');
  PERFORM public.g_is(public.g_item(public.g_invoice('C-6', 'tax_invoice', '{"supply": "export"}'), 'MILK'), 'taxable', 'zero-rated export');
  PERFORM public.g_is(public.g_item(public.g_invoice('C-7', 'tax_invoice', '{"reverse": true}'), NULL), 'taxable', 'reverse charge');
  PERFORM public.g_is(public.g_item(public.g_invoice('C-8', 'tax_invoice', '{"regime": "UK_VAT"}'), NULL), 'none', 'outside GST');
  PERFORM public.g_fails($q$UPDATE public.invoice_items SET tax_category = 'exempt' WHERE tax_rate = 18$q$, '23514', 'exempt with tax');
END $$;
RESET ROLE;
SELECT ok(true, 'every GST line gets one category; exports and reverse charge stay taxable');
SET LOCAL ROLE ledger_writer;

DO $$
DECLARE
  v text;
BEGIN
  INSERT INTO public.invoice_number_series (tenant_id, series_key, prefix, next_number) VALUES ('1e000000-0000-4000-8000-00000000000a', 'b2b', 'W26', 1);
  PERFORM public.g_invoice(app.doc_next_number('1e000000-0000-4000-8000-00000000000a', 'b2b'), 'b2b');
  SELECT series_prefix || '#' || series_number INTO v FROM public.invoices WHERE series_key = 'b2b';
  PERFORM public.g_is(v, 'W26#1', 'a prefix that ends in digits');
  PERFORM public.g_is((SELECT series_prefix || '#' || series_number FROM public.invoices WHERE invoice_number = 'C-3'), 'C-#3', 'a number from an older prefix');
  PERFORM public.g_is((SELECT count(*)::text FROM app.doc_split_number('NODIGITS', 'INV-')), '0', 'no running number');
END $$;
RESET ROLE;
SELECT ok(true, 'ERP documents remember their series prefix and running number');
SET LOCAL ROLE ledger_writer;

-- ---------------------------------------------------------------------------
-- 3-6. Marketplace documents
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v record;
BEGIN
  PERFORM public.g_is(public.g_ingest(public.g_doc('M-1', '{}', '{"buyer_gstin": "27aapfu0939f1zv", "buyer_name": "Acme"}'))::text, 'true', 'stored');
  PERFORM public.g_is(public.g_state('M-1'), 'verified|intra_state|27|200|36|1', 'intra-state');
  SELECT i.buyer->>'tax_id' AS gstin, i.series_prefix, x.tax_components, x.tax_category, x.hsn_sac, x.order_item_id INTO v
  FROM public.invoices i JOIN public.invoice_items x ON x.invoice_id = i.id WHERE i.external_invoice_id = 'M-1';
  IF v.gstin <> '27AAPFU0939F1ZV' OR v.series_prefix IS NOT NULL OR v.order_item_id IS NULL OR v.hsn_sac <> '6109' OR v.tax_category <> 'taxable'
     OR v.tax_components <> '[{"code": "CGST", "rate": 9, "amount": 18}, {"code": "SGST", "rate": 9, "amount": 18}]' THEN
    RAISE EXCEPTION 'FAIL: stored line %', v;
  END IF;
  PERFORM public.g_is(public.g_ingest(public.g_doc('M-1'))::text, 'false', 'replay');
  PERFORM public.g_is(public.g_state('M-1'), 'verified|intra_state|27|200|36|1', 'a replay adds no line');

  PERFORM public.g_ingest(public.g_doc('M-2', '{}', '{"supply_type": "inter_state", "place_of_supply": "29"}', '{"cgst_amount": "0", "sgst_amount": "0", "igst_amount": "36"}'));
  PERFORM public.g_is(public.g_state('M-2'), 'verified|inter_state|29|200|36|1', 'inter-state');
  PERFORM public.g_is((SELECT x.tax_components::text FROM public.invoice_items x JOIN public.invoices i ON i.id = x.invoice_id WHERE i.external_invoice_id = 'M-2'),
    '[{"code": "IGST", "rate": 18, "amount": 36}]', 'IGST only');
  PERFORM public.g_ingest(public.g_doc('M-3', '{}', '{}', '{"tax_rate": "0", "tax_category": "exempt", "taxable_value": "236", "cgst_amount": "0", "sgst_amount": "0"}'));
  PERFORM public.g_is(public.g_state('M-3'), 'verified|intra_state|27|236|0|1', 'exempt');
END $$;
RESET ROLE;
SELECT ok(true, 'marketplace invoices keep verified CGST + SGST, IGST and exempt lines, once');
SET LOCAL ROLE ledger_writer;

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('IGST within a state', '{}', '{"cgst_amount": "0", "sgst_amount": "0", "igst_amount": "36"}', 'tax_split'),
    ('unequal halves', '{}', '{"cgst_amount": "18.01", "sgst_amount": "17.99"}', 'tax_split'),
    ('states that say otherwise', '{"place_of_supply": "29"}', '{}', 'supply_type'),
    ('an unknown state', '{"place_of_supply": "77"}', '{}', 'place_of_supply'),
    ('a bad GSTIN', '{"buyer_gstin": "NOPE"}', '{}', 'buyer_gstin'),
    ('a line that does not add up', '{}', '{"line_total": "235"}', 'line_total'),
    ('tax that is not the rate', '{}', '{"tax_rate": "28"}', 'tax_amount'),
    ('taxable at 0%', '{}', '{"tax_rate": "0", "cgst_amount": "0", "sgst_amount": "0", "line_total": "200"}', 'tax_category'),
    ('exempt with a rate', '{}', '{"tax_category": "exempt"}', 'tax_category'),
    ('three decimals', '{}', '{"taxable_value": "200.001"}', 'taxable_value'),
    ('a bad HSN', '{}', '{"hsn_sac": "=1+1"}', 'hsn_sac'),
    ('another regime', '{"regime": "UK_VAT"}', '{}', 'tax_regime')) AS t(what, tax, line, detail) LOOP
    PERFORM public.g_is(public.g_ingest(public.g_doc('BAD-' || c.what, '{}', c.tax::jsonb, c.line::jsonb))::text, 'true', c.what || ' still keeps the document');
    PERFORM public.g_is(split_part(public.g_state('BAD-' || c.what), '|', 1) || '|' || split_part(public.g_state('BAD-' || c.what), '|', 2), 'rejected|' || c.detail, c.what);
    PERFORM public.g_is((SELECT count(*)::text FROM public.invoice_items x JOIN public.invoices i ON i.id = x.invoice_id WHERE i.external_invoice_id = 'BAD-' || c.what), '0', c.what || ' stores no line');
  END LOOP;
  PERFORM public.g_ingest(public.g_doc('BAD-TOTAL', '{"grand_total": "300"}'));
  PERFORM public.g_is(split_part(public.g_state('BAD-TOTAL'), '|', 2), 'document_total', 'lines against the document total');
END $$;
RESET ROLE;
SELECT ok(true, 'lines that do not add up are refused, the document is kept and marked');
SET LOCAL ROLE ledger_writer;

DO $$
BEGIN
  -- Header only first (as before 035), then the lines arrive; a different total is not accepted.
  PERFORM public.g_ingest(public.g_doc('H-1') - 'lines' - 'tax');
  PERFORM public.g_is(public.g_state('H-1'), 'none|200|36|0', 'header copied from the order');
  PERFORM public.g_ingest(public.g_doc('H-1', '{}', '{}', '{"quantity": "1", "taxable_value": "100", "cgst_amount": "9", "sgst_amount": "9", "line_total": "118"}'));
  PERFORM public.g_is(public.g_state('H-1'), 'rejected|stored_total|200|36|0', 'other totals');
  PERFORM public.g_ingest(public.g_doc('H-1'));
  PERFORM public.g_is(public.g_state('H-1'), 'verified|intra_state|27|200|36|1', 'lines added later');
END $$;
RESET ROLE;
SELECT ok(true, 'a header-only document takes its lines later when the totals agree');
SET LOCAL ROLE ledger_writer;

DO $$
DECLARE
  v record;
BEGIN
  PERFORM public.g_ingest(public.g_doc('N-1', '{"kind": "credit_note", "invoice_external_id": "M-1"}', '{"buyer_gstin": "27AAPFU0939F1ZV"}'));
  SELECT c.tax_lines_status, c.supply_type, c.buyer_tax_id, c.invoice_id IS NOT NULL AS linked, x.invoice_item_id IS NOT NULL AS line_linked, x.tax_category, x.hsn_sac INTO v
  FROM public.credit_notes c JOIN public.credit_note_items x ON x.credit_note_id = c.id WHERE c.external_id = 'N-1';
  PERFORM public.g_is(v::text, '(verified,intra_state,27AAPFU0939F1ZV,t,t,taxable,6109)', 'note on a known invoice');
  PERFORM public.g_ingest(public.g_doc('N-2', '{"kind": "credit_note", "invoice_external_id": "LATER"}'));
  PERFORM public.g_is((SELECT concat_ws('|', c.tax_lines_status, c.invoice_id, x.invoice_item_id, x.description) FROM public.credit_notes c JOIN public.credit_note_items x ON x.credit_note_id = c.id WHERE c.external_id = 'N-2'),
    'verified|Tee', 'note before its invoice');
  PERFORM public.g_ingest(public.g_doc('N-3', '{"kind": "credit_note", "invoice_external_id": "M-2"}'));
  PERFORM public.g_is((SELECT concat_ws('|', tax_lines_status, tax_lines_error) FROM public.credit_notes WHERE external_id = 'N-3'), 'rejected|against_invoice', 'CGST note on an IGST invoice');
  PERFORM public.g_fails($q$INSERT INTO public.credit_note_items (tenant_id, credit_note_id, quantity, taxable_value, tax_amount, line_total)
    SELECT tenant_id, id, 1, 1, 0, 1 FROM public.credit_notes WHERE external_id = 'N-2'$q$, '23514', 'a line that describes nothing');
END $$;
RESET ROLE;
SELECT ok(true, 'marketplace credit notes carry their own tax and must match their invoice');
SET LOCAL ROLE ledger_writer;

-- ---------------------------------------------------------------------------
-- 7. Tenant guard and RLS
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  PERFORM public.g_fails($q$INSERT INTO public.invoice_items (tenant_id, invoice_id, description, quantity, unit_price, tax_amount, line_total)
    SELECT '1e000000-0000-4000-8000-00000000000b', id, 'x', 1, 1, 0, 0 FROM public.invoices LIMIT 1$q$, '42501', 'a line for another workspace');
  PERFORM public.g_fails($q$UPDATE public.credit_notes SET tenant_id = '1e000000-0000-4000-8000-00000000000b'$q$, '42501', 'moving a note');
END $$;
RESET ROLE;
SELECT public.g_as(6, 'b');
SET LOCAL ROLE app_runtime;
SELECT set_config('g.seen', ((SELECT count(*) FROM public.invoices) + (SELECT count(*) FROM public.invoice_items) + (SELECT count(*) FROM public.credit_notes)
  + (SELECT count(*) FROM public.credit_note_items) + (SELECT count(*) FROM public.invoice_number_series))::text, true);
RESET ROLE;
SELECT is(current_setting('g.seen'), '0', 'another workspace sees none of it');
RESET ROLE;

-- ---------------------------------------------------------------------------
-- 8-9. E-way bill details
-- ---------------------------------------------------------------------------
SELECT public.g_as(1);
SET LOCAL ROLE ledger_writer;
SELECT set_config('g.big', public.g_invoice('E-1', 'tax_invoice', '{"order_id": "5e000000-0000-4000-8000-000000000002", "total": 60000}')::text, true),
       set_config('g.edge', public.g_invoice('E-2', 'tax_invoice', '{"total": 50000}')::text, true),
       set_config('g.void', public.g_invoice('E-3', 'tax_invoice', '{"status": "void"}')::text, true),
       set_config('g.mkt', (SELECT id::text FROM public.invoices WHERE external_invoice_id = 'M-1'), true);
RESET ROLE;
SELECT public.g_as(3);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  r record;
  v_first timestamptz;
BEGIN
  PERFORM public.g_is((SELECT count(*)::text FROM public.invoices), '0', 'warehouse staff read no invoice');
  SELECT * INTO r FROM app.rpc_eway_bill_details_set(current_setting('g.big')::uuid,
    '{"transport_mode": "road", "distance_km": 120, "vehicle_number": "MH12AB1234", "vehicle_type": "regular", "eway_bill_no": "123456789012"}');
  PERFORM public.g_is(r.invoice_number || '|' || (r.after->>'vehicle_number') || '|' || (r.before->>'vehicle_number' IS NULL), 'E-1|MH12AB1234|true', 'saved');
  IF (r.after || r.before)::text ~ '60000|total|cost' THEN RAISE EXCEPTION 'FAIL: amounts reach warehouse staff'; END IF;
  v_first := (r.after->>'eway_bill_generated_at')::timestamptz;
  SELECT * INTO r FROM app.rpc_eway_bill_details_set(current_setting('g.big')::uuid, '{"eway_bill_no": "123456789012"}');
  IF (r.after->>'eway_bill_generated_at')::timestamptz IS DISTINCT FROM v_first OR r.after->>'transport_mode' IS NOT NULL THEN RAISE EXCEPTION 'FAIL: second save %', r.after; END IF;
  SELECT string_agg(o.invoice_number || ' ' || o.need, ',') AS x, string_agg(o.details::text, '') AS d INTO r FROM app.rpc_order_eway_bills('5e000000-0000-4000-8000-000000000002') o;
  PERFORM public.g_is(r.x, 'E-1 required', 'needed above 50,000');
  IF r.d ~ '60000' THEN RAISE EXCEPTION 'FAIL: the list shows an amount'; END IF;
  PERFORM public.g_fails(format('SELECT * FROM app.rpc_eway_bill_details_set(%L, %L)', current_setting('g.void'), '{}'), 'OM043', 'a void invoice');
  PERFORM public.g_fails(format('SELECT * FROM app.rpc_eway_bill_details_set(%L, %L)', current_setting('g.mkt'), '{}'), 'OM043', 'a marketplace invoice');
  PERFORM public.g_fails(format('SELECT * FROM app.rpc_eway_bill_details_set(%L, %L)', current_setting('g.big'), d), '23514', 'refused ' || d)
  FROM unnest(ARRAY['{"transport_mode": "bike"}', '{"distance_km": 0}', '{"distance_km": 4001}', '{"vehicle_number": "mh 12"}', '{"vehicle_type": "x"}',
                    '{"transporter_id": "SHORT"}', '{"transporter_doc_no": "has space"}', '{"eway_bill_no": "123"}']) d;
END $$;
RESET ROLE;
SELECT ok(true, 'warehouse staff save transport details and see no amount');
RESET ROLE;
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES (4, 'a', '42501'), (5, 'a', '42501'), (6, 'b', 'OM002'), (7, 'c', 'OM098')) AS t(u, w, state) LOOP
    PERFORM public.g_as(c.u, c.w);
    SET LOCAL ROLE app_runtime;
    PERFORM public.g_fails(format('SELECT * FROM app.rpc_eway_bill_details_set(%L, %L)', current_setting('g.big'), '{}'), c.state, 'user ' || c.u);
    IF c.u <> 6 THEN
      PERFORM public.g_fails($q$SELECT * FROM app.rpc_order_eway_bills('5e000000-0000-4000-8000-000000000002')$q$, c.state, 'list, user ' || c.u);
    END IF;
    RESET ROLE;
  END LOOP;
END $$;
SELECT ok(true, 'sales, viewers, other workspaces and workspaces outside India are refused');

-- ---------------------------------------------------------------------------
-- 10-11. Financial year
-- ---------------------------------------------------------------------------
SELECT is(ARRAY[app.indian_fy_label(app.indian_fy_start('2026-03-31 18:29:59+00', 'Asia/Kolkata')), app.indian_fy_label(app.indian_fy_start('2026-03-31 18:30:00+00', 'Asia/Kolkata')),
  app.indian_fy_label(app.indian_fy_start('2026-03-31 18:30:00+00', 'UTC')), app.indian_fy_label(2099)], ARRAY['FY 2025-26', 'FY 2026-27', 'FY 2025-26', 'FY 2099-00'],
  'the year turns at midnight on 1 April in the workspace''s time zone');

UPDATE public.invoice_number_series SET fiscal_year_label = NULL, created_at = now() - interval '1 year' WHERE tenant_id = '1e000000-0000-4000-8000-00000000000a';
SELECT public.g_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_start integer := extract(year FROM (now() AT TIME ZONE 'Asia/Kolkata') - interval '3 months');
  v_fy text := 'FY ' || v_start || '-' || lpad(((v_start + 1) % 100)::text, 2, '0');
  v_next text := 'FY ' || (v_start + 1) || '-' || lpad(((v_start + 2) % 100)::text, 2, '0');
  r record;
BEGIN
  PERFORM public.g_fails(format('SELECT * FROM app.rpc_fy_prefixes_confirm(%L, %L)', v_fy, d), s, 'refused ' || d, x)
  FROM (VALUES ('[]', '22023', 'series'), ('[{"series_key": "pos", "prefix": "P-"}]', '22023', 'series_key'), ('[{"series_key": "b2b", "prefix": "a b"}]', '22023', 'prefix'),
    ('[{"series_key": "b2b", "prefix": "LONGPREFIX/26/"}]', '22023', 'prefix_too_long'), ('[{"series_key": "b2b", "prefix": "CN-"}]', '23505', NULL)) AS t(d, s, x);
  PERFORM public.g_fails(format('SELECT * FROM app.rpc_fy_prefixes_confirm(%L, %L)', 'FY 2001-02', '[{"series_key": "b2b", "prefix": "W-"}]'), '22023', 'an old year', 'fiscal_year');
  IF (now() AT TIME ZONE 'Asia/Kolkata')::date < make_date(v_start + 1, 3, 15) THEN
    PERFORM public.g_fails(format('SELECT * FROM app.rpc_fy_prefixes_confirm(%L, %L)', v_next, '[{"series_key": "b2b", "prefix": "W-"}]'), '22023', 'next year before 15 March', 'fiscal_year');
  END IF;
  SELECT * INTO r FROM app.rpc_fy_prefixes_confirm(v_fy, '[{"series_key": "b2b", "prefix": "W/26/"}]');
  PERFORM public.g_is(concat_ws('|', r.series_key, r.old_prefix, r.new_prefix, r.effective_from), 'b2b|W26|W/26/', 'this year applies at once');
  PERFORM public.g_is((SELECT concat_ws('|', prefix, fiscal_year_label, fy_confirmed_by) FROM public.invoice_number_series WHERE series_key = 'b2b'),
    'W/26/|' || v_fy || '|2e000000-0000-4000-8000-000000000002', 'confirmed by whom');
  PERFORM public.g_fails(format('SELECT * FROM app.rpc_fy_prefixes_confirm(%L, %L)', v_fy, '[{"series_key": "b2b", "prefix": "OLD-"}]'), '22023', 'a second confirmation', 'series_key');
END $$;
RESET ROLE;
-- A prefix that waits for 1 April: documents before it keep theirs, the first one after it takes the new prefix.
UPDATE public.invoice_number_series SET pending_prefix = 'W/27/', pending_prefix_from = now() + interval '1 day' WHERE series_key = 'b2b' AND tenant_id = '1e000000-0000-4000-8000-00000000000a';
SELECT public.g_as(1);
SET LOCAL ROLE ledger_writer;
SELECT set_config('g.n1', app.doc_next_number('1e000000-0000-4000-8000-00000000000a', 'b2b'), true);
RESET ROLE;
SET LOCAL ROLE app_runtime;
SELECT public.g_fails($q$SELECT * FROM app.rpc_document_series_set('proforma', 'W/27/', 6)$q$, '23505', 'a waiting prefix is taken');
RESET ROLE;
UPDATE public.invoice_number_series SET pending_prefix_from = now() WHERE series_key = 'b2b' AND tenant_id = '1e000000-0000-4000-8000-00000000000a';
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  -- Rolled back by the exception: only the reported old prefix matters here.
  BEGIN
    PERFORM public.g_is((SELECT old_prefix FROM app.rpc_document_series_set('b2b', 'W/26/', 6)), 'W/27/', 'a due prefix is the one in use');
    RAISE EXCEPTION 'undo' USING ERRCODE = 'ZZ001';
  EXCEPTION WHEN SQLSTATE 'ZZ001' THEN NULL;
  END;
END $$;
RESET ROLE;
SET LOCAL ROLE ledger_writer;
SELECT set_config('g.n2', app.doc_next_number('1e000000-0000-4000-8000-00000000000a', 'b2b'), true);
RESET ROLE;
SELECT is(current_setting('g.n1') || ' ' || current_setting('g.n2') || ' ' || (SELECT concat_ws('|', prefix, pending_prefix) FROM public.invoice_number_series
  WHERE series_key = 'b2b' AND tenant_id = '1e000000-0000-4000-8000-00000000000a'), 'W/26/000002 W/27/000003 W/27/',
  'a confirmed prefix waits for 1 April and then applies to the next number');
RESET ROLE;
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES (3, 'a', '42501'), (4, 'a', '42501'), (5, 'a', '42501'), (7, 'c', 'OM098')) AS t(u, w, state) LOOP
    PERFORM public.g_as(c.u, c.w);
    SET LOCAL ROLE app_runtime;
    PERFORM public.g_fails($q$SELECT * FROM app.rpc_fy_prefixes_confirm('FY 2026-27', '[{"series_key": "b2b", "prefix": "W-"}]')$q$, c.state, 'user ' || c.u);
    RESET ROLE;
  END LOOP;
END $$;

SELECT ok(NOT EXISTS (
  SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'app_login', 'sync_worker', 'audit_writer']) r
  CROSS JOIN unnest(ARRAY['app.rpc_eway_bill_details_set(uuid, jsonb)', 'app.rpc_order_eway_bills(uuid)', 'app.rpc_fy_prefixes_confirm(text, jsonb)',
    'app.sandbox_order_tax(uuid, uuid)', 'app.marketplace_tax_lines(jsonb, jsonb, text)']) f
  WHERE has_function_privilege(r, f, 'EXECUTE')) AND NOT has_function_privilege('app_runtime', 'app.sandbox_order_tax(uuid, uuid)', 'EXECUTE'),
  'no browser, login or worker role runs the new functions');

SELECT * FROM finish();
ROLLBACK;
