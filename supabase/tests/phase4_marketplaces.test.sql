-- Phase 4: channel connections RBAC, credential isolation, SKU mapping guards, quota, sync queue.
-- Same convention as rls_smoke: each DO block RAISEs on failure; one pgTAP `ok` at the end.
-- Role scenarios run in savepoints so the one-shot request context can be set again.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);
-- 6.6: marketplace fan-out is flushed at commit; this suite checks the queue inside one transaction.
SET CONSTRAINTS public.stock_balances_enqueue_push, public.product_bundle_items_enqueue_push IMMEDIATE;

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels)
VALUES ('c4000000-0000-4000-8000-000000000001', 'p4-test', 'P4 Test', false, 10, 3, 20, 3);

INSERT INTO public.tenants (id, slug, name, country_code) VALUES
  ('14000000-0000-4000-8000-00000000000a', 'p4-test-a', 'P4 Test A', 'IN'),
  ('14000000-0000-4000-8000-00000000000b', 'p4-test-b', 'P4 Test B', 'GB');

-- Tenant B deliberately has no subscription: a quota check for B would raise OM010, so any
-- other error proves the tenant guard fired first.
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('14000000-0000-4000-8000-00000000000a', 'c4000000-0000-4000-8000-000000000001', 'active');

INSERT INTO public.users (id, email) VALUES
  ('24000000-0000-4000-8000-000000000001', 'admin@p4.test'),
  ('24000000-0000-4000-8000-000000000002', 'ops@p4.test'),
  ('24000000-0000-4000-8000-000000000003', 'wh@p4.test'),
  ('24000000-0000-4000-8000-000000000004', 'rep@p4.test'),
  ('24000000-0000-4000-8000-000000000005', 'viewer@p4.test'),
  ('24000000-0000-4000-8000-000000000006', 'adminb@p4.test');

INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('14000000-0000-4000-8000-00000000000a', '24000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('14000000-0000-4000-8000-00000000000a', '24000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('14000000-0000-4000-8000-00000000000a', '24000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('14000000-0000-4000-8000-00000000000a', '24000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('14000000-0000-4000-8000-00000000000a', '24000000-0000-4000-8000-000000000005', 'viewer'),
  ('14000000-0000-4000-8000-00000000000b', '24000000-0000-4000-8000-000000000006', 'tenant_admin');

INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('34000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('34000000-0000-4000-8000-00000000000b', '14000000-0000-4000-8000-00000000000b', 'WB', 'WH B');

INSERT INTO public.products (id, tenant_id, sku, name, cost_price, mrp, selling_price, hsn_sac, brand, is_bundle, track_inventory) VALUES
  ('44000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-00000000000a', 'P1', 'Product 1', 10, 500, 400, '6109', 'Acme', false, true),
  ('44000000-0000-4000-8000-000000000002', '14000000-0000-4000-8000-00000000000a', 'P2', 'Product 2', 10, 50, 40, '6109', 'Acme', false, true),
  ('44000000-0000-4000-8000-00000000000b', '14000000-0000-4000-8000-00000000000b', 'PB', 'Product B', 10, 20, 20, NULL, NULL, false, true);

INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
VALUES ('14000000-0000-4000-8000-00000000000a', '34000000-0000-4000-8000-000000000001',
        '44000000-0000-4000-8000-000000000001', 'available', 10, 0, 'opening', 'p4-seed-p1-w1');

-- Live Amazon IN connection with an (opaque) encrypted blob; sandbox Shopify; tenant B sandbox.
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status, credentials_ciphertext, credentials_key_version, credentials_preview)
VALUES
  ('54000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-00000000000a', 'amazon', 'IN', false, 'connected',
   decode(repeat('ab', 40), 'hex'), 1, '{"refresh_token": "****wxyz"}'),
  ('54000000-0000-4000-8000-000000000002', '14000000-0000-4000-8000-00000000000a', 'shopify', 'IN', true, 'sandbox', NULL, NULL, '{}'),
  ('54000000-0000-4000-8000-00000000000b', '14000000-0000-4000-8000-00000000000b', 'shopify', 'UK', true, 'sandbox', NULL, NULL, '{}');

INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('64000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-00000000000a', '44000000-0000-4000-8000-000000000002',
   '54000000-0000-4000-8000-000000000001', 'AMZ-P2'),
  ('64000000-0000-4000-8000-00000000000b', '14000000-0000-4000-8000-00000000000b', '44000000-0000-4000-8000-00000000000b',
   '54000000-0000-4000-8000-00000000000b', 'SHOP-PB');

INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id, status) VALUES
  ('74000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-00000000000a', '54000000-0000-4000-8000-000000000001',
   '64000000-0000-4000-8000-000000000001', '44000000-0000-4000-8000-000000000002', 'draft');

-- A queued live-channel job (worker-without-context scenario) and a log row.
INSERT INTO public.sync_jobs (id, tenant_id, channel_connection_id, job_type, idempotency_key) VALUES
  ('84000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-00000000000a', '54000000-0000-4000-8000-000000000001',
   'connection_test', 'fixture-test-0001');
INSERT INTO public.sync_logs (tenant_id, channel_connection_id, direction, status, event, payload, error_message)
VALUES ('14000000-0000-4000-8000-00000000000a', '54000000-0000-4000-8000-000000000001', 'outbound', 'success',
        'connection_test', '{"client_secret": "leak", "sku": "P1"}', 'Bearer abc failed');

GRANT app_login TO postgres;
GRANT sync_worker TO postgres;

DO $$
DECLARE
  v_row record;
BEGIN
  -- sync_logs: payload redacted, error text scrubbed, rows immutable even for the owner.
  SELECT payload, error_message INTO v_row FROM public.sync_logs WHERE event = 'connection_test'
    AND tenant_id = '14000000-0000-4000-8000-00000000000a';
  IF v_row.payload->>'client_secret' <> '[redacted]' OR v_row.payload->>'sku' <> 'P1' THEN
    RAISE EXCEPTION 'FAIL: sync_logs payload not redacted (%)', v_row.payload;
  END IF;
  IF v_row.error_message <> '[redacted]' THEN
    RAISE EXCEPTION 'FAIL: sync_logs error message kept a bearer token';
  END IF;
  BEGIN
    UPDATE public.sync_logs SET status = 'failed' WHERE tenant_id = '14000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'FAIL: sync_logs UPDATE allowed for owner';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Privilege surface.
  IF has_column_privilege('app_runtime', 'public.channel_connections', 'credentials_ciphertext', 'SELECT') THEN
    RAISE EXCEPTION 'FAIL: app_runtime can read credentials_ciphertext';
  END IF;
  IF NOT has_column_privilege('app_runtime', 'public.channel_connections', 'credentials_ciphertext', 'UPDATE') THEN
    RAISE EXCEPTION 'FAIL: app_runtime cannot rotate credentials';
  END IF;
  IF has_function_privilege('app_runtime', 'app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)', 'EXECUTE')
     OR has_function_privilege('app_login', 'app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)', 'EXECUTE')
     OR has_function_privilege('ledger_writer', 'app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: legacy rpc_stock_ledger_adjust still executable';
  END IF;
  -- sync_logs redaction runs as sync_runner: both redaction helpers must be executable by it.
  IF NOT has_function_privilege('sync_runner', 'app.audit_key_is_sensitive(text)', 'EXECUTE')
     OR NOT has_function_privilege('sync_runner', 'app.redact_audit_json(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: sync_runner cannot run the sync_logs redaction helpers';
  END IF;
  IF has_function_privilege('app_runtime', 'app.sync_job_credentials(uuid, uuid)', 'EXECUTE')
     OR NOT has_function_privilege('sync_worker', 'app.sync_job_credentials(uuid, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: credential RPC grants wrong';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'app' AND p.proname IN ('sync_job_credentials', 'rpc_sync_enqueue', 'sync_job_finish')
               AND (NOT p.prosecdef OR p.proconfig IS NULL OR NOT ('search_path=""' = ANY (p.proconfig))
                    OR pg_get_userbyid(p.proowner) <> 'sync_runner')) THEN
    RAISE EXCEPTION 'FAIL: definer functions must be owned by sync_runner with an empty search_path';
  END IF;
  -- Guard trigger fires before the quota trigger (names sort).
  IF (SELECT array_agg(tgname ORDER BY tgname) FROM pg_trigger
      WHERE tgrelid = 'public.channel_connections'::regclass AND tgname IN ('channel_connections_05_guard', 'channel_connections_plan_quota'))
     <> ARRAY['channel_connections_05_guard', 'channel_connections_plan_quota']::name[] THEN
    RAISE EXCEPTION 'FAIL: channel_connections trigger order';
  END IF;
  -- Region pack validation.
  BEGIN
    INSERT INTO public.channel_connections (tenant_id, channel, region, sandbox, status)
    VALUES ('14000000-0000-4000-8000-00000000000a', 'flipkart', 'US', true, 'sandbox');
    RAISE EXCEPTION 'FAIL: flipkart accepted outside the IN pack';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.channel_connections (tenant_id, channel, region, sandbox, status, credentials_ciphertext, credentials_key_version)
    VALUES ('14000000-0000-4000-8000-00000000000a', 'noon', 'AE', true, 'sandbox', decode(repeat('ab', 40), 'hex'), 1);
    RAISE EXCEPTION 'FAIL: sandbox connection stored secrets';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

-- ---------------------------------------------------------------------------
-- Sales Rep: read-only listing status, no credentials, no writes, no queue
-- ---------------------------------------------------------------------------
SAVEPOINT rep_ctx;
DO $$ BEGIN
  PERFORM app.set_request_context('24000000-0000-4000-8000-000000000004', '14000000-0000-4000-8000-00000000000a');
END $$;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
  v_msg text;
  v_detail text;
BEGIN
  SELECT count(*) INTO n FROM public.channel_connections;
  IF n <> 2 THEN RAISE EXCEPTION 'FAIL: expected 2 own connections, got %', n; END IF;
  SELECT count(*) INTO n FROM public.channel_listings;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: sales_rep cannot read listing status'; END IF;
  SELECT count(*) INTO n FROM public.sync_jobs;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sales_rep can read sync jobs'; END IF;
  SELECT count(*) INTO n FROM public.sync_logs;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sales_rep can read sync logs'; END IF;

  -- Direct credential-column reads are denied for every tenant role.
  BEGIN
    PERFORM credentials_ciphertext FROM public.channel_connections;
    RAISE EXCEPTION 'FAIL: credentials_ciphertext readable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.channel_connections;
    RAISE EXCEPTION 'FAIL: SELECT * on channel_connections allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM app.sync_job_credentials('84000000-0000-4000-8000-000000000001', gen_random_uuid());
    RAISE EXCEPTION 'FAIL: tenant session called the credential RPC';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Cross-tenant tenant_id: rejected before the role lock (message is the tenant guard's).
  BEGIN
    INSERT INTO public.channel_connections (tenant_id, channel, region, sandbox)
    VALUES ('14000000-0000-4000-8000-00000000000b', 'shopify', 'UK', true);
    RAISE EXCEPTION 'FAIL: cross-tenant connection insert allowed';
  EXCEPTION WHEN insufficient_privilege THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg <> 'cannot write rows for another workspace' THEN
      RAISE EXCEPTION 'FAIL: tenant guard did not fire first (%)', v_msg;
    END IF;
  END;
  -- Own tenant: role lock refuses (before the quota trigger could run).
  BEGIN
    INSERT INTO public.channel_connections (tenant_id, channel, region, sandbox)
    VALUES ('14000000-0000-4000-8000-00000000000a', 'meesho', 'IN', true);
    RAISE EXCEPTION 'FAIL: sales_rep created a connection';
  EXCEPTION WHEN insufficient_privilege THEN
    GET STACKED DIAGNOSTICS v_msg = MESSAGE_TEXT;
    IF v_msg <> 'role not permitted' THEN RAISE EXCEPTION 'FAIL: unexpected denial %', v_msg; END IF;
  END;
  UPDATE public.channel_connections SET display_name = 'hijack';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sales_rep updated connections'; END IF;
  DELETE FROM public.channel_connections;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sales_rep deleted connections'; END IF;

  -- Cross-tenant reference on sku_mappings: rejected before the role lock.
  BEGIN
    INSERT INTO public.sku_mappings (tenant_id, product_id, channel_connection_id, external_sku)
    VALUES ('14000000-0000-4000-8000-00000000000a', '44000000-0000-4000-8000-000000000001',
            '54000000-0000-4000-8000-00000000000b', 'X-1');
    RAISE EXCEPTION 'FAIL: foreign connection accepted on sku_mappings';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF v_detail <> 'channel_connection_id' THEN RAISE EXCEPTION 'FAIL: wrong reference %', v_detail; END IF;
  END;
  BEGIN
    INSERT INTO public.sku_mappings (tenant_id, product_id, channel_connection_id, external_sku)
    VALUES ('14000000-0000-4000-8000-00000000000a', '44000000-0000-4000-8000-000000000001',
            '54000000-0000-4000-8000-000000000002', 'X-1');
    RAISE EXCEPTION 'FAIL: sales_rep created a mapping';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM app.rpc_sync_enqueue('listing_publish', '54000000-0000-4000-8000-000000000001',
                                        '74000000-0000-4000-8000-000000000001', 'rep-pub-0001');
    RAISE EXCEPTION 'FAIL: sales_rep enqueued a publish';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_channel_disconnect('54000000-0000-4000-8000-000000000001');
    RAISE EXCEPTION 'FAIL: sales_rep disconnected a channel';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_ledger_adjust('34000000-0000-4000-8000-000000000001', '44000000-0000-4000-8000-000000000001',
                                        'available', 1, 'rep-legacy-0001');
    RAISE EXCEPTION 'FAIL: legacy ledger RPC executable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT rep_ctx;

-- ---------------------------------------------------------------------------
-- Warehouse staff: no connection / listing writes
-- ---------------------------------------------------------------------------
SAVEPOINT wh_ctx;
DO $$ BEGIN
  PERFORM app.set_request_context('24000000-0000-4000-8000-000000000003', '14000000-0000-4000-8000-00000000000a');
END $$;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
BEGIN
  UPDATE public.channel_listings SET title = 'x';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse_staff edited a listing'; END IF;
  UPDATE public.channel_connections SET buffer_stock = 5;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse_staff edited buffer rules'; END IF;
  BEGIN
    PERFORM app.rpc_sync_retry('84000000-0000-4000-8000-000000000001');
    RAISE EXCEPTION 'FAIL: warehouse_staff retried a job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT wh_ctx;

-- ---------------------------------------------------------------------------
-- Tenant admin: connections, quota, mappings, listings, queue, worker round trip
-- ---------------------------------------------------------------------------
SAVEPOINT admin_ctx;
DO $$ BEGIN
  PERFORM app.set_request_context('24000000-0000-4000-8000-000000000001', '14000000-0000-4000-8000-00000000000a');
END $$;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
  v_row record;
  v_r record;
  v_r2 record;
  v_map uuid;
  v_listing uuid;
  v_detail text;
BEGIN
  -- Quota: plan allows 3 connections, 2 exist. Sandbox counts like any other connection.
  INSERT INTO public.channel_connections (tenant_id, channel, region, sandbox, display_name)
  VALUES ('14000000-0000-4000-8000-00000000000a', 'flipkart', 'IN', true, 'Flipkart sandbox')
  RETURNING status, created_by INTO v_row;
  IF v_row.status <> 'sandbox' OR v_row.created_by <> '24000000-0000-4000-8000-000000000001' THEN
    RAISE EXCEPTION 'FAIL: insert defaults not enforced (%)', v_row;
  END IF;
  SELECT count(*) INTO n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid();
  IF n < 1 THEN RAISE EXCEPTION 'FAIL: quota advisory lock not taken'; END IF;
  BEGIN
    INSERT INTO public.channel_connections (tenant_id, channel, region, sandbox)
    VALUES ('14000000-0000-4000-8000-00000000000a', 'meesho', 'IN', true);
    RAISE EXCEPTION 'FAIL: connected-channel quota not enforced';
  EXCEPTION WHEN SQLSTATE 'OM011' THEN NULL;
  END;

  -- Tenants cannot mark a live connection connected / error themselves.
  BEGIN
    UPDATE public.channel_connections SET status = 'error' WHERE id = '54000000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'FAIL: tenant forged connection status';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  -- Credential rotation is write-only.
  UPDATE public.channel_connections
  SET credentials_ciphertext = decode(repeat('cd', 40), 'hex'), credentials_key_version = 2,
      credentials_preview = '{"refresh_token": "****abcd"}', credentials_updated_at = now(), status = 'pending'
  WHERE id = '54000000-0000-4000-8000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: admin could not rotate credentials'; END IF;
  BEGIN
    DELETE FROM public.channel_connections WHERE id = '54000000-0000-4000-8000-000000000002';
    RAISE EXCEPTION 'FAIL: active connection deleted';
  EXCEPTION WHEN SQLSTATE 'OM032' THEN NULL;
  END;
  BEGIN
    UPDATE public.channel_connections SET stock_warehouse_ids = ARRAY['34000000-0000-4000-8000-00000000000b']::uuid[]
    WHERE id = '54000000-0000-4000-8000-000000000002';
    RAISE EXCEPTION 'FAIL: foreign warehouse accepted as stock source';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;

  -- Mappings.
  BEGIN
    INSERT INTO public.sku_mappings (tenant_id, product_id, channel_connection_id, external_sku)
    VALUES ('14000000-0000-4000-8000-00000000000a', '44000000-0000-4000-8000-00000000000b',
            '54000000-0000-4000-8000-000000000002', 'X-2');
    RAISE EXCEPTION 'FAIL: foreign product accepted on sku_mappings';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    INSERT INTO public.sku_mappings (tenant_id, product_id, channel_connection_id, external_sku)
    VALUES ('14000000-0000-4000-8000-00000000000b', '44000000-0000-4000-8000-00000000000b',
            '54000000-0000-4000-8000-00000000000b', 'X-3');
    RAISE EXCEPTION 'FAIL: cross-tenant mapping insert allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO public.sku_mappings (tenant_id, product_id, channel_connection_id, external_sku, buffer_stock)
  VALUES ('14000000-0000-4000-8000-00000000000a', '44000000-0000-4000-8000-000000000001',
          '54000000-0000-4000-8000-000000000002', 'SHOP-P1', 2)
  RETURNING id INTO v_map;

  -- Listings: product / connection come from the mapping; status is not caller-controlled.
  BEGIN
    INSERT INTO public.channel_listings (tenant_id, sku_mapping_id, channel_connection_id, product_id)
    VALUES ('14000000-0000-4000-8000-00000000000a', '64000000-0000-4000-8000-00000000000b',
            '54000000-0000-4000-8000-000000000002', '44000000-0000-4000-8000-000000000001');
    RAISE EXCEPTION 'FAIL: foreign mapping accepted on channel_listings';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  INSERT INTO public.channel_listings (tenant_id, sku_mapping_id, channel_connection_id, product_id, attributes)
  VALUES ('14000000-0000-4000-8000-00000000000a', v_map, '54000000-0000-4000-8000-000000000001',
          '44000000-0000-4000-8000-000000000002', '{"hsn": "6109"}')
  RETURNING id INTO v_listing;
  SELECT product_id, channel_connection_id, status INTO v_row FROM public.channel_listings WHERE id = v_listing;
  IF v_row.product_id <> '44000000-0000-4000-8000-000000000001'
     OR v_row.channel_connection_id <> '54000000-0000-4000-8000-000000000002' OR v_row.status <> 'draft' THEN
    RAISE EXCEPTION 'FAIL: listing refs not derived from mapping (%)', v_row;
  END IF;
  BEGIN
    UPDATE public.channel_listings SET status = 'live' WHERE id = v_listing;
    RAISE EXCEPTION 'FAIL: tenant set listing status';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Queue idempotency.
  SELECT * INTO v_r FROM app.rpc_sync_enqueue('listing_publish', '54000000-0000-4000-8000-000000000002', v_listing, 'pub-key-0001');
  SELECT * INTO v_r2 FROM app.rpc_sync_enqueue('listing_publish', '54000000-0000-4000-8000-000000000002', v_listing, 'pub-key-0001');
  IF v_r.replayed OR NOT v_r2.replayed OR v_r.job_id <> v_r2.job_id THEN
    RAISE EXCEPTION 'FAIL: enqueue replay not idempotent (% / %)', v_r, v_r2;
  END IF;
  SELECT count(*) INTO n FROM public.sync_jobs WHERE idempotency_key = 'pub-key-0001';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: replay created % jobs', n; END IF;
  BEGIN
    PERFORM * FROM app.rpc_sync_enqueue('connection_test', '54000000-0000-4000-8000-000000000002', NULL, 'pub-key-0001');
    RAISE EXCEPTION 'FAIL: idempotency key reused with different parameters';
  EXCEPTION WHEN SQLSTATE 'OM003' THEN NULL;
  END;
  BEGIN
    PERFORM * FROM app.rpc_sync_enqueue('listing_publish', '54000000-0000-4000-8000-000000000002', v_listing, 'pub-key-0002');
    RAISE EXCEPTION 'FAIL: second in-flight publish accepted';
  EXCEPTION WHEN SQLSTATE 'OM031' THEN
    GET STACKED DIAGNOSTICS v_detail = PG_EXCEPTION_DETAIL;
    IF v_detail <> 'listing_busy' THEN RAISE EXCEPTION 'FAIL: wrong conflict detail %', v_detail; END IF;
  END;
  BEGIN
    PERFORM * FROM app.rpc_sync_enqueue('listing_publish', '54000000-0000-4000-8000-00000000000b',
                                        '74000000-0000-4000-8000-000000000001', 'pub-key-0003');
    RAISE EXCEPTION 'FAIL: enqueue on a foreign connection';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    PERFORM * FROM app.rpc_sync_enqueue('listing_publish', '54000000-0000-4000-8000-000000000001',
                                        '74000000-0000-4000-8000-000000000001', 'pub-key-0004');
    RAISE EXCEPTION 'FAIL: enqueue on a pending (unverified) live connection';
  EXCEPTION WHEN SQLSTATE 'OM030' THEN NULL;
  END;
  BEGIN
    UPDATE public.channel_listings SET title = 'Edited while queued' WHERE id = v_listing;
    RAISE EXCEPTION 'FAIL: listing edited while publish pending';
  EXCEPTION WHEN SQLSTATE 'OM031' THEN NULL;
  END;
  IF (SELECT status FROM public.channel_listings WHERE id = v_listing) <> 'queued' THEN
    RAISE EXCEPTION 'FAIL: listing not marked queued';
  END IF;

  PERFORM set_config('p4.listing', v_listing::text, true);
  PERFORM set_config('p4.map', v_map::text, true);
END $$;

-- Worker (tenant context still set: sync_runner is scoped to this tenant).
RESET ROLE;
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  v_listing uuid := current_setting('p4.listing')::uuid;
  v_claim record;
  v_ctx jsonb;
  v_status text;
  n bigint;
BEGIN
  BEGIN
    PERFORM 1 FROM public.channel_connections;
    RAISE EXCEPTION 'FAIL: sync_worker has direct table access';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  SELECT * INTO v_claim FROM app.sync_claim_jobs(10, 60, '14000000-0000-4000-8000-00000000000a', true);
  IF v_claim.job_type <> 'listing_publish' OR v_claim.attempts <> 1 OR NOT v_claim.sandbox THEN
    RAISE EXCEPTION 'FAIL: unexpected claim %', v_claim;
  END IF;
  SELECT count(*) INTO n FROM app.sync_claim_jobs(10, 60, '14000000-0000-4000-8000-00000000000a', true);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: leased job claimed twice'; END IF;

  v_ctx := app.sync_job_context(v_claim.job_id, v_claim.lease_token);
  IF v_ctx->'listing'->'product'->>'sku' <> 'P1' OR v_ctx->'listing'->>'external_sku' <> 'SHOP-P1'
     OR v_ctx->'listing'->'product'->>'mrp' <> '500.0000' THEN
    RAISE EXCEPTION 'FAIL: job context wrong %', v_ctx;
  END IF;
  IF v_ctx::text ~* 'cost' THEN
    RAISE EXCEPTION 'FAIL: job context leaks cost fields';
  END IF;
  SELECT count(*) INTO n FROM app.sync_job_credentials(v_claim.job_id, v_claim.lease_token);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sandbox job returned credentials'; END IF;
  BEGIN
    PERFORM app.sync_job_finish(v_claim.job_id, gen_random_uuid(), '{"ok": true}');
    RAISE EXCEPTION 'FAIL: finish accepted a wrong lease';
  EXCEPTION WHEN SQLSTATE 'OM034' THEN NULL;
  END;

  v_status := app.sync_job_finish(v_claim.job_id, v_claim.lease_token,
    '{"ok": true, "external_listing_id": "SBX-SHOP-1", "duration_ms": 12, "log_payload": {"access_token": "x", "sku": "P1"}}');
  IF v_status <> 'succeeded' THEN RAISE EXCEPTION 'FAIL: finish returned %', v_status; END IF;
  BEGIN
    PERFORM app.sync_job_finish(v_claim.job_id, v_claim.lease_token, '{"ok": true}');
    RAISE EXCEPTION 'FAIL: finished job could be finished again';
  EXCEPTION WHEN SQLSTATE 'OM034' THEN NULL;
  END;
  PERFORM set_config('p4.publish_job', v_claim.job_id::text, true);
END $$;
RESET ROLE;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_listing uuid := current_setting('p4.listing')::uuid;
  v_row record;
  n bigint;
BEGIN
  SELECT status, external_listing_id INTO v_row FROM public.channel_listings WHERE id = v_listing;
  IF v_row.status <> 'live' OR v_row.external_listing_id <> 'SBX-SHOP-1' THEN
    RAISE EXCEPTION 'FAIL: listing not live after publish (%)', v_row;
  END IF;
  IF (SELECT external_listing_id FROM public.sku_mappings WHERE id = current_setting('p4.map')::uuid) <> 'SBX-SHOP-1' THEN
    RAISE EXCEPTION 'FAIL: mapping external id not recorded';
  END IF;
  IF (SELECT payload->>'access_token' FROM public.sync_logs WHERE job_id = current_setting('p4.publish_job')::uuid) <> '[redacted]' THEN
    RAISE EXCEPTION 'FAIL: worker log payload not redacted';
  END IF;
  -- Publishing enqueues the first stock push; a stock movement coalesces into it.
  SELECT count(*) INTO n FROM public.sync_jobs WHERE listing_id = v_listing AND job_type = 'inventory_push' AND status = 'queued';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 queued inventory push after publish, got %', n; END IF;
  PERFORM app.rpc_stock_adjust('34000000-0000-4000-8000-000000000001', '44000000-0000-4000-8000-000000000001',
                               'available', 5, 'receipt', NULL, NULL, 'p4-hook-key-0001');
  SELECT count(*) INTO n FROM public.sync_jobs WHERE listing_id = v_listing AND job_type = 'inventory_push';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: stock change did not coalesce (% pushes)', n; END IF;
  -- Manual push coalesces too.
  PERFORM * FROM app.rpc_sync_enqueue('inventory_push', '54000000-0000-4000-8000-000000000002', v_listing, 'inv-manual-0001');
  SELECT count(*) INTO n FROM public.sync_jobs WHERE listing_id = v_listing AND job_type = 'inventory_push';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: manual push did not coalesce'; END IF;
END $$;
RESET ROLE;
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  v_claim record;
  v_ctx jsonb;
BEGIN
  SELECT * INTO v_claim FROM app.sync_claim_jobs(10, 60, '14000000-0000-4000-8000-00000000000a', true);
  IF v_claim.job_type <> 'inventory_push' THEN RAISE EXCEPTION 'FAIL: expected inventory push, got %', v_claim; END IF;
  v_ctx := app.sync_job_context(v_claim.job_id, v_claim.lease_token);
  IF v_ctx->'stock'->>'kind' <> 'simple' OR v_ctx->'stock'->>'available' <> '15.0000'
     OR (v_ctx->'listing'->>'buffer_stock')::int <> 2 THEN
    RAISE EXCEPTION 'FAIL: stock context wrong %', v_ctx;
  END IF;
  PERFORM app.sync_job_finish(v_claim.job_id, v_claim.lease_token, '{"ok": true, "pushed_qty": 13}');
  PERFORM set_config('p4.push_job', v_claim.job_id::text, true);
END $$;
RESET ROLE;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_listing uuid := current_setting('p4.listing')::uuid;
  v_job uuid;
  n bigint;
BEGIN
  IF (SELECT last_pushed_qty FROM public.channel_listings WHERE id = v_listing) <> 13 THEN
    RAISE EXCEPTION 'FAIL: pushed quantity not recorded';
  END IF;
  BEGIN
    PERFORM app.rpc_sync_retry(current_setting('p4.push_job')::uuid);
    RAISE EXCEPTION 'FAIL: succeeded job retried';
  EXCEPTION WHEN SQLSTATE 'OM033' THEN NULL;
  END;
  -- New stock change after the push ran -> a fresh queued push.
  PERFORM app.rpc_stock_adjust('34000000-0000-4000-8000-000000000001', '44000000-0000-4000-8000-000000000001',
                               'available', -1, 'adjustment', 'cycle count', NULL, 'p4-hook-key-0002');
  SELECT id INTO v_job FROM public.sync_jobs WHERE listing_id = v_listing AND job_type = 'inventory_push' AND status = 'queued';
  IF v_job IS NULL THEN RAISE EXCEPTION 'FAIL: stock change after push did not enqueue'; END IF;
  PERFORM set_config('p4.push_job2', v_job::text, true);
END $$;
RESET ROLE;
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  v_claim record;
  v_status text;
BEGIN
  SELECT * INTO v_claim FROM app.sync_claim_jobs(10, 60, '14000000-0000-4000-8000-00000000000a', true);
  v_status := app.sync_job_finish(v_claim.job_id, v_claim.lease_token,
    '{"ok": false, "retryable": true, "error_code": "rate_limited", "error_message": "429"}');
  IF v_status <> 'queued' THEN RAISE EXCEPTION 'FAIL: retryable failure not requeued (%)', v_status; END IF;
  -- Backoff: not claimable immediately.
  IF EXISTS (SELECT 1 FROM app.sync_claim_jobs(10, 60, '14000000-0000-4000-8000-00000000000a', true)) THEN
    RAISE EXCEPTION 'FAIL: backoff not applied';
  END IF;
END $$;
RESET ROLE;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_listing uuid := current_setting('p4.listing')::uuid;
  v_job record;
  n integer;
BEGIN
  SELECT status, attempts, run_after > now() AS deferred, last_error_code INTO v_job
  FROM public.sync_jobs WHERE id = current_setting('p4.push_job2')::uuid;
  IF v_job.status <> 'queued' OR v_job.attempts <> 1 OR NOT v_job.deferred OR v_job.last_error_code <> 'rate_limited' THEN
    RAISE EXCEPTION 'FAIL: retry bookkeeping wrong %', v_job;
  END IF;

  -- Mapping / listing removal guarded while live.
  BEGIN
    DELETE FROM public.sku_mappings WHERE id = current_setting('p4.map')::uuid;
    RAISE EXCEPTION 'FAIL: mapping with live listing deleted';
  EXCEPTION WHEN SQLSTATE 'OM031' THEN NULL;
  END;

  -- Disconnect: cancels queued work, wipes secrets, then removal is allowed.
  n := app.rpc_channel_disconnect('54000000-0000-4000-8000-000000000002');
  IF n < 1 THEN RAISE EXCEPTION 'FAIL: disconnect cancelled no jobs'; END IF;
  IF (SELECT status FROM public.sync_jobs WHERE id = current_setting('p4.push_job2')::uuid) <> 'cancelled' THEN
    RAISE EXCEPTION 'FAIL: queued job survived disconnect';
  END IF;
  n := app.rpc_channel_disconnect('54000000-0000-4000-8000-000000000001');
  IF (SELECT credentials_key_version FROM public.channel_connections WHERE id = '54000000-0000-4000-8000-000000000001') IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: disconnect kept credentials';
  END IF;
  DELETE FROM public.channel_connections WHERE id = '54000000-0000-4000-8000-000000000002';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: disconnected connection could not be removed'; END IF;
  SELECT count(*) INTO n FROM public.channel_listings WHERE id = v_listing;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: listing not removed with its connection'; END IF;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT admin_ctx;

-- ---------------------------------------------------------------------------
-- Worker with no request context: cross-tenant claim, controlled credential read
-- ---------------------------------------------------------------------------
SAVEPOINT worker_ctx;
SET LOCAL ROLE sync_worker;
DO $$
DECLARE
  v_claim record;
  v_cred record;
  v_status text;
BEGIN
  SELECT * INTO v_claim FROM app.sync_claim_jobs(10, 60, NULL, false)
  WHERE job_id = '84000000-0000-4000-8000-000000000001';
  IF v_claim.job_id IS NULL OR v_claim.sandbox THEN RAISE EXCEPTION 'FAIL: live job not claimed'; END IF;
  SELECT * INTO v_cred FROM app.sync_job_credentials(v_claim.job_id, v_claim.lease_token);
  IF v_cred.ciphertext IS DISTINCT FROM decode(repeat('ab', 40), 'hex') OR v_cred.key_version <> 1 THEN
    RAISE EXCEPTION 'FAIL: controlled credential read returned wrong data';
  END IF;
  BEGIN
    PERFORM * FROM app.sync_job_credentials(v_claim.job_id, gen_random_uuid());
    RAISE EXCEPTION 'FAIL: credentials returned without the lease';
  EXCEPTION WHEN SQLSTATE 'OM034' THEN NULL;
  END;
  v_status := app.sync_job_finish(v_claim.job_id, v_claim.lease_token,
    '{"ok": false, "retryable": false, "error_code": "live_not_enabled", "error_message": "Live API calls are disabled"}');
  IF v_status <> 'failed' THEN RAISE EXCEPTION 'FAIL: non-retryable failure status %', v_status; END IF;
  BEGIN
    PERFORM * FROM app.sync_job_credentials(v_claim.job_id, v_claim.lease_token);
    RAISE EXCEPTION 'FAIL: credentials readable after the job finished';
  EXCEPTION WHEN SQLSTATE 'OM034' THEN NULL;
  END;
END $$;
RESET ROLE;
DO $$
DECLARE
  v_row record;
BEGIN
  SELECT status, last_error_code INTO v_row FROM public.channel_connections WHERE id = '54000000-0000-4000-8000-000000000001';
  IF v_row.status <> 'error' OR v_row.last_error_code <> 'live_not_enabled' THEN
    RAISE EXCEPTION 'FAIL: failed connection test not reflected (%)', v_row;
  END IF;
END $$;
ROLLBACK TO SAVEPOINT worker_ctx;

SELECT ok(true, 'all Phase 4 marketplace / sync queue assertions passed');
SELECT * FROM finish();
ROLLBACK;
