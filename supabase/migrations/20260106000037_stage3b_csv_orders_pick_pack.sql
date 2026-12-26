-- Stage 3B, Step 1: orders from CSV files, combined pick lists, packing scan.
--   A. order_import_batches, pick_lists, pick_list_orders, order_pack_verifications.
--   B. One order-creation body for the form and for files; app.rpc_order_import_commit is all or nothing.
--   C. What an order needs to be packed: products and the exact batches it holds.
--   D. Pick lists over several orders.
--   E. app.rpc_order_pack_verify: the only way warehouse staff can pack an order that holds batches.
--   F. 90-day clean-up of order_import_batches.
-- New SQLSTATEs: OM055 packing scan does not match, OM056 pick list state.
-- Rollback: restore the functions patched here from 029-036, recreate orders_tenant_id_channel_external_order_id_key, drop the four tables.
SET lock_timeout = '5s';

-- Text patch of a deployed function: fails unless the text occurs exactly p_hits times. CREATE OR REPLACE keeps owner and grants.
CREATE FUNCTION app.p37_patch(p_fn regprocedure, p_find text, p_replace text, p_hits integer DEFAULT 1)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  -- A migration applied from a Windows checkout left CRLF in the stored body.
  v_def text := pg_catalog.replace(pg_catalog.pg_get_functiondef(p_fn), E'\r\n', E'\n');
  v_find text := pg_catalog.replace(p_find, E'\r\n', E'\n');
  v_hits integer := (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, v_find, ''))) / pg_catalog.length(v_find);
BEGIN
  IF v_hits <> p_hits THEN
    RAISE EXCEPTION 'expected % match(es) in %, found %: %', p_hits, p_fn, v_hits, p_find;
  END IF;
  EXECUTE pg_catalog.replace(v_def, v_find, p_replace);
END;
$$;

-- ===========================================================================
-- A. Tables
-- ===========================================================================
-- One row per uploaded file: makes a repeated upload return the first result. Ids and document numbers only, no buyer data.
CREATE TABLE public.order_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  preset text NOT NULL,
  manual_store_id uuid,
  warehouse_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'committed',
  summary_json jsonb NOT NULL,
  created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_import_batches_store_fkey FOREIGN KEY (tenant_id, manual_store_id) REFERENCES public.manual_stores (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_import_batches_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_import_batches_key_format CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,79}$'),
  CONSTRAINT order_import_batches_hash_format CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT order_import_batches_preset_check CHECK (preset IN ('generic', 'flipkart', 'amazon') AND (preset <> 'generic' OR manual_store_id IS NOT NULL)),
  CONSTRAINT order_import_batches_status_check CHECK (status = 'committed'),
  CONSTRAINT order_import_batches_summary_shape CHECK (jsonb_typeof(summary_json) = 'object' AND pg_column_size(summary_json) <= 262144)
);
CREATE UNIQUE INDEX order_import_batches_tenant_key ON public.order_import_batches (tenant_id, idempotency_key);
CREATE INDEX order_import_batches_tenant_created_idx ON public.order_import_batches (tenant_id, created_at DESC);
CREATE INDEX order_import_batches_created_idx ON public.order_import_batches (created_at);

CREATE TABLE public.pick_lists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  pick_list_number text NOT NULL,
  warehouse_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open',
  created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  completed_at timestamptz,
  cancelled_at timestamptz,
  closed_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pick_lists_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT pick_lists_number_key UNIQUE (tenant_id, pick_list_number),
  CONSTRAINT pick_lists_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT pick_lists_status_check CHECK (status IN ('open', 'completed', 'cancelled')),
  CONSTRAINT pick_lists_status_times CHECK ((completed_at IS NOT NULL) = (status = 'completed') AND (cancelled_at IS NOT NULL) = (status = 'cancelled'))
);
CREATE INDEX pick_lists_tenant_status_idx ON public.pick_lists (tenant_id, status, created_at DESC);
CREATE INDEX pick_lists_tenant_warehouse_idx ON public.pick_lists (tenant_id, warehouse_id, created_at DESC);

CREATE TABLE public.pick_list_orders (
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  pick_list_id uuid NOT NULL,
  order_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, pick_list_id, order_id),
  CONSTRAINT pick_list_orders_list_fkey FOREIGN KEY (tenant_id, pick_list_id) REFERENCES public.pick_lists (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT pick_list_orders_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX pick_list_orders_tenant_order_idx ON public.pick_list_orders (tenant_id, order_id);

-- Append-only: an order whose batches changed is scanned again and gets a second row; the latest one counts.
CREATE TABLE public.order_pack_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  order_id uuid NOT NULL,
  -- What the order needed when it was scanned (app.order_pack_fingerprint).
  fingerprint text NOT NULL,
  snapshot jsonb NOT NULL,
  manual_items integer NOT NULL DEFAULT 0,
  packed_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  packed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_pack_verifications_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT order_pack_verifications_fingerprint_format CHECK (fingerprint ~ '^[0-9a-f]{32}$'),
  CONSTRAINT order_pack_verifications_snapshot_shape CHECK (jsonb_typeof(snapshot) = 'array' AND pg_column_size(snapshot) <= 262144),
  CONSTRAINT order_pack_verifications_manual CHECK (manual_items >= 0)
);
CREATE INDEX order_pack_verifications_tenant_order_idx ON public.order_pack_verifications (tenant_id, order_id, seq DESC);

CREATE TRIGGER order_import_batches_05_guard BEFORE INSERT OR UPDATE ON public.order_import_batches
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('manual_store_id=manual_stores', 'warehouse_id=warehouses');
CREATE TRIGGER pick_lists_05_guard BEFORE INSERT OR UPDATE ON public.pick_lists
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('warehouse_id=warehouses');
CREATE TRIGGER pick_list_orders_05_guard BEFORE INSERT OR UPDATE ON public.pick_list_orders
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('pick_list_id=pick_lists', 'order_id=orders');
CREATE TRIGGER order_pack_verifications_05_guard BEFORE INSERT OR UPDATE ON public.order_pack_verifications
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('order_id=orders');
CREATE TRIGGER pick_lists_updated_at BEFORE UPDATE ON public.pick_lists FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['order_import_batches', 'pick_lists', 'pick_list_orders', 'order_pack_verifications'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker', t);
    EXECUTE format('CREATE POLICY %I ON public.%I USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO app_runtime USING ((SELECT app.current_role()) IN (%s))', t || '_read_scope', t,
                   CASE WHEN t = 'order_import_batches' THEN '''tenant_admin'', ''operations_manager''' ELSE '''tenant_admin'', ''operations_manager'', ''warehouse_staff''' END);
    EXECUTE format('GRANT SELECT, INSERT ON public.%I TO ledger_writer', t);
    EXECUTE format('GRANT SELECT ON public.%I TO app_runtime', t);
  END LOOP;
END $$;
GRANT UPDATE (status, completed_at, cancelled_at, closed_by, updated_at) ON public.pick_lists TO ledger_writer;

-- Pick lists get their own number series.
SELECT app.p37_patch('app.document_series_default_prefix(text)'::regprocedure,
  'WHEN ''stock_count'' THEN ''SC-''', E'WHEN ''stock_count'' THEN ''SC-''\n    WHEN ''pick_list'' THEN ''PL-''');
SELECT app.p37_patch('app.document_series_prefix_taken(uuid, text, text)'::regprocedure,
  '''purchase_order'', ''stock_count''])', '''purchase_order'', ''stock_count'', ''pick_list''])');
SELECT app.p37_patch('app.can_read_entity_history(text, text)'::regprocedure,
  '''ai_digest'', ''ai_forecast_run'', ''stock_count''', '''ai_digest'', ''ai_forecast_run'', ''stock_count'', ''pick_list'', ''order_import''');
SELECT app.p37_patch('app.can_read_entity_history(text, text)'::regprocedure,
  '''pickup_manifest'', ''stock_count'')', '''pickup_manifest'', ''stock_count'', ''pick_list'')');

-- ===========================================================================
-- B. Orders from a file
-- ===========================================================================
-- A cancelled order from a file gives its marketplace number back, like orders_tenant_store_ref_key does for store numbers.
-- A cancelled order the marketplace sent keeps it. Every lookup below repeats the predicate, so it finds at most one order.
ALTER TABLE public.orders DROP CONSTRAINT orders_tenant_id_channel_external_order_id_key;
CREATE UNIQUE INDEX orders_tenant_channel_external_key ON public.orders (tenant_id, channel, external_order_id)
  WHERE external_order_id IS NOT NULL AND (status <> 'cancelled' OR source = 'marketplace');

SELECT app.p37_patch('app.order_ingest_one(uuid, uuid, text, uuid, jsonb)'::regprocedure,
  'o.external_order_id = v_ext', 'o.external_order_id = v_ext AND (o.status <> ''cancelled'' OR o.source = ''marketplace'')');
SELECT app.p37_patch('app.stock_ref_order(uuid, text, text, text)'::regprocedure,
  'o.external_order_id = p_id', 'o.external_order_id = p_id AND (o.status <> ''cancelled'' OR o.source = ''marketplace'')');
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('marketplace_document_ingest', 'o.external_order_id = p_d->>''external_order_id'''),
      ('rpc_settlement_import', 'o.external_order_id = l.ref'),
      ('rpc_stock_return', 'o.external_order_id = p_reference_id')) x(fn, find)
  LOOP
    PERFORM app.p37_patch((SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname = r.fn),
      r.find, r.find || ' AND (o.status <> ''cancelled'' OR o.source = ''marketplace'')');
  END LOOP;
END $$;
-- The channel confirms an order that was uploaded as pending: such an order holds no stock yet.
SELECT app.p37_patch('app.order_ingest_one(uuid, uuid, text, uuid, jsonb)'::regprocedure,
  $f$  ELSIF v_status IN ('confirmed', 'packed') AND v_existing.status IN ('pending', 'confirmed') THEN
$f$, $r$  ELSIF v_status IN ('confirmed', 'packed') AND v_existing.status IN ('pending', 'confirmed') THEN
    IF v_existing.status = 'pending' AND v_existing.source <> 'marketplace' THEN
      SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_reserve', v_key || ':r', jsonb_build_object('order_id', v_existing.id), NULL, NULL);
      SELECT * INTO v_apply FROM app.order_stock_apply(p_tenant, v_existing.id, 'reserve', v_op.op_id, v_key || ':r', 0, true);
      IF v_apply.short THEN
        UPDATE public.orders o SET stock_short = true WHERE o.id = v_existing.id;
      END IF;
    END IF;
$r$);
-- One upload is one event for the person who did it, not hundreds of "new order" alerts.
SELECT app.p37_patch('app.tg_orders_notify()'::regprocedure,
  'IF NEW.deleted_at IS NOT NULL OR NEW.source = ''pos'' THEN',
  'IF NEW.deleted_at IS NOT NULL OR NEW.source = ''pos'' OR (TG_OP = ''INSERT'' AND NEW.metadata ? ''import_batch_id'') THEN');

-- The body of app.rpc_order_create (029). p_batch is set only by app.rpc_order_import_commit: it allows the two marketplace
-- channels, their order number, the date of the order and tax-inclusive prices. The callers check the role.
CREATE FUNCTION app.order_create_core(p_order jsonb, p_idempotency_key text, p_batch uuid)
RETURNS TABLE (order_id uuid, order_number text, status text, stock_short boolean, replayed boolean)
LANGUAGE plpgsql
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_prior jsonb;
  v_tp record;
  v_lines jsonb;
  v_totals jsonb;
  v_channel text := p_order->>'channel';
  v_confirm boolean := coalesce((p_order->>'confirm')::boolean, false);
  v_currency text := upper(coalesce(p_order->>'currency', app.tenant_base_currency(app.require_tenant())));
  v_wh uuid := nullif(p_order->>'warehouse_id', '')::uuid;
  v_acct uuid := nullif(p_order->>'b2b_account_id', '')::uuid;
  v_payment_type text := coalesce(p_order->>'payment_type', 'prepaid');
  v_number text;
  v_id uuid;
  v_op record;
  v_apply record;
  v_short boolean := false;
  v_customer jsonb := coalesce(p_order->'customer', '{}'::jsonb);
  v_store uuid := nullif(p_order->>'manual_store_id', '')::uuid;
  v_store_ref text := nullif(btrim(p_order->>'store_order_ref'), '');
  v_archived timestamptz;
BEGIN
  IF p_order IS NULL OR jsonb_typeof(p_order) <> 'object' THEN
    RAISE EXCEPTION 'order payload required' USING ERRCODE = '22023', DETAIL = 'order';
  END IF;
  IF v_channel IS NULL OR (p_batch IS NULL AND v_channel NOT IN ('manual', 'b2b_wholesale', 'crm_direct'))
     OR (p_batch IS NOT NULL AND v_channel NOT IN ('manual', 'flipkart', 'amazon')) THEN
    RAISE EXCEPTION 'channel not allowed for manual orders' USING ERRCODE = '22023', DETAIL = 'channel';
  END IF;
  IF v_payment_type NOT IN ('prepaid', 'cod', 'credit') THEN
    RAISE EXCEPTION 'invalid payment type' USING ERRCODE = '22023', DETAIL = 'payment_type';
  END IF;
  IF v_channel = 'b2b_wholesale' AND v_acct IS NULL THEN
    RAISE EXCEPTION 'b2b account required' USING ERRCODE = '22023', DETAIL = 'b2b_account_id';
  END IF;
  IF v_payment_type = 'credit' AND v_acct IS NULL THEN
    RAISE EXCEPTION 'credit terms need a b2b account' USING ERRCODE = '22023', DETAIL = 'payment_type';
  END IF;
  IF (v_store IS NULL) <> (v_store_ref IS NULL) THEN
    RAISE EXCEPTION 'a store and its order number go together' USING ERRCODE = '22023',
      DETAIL = CASE WHEN v_store IS NULL THEN 'manual_store_id' ELSE 'store_order_ref' END;
  END IF;

  v_prior := app.doc_begin(v_tenant, 'order_create', p_idempotency_key, p_order);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT (v_prior->>'order_id')::uuid, v_prior->>'order_number', v_prior->>'status',
                        (v_prior->>'stock_short')::boolean, true;
    RETURN;
  END IF;

  IF v_wh IS NULL THEN
    RAISE EXCEPTION 'fulfilment location required' USING ERRCODE = '22023', DETAIL = 'warehouse_id';
  END IF;
  PERFORM 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = v_wh;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'warehouse_id';
  END IF;
  IF v_acct IS NOT NULL THEN
    PERFORM 1 FROM public.b2b_accounts a WHERE a.tenant_id = v_tenant AND a.id = v_acct AND a.deleted_at IS NULL FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'b2b account not found' USING ERRCODE = 'OM002', DETAIL = 'b2b_account_id';
    END IF;
  END IF;

  IF v_store IS NOT NULL THEN
    SELECT s.deleted_at INTO v_archived FROM public.manual_stores s WHERE s.tenant_id = v_tenant AND s.id = v_store;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'store not found' USING ERRCODE = 'OM002', DETAIL = 'manual_store_id';
    END IF;
    IF v_archived IS NOT NULL THEN
      RAISE EXCEPTION 'this store is archived' USING ERRCODE = 'OM043', DETAIL = 'store_archived';
    END IF;
  END IF;

  SELECT tp.* INTO v_tp FROM app.doc_tax_profile(v_tenant, nullif(p_order->>'tax_profile_id', '')::uuid) tp;
  -- Marketplace files list what the buyer paid, whatever the workspace's own price list does.
  IF p_batch IS NOT NULL AND p_order ? 'prices_include_tax' THEN
    v_tp.prices_include_tax := (p_order->>'prices_include_tax')::boolean;
  END IF;
  v_lines := app.doc_validate_lines(v_tenant, p_order->'lines', v_currency, v_tp.prices_include_tax, false);
  v_lines := app.doc_tax_lines(v_tenant, v_lines, p_order->'lines', v_tp.tax_regime, v_tp.config, app.doc_untaxed(v_tenant, p_order, v_acct), true);
  v_totals := app.doc_check_totals(v_lines, p_order->'totals', v_currency);
  v_number := app.doc_next_number(v_tenant, 'sales_order');

  v_id := app.order_insert(v_tenant, v_totals || jsonb_build_object(
    'channel', v_channel,
    'source', CASE v_channel WHEN 'b2b_wholesale' THEN 'b2b' ELSE 'manual' END,
    'order_number', v_number, 'status', CASE WHEN v_confirm THEN 'confirmed' ELSE 'pending' END,
    'payment_type', v_payment_type, 'warehouse_id', v_wh, 'b2b_account_id', v_acct, 'currency', v_currency,
    'tax_profile_id', v_tp.id, 'tax_regime', v_tp.tax_regime, 'prices_include_tax', v_tp.prices_include_tax,
    'place_of_supply', upper(nullif(p_order->>'place_of_supply', '')), 'supply_type', app.doc_supply_type(p_order->>'supply_type', v_tp.tax_regime, v_lines),
    'customer_name', v_customer->>'name', 'customer_phone', v_customer->>'phone',
    'customer_email', v_customer->>'email', 'customer_tax_id', v_customer->>'tax_id',
    'billing_address', coalesce(p_order->'billing_address', '{}'::jsonb),
    'shipping_address', coalesce(p_order->'shipping_address', '{}'::jsonb),
    'sla_due_at', p_order->>'sla_due_at', 'notes', p_order->>'notes',
    'manual_store_id', v_store, 'store_order_ref', v_store_ref,
    'metadata', jsonb_strip_nulls(jsonb_build_object('reverse_charge', (p_order->>'reverse_charge')::boolean, 'import_batch_id', p_batch)))
    || CASE WHEN p_batch IS NULL THEN '{}'::jsonb ELSE jsonb_strip_nulls(jsonb_build_object(
         'external_order_id', p_order->>'external_order_id', 'placed_at', p_order->>'placed_at')) END,
    v_lines);

  IF v_confirm THEN
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'order_reserve', p_idempotency_key || ':stk',
      jsonb_build_object('order_id', v_id), NULL, NULL);
    SELECT * INTO v_apply FROM app.order_stock_apply(v_tenant, v_id, 'reserve', v_op.op_id, p_idempotency_key || ':stk', 0);
    v_short := v_apply.short;
  END IF;

  PERFORM app.doc_commit(v_tenant, 'order_create', p_idempotency_key, p_order, jsonb_build_object(
    'order_id', v_id, 'order_number', v_number, 'status', CASE WHEN v_confirm THEN 'confirmed' ELSE 'pending' END,
    'stock_short', v_short));
  RETURN QUERY SELECT v_id, v_number, CASE WHEN v_confirm THEN 'confirmed' ELSE 'pending' END, v_short, false;
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_order_create(p_order jsonb, p_idempotency_key text)
RETURNS TABLE (order_id uuid, order_number text, status text, stock_short boolean, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  RETURN QUERY SELECT c.order_id, c.order_number, c.status, c.stock_short, c.replayed FROM app.order_create_core(p_order, p_idempotency_key, NULL) c;
END;
$$;

-- Serialises uploads with the same key and returns the first result, or NULL when the key is new. The server action calls it
-- before it looks for duplicate orders: on a repeat those duplicates are the batch's own orders.
CREATE FUNCTION app.rpc_order_import_begin(p_key text, p_request_hash text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_b record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  -- Room for ':o500:stk' in the keys of the orders.
  IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,79}$' THEN
    RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023', DETAIL = 'idempotency_key';
  END IF;
  IF p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid request hash' USING ERRCODE = '22023', DETAIL = 'request_hash';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('order_import:' || v_tenant::text || ':' || p_key, 0));
  SELECT b.id, b.request_hash, b.summary_json INTO v_b FROM public.order_import_batches b
  WHERE b.tenant_id = v_tenant AND b.idempotency_key = p_key;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_b.request_hash <> p_request_hash THEN
    RAISE EXCEPTION 'idempotency key reused with a different file' USING ERRCODE = 'OM003';
  END IF;
  RETURN v_b.summary_json || jsonb_build_object('batch_id', v_b.id, 'replayed', true);
END;
$$;

-- p: {preset, manual_store_id, warehouse_id, confirm, request_hash, orders: [<order payload> + ref, order_date | placed_at]}.
-- Every order goes through app.order_create_core. One refusal undoes the whole file.
CREATE FUNCTION app.rpc_order_import_commit(p jsonb, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_prior jsonb;
  v_batch uuid := gen_random_uuid();
  v_preset text := p->>'preset';
  v_store uuid := nullif(p->>'manual_store_id', '')::uuid;
  v_wh uuid := nullif(p->>'warehouse_id', '')::uuid;
  v_confirm boolean := coalesce((p->>'confirm')::boolean, false);
  v_tz text;
  v_o record;
  v_order jsonb;
  v_placed timestamptz;
  v_prod uuid;
  v_res record;
  v_out jsonb := '[]'::jsonb;
  v_summary jsonb;
BEGIN
  v_prior := app.rpc_order_import_begin(p_key, p->>'request_hash');  -- role check included
  IF v_prior IS NOT NULL THEN
    RETURN v_prior;
  END IF;
  IF v_preset IS NULL OR v_preset NOT IN ('generic', 'flipkart', 'amazon') THEN
    RAISE EXCEPTION 'unknown file format' USING ERRCODE = '22023', DETAIL = 'preset';
  END IF;
  IF v_preset = 'generic' AND v_store IS NULL THEN
    RAISE EXCEPTION 'store required' USING ERRCODE = '22023', DETAIL = 'manual_store_id';
  END IF;
  IF jsonb_typeof(p->'orders') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'orders') NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'orders required' USING ERRCODE = '22023', DETAIL = 'orders';
  END IF;
  PERFORM 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = v_wh;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'warehouse_id';
  END IF;
  SELECT coalesce(app.notify_safe_tz(coalesce(t.timezone, CASE WHEN t.country_code = 'IN' THEN 'Asia/Kolkata' END)), 'UTC') INTO v_tz
  FROM public.tenants t WHERE t.id = v_tenant;

  -- Every lock the orders need, in the order a single order takes them: number series, plan quota, then all balances by
  -- product. Taking balances order by order would let two uploads (or an upload and a sale) block each other.
  INSERT INTO public.invoice_number_series (tenant_id, series_key, prefix, next_number)
  VALUES (v_tenant, 'sales_order', app.document_series_default_prefix('sales_order'), 1) ON CONFLICT (tenant_id, series_key) DO NOTHING;
  PERFORM 1 FROM public.invoice_number_series s WHERE s.tenant_id = v_tenant AND s.series_key = 'sales_order' FOR UPDATE;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('plan_quota:' || v_tenant::text, 0));
  IF v_confirm THEN
    FOR v_prod IN
      WITH sold AS (
        SELECT DISTINCT (l->>'product_id')::uuid AS id FROM jsonb_array_elements(p->'orders') o CROSS JOIN LATERAL jsonb_array_elements(o->'lines') l
      )
      SELECT pr.id FROM public.products pr
      WHERE pr.tenant_id = v_tenant AND pr.track_inventory AND NOT pr.is_bundle AND pr.deleted_at IS NULL AND pr.id IN (
        SELECT s.id FROM sold s
        UNION SELECT b.component_product_id FROM public.product_bundle_items b JOIN sold s ON s.id = b.bundle_product_id WHERE b.tenant_id = v_tenant)
      ORDER BY pr.id
    LOOP
      PERFORM app.stock_lock_balances(v_tenant, v_prod, ARRAY[v_wh]);
    END LOOP;
  END IF;

  FOR v_o IN SELECT x.o, x.n FROM jsonb_array_elements(p->'orders') WITH ORDINALITY x(o, n) ORDER BY x.n LOOP
    IF nullif(pg_catalog.btrim(v_o.o->>'ref'), '') IS NULL THEN
      RAISE EXCEPTION 'order number required' USING ERRCODE = '22023', DETAIL = 'order_ref';
    END IF;
    -- A bare date means that day in the workspace's time zone.
    v_placed := coalesce(nullif(v_o.o->>'placed_at', '')::timestamptz, (nullif(v_o.o->>'order_date', '')::date)::timestamp AT TIME ZONE v_tz, pg_catalog.now());
    IF v_placed > pg_catalog.now() + interval '1 day' OR v_placed < pg_catalog.now() - interval '3 years' THEN
      RAISE EXCEPTION 'order date out of range' USING ERRCODE = '22023', DETAIL = 'order_date';
    END IF;
    -- Channel, store, warehouse and status come from the batch, never from a single order.
    v_order := (v_o.o - ARRAY['ref', 'order_date', 'b2b_account_id', 'external_order_id']) || jsonb_build_object(
      'channel', CASE v_preset WHEN 'generic' THEN 'manual' ELSE v_preset END, 'confirm', v_confirm, 'warehouse_id', v_wh, 'placed_at', v_placed,
      'manual_store_id', v_store, 'store_order_ref', CASE WHEN v_store IS NOT NULL THEN v_o.o->>'ref' END)
      || CASE WHEN v_preset = 'generic' THEN '{}'::jsonb ELSE jsonb_build_object('external_order_id', pg_catalog.btrim(v_o.o->>'ref')) END;
    SELECT * INTO v_res FROM app.order_create_core(v_order, p_key || ':o' || v_o.n::text, v_batch);
    v_out := v_out || jsonb_build_array(jsonb_build_object('order_id', v_res.order_id, 'order_number', v_res.order_number, 'ref', v_o.o->>'ref'));
  END LOOP;

  v_summary := jsonb_build_object('preset', v_preset, 'status', CASE WHEN v_confirm THEN 'confirmed' ELSE 'pending' END,
    'order_count', jsonb_array_length(v_out), 'orders', v_out);
  INSERT INTO public.order_import_batches (id, tenant_id, idempotency_key, request_hash, preset, manual_store_id, warehouse_id, summary_json, created_by)
  VALUES (v_batch, v_tenant, p_key, p->>'request_hash', v_preset, v_store, v_wh, v_summary, app.current_app_user_id());
  RETURN v_summary || jsonb_build_object('batch_id', v_batch, 'replayed', false);
END;
$$;

-- ===========================================================================
-- C. What an order needs to be packed
-- ===========================================================================
-- One row per product, or per held batch for products with expiry dates. Combos appear as their components (the snapshot taken
-- when the order was placed). A tax invoice or challan may come before packing and turns reserved into fulfilled units while
-- the goods are still on the shelf: held is reserved + fulfilled - returned, here and in every check below. p_history also
-- counts units that came back, for reading a finished pick list.
CREATE FUNCTION app.order_pack_requirements(p_tenant uuid, p_order uuid, p_history boolean DEFAULT false)
RETURNS TABLE (product_id uuid, batch_id uuid, quantity numeric, expired boolean)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH need AS (
    SELECT x.product_id, sum(x.q) AS q FROM (
      SELECT c.component_product_id AS product_id, pg_catalog.round(i.quantity * c.qty_per_bundle, 4) AS q
      FROM public.order_items i JOIN public.order_item_components c ON c.tenant_id = i.tenant_id AND c.order_item_id = i.id
      WHERE i.tenant_id = p_tenant AND i.order_id = p_order
      UNION ALL
      SELECT i.product_id, i.quantity FROM public.order_items i
      WHERE i.tenant_id = p_tenant AND i.order_id = p_order AND i.product_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.order_item_components c WHERE c.tenant_id = i.tenant_id AND c.order_item_id = i.id)
    ) x GROUP BY x.product_id
  ), held AS (
    SELECT a.product_id, a.batch_id, a.reserved_qty + a.fulfilled_qty - CASE WHEN p_history THEN 0 ELSE a.returned_qty END AS q,
           (a.reserved_qty > 0 OR o.status IN ('pending', 'confirmed', 'packed')) AND s.expiry_date < app.tenant_today(p_tenant) AS expired
    FROM public.stock_batch_allocations a JOIN public.stock_batches s ON s.tenant_id = a.tenant_id AND s.id = a.batch_id
    JOIN public.orders o ON o.tenant_id = a.tenant_id AND o.id = a.reference_id
    WHERE a.tenant_id = p_tenant AND a.reference_type = 'order' AND a.reference_id = p_order
  )
  SELECT n.product_id, h.batch_id, coalesce(h.q, n.q)::numeric(14, 4), coalesce(h.expired, false)
  FROM need n LEFT JOIN held h ON h.product_id = n.product_id AND h.q > 0;
$$;

-- Changes when a line, a combo part or a held batch changes.
CREATE FUNCTION app.order_pack_fingerprint(p_tenant uuid, p_order uuid)
RETURNS text
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT pg_catalog.md5(coalesce(pg_catalog.string_agg(r.product_id::text || '|' || coalesce(r.batch_id::text, '') || '|' || r.quantity::text, ',' ORDER BY r.product_id, r.batch_id), ''))
  FROM app.order_pack_requirements(p_tenant, p_order) r;
$$;

-- True while the latest packing scan still matches what the order holds.
CREATE FUNCTION app.order_pack_verified(p_tenant uuid, p_order uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT coalesce((
    SELECT v.fingerprint = app.order_pack_fingerprint(p_tenant, p_order) FROM public.order_pack_verifications v
    WHERE v.tenant_id = p_tenant AND v.order_id = p_order ORDER BY v.seq DESC LIMIT 1), false);
$$;

-- Stands in front of every other way to pack or dispatch an order that holds batches: expired batches never leave, and
-- warehouse staff scan first. Managers may pack without a scan; the action log shows that there was none.
CREATE FUNCTION app.order_pack_gate(p_tenant uuid, p_order uuid, p_role text)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_batches bigint;
  v_expired bigint;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE s.expiry_date < app.tenant_today(p_tenant)) INTO v_batches, v_expired
  FROM public.stock_batch_allocations a JOIN public.stock_batches s ON s.tenant_id = a.tenant_id AND s.id = a.batch_id
  WHERE a.tenant_id = p_tenant AND a.reference_type = 'order' AND a.reference_id = p_order AND a.reserved_qty + a.fulfilled_qty > a.returned_qty;
  IF v_expired > 0 THEN
    RAISE EXCEPTION 'a batch held for this order has expired' USING ERRCODE = 'OM036', DETAIL = 'reserved_batch_expired';
  END IF;
  IF v_batches > 0 AND p_role IS NOT DISTINCT FROM 'warehouse_staff' AND NOT app.order_pack_verified(p_tenant, p_order) THEN
    RAISE EXCEPTION 'scan the order before packing it' USING ERRCODE = 'OM055', DETAIL = 'pack_scan_required';
  END IF;
END;
$$;
SELECT app.p37_patch('app.rpc_order_transition(uuid, text, timestamptz, text, text, text, text, text)'::regprocedure,
  $f$  IF p_to_status = 'cancelled' AND EXISTS (
$f$, $r$  IF p_to_status IN ('packed', 'shipped') THEN
    PERFORM app.order_pack_gate(v_tenant, v_o.id, v_role);
  END IF;
  IF p_to_status = 'cancelled' AND EXISTS (
$r$);
SELECT app.p37_patch('app.rpc_shipment_create(jsonb, text)'::regprocedure,
  $f$  IF v_o.warehouse_id IS NULL THEN
    RAISE EXCEPTION 'order has no fulfilment location'$f$, $r$  PERFORM app.order_pack_gate(v_tenant, v_o.id, app.current_role());
  IF v_o.warehouse_id IS NULL THEN
    RAISE EXCEPTION 'order has no fulfilment location'$r$);

-- The parcel leaves: expired batches stay here, and a scan that no longer matches (the batches were replaced after the parcel
-- was booked) has to be repeated by warehouse staff. An order a manager packed without any scan may leave. Carrier updates
-- (no session) are never refused.
SELECT app.p37_patch('app.shipment_ship_order(uuid, uuid)'::regprocedure,
  $f$  IF v_o.status NOT IN ('confirmed', 'packed') THEN
    RETURN;
  END IF;
$f$, $r$  IF v_o.status NOT IN ('confirmed', 'packed') THEN
    RETURN;
  END IF;
  IF app.current_tenant_id() IS NOT NULL THEN
    PERFORM app.order_pack_gate(p_tenant, v_o.id, CASE WHEN EXISTS (
      SELECT 1 FROM public.order_pack_verifications v WHERE v.tenant_id = p_tenant AND v.order_id = v_o.id) THEN app.current_role() END);
  END IF;
$r$);

-- ===========================================================================
-- D. Pick lists
-- ===========================================================================
-- Why an order cannot go on a pick list, one reason per order. Shared by the RPC and by the message that names the orders.
CREATE FUNCTION app.pick_list_problems(p_tenant uuid, p_warehouse uuid, p_orders uuid[])
RETURNS TABLE (order_id uuid, reason text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT x.id, x.reason FROM (
    SELECT u.id, CASE
      WHEN o.id IS NULL THEN 'order_missing'
      WHEN o.status NOT IN ('pending', 'confirmed') THEN 'order_not_pickable'
      WHEN o.warehouse_id IS DISTINCT FROM p_warehouse THEN 'warehouse_mismatch'
      WHEN o.stock_short OR EXISTS (
        SELECT 1 FROM public.order_items i WHERE i.tenant_id = p_tenant AND i.order_id = o.id AND i.reserved_qty + i.fulfilled_qty - i.returned_qty < i.quantity
          AND EXISTS (SELECT 1 FROM app.order_line_components(p_tenant, i.id))) THEN 'stock_not_reserved'
      WHEN EXISTS (
        SELECT 1 FROM public.pick_list_orders l JOIN public.pick_lists pl ON pl.tenant_id = l.tenant_id AND pl.id = l.pick_list_id
        WHERE l.tenant_id = p_tenant AND l.order_id = o.id AND pl.status = 'open') THEN 'already_in_pick_list' END AS reason
    FROM (SELECT DISTINCT q AS id FROM pg_catalog.unnest(p_orders) q) u
    LEFT JOIN public.orders o ON o.tenant_id = p_tenant AND o.id = u.id AND o.deleted_at IS NULL
  ) x WHERE x.reason IS NOT NULL
  ORDER BY pg_catalog.array_position(ARRAY['order_missing', 'order_not_pickable', 'warehouse_mismatch', 'stock_not_reserved', 'already_in_pick_list'], x.reason), x.id;
$$;

CREATE FUNCTION app.rpc_pick_list_create(p jsonb, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_wh uuid := nullif(p->>'warehouse_id', '')::uuid;
  v_orders uuid[];
  v_request jsonb;
  v_prior jsonb;
  v_reason text;
  v_number text;
  v_id uuid := gen_random_uuid();
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF jsonb_typeof(p->'order_ids') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'order_ids') NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'choose 1 to 100 orders' USING ERRCODE = '22023', DETAIL = 'order_ids';
  END IF;
  SELECT pg_catalog.array_agg(DISTINCT x::uuid ORDER BY x::uuid) INTO v_orders FROM jsonb_array_elements_text(p->'order_ids') x;
  v_request := jsonb_build_object('warehouse_id', v_wh, 'order_ids', to_jsonb(v_orders));
  v_prior := app.doc_begin(v_tenant, 'pick_list_create', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  PERFORM 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = v_wh;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'warehouse_id';
  END IF;
  -- Locked, so two people cannot put the same order on two lists.
  PERFORM 1 FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = ANY (v_orders) ORDER BY o.id FOR UPDATE;
  SELECT x.reason INTO v_reason FROM app.pick_list_problems(v_tenant, v_wh, v_orders) x LIMIT 1;
  IF v_reason = 'order_missing' THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_ids';
  ELSIF v_reason IS NOT NULL THEN
    RAISE EXCEPTION 'order cannot be picked: %', v_reason USING ERRCODE = 'OM056', DETAIL = v_reason;
  END IF;
  v_number := app.doc_next_number(v_tenant, 'pick_list');
  INSERT INTO public.pick_lists (id, tenant_id, pick_list_number, warehouse_id, created_by)
  VALUES (v_id, v_tenant, v_number, v_wh, app.current_app_user_id());
  INSERT INTO public.pick_list_orders (tenant_id, pick_list_id, order_id) SELECT v_tenant, v_id, x FROM pg_catalog.unnest(v_orders) x;
  v_result := jsonb_build_object('pick_list_id', v_id, 'pick_list_number', v_number, 'order_count', pg_catalog.cardinality(v_orders));
  PERFORM app.doc_commit(v_tenant, 'pick_list_create', p_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- Closing a list changes no order and no stock; it frees its orders for another list. Repeating the same close is harmless.
CREATE FUNCTION app.rpc_pick_list_close(p_id uuid, p_status text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_l record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF p_status IS NULL OR p_status NOT IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023', DETAIL = 'status';
  END IF;
  SELECT l.id, l.pick_list_number, l.status INTO v_l FROM public.pick_lists l WHERE l.tenant_id = v_tenant AND l.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'pick list not found' USING ERRCODE = 'OM002', DETAIL = 'pick_list_id';
  END IF;
  IF v_l.status <> 'open' AND v_l.status <> p_status THEN
    RAISE EXCEPTION 'pick list is closed' USING ERRCODE = 'OM056', DETAIL = 'pick_list_closed';
  END IF;
  IF v_l.status = 'open' THEN
    UPDATE public.pick_lists l SET status = p_status, closed_by = app.current_app_user_id(),
      completed_at = CASE WHEN p_status = 'completed' THEN pg_catalog.now() END, cancelled_at = CASE WHEN p_status = 'cancelled' THEN pg_catalog.now() END
    WHERE l.tenant_id = v_tenant AND l.id = v_l.id;
  END IF;
  RETURN jsonb_build_object('pick_list_id', v_l.id, 'pick_list_number', v_l.pick_list_number, 'status', p_status, 'replayed', v_l.status <> 'open');
END;
$$;

-- ===========================================================================
-- E. Packing scan
-- ===========================================================================
-- p_scans: [{product_id, batch_id | null, quantity}]. The browser's own check is a convenience: everything is compared here
-- again with the lines, combo parts and batches of the order, under its row lock.
CREATE FUNCTION app.rpc_order_pack_verify(p_order_id uuid, p_expected_updated_at timestamptz, p_scans jsonb, p_manual_checked boolean, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('order_id', p_order_id, 'scans', p_scans, 'manual_checked', coalesce(p_manual_checked, false));
  v_prior jsonb;
  v_o record;
  v_scan jsonb := '{}'::jsonb;
  v_x jsonb;
  v_q numeric;
  v_k text;
  v_bad record;
  v_manual integer;
  v_snapshot jsonb;
  v_units numeric;
  v_batches integer;
  v_id uuid := gen_random_uuid();
  v_result jsonb;
  v_updated timestamptz;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF jsonb_typeof(p_scans) IS DISTINCT FROM 'array' OR jsonb_array_length(p_scans) > 1000 THEN
    RAISE EXCEPTION 'scans required' USING ERRCODE = '22023', DETAIL = 'scans';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'order_pack_verify', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT o.id, o.status, o.order_number, o.updated_at, o.stock_short INTO v_o FROM public.orders o
  WHERE o.tenant_id = v_tenant AND o.id = p_order_id AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  PERFORM app.assert_fresh(v_o.updated_at, p_expected_updated_at);
  -- A packed order is scanned (again) when it never was, or when its batches were replaced since.
  IF v_o.status NOT IN ('confirmed', 'packed') OR (v_o.status = 'packed' AND app.order_pack_verified(v_tenant, v_o.id)) THEN
    RAISE EXCEPTION 'order cannot be packed' USING ERRCODE = 'OM040', DETAIL = v_o.status || '>packed';
  END IF;
  IF v_o.stock_short OR EXISTS (
       SELECT 1 FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.reserved_qty + i.fulfilled_qty - i.returned_qty < i.quantity
         AND EXISTS (SELECT 1 FROM app.order_line_components(v_tenant, i.id))) THEN
    RAISE EXCEPTION 'order does not hold all its stock' USING ERRCODE = 'OM055', DETAIL = 'stock_not_reserved';
  END IF;
  IF EXISTS (SELECT 1 FROM app.order_pack_requirements(v_tenant, v_o.id) r WHERE r.expired) THEN
    RAISE EXCEPTION 'a batch held for this order has expired' USING ERRCODE = 'OM036', DETAIL = 'reserved_batch_expired';
  END IF;

  -- Scans, summed per product and batch.
  FOR v_x IN SELECT e FROM jsonb_array_elements(p_scans) e LOOP
    IF jsonb_typeof(v_x) <> 'object' OR nullif(v_x->>'product_id', '') IS NULL THEN
      RAISE EXCEPTION 'invalid scan' USING ERRCODE = '22023', DETAIL = 'scans';
    END IF;
    v_q := app.json_decimal(v_x->'quantity', 'scans');
    IF v_q IS NULL OR v_q <= 0 THEN
      RAISE EXCEPTION 'invalid scan quantity' USING ERRCODE = '22023', DETAIL = 'scans';
    END IF;
    v_k := (v_x->>'product_id')::uuid::text || '|' || coalesce((nullif(v_x->>'batch_id', '')::uuid)::text, '');
    v_scan := v_scan || jsonb_build_object(v_k, coalesce((v_scan->>v_k)::numeric, 0) + v_q);
  END LOOP;

  SELECT CASE
      WHEN NOT x.known THEN 'unknown_item'
      WHEN x.need IS NULL AND x.batch = '' THEN 'batch_missing'
      WHEN x.need IS NULL THEN 'wrong_batch'
      WHEN x.got > x.need THEN 'over_scanned'
      ELSE 'pack_incomplete' END AS reason INTO v_bad
  FROM (
    SELECT coalesce(r.k, s.k) AS k, r.need, coalesce(s.got, 0) AS got, pg_catalog.split_part(coalesce(r.k, s.k), '|', 2) AS batch,
           EXISTS (SELECT 1 FROM app.order_pack_requirements(v_tenant, v_o.id) q WHERE q.product_id::text = pg_catalog.split_part(coalesce(r.k, s.k), '|', 1)) AS known
    FROM (SELECT q.product_id::text || '|' || coalesce(q.batch_id::text, '') AS k, q.quantity AS need FROM app.order_pack_requirements(v_tenant, v_o.id) q) r
    FULL JOIN (SELECT e.key AS k, e.value::numeric AS got FROM jsonb_each_text(v_scan) e) s ON s.k = r.k
  ) x
  WHERE x.got IS DISTINCT FROM x.need
  -- What was scanned wrongly explains more than what is still missing.
  ORDER BY (x.need IS NOT NULL AND x.got < x.need), x.k LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'scan does not match the order: %', v_bad.reason USING ERRCODE = 'OM055', DETAIL = v_bad.reason;
  END IF;
  -- Lines without a catalog product have nothing to scan; the packer confirms them.
  SELECT count(*) INTO v_manual FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.product_id IS NULL;
  IF v_manual > 0 AND NOT coalesce(p_manual_checked, false) THEN
    RAISE EXCEPTION 'check the items without a barcode' USING ERRCODE = 'OM055', DETAIL = 'manual_check_required';
  END IF;

  SELECT coalesce(jsonb_agg(jsonb_build_object('product_id', r.product_id, 'sku', p.sku, 'batch_id', r.batch_id, 'batch_number', s.batch_number,
           'expiry_date', s.expiry_date, 'quantity', r.quantity::text) ORDER BY p.sku, s.expiry_date, s.batch_number), '[]'::jsonb),
         coalesce(sum(r.quantity), 0), count(r.batch_id) INTO v_snapshot, v_units, v_batches
  FROM app.order_pack_requirements(v_tenant, v_o.id) r
  JOIN public.products p ON p.tenant_id = v_tenant AND p.id = r.product_id
  LEFT JOIN public.stock_batches s ON s.tenant_id = v_tenant AND s.id = r.batch_id;
  INSERT INTO public.order_pack_verifications (id, tenant_id, order_id, fingerprint, snapshot, manual_items, packed_by)
  VALUES (v_id, v_tenant, v_o.id, app.order_pack_fingerprint(v_tenant, v_o.id), v_snapshot, v_manual, app.current_app_user_id());
  UPDATE public.orders o SET status = 'packed', packed_at = pg_catalog.now() WHERE o.tenant_id = v_tenant AND o.id = v_o.id
  RETURNING o.updated_at INTO v_updated;
  v_result := jsonb_build_object('order_id', v_o.id, 'order_number', v_o.order_number, 'verification_id', v_id, 'from_status', v_o.status,
    'status', 'packed', 'packed_at', pg_catalog.now(), 'updated_at', v_updated, 'units', v_units::text, 'batch_count', v_batches, 'manual_items', v_manual);
  PERFORM app.doc_commit(v_tenant, 'order_pack_verify', p_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- ===========================================================================
-- F. Retention
-- ===========================================================================
GRANT SELECT (id, tenant_id, created_at), DELETE ON public.order_import_batches TO retention_worker;
CREATE POLICY order_import_batches_retention ON public.order_import_batches FOR ALL TO retention_worker
  USING (created_at < pg_catalog.now() - interval '90 days') WITH CHECK (false);
SELECT app.p37_patch('jobs.run_retention_cleanup()'::regprocedure,
  '''notification_delivery_logs'', ''catalog_import_batches'']', '''notification_delivery_logs'', ''catalog_import_batches'', ''order_import_batches'']');

-- ===========================================================================
-- Ownership, grants, assertions
-- ===========================================================================
DROP FUNCTION app.p37_patch(regprocedure, text, text, integer);

GRANT CREATE ON SCHEMA app TO ledger_writer;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.proname FROM pg_proc p
    WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'order_create_core', 'rpc_order_import_begin', 'rpc_order_import_commit', 'order_pack_requirements', 'order_pack_fingerprint', 'order_pack_verified',
      'order_pack_gate', 'pick_list_problems', 'rpc_pick_list_create', 'rpc_pick_list_close', 'rpc_order_pack_verify')
  LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || r.f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'ALTER FUNCTION ' || r.f || ' OWNER TO ledger_writer';
    -- The four read helpers run with the caller's own row policies.
    IF r.proname LIKE 'rpc\_%' OR r.proname IN ('order_pack_requirements', 'order_pack_fingerprint', 'order_pack_verified', 'pick_list_problems') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION ' || r.f || ' TO app_runtime';
    END IF;
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;
-- Called by app.pick_list_problems when a session asks which orders are in the way; reads under the caller's row policies.
GRANT EXECUTE ON FUNCTION app.order_line_components(uuid, uuid) TO app_runtime;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proname LIKE 'rpc\_%' AS rpc,
           has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime,
           has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE') AS browser
    FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'rpc_order_create', 'order_create_core', 'rpc_order_import_begin', 'rpc_order_import_commit', 'order_pack_gate', 'rpc_pick_list_create',
      'rpc_pick_list_close', 'rpc_order_pack_verify', 'rpc_order_transition', 'rpc_shipment_create')
  LOOP
    IF r.owner <> 'ledger_writer' OR r.runtime <> r.rpc OR r.browser OR r.prosecdef <> r.rpc THEN
      RAISE EXCEPTION '% has unexpected owner or grants', r.f;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid IN ('public.order_import_batches'::regclass, 'public.pick_lists'::regclass, 'public.pick_list_orders'::regclass,
               'public.order_pack_verifications'::regclass)
             AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
                  OR has_table_privilege('app_runtime', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege('app_runtime', c.oid, 'INSERT,UPDATE')
                  OR has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))) THEN
    RAISE EXCEPTION 'pick list, packing and import tables must have forced RLS and stay read-only for the app role';
  END IF;
  -- The clean-up reaches the import log and nothing else that is new here.
  FOR r IN SELECT c.relname FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
             AND c.relname NOT IN ('sync_logs', 'notification_delivery_logs', 'catalog_import_batches', 'order_import_batches')
             AND has_table_privilege('retention_worker', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE') LOOP
    RAISE EXCEPTION 'the retention cleanup can change %', r.relname;
  END LOOP;
END $$;

RESET lock_timeout;
