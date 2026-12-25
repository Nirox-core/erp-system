-- My stores, website stock and orders from stores without an API.
--   1. manual_stores: websites the business sells on that have no connection (no sync jobs, no plan quota). Archiving one
--      hides it from new orders and from stock warnings; old orders, order filters and sales totals keep it.
--   2. store_listings: "this SKU is listed on that site" ticked by hand, per SKU per store, with the item link and the quantity
--      someone read on the site. The store is a manual store or a connected channel. Live sync data stays in channel_listings.
--   3. app.store_stock compares what each site shows with the stock we have (SQL twin of lib/marketplace/stock-status.ts).
--   4. orders.manual_store_id + store_order_ref: a website's own order number, unique per store until the order is cancelled.

-- Busy tables are altered below: give up after 5 seconds (nothing is applied) instead of queueing live traffic behind this.
SET lock_timeout = '5s';

-- ===========================================================================
-- A. manual_stores
-- ===========================================================================
CREATE TABLE public.manual_stores (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  name text NOT NULL,
  url text,
  is_active boolean NOT NULL DEFAULT true,
  deleted_at timestamptz,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT manual_stores_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT manual_stores_name_check CHECK (name = btrim(name) AND name ~ '^[[:print:]]{1,80}$'),
  CONSTRAINT manual_stores_url_https CHECK (url IS NULL OR url ~* '^https://'),
  CONSTRAINT manual_stores_url_length CHECK (url IS NULL OR char_length(url) <= 500),
  -- One state in two columns: archived = switched off and soft-deleted.
  CONSTRAINT manual_stores_archive_shape CHECK (is_active = (deleted_at IS NULL))
);
CREATE UNIQUE INDEX manual_stores_tenant_name_live_key ON public.manual_stores (tenant_id, lower(name)) WHERE deleted_at IS NULL;

-- ===========================================================================
-- B. store_listings
-- ===========================================================================
CREATE TABLE public.store_listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  manual_store_id uuid,
  channel_connection_id uuid,
  is_listed boolean NOT NULL DEFAULT true,
  item_url text,
  website_qty integer,
  last_checked_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  last_checked_at timestamptz,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT store_listings_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT store_listings_one_store CHECK (num_nonnulls(manual_store_id, channel_connection_id) = 1),
  CONSTRAINT store_listings_url_https CHECK (item_url IS NULL OR item_url ~* '^https://'),
  CONSTRAINT store_listings_url_length CHECK (item_url IS NULL OR char_length(item_url) <= 500),
  CONSTRAINT store_listings_qty_range CHECK (website_qty IS NULL OR website_qty BETWEEN 0 AND 1000000),
  -- A quantity belongs to a ticked listing and always says when it was read.
  CONSTRAINT store_listings_qty_listed CHECK (is_listed OR website_qty IS NULL),
  CONSTRAINT store_listings_checked_shape CHECK (
    (website_qty IS NULL) = (last_checked_at IS NULL) AND (last_checked_by IS NULL OR last_checked_at IS NOT NULL)),
  CONSTRAINT store_listings_product_fkey FOREIGN KEY (tenant_id, product_id)
    REFERENCES public.products (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT store_listings_store_fkey FOREIGN KEY (tenant_id, manual_store_id)
    REFERENCES public.manual_stores (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT store_listings_connection_fkey FOREIGN KEY (tenant_id, channel_connection_id)
    REFERENCES public.channel_connections (tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX store_listings_manual_key ON public.store_listings (tenant_id, manual_store_id, product_id)
  WHERE manual_store_id IS NOT NULL;
CREATE UNIQUE INDEX store_listings_channel_key ON public.store_listings (tenant_id, channel_connection_id, product_id)
  WHERE channel_connection_id IS NOT NULL;
CREATE INDEX store_listings_tenant_product_idx ON public.store_listings (tenant_id, product_id) WHERE is_listed;

-- Who made the row and who read the quantity, and when, come from the session, never from the statement.
CREATE FUNCTION app.tg_manual_stores_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.created_by := coalesce(app.current_app_user_id(), NEW.created_by);
  RETURN NEW;
END;
$$;

CREATE FUNCTION app.tg_store_listings_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_user uuid := app.current_app_user_id();
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_by := coalesce(v_user, NEW.created_by);
  END IF;
  IF NEW.is_listed AND NEW.manual_store_id IS NOT NULL AND (TG_OP = 'INSERT' OR NOT OLD.is_listed)
     AND EXISTS (SELECT 1 FROM public.manual_stores s
                 WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.manual_store_id AND s.deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'this store is archived' USING ERRCODE = 'OM043', DETAIL = 'store_archived';
  END IF;
  IF NOT NEW.is_listed THEN
    NEW.website_qty := NULL;
  END IF;
  IF NEW.website_qty IS NULL THEN
    NEW.last_checked_at := NULL;
    NEW.last_checked_by := NULL;
  ELSIF TG_OP = 'INSERT' OR NEW.website_qty IS DISTINCT FROM OLD.website_qty
        OR NEW.last_checked_at IS DISTINCT FROM OLD.last_checked_at THEN
    NEW.last_checked_at := pg_catalog.now();
    NEW.last_checked_by := coalesce(v_user, NEW.last_checked_by);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_manual_stores_stamp(), app.tg_store_listings_stamp() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER manual_stores_05_guard BEFORE INSERT OR UPDATE ON public.manual_stores
FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager');
CREATE TRIGGER manual_stores_10_stamp BEFORE INSERT ON public.manual_stores
FOR EACH ROW EXECUTE FUNCTION app.tg_manual_stores_stamp();
CREATE TRIGGER manual_stores_updated_at BEFORE UPDATE ON public.manual_stores
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER store_listings_05_guard BEFORE INSERT OR UPDATE ON public.store_listings
FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard(
  'roles=tenant_admin|operations_manager', 'product_id=products', 'manual_store_id=manual_stores',
  'channel_connection_id=channel_connections');
CREATE TRIGGER store_listings_10_stamp BEFORE INSERT OR UPDATE ON public.store_listings
FOR EACH ROW EXECUTE FUNCTION app.tg_store_listings_stamp();
CREATE TRIGGER store_listings_updated_at BEFORE UPDATE ON public.store_listings
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['manual_stores', 'store_listings'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role, app_runtime', t);
    -- Every role may read (channels.view); only listings.manage roles write.
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))',
                   t || '_tenant_isolation', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO app_runtime
      WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'))$p$, t || '_write_roles_insert', t);
    EXECUTE format($p$CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO app_runtime
      USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'))
      WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'))$p$, t || '_write_roles_update', t);
  END LOOP;
END $$;
-- No DELETE, and a listing never moves to another product or store.
GRANT SELECT ON public.manual_stores, public.store_listings TO app_runtime;
GRANT INSERT (tenant_id, name, url), UPDATE (name, url, is_active, deleted_at) ON public.manual_stores TO app_runtime;
GRANT INSERT (tenant_id, product_id, manual_store_id, channel_connection_id, is_listed, item_url, website_qty),
      UPDATE (is_listed, item_url, website_qty, last_checked_at) ON public.store_listings TO app_runtime;
-- The order RPC and the tenant guard on orders read the store.
GRANT SELECT ON public.manual_stores TO ledger_writer;

-- ===========================================================================
-- C. Orders from a manual store
-- ===========================================================================
ALTER TABLE public.orders
  ADD COLUMN manual_store_id uuid,
  ADD COLUMN store_order_ref text,
  ADD CONSTRAINT orders_manual_store_fkey FOREIGN KEY (tenant_id, manual_store_id) REFERENCES public.manual_stores (tenant_id, id),
  ADD CONSTRAINT orders_store_ref_pair CHECK (
    (manual_store_id IS NULL AND store_order_ref IS NULL)
    OR (manual_store_id IS NOT NULL AND store_order_ref IS NOT NULL AND btrim(store_order_ref) <> '')),
  ADD CONSTRAINT orders_store_ref_format CHECK (store_order_ref IS NULL OR store_order_ref ~ '^[[:print:]]{1,120}$');
-- Also serves the store filter and the sales-by-store totals.
CREATE UNIQUE INDEX orders_tenant_store_ref_key ON public.orders (tenant_id, manual_store_id, lower(btrim(store_order_ref)))
  WHERE manual_store_id IS NOT NULL AND status <> 'cancelled';

DROP TRIGGER orders_05_guard ON public.orders;
CREATE TRIGGER orders_05_guard BEFORE INSERT OR UPDATE ON public.orders
FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard(
  'warehouse_id=warehouses', 'b2b_account_id=b2b_accounts', 'channel_connection_id=channel_connections',
  'tax_profile_id=tax_profiles', 'pos_session_id=pos_sessions', 'manual_store_id=manual_stores');

-- order_insert and rpc_order_create in full; the only change is the store and its order number.
CREATE OR REPLACE FUNCTION app.order_insert(p_tenant uuid, p_h jsonb, p_lines jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_id uuid;
  v_currency text := p_h->>'currency';
  v_base text := app.tenant_base_currency(p_tenant);
  v_rate numeric;
  v_grand numeric := (p_h->>'grand_total')::numeric;
BEGIN
  IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'invalid currency' USING ERRCODE = '22023', DETAIL = 'currency';
  END IF;
  IF nullif(p_h->>'locked_exchange_rate', '') IS NOT NULL THEN
    v_rate := (p_h->>'locked_exchange_rate')::numeric;
  ELSIF coalesce((p_h->>'lenient_fx')::boolean, false) THEN
    BEGIN
      v_rate := app.fx_rate(p_tenant, v_currency, v_base);
    EXCEPTION WHEN SQLSTATE 'OM045' THEN
      v_rate := NULL;  -- marketplace import never fails on a missing rate; base total stays empty
    END;
  ELSE
    v_rate := app.fx_rate(p_tenant, v_currency, v_base);
  END IF;

  INSERT INTO public.orders (
    tenant_id, channel, source, external_order_id, order_number, status, payment_type, payment_status,
    warehouse_id, b2b_account_id, channel_connection_id, pos_session_id, currency, base_currency, exchange_rate,
    subtotal, discount_total, tax_total, shipping_total, rounding_adjustment, grand_total, base_grand_total,
    tax_profile_id, tax_regime, prices_include_tax, place_of_supply, supply_type,
    customer_name, customer_phone, customer_email, customer_tax_id, billing_address, shipping_address,
    sla_due_at, placed_at, notes, external_status, metadata, created_by,
    confirmed_at, delivered_at, manual_store_id, store_order_ref
  ) VALUES (
    p_tenant, p_h->>'channel', p_h->>'source', nullif(p_h->>'external_order_id', ''), nullif(p_h->>'order_number', ''),
    p_h->>'status', p_h->>'payment_type', coalesce(p_h->>'payment_status', 'unpaid'),
    nullif(p_h->>'warehouse_id', '')::uuid, nullif(p_h->>'b2b_account_id', '')::uuid,
    nullif(p_h->>'channel_connection_id', '')::uuid, nullif(p_h->>'pos_session_id', '')::uuid,
    v_currency, v_base, v_rate,
    (p_h->>'subtotal')::numeric, coalesce((p_h->>'discount_total')::numeric, 0), (p_h->>'tax_total')::numeric,
    coalesce((p_h->>'shipping_total')::numeric, 0), coalesce((p_h->>'rounding_adjustment')::numeric, 0), v_grand,
    CASE WHEN v_rate IS NULL THEN NULL ELSE pg_catalog.round(v_grand * v_rate, app.currency_minor_units(v_base)) END,
    nullif(p_h->>'tax_profile_id', '')::uuid, nullif(p_h->>'tax_regime', ''), coalesce((p_h->>'prices_include_tax')::boolean, false),
    nullif(p_h->>'place_of_supply', ''), nullif(p_h->>'supply_type', ''),
    nullif(p_h->>'customer_name', ''), nullif(p_h->>'customer_phone', ''), nullif(p_h->>'customer_email', ''),
    nullif(p_h->>'customer_tax_id', ''), coalesce(p_h->'billing_address', '{}'::jsonb), coalesce(p_h->'shipping_address', '{}'::jsonb),
    nullif(p_h->>'sla_due_at', '')::timestamptz, coalesce(nullif(p_h->>'placed_at', '')::timestamptz, pg_catalog.now()),
    nullif(p_h->>'notes', ''), nullif(p_h->>'external_status', ''), coalesce(p_h->'metadata', '{}'::jsonb),
    app.current_app_user_id(),
    CASE WHEN p_h->>'status' IN ('confirmed', 'packed', 'shipped', 'delivered') THEN pg_catalog.now() END,
    CASE WHEN p_h->>'status' = 'delivered' THEN pg_catalog.now() END,
    nullif(p_h->>'manual_store_id', '')::uuid, nullif(p_h->>'store_order_ref', '')
  )
  RETURNING id INTO v_id;

  INSERT INTO public.order_items (
    tenant_id, order_id, line_no, product_id, external_line_id, external_sku, sku, name, hsn_sac, uom,
    quantity, unit_price, discount, taxable_value, tax_rate, tax_amount, tax_components, line_total, tax_code
  )
  SELECT p_tenant, v_id, (l->>'line_no')::integer, nullif(l->>'product_id', '')::uuid,
         nullif(l->>'external_line_id', ''), nullif(l->>'external_sku', ''), nullif(l->>'sku', ''), l->>'name',
         nullif(l->>'hsn_sac', ''), coalesce(nullif(l->>'uom', ''), 'ea'),
         (l->>'quantity')::numeric, (l->>'unit_price')::numeric, coalesce((l->>'discount')::numeric, 0),
         (l->>'taxable_value')::numeric, coalesce((l->>'tax_rate')::numeric, 0), coalesce((l->>'tax_amount')::numeric, 0),
         coalesce(l->'tax_components', '[]'::jsonb), (l->>'line_total')::numeric, nullif(l->>'tax_code', '')
  FROM jsonb_array_elements(p_lines) l;
  PERFORM app.document_tax_notes_add(p_tenant, v_id, NULL, p_lines);
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION app.rpc_order_create(p_order jsonb, p_idempotency_key text)
 RETURNS TABLE(order_id uuid, order_number text, status text, stock_short boolean, replayed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_order IS NULL OR jsonb_typeof(p_order) <> 'object' THEN
    RAISE EXCEPTION 'order payload required' USING ERRCODE = '22023', DETAIL = 'order';
  END IF;
  IF v_channel IS NULL OR v_channel NOT IN ('manual', 'b2b_wholesale', 'crm_direct') THEN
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
    'metadata', jsonb_strip_nulls(jsonb_build_object('reverse_charge', (p_order->>'reverse_charge')::boolean))),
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
$function$;

-- ===========================================================================
-- D. Stock compared with what each site shows (security invoker: the caller's RLS applies)
-- ===========================================================================
-- Units we can sell now from the given locations (none = all). `available` already leaves out reserved units; a combo counts
-- the sets its shared components can still make. NULL = nothing to count (untracked SKU, or a combo of untracked items).
CREATE FUNCTION app.sellable_units(p_tenant uuid, p_product uuid, p_warehouses uuid[] DEFAULT NULL)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p.is_bundle THEN
      CASE WHEN EXISTS (
        SELECT 1 FROM public.product_bundle_items b
        JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id AND c.track_inventory
        WHERE b.tenant_id = p.tenant_id AND b.bundle_product_id = p.id)
      THEN app.bundle_available_qty(p.tenant_id, p.id, p_warehouses) END
    WHEN p.track_inventory THEN coalesce((
      SELECT sum(sb.available) FROM public.stock_balances sb
      WHERE sb.tenant_id = p.tenant_id AND sb.product_id = p.id
        AND (coalesce(pg_catalog.cardinality(p_warehouses), 0) = 0 OR sb.warehouse_id = ANY (p_warehouses))), 0)
  END
  FROM public.products p WHERE p.tenant_id = p_tenant AND p.id = p_product;
$$;

-- Twin of computePushQuantity (lib/marketplace/stock-math.ts): whole units, minus the buffer, never below 0, up to the cap.
CREATE FUNCTION app.push_quantity(p_units numeric, p_buffer integer, p_max integer)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN p_units IS NULL THEN p_max
    ELSE least(greatest(pg_catalog.floor(p_units) - p_buffer, 0), coalesce(p_max, 1000000))::integer END;
$$;

-- One row per SKU per store it is listed on: ticked by hand, or live through sync (drafts and errors are not listings).
-- shown_qty is the quantity last sent for a live channel listing, else the quantity read on the site. NULL p_products = all.
CREATE FUNCTION app.store_stock(p_products uuid[] DEFAULT NULL)
RETURNS TABLE (product_id uuid, manual_store_id uuid, channel_connection_id uuid, store_name text, hand_listed boolean,
               live boolean, available numeric, shown_qty integer, expected_qty integer, status text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH me AS (SELECT app.current_tenant_id() AS tenant),
  hand AS (
    SELECT sl.product_id, sl.manual_store_id, sl.channel_connection_id, sl.website_qty
    FROM public.store_listings sl
    WHERE sl.tenant_id = (SELECT tenant FROM me) AND sl.is_listed AND (p_products IS NULL OR sl.product_id = ANY (p_products))
  ),
  live AS (
    SELECT l.product_id, l.channel_connection_id, l.last_pushed_qty, m.buffer_stock, m.max_listing_qty
    FROM public.channel_listings l
    JOIN public.sku_mappings m ON m.tenant_id = l.tenant_id AND m.id = l.sku_mapping_id
    WHERE l.tenant_id = (SELECT tenant FROM me) AND l.status = 'live' AND (p_products IS NULL OR l.product_id = ANY (p_products))
  ),
  listed AS (
    SELECT h.product_id, h.manual_store_id, NULL::uuid AS connection_id, s.name AS store_name, true AS hand_listed, false AS live,
           h.website_qty AS shown, NULL::uuid[] AS warehouses, NULL::integer AS buffer, NULL::integer AS cap
    FROM hand h
    JOIN public.manual_stores s ON s.tenant_id = (SELECT tenant FROM me) AND s.id = h.manual_store_id AND s.deleted_at IS NULL
    UNION ALL
    SELECT x.product_id, NULL, c.id, coalesce(c.display_name, pg_catalog.initcap(pg_catalog.replace(c.channel, '_', ' ')) || ' ' || c.region),
           x.hand_listed, x.live, x.shown, c.stock_warehouse_ids, coalesce(x.buffer_stock, c.buffer_stock), coalesce(x.max_listing_qty, c.max_listing_qty)
    FROM (
      SELECT coalesce(l.product_id, h.product_id) AS product_id, coalesce(l.channel_connection_id, h.channel_connection_id) AS connection_id,
             h.product_id IS NOT NULL AS hand_listed, l.product_id IS NOT NULL AS live,
             CASE WHEN l.product_id IS NOT NULL THEN l.last_pushed_qty ELSE h.website_qty END AS shown,
             l.buffer_stock, l.max_listing_qty
      FROM live l
      FULL JOIN (SELECT * FROM hand WHERE channel_connection_id IS NOT NULL) h
        ON h.product_id = l.product_id AND h.channel_connection_id = l.channel_connection_id
    ) x
    JOIN public.channel_connections c ON c.tenant_id = (SELECT tenant FROM me) AND c.id = x.connection_id
  ),
  measured AS (
    SELECT li.*, pg_catalog.floor(u.units) AS units,
           CASE WHEN li.live THEN app.push_quantity(u.units, li.buffer, li.cap) END AS expected,
           EXISTS (SELECT 1 FROM public.stock_alerts a
                   WHERE a.tenant_id = p.tenant_id AND a.product_id = p.id AND a.status = 'open') AS low
    FROM listed li
    JOIN public.products p ON p.tenant_id = (SELECT tenant FROM me) AND p.id = li.product_id AND p.deleted_at IS NULL
    CROSS JOIN LATERAL (SELECT app.sellable_units(p.tenant_id, p.id, li.warehouses) AS units) u
  )
  SELECT m.product_id, m.manual_store_id, m.connection_id, m.store_name, m.hand_listed, m.live, m.units, m.shown, m.expected,
    CASE
      WHEN m.shown IS NULL THEN 'not_checked'
      WHEN m.units <= 0 AND m.shown > 0 THEN 'out_of_stock'
      WHEN m.shown > m.units THEN 'too_many'
      WHEN m.expected IS NOT NULL AND m.shown <> m.expected THEN 'mismatch'
      WHEN m.low THEN 'low_stock'
      WHEN NOT m.live AND m.shown < m.units THEN 'fewer'
      ELSE 'ok'
    END
  FROM measured m;
$$;

-- ===========================================================================
-- E. Grants, assertions
-- ===========================================================================
REVOKE ALL ON FUNCTION app.sellable_units(uuid, uuid, uuid[]), app.push_quantity(numeric, integer, integer), app.store_stock(uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.sellable_units(uuid, uuid, uuid[]), app.push_quantity(numeric, integer, integer), app.store_stock(uuid[])
  TO app_runtime;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef,
                  has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
           FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN ('rpc_order_create', 'order_insert')
  LOOP
    IF r.owner <> 'ledger_writer' OR r.anon OR r.runtime <> (r.proname = 'rpc_order_create') OR r.prosecdef <> (r.proname = 'rpc_order_create') THEN
      RAISE EXCEPTION '% has unexpected owner or grants', r.proname;
    END IF;
  END LOOP;
  IF has_table_privilege('app_runtime', 'public.manual_stores', 'DELETE') OR has_table_privilege('app_runtime', 'public.store_listings', 'DELETE')
     OR has_column_privilege('app_runtime', 'public.store_listings', 'product_id', 'UPDATE')
     OR has_column_privilege('app_runtime', 'public.store_listings', 'last_checked_by', 'UPDATE')
     OR has_table_privilege('service_role', 'public.store_listings', 'SELECT') THEN
    RAISE EXCEPTION 'store tables have unexpected grants';
  END IF;
END $$;

RESET lock_timeout;
