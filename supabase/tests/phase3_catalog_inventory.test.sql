-- Phase 3: catalog, stock snapshot, atomic ledger RPCs, RBAC re-checks, quotas.
-- Same convention as rls_smoke: each DO block RAISEs on failure; one pgTAP `ok` at the end.
-- Everything runs in one transaction and is rolled back. Role scenarios run in savepoints so the
-- one-shot request context can be set again for the next actor.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.plans (id, code, name, is_internal, max_skus, max_warehouses, max_staff_seats)
VALUES ('c3000000-0000-4000-8000-000000000001', 'p3-test', 'P3 Test', false, 3, 3, 20);

INSERT INTO public.tenants (id, slug, name, country_code) VALUES
  ('13000000-0000-4000-8000-00000000000a', 'p3-test-a', 'P3 Test A', 'IN'),
  ('13000000-0000-4000-8000-00000000000b', 'p3-test-b', 'P3 Test B', 'GB');

INSERT INTO public.subscriptions (tenant_id, plan_id, status) VALUES
  ('13000000-0000-4000-8000-00000000000a', 'c3000000-0000-4000-8000-000000000001', 'active'),
  ('13000000-0000-4000-8000-00000000000b', 'c3000000-0000-4000-8000-000000000001', 'active');

INSERT INTO public.users (id, email) VALUES
  ('23000000-0000-4000-8000-000000000001', 'admin@p3.test'),
  ('23000000-0000-4000-8000-000000000002', 'ops@p3.test'),
  ('23000000-0000-4000-8000-000000000003', 'wh@p3.test'),
  ('23000000-0000-4000-8000-000000000004', 'rep@p3.test'),
  ('23000000-0000-4000-8000-000000000005', 'viewer@p3.test'),
  ('23000000-0000-4000-8000-000000000006', 'adminb@p3.test');

INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('13000000-0000-4000-8000-00000000000a', '23000000-0000-4000-8000-000000000001', 'tenant_admin'),
  ('13000000-0000-4000-8000-00000000000a', '23000000-0000-4000-8000-000000000002', 'operations_manager'),
  ('13000000-0000-4000-8000-00000000000a', '23000000-0000-4000-8000-000000000003', 'warehouse_staff'),
  ('13000000-0000-4000-8000-00000000000a', '23000000-0000-4000-8000-000000000004', 'sales_rep'),
  ('13000000-0000-4000-8000-00000000000a', '23000000-0000-4000-8000-000000000005', 'viewer'),
  ('13000000-0000-4000-8000-00000000000b', '23000000-0000-4000-8000-000000000006', 'tenant_admin');

INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('33000000-0000-4000-8000-000000000001', '13000000-0000-4000-8000-00000000000a', 'W1', 'WH One'),
  ('33000000-0000-4000-8000-000000000002', '13000000-0000-4000-8000-00000000000a', 'W2', 'WH Two'),
  ('33000000-0000-4000-8000-00000000000b', '13000000-0000-4000-8000-00000000000b', 'WB', 'WH B');

INSERT INTO public.warehouse_bins (id, tenant_id, warehouse_id, code) VALUES
  ('63000000-0000-4000-8000-000000000001', '13000000-0000-4000-8000-00000000000a', '33000000-0000-4000-8000-000000000001', 'A-01'),
  ('63000000-0000-4000-8000-000000000002', '13000000-0000-4000-8000-00000000000a', '33000000-0000-4000-8000-000000000002', 'B-01');

INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price, is_bundle, track_inventory) VALUES
  ('43000000-0000-4000-8000-000000000001', '13000000-0000-4000-8000-00000000000a', 'P1', 'Product 1', 10, 20, false, true),
  ('43000000-0000-4000-8000-000000000002', '13000000-0000-4000-8000-00000000000a', 'P2', 'Product 2', 10, 20, false, true),
  ('43000000-0000-4000-8000-000000000003', '13000000-0000-4000-8000-00000000000a', 'KIT', 'Kit', 0, 50, true, false),
  ('43000000-0000-4000-8000-00000000000b', '13000000-0000-4000-8000-00000000000b', 'PB', 'Product B', 10, 20, false, true);

-- Opening stock written directly (seed path): the ledger trigger still maintains the snapshot.
INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type, idempotency_key)
VALUES ('13000000-0000-4000-8000-00000000000a', '33000000-0000-4000-8000-000000000001',
        '43000000-0000-4000-8000-000000000001', 'available', 10, 999, 'opening', 'seed-p1-w1');

DO $$
DECLARE
  v_bal record;
  v_after numeric;
BEGIN
  SELECT * INTO v_bal FROM public.stock_balances
  WHERE warehouse_id = '33000000-0000-4000-8000-000000000001' AND product_id = '43000000-0000-4000-8000-000000000001';
  IF v_bal.available IS DISTINCT FROM 10::numeric THEN
    RAISE EXCEPTION 'FAIL: seed ledger insert did not update snapshot (got %)', v_bal.available;
  END IF;
  SELECT balance_after INTO v_after FROM public.stock_ledger WHERE idempotency_key = 'seed-p1-w1';
  IF v_after <> 10 THEN
    RAISE EXCEPTION 'FAIL: caller-supplied balance_after was trusted (got %)', v_after;
  END IF;

  -- Even the migration owner cannot edit or remove history.
  BEGIN
    UPDATE public.stock_ledger SET quantity_delta = 1 WHERE idempotency_key = 'seed-p1-w1';
    RAISE EXCEPTION 'FAIL: ledger UPDATE allowed for owner';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'FAIL:%' THEN RAISE; END IF;
  END;
  BEGIN
    DELETE FROM public.stock_ledger WHERE idempotency_key = 'seed-p1-w1';
    RAISE EXCEPTION 'FAIL: ledger DELETE allowed for owner';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM LIKE 'FAIL:%' THEN RAISE; END IF;
  END;
  BEGIN
    TRUNCATE public.stock_ledger;
    RAISE EXCEPTION 'FAIL: ledger TRUNCATE allowed for owner';
  EXCEPTION WHEN raise_exception OR feature_not_supported THEN
    IF SQLERRM LIKE 'FAIL:%' THEN RAISE; END IF;
  END;

  -- Direct negative write via the owner path is still refused by the snapshot trigger.
  BEGIN
    INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, idempotency_key)
    VALUES ('13000000-0000-4000-8000-00000000000a', '33000000-0000-4000-8000-000000000001',
            '43000000-0000-4000-8000-000000000001', 'available', -11, 0, 'seed-neg');
    RAISE EXCEPTION 'FAIL: negative balance accepted on direct insert';
  EXCEPTION WHEN SQLSTATE 'OM001' THEN NULL;
  END;

  -- Bundles never hold stock.
  BEGIN
    INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, idempotency_key)
    VALUES ('13000000-0000-4000-8000-00000000000a', '33000000-0000-4000-8000-000000000001',
            '43000000-0000-4000-8000-000000000003', 'available', 1, 0, 'seed-kit');
    RAISE EXCEPTION 'FAIL: bundle received stock';
  EXCEPTION WHEN SQLSTATE 'OM022' THEN NULL;
  END;
END $$;

GRANT app_login TO postgres;

-- ---------------------------------------------------------------------------
-- Warehouse staff: full movement lifecycle
-- ---------------------------------------------------------------------------
SAVEPOINT wh_ctx;
DO $$ BEGIN
  PERFORM app.set_request_context('23000000-0000-4000-8000-000000000003', '13000000-0000-4000-8000-00000000000a');
END $$;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  w1 constant uuid := '33000000-0000-4000-8000-000000000001';
  w2 constant uuid := '33000000-0000-4000-8000-000000000002';
  p1 constant uuid := '43000000-0000-4000-8000-000000000001';
  v_r record;
  v_r2 record;
  v_t uuid;
  v_t2 uuid;
  v_bal record;
  n bigint;
BEGIN
  -- Receipt + idempotent replay.
  SELECT * INTO v_r FROM app.rpc_stock_adjust(w1, p1, 'available', 5, 'receipt', NULL, 'GRN 1', 'wh-receipt-0001');
  SELECT * INTO v_r2 FROM app.rpc_stock_adjust(w1, p1, 'available', 5, 'receipt', NULL, 'GRN 1', 'wh-receipt-0001');
  IF v_r.replayed OR NOT v_r2.replayed OR v_r.operation_id IS DISTINCT FROM v_r2.operation_id THEN
    RAISE EXCEPTION 'FAIL: idempotent replay not detected (% / %)', v_r, v_r2;
  END IF;
  SELECT count(*) INTO n FROM public.stock_ledger WHERE movement_group_id = v_r.operation_id;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: replay wrote % ledger rows', n; END IF;

  BEGIN
    PERFORM app.rpc_stock_adjust(w1, p1, 'available', 6, 'receipt', NULL, 'GRN 1', 'wh-receipt-0001');
    RAISE EXCEPTION 'FAIL: idempotency key reused with new quantity';
  EXCEPTION WHEN SQLSTATE 'OM003' THEN NULL;
  END;

  BEGIN
    PERFORM app.rpc_stock_adjust(w1, p1, 'available', 5, 'receipt', NULL, NULL, 'bad key!');
    RAISE EXCEPTION 'FAIL: malformed idempotency key accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  -- No negative stock; failed attempt leaves the snapshot untouched.
  BEGIN
    PERFORM app.rpc_stock_adjust(w1, p1, 'available', -100, 'adjustment', 'cycle count', NULL, 'wh-adjust-neg-01');
    RAISE EXCEPTION 'FAIL: negative stock allowed';
  EXCEPTION WHEN SQLSTATE 'OM001' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_adjust(w1, p1, 'available', -1, 'adjustment', '  ', NULL, 'wh-adjust-noreason');
    RAISE EXCEPTION 'FAIL: adjustment without a reason accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_adjust(w1, p1, 'reserved', 1, 'adjustment', 'x', NULL, 'wh-adjust-reserved');
    RAISE EXCEPTION 'FAIL: manual reserved-bucket edit accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_adjust(w1, p1, 'available', 0.00001, 'receipt', NULL, NULL, 'wh-adjust-scale');
    RAISE EXCEPTION 'FAIL: quantity with more than 4 decimals accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  SELECT * INTO v_bal FROM public.stock_balances WHERE warehouse_id = w1 AND product_id = p1;
  IF v_bal.available <> 15 THEN RAISE EXCEPTION 'FAIL: expected 15 available, got %', v_bal.available; END IF;

  -- available -> damaged
  PERFORM app.rpc_stock_move_bucket(w1, p1, 'available', 'damaged', 3, 'crushed carton', NULL, 'wh-move-0001');
  BEGIN
    PERFORM app.rpc_stock_move_bucket(w1, p1, 'damaged', 'available', 4, 'restock', NULL, 'wh-move-0002');
    RAISE EXCEPTION 'FAIL: moved more damaged stock than exists';
  EXCEPTION WHEN SQLSTATE 'OM001' THEN NULL;
  END;

  -- Transfer W1 -> W2 (4), receive with 1 damaged on arrival.
  SELECT r.transfer_id INTO v_t FROM app.rpc_stock_transfer_dispatch(w1, w2, p1, 4, 'van 7', 'wh-xfer-0001') r;
  SELECT * INTO v_bal FROM public.stock_balances WHERE warehouse_id = w2 AND product_id = p1;
  IF v_bal.in_transit <> 4 OR v_bal.available <> 0 THEN
    RAISE EXCEPTION 'FAIL: destination in_transit not credited (%)', v_bal;
  END IF;
  BEGIN
    PERFORM app.rpc_stock_transfer_dispatch(w1, w2, p1, 1000, NULL, 'wh-xfer-0002');
    RAISE EXCEPTION 'FAIL: transfer larger than available accepted';
  EXCEPTION WHEN SQLSTATE 'OM001' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_transfer_dispatch(w1, w1, p1, 1, NULL, 'wh-xfer-0003');
    RAISE EXCEPTION 'FAIL: same-warehouse transfer accepted';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;

  PERFORM app.rpc_stock_transfer_receive(v_t, 1, 0, 'one torn', 'wh-recv-0001');
  BEGIN
    PERFORM app.rpc_stock_transfer_receive(v_t, 0, 0, NULL, 'wh-recv-0002');
    RAISE EXCEPTION 'FAIL: transfer received twice';
  EXCEPTION WHEN SQLSTATE 'OM021' THEN NULL;
  END;
  SELECT * INTO v_bal FROM public.stock_balances WHERE warehouse_id = w2 AND product_id = p1;
  IF v_bal.in_transit <> 0 OR v_bal.available <> 3 OR v_bal.damaged <> 1 THEN
    RAISE EXCEPTION 'FAIL: receipt split wrong (%)', v_bal;
  END IF;

  -- Dispatch then cancel returns stock to the source.
  SELECT r.transfer_id INTO v_t2 FROM app.rpc_stock_transfer_dispatch(w1, w2, p1, 2, NULL, 'wh-xfer-0004') r;
  PERFORM app.rpc_stock_transfer_cancel(v_t2, 'wrong truck', 'wh-cancel-0001');
  BEGIN
    PERFORM app.rpc_stock_transfer_cancel(v_t, 'late', 'wh-cancel-0002');
    RAISE EXCEPTION 'FAIL: received transfer cancelled';
  EXCEPTION WHEN SQLSTATE 'OM021' THEN NULL;
  END;

  -- Customer return (resellable) with channel/order reference.
  PERFORM app.rpc_stock_return(w1, p1, 1, 'resellable', 'order', 'AMZ-123', 'amazon', 'size swap', NULL, 'wh-return-0001');

  SELECT * INTO v_bal FROM public.stock_balances WHERE warehouse_id = w1 AND product_id = p1;
  -- 10 open + 5 receipt - 3 damaged - 4 transfer - 2 dispatched + 2 cancelled + 1 return = 9
  IF v_bal.available <> 9 OR v_bal.damaged <> 3 OR v_bal.in_transit <> 0 THEN
    RAISE EXCEPTION 'FAIL: W1 balances wrong (%)', v_bal;
  END IF;

  -- Snapshot == SUM(ledger) for every (warehouse, SKU, bucket) visible to this session.
  SELECT count(*) INTO n
  FROM public.stock_balances b
  FULL JOIN (
    SELECT warehouse_id, product_id,
      sum(quantity_delta) FILTER (WHERE bucket = 'available') AS a,
      sum(quantity_delta) FILTER (WHERE bucket = 'reserved') AS r,
      sum(quantity_delta) FILTER (WHERE bucket = 'damaged') AS d,
      sum(quantity_delta) FILTER (WHERE bucket = 'in_transit') AS t
    FROM public.stock_ledger GROUP BY 1, 2
  ) l USING (warehouse_id, product_id)
  WHERE b.available IS DISTINCT FROM coalesce(l.a, 0) OR b.reserved IS DISTINCT FROM coalesce(l.r, 0)
     OR b.damaged IS DISTINCT FROM coalesce(l.d, 0) OR b.in_transit IS DISTINCT FROM coalesce(l.t, 0);
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: snapshot/ledger parity broken on % rows', n; END IF;

  -- balance_after on every ledger row equals the running total for its bucket.
  SELECT count(*) INTO n FROM (
    SELECT balance_after, sum(quantity_delta) OVER (
      PARTITION BY warehouse_id, product_id, bucket ORDER BY seq
      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running
    FROM public.stock_ledger
  ) x WHERE balance_after <> running;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: % ledger rows with wrong balance_after', n; END IF;

  -- Actor stamped from the verified session.
  SELECT count(*) INTO n FROM public.stock_ledger
  WHERE movement_group_id IS NOT NULL AND actor_user_id IS DISTINCT FROM '23000000-0000-4000-8000-000000000003';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: ledger actor not stamped from session'; END IF;

  -- Foreign-tenant references read as not found.
  BEGIN
    PERFORM app.rpc_stock_adjust(w1, '43000000-0000-4000-8000-00000000000b', 'available', 1, 'receipt', NULL, NULL, 'wh-foreign-0001');
    RAISE EXCEPTION 'FAIL: foreign product accepted';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_adjust('33000000-0000-4000-8000-00000000000b', p1, 'available', 1, 'receipt', NULL, NULL, 'wh-foreign-0002');
    RAISE EXCEPTION 'FAIL: foreign warehouse accepted';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_adjust(w1, '43000000-0000-4000-8000-000000000003', 'available', 1, 'receipt', NULL, NULL, 'wh-kit-0001');
    RAISE EXCEPTION 'FAIL: bundle accepted by RPC';
  EXCEPTION WHEN SQLSTATE 'OM022' THEN NULL;
  END;

  -- Ledger / snapshot / operations are not directly writable.
  BEGIN
    UPDATE public.stock_ledger SET notes = 'x' WHERE movement_group_id = v_r.operation_id;
    RAISE EXCEPTION 'FAIL: ledger UPDATE allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.stock_ledger WHERE movement_group_id = v_r.operation_id;
    RAISE EXCEPTION 'FAIL: ledger DELETE allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.stock_balances SET available = 1000;
    RAISE EXCEPTION 'FAIL: snapshot directly writable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.stock_operations;
    RAISE EXCEPTION 'FAIL: operations deletable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.stock_post_leg('13000000-0000-4000-8000-00000000000a', v_r.operation_id, 'x-internal-01', 9, w1, p1,
                               'available', 100, 'receipt', NULL, NULL);
    RAISE EXCEPTION 'FAIL: ledger internals callable by tenant session';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Warehouse staff cannot edit the catalog or reorder settings.
  UPDATE public.products SET name = 'hacked' WHERE id = p1;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: warehouse_staff edited a product'; END IF;
  BEGIN
    INSERT INTO public.products (tenant_id, sku, name) VALUES ('13000000-0000-4000-8000-00000000000a', 'WH-NEW', 'x');
    RAISE EXCEPTION 'FAIL: warehouse_staff created a product';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_set_reorder(w1, p1, 5, NULL, NULL);
    RAISE EXCEPTION 'FAIL: warehouse_staff changed reorder settings';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT wh_ctx;

-- ---------------------------------------------------------------------------
-- Sales rep / viewer: availability only, no movements, no ledger history
-- ---------------------------------------------------------------------------
SAVEPOINT rep_ctx;
DO $$ BEGIN
  PERFORM app.set_request_context('23000000-0000-4000-8000-000000000004', '13000000-0000-4000-8000-00000000000a');
END $$;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.stock_balances;
  IF n = 0 THEN RAISE EXCEPTION 'FAIL: sales_rep cannot read availability'; END IF;
  SELECT count(*) INTO n FROM public.stock_ledger;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sales_rep can read ledger history (% rows)', n; END IF;
  SELECT count(*) INTO n FROM public.stock_operations;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sales_rep can read stock operations'; END IF;

  BEGIN
    PERFORM app.rpc_stock_adjust('33000000-0000-4000-8000-000000000001', '43000000-0000-4000-8000-000000000001',
                                 'available', 1, 'receipt', NULL, NULL, 'rep-adjust-0001');
    RAISE EXCEPTION 'FAIL: sales_rep adjusted stock';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_transfer_dispatch('33000000-0000-4000-8000-000000000001', '33000000-0000-4000-8000-000000000002',
                                            '43000000-0000-4000-8000-000000000001', 1, NULL, 'rep-xfer-0001');
    RAISE EXCEPTION 'FAIL: sales_rep dispatched a transfer';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_ledger_adjust('33000000-0000-4000-8000-000000000001', '43000000-0000-4000-8000-000000000001',
                                        'available', 1, 'rep-legacy-1');
    RAISE EXCEPTION 'FAIL: sales_rep used the legacy ledger RPC (EXECUTE must be revoked)';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.products SET cost_price = 0 WHERE id = '43000000-0000-4000-8000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: sales_rep edited cost price'; END IF;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT rep_ctx;

SAVEPOINT viewer_ctx;
DO $$ BEGIN
  PERFORM app.set_request_context('23000000-0000-4000-8000-000000000005', '13000000-0000-4000-8000-00000000000a');
END $$;
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  BEGIN
    PERFORM app.rpc_stock_return('33000000-0000-4000-8000-000000000001', '43000000-0000-4000-8000-000000000001',
                                 1, 'resellable', NULL, NULL, NULL, NULL, NULL, 'viewer-return-01');
    RAISE EXCEPTION 'FAIL: viewer recorded a return';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.rpc_stock_move_bucket('33000000-0000-4000-8000-000000000001', '43000000-0000-4000-8000-000000000001',
                                      'available', 'damaged', 1, 'x', NULL, 'viewer-move-0001');
    RAISE EXCEPTION 'FAIL: viewer moved stock';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT viewer_ctx;

-- ---------------------------------------------------------------------------
-- Stale role: context signed as warehouse_staff, membership demoted before the RPC runs.
-- require_role_locked re-reads tenant_memberships FOR SHARE and must deny.
-- ---------------------------------------------------------------------------
SAVEPOINT stale_ctx;
DO $$ BEGIN
  PERFORM app.set_request_context('23000000-0000-4000-8000-000000000003', '13000000-0000-4000-8000-00000000000a');
END $$;
UPDATE public.tenant_memberships SET role = 'viewer'
WHERE tenant_id = '13000000-0000-4000-8000-00000000000a' AND user_id = '23000000-0000-4000-8000-000000000003';
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  IF app.current_role() IS DISTINCT FROM 'warehouse_staff' THEN
    RAISE EXCEPTION 'FAIL: fixture expected stale warehouse_staff context';
  END IF;
  BEGIN
    PERFORM app.rpc_stock_adjust('33000000-0000-4000-8000-000000000001', '43000000-0000-4000-8000-000000000001',
                                 'available', 1, 'receipt', NULL, NULL, 'stale-adjust-01');
    RAISE EXCEPTION 'FAIL: demoted member adjusted stock with a stale context';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT stale_ctx;

-- ---------------------------------------------------------------------------
-- Tenant admin: catalog rules, quotas, foreign references, alerts
-- ---------------------------------------------------------------------------
SAVEPOINT admin_ctx;
DO $$ BEGIN
  PERFORM app.set_request_context('23000000-0000-4000-8000-000000000001', '13000000-0000-4000-8000-00000000000a');
END $$;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  ta constant uuid := '13000000-0000-4000-8000-00000000000a';
  w1 constant uuid := '33000000-0000-4000-8000-000000000001';
  p1 constant uuid := '43000000-0000-4000-8000-000000000001';
  p2 constant uuid := '43000000-0000-4000-8000-000000000002';
  kit constant uuid := '43000000-0000-4000-8000-000000000003';
  pb constant uuid := '43000000-0000-4000-8000-00000000000b';
  v_new uuid;
  v_alert record;
  n bigint;
BEGIN
  -- Foreign tenant id refused (42501) before any quota lock / plan read.
  BEGIN
    INSERT INTO public.products (tenant_id, sku, name) VALUES ('13000000-0000-4000-8000-00000000000b', 'EVIL', 'x');
    RAISE EXCEPTION 'FAIL: cross-tenant product insert allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.warehouses (tenant_id, code, name) VALUES ('13000000-0000-4000-8000-00000000000b', 'EVIL', 'x');
    RAISE EXCEPTION 'FAIL: cross-tenant warehouse insert allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Foreign variant parent is rejected by the validate trigger (fires before the quota trigger).
  BEGIN
    INSERT INTO public.products (tenant_id, sku, name, variant_of) VALUES (ta, 'VAR-X', 'x', pb);
    RAISE EXCEPTION 'FAIL: foreign variant parent accepted';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;

  -- A bundle can never be a variant parent.
  BEGIN
    INSERT INTO public.products (tenant_id, sku, name, variant_of) VALUES (ta, 'VAR-K', 'x', kit);
    RAISE EXCEPTION 'FAIL: variant of a bundle accepted';
  EXCEPTION WHEN SQLSTATE '22023' THEN NULL;
  END;

  -- SKU quota (3): P1, P2, KIT already live.
  BEGIN
    INSERT INTO public.products (tenant_id, sku, name) VALUES (ta, 'P4', 'Four');
    RAISE EXCEPTION 'FAIL: SKU quota not enforced';
  EXCEPTION WHEN SQLSTATE 'OM011' THEN NULL;
  END;

  -- Soft delete frees a slot; the SKU code can be reused; deleted rows are frozen.
  UPDATE public.products SET deleted_at = now() WHERE id = p2;
  INSERT INTO public.products (tenant_id, sku, name) VALUES (ta, 'P2', 'Product 2 v2') RETURNING id INTO v_new;
  BEGIN
    UPDATE public.products SET deleted_at = NULL WHERE id = p2;
    RAISE EXCEPTION 'FAIL: soft-deleted product restored by tenant session';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  SELECT count(*) INTO n FROM public.products WHERE sku = 'P2' AND deleted_at IS NULL;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected one live P2, got %', n; END IF;

  -- Stocked SKU cannot be deleted.
  BEGIN
    UPDATE public.products SET deleted_at = now() WHERE id = p1;
    RAISE EXCEPTION 'FAIL: product with stock deleted';
  EXCEPTION WHEN SQLSTATE 'OM020' THEN NULL;
  END;

  -- Bundle components: same tenant, non-bundle only.
  BEGIN
    INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
    VALUES (ta, kit, pb, 1);
    RAISE EXCEPTION 'FAIL: foreign bundle component accepted';
  EXCEPTION WHEN SQLSTATE 'OM002' OR foreign_key_violation THEN NULL;
  END;
  INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
  VALUES (ta, kit, v_new, 2);
  BEGIN
    UPDATE public.products SET deleted_at = now() WHERE id = v_new;
    RAISE EXCEPTION 'FAIL: bundle component deleted';
  EXCEPTION WHEN SQLSTATE 'OM020' THEN NULL;
  END;
  BEGIN
    UPDATE public.products SET is_bundle = true WHERE id = p1;
    RAISE EXCEPTION 'FAIL: is_bundle changed after creation';
  EXCEPTION WHEN insufficient_privilege OR invalid_parameter_value THEN NULL;
  END;

  -- Reorder settings drive alerts (W1 holds 10 available).
  PERFORM app.rpc_stock_set_reorder(w1, p1, 20, 50, '63000000-0000-4000-8000-000000000001');
  SELECT * INTO v_alert FROM public.stock_alerts WHERE product_id = p1 AND warehouse_id = w1 AND status = 'open';
  IF v_alert.id IS NULL OR v_alert.alert_type <> 'low_stock' OR v_alert.threshold <> 20 THEN
    RAISE EXCEPTION 'FAIL: low-stock alert not opened (%)', v_alert;
  END IF;
  BEGIN
    PERFORM app.rpc_stock_set_reorder(w1, p1, 20, NULL, '63000000-0000-4000-8000-000000000002');
    RAISE EXCEPTION 'FAIL: bin from another warehouse accepted';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;
  PERFORM app.rpc_stock_adjust(w1, p1, 'available', 15, 'receipt', NULL, NULL, 'admin-receipt-0001');
  SELECT count(*) INTO n FROM public.stock_alerts WHERE product_id = p1 AND warehouse_id = w1 AND status = 'open';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: alert not resolved after restock'; END IF;
  PERFORM app.rpc_stock_adjust(w1, p1, 'available', -25, 'adjustment', 'shrinkage', NULL, 'admin-adjust-0001');
  SELECT * INTO v_alert FROM public.stock_alerts WHERE product_id = p1 AND warehouse_id = w1 AND status = 'open';
  IF v_alert.alert_type IS DISTINCT FROM 'out_of_stock' THEN
    RAISE EXCEPTION 'FAIL: out-of-stock alert not opened (%)', v_alert;
  END IF;
  BEGIN
    UPDATE public.stock_alerts SET status = 'resolved', resolved_at = now();
    RAISE EXCEPTION 'FAIL: alerts directly writable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Empty now: delete allowed; product-level alert resolves with the delete.
  UPDATE public.products SET deleted_at = now() WHERE id = p1;
  SELECT count(*) INTO n FROM public.stock_alerts WHERE product_id = p1 AND status = 'open';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: alert left open for deleted product'; END IF;
  BEGIN
    PERFORM app.rpc_stock_adjust(w1, p1, 'available', 1, 'receipt', NULL, NULL, 'admin-receipt-0002');
    RAISE EXCEPTION 'FAIL: stock moved on a deleted product';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;

  -- Tenant B data is invisible.
  SELECT count(*) INTO n FROM public.products WHERE tenant_id = '13000000-0000-4000-8000-00000000000b';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: tenant B products visible'; END IF;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT admin_ctx;

SELECT ok(true, 'phase 3 catalog / inventory / ledger checks passed');
SELECT * FROM finish();
ROLLBACK;
