-- Pre-launch hardening, sprint A (migration 027): currency lock, claim size and expired leases, credential rotation, webhook
-- body replay, bundle snapshots, credit-note balances and cash refunds, POS replay, PO prepayments, RTO guard, tracking
-- privacy, AI credit request keys and the /admin sandbox switch.
-- Each DO block RAISEs 'FAIL: ...' and stops the file; the `ok` after it names what held.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(14);

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('ca000000-0000-4000-8000-000000000001', 'pla-test', 'PLA Test', false, 50, 5, 20, 5, 500, 3);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode, onboarding_completed_at, registered_address, support_email, support_phone) VALUES
  ('1a000000-0000-4000-8000-00000000000a', 'pla-test-a', 'PLA Test A', 'IN', 'INR', true, now(),
   '{"line1": "7 Mill Road", "city": "Pune", "region": "MH", "postalCode": "411001", "countryCode": "IN"}', 'help@pla.test', '+91 20 1234'),
  ('1a000000-0000-4000-8000-00000000000b', 'pla-test-b', 'PLA Test B', 'IN', 'INR', false, now(), '{"countryCode": "IN"}', NULL, NULL);
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('1a000000-0000-4000-8000-00000000000a', 'ca000000-0000-4000-8000-000000000001', 'active'),
  ('1a000000-0000-4000-8000-00000000000b', 'ca000000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('2a000000-0000-4000-8000-000000000001', 'admin@pla.test'), ('2a000000-0000-4000-8000-000000000003', 'wh@pla.test'),
  ('2a000000-0000-4000-8000-000000000004', 'rep@pla.test'), ('2a000000-0000-4000-8000-000000000006', 'adminb@pla.test'),
  ('2a000000-0000-4000-8000-000000000009', 'root@pla.test');
INSERT INTO public.platform_admins (user_id) VALUES ('2a000000-0000-4000-8000-000000000009');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('1a000000-0000-4000-8000-00000000000a', '2a000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('1a000000-0000-4000-8000-00000000000a', '2a000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('1a000000-0000-4000-8000-00000000000a', '2a000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('1a000000-0000-4000-8000-00000000000b', '2a000000-0000-4000-8000-000000000006', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('3a000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('3a000000-0000-4000-8000-00000000000b', '1a000000-0000-4000-8000-00000000000b', 'WB', 'WH B');
INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config) VALUES
  ('1a000000-0000-4000-8000-00000000000a', 'GST', 'IN', 'IN_GST', true, '{"home_region": "27", "prices_include_tax": false, "default_rate": "18", "tax_id": "27AAAAA0000A1Z5"}');
INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, is_bundle, track_inventory) VALUES
  ('4a000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', 'PLA-1', 'Item One', 40, 100, false, true),
  ('4a000000-0000-4000-8000-000000000009', '1a000000-0000-4000-8000-00000000000a', 'PLA-EMPTY', 'Empty combo', NULL, 100, true, false),
  ('4a000000-0000-4000-8000-00000000000b', '1a000000-0000-4000-8000-00000000000b', 'PLA-B', 'Item B', 10, 20, false, true);
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key) VALUES
  ('1a000000-0000-4000-8000-00000000000a', '3a000000-0000-4000-8000-000000000001', '4a000000-0000-4000-8000-000000000001', 'available', 50, 0, 'opening', 'pla-seed-1');
INSERT INTO public.pos_registers (id, tenant_id, warehouse_id, code, name) VALUES
  ('6a000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', '3a000000-0000-4000-8000-000000000001', 'R1', 'Counter 1'),
  ('6a000000-0000-4000-8000-000000000002', '1a000000-0000-4000-8000-00000000000a', '3a000000-0000-4000-8000-000000000001', 'R2', 'Counter 2');
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, credentials_ciphertext, credentials_key_version) VALUES
  ('7a000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', NULL, NULL),
  ('7a000000-0000-4000-8000-000000000002', '1a000000-0000-4000-8000-00000000000a', 'woocommerce', 'IN', false, 'connected', decode(repeat('ab', 48), 'hex'), 1),
  ('7a000000-0000-4000-8000-00000000000b', '1a000000-0000-4000-8000-00000000000b', 'shopify', 'IN', true, 'sandbox', NULL, NULL);
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('8a000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', '4a000000-0000-4000-8000-000000000001', '7a000000-0000-4000-8000-000000000001', 'X-1'),
  ('8a000000-0000-4000-8000-000000000002', '1a000000-0000-4000-8000-00000000000a', '4a000000-0000-4000-8000-000000000001', '7a000000-0000-4000-8000-000000000002', 'X-1'),
  ('8a000000-0000-4000-8000-00000000000b', '1a000000-0000-4000-8000-00000000000b', '4a000000-0000-4000-8000-00000000000b', '7a000000-0000-4000-8000-00000000000b', 'X-B');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('9a000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000001', '8a000000-0000-4000-8000-000000000001', '4a000000-0000-4000-8000-000000000001', 'live'),
  ('9a000000-0000-4000-8000-000000000002', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000002', '8a000000-0000-4000-8000-000000000002', '4a000000-0000-4000-8000-000000000001', 'live'),
  ('9a000000-0000-4000-8000-00000000000b', '1a000000-0000-4000-8000-00000000000b', '7a000000-0000-4000-8000-00000000000b', '8a000000-0000-4000-8000-00000000000b', '4a000000-0000-4000-8000-00000000000b', 'live');

GRANT app_login TO postgres;
GRANT sync_worker TO postgres;
CREATE FUNCTION public.ta_as(p_user integer, p_tenant uuid DEFAULT '1a000000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM set_config('app.platform_sig', '', true);
  PERFORM app.set_request_context(('2a000000-0000-4000-8000-00000000000' || p_user)::uuid, p_tenant);
END $$;
CREATE FUNCTION public.ta_root() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM set_config('app.ctx_sig', '', true);
  PERFORM app.set_platform_context('2a000000-0000-4000-8000-000000000009', 'da000000-0000-4000-8000-000000000001');
END $$;
CREATE FUNCTION public.ta_none() RETURNS void LANGUAGE sql AS $$
  SELECT set_config('app.ctx_sig', '', true), set_config('app.platform_sig', '', true), set_config('app.current_tenant_id', '', true);
$$;
CREATE FUNCTION public.ta_fails(p_sql text, p_state text, p_what text, p_detail text DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $$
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
CREATE FUNCTION public.ta_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
-- One-line document, 18% GST split into CGST / SGST, exclusive prices.
CREATE FUNCTION public.ta_doc(p_qty numeric, p_product uuid DEFAULT '4a000000-0000-4000-8000-000000000001') RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'lines', jsonb_build_array(jsonb_build_object('product_id', p_product, 'quantity', p_qty, 'unit_price', 100, 'discount', 0,
      'taxable_value', p_qty * 100, 'tax_rate', 18, 'tax_amount', p_qty * 18, 'line_total', p_qty * 118,
      'tax_components', jsonb_build_array(jsonb_build_object('code', 'CGST', 'rate', 9, 'amount', p_qty * 9), jsonb_build_object('code', 'SGST', 'rate', 9, 'amount', p_qty * 9)))),
    'totals', jsonb_build_object('subtotal', p_qty * 100, 'tax_total', p_qty * 18, 'discount_total', 0, 'rounding_adjustment', 0, 'shipping_total', 0, 'grand_total', p_qty * 118))
$$;
-- status|payment status|paid|credited|refunded|balance of an invoice and its order.
CREATE FUNCTION public.ta_inv(p_id uuid) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws('|', i.status, o.payment_status, trim_scale(i.amount_paid), trim_scale(i.amount_credited), trim_scale(i.amount_refunded), trim_scale(i.balance_due))
  FROM public.invoices i LEFT JOIN public.orders o ON o.id = i.order_id WHERE i.id = p_id
$$;
CREATE FUNCTION public.ta_credit(p_invoice uuid, p_qty numeric, p_key text, p_register uuid DEFAULT NULL) RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws('|', trim_scale(r.amount), trim_scale(r.refund_amount), r.replayed)
  FROM app.rpc_credit_note_issue(p_invoice,
    (SELECT jsonb_agg(jsonb_build_object('invoice_item_id', ii.id, 'quantity', p_qty)) FROM public.invoice_items ii WHERE ii.invoice_id = p_invoice),
    'customer return', NULL, p_key, p_register) r
$$;

-- ---------------------------------------------------------------------------
-- 1. Base currency
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  B constant uuid := '1a000000-0000-4000-8000-00000000000b';
BEGIN
  PERFORM public.ta_fails(format('INSERT INTO public.orders (tenant_id, channel, currency, base_currency, exchange_rate, base_grand_total, order_number, source, status, subtotal, grand_total)
    VALUES (%L, ''manual'', ''INR'', ''USD'', 1, 0, ''SO-CUR'', ''manual'', ''pending'', 0, 0)', B), '40001', 'document in a base currency the workspace no longer uses', 'base_currency_changed');
  UPDATE public.tenants SET base_currency = 'USD' WHERE id = B;
  UPDATE public.tenants SET base_currency = 'INR' WHERE id = B;
  INSERT INTO public.orders (tenant_id, channel, currency, external_order_id, subtotal, grand_total) VALUES (B, 'shopify', 'INR', 'CUR-1', 0, 0);
  IF NOT EXISTS (SELECT 1 FROM pg_locks l CROSS JOIN LATERAL (SELECT hashtextextended('tenant_currency:' || B, 0) AS k) h
                 WHERE l.locktype = 'advisory' AND l.pid = pg_backend_pid() AND l.mode = 'ShareLock' AND l.granted
                   AND l.classid::bigint = ((h.k >> 32) & 4294967295) AND l.objid::bigint = (h.k & 4294967295)) THEN
    RAISE EXCEPTION 'FAIL: a new order does not hold the tenant currency lock';
  END IF;
  PERFORM public.ta_fails(format('UPDATE public.tenants SET base_currency = ''USD'' WHERE id = %L', B), '22023', 'currency edit after the first order', 'base_currency');
  PERFORM public.ta_is((SELECT count(*)::text FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE '%\_06\_currency\_guard'), '5', 'currency guard on every document table');
END $$;
SELECT ok(true, 'documents and base currency edits exclude each other');

-- ---------------------------------------------------------------------------
-- 2. Inventory push flush stays inside the verified tenant
-- ---------------------------------------------------------------------------
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push DEFERRED;
DELETE FROM public.sync_jobs WHERE tenant_id IN ('1a000000-0000-4000-8000-00000000000a', '1a000000-0000-4000-8000-00000000000b');
SELECT public.ta_as(1);
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  -- A pending entry naming another workspace (the setting is writable by any code in the transaction).
  PERFORM set_config('omschannel.inv_push_pending', 'P:1a000000-0000-4000-8000-00000000000b::4a000000-0000-4000-8000-00000000000b;', true);
  PERFORM app.rpc_stock_adjust('3a000000-0000-4000-8000-000000000001', '4a000000-0000-4000-8000-000000000001', 'available', 1, 'receipt', 'flush scope', NULL, 'pla-adj-0001');
END $$;
-- What a commit does.
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;
RESET ROLE;
DO $$
BEGIN
  PERFORM public.ta_is((SELECT count(*)::text FROM public.sync_jobs WHERE tenant_id = '1a000000-0000-4000-8000-00000000000b'), '0', 'push queued for another workspace');
  PERFORM public.ta_is((SELECT count(*)::text FROM public.sync_jobs WHERE tenant_id = '1a000000-0000-4000-8000-00000000000a' AND job_type = 'inventory_push'), '2', 'own pushes queued');
END $$;
SELECT ok(true, 'deferred stock pushes are limited to the current tenant');

-- ---------------------------------------------------------------------------
-- 3. Claim size, running pushes, expired leases
-- ---------------------------------------------------------------------------
DELETE FROM public.sync_jobs WHERE tenant_id = '1a000000-0000-4000-8000-00000000000a';
INSERT INTO public.sync_jobs (id, tenant_id, channel_connection_id, listing_id, job_type, status, idempotency_key, attempts, max_attempts, lease_token, leased_until, run_after) VALUES
  -- L1: a push is running, a newer one is queued. L2: publish update out of attempts.
  ('ba000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000001', '9a000000-0000-4000-8000-000000000001', 'inventory_push', 'running', 'pla-push-run', 1, 5, gen_random_uuid(), now() + interval '1 minute', now()),
  ('ba000000-0000-4000-8000-000000000002', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000001', '9a000000-0000-4000-8000-000000000001', 'inventory_push', 'queued', 'pla-push-next', 0, 5, NULL, NULL, now() - interval '1 hour'),
  ('ba000000-0000-4000-8000-000000000003', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000002', '9a000000-0000-4000-8000-000000000002', 'listing_update', 'running', 'pla-upd-dead', 5, 5, gen_random_uuid(), now() - interval '1 minute', now()),
  ('ba000000-0000-4000-8000-000000000004', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000002', NULL, 'connection_test', 'running', 'pla-test-dead', 5, 5, gen_random_uuid(), now() - interval '1 minute', now()),
  ('ba000000-0000-4000-8000-000000000005', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000002', NULL, 'order_fetch', 'running', 'pla-fetch-retry', 1, 5, gen_random_uuid(), now() - interval '1 minute', now());
INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, job_type, status, idempotency_key, run_after)
SELECT '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000001', 'connection_test', 'queued', 'pla-bulk-000' || g, now() - interval '1 minute' FROM generate_series(1, 8) g;
SELECT public.ta_none();
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  n integer;
  v_push integer;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE job_type = 'inventory_push') INTO n, v_push FROM app.sync_claim_jobs(50, 120, '1a000000-0000-4000-8000-00000000000a', false);
  IF n <> 5 OR v_push <> 0 THEN RAISE EXCEPTION 'FAIL: claimed % jobs, % pushes (wanted 5, 0)', n, v_push; END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
  PERFORM public.ta_is((SELECT status || '|' || last_error_code FROM public.sync_jobs WHERE idempotency_key = 'pla-upd-dead'), 'dead|lease_expired', 'expired update');
  PERFORM public.ta_is((SELECT status FROM public.channel_listings WHERE id = '9a000000-0000-4000-8000-000000000002'), 'error', 'listing after a dead update');
  PERFORM public.ta_is((SELECT status || '|' || last_error_code FROM public.channel_connections WHERE id = '7a000000-0000-4000-8000-000000000002'), 'error|lease_expired', 'connection after a dead test');
  PERFORM public.ta_is((SELECT string_agg(event || ':' || status || ':' || error_code || ':' || attempt, ',' ORDER BY event) FROM public.sync_logs WHERE job_id IN
    ('ba000000-0000-4000-8000-000000000003', 'ba000000-0000-4000-8000-000000000004')), 'connection_test:dead:lease_expired:5,listing_update:dead:lease_expired:5', 'sync log of dead jobs');
  PERFORM public.ta_is((SELECT status FROM public.sync_jobs WHERE idempotency_key = 'pla-push-next'), 'queued', 'second push for a busy listing');
  IF (SELECT status FROM public.sync_jobs WHERE idempotency_key = 'pla-fetch-retry') NOT IN ('queued', 'running') THEN RAISE EXCEPTION 'FAIL: a job with attempts left was not requeued'; END IF;
  -- The running push finishes: its successor becomes claimable.
  UPDATE public.sync_jobs SET status = 'succeeded', lease_token = NULL, leased_until = NULL, completed_at = now() WHERE idempotency_key = 'pla-push-run';
  UPDATE public.sync_jobs SET run_after = now() + interval '1 hour' WHERE status = 'queued' AND job_type <> 'inventory_push' AND tenant_id = '1a000000-0000-4000-8000-00000000000a';
END $$;
SET LOCAL ROLE sync_worker;
DO $$
BEGIN
  PERFORM public.ta_is((SELECT string_agg(job_type, ',') FROM app.sync_claim_jobs(5, 120, '1a000000-0000-4000-8000-00000000000a', false)), 'inventory_push', 'push after the running one finished');
END $$;
RESET ROLE;
SELECT ok(true, 'claims are small, skip busy listings and record expired leases');

-- ---------------------------------------------------------------------------
-- 4. Credential rotation cancels connection tests
-- ---------------------------------------------------------------------------
DELETE FROM public.sync_jobs WHERE tenant_id = '1a000000-0000-4000-8000-00000000000a';
INSERT INTO public.sync_jobs (id, tenant_id, channel_connection_id, job_type, status, idempotency_key, attempts, lease_token, leased_until) VALUES
  ('ba000000-0000-4000-8000-000000000011', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000002', 'connection_test', 'running', 'pla-rot-run', 1, 'ea000000-0000-4000-8000-000000000001', now() + interval '1 minute'),
  ('ba000000-0000-4000-8000-000000000012', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000002', 'connection_test', 'queued', 'pla-rot-queued', 0, NULL, NULL),
  ('ba000000-0000-4000-8000-000000000013', '1a000000-0000-4000-8000-00000000000a', '7a000000-0000-4000-8000-000000000002', 'order_fetch', 'queued', 'pla-rot-fetch', 0, NULL, NULL);
SELECT public.ta_as(1);
SET LOCAL ROLE app_runtime;
UPDATE public.channel_connections SET display_name = 'Renamed' WHERE id = '7a000000-0000-4000-8000-000000000002';
DO $$ BEGIN
  PERFORM public.ta_is((SELECT status FROM public.sync_jobs WHERE idempotency_key = 'pla-rot-queued'), 'queued', 'rename cancelled a test');
END $$;
UPDATE public.channel_connections SET credentials_ciphertext = decode(repeat('cd', 48), 'hex'), status = 'pending' WHERE id = '7a000000-0000-4000-8000-000000000002';
RESET ROLE;
DO $$
BEGIN
  PERFORM public.ta_is((SELECT string_agg(status || ':' || coalesce(last_error_code, '-'), ',' ORDER BY idempotency_key) FROM public.sync_jobs WHERE idempotency_key LIKE 'pla-rot-%'),
    'queued:-,cancelled:credentials_rotated,cancelled:credentials_rotated', 'jobs after a key rotation');
END $$;
SELECT public.ta_none();
SET LOCAL ROLE sync_worker;
SELECT public.ta_fails($q$SELECT app.sync_job_finish('ba000000-0000-4000-8000-000000000011', 'ea000000-0000-4000-8000-000000000001', '{"ok": false, "error_code": "credentials_invalid"}')$q$, 'OM034', 'late result for the old keys');
RESET ROLE;
DO $$ BEGIN
  PERFORM public.ta_is((SELECT status FROM public.channel_connections WHERE id = '7a000000-0000-4000-8000-000000000002'), 'pending', 'old test result changed the new keys');
END $$;
SELECT ok(true, 'rotating keys cancels queued and running connection tests');

-- ---------------------------------------------------------------------------
-- 5. Webhook replay with a changed event id
-- ---------------------------------------------------------------------------
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  C constant uuid := '7a000000-0000-4000-8000-000000000001';
  e jsonb := jsonb_build_object('event_id', 'evt-1', 'topic', 'orders/create', 'event_type', 'order.created', 'external_order_id', '9001', 'body_hash', repeat('a', 64));
BEGIN
  PERFORM public.ta_is(app.marketplace_event_ingest(C, jsonb_build_array(e))->>'new', '1', 'first delivery');
  PERFORM public.ta_is(app.marketplace_event_ingest(C, jsonb_build_array(e || '{"event_id": "evt-forged"}'))::text, '{"new": 0, "received": 1, "duplicate": 1}', 'same body, new event id');
  PERFORM public.ta_is(app.marketplace_event_ingest(C, jsonb_build_array(e || '{"event_id": "evt-forged-2", "topic": "orders/cancelled", "event_type": "order.cancelled"}'))->>'new', '0', 'same body, other topic');
  PERFORM public.ta_is(app.marketplace_event_ingest(C, jsonb_build_array(e || jsonb_build_object('event_id', 'evt-2', 'body_hash', repeat('b', 64))))->>'new', '1', 'different body');
  PERFORM public.ta_is(app.marketplace_event_ingest(C, jsonb_build_array(
    e || jsonb_build_object('event_id', 'evt-3', 'external_order_id', '9003', 'body_hash', repeat('c', 64) || ':0'),
    e || jsonb_build_object('event_id', 'evt-4', 'external_order_id', '9004', 'body_hash', repeat('c', 64) || ':1')))->>'new', '2', 'two events in one body');
  PERFORM public.ta_is(app.marketplace_event_ingest(C, '[{"event_id": "relay-1", "topic": "t"}, {"event_id": "relay-2", "topic": "t"}]')->>'new', '2', 'relayed events without a body hash');
  PERFORM public.ta_fails($q$SELECT app.marketplace_event_ingest('7a000000-0000-4000-8000-000000000001', '[{"event_id": "e", "topic": "t", "body_hash": "xyz"}]')$q$, '22023', 'malformed body hash');
END $$;
RESET ROLE;
DO $$ BEGIN
  PERFORM public.ta_is((SELECT count(*)::text FROM public.notifications WHERE tenant_id = '1a000000-0000-4000-8000-00000000000a' AND external_order_id = '9001' AND event_type = 'order.cancelled'), '0', 'replay raised a false cancellation');
END $$;
SELECT ok(true, 'a replayed webhook body is a duplicate whatever its headers say');

-- ---------------------------------------------------------------------------
-- 6. Bundles without a snapshot; seller snapshot on invoices
-- ---------------------------------------------------------------------------
SELECT public.ta_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  d jsonb := public.ta_doc(1, '4a000000-0000-4000-8000-000000000009');
  h jsonb := '{"channel": "manual", "warehouse_id": "3a000000-0000-4000-8000-000000000001", "payment_type": "prepaid"}';
  r record;
  v jsonb;
BEGIN
  PERFORM public.ta_fails(format('SELECT app.rpc_order_create(%L, ''pla-empty-0001'')', h || d || '{"confirm": true}'), 'OM022', 'empty bundle reserved', 'bundle_empty');
  SELECT * INTO r FROM app.rpc_order_create(h || public.ta_doc(3) || '{"confirm": true}', 'pla-order-0001');
  SELECT * INTO r FROM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'pla-inv-0001');
  PERFORM set_config('pla.inv', r.invoice_id::text, true);
  SELECT seller INTO v FROM public.invoices WHERE id = r.invoice_id;
  PERFORM public.ta_is(concat_ws('|', v->'address'->>'line1', v->'address'->>'postal_code', v->'address'->>'country_code', v->>'support_email', v->>'support_phone'),
    '7 Mill Road|411001|IN|help@pla.test|+91 20 1234', 'seller snapshot');
END $$;
RESET ROLE;
SELECT public.ta_is(app.seller_address('{"countryCode": "IN"}')::text, NULL, 'country alone is not an address');
SELECT ok(true, 'empty bundles are refused and invoices carry the registered address');

-- Supply type follows the tax charged, then the engine's country order (shipping before billing).
SELECT public.ta_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  h jsonb := '{"channel": "manual", "warehouse_id": "3a000000-0000-4000-8000-000000000001", "payment_type": "prepaid", "confirm": true}';
  untaxed jsonb := '{"lines": [{"description": "Service", "quantity": 1, "unit_price": 100, "discount": 0, "taxable_value": 100, "tax_rate": 0, "tax_amount": 0, "line_total": 100, "tax_components": []}],
    "totals": {"subtotal": 100, "tax_total": 0, "discount_total": 0, "rounding_adjustment": 0, "shipping_total": 0, "grand_total": 100}}';
  c record;
  r record;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('ship', untaxed, NULL, 'US', 'export'), ('bill', untaxed, 'US', NULL, 'export'), ('both', untaxed, 'US', 'IN', 'intra_state'),
    ('gift', public.ta_doc(1), 'US', 'IN', 'intra_state'), ('home', public.ta_doc(1), NULL, NULL, 'intra_state')) x(k, doc, bill, ship, want) LOOP
    SELECT * INTO r FROM app.rpc_order_create(h || c.doc || jsonb_build_object('billing_address', jsonb_strip_nulls(jsonb_build_object('country_code', c.bill)),
      'shipping_address', jsonb_strip_nulls(jsonb_build_object('country_code', c.ship))), 'pla-supply-' || c.k);
    SELECT * INTO r FROM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'pla-supinv-' || c.k);
    PERFORM public.ta_is((SELECT supply_type FROM public.invoices WHERE id = r.invoice_id), c.want, 'supply type ' || c.k);
  END LOOP;
END $$;
RESET ROLE;
SELECT public.ta_is(concat_ws('|', app.supply_type('IN_GST', '[{"code": "IGST"}]', 'US', 'IN'), app.supply_type('UK_VAT', '[{"code": "VAT"}]', 'GB', 'GB'),
  app.supply_type('UK_VAT', '[]', 'FR', 'GB')), 'inter_state|domestic|export', 'supply type rules');
SELECT ok(true, 'invoice supply type never contradicts the tax charged');

-- ---------------------------------------------------------------------------
-- 7. Credit-note balances on an invoice without cash refunds (3 x 118 = 354)
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  I uuid := current_setting('pla.inv')::uuid;
  r record;
BEGIN
  PERFORM public.ta_is(public.ta_credit(I, 1, 'pla-cn-0001'), '118|0|f', 'first credit note');
  PERFORM public.ta_is(public.ta_inv(I), 'issued|unpaid|0|118|0|236', 'credited, nothing paid');
  PERFORM app.rpc_payment_record(I, 'upi', 200, NULL, NULL, 'pla-pay-0001');
  PERFORM public.ta_is(public.ta_inv(I), 'partially_paid|partially_paid|200|118|0|36', 'part paid');
  PERFORM public.ta_fails(format('SELECT public.ta_credit(%L, 1, ''pla-cn-nosess'', ''6a000000-0000-4000-8000-000000000001'')', I), 'OM048', 'refund without an open session', 'session_closed');
  -- 200 paid, 236 credited of 354: overpaid by 82, the balance must stop at zero and the invoice must close.
  PERFORM public.ta_is(public.ta_credit(I, 1, 'pla-cn-0002'), '118|0|f', 'second credit note');
  PERFORM public.ta_is(public.ta_inv(I), 'paid|paid|200|236|0|0', 'balance clamped at zero');
  PERFORM public.ta_fails(format('SELECT app.rpc_payment_record(%L, ''upi'', 1, NULL, NULL, ''pla-pay-0002'')', I), 'OM043', 'payment on a settled invoice');
  PERFORM public.ta_is(public.ta_credit(I, 1, 'pla-cn-0003'), '118|0|f', 'last credit note');
  PERFORM public.ta_is(public.ta_inv(I), 'paid|refunded|200|354|0|0', 'fully credited');
  PERFORM public.ta_is(public.ta_credit(I, 1, 'pla-cn-0003'), '118|0|t', 'credit note replay');
END $$;
RESET ROLE;
SELECT ok(true, 'credit notes keep balance and payment status exact and never negative');

-- ---------------------------------------------------------------------------
-- 8. Cash refunds in the open register session
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  R1 constant uuid := '6a000000-0000-4000-8000-000000000001';
  R2 constant uuid := '6a000000-0000-4000-8000-000000000002';
  s1 uuid; s2 uuid;
  r record;
  v_sale jsonb := jsonb_build_object('register_id', R1, 'client_hash', repeat('1', 64)) || public.ta_doc(2);
BEGIN
  SELECT session_id INTO s1 FROM app.rpc_pos_session_open(R1, 100, 'pla-sess-0001');
  SELECT session_id INTO s2 FROM app.rpc_pos_session_open(R2, 50, 'pla-sess-0002');
  SELECT * INTO r FROM app.rpc_pos_checkout(v_sale || '{"payments": [{"method": "cash", "amount": "236"}]}', 'pla-pos-0001');
  PERFORM set_config('pla.pos', r.invoice_id::text, true);
  PERFORM public.ta_is(public.ta_inv(r.invoice_id), 'paid|paid|236|0|0|0', 'POS bill');
  -- Counter 2 holds only its 50 float.
  PERFORM public.ta_fails(format('SELECT public.ta_credit(%L, 1, ''pla-cn-low1'', %L)', r.invoice_id, R2), 'OM048', 'refund larger than the drawer', 'insufficient_cash');
  PERFORM public.ta_is(public.ta_credit(r.invoice_id, 1, 'pla-cn-pos1', R1), '118|118|f', 'cash refund');
  PERFORM public.ta_is(public.ta_credit(r.invoice_id, 1, 'pla-cn-pos1', R1), '118|118|t', 'cash refund replay');
  PERFORM public.ta_is(public.ta_inv(r.invoice_id), 'paid|paid|236|118|118|0', 'half returned');
  PERFORM public.ta_is((SELECT string_agg(trim_scale(amount) || ':' || (pos_session_id = s1), ',') FROM public.payment_refunds WHERE invoice_id = r.invoice_id), '118:true', 'refund row');
  PERFORM public.ta_fails(format('INSERT INTO public.payment_refunds (tenant_id, credit_note_id, invoice_id, pos_session_id, amount, currency) SELECT tenant_id, credit_note_id, invoice_id, pos_session_id, 1, currency FROM public.payment_refunds LIMIT 1'), '42501', 'direct refund write');
  -- An unpaid credit has nothing to hand back.
  SELECT * INTO r FROM app.rpc_order_create('{"channel": "manual", "warehouse_id": "3a000000-0000-4000-8000-000000000001", "payment_type": "prepaid", "confirm": true}'::jsonb || public.ta_doc(1), 'pla-order-0002');
  SELECT * INTO r FROM app.rpc_invoice_issue(r.order_id, 'tax_invoice', NULL, false, NULL, 'pla-inv-0002');
  PERFORM public.ta_fails(format('SELECT public.ta_credit(%L, 1, ''pla-cn-unpaid'', %L)', r.invoice_id, R1), 'OM044', 'refund of an unpaid invoice', 'nothing_to_refund');
  -- 100 float + 236 sale - 118 refund.
  SELECT * INTO r FROM app.rpc_pos_session_close(s1, 218, NULL, 'pla-close-0001');
  PERFORM public.ta_is(trim_scale(r.expected_cash) || '|' || trim_scale(r.variance), '218|0', 'expected cash after a refund');
END $$;
RESET ROLE;
SELECT ok(true, 'cash refunds leave the drawer of the open session');

-- ---------------------------------------------------------------------------
-- 9. POS replay after the session closed
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  PERFORM public.ta_is((SELECT invoice_id::text FROM app.rpc_pos_checkout_replay('pla-pos-0001', repeat('1', 64))), current_setting('pla.pos'), 'replay after close');
  PERFORM public.ta_is((SELECT count(*)::text FROM app.rpc_pos_checkout_replay('pla-pos-none', repeat('1', 64))), '0', 'unknown key');
  PERFORM public.ta_fails($q$SELECT app.rpc_pos_checkout_replay('pla-pos-0001', repeat('2', 64))$q$, 'OM003', 'key reused for another sale');
END $$;
RESET ROLE;
SELECT public.ta_as(4);
SET LOCAL ROLE app_runtime;
SELECT public.ta_is((SELECT count(*)::text FROM app.rpc_pos_checkout_replay('pla-pos-0001', repeat('1', 64))), '0', 'another cashier sees the bill');
SELECT public.ta_is((SELECT count(*)::text FROM public.payment_refunds), '0', 'sales rep reads refunds');
RESET ROLE;
SELECT public.ta_as(3);
SET LOCAL ROLE app_runtime;
SELECT public.ta_fails($q$SELECT app.rpc_pos_checkout_replay('pla-pos-0001', repeat('1', 64))$q$, '42501', 'warehouse staff replays a sale');
RESET ROLE;
SELECT ok(true, 'a retried bill is answered from its stored result');

-- ---------------------------------------------------------------------------
-- 10. Cancelling a prepaid purchase order
-- ---------------------------------------------------------------------------
SELECT public.ta_as(1);
INSERT INTO public.suppliers (id, tenant_id, name, currency) VALUES ('fa000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', 'Mill', 'INR');
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_po uuid;
  v_pay uuid;
  v_at timestamptz;
BEGIN
  v_po := (app.rpc_po_save('{"supplier_id": "fa000000-0000-4000-8000-000000000001", "warehouse_id": "3a000000-0000-4000-8000-000000000001", "currency": "INR", "exchange_rate": "1", "lines": [{"product_id": "4a000000-0000-4000-8000-000000000001", "quantity": "10", "unit_price": "10", "tax_rate": "0"}]}'::jsonb, NULL, NULL, 'pla-po-0001')->>'purchase_order_id')::uuid;
  SELECT updated_at INTO v_at FROM public.purchase_orders WHERE id = v_po;
  PERFORM app.rpc_po_transition(v_po, 'send', NULL, v_at);
  v_pay := (app.rpc_supplier_payment(jsonb_build_object('purchase_order_id', v_po, 'amount', '40', 'method', 'upi', 'paid_at', now()::date), 'pla-spay-0001')->>'payment_id')::uuid;
  SELECT updated_at INTO v_at FROM public.purchase_orders WHERE id = v_po;
  PERFORM public.ta_fails(format('SELECT app.rpc_po_transition(%L, ''cancel'', ''not needed'', %L)', v_po, v_at), 'OM080', 'cancel with a prepayment', 'active_payments');
  PERFORM app.rpc_supplier_payment_void(v_pay, 'supplier returned it');
  SELECT updated_at INTO v_at FROM public.purchase_orders WHERE id = v_po;
  PERFORM public.ta_is(app.rpc_po_transition(v_po, 'cancel', 'not needed', v_at)->>'status', 'cancelled', 'cancel after the void');
END $$;
RESET ROLE;
SELECT ok(true, 'a purchase order with an open prepayment cannot be cancelled');

-- ---------------------------------------------------------------------------
-- 11. RTO confirmation, tracking privacy and revocation
-- ---------------------------------------------------------------------------
INSERT INTO public.orders (id, tenant_id, channel, currency, order_number, source, subtotal, grand_total, status) VALUES
  ('5a000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', 'manual', 'INR', 'SO-PLA-1', 'manual', 0, 0, 'shipped');
INSERT INTO public.shipments (id, tenant_id, order_id, route, provider, awb, carrier, sandbox, status) VALUES
  ('6b000000-0000-4000-8000-000000000001', '1a000000-0000-4000-8000-00000000000a', '5a000000-0000-4000-8000-000000000001', 'marketplace', 'delhivery', 'PLAAWB1', 'Delhivery', true, 'rto_in_transit');
INSERT INTO public.tracking_events (tenant_id, shipment_id, source, event_code, status, event_at, location, dedupe_key) VALUES
  ('1a000000-0000-4000-8000-00000000000a', '6b000000-0000-4000-8000-000000000001', 'webhook', 'it', 'in_transit', now() - interval '3 hours', 'Pune Hub', 'e1'),
  ('1a000000-0000-4000-8000-00000000000a', '6b000000-0000-4000-8000-000000000001', 'webhook', 'it', 'in_transit', now() - interval '2 hours', 'Flat B, Rose Residency', 'e2'),
  ('1a000000-0000-4000-8000-00000000000a', '6b000000-0000-4000-8000-000000000001', 'webhook', 'it', 'in_transit', now() - interval '1 hour', '12 Church Road', 'e3');
SELECT public.ta_as(3);
SET LOCAL ROLE app_runtime;
SELECT public.ta_fails($q$SELECT app.rpc_shipment_record_event('6b000000-0000-4000-8000-000000000001', 'rto_delivered', NULL, NULL, 'pla-rto-wh01')$q$, '42501', 'warehouse staff confirms a return delivery');
SELECT public.ta_fails($q$SELECT app.rpc_shipment_tracking_revoke('6b000000-0000-4000-8000-000000000001')$q$, '42501', 'warehouse staff revokes a link');
RESET ROLE;
SELECT public.ta_none();
SET LOCAL ROLE audit_writer;
DO $$
DECLARE v jsonb := app.public_tracking_get('pla-test-a', 'PLAAWB1');
BEGIN
  PERFORM public.ta_is((SELECT string_agg(coalesce(e->>'location', '-'), ',' ORDER BY n) FROM jsonb_array_elements(v->'events') WITH ORDINALITY x(e, n)), 'Pune Hub,-,-', 'public locations');
END $$;
RESET ROLE;
DO $$
BEGIN
  PERFORM public.ta_is((SELECT string_agg(coalesce(app.public_location(x), '-'), ',' ORDER BY n) FROM unnest(ARRAY['Bengaluru/Hoskote', 'Main St', 'MG_Road', 'c/o Ravi', 'St Louis', 'near temple', '  ', 'Unit 4', 'Rose Tower', 'Block C Green Park Colony', 'सेक्टर ४']) WITH ORDINALITY u(x, n)),
    'Bengaluru/Hoskote,-,-,-,St Louis,-,-,-,-,-,-', 'location mask');
END $$;
SELECT public.ta_as(6, '1a000000-0000-4000-8000-00000000000b');
SET LOCAL ROLE app_runtime;
SELECT public.ta_fails($q$SELECT app.rpc_shipment_tracking_revoke('6b000000-0000-4000-8000-000000000001')$q$, 'OM002', 'another workspace revokes a link');
RESET ROLE;
SELECT public.ta_as(1);
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  PERFORM public.ta_is(app.rpc_shipment_tracking_revoke('6b000000-0000-4000-8000-000000000001')->>'replayed', 'false', 'revoke');
  PERFORM public.ta_is(app.rpc_shipment_tracking_revoke('6b000000-0000-4000-8000-000000000001')->>'replayed', 'true', 'revoke twice');
  PERFORM public.ta_is(app.rpc_shipment_record_event('6b000000-0000-4000-8000-000000000001', 'rto_delivered', NULL, NULL, 'pla-rto-mgr1')->>'status', 'rto_delivered', 'manager confirms');
END $$;
RESET ROLE;
SELECT public.ta_none();
SET LOCAL ROLE audit_writer;
SELECT public.ta_is(app.public_tracking_get('pla-test-a', 'PLAAWB1')::text, NULL, 'revoked link still answers');
RESET ROLE;
SELECT ok(true, 'returns need a manager, street text is hidden and links can be revoked');

-- ---------------------------------------------------------------------------
-- 12. /admin: AI credits request key and the sandbox switch
-- ---------------------------------------------------------------------------
SELECT public.ta_as(1);
SET LOCAL ROLE app_runtime;
SELECT public.ta_fails($q$SELECT app.rpc_admin_sandbox_mode_set('1a000000-0000-4000-8000-00000000000a', false, 'go live please')$q$, '42501', 'tenant admin switches the mode');
SELECT public.ta_fails($q$UPDATE public.tenants SET sandbox_mode = false WHERE id = '1a000000-0000-4000-8000-00000000000a'$q$, '42501', 'direct mode write');
RESET ROLE;
SELECT public.ta_root();
DO $$
DECLARE
  A constant uuid := '1a000000-0000-4000-8000-00000000000a';
  v jsonb;
  v2 jsonb;
BEGIN
  v := app.rpc_admin_ai_credit_grant(A, 10, 'goodwill credit', 'pla-grant-0001');
  v2 := app.rpc_admin_ai_credit_grant(A, 10, 'goodwill credit', 'pla-grant-0001');
  PERFORM public.ta_is(concat_ws('|', v->>'bonus', v->>'replayed', v2->>'bonus', v2->>'replayed'), '10|false|10|true', 'grant and replay');
  PERFORM public.ta_is((SELECT count(*)::text FROM public.audit_logs WHERE tenant_id = A AND action = 'admin.ai_credits_granted'), '1', 'one grant audited');
  PERFORM public.ta_fails(format('SELECT app.rpc_admin_ai_credit_grant(%L, 20, ''goodwill credit'', ''pla-grant-0001'')', A), 'OM003', 'grant key reused for another amount');
  PERFORM public.ta_fails(format('SELECT app.rpc_admin_ai_credit_grant(%L, 10, ''goodwill credit'', NULL)', A), '22023', 'grant without a key', 'request_key');

  PERFORM public.ta_fails(format('SELECT app.rpc_admin_sandbox_mode_set(%L, false, ''no'')', A), '22023', 'switch without a reason', 'reason');
  PERFORM public.ta_fails(format('SELECT app.rpc_admin_sandbox_mode_set(%L, true, ''already there'')', A), 'OM088', 'switch to the same mode', 'unchanged');
  PERFORM public.ta_fails('SELECT app.rpc_admin_sandbox_mode_set(gen_random_uuid(), true, ''who is this'')', 'OM002', 'unknown workspace');
  PERFORM public.ta_is(app.rpc_admin_sandbox_mode_set(A, false, 'onboarding finished')->>'sandbox_mode', 'false', 'switch to live');
  PERFORM public.ta_is((SELECT sandbox_mode::text FROM public.tenants WHERE id = A), 'false', 'stored mode');
  PERFORM public.ta_is((SELECT concat_ws('|', actor_user_id, old_values->>'sandbox_mode', new_values->>'sandbox_mode', metadata->>'reason') FROM public.audit_logs WHERE tenant_id = A AND action = 'admin.sandbox_mode_set'),
    '2a000000-0000-4000-8000-000000000009|true|false|onboarding finished', 'switch audit');
END $$;
SELECT ok(true, 'control plane: grants replay, the sandbox switch is audited');

-- ---------------------------------------------------------------------------
-- 13. Catalog import with its lock pass (two-session behaviour: tests/integration/prelaunch.test.mts)
-- ---------------------------------------------------------------------------
SELECT public.ta_as(1);
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v jsonb;
BEGIN
  v := app.rpc_catalog_import('[{"row": 1, "sku": "PLA-1", "stock_qty": "2", "warehouse_code": "W1"}, {"row": 2, "sku": "PLA-NEW", "name": "New", "selling_price": "5", "stock_qty": "1"}]', true, 'pla-import-0001');
  PERFORM public.ta_is(concat_ws('|', v->>'status', v->'summary'->>'stock_in', v->'summary'->>'create'), 'committed|1|1', 'import');
  v := app.rpc_catalog_import('[{"row": 1, "sku": "PLA-EMPTY", "bundle_items": [{"sku": "pla-1", "quantity": "2"}, {"sku": "PLA-NEW", "quantity": "1"}]}]', true, 'pla-import-0002');
  PERFORM public.ta_is(concat_ws('|', v->>'status', v->'summary'->>'bundle_update'), 'committed|1', 'recipe import');
END $$;
RESET ROLE;
SELECT ok(true, 'catalog import commits stock and recipes through the lock pass');

SELECT * FROM finish();
ROLLBACK;
