-- Migration 039: refused and failed listings never end as live, errors are stored, a refused listing can be sent again, an
-- edit pushes stock only with stock sync on. Each DO block RAISEs 'FAIL: ...' and stops the file.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(9);

INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats, max_channels, max_monthly_orders, max_pos_registers)
VALUES ('c5a00000-0000-4000-8000-000000000001', 's5a-test', 'S5A Test', false, 50, 5, 20, 3, 500, 3);
INSERT INTO public.tenants (id, slug, name, country_code, base_currency, sandbox_mode, onboarding_completed_at) VALUES
  ('15a00000-0000-4000-8000-00000000000a', 's5a-test-a', 'S5A A', 'IN', 'INR', true, now()),
  ('15a00000-0000-4000-8000-00000000000b', 's5a-test-b', 'S5A B', 'IN', 'INR', true, now());
INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('15a00000-0000-4000-8000-00000000000a', 'c5a00000-0000-4000-8000-000000000001', 'active'),
  ('15a00000-0000-4000-8000-00000000000b', 'c5a00000-0000-4000-8000-000000000001', 'active');
INSERT INTO public.users (id, email) VALUES
  ('25a00000-0000-4000-8000-000000000001', 'admin@s5a.test'), ('25a00000-0000-4000-8000-000000000002', 'rep@s5a.test'), ('25a00000-0000-4000-8000-000000000003', 'b@s5a.test');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('15a00000-0000-4000-8000-00000000000a', '25a00000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('15a00000-0000-4000-8000-00000000000a', '25a00000-0000-4000-8000-000000000002', 'sales_rep'),
  ('15a00000-0000-4000-8000-00000000000b', '25a00000-0000-4000-8000-000000000003', 'tenant_admin');
INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES ('35a00000-0000-4000-8000-000000000001', '15a00000-0000-4000-8000-00000000000a', 'W1', 'One');
INSERT INTO public.products (id, tenant_id, sku, name, selling_price) VALUES
  ('45a00000-0000-4000-8000-000000000001', '15a00000-0000-4000-8000-00000000000a', 'S5A-1', 'Tee', 100);
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key) VALUES
  ('15a00000-0000-4000-8000-00000000000a', '35a00000-0000-4000-8000-000000000001', '45a00000-0000-4000-8000-000000000001', 'available', 9, 0, 'opening', 's5a-seed-1');
INSERT INTO public.channel_connections (id, tenant_id, channel, region, sandbox, status) VALUES
  ('65a00000-0000-4000-8000-000000000001', '15a00000-0000-4000-8000-00000000000a', 'flipkart', 'IN', true, 'sandbox');
INSERT INTO public.sku_mappings (id, tenant_id, product_id, channel_connection_id, external_sku) VALUES
  ('75a00000-0000-4000-8000-000000000001', '15a00000-0000-4000-8000-00000000000a', '45a00000-0000-4000-8000-000000000001', '65a00000-0000-4000-8000-000000000001', 'S5A-1');
INSERT INTO public.channel_listings (id, tenant_id, channel_connection_id, sku_mapping_id, product_id) VALUES
  ('85a00000-0000-4000-8000-000000000001', '15a00000-0000-4000-8000-00000000000a', '65a00000-0000-4000-8000-000000000001', '75a00000-0000-4000-8000-000000000001', '45a00000-0000-4000-8000-000000000001');

GRANT app_login, sync_worker TO postgres;
CREATE FUNCTION public.s5_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
CREATE FUNCTION public.s5_as(p_user integer, p_tenant uuid DEFAULT '15a00000-0000-4000-8000-00000000000a') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  IF p_user > 0 THEN PERFORM app.set_request_context(('25a00000-0000-4000-8000-00000000000' || p_user)::uuid, p_tenant); END IF;
END $$;
-- status|code|message|issues of the listing.
CREATE FUNCTION public.s5_row() RETURNS text LANGUAGE sql AS $$
  SELECT concat_ws('|', status, coalesce(last_error_code, '-'), coalesce(last_error_message, '-'), jsonb_array_length(validation_errors))
  FROM public.channel_listings WHERE id = '85a00000-0000-4000-8000-000000000001'
$$;
-- A leased job for the listing, then its outcome.
CREATE FUNCTION public.s5_run(p_type text, p_outcome jsonb, p_attempts integer DEFAULT 1) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_id uuid := gen_random_uuid(); v_lease uuid := gen_random_uuid(); v_out text;
BEGIN
  PERFORM public.s5_as(0);
  DELETE FROM public.sync_jobs WHERE listing_id = '85a00000-0000-4000-8000-000000000001' AND status IN ('queued', 'running');
  INSERT INTO public.sync_jobs (id, tenant_id, channel_connection_id, listing_id, job_type, status, idempotency_key, attempts, max_attempts, lease_token, leased_until, created_at)
  VALUES (v_id, '15a00000-0000-4000-8000-00000000000a', '65a00000-0000-4000-8000-000000000001', '85a00000-0000-4000-8000-000000000001', p_type, 'running',
          's5a-' || v_id, p_attempts, 6, v_lease, now() + interval '1 minute', clock_timestamp());
  SET LOCAL ROLE sync_worker;
  v_out := app.sync_job_finish(v_id, v_lease, p_outcome);
  RESET ROLE;
  RETURN v_out;
END $$;
CREATE FUNCTION public.s5_pushes() RETURNS text LANGUAGE sql AS $$
  SELECT count(*)::text FROM public.sync_jobs WHERE listing_id = '85a00000-0000-4000-8000-000000000001' AND job_type = 'inventory_push' AND status = 'queued'
$$;
CREATE FUNCTION public.s5_enqueue(p_type text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_state text; v_detail text;
BEGIN
  DELETE FROM public.sync_jobs WHERE listing_id = '85a00000-0000-4000-8000-000000000001' AND status IN ('queued', 'running');
  PERFORM public.s5_as(1);
  SET LOCAL ROLE app_runtime;
  PERFORM * FROM app.rpc_sync_enqueue(p_type, '65a00000-0000-4000-8000-000000000001', '85a00000-0000-4000-8000-000000000001', 's5a-enq-' || gen_random_uuid());
  RESET ROLE;
  RETURN 'ok';
EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_detail = PG_EXCEPTION_DETAIL;
  RESET ROLE;
  RETURN v_state || ':' || v_detail;
END $$;

-- 1. Refused publish.
DO $$ BEGIN
  PERFORM public.s5_is(public.s5_run('listing_publish', '{"ok": false, "error_code": "validation_failed", "error_message": "Missing HSN Code", "validation_errors": [{"code": "missing_hsn", "field": "hsn", "message": "Missing HSN Code"}]}'), 'failed', 'job');
  PERFORM public.s5_is(public.s5_row(), 'rejected|missing_hsn|Missing HSN Code|1', 'refused publish');
  PERFORM public.s5_run('listing_publish', '{"ok": false, "error_code": "live_not_enabled", "error_message": "Off"}');
  PERFORM public.s5_is(public.s5_row(), 'error|live_not_enabled|Off|0', 'publish that could not be sent');
END $$;
SELECT ok(true, 'refused publish is rejected with the marketplace code; a job failure is error');

-- 2. "ok" with a refusal inside.
DO $$
DECLARE o jsonb;
BEGIN
  FOREACH o IN ARRAY ARRAY['{"ok": true, "listing_status": "rejected"}', '{"ok": true, "listing_status": "pending"}', '{"ok": true, "listing_status": "inactive"}',
    '{"ok": true, "listing_status": "live", "validation_errors": [{"code": "QC", "message": "Bad image"}]}', '{"ok": true, "validation_errors": [{"code": "QC", "message": "Bad image"}]}']::jsonb[] LOOP
    PERFORM public.s5_is(public.s5_run('listing_publish', o || '{"external_listing_id": "X1"}'), 'failed', o::text);
    PERFORM public.s5_is(split_part(public.s5_row(), '|', 1), 'rejected', o::text);
    PERFORM public.s5_is((SELECT external_listing_id FROM public.channel_listings WHERE id = '85a00000-0000-4000-8000-000000000001'), NULL, 'no external id from a refusal');
  END LOOP;
  PERFORM public.s5_is(public.s5_row(), 'rejected|QC|Bad image|1', 'message falls back to the first issue');
  PERFORM public.s5_is(public.s5_pushes(), '0', 'no stock push for a refused listing');
  PERFORM public.s5_run('listing_publish', jsonb_build_object('ok', false, 'error_code', 'validation_failed', 'validation_errors', jsonb_build_array(jsonb_build_object('code', E'bad\ncode', 'message', repeat('m', 900)))));
  PERFORM public.s5_is(split_part(public.s5_row(), '|', 2), 'validation_failed', 'an unprintable code falls back to the job code');
END $$;
SELECT ok(true, 'a rejection payload marked ok never makes a listing live');

-- 3. Never published: update and deactivate make no sense, publish does.
DO $$ BEGIN
  PERFORM public.s5_is(public.s5_enqueue('listing_update'), 'OM031:listing_state', 'update before the first publish');
  PERFORM public.s5_is(public.s5_enqueue('listing_deactivate'), 'OM031:listing_state', 'deactivate a listing that was never up');
  PERFORM public.s5_is(public.s5_enqueue('listing_publish'), 'ok', 'publish again');
  PERFORM public.s5_run('listing_publish', '{"ok": true, "listing_status": "live", "external_listing_id": "FK1"}');
  PERFORM public.s5_is(public.s5_row(), 'live|-|-|0', 'accepted publish clears the error');
  PERFORM public.s5_is(public.s5_pushes(), '1', 'first stock push');
END $$;
SELECT ok(true, 'a refused publish is fixed by publishing again');

-- 4. Live -> refused update -> fixed.
DO $$
DECLARE v_job uuid;
BEGIN
  PERFORM public.s5_run('listing_update', '{"ok": false, "error_code": "validation_failed", "error_message": "Price above MRP", "validation_errors": [{"code": "1042", "message": "Price above MRP"}]}');
  PERFORM public.s5_is(public.s5_row(), 'rejected|1042|Price above MRP|1', 'live listing with a refused update');
  PERFORM public.s5_is(public.s5_enqueue('inventory_push'), 'OM031:listing_state', 'no stock push while refused');
  -- The item is still up: a second create would overwrite its stock, and deleting the row would lose track of it.
  PERFORM public.s5_is(public.s5_enqueue('listing_publish'), 'OM031:listing_state', 'no second create for a refused edit');
  PERFORM public.s5_as(1);
  SET LOCAL ROLE app_runtime;
  BEGIN
    DELETE FROM public.channel_listings WHERE id = '85a00000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'FAIL: deleted a listing that is still up';
  EXCEPTION WHEN SQLSTATE 'OM031' THEN NULL;
  END;
  BEGIN
    DELETE FROM public.sku_mappings WHERE id = '75a00000-0000-4000-8000-000000000001';
    RAISE EXCEPTION 'FAIL: deleted the mapping of a listing that is still up';
  EXCEPTION WHEN SQLSTATE 'OM031' THEN NULL;
  END;
  RESET ROLE;
  PERFORM public.s5_is(public.s5_enqueue('listing_deactivate'), 'ok', 'a refused edit can still be taken down');
  -- Disconnecting cancels the take-down; the refusal is still open.
  PERFORM public.s5_as(1);
  SET LOCAL ROLE app_runtime;
  PERFORM app.rpc_channel_disconnect('65a00000-0000-4000-8000-000000000001');
  RESET ROLE;
  PERFORM public.s5_is(public.s5_row(), 'rejected|1042|Price above MRP|1', 'disconnect must not turn a refused listing live');
  UPDATE public.channel_connections SET status = 'sandbox' WHERE id = '65a00000-0000-4000-8000-000000000001';
  PERFORM public.s5_is(public.s5_enqueue('listing_update'), 'ok', 'send the corrected edit');
  PERFORM public.s5_is(split_part(public.s5_row(), '|', 1), 'rejected', 'still refused while it waits');
  PERFORM public.s5_run('listing_update', '{"ok": false, "error_code": "validation_failed", "error_message": "Again"}');
  PERFORM public.s5_is(public.s5_row(), 'rejected|validation_failed|Again|0', 'refusal without issues');
  SELECT id INTO v_job FROM public.sync_jobs WHERE listing_id = '85a00000-0000-4000-8000-000000000001' AND last_error = 'Again';
  PERFORM public.s5_as(1);
  SET LOCAL ROLE app_runtime;
  PERFORM app.rpc_sync_retry(v_job);
  RESET ROLE;
  PERFORM public.s5_run('listing_update', '{"ok": true, "listing_status": "live"}');
  PERFORM public.s5_is(public.s5_row(), 'live|-|-|0', 'accepted update');
END $$;
SELECT ok(true, 'refused update: rejected, retryable, survives a disconnect, cleared by success');

-- 5. Edits and stock sync.
DO $$ BEGIN
  PERFORM public.s5_run('listing_update', '{"ok": true, "listing_status": "live"}');
  PERFORM public.s5_is(public.s5_pushes(), '1', 'sync on: real stock follows');
  UPDATE public.sku_mappings SET inventory_sync_enabled = false WHERE id = '75a00000-0000-4000-8000-000000000001';
  PERFORM public.s5_run('listing_update', '{"ok": true, "listing_status": "live"}');
  PERFORM public.s5_is(public.s5_pushes(), '0', 'sync off for the SKU');
  UPDATE public.sku_mappings SET inventory_sync_enabled = true WHERE id = '75a00000-0000-4000-8000-000000000001';
  UPDATE public.channel_connections SET inventory_sync_enabled = false WHERE id = '65a00000-0000-4000-8000-000000000001';
  PERFORM public.s5_run('listing_update', '{"ok": true, "listing_status": "live"}');
  PERFORM public.s5_is(public.s5_pushes(), '0', 'sync off for the channel');
  UPDATE public.channel_connections SET inventory_sync_enabled = true WHERE id = '65a00000-0000-4000-8000-000000000001';
END $$;
SELECT ok(true, 'an edit pushes stock only when stock sync is on');

-- 6. Out of attempts, expired lease, failed take-down.
DO $$
DECLARE n integer;
BEGIN
  PERFORM public.s5_is(public.s5_run('listing_update', '{"ok": false, "retryable": true, "error_code": "rate_limited", "error_message": "429"}'), 'queued', 'retry');
  PERFORM public.s5_is(public.s5_row(), 'live|-|-|0', 'a retry in progress is not a failure');
  PERFORM public.s5_is(public.s5_run('listing_update', '{"ok": false, "retryable": true, "error_code": "rate_limited", "error_message": "429"}', 6), 'dead', 'no attempts left');
  PERFORM public.s5_is(public.s5_row(), 'error|rate_limited|429|0', 'dead update');
  PERFORM public.s5_run('listing_update', '{"ok": true, "listing_status": "live"}');
  DELETE FROM public.sync_jobs WHERE listing_id = '85a00000-0000-4000-8000-000000000001' AND status = 'queued';
  INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, listing_id, job_type, status, idempotency_key, attempts, max_attempts, lease_token, leased_until)
  VALUES ('15a00000-0000-4000-8000-00000000000a', '65a00000-0000-4000-8000-000000000001', '85a00000-0000-4000-8000-000000000001', 'listing_update', 'running', 's5a-expired-1', 6, 6, gen_random_uuid(), now() - interval '1 minute');
  SET LOCAL ROLE sync_worker;
  SELECT count(*) INTO n FROM app.sync_claim_jobs(5, 60, '15a00000-0000-4000-8000-00000000000a', true);
  RESET ROLE;
  PERFORM public.s5_is(public.s5_row(), 'error|lease_expired|The worker stopped before it reported a result|0', 'expired lease');
  PERFORM public.s5_run('listing_update', '{"ok": true, "listing_status": "live"}');
  PERFORM public.s5_run('listing_deactivate', '{"ok": false, "error_code": "validation_failed", "error_message": "Open orders"}');
  PERFORM public.s5_is(public.s5_row(), 'error|validation_failed|Open orders|0', 'failed take-down');
  PERFORM public.s5_run('listing_deactivate', '{"ok": true}');
  PERFORM public.s5_is(public.s5_row(), 'inactive|-|-|0', 'taken down');
  -- Taken down, then a refused republish: it is not up, so it is published again, not updated.
  PERFORM public.s5_run('listing_publish', '{"ok": false, "error_code": "validation_failed", "error_message": "No"}');
  PERFORM public.s5_is(public.s5_enqueue('listing_update'), 'OM031:listing_state', 'no update for an item that is down');
  PERFORM public.s5_is(public.s5_enqueue('listing_publish'), 'ok', 'republish');
END $$;
SELECT ok(true, 'terminal failures end as error with the reason');

-- 7. Constraint and column grants.
DO $$
DECLARE s text;
BEGIN
  FOREACH s IN ARRAY ARRAY['last_error_code = ''x''', 'last_error_message = ''x''', 'validation_errors = ''[{"code": "x"}]'''] LOOP
    BEGIN
      EXECUTE 'UPDATE public.channel_listings SET status = ''live'', ' || s || ' WHERE id = ''85a00000-0000-4000-8000-000000000001''';
      RAISE EXCEPTION 'FAIL: live listing with %', s;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;
  PERFORM public.s5_as(1);
  SET LOCAL ROLE app_runtime;
  FOREACH s IN ARRAY ARRAY['status = ''live''', 'last_error_code = NULL', 'last_error_message = NULL', 'on_channel = false', 'validation_errors = ''[]'''] LOOP
    BEGIN
      EXECUTE 'UPDATE public.channel_listings SET ' || s;
      RAISE EXCEPTION 'FAIL: the app role may set %', s;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  RESET ROLE;
END $$;
SELECT ok(true, 'live is always clean, and only the sync functions write status and errors');

-- 8. Publish gets stock, an update does not.
DO $$
DECLARE
  t text; v_id uuid; v_lease uuid; v jsonb;
BEGIN
  PERFORM public.s5_as(0);
  FOREACH t IN ARRAY ARRAY['listing_publish', 'listing_update'] LOOP
    v_id := gen_random_uuid(); v_lease := gen_random_uuid();
    DELETE FROM public.sync_jobs WHERE listing_id = '85a00000-0000-4000-8000-000000000001';
    INSERT INTO public.sync_jobs (id, tenant_id, channel_connection_id, listing_id, job_type, status, idempotency_key, attempts, lease_token, leased_until)
    VALUES (v_id, '15a00000-0000-4000-8000-00000000000a', '65a00000-0000-4000-8000-000000000001', '85a00000-0000-4000-8000-000000000001', t, 'running', 's5a-' || v_id, 1, v_lease, now() + interval '1 minute');
    SET LOCAL ROLE sync_worker;
    v := app.sync_job_context(v_id, v_lease);
    RESET ROLE;
    PERFORM public.s5_is(trim_scale((v->'stock'->>'available')::numeric)::text, CASE t WHEN 'listing_publish' THEN '9' END, t);
  END LOOP;
END $$;
SELECT ok(true, 'publish jobs carry the sellable stock; edits do not');

-- 9. Roles and other workspaces.
DO $$ BEGIN
  PERFORM public.s5_as(3, '15a00000-0000-4000-8000-00000000000b');
  SET LOCAL ROLE app_runtime;
  PERFORM public.s5_is((SELECT count(*)::text FROM public.channel_listings), '0', 'listings of another workspace');
  BEGIN
    PERFORM * FROM app.rpc_sync_enqueue('listing_publish', '65a00000-0000-4000-8000-000000000001', '85a00000-0000-4000-8000-000000000001', 's5a-foreign-1');
    RAISE EXCEPTION 'FAIL: another workspace queued a job';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  RESET ROLE;
  PERFORM public.s5_as(2);
  SET LOCAL ROLE app_runtime;
  BEGIN
    PERFORM * FROM app.rpc_sync_enqueue('listing_publish', '65a00000-0000-4000-8000-000000000001', '85a00000-0000-4000-8000-000000000001', 's5a-rep-00001');
    RAISE EXCEPTION 'FAIL: a sales rep queued a job';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RESET ROLE;
END $$;
SELECT ok(true, 'other workspaces and sales reps are refused');

SELECT * FROM finish();
ROLLBACK;
