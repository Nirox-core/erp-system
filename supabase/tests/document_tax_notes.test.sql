-- Migration 028: document_tax_notes (RLS, tenant guard, one parent, roles, immutability), tax overrides and fallbacks on
-- orders, quotations and POS, replays, conversion, supply_type, and the tax change of an order line.
-- Each DO block RAISEs 'FAIL: ...' and stops the file; the `ok` after it names what held.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(12);

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('cd000000-0000-4000-8000-000000000001', 'dtn-test', 'DTN Test', false, 50, 5, 20, 5, 500, 3);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode, onboarding_completed_at, registered_address) VALUES
  ('1d000000-0000-4000-8000-00000000000a', 'dtn-test-a', 'DTN Test A', 'IN', 'INR', true, now(), '{"countryCode": "IN"}'),
  ('1d000000-0000-4000-8000-00000000000b', 'dtn-test-b', 'DTN Test B', 'IN', 'INR', true, now(), '{"countryCode": "IN"}');
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('1d000000-0000-4000-8000-00000000000a', 'cd000000-0000-4000-8000-000000000001', 'active'),
  ('1d000000-0000-4000-8000-00000000000b', 'cd000000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('2d000000-0000-4000-8000-000000000001', 'admin@dtn.test'), ('2d000000-0000-4000-8000-000000000002', 'ops@dtn.test'),
  ('2d000000-0000-4000-8000-000000000003', 'wh@dtn.test'), ('2d000000-0000-4000-8000-000000000004', 'rep@dtn.test'),
  ('2d000000-0000-4000-8000-000000000005', 'viewer@dtn.test'), ('2d000000-0000-4000-8000-000000000006', 'adminb@dtn.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('1d000000-0000-4000-8000-00000000000a', '2d000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('1d000000-0000-4000-8000-00000000000a', '2d000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('1d000000-0000-4000-8000-00000000000a', '2d000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('1d000000-0000-4000-8000-00000000000a', '2d000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('1d000000-0000-4000-8000-00000000000a', '2d000000-0000-4000-8000-000000000005', 'viewer'),
  ('1d000000-0000-4000-8000-00000000000b', '2d000000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('3d000000-0000-4000-8000-000000000001', '1d000000-0000-4000-8000-00000000000a', 'W1', 'WH One');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('1d000000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true,
   '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "rates": {"GST5": "5", "GST12": "12"}}');
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, track_inventory, tax_code) VALUES
  ('4d000000-0000-4000-8000-000000000001', '1d000000-0000-4000-8000-00000000000a', 'DTN-OLD', 'Old code', 40, 100, true, 'OLDVAT'),
  ('4d000000-0000-4000-8000-000000000005', '1d000000-0000-4000-8000-00000000000a', 'DTN-5', 'Five', 40, 100, true, 'gst5'),
  ('4d000000-0000-4000-8000-00000000000b', '1d000000-0000-4000-8000-00000000000b', 'DTN-B', 'Item B', 10, 20, true, NULL);
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
SELECT '1d000000-0000-4000-8000-00000000000a', '3d000000-0000-4000-8000-000000000001', p, 'available', 100, 0, 'opening', 'dtn-seed-' || p
FROM unnest(ARRAY['4d000000-0000-4000-8000-000000000001', '4d000000-0000-4000-8000-000000000005']::uuid[]) p;
INSERT INTO public.pos_registers (id, tenant_id, warehouse_id, code, name) VALUES
  ('6d000000-0000-4000-8000-000000000001', '1d000000-0000-4000-8000-00000000000a', '3d000000-0000-4000-8000-000000000001', 'R1', 'Counter 1');
INSERT INTO public.orders (id, tenant_id, channel, currency, external_order_id, subtotal, grand_total) VALUES
  ('5d000000-0000-4000-8000-00000000000b', '1d000000-0000-4000-8000-00000000000b', 'shopify', 'INR', 'DTN-B-1', 20, 20);
INSERT INTO public.order_items (tenant_id, order_id, line_no, product_id, name, quantity, unit_price, taxable_value, line_total) VALUES
  ('1d000000-0000-4000-8000-00000000000b', '5d000000-0000-4000-8000-00000000000b', 1, '4d000000-0000-4000-8000-00000000000b', 'Item B', 1, 20, 20, 20);

GRANT app_login TO postgres;
GRANT ledger_writer TO postgres WITH SET TRUE;
CREATE FUNCTION public.td_as(p_user integer, p_tenant uuid DEFAULT '1d000000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(('2d000000-0000-4000-8000-00000000000' || p_user)::uuid, p_tenant);
END $$;
CREATE FUNCTION public.td_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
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
CREATE FUNCTION public.td_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
-- One unit at 100 with a GST rate; p_line overrides or adds line keys.
CREATE FUNCTION public.td_line(p_product integer, p_rate numeric, p_line jsonb DEFAULT '{}', p_igst boolean DEFAULT false) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('product_id', '4d000000-0000-4000-8000-00000000000' || p_product, 'quantity', 1, 'unit_price', 100, 'discount', 0,
    'mrp', NULL, 'list_unit_price', '100', 'price_source', 'override',
    'taxable_value', 100, 'tax_rate', p_rate, 'tax_amount', p_rate, 'line_total', 100 + p_rate,
    'tax_components', CASE WHEN p_igst THEN jsonb_build_array(jsonb_build_object('code', 'IGST', 'rate', p_rate, 'amount', p_rate))
      ELSE jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', trim_scale(p_rate / 2), 'amount', trim_scale(p_rate / 2)), jsonb_build_object('code', 'SGST', 'rate', trim_scale(p_rate / 2), 'amount', trim_scale(p_rate / 2))) END)
    || p_line
$$;
CREATE FUNCTION public.td_doc(p_lines jsonb, p_extra jsonb DEFAULT '{}') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('channel', 'manual', 'warehouse_id', '3d000000-0000-4000-8000-000000000001', 'payment_type', 'prepaid', 'confirm', true,
    'place_of_supply', '27', 'supply_type', 'intra_state', 'buyer', '{"name": "Asha"}'::jsonb, 'lines', p_lines,
    'totals', (SELECT jsonb_build_object('subtotal', sum((l->>'taxable_value')::numeric), 'tax_total', sum((l->>'tax_amount')::numeric), 'discount_total', 0,
      'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', sum((l->>'line_total')::numeric)) FROM jsonb_array_elements(p_lines) l)) || p_extra
$$;
CREATE FUNCTION public.td_fallback() RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.td_line(1, 18, '{"tax_code": "OLDVAT", "tax_note": {"kind": "fallback"}}')
$$;
CREATE FUNCTION public.td_override(p_product integer, p_code text, p_rate numeric, p_reason text DEFAULT 'agreed with buyer') RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.td_line(p_product, p_rate, jsonb_build_object('tax_code', p_code, 'tax_note', jsonb_build_object('kind', 'override', 'reason', p_reason)))
$$;
-- line_no:kind:code:rate:reason of a document's notes.
CREATE FUNCTION public.td_notes(p_doc uuid) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
  SELECT coalesce(string_agg(concat_ws(':', line_no, kind, tax_code, trim_scale(rate_used), coalesce(reason, '-')), ',' ORDER BY line_no, kind), 'none')
  FROM public.document_tax_notes WHERE p_doc IN (order_id, quotation_id)
$$;
CREATE FUNCTION public.td_seen(p_order uuid) RETURNS timestamptz LANGUAGE sql SECURITY DEFINER AS $$
  SELECT updated_at FROM public.orders WHERE id = p_order UNION ALL SELECT updated_at FROM public.quotations WHERE id = p_order
$$;
CREATE FUNCTION public.td_code(p_product integer, p_code text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE public.products SET tax_code = p_code WHERE id = ('4d000000-0000-4000-8000-00000000000' || p_product)::uuid
$$;

-- ---------------------------------------------------------------------------
-- 1. Orders: fallback, override, replay
-- ---------------------------------------------------------------------------
SELECT public.td_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  d jsonb := public.td_doc(jsonb_build_array(public.td_fallback(), public.td_line(5, 5, '{"tax_code": "gst5"}'), public.td_override(5, 'GST12', 12)));
  r record;
  r2 record;
BEGIN
  SELECT * INTO r FROM app.rpc_order_create(d, 'dtn-order-0001');
  PERFORM set_config('td.o', r.order_id::text, true);
  PERFORM public.td_is(public.td_notes(r.order_id), '1:fallback:OLDVAT:18:-,3:override:GST12:12:agreed with buyer', 'notes of a new order');
  PERFORM public.td_is((SELECT string_agg(tax_code, ',' ORDER BY line_no) FROM public.order_items WHERE order_id = r.order_id), 'OLDVAT,gst5,GST12', 'line codes');
  PERFORM public.td_is((SELECT supply_type FROM public.orders WHERE id = r.order_id), 'intra_state', 'stored supply type');
  SELECT * INTO r2 FROM app.rpc_order_create(d, 'dtn-order-0001');
  IF NOT r2.replayed OR r2.order_id <> r.order_id THEN RAISE EXCEPTION 'FAIL: not a replay'; END IF;
  PERFORM public.td_is((SELECT count(*)::text FROM public.document_tax_notes), '2', 'notes after a replay');
END $$;
RESET ROLE;
SELECT ok(true, 'an order saves its fallback and override notes once');

-- ---------------------------------------------------------------------------
-- 2. What the server refuses on a line
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('a rate that is not the code''s', public.td_override(5, 'GST12', 5), 'OM047', 'tax_rate'),
    ('an unknown override code', public.td_override(5, 'NOPE', 18), '22023', 'tax_code'),
    ('an override with a one-letter reason', public.td_override(5, 'GST12', 12, 'x'), '22023', 'tax_reason'),
    ('a free rate on the line''s own code', public.td_line(5, 12, '{"tax_code": "gst5"}'), 'OM047', 'tax_rate'),
    ('another code without a note', public.td_line(5, 12, '{"tax_code": "GST12"}'), 'OM047', 'tax_code'),
    ('a fallback for a code that has a rate', public.td_line(5, 18, '{"tax_code": "gst5", "tax_note": {"kind": "fallback"}}'), 'OM047', 'tax_rate'),
    ('a fallback at another rate', public.td_line(1, 5, '{"tax_code": "OLDVAT", "tax_note": {"kind": "fallback"}}'), 'OM047', 'tax_rate'),
    ('an unknown kind of note', public.td_line(5, 5, '{"tax_code": "gst5", "tax_note": {"kind": "gift"}}'), '22023', 'tax_note')
  ) v(what, line, state, detail) LOOP
    PERFORM public.td_fails(format('SELECT app.rpc_order_create(%L, %L)', public.td_doc(jsonb_build_array(c.line)), 'dtn-bad-' || md5(c.what)), c.state, c.what, c.detail);
  END LOOP;
  PERFORM public.td_fails(format('SELECT app.rpc_order_create(%L, ''dtn-bad-supply'')',
    public.td_doc(jsonb_build_array(public.td_line(5, 5)), '{"supply_type": "inter_state"}')), 'OM047', 'CGST on an inter-state sale', 'supply_type');
END $$;
RESET ROLE;
SELECT ok(true, 'rate, code, reason, note kind and supply type are checked by the server');

-- ---------------------------------------------------------------------------
-- 3. Table shape, tenant guard and one parent (as migration owner)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  A constant text := '1d000000-0000-4000-8000-00000000000a';
  B constant text := '1d000000-0000-4000-8000-00000000000b';
  B_ORDER constant text := '5d000000-0000-4000-8000-00000000000b';
  o text := current_setting('td.o');
  ins constant text := 'INSERT INTO public.document_tax_notes (tenant_id, order_id, quotation_id, line_no, product_id, kind, tax_code, rate_used, reason) VALUES (%L, %L, %L, %s, %L, %L, %L, 18, %L)';
BEGIN
  PERFORM public.td_fails(format(ins, A, NULL, NULL, 1, NULL, 'override', 'X', 'why not'), '23514', 'a note without a document');
  PERFORM public.td_fails(format(ins, A, o, gen_random_uuid(), 1, NULL, 'override', 'X', 'why not'), '23514', 'a note on two documents');
  PERFORM public.td_fails(format(ins, A, B_ORDER, NULL, 1, NULL, 'override', 'X', 'why not'), '23503', 'composite key: order of another tenant');
  PERFORM public.td_fails(format(ins, A, o, NULL, 2, '4d000000-0000-4000-8000-00000000000b', 'override', 'X', 'why not'), '23503', 'composite key: product of another tenant');
  PERFORM public.td_fails(format(ins, A, o, NULL, 9, NULL, 'override', 'X', 'why not'), '23503', 'a line that does not exist');
  PERFORM public.td_fails(format(ins, A, o, NULL, 1, NULL, 'fallback', 'X', NULL), '23505', 'a second fallback on one line');
  PERFORM public.td_fails(format(ins, A, o, NULL, 2, NULL, 'gift', 'X', NULL), '23514', 'unknown kind');
  PERFORM public.td_fails(format(ins, A, o, NULL, 2, NULL, 'override', 'X', 'ab'), '23514', 'short reason');
  PERFORM public.td_fails(format(ins, A, o, NULL, 2, NULL, 'fallback', 'X', 'why not'), '23514', 'fallback with a reason');
  PERFORM public.td_is((SELECT concat_ws('|', relrowsecurity, relforcerowsecurity) FROM pg_class WHERE oid = 'public.document_tax_notes'::regclass), 't|t', 'RLS on and forced');
  PERFORM public.td_is((SELECT count(*)::text FROM pg_index x JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = x.indkey[0]
    WHERE x.indrelid = 'public.document_tax_notes'::regclass AND NOT x.indisprimary AND a.attname <> 'tenant_id'), '0', 'every index starts with tenant_id');

  -- The guard skips the migration owner, so it is tried as the role the RPCs write with.
  PERFORM public.td_as(2);
  SET LOCAL ROLE ledger_writer;
  PERFORM public.td_fails(format(ins, B, B_ORDER, NULL, 1, NULL, 'override', 'X', 'why not'), '42501', 'tenant guard: row of another tenant');
  PERFORM public.td_fails(format(ins, A, B_ORDER, NULL, 1, NULL, 'override', 'X', 'why not'), 'OM002', 'tenant guard: order of another tenant', 'order_id');
  PERFORM public.td_fails(format(ins, A, NULL, B_ORDER, 1, NULL, 'override', 'X', 'why not'), 'OM002', 'tenant guard: unknown quotation', 'quotation_id');
  PERFORM public.td_fails(format(ins, A, o, NULL, 2, '4d000000-0000-4000-8000-00000000000b', 'override', 'X', 'why not'), 'OM002', 'tenant guard: product of another tenant', 'product_id');
  RESET ROLE;
END $$;
SELECT ok(true, 'one parent, same tenant, real line, valid shape');

-- ---------------------------------------------------------------------------
-- 4. RLS: who reads notes
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES (1, 'a', '2'), (2, 'a', '2'), (3, 'a', '0'), (4, 'a', '0'), (5, 'a', '2'), (6, 'b', '0')) v(usr, tenant, want) LOOP
    PERFORM public.td_as(c.usr, ('1d000000-0000-4000-8000-00000000000' || c.tenant)::uuid);
    SET LOCAL ROLE app_runtime;
    PERFORM public.td_is((SELECT count(*)::text FROM public.document_tax_notes), c.want, 'notes seen by user ' || c.usr);
    RESET ROLE;
  END LOOP;
END $$;
SELECT ok(true, 'other tenants, warehouse staff and unrelated sales reps read no note');

-- ---------------------------------------------------------------------------
-- 5. Mark as checked: roles, columns, once
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
  n integer;
  upd constant text := 'UPDATE public.document_tax_notes SET reviewed_by = app.current_app_user_id(), reviewed_at = now() WHERE order_id = %L';
BEGIN
  -- A viewer sees the notes and the guard refuses; the others see none, so nothing matches.
  FOR c IN SELECT * FROM (VALUES (3, 'a'), (4, 'a'), (6, 'b')) v(usr, tenant) LOOP
    PERFORM public.td_as(c.usr, ('1d000000-0000-4000-8000-00000000000' || c.tenant)::uuid);
    SET LOCAL ROLE app_runtime;
    EXECUTE format(upd, current_setting('td.o'));
    GET DIAGNOSTICS n = ROW_COUNT;
    RESET ROLE;
    PERFORM public.td_is(n::text, '0', 'notes checked by user ' || c.usr);
  END LOOP;
  PERFORM public.td_as(5);
  SET LOCAL ROLE app_runtime;
  PERFORM public.td_fails(format(upd, current_setting('td.o')), '42501', 'a viewer marks a note as checked');
  RESET ROLE;
END $$;
SELECT public.td_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o uuid := current_setting('td.o')::uuid;
  v_total numeric := (SELECT grand_total FROM public.orders WHERE id = o);
  c text;
BEGIN
  FOREACH c IN ARRAY ARRAY['kind = ''override''', 'tax_code = ''GST5''', 'rate_used = 0', 'reason = ''changed''', 'line_no = 2', 'product_id = NULL',
                           'order_id = NULL', 'quotation_id = NULL', 'tenant_id = tenant_id', 'created_by = NULL', 'created_at = now()'] LOOP
    PERFORM public.td_fails(format('UPDATE public.document_tax_notes SET %s WHERE order_id = %L', c, o), '42501', 'runtime writes ' || c);
  END LOOP;
  PERFORM public.td_fails('DELETE FROM public.document_tax_notes', '42501', 'runtime deletes a note');
  PERFORM public.td_fails(format('INSERT INTO public.document_tax_notes (tenant_id, order_id, line_no, kind, tax_code, rate_used, reason) VALUES (app.current_tenant_id(), %L, 2, ''override'', ''GST5'', 5, ''forged'')', o),
    '42501', 'runtime inserts a note');
  -- Someone else's name is replaced by the session's.
  UPDATE public.document_tax_notes SET reviewed_by = '2d000000-0000-4000-8000-000000000001', reviewed_at = '2001-01-01' WHERE order_id = o AND line_no = 1;
  PERFORM public.td_is((SELECT concat_ws('|', reviewed_by, reviewed_at = now()) FROM public.document_tax_notes WHERE order_id = o AND line_no = 1),
    '2d000000-0000-4000-8000-000000000002|t', 'reviewer comes from the session');
  PERFORM public.td_fails(format('UPDATE public.document_tax_notes SET reviewed_by = NULL, reviewed_at = NULL WHERE order_id = %L AND line_no = 1', o), '42501', 'a check is undone', 'tax_note_checked');
  PERFORM public.td_is((SELECT grand_total::text FROM public.orders WHERE id = o), v_total::text, 'order total after a check');
END $$;
RESET ROLE;
-- The trigger holds for the migration owner too, where column grants do not apply.
DO $$
DECLARE
  c text;
BEGIN
  FOREACH c IN ARRAY ARRAY['kind = ''fallback''', 'tax_code = ''GST5''', 'rate_used = 0', 'reason = ''changed''', 'line_no = 2', 'product_id = NULL', 'created_by = NULL'] LOOP
    PERFORM public.td_fails(format('UPDATE public.document_tax_notes SET %s WHERE order_id = %L AND line_no = 3', c, current_setting('td.o')), '42501', 'owner writes ' || c, 'tax_note_immutable');
  END LOOP;
END $$;
SELECT ok(true, 'only admin / operations check a note, once, and nothing else on it can change');

-- ---------------------------------------------------------------------------
-- 6. Changing the tax of an order line
-- ---------------------------------------------------------------------------
SELECT public.td_as(2);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o uuid := current_setting('td.o')::uuid;
  v_line jsonb := public.td_line(1, 5, '{"line_no": 1, "tax_code": "GST5", "reason": "wrong code", "supply_type": "intra_state"}') - 'product_id';
  v_call constant text := 'SELECT app.rpc_order_tax_override(%L, %L, %L, %L)';
  v_seen timestamptz := public.td_seen(o);
  r record;
BEGIN
  PERFORM public.td_fails(format(v_call, o, v_seen - interval '1 second', v_line, 'dtn-ovr-stale'), 'OM041', 'stale order');
  PERFORM public.td_fails(format(v_call, o, v_seen, v_line || '{"tax_rate": 0, "tax_amount": 0, "line_total": 100, "tax_components": []}', 'dtn-ovr-rate1'), 'OM047', 'a rate from the caller', 'tax_rate');
  PERFORM public.td_fails(format(v_call, o, v_seen, v_line || '{"line_no": 9}', 'dtn-ovr-line9'), 'OM002', 'missing line');
  PERFORM public.td_fails(format(v_call, '5d000000-0000-4000-8000-00000000000b', v_seen, v_line, 'dtn-ovr-other'), 'OM002', 'order of another tenant');
  PERFORM public.td_fails(format(v_call, o, v_seen, public.td_line(5, 12, '{"line_no": 3, "tax_code": "GST12", "reason": "same again"}') - 'product_id', 'dtn-ovr-same1'), 'OM043', 'nothing changes', 'tax_unchanged');
  PERFORM public.td_fails(format(v_call, o, v_seen, public.td_line(1, 5, '{"line_no": 1, "tax_code": "GST5", "reason": "wrong code"}', true) - 'product_id', 'dtn-ovr-igst1'), 'OM047', 'IGST on an intra-state order', 'supply_type');

  SELECT * INTO r FROM app.rpc_order_tax_override(o, v_seen, v_line, 'dtn-ovr-0001');
  PERFORM public.td_is(concat_ws('|', r.before->>'tax_code', r.after->>'tax_code', trim_scale((r.after->>'tax_total')::numeric), r.replayed), 'OLDVAT|GST5|22|f', 'change of line 1');
  PERFORM public.td_is((SELECT concat_ws('|', trim_scale(subtotal), trim_scale(tax_total), trim_scale(grand_total), trim_scale(base_grand_total), supply_type) FROM public.orders WHERE id = o),
    '300|22|322|322|intra_state', 'order totals');
  PERFORM public.td_is((SELECT string_agg(concat_ws(':', c->>'code', trim_scale((c->>'rate')::numeric), trim_scale((c->>'amount')::numeric)), ',' ORDER BY c->>'code')
    FROM public.order_items i, jsonb_array_elements(i.tax_components) c WHERE i.order_id = o AND i.line_no = 1), 'CGST:2.5:2.5,SGST:2.5:2.5', 'GST split');
  PERFORM public.td_is(public.td_notes(o), '1:fallback:OLDVAT:18:-,1:override:GST5:5:wrong code,3:override:GST12:12:agreed with buyer', 'the change adds a note');
  -- The version moved on, yet the same click is answered, not applied again.
  SELECT * INTO r FROM app.rpc_order_tax_override(o, v_seen, v_line, 'dtn-ovr-0001');
  PERFORM public.td_is(concat_ws('|', r.replayed, (SELECT count(*) FROM public.document_tax_notes WHERE order_id = o)), 't|3', 'replayed change');
END $$;
RESET ROLE;
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN SELECT * FROM (VALUES (3), (4), (5)) v(usr) LOOP
    PERFORM public.td_as(c.usr);
    SET LOCAL ROLE app_runtime;
    PERFORM public.td_fails(format('SELECT app.rpc_order_tax_override(%L, %L, %L, %L)', current_setting('td.o'), public.td_seen(current_setting('td.o')::uuid),
      public.td_line(1, 12, '{"line_no": 1, "tax_code": "GST12", "reason": "not allowed"}') - 'product_id', 'dtn-ovr-role' || c.usr), '42501', 'tax change by user ' || c.usr);
    RESET ROLE;
  END LOOP;
END $$;
SELECT ok(true, 'an order line changes tax with its split, total, supply type and note, only for admin / operations');

-- ---------------------------------------------------------------------------
-- 7. Issued invoices
-- ---------------------------------------------------------------------------
SELECT public.td_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  o uuid := current_setting('td.o')::uuid;
  v_line jsonb := public.td_line(1, 12, '{"line_no": 1, "tax_code": "GST12", "reason": "after invoice"}') - 'product_id';
  r record;
BEGIN
  PERFORM app.rpc_invoice_issue(o, 'proforma', NULL, false, NULL, 'dtn-inv-prof1');
  SELECT * INTO r FROM app.rpc_invoice_issue(o, 'tax_invoice', NULL, false, NULL, 'dtn-inv-0001');
  PERFORM public.td_is((SELECT concat_ws('|', trim_scale(tax_total), supply_type) FROM public.invoices WHERE id = r.invoice_id), '22|intra_state', 'invoice tax');
  PERFORM public.td_is((SELECT string_agg(tax_code || ':' || trim_scale(tax_rate), ',' ORDER BY line_no) FROM public.invoice_items WHERE invoice_id = r.invoice_id), 'GST5:5,gst5:5,GST12:12', 'invoice line codes');
  PERFORM public.td_fails(format('SELECT app.rpc_order_tax_override(%L, %L, %L, ''dtn-ovr-invoiced'')', o, public.td_seen(o), v_line), 'OM043', 'tax change after the invoice', 'order_invoiced');
END $$;
RESET ROLE;
SELECT ok(true, 'an order with an issued invoice keeps its tax');

-- ---------------------------------------------------------------------------
-- 8. POS
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  h jsonb := '{"register_id": "6d000000-0000-4000-8000-000000000001", "payments": [{"method": "cash", "amount": "118"}]}';
  r record;
BEGIN
  PERFORM app.rpc_pos_session_open('6d000000-0000-4000-8000-000000000001', 100, 'dtn-sess-0001');
  SELECT * INTO r FROM app.rpc_pos_checkout(public.td_doc(jsonb_build_array(public.td_fallback()), h), 'dtn-pos-0001');
  PERFORM public.td_is(public.td_notes(r.order_id), '1:fallback:OLDVAT:18:-', 'POS fallback note');
  PERFORM app.rpc_pos_checkout(public.td_doc(jsonb_build_array(public.td_fallback()), h), 'dtn-pos-0001');
  PERFORM public.td_is(public.td_notes(r.order_id), '1:fallback:OLDVAT:18:-', 'POS replay');
  SELECT o.* INTO r FROM app.rpc_pos_checkout(public.td_doc(jsonb_build_array(public.td_override(5, 'GST12', 12, '')), h || '{"payments": [{"method": "cash", "amount": "112"}]}'), 'dtn-pos-0002') o;
  PERFORM public.td_is(public.td_notes(r.order_id), '1:override:GST12:12:-', 'a manager changes tax at the till, without a reason');
  PERFORM public.td_fails(format('SELECT app.rpc_order_tax_override(%L, %L, %L, ''dtn-ovr-pos01'')', r.order_id, public.td_seen(r.order_id),
    public.td_line(1, 5, '{"line_no": 1, "tax_code": "GST5", "reason": "after sale"}') - 'product_id'), 'OM043', 'tax change on a counter sale', 'order_invoiced');
END $$;
RESET ROLE;
SELECT ok(true, 'POS notes a fallback once and takes a manager''s change');

-- ---------------------------------------------------------------------------
-- 9. Quotations: a rep cannot add, change or copy an override, but keeps the saved one
-- ---------------------------------------------------------------------------
SELECT public.td_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  d jsonb := public.td_doc(jsonb_build_array(public.td_override(5, 'GST12', 12), public.td_fallback()), '{"assigned_user_id": "2d000000-0000-4000-8000-000000000004"}');
  r record;
BEGIN
  SELECT * INTO r FROM app.rpc_quote_save(d, 'dtn-quote-0001');
  PERFORM set_config('td.q', r.quotation_id::text, true);
  PERFORM public.td_is(public.td_notes(r.quotation_id), '1:override:GST12:12:agreed with buyer,2:fallback:OLDVAT:18:-', 'quote notes');
  PERFORM app.rpc_quote_save(d, 'dtn-quote-0001');
  PERFORM public.td_is((SELECT count(*)::text FROM public.document_tax_notes WHERE quotation_id = r.quotation_id), '2', 'quote replay');
END $$;
RESET ROLE;
SELECT public.td_as(4);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  q uuid := current_setting('td.q')::uuid;
  keep jsonb := public.td_override(5, 'GST12', 12);
  c record;
  r record;
BEGIN
  PERFORM public.td_is((SELECT count(*)::text FROM public.document_tax_notes), '2', 'the owner of the quote reads its notes');
  FOR c IN SELECT * FROM (VALUES
    ('new', jsonb_build_array(keep, public.td_override(1, 'GST5', 5))),
    ('other code', jsonb_build_array(public.td_override(5, 'GST5', 5))),
    ('other reason', jsonb_build_array(public.td_override(5, 'GST12', 12, 'my own reason'))),
    ('copied', jsonb_build_array(keep, keep))) v(what, lines) LOOP
    PERFORM public.td_fails(format('SELECT app.rpc_quote_save(%L, %L)', public.td_doc(c.lines, jsonb_build_object('quotation_id', q, 'expected_updated_at', public.td_seen(q))), 'dtn-rep-' || md5(c.what)),
      '42501', 'rep override: ' || c.what, 'tax_override');
  END LOOP;
  PERFORM public.td_fails(format('SELECT app.rpc_quote_save(%L, ''dtn-rep-newquote'')', public.td_doc(jsonb_build_array(keep))), '42501', 'rep override on a new quote', 'tax_override');
  -- Lines may move; the saved override goes along.
  SELECT * INTO r FROM app.rpc_quote_save(public.td_doc(jsonb_build_array(public.td_fallback(), keep), jsonb_build_object('quotation_id', q, 'expected_updated_at', public.td_seen(q))), 'dtn-rep-keep1');
  PERFORM public.td_is(public.td_notes(q), '1:fallback:OLDVAT:18:-,2:override:GST12:12:agreed with buyer', 'notes follow their lines');
END $$;
RESET ROLE;
SELECT ok(true, 'a sales rep keeps a saved override and can do nothing else with tax');

-- ---------------------------------------------------------------------------
-- 10. Conversion keeps the quoted tax and copies the notes
-- ---------------------------------------------------------------------------
SELECT public.td_code(1, 'GST5');
UPDATE public.tax_profiles SET config = config || '{"rates": {"GST5": "5", "GST12": "14"}}' WHERE tenant_id = '1d000000-0000-4000-8000-00000000000a';
SELECT public.td_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  q uuid := current_setting('td.q')::uuid;
  v_seen timestamptz;
  r record;
BEGIN
  PERFORM app.rpc_quote_send(q, public.td_seen(q), repeat('d', 64), NULL);
  PERFORM app.rpc_quote_transition(q, public.td_seen(q), 'accept', 'Asha');
  v_seen := public.td_seen(q);
  SELECT * INTO r FROM app.rpc_quote_convert(q, v_seen, 'sales_order', NULL, NULL, false, NULL, 'dtn-conv-0001');
  PERFORM public.td_is(public.td_notes(r.order_id), '1:fallback:OLDVAT:18:-,2:override:GST12:12:agreed with buyer', 'notes copied to the order');
  PERFORM public.td_is((SELECT string_agg(tax_code || ':' || trim_scale(tax_rate), ',' ORDER BY line_no) FROM public.order_items WHERE order_id = r.order_id), 'OLDVAT:18,GST12:12', 'quoted tax kept');
  PERFORM public.td_is((SELECT concat_ws('|', o.supply_type, o.tax_total = q2.tax_total) FROM public.orders o, public.quotations q2 WHERE o.id = r.order_id AND q2.id = q), 'intra_state|t', 'supply type and total kept');
  PERFORM public.td_is((SELECT count(*)::text FROM public.document_tax_notes WHERE order_id = r.order_id AND reviewed_at IS NULL), '2', 'copied notes still need a check');
  PERFORM app.rpc_quote_convert(q, v_seen, 'sales_order', NULL, NULL, false, NULL, 'dtn-conv-0001');
  PERFORM public.td_is((SELECT count(*)::text FROM public.document_tax_notes WHERE order_id = r.order_id), '2', 'conversion replay');
END $$;
RESET ROLE;
SELECT ok(true, 'conversion copies tax and notes once, whatever the rates are now');

-- ---------------------------------------------------------------------------
-- 11. The buyer never sees a note (read without a tenant session, as the public page does)
-- ---------------------------------------------------------------------------
DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
SELECT set_config('app.ctx_sig', '', true), set_config('app.current_tenant_id', '', true), set_config('app.current_role', '', true);
DO $$
DECLARE
  v text := lower(app.public_quote_get('dtn-test-a', repeat('d', 64))::text);
BEGIN
  IF v IS NULL OR v NOT LIKE '%dtn-5%' THEN RAISE EXCEPTION 'FAIL: no buyer quote to look at: %', v; END IF;
  IF v ~ 'agreed with buyer|tax_note|tax_code|fallback|override' THEN RAISE EXCEPTION 'FAIL: buyer quote shows a tax note'; END IF;
  SELECT string_agg(lower(snapshot::text), ' ') INTO v FROM public.quotation_revisions WHERE quotation_id = current_setting('td.q')::uuid;
  IF v ~ 'agreed with buyer|tax_note' THEN RAISE EXCEPTION 'FAIL: revision snapshot carries a tax note'; END IF;
END $$;
SELECT ok(true, 'the public quote has no tax note or reason');

-- ---------------------------------------------------------------------------
-- 12. Internals
-- ---------------------------------------------------------------------------
SELECT ok(NOT EXISTS (
  SELECT 1 FROM unnest(ARRAY['anon', 'authenticated', 'service_role', 'app_login', 'sync_worker', 'audit_writer']) r
  WHERE has_table_privilege(r, 'public.document_tax_notes', 'SELECT,INSERT,UPDATE,DELETE') OR has_any_column_privilege(r, 'public.document_tax_notes', 'UPDATE')
     OR has_function_privilege(r, 'app.rpc_order_tax_override(uuid, timestamptz, jsonb, text)', 'EXECUTE')),
  'no browser, login or worker role reaches the notes');

SELECT * FROM finish();
ROLLBACK;
