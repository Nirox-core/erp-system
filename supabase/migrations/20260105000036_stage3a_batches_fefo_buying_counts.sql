-- Stage 3A, Step 1: batches with expiry dates, buying list, stock counts.
--   A. Product policy columns, batch / allocation / count tables, ledger batch link.
--   B. Tenant-day and sellable-stock helpers. Expired batches are never sellable.
--   C. Batch engine: one ledger row per batch, FEFO reservation and sale, exact batch on release and return.
--   D. Batch input on every stock-in path (adjust, move, transfer, return, PO receipt, RTO, CSV).
--   E. Order recovery when a reserved batch expired before dispatch.
--   F. Expiry alerts: one digest per event and day, each batch once.
--   G. Buying list facts and one-click draft purchase order.
--   H. Stock count sessions with compensating ledger rows.
-- A product without expiry tracking takes the same path as before and writes the same rows.
-- New SQLSTATEs: OM035 stock count state, OM036 not enough unexpired stock, OM037 batch required,
-- OM038 batch not valid, OM039 expiry tracking locked.
SET lock_timeout = '5s';

-- Text patch of a deployed function: fails unless the text occurs exactly p_hits times. CREATE OR REPLACE keeps owner and grants.
CREATE FUNCTION app.p36_patch(p_fn regprocedure, p_find text, p_replace text, p_hits integer DEFAULT 1)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  -- A migration applied from a Windows checkout left CRLF in the stored body.
  v_def text := pg_catalog.replace(pg_catalog.pg_get_functiondef(p_fn), E'\r\n', E'\n');
  v_hits integer := (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, p_find, ''))) / pg_catalog.length(p_find);
BEGIN
  IF v_hits <> p_hits THEN
    RAISE EXCEPTION 'expected % match(es) in %, found %: %', p_hits, p_fn, v_hits, p_find;
  END IF;
  EXECUTE pg_catalog.replace(v_def, p_find, p_replace);
END;
$$;

-- ===========================================================================
-- A. Tables
-- ===========================================================================
ALTER TABLE public.products
  ADD COLUMN track_expiry boolean NOT NULL DEFAULT false,
  ADD COLUMN expiry_warning_days integer NOT NULL DEFAULT 30,
  ADD COLUMN replenishment_mode text NOT NULL DEFAULT 'keep_in_stock',
  ADD CONSTRAINT products_expiry_warning_days_check CHECK (expiry_warning_days BETWEEN 1 AND 365),
  ADD CONSTRAINT products_replenishment_mode_check CHECK (replenishment_mode IN ('keep_in_stock', 'buy_when_ordered')),
  ADD CONSTRAINT products_track_expiry_check CHECK (NOT track_expiry OR (track_inventory AND NOT is_bundle));
COMMENT ON COLUMN public.products.track_expiry IS 'Stock is held per batch with an expiry date. Combos inherit it from their components.';
GRANT SELECT (track_expiry, expiry_warning_days, replenishment_mode), UPDATE (track_expiry, expiry_warning_days, replenishment_mode)
  ON public.products TO app_runtime;

CREATE TABLE public.stock_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL,
  product_id uuid NOT NULL,
  batch_number text NOT NULL,
  mfg_date date,
  expiry_date date NOT NULL,
  available_qty numeric(14, 4) NOT NULL DEFAULT 0,
  reserved_qty numeric(14, 4) NOT NULL DEFAULT 0,
  damaged_qty numeric(14, 4) NOT NULL DEFAULT 0,
  in_transit_qty numeric(14, 4) NOT NULL DEFAULT 0,
  -- Each batch is announced once per event.
  expiring_notified_at timestamptz,
  expired_notified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_batches_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT stock_batches_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_batches_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_batches_nonneg CHECK (available_qty >= 0 AND reserved_qty >= 0 AND damaged_qty >= 0 AND in_transit_qty >= 0),
  CONSTRAINT stock_batches_dates CHECK ((mfg_date IS NULL OR mfg_date <= expiry_date) AND expiry_date BETWEEN DATE '2000-01-01' AND DATE '2100-12-31'),
  CONSTRAINT stock_batches_number CHECK (batch_number = pg_catalog.btrim(batch_number) AND batch_number ~ '^[[:print:]]{1,60}$')
);
CREATE UNIQUE INDEX stock_batches_identity_key ON public.stock_batches
  (tenant_id, warehouse_id, product_id, pg_catalog.lower(pg_catalog.btrim(batch_number)), expiry_date);
-- FEFO order, and the expired-stock lookup.
CREATE INDEX stock_batches_fefo_idx ON public.stock_batches (tenant_id, warehouse_id, product_id, expiry_date, id) WHERE available_qty > 0;
CREATE INDEX stock_batches_tenant_product_idx ON public.stock_batches (tenant_id, product_id, expiry_date);
CREATE INDEX stock_batches_tenant_expiry_idx ON public.stock_batches (tenant_id, expiry_date) WHERE available_qty + reserved_qty > 0;

ALTER TABLE public.stock_ledger
  ADD COLUMN batch_id uuid,
  ADD CONSTRAINT stock_ledger_batch_fkey FOREIGN KEY (tenant_id, batch_id) REFERENCES public.stock_batches (tenant_id, id) ON DELETE RESTRICT;
CREATE INDEX stock_ledger_tenant_batch_idx ON public.stock_ledger (tenant_id, batch_id, seq DESC) WHERE batch_id IS NOT NULL;

-- Which batches an order or quotation holds, shipped and got back.
CREATE TABLE public.stock_batch_allocations (
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  reference_type text NOT NULL,
  reference_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  product_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  reserved_qty numeric(14, 4) NOT NULL DEFAULT 0,
  fulfilled_qty numeric(14, 4) NOT NULL DEFAULT 0,
  returned_qty numeric(14, 4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reference_type, reference_id, batch_id),
  CONSTRAINT stock_batch_allocations_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_batch_allocations_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_batch_allocations_batch_fkey FOREIGN KEY (tenant_id, batch_id) REFERENCES public.stock_batches (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_batch_allocations_reference CHECK (reference_type IN ('order', 'quotation')),
  CONSTRAINT stock_batch_allocations_qty CHECK (reserved_qty >= 0 AND returned_qty >= 0 AND fulfilled_qty >= returned_qty)
);
CREATE INDEX stock_batch_allocations_batch_idx ON public.stock_batch_allocations (tenant_id, batch_id);

CREATE TABLE public.stock_count_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL,
  bin_id uuid,
  count_number text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  notes text,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  submitted_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  submitted_at timestamptz,
  approved_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  posted_at timestamptz,
  stock_operation_id uuid,
  cancelled_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  cancelled_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_count_sessions_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT stock_count_sessions_number_key UNIQUE (tenant_id, count_number),
  CONSTRAINT stock_count_sessions_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_count_sessions_bin_fkey FOREIGN KEY (bin_id) REFERENCES public.warehouse_bins (id) ON DELETE RESTRICT,
  CONSTRAINT stock_count_sessions_operation_fkey FOREIGN KEY (tenant_id, stock_operation_id) REFERENCES public.stock_operations (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_count_sessions_status_check CHECK (status IN ('draft', 'in_progress', 'pending_approval', 'posted', 'cancelled')),
  CONSTRAINT stock_count_sessions_posted_check CHECK ((status = 'posted') = (posted_at IS NOT NULL AND stock_operation_id IS NOT NULL)),
  CONSTRAINT stock_count_sessions_cancelled_check CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL)),
  CONSTRAINT stock_count_sessions_text CHECK (char_length(coalesce(notes, '')) <= 1000 AND char_length(coalesce(cancel_reason, '')) <= 200)
);
CREATE INDEX stock_count_sessions_tenant_status_idx ON public.stock_count_sessions (tenant_id, status, created_at DESC);
CREATE INDEX stock_count_sessions_tenant_warehouse_idx ON public.stock_count_sessions (tenant_id, warehouse_id, created_at DESC);

CREATE TABLE public.stock_count_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  product_id uuid NOT NULL,
  batch_id uuid,
  -- Units on the shelf (available + reserved) when the line was captured. Damaged units are counted apart.
  expected_qty numeric(14, 4) NOT NULL,
  counted_qty numeric(14, 4),
  variance_qty numeric(14, 4) GENERATED ALWAYS AS (counted_qty - expected_qty) STORED,
  reason text,
  counted_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  counted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_count_lines_session_fkey FOREIGN KEY (tenant_id, session_id) REFERENCES public.stock_count_sessions (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT stock_count_lines_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_count_lines_batch_fkey FOREIGN KEY (tenant_id, batch_id) REFERENCES public.stock_batches (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_count_lines_target_key UNIQUE NULLS NOT DISTINCT (tenant_id, session_id, product_id, batch_id),
  CONSTRAINT stock_count_lines_qty CHECK (expected_qty >= 0 AND (counted_qty IS NULL OR counted_qty >= 0)),
  CONSTRAINT stock_count_lines_reason CHECK (char_length(coalesce(reason, '')) <= 200)
);
CREATE INDEX stock_count_lines_tenant_product_idx ON public.stock_count_lines (tenant_id, product_id);

CREATE TABLE public.expiry_scan_state (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
  -- The tenant's calendar day of the last scan.
  last_scan_on date NOT NULL,
  last_scan_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER stock_batches_05_guard BEFORE INSERT OR UPDATE ON public.stock_batches
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('product_id=products', 'warehouse_id=warehouses');
CREATE TRIGGER stock_batch_allocations_05_guard BEFORE INSERT OR UPDATE ON public.stock_batch_allocations
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('batch_id=stock_batches', 'product_id=products', 'warehouse_id=warehouses');
CREATE TRIGGER stock_count_sessions_05_guard BEFORE INSERT OR UPDATE ON public.stock_count_sessions
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('warehouse_id=warehouses', 'bin_id=warehouse_bins');
CREATE TRIGGER stock_count_lines_05_guard BEFORE INSERT OR UPDATE ON public.stock_count_lines
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('session_id=stock_count_sessions', 'product_id=products', 'batch_id=stock_batches');
CREATE TRIGGER expiry_scan_state_05_guard BEFORE INSERT OR UPDATE ON public.expiry_scan_state
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();
CREATE TRIGGER stock_batches_updated_at BEFORE UPDATE ON public.stock_batches FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER stock_batch_allocations_updated_at BEFORE UPDATE ON public.stock_batch_allocations FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER stock_count_sessions_updated_at BEFORE UPDATE ON public.stock_count_sessions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER stock_count_lines_updated_at BEFORE UPDATE ON public.stock_count_lines FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['stock_batches', 'stock_batch_allocations', 'stock_count_sessions', 'stock_count_lines', 'expiry_scan_state'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker', t);
    EXECUTE format('CREATE POLICY %I ON public.%I USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON public.%I TO ledger_writer USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)))',
                   t || '_ledger_worker', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON public.%I TO ledger_writer', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['stock_batches', 'stock_batch_allocations', 'stock_count_sessions', 'stock_count_lines'] LOOP
    EXECUTE format('GRANT SELECT ON public.%I TO app_runtime', t);
  END LOOP;
END $$;
-- The identity of a batch never changes; only its amounts, dates of notice and a missing manufacturing date do.
REVOKE UPDATE ON public.stock_batches FROM ledger_writer;
GRANT UPDATE (mfg_date, available_qty, reserved_qty, damaged_qty, in_transit_qty, expiring_notified_at, expired_notified_at, updated_at)
  ON public.stock_batches TO ledger_writer;
GRANT SELECT ON public.stock_batches TO sync_runner;
CREATE POLICY stock_batches_sync_runner ON public.stock_batches FOR SELECT TO sync_runner USING (app.sync_runner_scope(tenant_id));
CREATE POLICY stock_batch_allocations_read_scope ON public.stock_batch_allocations AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff'));
CREATE POLICY stock_count_sessions_read_scope ON public.stock_count_sessions AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff'));
CREATE POLICY stock_count_lines_read_scope ON public.stock_count_lines AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff'));

ALTER TABLE public.stock_ledger DROP CONSTRAINT stock_ledger_movement_type_check;
ALTER TABLE public.stock_ledger ADD CONSTRAINT stock_ledger_movement_type_check CHECK (movement_type IN (
  'opening', 'receipt', 'adjustment', 'bucket_move', 'transfer_out', 'transfer_in', 'transfer_receive', 'transfer_cancel',
  'return', 'reservation', 'sale', 'release', 'sale_reversal', 'purchase_receipt', 'stock_count'));
ALTER TABLE public.stock_operations DROP CONSTRAINT stock_operations_type_check;
ALTER TABLE public.stock_operations ADD CONSTRAINT stock_operations_type_check CHECK (op_type IN (
  'adjustment', 'bucket_move', 'transfer_dispatch', 'transfer_receive', 'transfer_cancel', 'return', 'order_reserve',
  'order_release', 'order_fulfil', 'order_return', 'order_unfulfil', 'pos_sale', 'credit_note_return', 'quote_reserve',
  'quote_release', 'po_receive', 'stock_count'));

-- Turning tracking on or off with stock on hand would leave units without a batch (or batches without units).
CREATE FUNCTION app.tg_products_expiry_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.track_expiry AND (NEW.is_bundle OR NOT NEW.track_inventory) THEN
    RAISE EXCEPTION 'only a stocked product can track expiry' USING ERRCODE = 'OM022', DETAIL = 'track_expiry';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.track_expiry IS DISTINCT FROM OLD.track_expiry AND EXISTS (
       SELECT 1 FROM public.stock_balances b
       WHERE b.tenant_id = NEW.tenant_id AND b.product_id = NEW.id AND b.available + b.reserved + b.damaged + b.in_transit > 0) THEN
    RAISE EXCEPTION 'expiry tracking can change only while the product has no stock' USING ERRCODE = 'OM039', DETAIL = 'track_expiry';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER products_14_expiry_guard BEFORE INSERT OR UPDATE OF track_expiry, track_inventory, is_bundle ON public.products
  FOR EACH ROW EXECUTE FUNCTION app.tg_products_expiry_guard();

-- Stock counts get their own number series.
SELECT app.p36_patch('app.document_series_default_prefix(text)'::regprocedure,
  'WHEN ''purchase_order'' THEN ''PO-''', E'WHEN ''purchase_order'' THEN ''PO-''\n    WHEN ''stock_count'' THEN ''SC-''');
SELECT app.p36_patch('app.document_series_prefix_taken(uuid, text, text)'::regprocedure,
  '''manifest'', ''purchase_order''])', '''manifest'', ''purchase_order'', ''stock_count''])');
SELECT app.p36_patch('app.can_read_entity_history(text, text)'::regprocedure,
  '''ai_digest'', ''ai_forecast_run''', '''ai_digest'', ''ai_forecast_run'', ''stock_count''');
SELECT app.p36_patch('app.can_read_entity_history(text, text)'::regprocedure,
  '''stock_transfer'', ''warehouse'', ''pickup_manifest'')', '''stock_transfer'', ''warehouse'', ''pickup_manifest'', ''stock_count'')');

-- ===========================================================================
-- B. Today, and what may still be sold
-- ===========================================================================
-- A batch is good through its expiry date in the workspace's own time zone.
CREATE FUNCTION app.tenant_today(p_tenant uuid)
RETURNS date
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT (pg_catalog.now() AT TIME ZONE coalesce((
    SELECT app.notify_safe_tz(coalesce(t.timezone, CASE WHEN t.country_code = 'IN' THEN 'Asia/Kolkata' END))
    FROM public.tenants t WHERE t.id = p_tenant), 'UTC'))::date;
$$;

-- Available units in expired batches. Zero (one index probe) for products without batches.
CREATE FUNCTION app.stock_expired_qty(p_tenant uuid, p_warehouse uuid, p_product uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN EXISTS (
      SELECT 1 FROM public.stock_batches s
      WHERE s.tenant_id = p_tenant AND s.warehouse_id = p_warehouse AND s.product_id = p_product AND s.available_qty > 0)
    THEN coalesce((
      SELECT sum(s.available_qty) FROM public.stock_batches s
      WHERE s.tenant_id = p_tenant AND s.warehouse_id = p_warehouse AND s.product_id = p_product AND s.available_qty > 0
        AND s.expiry_date < (SELECT app.tenant_today(p_tenant))), 0)
    ELSE 0 END;
$$;

CREATE FUNCTION app.stock_sellable(p_tenant uuid, p_warehouse uuid, p_product uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT coalesce((
    SELECT b.available - app.stock_expired_qty(p_tenant, p_warehouse, p_product) FROM public.stock_balances b
    WHERE b.tenant_id = p_tenant AND b.warehouse_id = p_warehouse AND b.product_id = p_product), 0);
$$;

SELECT app.p36_patch('app.bundle_available_by_warehouse(uuid, uuid, uuid[])'::regprocedure,
  'greatest(coalesce(b.available, 0), 0)',
  'greatest(coalesce(b.available, 0) - app.stock_expired_qty(p_tenant, w.id, bi.component_product_id), 0)');
SELECT app.p36_patch('app.sellable_units(uuid, uuid, uuid[])'::regprocedure,
  'SELECT sum(sb.available) FROM', 'SELECT sum(sb.available - app.stock_expired_qty(sb.tenant_id, sb.warehouse_id, sb.product_id)) FROM');
SELECT app.p36_patch('app.sync_job_context(uuid, uuid)'::regprocedure,
  'SELECT sum(sb.available) AS avail', 'SELECT sum(sb.available - app.stock_expired_qty(sb.tenant_id, sb.warehouse_id, sb.product_id)) AS avail');
SELECT app.p36_patch('app.sync_job_context(uuid, uuid)'::regprocedure,
  'coalesce(sum(sb.available), 0)::text', 'coalesce(sum(sb.available - app.stock_expired_qty(sb.tenant_id, sb.warehouse_id, sb.product_id)), 0)::text');
SELECT app.p36_patch('app.stock_eval_alert(uuid, uuid, uuid)'::regprocedure,
  'SELECT b.available INTO v_avail', 'SELECT b.available - app.stock_expired_qty(p_tenant, p_warehouse, p_product) INTO v_avail');
SELECT app.p36_patch('app.rpc_ai_forecast_inputs(jsonb)'::regprocedure,
  'sum(b.available) AS available', 'sum(b.available - app.stock_expired_qty(b.tenant_id, b.warehouse_id, b.product_id)) AS available');
SELECT app.p36_patch('app.quote_reserve(uuid, uuid, text)'::regprocedure,
  E'coalesce((SELECT b.available FROM public.stock_balances b WHERE b.tenant_id = p_tenant\n                   AND b.warehouse_id = v_q.warehouse_id AND b.product_id = v_c.product_id), 0) < v_c.qty',
  'app.stock_sellable(p_tenant, v_q.warehouse_id, v_c.product_id) < v_c.qty');
SELECT app.p36_patch('app.order_stock_apply(uuid, uuid, text, uuid, text, integer, boolean, stock_bucket, jsonb)'::regprocedure,
  E'SELECT 1 FROM app.order_line_components(p_tenant, v_item.id) c\n         LEFT JOIN public.stock_balances b\n           ON b.tenant_id = p_tenant AND b.warehouse_id = v_order.warehouse_id AND b.product_id = c.product_id\n         WHERE coalesce(b.available, 0) < ',
  E'SELECT 1 FROM app.order_line_components(p_tenant, v_item.id) c\n         WHERE app.stock_sellable(p_tenant, v_order.warehouse_id, c.product_id) < ');
SELECT app.p36_patch('app.po_receiving_detail(uuid)'::regprocedure,
  '''barcode'', pr.barcode,', '''barcode'', pr.barcode, ''track_expiry'', pr.track_expiry,');
-- Work done for a marketplace or courier event is flagged, not failed, when only expired stock is left.
SELECT app.p36_patch('app.order_ingest_one(uuid, uuid, text, uuid, jsonb)'::regprocedure,
  'EXCEPTION WHEN SQLSTATE ''OM001'' OR SQLSTATE ''OM022'' THEN',
  'EXCEPTION WHEN SQLSTATE ''OM001'' OR SQLSTATE ''OM022'' OR SQLSTATE ''OM036'' OR SQLSTATE ''OM038'' THEN', 2);
SELECT app.p36_patch('app.shipment_ship_order(uuid, uuid)'::regprocedure,
  'EXCEPTION WHEN SQLSTATE ''OM001'' OR', 'EXCEPTION WHEN SQLSTATE ''OM001'' OR SQLSTATE ''OM036'' OR SQLSTATE ''OM038'' OR');

-- ===========================================================================
-- C. Batch engine
-- ===========================================================================
-- The only writer of stock_balances and stock_batches amounts, so both always add up to the same numbers.
CREATE OR REPLACE FUNCTION app.tg_stock_ledger_apply()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_prod record;
  v_bal record;
  v_batch record;
  v_new numeric(14, 4);
  v_batch_new numeric(14, 4);
BEGIN
  -- Server-stamped; never trusted from the caller.
  NEW.created_at := pg_catalog.now();
  NEW.actor_user_id := app.current_app_user_id();

  -- FOR SHARE: a concurrent soft delete (row UPDATE) waits for this movement, and vice versa.
  SELECT p.is_bundle, p.track_inventory, p.track_expiry INTO v_prod
  FROM public.products p
  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id AND p.deleted_at IS NULL
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002';
  END IF;
  IF v_prod.is_bundle OR NOT v_prod.track_inventory THEN
    RAISE EXCEPTION 'product does not hold stock' USING ERRCODE = 'OM022';
  END IF;
  IF v_prod.track_expiry AND NEW.batch_id IS NULL THEN
    RAISE EXCEPTION 'batch required' USING ERRCODE = 'OM037', DETAIL = 'batch_required';
  END IF;
  IF NOT v_prod.track_expiry AND NEW.batch_id IS NOT NULL THEN
    RAISE EXCEPTION 'product does not track expiry' USING ERRCODE = 'OM038', DETAIL = 'expiry_not_tracked';
  END IF;

  INSERT INTO public.stock_balances (tenant_id, warehouse_id, product_id)
  VALUES (NEW.tenant_id, NEW.warehouse_id, NEW.product_id)
  ON CONFLICT (tenant_id, warehouse_id, product_id) DO NOTHING;

  SELECT b.available, b.reserved, b.damaged, b.in_transit INTO v_bal
  FROM public.stock_balances b
  WHERE b.tenant_id = NEW.tenant_id AND b.warehouse_id = NEW.warehouse_id AND b.product_id = NEW.product_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stock balance row not visible' USING ERRCODE = '42501';
  END IF;

  v_new := CASE NEW.bucket
    WHEN 'available' THEN v_bal.available
    WHEN 'reserved' THEN v_bal.reserved
    WHEN 'damaged' THEN v_bal.damaged
    WHEN 'in_transit' THEN v_bal.in_transit
  END + NEW.quantity_delta;

  IF v_new < 0 THEN
    RAISE EXCEPTION 'insufficient stock in bucket %', NEW.bucket
      USING ERRCODE = 'OM001', DETAIL = NEW.bucket::text;
  END IF;

  IF NEW.batch_id IS NOT NULL THEN
    SELECT s.available_qty, s.reserved_qty, s.damaged_qty, s.in_transit_qty, s.expiry_date INTO v_batch
    FROM public.stock_batches s
    WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.batch_id
      AND s.warehouse_id = NEW.warehouse_id AND s.product_id = NEW.product_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'batch not found' USING ERRCODE = 'OM002', DETAIL = 'batch_id';
    END IF;
    -- Last line of defence: no path may sell or reserve an expired batch.
    IF NEW.quantity_delta < 0 AND NEW.movement_type IN ('sale', 'reservation') AND v_batch.expiry_date < app.tenant_today(NEW.tenant_id) THEN
      RAISE EXCEPTION 'batch has expired' USING ERRCODE = 'OM036',
        DETAIL = CASE WHEN NEW.bucket = 'reserved' THEN 'reserved_batch_expired' ELSE 'expired_stock_only' END;
    END IF;
    v_batch_new := CASE NEW.bucket
      WHEN 'available' THEN v_batch.available_qty
      WHEN 'reserved' THEN v_batch.reserved_qty
      WHEN 'damaged' THEN v_batch.damaged_qty
      WHEN 'in_transit' THEN v_batch.in_transit_qty
    END + NEW.quantity_delta;
    IF v_batch_new < 0 THEN
      RAISE EXCEPTION 'insufficient stock in batch' USING ERRCODE = 'OM001', DETAIL = NEW.bucket::text;
    END IF;
    UPDATE public.stock_batches s SET
      available_qty = CASE WHEN NEW.bucket = 'available' THEN v_batch_new ELSE s.available_qty END,
      reserved_qty = CASE WHEN NEW.bucket = 'reserved' THEN v_batch_new ELSE s.reserved_qty END,
      damaged_qty = CASE WHEN NEW.bucket = 'damaged' THEN v_batch_new ELSE s.damaged_qty END,
      in_transit_qty = CASE WHEN NEW.bucket = 'in_transit' THEN v_batch_new ELSE s.in_transit_qty END
    WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.batch_id;
  END IF;

  UPDATE public.stock_balances b SET
    available = CASE WHEN NEW.bucket = 'available' THEN v_new ELSE b.available END,
    reserved = CASE WHEN NEW.bucket = 'reserved' THEN v_new ELSE b.reserved END,
    damaged = CASE WHEN NEW.bucket = 'damaged' THEN v_new ELSE b.damaged END,
    in_transit = CASE WHEN NEW.bucket = 'in_transit' THEN v_new ELSE b.in_transit END,
    last_ledger_id = NEW.id,
    last_movement_at = NEW.created_at,
    updated_at = pg_catalog.now()
  WHERE b.tenant_id = NEW.tenant_id AND b.warehouse_id = NEW.warehouse_id AND b.product_id = NEW.product_id;

  NEW.balance_after := v_new;

  IF NEW.bucket = 'available' THEN
    PERFORM app.stock_eval_alert(NEW.tenant_id, NEW.warehouse_id, NEW.product_id);
  END IF;
  RETURN NEW;
END;
$$;

-- Caller-supplied batches in one canonical shape: [{product_id, bucket, batch_number, expiry_date, mfg_date, quantity}].
-- A batch_id is resolved to the number and dates it stands for, so a replay compares equal in any warehouse.
CREATE FUNCTION app.stock_norm_batches(p_tenant uuid, p_batches jsonb, p_product uuid, p_bucket text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_e jsonb;
  v_out jsonb := '[]'::jsonb;
  v_seen text[] := '{}';
  v_product uuid;
  v_tracked boolean;
  v_bucket text;
  v_no text;
  v_exp date;
  v_mfg date;
  v_qty numeric;
  v_id text;
BEGIN
  IF p_batches IS NULL OR jsonb_typeof(p_batches) = 'null' OR p_batches = '[]'::jsonb THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_batches) <> 'array' OR jsonb_array_length(p_batches) > 500 THEN
    RAISE EXCEPTION 'invalid batches' USING ERRCODE = '22023', DETAIL = 'batches';
  END IF;
  FOR v_e IN SELECT e.value FROM jsonb_array_elements(p_batches) WITH ORDINALITY e(value, n) ORDER BY e.n LOOP
    v_product := coalesce(p_product, nullif(v_e->>'product_id', '')::uuid);
    SELECT p.track_expiry INTO v_tracked FROM public.products p WHERE p.tenant_id = p_tenant AND p.id = v_product AND p.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
    END IF;
    IF NOT v_tracked THEN
      RAISE EXCEPTION 'product does not track expiry' USING ERRCODE = 'OM038', DETAIL = 'expiry_not_tracked';
    END IF;
    v_bucket := coalesce(p_bucket, v_e->>'bucket', 'available');
    IF v_bucket NOT IN ('available', 'damaged') THEN
      RAISE EXCEPTION 'invalid bucket' USING ERRCODE = '22023', DETAIL = 'batches';
    END IF;
    v_id := nullif(v_e->>'batch_id', '');
    IF v_id IS NOT NULL THEN
      SELECT s.batch_number, s.expiry_date, s.mfg_date INTO v_no, v_exp, v_mfg FROM public.stock_batches s
      WHERE s.tenant_id = p_tenant AND s.id = v_id::uuid AND s.product_id = v_product;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'batch not found' USING ERRCODE = 'OM002', DETAIL = 'batch_id';
      END IF;
    ELSE
      v_no := nullif(pg_catalog.btrim(v_e->>'batch_number'), '');
      IF v_no IS NULL OR nullif(v_e->>'expiry_date', '') IS NULL THEN
        RAISE EXCEPTION 'batch number and expiry date required' USING ERRCODE = 'OM037', DETAIL = 'batch_required';
      END IF;
      IF v_no !~ '^[[:print:]]{1,60}$' OR v_e->>'expiry_date' !~ '^\d{4}-\d{2}-\d{2}$' OR coalesce(nullif(v_e->>'mfg_date', ''), '2000-01-01') !~ '^\d{4}-\d{2}-\d{2}$' THEN
        RAISE EXCEPTION 'invalid batch' USING ERRCODE = '22023', DETAIL = 'batches';
      END IF;
      BEGIN
        v_exp := (v_e->>'expiry_date')::date;
        v_mfg := nullif(v_e->>'mfg_date', '')::date;
      EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
        RAISE EXCEPTION 'invalid batch date' USING ERRCODE = '22023', DETAIL = 'batches';
      END;
      IF v_mfg > v_exp OR v_exp NOT BETWEEN DATE '2000-01-01' AND DATE '2100-12-31' THEN
        RAISE EXCEPTION 'invalid batch dates' USING ERRCODE = '22023', DETAIL = 'expiry_date';
      END IF;
    END IF;
    IF pg_catalog.concat_ws('|', v_product, v_bucket, pg_catalog.lower(v_no), v_exp) = ANY (v_seen) THEN
      RAISE EXCEPTION 'batch listed twice' USING ERRCODE = '22023', DETAIL = 'batches';
    END IF;
    v_seen := v_seen || pg_catalog.concat_ws('|', v_product, v_bucket, pg_catalog.lower(v_no), v_exp);
    v_qty := app.stock_check_qty(app.json_decimal(v_e->'quantity', 'batches'), false);
    v_out := v_out || jsonb_build_array(jsonb_build_object('product_id', v_product, 'bucket', v_bucket, 'batch_number', v_no,
      'expiry_date', v_exp, 'mfg_date', v_mfg, 'quantity', v_qty::numeric(14, 4)::text));
  END LOOP;
  RETURN v_out;
END;
$$;

-- Adds nothing for a request without batches, so those requests look exactly as they did before.
CREATE FUNCTION app.stock_batches_key(p_batches jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN p_batches IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('batches', p_batches) END;
$$;

CREATE FUNCTION app.stock_batch_upsert(p_tenant uuid, p_warehouse uuid, p_product uuid, p_number text, p_expiry date, p_mfg date)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
  v_mfg date;
BEGIN
  INSERT INTO public.stock_batches AS s (tenant_id, warehouse_id, product_id, batch_number, expiry_date, mfg_date)
  VALUES (p_tenant, p_warehouse, p_product, pg_catalog.btrim(p_number), p_expiry, p_mfg)
  ON CONFLICT (tenant_id, warehouse_id, product_id, pg_catalog.lower(pg_catalog.btrim(batch_number)), expiry_date)
    DO UPDATE SET mfg_date = coalesce(s.mfg_date, EXCLUDED.mfg_date)
  RETURNING s.id, s.mfg_date INTO v_id, v_mfg;
  IF p_mfg IS NOT NULL AND v_mfg IS DISTINCT FROM p_mfg THEN
    RAISE EXCEPTION 'batch exists with another manufacturing date' USING ERRCODE = 'OM038', DETAIL = 'mfg_date_mismatch';
  END IF;
  RETURN v_id;
END;
$$;

-- What is left of the caller's batch list for one product after the legs already written by this operation.
CREATE FUNCTION app.stock_plan_left(p_tenant uuid, p_op uuid, p_product uuid, p_bucket text, p_negative boolean)
RETURNS TABLE (n bigint, batch_number text, expiry_date date, mfg_date date, left_qty numeric)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT e.n, e.value->>'batch_number', (e.value->>'expiry_date')::date, (e.value->>'mfg_date')::date,
    (e.value->>'quantity')::numeric - coalesce((
      SELECT sum(pg_catalog.abs(l.quantity_delta))
      FROM public.stock_ledger l JOIN public.stock_batches s ON s.tenant_id = l.tenant_id AND s.id = l.batch_id
      WHERE l.tenant_id = p_tenant AND l.movement_group_id = p_op AND l.product_id = p_product
        AND (l.quantity_delta < 0) = p_negative AND (p_negative OR l.bucket::text = p_bucket)
        AND pg_catalog.lower(s.batch_number) = pg_catalog.lower(e.value->>'batch_number') AND s.expiry_date = (e.value->>'expiry_date')::date), 0)
  FROM public.stock_operations o
  CROSS JOIN LATERAL jsonb_array_elements(coalesce(o.request->'batches', '[]'::jsonb)) WITH ORDINALITY e(value, n)
  WHERE o.tenant_id = p_tenant AND o.id = p_op AND e.value->>'product_id' = p_product::text
    AND (p_negative OR e.value->>'bucket' = p_bucket)
  ORDER BY e.n;
$$;

-- Every batch the caller named was used in full: a list that adds up to another quantity is a typing error.
CREATE FUNCTION app.stock_assert_plan_used(p_tenant uuid, p_op uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_op record;
BEGIN
  SELECT o.op_type, o.request INTO v_op FROM public.stock_operations o WHERE o.tenant_id = p_tenant AND o.id = p_op;
  IF NOT coalesce(v_op.request ? 'batches', false) THEN
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM (SELECT DISTINCT e->>'product_id' AS product_id, e->>'bucket' AS bucket FROM jsonb_array_elements(v_op.request->'batches') e) d
    CROSS JOIN LATERAL app.stock_plan_left(p_tenant, p_op, d.product_id::uuid, d.bucket,
      v_op.op_type IN ('transfer_dispatch', 'bucket_move') OR (v_op.op_type = 'adjustment' AND v_op.request->>'quantity' LIKE '-%')) x
    WHERE x.left_qty <> 0) THEN
    RAISE EXCEPTION 'batch quantities do not match' USING ERRCODE = 'OM038', DETAIL = 'batch_quantity_mismatch';
  END IF;
END;
$$;

-- The order behind a ledger reference (our id, or a marketplace order id with its channel).
CREATE FUNCTION app.stock_ref_order(p_tenant uuid, p_type text, p_id text, p_channel text)
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_type <> 'order' THEN NULL
    WHEN p_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN p_id::uuid
    ELSE (SELECT o.id FROM public.orders o WHERE o.tenant_id = p_tenant AND o.channel = p_channel AND o.external_order_id = p_id AND o.deleted_at IS NULL) END;
$$;

-- Which batches one leg takes from or lands in. The caller holds the balance row, so nothing moves meanwhile.
CREATE FUNCTION app.stock_split_batches(p_tenant uuid, p_op uuid, p_warehouse uuid, p_product uuid, p_bucket public.stock_bucket, p_delta numeric,
                                        p_type text, p_ref_type text, p_ref_id text, p_channel text, p_transfer uuid)
RETURNS TABLE (batch_id uuid, qty numeric, source_batch uuid)
LANGUAGE plpgsql
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_need numeric := pg_catalog.abs(p_delta);
  v_today date := app.tenant_today(p_tenant);
  v_op record;
  v_plan boolean;
  v_order uuid;
  v_r record;
  v_src uuid;
  v_open numeric;
  v_nets integer;
BEGIN
  SELECT o.op_type, o.request INTO v_op FROM public.stock_operations o WHERE o.tenant_id = p_tenant AND o.id = p_op;
  v_plan := EXISTS (SELECT 1 FROM app.stock_plan_left(p_tenant, p_op, p_product, p_bucket::text, p_delta < 0));

  IF p_bucket = 'reserved' AND (p_delta < 0 OR p_type = 'sale_reversal') THEN
    -- Reserved units leave from the batches this document holds; a reversal puts back the ones it shipped.
    FOR v_r IN
      SELECT a.batch_id, CASE WHEN p_delta < 0 THEN a.reserved_qty ELSE a.fulfilled_qty - a.returned_qty END AS open_qty, s.expiry_date
      FROM public.stock_batch_allocations a JOIN public.stock_batches s ON s.tenant_id = a.tenant_id AND s.id = a.batch_id
      WHERE a.tenant_id = p_tenant AND a.reference_type = p_ref_type AND a.reference_id::text = p_ref_id
        AND a.warehouse_id = p_warehouse AND a.product_id = p_product
        AND CASE WHEN p_delta < 0 THEN a.reserved_qty ELSE a.fulfilled_qty - a.returned_qty END > 0
      ORDER BY s.expiry_date, s.id
    LOOP
      EXIT WHEN v_need <= 0;
      IF p_type = 'sale' AND v_r.expiry_date < v_today THEN
        RAISE EXCEPTION 'the reserved batch has expired' USING ERRCODE = 'OM036', DETAIL = 'reserved_batch_expired';
      END IF;
      batch_id := v_r.batch_id;
      qty := least(v_need, v_r.open_qty);
      v_need := v_need - qty;
      RETURN NEXT;
    END LOOP;
    IF v_need > 0 THEN
      RAISE EXCEPTION 'no batch recorded for this reservation' USING ERRCODE = 'OM038', DETAIL = 'allocation_missing';
    END IF;
    RETURN;
  END IF;

  IF p_delta < 0 AND p_bucket = 'in_transit' THEN
    FOR v_r IN
      SELECT l.batch_id, sum(l.quantity_delta) AS open_qty
      FROM public.stock_ledger l JOIN public.stock_batches s ON s.tenant_id = l.tenant_id AND s.id = l.batch_id
      WHERE l.tenant_id = p_tenant AND l.transfer_id = p_transfer AND l.warehouse_id = p_warehouse AND l.product_id = p_product AND l.bucket = 'in_transit'
      GROUP BY l.batch_id, s.expiry_date, s.id HAVING sum(l.quantity_delta) > 0 ORDER BY s.expiry_date, s.id
    LOOP
      EXIT WHEN v_need <= 0;
      batch_id := v_r.batch_id;
      qty := least(v_need, v_r.open_qty);
      v_need := v_need - qty;
      RETURN NEXT;
    END LOOP;
    IF v_need > 0 THEN
      RAISE EXCEPTION 'no batch recorded for this transfer' USING ERRCODE = 'OM038', DETAIL = 'allocation_missing';
    END IF;
    RETURN;
  END IF;

  IF p_delta < 0 AND v_plan THEN
    -- Staff named the batch: write-offs, moves and transfers may use an expired one.
    FOR v_r IN SELECT * FROM app.stock_plan_left(p_tenant, p_op, p_product, p_bucket::text, true) x WHERE x.left_qty > 0 ORDER BY x.n LOOP
      EXIT WHEN v_need <= 0;
      SELECT s.id INTO batch_id FROM public.stock_batches s
      WHERE s.tenant_id = p_tenant AND s.warehouse_id = p_warehouse AND s.product_id = p_product
        AND pg_catalog.lower(pg_catalog.btrim(s.batch_number)) = pg_catalog.lower(v_r.batch_number) AND s.expiry_date = v_r.expiry_date;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'batch is not in this location' USING ERRCODE = 'OM038', DETAIL = 'batch_not_here';
      END IF;
      qty := least(v_need, v_r.left_qty);
      v_need := v_need - qty;
      RETURN NEXT;
    END LOOP;
    IF v_need > 0 THEN
      RAISE EXCEPTION 'batch quantities do not match' USING ERRCODE = 'OM038', DETAIL = 'batch_quantity_mismatch';
    END IF;
    RETURN;
  END IF;

  IF p_delta < 0 AND p_type IN ('reservation', 'sale', 'transfer_out') THEN
    -- First expired, first out: only batches still good today.
    FOR v_r IN
      SELECT s.id, s.available_qty FROM public.stock_batches s
      WHERE s.tenant_id = p_tenant AND s.warehouse_id = p_warehouse AND s.product_id = p_product
        AND s.available_qty > 0 AND s.expiry_date >= v_today
      ORDER BY s.expiry_date ASC, s.id ASC
      FOR UPDATE
    LOOP
      EXIT WHEN v_need <= 0;
      batch_id := v_r.id;
      qty := least(v_need, v_r.available_qty);
      v_need := v_need - qty;
      RETURN NEXT;
    END LOOP;
    IF v_need > 0 THEN
      IF app.stock_expired_qty(p_tenant, p_warehouse, p_product) > 0 THEN
        RAISE EXCEPTION 'not enough unexpired stock' USING ERRCODE = 'OM036',
          DETAIL = CASE WHEN app.stock_sellable(p_tenant, p_warehouse, p_product) <= 0 THEN 'expired_stock_only' ELSE 'insufficient_unexpired_stock' END;
      END IF;
      RAISE EXCEPTION 'insufficient stock in bucket available' USING ERRCODE = 'OM001', DETAIL = 'available';
    END IF;
    RETURN;
  END IF;

  IF p_delta < 0 THEN
    RAISE EXCEPTION 'choose the batch' USING ERRCODE = 'OM037', DETAIL = 'batch_required';
  END IF;

  IF p_type IN ('reservation', 'release', 'bucket_move', 'transfer_in', 'transfer_receive', 'transfer_cancel') THEN
    -- The other half of a move: units land in the batches the first half took them from.
    SELECT count(*) INTO v_nets FROM (
      SELECT 1 FROM public.stock_ledger l JOIN public.stock_batches s ON s.tenant_id = l.tenant_id AND s.id = l.batch_id
      WHERE l.tenant_id = p_tenant AND l.movement_group_id = p_op AND l.product_id = p_product
      GROUP BY pg_catalog.lower(s.batch_number), s.expiry_date HAVING sum(l.quantity_delta) < 0) x;
    IF p_type = 'transfer_receive' AND NOT coalesce(v_op.request ? 'batches', false) AND v_nets > 1
       AND (v_op.request->>'damaged_quantity')::numeric + (v_op.request->>'lost_quantity')::numeric > 0 THEN
      RAISE EXCEPTION 'say which batches arrived damaged or are missing' USING ERRCODE = 'OM037', DETAIL = 'batch_required';
    END IF;
    FOR v_r IN
      WITH net AS (
        SELECT min(s.batch_number) AS batch_number, s.expiry_date, max(s.mfg_date) AS mfg_date, -sum(l.quantity_delta) AS open_qty
        FROM public.stock_ledger l JOIN public.stock_batches s ON s.tenant_id = l.tenant_id AND s.id = l.batch_id
        WHERE l.tenant_id = p_tenant AND l.movement_group_id = p_op AND l.product_id = p_product
        GROUP BY pg_catalog.lower(s.batch_number), s.expiry_date HAVING sum(l.quantity_delta) < 0
      )
      SELECT n.batch_number, n.expiry_date, n.mfg_date, n.open_qty, x.left_qty, coalesce(x.n, 0) AS ord
      FROM net n LEFT JOIN app.stock_plan_left(p_tenant, p_op, p_product, p_bucket::text, false) x
        ON pg_catalog.lower(x.batch_number) = pg_catalog.lower(n.batch_number) AND x.expiry_date = n.expiry_date
      WHERE p_type <> 'transfer_receive' OR NOT coalesce(v_op.request ? 'batches', false) OR x.left_qty > 0
      ORDER BY ord, n.expiry_date, n.batch_number
    LOOP
      EXIT WHEN v_need <= 0;
      qty := least(v_need, v_r.open_qty);
      IF p_type = 'transfer_receive' AND v_r.left_qty IS NOT NULL THEN
        IF v_r.left_qty > v_r.open_qty THEN
          RAISE EXCEPTION 'more than was sent of this batch' USING ERRCODE = 'OM038', DETAIL = 'batch_quantity_mismatch';
        END IF;
        qty := least(qty, v_r.left_qty);
      END IF;
      batch_id := app.stock_batch_upsert(p_tenant, p_warehouse, p_product, v_r.batch_number, v_r.expiry_date, v_r.mfg_date);
      v_need := v_need - qty;
      RETURN NEXT;
    END LOOP;
    IF v_need > 0 THEN
      RAISE EXCEPTION 'batch quantities do not match' USING ERRCODE = 'OM038', DETAIL = 'batch_quantity_mismatch';
    END IF;
    RETURN;
  END IF;

  IF p_type = 'return' THEN
    v_order := app.stock_ref_order(p_tenant, p_ref_type, p_ref_id, p_channel);
    IF v_plan THEN
      FOR v_r IN SELECT * FROM app.stock_plan_left(p_tenant, p_op, p_product, p_bucket::text, false) x WHERE x.left_qty > 0 ORDER BY x.n LOOP
        EXIT WHEN v_need <= 0;
        qty := least(v_need, v_r.left_qty);
        source_batch := NULL;
        IF EXISTS (SELECT 1 FROM public.stock_batch_allocations a WHERE a.tenant_id = p_tenant AND a.reference_type = 'order'
                   AND a.reference_id = v_order AND a.product_id = p_product AND a.fulfilled_qty > 0) THEN
          SELECT a.batch_id, a.fulfilled_qty - a.returned_qty INTO v_src, v_open
          FROM public.stock_batch_allocations a JOIN public.stock_batches s ON s.tenant_id = a.tenant_id AND s.id = a.batch_id
          WHERE a.tenant_id = p_tenant AND a.reference_type = 'order' AND a.reference_id = v_order AND a.product_id = p_product
            AND pg_catalog.lower(s.batch_number) = pg_catalog.lower(v_r.batch_number) AND s.expiry_date = v_r.expiry_date
          ORDER BY a.fulfilled_qty - a.returned_qty DESC LIMIT 1;
          IF NOT FOUND OR v_open < qty THEN
            RAISE EXCEPTION 'this batch was not shipped on the order' USING ERRCODE = 'OM038', DETAIL = 'batch_not_in_order';
          END IF;
          source_batch := v_src;
        END IF;
        batch_id := app.stock_batch_upsert(p_tenant, p_warehouse, p_product, v_r.batch_number, v_r.expiry_date, v_r.mfg_date);
        v_need := v_need - qty;
        RETURN NEXT;
      END LOOP;
      IF v_need > 0 THEN
        RAISE EXCEPTION 'batch quantities do not match' USING ERRCODE = 'OM038', DETAIL = 'batch_quantity_mismatch';
      END IF;
      RETURN;
    END IF;
    -- Goods in hand going back on sale: staff read the batch off the pack.
    IF p_bucket = 'available' AND (v_op.op_type = 'return' OR v_op.request ? 'shipment_id') THEN
      RAISE EXCEPTION 'batch number and expiry date required' USING ERRCODE = 'OM037', DETAIL = 'batch_required';
    END IF;
    -- Otherwise the batches the order shipped, shortest shelf life first, so a return never looks fresher than it can be.
    FOR v_r IN
      SELECT a.batch_id, a.fulfilled_qty - a.returned_qty AS open_qty, s.batch_number, s.expiry_date, s.mfg_date
      FROM public.stock_batch_allocations a JOIN public.stock_batches s ON s.tenant_id = a.tenant_id AND s.id = a.batch_id
      WHERE a.tenant_id = p_tenant AND a.reference_type = 'order' AND a.reference_id = v_order AND a.product_id = p_product
        AND a.fulfilled_qty > a.returned_qty
      ORDER BY s.expiry_date, s.id
    LOOP
      EXIT WHEN v_need <= 0;
      batch_id := app.stock_batch_upsert(p_tenant, p_warehouse, p_product, v_r.batch_number, v_r.expiry_date, v_r.mfg_date);
      source_batch := v_r.batch_id;
      qty := least(v_need, v_r.open_qty);
      v_need := v_need - qty;
      RETURN NEXT;
    END LOOP;
    IF v_need > 0 THEN
      RAISE EXCEPTION 'batch number and expiry date required' USING ERRCODE = 'OM037', DETAIL = 'batch_required';
    END IF;
    RETURN;
  END IF;

  -- New stock: opening, receipt, adjustment, purchase receipt.
  IF NOT v_plan THEN
    RAISE EXCEPTION 'batch number and expiry date required' USING ERRCODE = 'OM037', DETAIL = 'batch_required';
  END IF;
  FOR v_r IN SELECT * FROM app.stock_plan_left(p_tenant, p_op, p_product, p_bucket::text, false) x WHERE x.left_qty > 0 ORDER BY x.n LOOP
    EXIT WHEN v_need <= 0;
    batch_id := app.stock_batch_upsert(p_tenant, p_warehouse, p_product, v_r.batch_number, v_r.expiry_date, v_r.mfg_date);
    qty := least(v_need, v_r.left_qty);
    v_need := v_need - qty;
    RETURN NEXT;
  END LOOP;
  IF v_need > 0 THEN
    RAISE EXCEPTION 'batch quantities do not match' USING ERRCODE = 'OM038', DETAIL = 'batch_quantity_mismatch';
  END IF;
END;
$$;

CREATE FUNCTION app.stock_post_row(p_tenant uuid, p_op uuid, p_ledger_key text, p_warehouse uuid, p_product uuid, p_batch uuid, p_bucket public.stock_bucket,
                                   p_delta numeric, p_movement_type text, p_reason text, p_notes text, p_reference_type text, p_reference_id text,
                                   p_channel text, p_transfer uuid)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  -- balance_after is computed by the stock_ledger_apply trigger from the locked snapshot row.
  INSERT INTO public.stock_ledger (
    tenant_id, warehouse_id, product_id, batch_id, bucket, quantity_delta, balance_after, movement_type,
    reason, notes, reference_type, reference_id, channel, idempotency_key, movement_group_id, transfer_id
  ) VALUES (
    p_tenant, p_warehouse, p_product, p_batch, p_bucket, p_delta, 0, p_movement_type,
    nullif(pg_catalog.btrim(p_reason), ''), nullif(pg_catalog.btrim(p_notes), ''),
    p_reference_type, p_reference_id, p_channel, p_ledger_key, p_op, p_transfer
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION app.stock_post_leg(p_tenant uuid, p_op uuid, p_key text, p_leg integer, p_warehouse uuid, p_product uuid, p_bucket public.stock_bucket,
  p_delta numeric, p_movement_type text, p_reason text, p_notes text, p_reference_type text DEFAULT NULL, p_reference_id text DEFAULT NULL,
  p_channel text DEFAULT NULL, p_transfer uuid DEFAULT NULL)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_key text := 'op:' || p_key || ':' || p_leg::text;
  v_first uuid;
  v_id uuid;
  v_n integer := 0;
  v_r record;
  v_ref uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.products p WHERE p.tenant_id = p_tenant AND p.id = p_product AND p.track_expiry) THEN
    RETURN app.stock_post_row(p_tenant, p_op, v_key, p_warehouse, p_product, NULL, p_bucket, p_delta, p_movement_type, p_reason, p_notes,
                              p_reference_type, p_reference_id, p_channel, p_transfer);
  END IF;

  -- Balance row first, then batches: the same order everywhere, so two movements never wait on each other.
  PERFORM app.stock_lock_balances(p_tenant, p_product, ARRAY[p_warehouse]);
  FOR v_r IN
    SELECT * FROM app.stock_split_batches(p_tenant, p_op, p_warehouse, p_product, p_bucket, p_delta, p_movement_type,
                                          p_reference_type, p_reference_id, p_channel, p_transfer)
  LOOP
    v_n := v_n + 1;
    v_id := app.stock_post_row(p_tenant, p_op, v_key || CASE WHEN v_n = 1 THEN '' ELSE '.b' || v_n::text END, p_warehouse, p_product, v_r.batch_id,
                               p_bucket, pg_catalog.sign(p_delta) * v_r.qty, p_movement_type, p_reason, p_notes,
                               p_reference_type, p_reference_id, p_channel, p_transfer);
    v_first := coalesce(v_first, v_id);

    IF p_movement_type = 'return' THEN
      IF v_r.source_batch IS NOT NULL THEN
        v_ref := app.stock_ref_order(p_tenant, p_reference_type, p_reference_id, p_channel);
        UPDATE public.stock_batch_allocations a SET returned_qty = a.returned_qty + v_r.qty
        WHERE a.tenant_id = p_tenant AND a.reference_type = 'order' AND a.reference_id = v_ref AND a.batch_id = v_r.source_batch;
      END IF;
    ELSIF p_reference_type IN ('order', 'quotation') AND (p_bucket = 'reserved' OR p_movement_type = 'sale') THEN
      INSERT INTO public.stock_batch_allocations (tenant_id, reference_type, reference_id, warehouse_id, product_id, batch_id)
      VALUES (p_tenant, p_reference_type, p_reference_id::uuid, p_warehouse, p_product, v_r.batch_id)
      ON CONFLICT (tenant_id, reference_type, reference_id, batch_id) DO NOTHING;
      UPDATE public.stock_batch_allocations a SET
        reserved_qty = a.reserved_qty + CASE WHEN p_bucket = 'reserved' THEN pg_catalog.sign(p_delta) * v_r.qty ELSE 0 END,
        fulfilled_qty = a.fulfilled_qty + CASE p_movement_type WHEN 'sale' THEN v_r.qty WHEN 'sale_reversal' THEN -v_r.qty ELSE 0 END
      WHERE a.tenant_id = p_tenant AND a.reference_type = p_reference_type AND a.reference_id = p_reference_id::uuid AND a.batch_id = v_r.batch_id;
    END IF;
  END LOOP;
  RETURN v_first;
END;
$$;

-- ===========================================================================
-- D. Batch input on stock-in paths
-- ===========================================================================
-- Each of these gains a trailing p_batches jsonb DEFAULT NULL. The old signature is dropped so calls stay unambiguous.
DO $$
DECLARE
  f text;
  v_def text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'app.rpc_stock_adjust(uuid, uuid, stock_bucket, numeric, text, text, text, text)',
    'app.rpc_stock_move_bucket(uuid, uuid, stock_bucket, stock_bucket, numeric, text, text, text)',
    'app.rpc_stock_transfer_dispatch(uuid, uuid, uuid, numeric, text, text)',
    'app.rpc_stock_transfer_receive(uuid, numeric, numeric, text, text)',
    'app.rpc_stock_return(uuid, uuid, numeric, text, text, text, text, text, text, text)'] LOOP
    v_def := replace(pg_get_functiondef(f::regprocedure), E'\r\n', E'\n');
    IF (length(v_def) - length(replace(v_def, 'p_idempotency_key text)', ''))) / length('p_idempotency_key text)') <> 1 THEN
      RAISE EXCEPTION 'unexpected signature of %', f;
    END IF;
    EXECUTE 'DROP FUNCTION ' || f;
    v_def := replace(v_def, 'p_idempotency_key text)', 'p_idempotency_key text, p_batches jsonb DEFAULT NULL)');
    EXECUTE regexp_replace(v_def, E'\nDECLARE\n', E'\nDECLARE\n  v_batches jsonb;\n');
  END LOOP;
END $$;

SELECT app.p36_patch('app.rpc_stock_adjust(uuid, uuid, stock_bucket, numeric, text, text, text, text, jsonb)'::regprocedure,
  'v_qty := app.stock_check_qty(p_quantity_delta, true);',
  E'v_qty := app.stock_check_qty(p_quantity_delta, true);\n  v_batches := app.stock_norm_batches(v_tenant, p_batches, p_product_id, p_bucket::text);');
SELECT app.p36_patch('app.rpc_stock_adjust(uuid, uuid, stock_bucket, numeric, text, text, text, text, jsonb)'::regprocedure,
  '''movement_type'', p_movement_type),', '''movement_type'', p_movement_type) || app.stock_batches_key(v_batches),');
SELECT app.p36_patch('app.rpc_stock_adjust(uuid, uuid, stock_bucket, numeric, text, text, text, text, jsonb)'::regprocedure,
  'p_bucket, v_qty, p_movement_type, p_reason, p_notes);',
  E'p_bucket, v_qty, p_movement_type, p_reason, p_notes);\n  PERFORM app.stock_assert_plan_used(v_tenant, v_op.op_id);');

SELECT app.p36_patch('app.rpc_stock_move_bucket(uuid, uuid, stock_bucket, stock_bucket, numeric, text, text, text, jsonb)'::regprocedure,
  'v_qty := app.stock_check_qty(p_quantity, false);',
  E'v_qty := app.stock_check_qty(p_quantity, false);\n  v_batches := app.stock_norm_batches(v_tenant, p_batches, p_product_id, ''available'');');
SELECT app.p36_patch('app.rpc_stock_move_bucket(uuid, uuid, stock_bucket, stock_bucket, numeric, text, text, text, jsonb)'::regprocedure,
  '''quantity'', v_qty::numeric(14, 4)::text),', '''quantity'', v_qty::numeric(14, 4)::text) || app.stock_batches_key(v_batches),');
SELECT app.p36_patch('app.rpc_stock_move_bucket(uuid, uuid, stock_bucket, stock_bucket, numeric, text, text, text, jsonb)'::regprocedure,
  'p_to_bucket, v_qty, ''bucket_move'', p_reason, p_notes);',
  E'p_to_bucket, v_qty, ''bucket_move'', p_reason, p_notes);\n  PERFORM app.stock_assert_plan_used(v_tenant, v_op.op_id);');

SELECT app.p36_patch('app.rpc_stock_transfer_dispatch(uuid, uuid, uuid, numeric, text, text, jsonb)'::regprocedure,
  'v_qty := app.stock_check_qty(p_quantity, false);',
  E'v_qty := app.stock_check_qty(p_quantity, false);\n  v_batches := app.stock_norm_batches(v_tenant, p_batches, p_product_id, ''available'');');
SELECT app.p36_patch('app.rpc_stock_transfer_dispatch(uuid, uuid, uuid, numeric, text, text, jsonb)'::regprocedure,
  '''quantity'', v_qty::numeric(14, 4)::text),', '''quantity'', v_qty::numeric(14, 4)::text) || app.stock_batches_key(v_batches),');
SELECT app.p36_patch('app.rpc_stock_transfer_dispatch(uuid, uuid, uuid, numeric, text, text, jsonb)'::regprocedure,
  'RETURN QUERY SELECT v_op.op_id, v_transfer, false;',
  E'PERFORM app.stock_assert_plan_used(v_tenant, v_op.op_id);\n  RETURN QUERY SELECT v_op.op_id, v_transfer, false;');

SELECT app.p36_patch('app.rpc_stock_transfer_receive(uuid, numeric, numeric, text, text, jsonb)'::regprocedure,
  'SELECT * INTO v_op FROM app.stock_begin_op(',
  E'IF p_batches IS NOT NULL THEN\n    v_batches := app.stock_norm_batches(v_tenant, p_batches,\n      (SELECT t.product_id FROM public.stock_transfers t WHERE t.tenant_id = v_tenant AND t.id = p_transfer_id), NULL);\n  END IF;\n  SELECT * INTO v_op FROM app.stock_begin_op(');
SELECT app.p36_patch('app.rpc_stock_transfer_receive(uuid, numeric, numeric, text, text, jsonb)'::regprocedure,
  '''lost_quantity'', v_lost::numeric(14, 4)::text),', '''lost_quantity'', v_lost::numeric(14, 4)::text) || app.stock_batches_key(v_batches),');
SELECT app.p36_patch('app.rpc_stock_transfer_receive(uuid, numeric, numeric, text, text, jsonb)'::regprocedure,
  'RETURN QUERY SELECT v_op.op_id, v_t.id, false;',
  E'PERFORM app.stock_assert_plan_used(v_tenant, v_op.op_id);\n  RETURN QUERY SELECT v_op.op_id, v_t.id, false;');

-- A combo comes back as components, so its batches name their component product.
SELECT app.p36_patch('app.rpc_stock_return(uuid, uuid, numeric, text, text, text, text, text, text, text, jsonb)'::regprocedure,
  'SELECT * INTO v_op FROM app.stock_begin_op(',
  E'v_batches := app.stock_norm_batches(v_tenant, p_batches,\n    (SELECT pr.id FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.id = p_product_id AND NOT pr.is_bundle), v_bucket::text);\n  SELECT * INTO v_op FROM app.stock_begin_op(');
SELECT app.p36_patch('app.rpc_stock_return(uuid, uuid, numeric, text, text, text, text, text, text, text, jsonb)'::regprocedure,
  '''channel'', p_channel),', '''channel'', p_channel) || app.stock_batches_key(v_batches),');
SELECT app.p36_patch('app.rpc_stock_return(uuid, uuid, numeric, text, text, text, text, text, text, text, jsonb)'::regprocedure,
  'RETURN QUERY SELECT v_op.op_id, NULL::uuid, false;',
  'PERFORM app.stock_assert_plan_used(v_tenant, v_op.op_id); RETURN QUERY SELECT v_op.op_id, NULL::uuid, false;', 2);

-- Goods receipt: each line may list its batches; their quantities add up to the line quantity.
SELECT app.p36_patch('app.rpc_po_receive(uuid, jsonb, uuid, text, text, text)'::regprocedure,
  E'  v_lines jsonb;\nBEGIN', E'  v_lines jsonb;\n  v_batches jsonb;\nBEGIN');
SELECT app.p36_patch('app.rpc_po_receive(uuid, jsonb, uuid, text, text, text)'::regprocedure,
  'SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, ''po_receive'', p_key,',
  E'SELECT jsonb_agg(b.value || jsonb_build_object(''product_id'', i.product_id) ORDER BY e.n, b.n) INTO v_batches\n'
  '  FROM jsonb_array_elements(p_lines) WITH ORDINALITY e(value, n)\n'
  '  JOIN public.purchase_order_items i ON i.tenant_id = v_tenant AND i.purchase_order_id = p_po_id AND i.id = (e.value->>''item_id'')::uuid\n'
  '  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(e.value->''batches'') = ''array'' THEN e.value->''batches'' ELSE ''[]''::jsonb END) WITH ORDINALITY b(value, n);\n'
  '  v_batches := app.stock_norm_batches(v_tenant, v_batches, NULL, ''available'');\n'
  '  SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, ''po_receive'', p_key,');
SELECT app.p36_patch('app.rpc_po_receive(uuid, jsonb, uuid, text, text, text)'::regprocedure,
  '''lines'', p_lines), NULL, p_notes);', '''lines'', p_lines) || app.stock_batches_key(v_batches), NULL, p_notes);');
SELECT app.p36_patch('app.rpc_po_receive(uuid, jsonb, uuid, text, text, text)'::regprocedure,
  '-- Value of what has arrived so far,', E'PERFORM app.stock_assert_plan_used(v_tenant, v_op.op_id);\n  -- Value of what has arrived so far,');

-- RTO: p.batches = [{product_id, bucket, batch_id | batch_number + expiry_date, quantity}].
SELECT app.p36_patch('app.rpc_rto_receive(jsonb, text)'::regprocedure,
  'jsonb_build_object(''shipment_id'', v_s.id, ''available'', v_avail, ''damaged'', v_damaged), v_reason, NULL);',
  E'jsonb_build_object(''shipment_id'', v_s.id, ''available'', v_avail, ''damaged'', v_damaged)\n        || app.stock_batches_key(app.stock_norm_batches(v_tenant, p->''batches'', NULL, NULL)), v_reason, NULL);');
SELECT app.p36_patch('app.rpc_rto_receive(jsonb, text)'::regprocedure,
  E'''damaged'', v_damaged) a;\n    END IF;', E'''damaged'', v_damaged) a;\n    END IF;\n    PERFORM app.stock_assert_plan_used(v_tenant, v_op_id);');

-- CSV: batch_number, expiry_date and mfg_date beside stock_qty. One row per SKU, location and batch.
-- A new SKU whose first row names a batch is created with expiry tracking on.
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure, '  v_batch_kind text;',
  E'  v_batch_kind text;\n  v_bno text;\n  v_bexp date;\n  v_bmfg date;\n  v_tracks boolean;\n  v_new_tracked text[] := ''{}'';');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  E'    -- Warehouse (resolved for every row so blank and explicit default codes are one pair).',
  E'    v_bno := nullif(pg_catalog.btrim(v_r->>''batch_number''), '''');\n'
  '    BEGIN\n'
  '      v_bexp := nullif(v_r->>''expiry_date'', '''')::date;\n'
  '      v_bmfg := nullif(v_r->>''mfg_date'', '''')::date;\n'
  '    EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN\n'
  '      RAISE EXCEPTION ''invalid batch date'' USING ERRCODE = ''22023'', DETAIL = ''expiry_date'';\n'
  '    END;\n'
  '    -- Warehouse (resolved for every row so blank and explicit default codes are one pair).');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  'IF (v_sku || ''|'' || coalesce(v_wh_id::text, v_wh_code, '''')) = ANY (v_pairs) THEN',
  'IF (v_sku || ''|'' || coalesce(v_wh_id::text, v_wh_code, '''') || coalesce(''|'' || pg_catalog.lower(v_bno) || ''|'' || v_bexp::text, '''')) = ANY (v_pairs) THEN');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  'v_pairs := v_pairs || (v_sku || ''|'' || coalesce(v_wh_id::text, v_wh_code, ''''));',
  'v_pairs := v_pairs || (v_sku || ''|'' || coalesce(v_wh_id::text, v_wh_code, '''') || coalesce(''|'' || pg_catalog.lower(v_bno) || ''|'' || v_bexp::text, ''''));');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  'SELECT p.id, p.is_bundle, p.track_inventory INTO v_prod', 'SELECT p.id, p.is_bundle, p.track_inventory, p.track_expiry INTO v_prod');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  E'    IF pg_catalog.jsonb_array_length(v_errors) > 0 THEN\n      v_action := ''error'';',
  E'    v_tracks := CASE WHEN v_found THEN v_prod.track_expiry\n'
  '                     WHEN v_sku = ANY (v_new_skus) THEN v_sku = ANY (v_new_tracked)\n'
  '                     ELSE v_bno IS NOT NULL AND v_bundle IS NULL END;\n'
  '    IF (v_bno IS NULL) <> (v_bexp IS NULL) OR (v_bmfg IS NOT NULL AND v_bno IS NULL) THEN\n'
  '      v_errors := v_errors || pg_catalog.jsonb_build_object(''field'', CASE WHEN v_bno IS NULL THEN ''batch_number'' ELSE ''expiry_date'' END, ''code'', ''batch_incomplete'');\n'
  '    ELSIF v_bno IS NOT NULL AND NOT v_tracks THEN\n'
  '      v_errors := v_errors || pg_catalog.jsonb_build_object(''field'', ''batch_number'', ''code'', ''expiry_not_tracked'');\n'
  '    ELSIF v_bno IS NOT NULL AND v_qty IS NULL THEN\n'
  '      v_errors := v_errors || pg_catalog.jsonb_build_object(''field'', ''stock_qty'', ''code'', ''batch_needs_stock'');\n'
  '    ELSIF v_bno IS NULL AND v_tracks AND v_qty IS NOT NULL THEN\n'
  '      v_errors := v_errors || pg_catalog.jsonb_build_object(''field'', ''batch_number'', ''code'', ''batch_required'');\n'
  '    ELSIF v_bmfg > v_bexp THEN\n'
  '      v_errors := v_errors || pg_catalog.jsonb_build_object(''field'', ''mfg_date'', ''code'', ''mfg_after_expiry'');\n'
  '    ELSIF v_bmfg IS NOT NULL AND v_found AND EXISTS (\n'
  '        SELECT 1 FROM public.stock_batches s WHERE s.tenant_id = v_tenant AND s.warehouse_id = v_wh_id AND s.product_id = v_prod.id\n'
  '          AND pg_catalog.lower(s.batch_number) = pg_catalog.lower(v_bno) AND s.expiry_date = v_bexp AND s.mfg_date <> v_bmfg) THEN\n'
  '      v_errors := v_errors || pg_catalog.jsonb_build_object(''field'', ''mfg_date'', ''code'', ''mfg_date_mismatch'');\n'
  '    END IF;\n'
  '    IF pg_catalog.jsonb_array_length(v_errors) > 0 THEN\n'
  '      v_action := ''error'';');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  '      v_new_skus := v_new_skus || v_sku;',
  E'      v_new_skus := v_new_skus || v_sku;\n      IF v_tracks THEN\n        v_new_tracked := v_new_tracked || v_sku;\n      END IF;');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  '''stock_qty'', CASE WHEN v_qty IS NOT NULL THEN v_qty::numeric(14, 4)::text END,',
  '''stock_qty'', CASE WHEN v_qty IS NOT NULL THEN v_qty::numeric(14, 4)::text END, ''batch_number'', v_bno, ''expiry_date'', v_bexp,');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  E'      is_bundle, track_inventory\n    ) VALUES (', E'      is_bundle, track_inventory, track_expiry\n    ) VALUES (');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  E'(v_r->>''weight_kg'')::numeric, false, true\n    )', E'(v_r->>''weight_kg'')::numeric, false, true, nullif(pg_catalog.btrim(v_r->>''batch_number''), '''') IS NOT NULL\n    )');
SELECT app.p36_patch('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  'p_key || '':r'' || (v_e->''res''->>''row''));',
  E'p_key || '':r'' || (v_e->''res''->>''row''),\n'
  '      CASE WHEN v_e->''res''->>''batch_number'' IS NOT NULL THEN pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(\n'
  '        ''batch_number'', v_e->''res''->>''batch_number'', ''expiry_date'', v_e->''res''->>''expiry_date'',\n'
  '        ''mfg_date'', nullif(v_e->''in''->>''mfg_date'', ''''), ''quantity'', v_e->''res''->>''stock_qty'')) END);');

-- ===========================================================================
-- E. Orders whose reserved batch expired
-- ===========================================================================
-- Gives the held units back and reserves unexpired batches instead, first expiry first. For an order a marketplace already
-- marked shipped, the units are booked out as sold. Fails as a whole when there is not enough unexpired stock.
CREATE FUNCTION app.rpc_order_reallocate_batches(p_order_id uuid, p_expected_updated_at timestamptz, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('order_id', p_order_id);
  v_prior jsonb;
  v_o record;
  v_op record;
  v_shipped boolean;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'order_reallocate', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT o.id, o.status, o.updated_at INTO v_o FROM public.orders o
  WHERE o.tenant_id = v_tenant AND o.id = p_order_id AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  PERFORM app.assert_fresh(v_o.updated_at, p_expected_updated_at);
  v_shipped := v_o.status IN ('shipped', 'delivered');
  IF v_o.status NOT IN ('pending', 'confirmed', 'packed', 'shipped', 'delivered') OR NOT EXISTS (
       SELECT 1 FROM public.stock_batch_allocations a
       WHERE a.tenant_id = v_tenant AND a.reference_type = 'order' AND a.reference_id = v_o.id AND a.reserved_qty > 0) THEN
    RAISE EXCEPTION 'order holds no batches' USING ERRCODE = 'OM043', DETAIL = 'no_reserved_batches';
  END IF;
  SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'order_release', p_key || ':rel', v_request, 'batch reallocation', NULL);
  PERFORM app.order_stock_apply(v_tenant, v_o.id, 'release', v_op.op_id, p_key || ':rel', 0);
  SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, CASE WHEN v_shipped THEN 'order_fulfil' ELSE 'order_reserve' END, p_key || ':res', v_request, 'batch reallocation', NULL);
  PERFORM app.order_stock_apply(v_tenant, v_o.id, CASE WHEN v_shipped THEN 'fulfil' ELSE 'reserve' END, v_op.op_id, p_key || ':res', 0);
  -- Everything on the order is held (or booked out) now.
  UPDATE public.orders o SET stock_short = false WHERE o.tenant_id = v_tenant AND o.id = v_o.id;
  v_result := jsonb_build_object('order_id', v_o.id, 'status', v_o.status);
  PERFORM app.doc_commit(v_tenant, 'order_reallocate', p_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- ===========================================================================
-- F. Expiry alerts
-- ===========================================================================
SELECT app.p36_patch('app.notify_event_valid(text)'::regprocedure,
  '''inventory.low_stock'',', '''inventory.low_stock'', ''inventory.expiring_soon'', ''inventory.expired'',');
SELECT app.p36_patch('app.notify_event_roles(text)'::regprocedure,
  '''return.created'', ''inventory.low_stock'')', '''return.created'', ''inventory.low_stock'', ''inventory.expiring_soon'', ''inventory.expired'')');
SELECT app.p36_patch('app.notify_list_link(text, text)'::regprocedure,
  'WHEN ''inventory.low_stock'' THEN ''/inventory?lowStockOnly=1''',
  E'WHEN ''inventory.low_stock'' THEN ''/inventory?lowStockOnly=1''\n    WHEN ''inventory.expiring_soon'' THEN ''/inventory?expiry=expiring_soon''\n    WHEN ''inventory.expired'' THEN ''/inventory?expiry=expired''');

-- An expiry moves no stock, so nothing else would tell the sales channels that the sellable quantity dropped.
CREATE FUNCTION app.expiry_push(p_tenant uuid, p_products uuid[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_r record;
  v_n integer := 0;
BEGIN
  IF NOT app.sync_runner_scope(p_tenant) THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  FOR v_r IN
    SELECT l.id, l.channel_connection_id
    FROM public.channel_listings l
    JOIN public.sku_mappings m ON m.id = l.sku_mapping_id AND m.tenant_id = l.tenant_id
    JOIN public.channel_connections c ON c.id = l.channel_connection_id AND c.tenant_id = l.tenant_id
    WHERE l.tenant_id = p_tenant AND l.status = 'live' AND c.status IN ('connected', 'sandbox')
      AND c.inventory_sync_enabled AND m.inventory_sync_enabled
      AND (l.product_id = ANY (p_products) OR EXISTS (
        SELECT 1 FROM public.product_bundle_items b
        WHERE b.tenant_id = p_tenant AND b.bundle_product_id = l.product_id AND b.component_product_id = ANY (p_products)))
    ORDER BY l.id
  LOOP
    PERFORM app.sync_enqueue_inventory(p_tenant, v_r.id, v_r.channel_connection_id, 'stock_expired');
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

CREATE FUNCTION app.expiry_scan_tenant(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_today date := app.tenant_today(p_tenant);
  v_last date;
  v_event text;
  v_expired boolean;
  v_found record;
  v_r record;
  v_products uuid[] := '{}';
  v_raised integer := 0;
  v_pushed integer := 0;
BEGIN
  SELECT s.last_scan_on INTO v_last FROM public.expiry_scan_state s WHERE s.tenant_id = p_tenant FOR UPDATE;

  -- Everything below updates alerts and batches. Movements lock the balance first, so the scan does too, in product order.
  PERFORM 1 FROM public.stock_balances b
  WHERE b.tenant_id = p_tenant AND EXISTS (
    SELECT 1 FROM public.stock_batches s JOIN public.products p ON p.tenant_id = s.tenant_id AND p.id = s.product_id AND p.deleted_at IS NULL
    WHERE s.tenant_id = b.tenant_id AND s.warehouse_id = b.warehouse_id AND s.product_id = b.product_id AND s.available_qty + s.reserved_qty > 0
      AND s.expiry_date <= v_today + p.expiry_warning_days
      AND (s.expired_notified_at IS NULL OR v_last IS NULL OR s.expiry_date >= v_last))
  ORDER BY b.product_id, b.warehouse_id
  FOR UPDATE;

  -- Batches that went out of date since the last scan (last scan day = still good that day).
  FOR v_r IN
    SELECT DISTINCT s.warehouse_id, s.product_id FROM public.stock_batches s
    JOIN public.products p ON p.tenant_id = s.tenant_id AND p.id = s.product_id AND p.deleted_at IS NULL
    WHERE s.tenant_id = p_tenant AND s.available_qty > 0 AND s.expiry_date < v_today AND (v_last IS NULL OR s.expiry_date >= v_last)
    ORDER BY s.product_id, s.warehouse_id
  LOOP
    PERFORM app.stock_eval_alert(p_tenant, v_r.warehouse_id, v_r.product_id);
    v_products := v_products || v_r.product_id;
  END LOOP;
  IF cardinality(v_products) > 0 THEN
    v_pushed := app.expiry_push(p_tenant, v_products);
  END IF;

  FOREACH v_event IN ARRAY ARRAY['inventory.expired', 'inventory.expiring_soon'] LOOP
    v_expired := v_event = 'inventory.expired';
    WITH due AS (
      SELECT s.id, p.sku, s.batch_number, s.expiry_date
      FROM public.stock_batches s JOIN public.products p ON p.tenant_id = s.tenant_id AND p.id = s.product_id AND p.deleted_at IS NULL
      WHERE s.tenant_id = p_tenant AND s.available_qty + s.reserved_qty > 0
        AND CASE WHEN v_expired THEN s.expiry_date < v_today AND s.expired_notified_at IS NULL
                 ELSE s.expiry_date >= v_today AND s.expiry_date <= v_today + p.expiry_warning_days AND s.expiring_notified_at IS NULL END
    ), marked AS (
      UPDATE public.stock_batches s SET
        expired_notified_at = CASE WHEN v_expired THEN pg_catalog.now() ELSE s.expired_notified_at END,
        expiring_notified_at = CASE WHEN v_expired THEN s.expiring_notified_at ELSE pg_catalog.now() END
      FROM due WHERE s.tenant_id = p_tenant AND s.id = due.id
      RETURNING s.id
    )
    SELECT count(*)::integer AS n, (SELECT count(*) FROM marked) AS marked,
           (SELECT jsonb_agg(jsonb_build_object('sku', x.sku, 'batch', x.batch_number, 'expiry_date', x.expiry_date))
            FROM (SELECT d.sku, d.batch_number, d.expiry_date FROM due d ORDER BY d.expiry_date, d.sku, d.batch_number LIMIT 5) x) AS top
      INTO v_found FROM due;
    IF v_found.n > 0 AND app.notify_emit(p_tenant, v_event, NULL, NULL, NULL, NULL, v_event || ':' || v_today::text,
         v_found.n || CASE WHEN v_found.n = 1 THEN ' batch' ELSE ' batches' END || CASE WHEN v_expired THEN ' expired: do not sell' ELSE ' close to expiry' END,
         pg_catalog.left((SELECT pg_catalog.string_agg((t->>'sku') || ' (batch ' || (t->>'batch') || ', ' || (t->>'expiry_date') || ')', ', ') FROM jsonb_array_elements(v_found.top) t)
           || CASE WHEN v_found.n > 5 THEN ' and ' || (v_found.n - 5) || ' more' ELSE '' END, 480),
         app.notify_list_link(v_event, NULL), jsonb_build_object('count', v_found.n, 'batches', v_found.top), '{}'::uuid[]) IS NOT NULL THEN
      v_raised := v_raised + 1;
    END IF;
  END LOOP;

  INSERT INTO public.expiry_scan_state AS s (tenant_id, last_scan_on, last_scan_at) VALUES (p_tenant, v_today, pg_catalog.now())
  ON CONFLICT (tenant_id) DO UPDATE SET last_scan_on = EXCLUDED.last_scan_on, last_scan_at = EXCLUDED.last_scan_at;
  RETURN jsonb_build_object('raised', v_raised, 'pushed', v_pushed);
END;
$$;

-- Cron: every workspace with batches, once per day of its own calendar, soon after its midnight.
CREATE FUNCTION app.expiry_scan_due(p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
  v_scanned integer := 0;
  v_raised integer := 0;
  v_failed integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid scan limit' USING ERRCODE = '22023', DETAIL = 'limit';
  END IF;
  FOR v_t IN
    SELECT t.id FROM public.tenants t LEFT JOIN public.expiry_scan_state s ON s.tenant_id = t.id
    WHERE t.suspended_at IS NULL
      AND EXISTS (SELECT 1 FROM public.stock_batches b WHERE b.tenant_id = t.id AND b.available_qty + b.reserved_qty > 0)
      AND (s.last_scan_on IS NULL OR s.last_scan_on < app.tenant_today(t.id))
      -- A workspace that failed is tried again after an hour, behind the others.
      AND coalesce(s.last_scan_at, '-infinity') < pg_catalog.now() - interval '1 hour'
    ORDER BY s.last_scan_at NULLS FIRST, t.id LIMIT p_limit
  LOOP
    CONTINUE WHEN NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('expiry_scan:' || v_t.id::text, 0));
    BEGIN
      v_raised := v_raised + (app.expiry_scan_tenant(v_t.id)->>'raised')::integer;
      v_scanned := v_scanned + 1;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'expiry scan failed for tenant %: %', v_t.id, SQLSTATE;
      v_failed := v_failed + 1;
      INSERT INTO public.expiry_scan_state AS s (tenant_id, last_scan_on, last_scan_at) VALUES (v_t.id, DATE '2000-01-01', pg_catalog.now())
      ON CONFLICT (tenant_id) DO UPDATE SET last_scan_at = EXCLUDED.last_scan_at;
    END;
  END LOOP;
  RETURN jsonb_build_object('scanned', v_scanned, 'raised', v_raised, 'failed', v_failed);
END;
$$;

-- ===========================================================================
-- G. Buying list
-- ===========================================================================
-- One row per product and location that may need buying: the facts, exact decimals as text. The suggestion is computed in
-- lib/inventory/buying-list.ts. Prices and costs are NULL unless the caller is an admin or operations manager.
CREATE FUNCTION app.buying_list_facts(p_warehouse uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text := coalesce(app.current_role(), '');
  v_cost boolean := v_role IN ('tenant_admin', 'operations_manager');
  v_default uuid;
  v_today date := app.tenant_today(v_tenant);
  v_out jsonb;
BEGIN
  IF v_role NOT IN ('tenant_admin', 'operations_manager', 'warehouse_staff') THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  -- Orders without a location, and products never stocked anywhere, are bought for the first location.
  SELECT w.id INTO v_default FROM public.warehouses w WHERE w.tenant_id = v_tenant ORDER BY w.created_at, w.code LIMIT 1;

  WITH demand AS (
    SELECT coalesce(o.warehouse_id, v_default) AS warehouse_id, c.product_id,
           sum(pg_catalog.round((i.quantity - i.fulfilled_qty) * c.factor, 4)) AS demand,
           coalesce(sum(pg_catalog.round((i.quantity - i.fulfilled_qty) * c.factor, 4)) FILTER (WHERE c.component_id IS NOT NULL), 0) AS combo,
           sum(pg_catalog.round(i.reserved_qty * c.factor, 4)) AS reserved,
           count(DISTINCT o.id) AS orders
    FROM public.orders o
    JOIN public.order_items i ON i.tenant_id = o.tenant_id AND i.order_id = o.id AND i.quantity > i.fulfilled_qty
    CROSS JOIN LATERAL app.order_line_components(v_tenant, i.id) c
    WHERE o.tenant_id = v_tenant AND o.deleted_at IS NULL AND o.status IN ('pending', 'confirmed', 'packed')
    GROUP BY 1, 2
  ), stale AS (
    -- Held for an order, but in a batch that can no longer ship.
    SELECT a.warehouse_id, a.product_id, sum(a.reserved_qty) AS qty
    FROM public.stock_batch_allocations a JOIN public.stock_batches s ON s.tenant_id = a.tenant_id AND s.id = a.batch_id
    JOIN public.orders o ON o.tenant_id = a.tenant_id AND o.id = a.reference_id AND o.status IN ('pending', 'confirmed', 'packed')
    WHERE a.tenant_id = v_tenant AND a.reference_type = 'order' AND a.reserved_qty > 0 AND s.expiry_date < v_today
    GROUP BY 1, 2
  ), po AS (
    SELECT o.warehouse_id, i.product_id,
           coalesce(sum(i.quantity_ordered - i.quantity_received) FILTER (WHERE o.status <> 'draft'), 0) AS on_order,
           coalesce(sum(i.quantity_ordered) FILTER (WHERE o.status = 'draft'), 0) AS in_draft
    FROM public.purchase_orders o JOIN public.purchase_order_items i ON i.tenant_id = o.tenant_id AND i.purchase_order_id = o.id
    WHERE o.tenant_id = v_tenant AND o.deleted_at IS NULL AND o.status IN ('draft', 'sent', 'partially_received')
    GROUP BY 1, 2
  ), spots AS (
    SELECT b.warehouse_id, b.product_id FROM public.stock_balances b WHERE b.tenant_id = v_tenant
    UNION SELECT s.warehouse_id, s.product_id FROM public.warehouse_product_settings s WHERE s.tenant_id = v_tenant
    UNION SELECT d.warehouse_id, d.product_id FROM demand d
    UNION SELECT v_default, p.id FROM public.products p WHERE p.tenant_id = v_tenant AND p.deleted_at IS NULL AND p.reorder_point > 0
      AND NOT EXISTS (SELECT 1 FROM public.stock_balances b WHERE b.tenant_id = v_tenant AND b.product_id = p.id)
  ), facts AS (
    SELECT p.id AS product_id, p.sku, p.name, p.uom, p.replenishment_mode AS mode, p.cost_price, p.track_expiry, w.id AS warehouse_id, w.code AS warehouse_code,
           coalesce(d.demand, 0) AS demand, coalesce(d.combo, 0) AS combo, coalesce(d.reserved, 0) - coalesce(e.qty, 0) AS reserved, coalesce(d.orders, 0) AS orders,
           app.stock_sellable(v_tenant, w.id, p.id) AS sellable, app.stock_expired_qty(v_tenant, w.id, p.id) AS expired,
           coalesce(po.on_order, 0) AS on_order, coalesce(po.in_draft, 0) AS in_draft,
           coalesce(ws.reorder_point, p.reorder_point, 0) AS reorder_point, ws.reorder_qty
    FROM spots x
    JOIN public.products p ON p.tenant_id = v_tenant AND p.id = x.product_id AND p.deleted_at IS NULL AND NOT p.is_bundle AND p.track_inventory
    JOIN public.warehouses w ON w.tenant_id = v_tenant AND w.id = x.warehouse_id
    LEFT JOIN demand d ON d.warehouse_id = w.id AND d.product_id = p.id
    LEFT JOIN stale e ON e.warehouse_id = w.id AND e.product_id = p.id
    LEFT JOIN po ON po.warehouse_id = w.id AND po.product_id = p.id
    LEFT JOIN public.warehouse_product_settings ws ON ws.tenant_id = v_tenant AND ws.warehouse_id = w.id AND ws.product_id = p.id
    WHERE (p_warehouse IS NULL OR w.id = p_warehouse)
      AND CASE p.replenishment_mode WHEN 'buy_when_ordered' THEN d.demand > 0 ELSE coalesce(ws.reorder_point, p.reorder_point, 0) > 0 END
  ), needed AS (
    -- Rows that cannot need buying are dropped here; the exact suggestion follows in the app.
    SELECT * FROM facts f
    WHERE CASE f.mode WHEN 'buy_when_ordered' THEN f.demand - f.reserved > f.sellable + f.on_order + f.in_draft
               ELSE f.sellable + f.on_order + f.in_draft < f.reorder_point END
    ORDER BY f.sku, f.warehouse_code LIMIT 2001
  )
  SELECT jsonb_build_object('truncated', count(*) > 2000, 'items', coalesce(jsonb_agg(jsonb_build_object(
      'product_id', n.product_id, 'sku', n.sku, 'name', n.name, 'uom', n.uom, 'mode', n.mode, 'track_expiry', n.track_expiry,
      'warehouse_id', n.warehouse_id, 'warehouse_code', n.warehouse_code,
      'demand_qty', n.demand::numeric(14, 4)::text, 'combo_demand_qty', n.combo::numeric(14, 4)::text, 'reserved_qty', n.reserved::numeric(14, 4)::text,
      'order_count', n.orders, 'available_qty', n.sellable::numeric(14, 4)::text, 'expired_qty', n.expired::numeric(14, 4)::text,
      'on_order_qty', n.on_order::numeric(14, 4)::text, 'draft_qty', n.in_draft::numeric(14, 4)::text,
      'reorder_point', n.reorder_point::numeric(14, 4)::text, 'reorder_qty', n.reorder_qty::numeric(14, 4)::text,
      'supplier_id', sup.id, 'supplier_name', sup.name, 'supplier_sku', sup.supplier_sku, 'lead_time_days', sup.lead,
      'supplier_currency', CASE WHEN v_cost THEN pg_catalog.btrim(sup.currency::text) END,
      'supplier_price', CASE WHEN v_cost THEN sup.default_price::text END,
      'unit_cost', CASE WHEN v_cost THEN n.cost_price::text END) ORDER BY n.sku, n.warehouse_code) FILTER (WHERE n.rn <= 2000), '[]'::jsonb))
    INTO v_out
  FROM (SELECT x.*, pg_catalog.row_number() OVER (ORDER BY x.sku, x.warehouse_code) AS rn FROM needed x) n
  LEFT JOIN LATERAL (
    SELECT s.id, s.name, s.currency, sp.supplier_sku, sp.default_price, coalesce(sp.lead_time_days, s.lead_time_days) AS lead
    FROM public.supplier_products sp JOIN public.suppliers s ON s.tenant_id = sp.tenant_id AND s.id = sp.supplier_id AND s.deleted_at IS NULL
    WHERE sp.tenant_id = v_tenant AND sp.product_id = n.product_id AND sp.is_preferred
    ORDER BY sp.default_price NULLS LAST, s.id LIMIT 1
  ) sup ON true;
  RETURN v_out;
END;
$$;

-- Draft purchase order from the buying list. p = {supplier_id, warehouse_id, notes, lines: [{product_id, quantity, unit_price?}]}.
-- p_on_list: the caller found every line on the current list, read under the 'buying_list' lock it holds in this transaction.
-- A replayed key returns the first order even though its lines have left the list since.
CREATE FUNCTION app.rpc_buying_list_draft_po(p jsonb, p_on_list boolean, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_prior jsonb;
  v_sup record;
  v_base text;
  v_lines jsonb;
  v_unpriced jsonb;
  v_res jsonb;
  v_status text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'buying_list_po', p_key, p);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  IF NOT coalesce(p_on_list, false) THEN
    RAISE EXCEPTION 'buying list changed since it was loaded' USING ERRCODE = 'OM041', DETAIL = 'buying_list_changed';
  END IF;
  SELECT s.id, pg_catalog.btrim(s.currency::text) AS currency INTO v_sup FROM public.suppliers s
  WHERE s.tenant_id = v_tenant AND s.id = (p->>'supplier_id')::uuid AND s.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'supplier not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_id';
  END IF;
  IF jsonb_typeof(p->'lines') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'lines required' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  v_base := pg_catalog.btrim(app.tenant_base_currency(v_tenant));
  -- Price: typed, else this supplier's price, else our own cost in the same currency, else 0 and reported back.
  SELECT coalesce(jsonb_agg(jsonb_build_object('product_id', l.value->>'product_id', 'supplier_sku', sp.supplier_sku, 'quantity', l.value->'quantity',
           'unit_price', coalesce(nullif(l.value->>'unit_price', ''), sp.default_price::text, CASE WHEN v_sup.currency = v_base THEN pr.cost_price::text END, '0'),
           'tax_rate', '0') ORDER BY l.n), '[]'::jsonb),
         coalesce(jsonb_agg(pr.sku ORDER BY l.n) FILTER (WHERE l.n <= 20 AND coalesce(nullif(l.value->>'unit_price', ''), sp.default_price::text,
           CASE WHEN v_sup.currency = v_base THEN pr.cost_price::text END) IS NULL), '[]'::jsonb)
    INTO v_lines, v_unpriced
  FROM jsonb_array_elements(p->'lines') WITH ORDINALITY l(value, n)
  LEFT JOIN public.products pr ON pr.tenant_id = v_tenant AND pr.id = (l.value->>'product_id')::uuid
  LEFT JOIN public.supplier_products sp ON sp.tenant_id = v_tenant AND sp.supplier_id = v_sup.id AND sp.product_id = pr.id;

  v_res := app.rpc_po_save(jsonb_build_object('supplier_id', v_sup.id, 'warehouse_id', p->>'warehouse_id', 'currency', v_sup.currency,
             'shipping_total', '0', 'notes', p->>'notes', 'lines', v_lines), NULL, NULL, p_key || ':po');
  SELECT po.status INTO v_status FROM public.purchase_orders po WHERE po.tenant_id = v_tenant AND po.id = (v_res->>'purchase_order_id')::uuid;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'buying list orders start as drafts' USING ERRCODE = 'OM080', DETAIL = coalesce(v_status, 'missing');
  END IF;
  v_res := (v_res - 'replayed') || jsonb_build_object('status', v_status, 'unpriced_skus', v_unpriced);
  PERFORM app.doc_commit(v_tenant, 'buying_list_po', p_key, p, v_res);
  RETURN v_res || jsonb_build_object('replayed', false);
END;
$$;

-- ===========================================================================
-- H. Stock counts
-- ===========================================================================
-- Units on the shelf. Reserving or releasing an order does not change it, so open orders never spoil a count.
CREATE FUNCTION app.stock_on_hand(p_tenant uuid, p_warehouse uuid, p_product uuid, p_batch uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT coalesce(CASE WHEN p_batch IS NULL
    THEN (SELECT b.available + b.reserved FROM public.stock_balances b
          WHERE b.tenant_id = p_tenant AND b.warehouse_id = p_warehouse AND b.product_id = p_product)
    ELSE (SELECT s.available_qty + s.reserved_qty FROM public.stock_batches s
          WHERE s.tenant_id = p_tenant AND s.warehouse_id = p_warehouse AND s.product_id = p_product AND s.id = p_batch) END, 0);
$$;

-- p = {warehouse_id, bin_id?, product_ids?, notes?}. Lines: products in the bin, the listed products, or everything on the shelf.
CREATE FUNCTION app.rpc_stock_count_create(p jsonb, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_prior jsonb;
  v_wh uuid := nullif(p->>'warehouse_id', '')::uuid;
  v_bin uuid := nullif(p->>'bin_id', '')::uuid;
  v_ids uuid[];
  v_id uuid := pg_catalog.gen_random_uuid();
  v_no text;
  v_lines integer;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_prior := app.doc_begin(v_tenant, 'stock_count_create', p_key, p);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = v_wh) THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'warehouse_id';
  END IF;
  IF v_bin IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.warehouse_bins b WHERE b.tenant_id = v_tenant AND b.warehouse_id = v_wh AND b.id = v_bin) THEN
    RAISE EXCEPTION 'bin not found' USING ERRCODE = 'OM002', DETAIL = 'bin_id';
  END IF;
  IF jsonb_typeof(p->'product_ids') = 'array' AND jsonb_array_length(p->'product_ids') > 0 THEN
    SELECT pg_catalog.array_agg(DISTINCT x::uuid) INTO v_ids FROM jsonb_array_elements_text(p->'product_ids') x;
    IF (SELECT count(*) FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.id = ANY (v_ids) AND pr.deleted_at IS NULL
          AND NOT pr.is_bundle AND pr.track_inventory) <> cardinality(v_ids) THEN
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_ids';
    END IF;
  END IF;

  v_no := app.doc_next_number(v_tenant, 'stock_count');
  INSERT INTO public.stock_count_sessions (id, tenant_id, warehouse_id, bin_id, count_number, notes, created_by)
  VALUES (v_id, v_tenant, v_wh, v_bin, v_no, nullif(pg_catalog.btrim(p->>'notes'), ''), app.current_app_user_id());

  WITH picked AS (
    SELECT pr.id, pr.track_expiry FROM public.products pr
    WHERE pr.tenant_id = v_tenant AND pr.deleted_at IS NULL AND NOT pr.is_bundle AND pr.track_inventory
      AND (v_ids IS NULL OR pr.id = ANY (v_ids))
      AND (v_bin IS NULL OR EXISTS (SELECT 1 FROM public.warehouse_product_settings ws
                                    WHERE ws.tenant_id = v_tenant AND ws.warehouse_id = v_wh AND ws.product_id = pr.id AND ws.bin_id = v_bin))
      AND (v_ids IS NOT NULL OR v_bin IS NOT NULL OR app.stock_on_hand(v_tenant, v_wh, pr.id, NULL) > 0)
  )
  INSERT INTO public.stock_count_lines (tenant_id, session_id, product_id, batch_id, expected_qty)
  SELECT v_tenant, v_id, k.id, NULL, app.stock_on_hand(v_tenant, v_wh, k.id, NULL) FROM picked k WHERE NOT k.track_expiry
  UNION ALL
  SELECT v_tenant, v_id, k.id, s.id, s.available_qty + s.reserved_qty
  FROM picked k JOIN public.stock_batches s ON s.tenant_id = v_tenant AND s.warehouse_id = v_wh AND s.product_id = k.id AND s.available_qty + s.reserved_qty > 0
  WHERE k.track_expiry
  LIMIT 2001;
  GET DIAGNOSTICS v_lines = ROW_COUNT;
  IF v_lines > 2000 THEN
    RAISE EXCEPTION 'count a smaller part of the location' USING ERRCODE = '22023', DETAIL = 'too_many_lines';
  END IF;
  IF v_lines = 0 AND v_ids IS NULL THEN
    RAISE EXCEPTION 'nothing to count' USING ERRCODE = '22023', DETAIL = 'nothing_to_count';
  END IF;
  v_result := jsonb_build_object('session_id', v_id, 'count_number', v_no, 'status', 'draft', 'line_count', v_lines);
  PERFORM app.doc_commit(v_tenant, 'stock_count_create', p_key, p, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.stock_count_lock(p_tenant uuid, p_session uuid, p_expected timestamptz, p_states text[])
RETURNS public.stock_count_sessions
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_s public.stock_count_sessions;
BEGIN
  SELECT s.* INTO v_s FROM public.stock_count_sessions s WHERE s.tenant_id = p_tenant AND s.id = p_session FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stock count not found' USING ERRCODE = 'OM002', DETAIL = 'session_id';
  END IF;
  IF NOT (v_s.status = ANY (p_states)) THEN
    RAISE EXCEPTION 'stock count is %', v_s.status USING ERRCODE = 'OM035', DETAIL = v_s.status;
  END IF;
  PERFORM app.assert_fresh(v_s.updated_at, p_expected);
  RETURN v_s;
END;
$$;

-- p_lines = [{line_id | product_id + (batch_id | batch_number + expiry_date + mfg_date?), counted_qty, reason?, seen_qty?}].
-- Several people count at once, so lines are saved one by one (last save of a line wins) without a session check.
-- expected_qty is fixed when a line is created. seen_qty is the stock on hand shown to whoever typed the
-- quantity: while it still holds, the count is measured against it. Once stock moved (or someone else counted) in between, that quantity
-- is not stored and the line is reported as moved. Without seen_qty a
-- quantity that is already stored stays as it is (only the reason changes). A found item never replaces a line that already has a count.
-- Saving a submitted count reopens it.
CREATE FUNCTION app.rpc_stock_count_save(p_session uuid, p_lines jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_s public.stock_count_sessions;
  v_e jsonb;
  v_line public.stock_count_lines;
  v_prod record;
  v_plan jsonb;
  v_batch uuid;
  v_product uuid;
  v_count numeric;
  v_live numeric;
  v_seen uuid[] := '{}';
  v_moved jsonb := '[]'::jsonb;
  v_skipped integer := 0;
  v_reopened boolean;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'lines required' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  SELECT s.* INTO v_s FROM public.stock_count_sessions s WHERE s.tenant_id = v_tenant AND s.id = p_session FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'stock count not found' USING ERRCODE = 'OM002', DETAIL = 'session_id';
  END IF;
  IF v_s.status IN ('posted', 'cancelled') THEN
    RAISE EXCEPTION 'stock count is closed' USING ERRCODE = 'OM035', DETAIL = v_s.status;
  END IF;
  v_reopened := v_s.status = 'pending_approval';
  -- Found items can touch batch rows: balances first and in product order, like every movement.
  FOR v_prod IN
    SELECT DISTINCT pr.id FROM jsonb_array_elements(p_lines) e(value)
    JOIN public.products pr ON pr.tenant_id = v_tenant AND pr.id = nullif(e.value->>'product_id', '')::uuid AND pr.track_expiry AND pr.deleted_at IS NULL
    WHERE nullif(e.value->>'line_id', '') IS NULL ORDER BY 1
  LOOP
    PERFORM app.stock_lock_balances(v_tenant, v_prod.id, ARRAY[v_s.warehouse_id]);
  END LOOP;

  FOR v_e IN SELECT e.value FROM jsonb_array_elements(p_lines) WITH ORDINALITY e(value, n) ORDER BY e.n LOOP
    v_count := app.json_decimal(v_e->'counted_qty', 'counted_qty');
    IF nullif(v_e->>'line_id', '') IS NOT NULL THEN
      SELECT l.* INTO v_line FROM public.stock_count_lines l
      WHERE l.tenant_id = v_tenant AND l.session_id = v_s.id AND l.id = (v_e->>'line_id')::uuid;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'count line not found' USING ERRCODE = 'OM002', DETAIL = 'line_id';
      END IF;
    ELSE
      -- Something on the shelf that the list does not have.
      v_product := nullif(v_e->>'product_id', '')::uuid;
      SELECT pr.track_expiry, pr.is_bundle OR NOT pr.track_inventory AS virtual INTO v_prod FROM public.products pr
      WHERE pr.tenant_id = v_tenant AND pr.id = v_product AND pr.deleted_at IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
      END IF;
      IF v_prod.virtual THEN
        RAISE EXCEPTION 'product does not hold stock' USING ERRCODE = 'OM022', DETAIL = 'product_id';
      END IF;
      v_batch := NULL;
      IF v_prod.track_expiry THEN
        v_plan := app.stock_norm_batches(v_tenant, jsonb_build_array(jsonb_build_object('batch_id', v_e->>'batch_id', 'batch_number', v_e->>'batch_number',
          'expiry_date', v_e->>'expiry_date', 'mfg_date', v_e->>'mfg_date', 'quantity', '1')), v_product, 'available')->0;
        v_batch := app.stock_batch_upsert(v_tenant, v_s.warehouse_id, v_product, v_plan->>'batch_number', (v_plan->>'expiry_date')::date, (v_plan->>'mfg_date')::date);
      ELSIF coalesce(v_e->>'batch_id', v_e->>'batch_number') IS NOT NULL THEN
        RAISE EXCEPTION 'product does not track expiry' USING ERRCODE = 'OM038', DETAIL = 'expiry_not_tracked';
      END IF;
      INSERT INTO public.stock_count_lines (tenant_id, session_id, product_id, batch_id, expected_qty)
      VALUES (v_tenant, v_s.id, v_product, v_batch, app.stock_on_hand(v_tenant, v_s.warehouse_id, v_product, v_batch))
      ON CONFLICT ON CONSTRAINT stock_count_lines_target_key DO NOTHING;
      SELECT l.* INTO STRICT v_line FROM public.stock_count_lines l
      WHERE l.tenant_id = v_tenant AND l.session_id = v_s.id AND l.product_id = v_product AND l.batch_id IS NOT DISTINCT FROM v_batch;
      IF v_line.counted_qty IS NOT NULL THEN
        RAISE EXCEPTION 'this item is already counted' USING ERRCODE = 'OM035', DETAIL = 'already_counted';
      END IF;
      IF (SELECT count(*) FROM public.stock_count_lines l WHERE l.tenant_id = v_tenant AND l.session_id = v_s.id) > 2000 THEN
        RAISE EXCEPTION 'too many lines' USING ERRCODE = '22023', DETAIL = 'too_many_lines';
      END IF;
    END IF;
    IF v_line.id = ANY (v_seen) THEN
      RAISE EXCEPTION 'line listed twice' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    v_seen := v_seen || v_line.id;

    v_live := app.stock_on_hand(v_tenant, v_s.warehouse_id, v_line.product_id, v_line.batch_id);
    IF nullif(v_e->>'seen_qty', '') IS NOT NULL THEN
      IF app.json_decimal(v_e->'seen_qty', 'seen_qty') <> v_live THEN
        v_moved := v_moved || to_jsonb(v_line.id);
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;
    ELSIF v_live <> v_line.expected_qty THEN
      v_moved := v_moved || to_jsonb(v_line.id);
      v_live := v_line.expected_qty;
    END IF;
    IF v_line.counted_qty IS NOT NULL AND nullif(v_e->>'seen_qty', '') IS NULL THEN
      UPDATE public.stock_count_lines l SET reason = nullif(pg_catalog.btrim(v_e->>'reason'), '') WHERE l.tenant_id = v_tenant AND l.id = v_line.id;
      CONTINUE;
    END IF;
    UPDATE public.stock_count_lines l SET expected_qty = v_live, counted_qty = v_count, reason = nullif(pg_catalog.btrim(v_e->>'reason'), ''),
      counted_by = app.current_app_user_id(), counted_at = pg_catalog.now()
    WHERE l.tenant_id = v_tenant AND l.id = v_line.id;
  END LOOP;

  UPDATE public.stock_count_sessions s SET status = 'in_progress', submitted_by = NULL, submitted_at = NULL
  WHERE s.tenant_id = v_tenant AND s.id = v_s.id RETURNING s.* INTO v_s;
  RETURN jsonb_build_object('session_id', v_s.id, 'count_number', v_s.count_number, 'status', v_s.status, 'updated_at', v_s.updated_at,
                            'saved_count', cardinality(v_seen) - v_skipped, 'moved_line_ids', v_moved, 'reopened', v_reopened);
END;
$$;

-- Lines nobody counted are refused unless the caller says so; they are then left alone, never read as zero.
CREATE FUNCTION app.rpc_stock_count_submit(p_session uuid, p_expected_updated_at timestamptz, p_allow_uncounted boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_s public.stock_count_sessions;
  v_counted integer;
  v_open integer;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_s := app.stock_count_lock(v_tenant, p_session, p_expected_updated_at, ARRAY['draft', 'in_progress']);
  SELECT count(*) FILTER (WHERE l.counted_qty IS NOT NULL), count(*) FILTER (WHERE l.counted_qty IS NULL) INTO v_counted, v_open
  FROM public.stock_count_lines l WHERE l.tenant_id = v_tenant AND l.session_id = v_s.id;
  IF v_counted = 0 OR (v_open > 0 AND NOT coalesce(p_allow_uncounted, false)) THEN
    RAISE EXCEPTION 'some lines are not counted' USING ERRCODE = 'OM035', DETAIL = 'uncounted_lines';
  END IF;
  UPDATE public.stock_count_sessions s SET status = 'pending_approval', submitted_by = app.current_app_user_id(), submitted_at = pg_catalog.now()
  WHERE s.tenant_id = v_tenant AND s.id = v_s.id RETURNING s.* INTO v_s;
  RETURN jsonb_build_object('session_id', v_s.id, 'count_number', v_s.count_number, 'status', v_s.status, 'updated_at', v_s.updated_at,
                            'counted_lines', v_counted, 'uncounted_lines', v_open);
END;
$$;

-- Posts every variance as a new ledger row, or nothing. With the balances locked, a counted line whose stock on hand differs
-- from what was expected stops the whole approval ('stock_moved'): those lines are counted again. Reserved units cannot be
-- counted away ('variance_exceeds_available'): release or reallocate the order first.
CREATE FUNCTION app.rpc_stock_count_approve(p_session uuid, p_expected_updated_at timestamptz, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_s public.stock_count_sessions;
  v_op record;
  v_l record;
  v_n integer := 0;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'stock_count', p_key, jsonb_build_object('session_id', p_session), NULL, NULL);
  IF NOT v_op.replayed THEN
    v_s := app.stock_count_lock(v_tenant, p_session, p_expected_updated_at, ARRAY['pending_approval']);
    FOR v_l IN
      SELECT DISTINCT l.product_id FROM public.stock_count_lines l
      WHERE l.tenant_id = v_tenant AND l.session_id = v_s.id AND l.counted_qty IS NOT NULL ORDER BY 1
    LOOP
      PERFORM app.stock_lock_balances(v_tenant, v_l.product_id, ARRAY[v_s.warehouse_id]);
    END LOOP;
    IF EXISTS (SELECT 1 FROM public.stock_count_lines l
               WHERE l.tenant_id = v_tenant AND l.session_id = v_s.id AND l.counted_qty IS NOT NULL
                 AND app.stock_on_hand(v_tenant, v_s.warehouse_id, l.product_id, l.batch_id) <> l.expected_qty) THEN
      RAISE EXCEPTION 'stock moved after it was counted' USING ERRCODE = 'OM035', DETAIL = 'stock_moved';
    END IF;
    FOR v_l IN
      SELECT l.product_id, l.batch_id, l.variance_qty, l.reason FROM public.stock_count_lines l
      WHERE l.tenant_id = v_tenant AND l.session_id = v_s.id AND l.variance_qty <> 0 ORDER BY l.product_id, l.batch_id
    LOOP
      IF v_l.variance_qty < 0 AND -v_l.variance_qty > coalesce(CASE WHEN v_l.batch_id IS NULL
           THEN (SELECT b.available FROM public.stock_balances b WHERE b.tenant_id = v_tenant AND b.warehouse_id = v_s.warehouse_id AND b.product_id = v_l.product_id)
           ELSE (SELECT b.available_qty FROM public.stock_batches b WHERE b.tenant_id = v_tenant AND b.id = v_l.batch_id) END, 0) THEN
        RAISE EXCEPTION 'missing units are reserved for orders' USING ERRCODE = 'OM035', DETAIL = 'variance_exceeds_available';
      END IF;
      v_n := v_n + 1;
      PERFORM app.stock_post_row(v_tenant, v_op.op_id, 'op:' || p_key || ':' || v_n::text, v_s.warehouse_id, v_l.product_id, v_l.batch_id, 'available',
                                 v_l.variance_qty, 'stock_count', coalesce(v_l.reason, 'stock count ' || v_s.count_number), NULL,
                                 'stock_count', v_s.id::text, NULL, NULL);
    END LOOP;
    UPDATE public.stock_count_sessions s SET status = 'posted', posted_at = pg_catalog.now(), approved_by = app.current_app_user_id(),
      stock_operation_id = v_op.op_id
    WHERE s.tenant_id = v_tenant AND s.id = v_s.id;
  END IF;
  RETURN (
    SELECT jsonb_build_object('session_id', s.id, 'count_number', s.count_number, 'status', s.status, 'updated_at', s.updated_at,
      'warehouse_id', s.warehouse_id, 'operation_id', v_op.op_id, 'counted_by_approver', EXISTS (
        SELECT 1 FROM public.stock_count_lines l WHERE l.tenant_id = v_tenant AND l.session_id = s.id AND l.counted_by = s.approved_by),
      'adjusted_lines', (SELECT count(*) FROM public.stock_ledger g WHERE g.tenant_id = v_tenant AND g.movement_group_id = v_op.op_id),
      'units_added', (SELECT coalesce(sum(g.quantity_delta) FILTER (WHERE g.quantity_delta > 0), 0)::numeric(14, 4)::text
                      FROM public.stock_ledger g WHERE g.tenant_id = v_tenant AND g.movement_group_id = v_op.op_id),
      'units_removed', (SELECT coalesce(-sum(g.quantity_delta) FILTER (WHERE g.quantity_delta < 0), 0)::numeric(14, 4)::text
                        FROM public.stock_ledger g WHERE g.tenant_id = v_tenant AND g.movement_group_id = v_op.op_id),
      'replayed', v_op.replayed)
    FROM public.stock_count_sessions s WHERE s.tenant_id = v_tenant AND s.id = p_session);
END;
$$;

CREATE FUNCTION app.rpc_stock_count_cancel(p_session uuid, p_expected_updated_at timestamptz, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_s public.stock_count_sessions;
  v_old text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF nullif(pg_catalog.btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  v_s := app.stock_count_lock(v_tenant, p_session, p_expected_updated_at, ARRAY['draft', 'in_progress', 'pending_approval']);
  v_old := v_s.status;
  UPDATE public.stock_count_sessions s SET status = 'cancelled', cancelled_at = pg_catalog.now(), cancelled_by = app.current_app_user_id(),
    cancel_reason = pg_catalog.left(pg_catalog.btrim(p_reason), 200)
  WHERE s.tenant_id = v_tenant AND s.id = v_s.id;
  RETURN jsonb_build_object('session_id', v_s.id, 'count_number', v_s.count_number, 'old_status', v_old, 'status', 'cancelled');
END;
$$;

-- ===========================================================================
-- Ownership, grants, assertions
-- ===========================================================================
DROP FUNCTION app.p36_patch(regprocedure, text, text, integer);

GRANT CREATE ON SCHEMA app TO ledger_writer, sync_runner;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.proname FROM pg_proc p
    WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'tg_products_expiry_guard', 'tenant_today', 'stock_expired_qty', 'stock_sellable', 'stock_norm_batches', 'stock_batches_key', 'stock_batch_upsert',
      'stock_plan_left', 'stock_assert_plan_used', 'stock_ref_order', 'stock_split_batches', 'stock_post_row', 'rpc_stock_adjust', 'rpc_stock_move_bucket',
      'rpc_stock_transfer_dispatch', 'rpc_stock_transfer_receive', 'rpc_stock_return', 'rpc_order_reallocate_batches', 'expiry_push', 'expiry_scan_tenant',
      'expiry_scan_due', 'buying_list_facts', 'rpc_buying_list_draft_po', 'stock_on_hand', 'rpc_stock_count_create', 'stock_count_lock', 'rpc_stock_count_save',
      'rpc_stock_count_submit', 'rpc_stock_count_approve', 'rpc_stock_count_cancel')
  LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || r.f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'ALTER FUNCTION ' || r.f || ' OWNER TO ' || CASE WHEN r.proname = 'expiry_push' THEN 'sync_runner' ELSE 'ledger_writer' END;
    IF r.proname LIKE 'rpc\_%' OR r.proname IN ('buying_list_facts', 'tenant_today', 'stock_expired_qty', 'stock_sellable', 'stock_on_hand') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION ' || r.f || ' TO app_runtime';
    END IF;
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA app FROM ledger_writer, sync_runner;
GRANT EXECUTE ON FUNCTION app.tenant_today(uuid), app.stock_expired_qty(uuid, uuid, uuid) TO sync_runner;
GRANT EXECUTE ON FUNCTION app.expiry_push(uuid, uuid[]) TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.expiry_scan_due(integer) TO sync_worker;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proname LIKE 'rpc\_%' AS rpc,
           has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime,
           has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE') AS browser
    FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'rpc_stock_adjust', 'rpc_stock_move_bucket', 'rpc_stock_transfer_dispatch', 'rpc_stock_transfer_receive', 'rpc_stock_return', 'rpc_po_receive',
      'rpc_rto_receive', 'rpc_order_reallocate_batches', 'rpc_buying_list_draft_po', 'rpc_stock_count_create', 'rpc_stock_count_save', 'rpc_stock_count_submit',
      'rpc_stock_count_approve', 'rpc_stock_count_cancel', 'stock_post_leg', 'stock_post_row', 'stock_split_batches', 'stock_batch_upsert', 'expiry_scan_tenant',
      'order_stock_apply', 'stock_count_lock')
  LOOP
    IF r.owner <> 'ledger_writer' OR r.runtime <> r.rpc OR r.browser OR r.prosecdef <> r.rpc THEN
      RAISE EXCEPTION '% has unexpected owner or grants', r.f;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
        'rpc_stock_adjust', 'rpc_stock_move_bucket', 'rpc_stock_transfer_dispatch', 'rpc_stock_transfer_receive', 'rpc_stock_return', 'stock_post_leg')) <> 6 THEN
    RAISE EXCEPTION 'a stock function has two signatures';
  END IF;
  IF has_function_privilege('app_runtime', 'app.expiry_scan_due(integer)', 'EXECUTE') OR has_function_privilege('sync_worker', 'app.expiry_push(uuid, uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'expiry scan is reachable from the wrong role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid IN ('public.stock_batches'::regclass, 'public.stock_batch_allocations'::regclass, 'public.stock_count_sessions'::regclass,
               'public.stock_count_lines'::regclass, 'public.expiry_scan_state'::regclass)
             AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
                  OR has_table_privilege('app_runtime', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege('app_runtime', c.oid, 'INSERT,UPDATE')
                  OR has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))) THEN
    RAISE EXCEPTION 'batch and count tables must have forced RLS and stay read-only for the app role';
  END IF;
END $$;

RESET lock_timeout;
