-- Phase 6.6 Part 1: virtual bundles / combos end-to-end.
--
--  R1  Recipe rules: at most 50 components per bundle, whole quantities 1..9999, components must be
--      live, non-bundle, stock-tracked SKUs (no nesting, no self-reference). A tracked SKU that is a
--      live bundle component cannot stop tracking inventory.
--  R2  Virtual availability: app.bundle_available_by_warehouse / app.bundle_available_qty compute
--      floor(min(component_available / qty_per_bundle)) per warehouse (0 when a component has no
--      balance row or the bundle has no components). Bundles never hold a stock_balances row.
--  R3  Recipe snapshot: public.order_item_components is written by an AFTER INSERT trigger on
--      order_items for every channel (manual, POS, B2B, marketplace ingestion, quote conversion).
--      The order / invoice keep ONE combo line; stock moves follow the snapshot, so a later recipe
--      edit never changes fulfilment, cancellation or returns of an existing order.
--  R4  app.order_stock_apply reads the snapshot; balances are locked in ascending product order
--      (one warehouse per order) before any leg. Returns accept line units (exploded through the
--      snapshot) or component units ("c:<component id>" keys), capped per component (OM049).
--  R5  Returns / RTO: rpc_rto_receive accepts per-component Good / Damaged quantities;
--      rpc_stock_return explodes a bundle and books component returns against a referenced order.
--  R6  Marketplace fan-out: the immediate per-row enqueue trigger is replaced by a transaction-level
--      batch flushed by a DEFERRABLE INITIALLY DEFERRED constraint trigger. At commit every affected
--      listing (the moved SKU + every live bundle using it, or a bundle whose recipe changed) is
--      enqueued once, in ascending listing-id order, after all balance locks are held. Concurrent
--      multi-SKU transactions therefore cannot cross-deadlock on the sync_jobs queued-unique index.
--      sync_job_context sends the bundle's per-warehouse buildable quantity ("buildable").
--  R7  Cost: app.bundle_component_costs returns sum(component cost x qty) to tenant_admin /
--      operations_manager only (other roles get no rows), like app.product_costs.
--  R8  CSV import: optional bundle_items column ("SKU_A:1|SKU_B:2"); simple rows apply first,
--      stock-ins in ascending (warehouse, product) order, then bundle creates / recipe updates.
--
--  Error codes: 22023 (DETAIL quantity | items | component_id), OM022 component does not hold stock,
--  OM049 return exceeds shipped component quantity.

-- ===========================================================================
-- R1: recipe rules
-- ===========================================================================
ALTER TABLE public.product_bundle_items
  ADD CONSTRAINT product_bundle_items_qty_whole
    CHECK (quantity = pg_catalog.trunc(quantity) AND quantity BETWEEN 1 AND 9999) NOT VALID;

CREATE OR REPLACE FUNCTION app.tg_bundle_items_validate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_comp record;
  v_count integer;
BEGIN
  IF NEW.quantity IS NULL OR NEW.quantity <> pg_catalog.trunc(NEW.quantity) OR NEW.quantity < 1 OR NEW.quantity > 9999 THEN
    RAISE EXCEPTION 'component quantity must be a whole number from 1 to 9999' USING ERRCODE = '22023', DETAIL = 'quantity';
  END IF;
  -- One recipe writer per bundle at a time, so the component cap holds under concurrency.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bundle_recipe:' || NEW.bundle_product_id::text, 0));
  -- RLS limits these lookups to the session's own tenant: a foreign id reads as "not found".
  IF NOT EXISTS (
    SELECT 1 FROM public.products p
    WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.bundle_product_id
      AND p.is_bundle AND p.deleted_at IS NULL
    FOR SHARE OF p
  ) THEN
    RAISE EXCEPTION 'bundle product not found' USING ERRCODE = 'OM002';
  END IF;
  SELECT p.is_bundle, p.track_inventory INTO v_comp
  FROM public.products p
  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.component_product_id AND p.deleted_at IS NULL
  FOR SHARE OF p;
  IF NOT FOUND OR v_comp.is_bundle THEN
    RAISE EXCEPTION 'component product not found or is a bundle' USING ERRCODE = 'OM002';
  END IF;
  IF NOT v_comp.track_inventory THEN
    RAISE EXCEPTION 'component does not hold stock' USING ERRCODE = 'OM022', DETAIL = 'component_product_id';
  END IF;
  SELECT count(*) INTO v_count FROM public.product_bundle_items b
  WHERE b.tenant_id = NEW.tenant_id AND b.bundle_product_id = NEW.bundle_product_id AND b.id <> NEW.id;
  IF v_count >= 50 THEN
    RAISE EXCEPTION 'a bundle holds at most 50 components' USING ERRCODE = '22023', DETAIL = 'items';
  END IF;
  RETURN NEW;
END;
$$;

-- A live bundle component must keep tracking stock (its availability drives the bundle's).
CREATE FUNCTION app.tg_products_component_tracking()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF OLD.track_inventory AND NOT NEW.track_inventory AND EXISTS (
       SELECT 1 FROM public.product_bundle_items bi
       JOIN public.products b ON b.tenant_id = bi.tenant_id AND b.id = bi.bundle_product_id
       WHERE bi.tenant_id = NEW.tenant_id AND bi.component_product_id = NEW.id AND b.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'product is a bundle component' USING ERRCODE = 'OM020', DETAIL = 'bundle_component';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_products_component_tracking() FROM PUBLIC;
CREATE TRIGGER products_12_component_tracking
BEFORE UPDATE OF track_inventory ON public.products
FOR EACH ROW EXECUTE FUNCTION app.tg_products_component_tracking();

-- ===========================================================================
-- R2: virtual availability (SECURITY INVOKER: RLS keeps every read in the caller's tenant)
-- ===========================================================================
-- p_warehouses NULL or empty = every location of the tenant. Untracked components (legacy rows from
-- before R1) do not limit the count; a bundle without tracked components builds 0.
CREATE FUNCTION app.bundle_available_by_warehouse(p_tenant uuid, p_bundle uuid, p_warehouses uuid[] DEFAULT NULL)
RETURNS TABLE (warehouse_id uuid, available numeric)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT w.id,
         coalesce((
           SELECT min(pg_catalog.floor(greatest(coalesce(b.available, 0), 0) / bi.quantity))
           FROM public.product_bundle_items bi
           JOIN public.products c ON c.tenant_id = bi.tenant_id AND c.id = bi.component_product_id AND c.track_inventory
           LEFT JOIN public.stock_balances b
             ON b.tenant_id = bi.tenant_id AND b.warehouse_id = w.id AND b.product_id = bi.component_product_id
           WHERE bi.tenant_id = p_tenant AND bi.bundle_product_id = p_bundle), 0)
  FROM public.warehouses w
  WHERE w.tenant_id = p_tenant
    AND (p_warehouses IS NULL OR pg_catalog.cardinality(p_warehouses) = 0 OR w.id = ANY (p_warehouses));
$$;

CREATE FUNCTION app.bundle_available_qty(p_tenant uuid, p_bundle uuid, p_warehouses uuid[] DEFAULT NULL)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT coalesce(sum(a.available), 0) FROM app.bundle_available_by_warehouse(p_tenant, p_bundle, p_warehouses) a;
$$;

REVOKE ALL ON FUNCTION app.bundle_available_by_warehouse(uuid, uuid, uuid[]), app.bundle_available_qty(uuid, uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.bundle_available_by_warehouse(uuid, uuid, uuid[]), app.bundle_available_qty(uuid, uuid, uuid[])
  TO app_runtime, ledger_writer, sync_runner;

-- ===========================================================================
-- R7: derived bundle cost (cost-aware roles only; everyone else gets no rows)
-- ===========================================================================
CREATE FUNCTION app.bundle_component_costs(p_product_ids uuid[])
RETURNS TABLE (product_id uuid, component_cost numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
BEGIN
  IF coalesce(app.current_role(), '') NOT IN ('tenant_admin', 'operations_manager') THEN
    RETURN;
  END IF;
  IF p_product_ids IS NULL OR pg_catalog.cardinality(p_product_ids) > 10000 THEN
    RAISE EXCEPTION 'too many products' USING ERRCODE = '22023', DETAIL = 'product_ids';
  END IF;
  -- Unknown when any component has no cost (same rule as app.quote_apply_margin).
  RETURN QUERY
  SELECT b.bundle_product_id,
         CASE WHEN count(*) = count(c.cost_price) THEN pg_catalog.round(sum(c.cost_price * b.quantity), 4) END
  FROM public.product_bundle_items b
  JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id
  WHERE b.tenant_id = v_tenant AND b.bundle_product_id = ANY (p_product_ids)
  GROUP BY b.bundle_product_id;
END;
$$;

-- ===========================================================================
-- R3: recipe snapshot per order line
-- ===========================================================================
CREATE TABLE public.order_item_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  order_id uuid NOT NULL,
  order_item_id uuid NOT NULL,
  component_product_id uuid NOT NULL,
  sku text NOT NULL,
  name text NOT NULL,
  uom text NOT NULL DEFAULT 'ea',
  qty_per_bundle numeric(14, 4) NOT NULL,
  total_component_qty numeric(14, 4) NOT NULL,
  returned_qty numeric(14, 4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_item_components_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT order_item_components_unique UNIQUE (tenant_id, order_item_id, component_product_id),
  CONSTRAINT order_item_components_order_fkey
    FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT order_item_components_item_fkey
    FOREIGN KEY (tenant_id, order_item_id) REFERENCES public.order_items (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT order_item_components_product_fkey
    FOREIGN KEY (tenant_id, component_product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_item_components_qty CHECK (
    qty_per_bundle > 0 AND total_component_qty > 0 AND returned_qty >= 0 AND returned_qty <= total_component_qty),
  CONSTRAINT order_item_components_text CHECK (
    char_length(sku) BETWEEN 1 AND 120 AND char_length(btrim(name)) BETWEEN 1 AND 300 AND uom ~ '^[a-z]{1,10}$')
);
CREATE INDEX order_item_components_tenant_order_idx ON public.order_item_components (tenant_id, order_id);
CREATE INDEX order_item_components_tenant_product_idx ON public.order_item_components (tenant_id, component_product_id);

CREATE TRIGGER order_item_components_updated_at
BEFORE UPDATE ON public.order_item_components
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER order_item_components_05_guard
BEFORE INSERT OR UPDATE ON public.order_item_components
FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('order_id=orders', 'order_item_id=order_items', 'component_product_id=products');

-- The snapshot is immutable; only the returned quantity moves, and only upwards.
CREATE FUNCTION app.tg_order_item_components_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.order_id, NEW.order_item_id, NEW.component_product_id, NEW.sku, NEW.name, NEW.uom,
      NEW.qty_per_bundle, NEW.total_component_qty, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.order_id, OLD.order_item_id, OLD.component_product_id, OLD.sku, OLD.name, OLD.uom,
      OLD.qty_per_bundle, OLD.total_component_qty, OLD.created_at) THEN
    RAISE EXCEPTION 'bundle recipe snapshot is immutable' USING ERRCODE = '42501';
  END IF;
  IF NEW.returned_qty < OLD.returned_qty THEN
    RAISE EXCEPTION 'returned quantity cannot decrease' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_order_item_components_immutable() FROM PUBLIC;
CREATE TRIGGER order_item_components_10_immutable
BEFORE UPDATE ON public.order_item_components
FOR EACH ROW EXECUTE FUNCTION app.tg_order_item_components_immutable();

-- Snapshot the live recipe when a bundle line is written (every order path goes through order_insert).
CREATE FUNCTION app.tg_order_items_snapshot_components()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.order_item_components (
    tenant_id, order_id, order_item_id, component_product_id, sku, name, uom, qty_per_bundle, total_component_qty
  )
  SELECT NEW.tenant_id, NEW.order_id, NEW.id, b.component_product_id, c.sku, c.name, c.uom, b.quantity,
         pg_catalog.round(NEW.quantity * b.quantity, 4)
  FROM public.products p
  JOIN public.product_bundle_items b ON b.tenant_id = p.tenant_id AND b.bundle_product_id = p.id
  JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id AND c.track_inventory
  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id AND p.is_bundle;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_order_items_snapshot_components() FROM PUBLIC;
CREATE TRIGGER order_items_20_snapshot_components
AFTER INSERT ON public.order_items
FOR EACH ROW WHEN (NEW.product_id IS NOT NULL)
EXECUTE FUNCTION app.tg_order_items_snapshot_components();

-- Backfill existing bundle lines from today's recipe (best available record for pre-6.6 orders).
INSERT INTO public.order_item_components (
  tenant_id, order_id, order_item_id, component_product_id, sku, name, uom, qty_per_bundle, total_component_qty, returned_qty
)
SELECT i.tenant_id, i.order_id, i.id, b.component_product_id, c.sku, c.name, c.uom, b.quantity,
       pg_catalog.round(i.quantity * b.quantity, 4),
       least(pg_catalog.round(i.returned_qty * b.quantity, 4), pg_catalog.round(i.quantity * b.quantity, 4))
FROM public.order_items i
JOIN public.products p ON p.tenant_id = i.tenant_id AND p.id = i.product_id AND p.is_bundle
JOIN public.product_bundle_items b ON b.tenant_id = p.tenant_id AND b.bundle_product_id = p.id
JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id AND c.track_inventory
ON CONFLICT (tenant_id, order_item_id, component_product_id) DO NOTHING;

ALTER TABLE public.order_item_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_item_components FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_item_components FROM PUBLIC, anon, authenticated, app_runtime;
GRANT SELECT ON public.order_item_components TO app_runtime;
GRANT SELECT, INSERT ON public.order_item_components TO ledger_writer;
GRANT UPDATE (returned_qty, updated_at) ON public.order_item_components TO ledger_writer;
CREATE POLICY order_item_components_tenant_isolation ON public.order_item_components
  FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));
-- Same read scope as order_items: a sales rep sees components of the orders they can see.
CREATE POLICY order_item_components_read_scope ON public.order_item_components AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff', 'viewer')
         OR EXISTS (SELECT 1 FROM public.orders o
                    WHERE o.tenant_id = order_item_components.tenant_id AND o.id = order_item_components.order_id));
-- Marketplace ingestion (queue worker, no request context): same pattern as order_items.
CREATE POLICY order_item_components_ledger_worker ON public.order_item_components FOR ALL TO ledger_writer
  USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)));

-- RTO receipt lines may name one physical component of a combo line.
ALTER TABLE public.rto_receipt_items
  ADD COLUMN order_item_component_id uuid,
  ADD CONSTRAINT rto_receipt_items_component_fkey
    FOREIGN KEY (tenant_id, order_item_component_id) REFERENCES public.order_item_components (tenant_id, id) ON DELETE RESTRICT;
ALTER TABLE public.rto_receipt_items DROP CONSTRAINT rto_receipt_items_item_key;
CREATE UNIQUE INDEX rto_receipt_items_item_key
  ON public.rto_receipt_items (tenant_id, receipt_id, order_item_id, order_item_component_id) NULLS NOT DISTINCT;

-- ===========================================================================
-- R4: stock-holding components of one order line (snapshot for bundles)
-- ===========================================================================
CREATE FUNCTION app.order_line_components(p_tenant uuid, p_item uuid)
RETURNS TABLE (product_id uuid, factor numeric, component_id uuid)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT i.product_id, 1::numeric, NULL::uuid
  FROM public.order_items i
  JOIN public.products p ON p.tenant_id = i.tenant_id AND p.id = i.product_id
  WHERE i.tenant_id = p_tenant AND i.id = p_item AND NOT p.is_bundle AND p.track_inventory
  UNION ALL
  SELECT c.component_product_id, c.qty_per_bundle, c.id
  FROM public.order_item_components c
  WHERE c.tenant_id = p_tenant AND c.order_item_id = p_item;
$$;

-- Whole sets returned on a combo line: the least-returned component decides (4 dp, rounded down).
CREATE FUNCTION app.order_line_sync_returned(p_tenant uuid, p_item uuid)
RETURNS void
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  UPDATE public.order_items i
  SET returned_qty = least(i.fulfilled_qty, (
        SELECT pg_catalog.trunc(min(c.returned_qty / c.qty_per_bundle), 4)
        FROM public.order_item_components c
        WHERE c.tenant_id = p_tenant AND c.order_item_id = p_item))
  WHERE i.tenant_id = p_tenant AND i.id = p_item
    AND EXISTS (SELECT 1 FROM public.order_item_components c WHERE c.tenant_id = p_tenant AND c.order_item_id = p_item);
$$;

-- 018 function, now driven by the recipe snapshot.
--   reserve  : available -> reserved for the unreserved, unfulfilled remainder
--   release  : reserved -> available
--   fulfil   : reserved -> out, then available -> out for the rest (sale)
--   unfulfil : out -> reserved (invoice void before dispatch)
--   return   : out -> p_bucket. p_qty NULL = everything still out; else {order_item_id: line units}
--              (a combo line explodes through its snapshot) and / or {"c:<component id>": units}.
--              Every component is capped at its shipped quantity (OM049).
-- Every balance of the order is locked in ascending product order (one warehouse) before any leg,
-- so two orders sharing components serialise instead of deadlocking.
CREATE OR REPLACE FUNCTION app.order_stock_apply(
  p_tenant uuid, p_order uuid, p_mode text, p_op uuid, p_key text, p_leg integer,
  p_allow_short boolean DEFAULT false, p_bucket public.stock_bucket DEFAULT 'available', p_qty jsonb DEFAULT NULL
)
RETURNS TABLE (last_leg integer, short boolean)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_order record;
  v_item record;
  v_comp record;
  v_prod uuid;
  v_leg integer := p_leg;
  v_short boolean := false;
  v_units numeric;
  v_q numeric;
  v_r numeric;
  v_open numeric;
  v_ref text;
  v_reason text;
  v_bundle boolean;
  v_keys integer;
  v_matched integer;
BEGIN
  IF p_mode NOT IN ('reserve', 'release', 'fulfil', 'unfulfil', 'return') THEN
    RAISE EXCEPTION 'invalid stock mode' USING ERRCODE = '22023';
  END IF;
  IF p_qty IS NOT NULL AND (p_mode <> 'return' OR pg_catalog.jsonb_typeof(p_qty) <> 'object') THEN
    RAISE EXCEPTION 'invalid return quantities' USING ERRCODE = '22023', DETAIL = 'quantity';
  END IF;
  SELECT o.id, o.warehouse_id, o.channel, coalesce(o.order_number, o.external_order_id) AS ref
    INTO v_order
  FROM public.orders o WHERE o.tenant_id = p_tenant AND o.id = p_order;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  v_ref := p_order::text;
  v_reason := pg_catalog.left('order ' || coalesce(v_order.ref, p_order::text), 200);

  -- Every key must name a line or a component of THIS order.
  IF p_qty IS NOT NULL THEN
    SELECT count(*) INTO v_keys FROM pg_catalog.jsonb_object_keys(p_qty);
    SELECT count(*) INTO v_matched FROM pg_catalog.jsonb_object_keys(p_qty) k
    WHERE EXISTS (SELECT 1 FROM public.order_items i
                  WHERE i.tenant_id = p_tenant AND i.order_id = p_order AND i.id::text = k)
       OR EXISTS (SELECT 1 FROM public.order_item_components c
                  WHERE c.tenant_id = p_tenant AND c.order_id = p_order AND 'c:' || c.id::text = k);
    IF v_matched <> v_keys THEN
      RAISE EXCEPTION 'order item not found' USING ERRCODE = 'OM002', DETAIL = 'order_item_id';
    END IF;
  END IF;

  IF v_order.warehouse_id IS NULL AND EXISTS (
       SELECT 1 FROM public.order_items i
       CROSS JOIN LATERAL app.order_line_components(p_tenant, i.id) c
       WHERE i.tenant_id = p_tenant AND i.order_id = p_order) THEN
    RAISE EXCEPTION 'order has no fulfilment location' USING ERRCODE = 'OM043', DETAIL = 'warehouse_id';
  END IF;

  -- Lock every balance this order can touch, in product order, before any leg.
  FOR v_prod IN
    SELECT DISTINCT c.product_id
    FROM public.order_items i
    CROSS JOIN LATERAL app.order_line_components(p_tenant, i.id) c
    WHERE i.tenant_id = p_tenant AND i.order_id = p_order
    ORDER BY 1
  LOOP
    PERFORM app.stock_lock_balances(p_tenant, v_prod, ARRAY[v_order.warehouse_id]);
  END LOOP;

  FOR v_item IN
    SELECT i.* FROM public.order_items i
    WHERE i.tenant_id = p_tenant AND i.order_id = p_order
    ORDER BY i.line_no
    FOR UPDATE
  LOOP
    v_bundle := EXISTS (SELECT 1 FROM public.order_item_components c
                        WHERE c.tenant_id = p_tenant AND c.order_item_id = v_item.id);
    v_units := CASE p_mode
      WHEN 'reserve' THEN v_item.quantity - v_item.reserved_qty - v_item.fulfilled_qty
      WHEN 'release' THEN v_item.reserved_qty
      WHEN 'fulfil' THEN v_item.quantity - v_item.fulfilled_qty
      WHEN 'unfulfil' THEN v_item.fulfilled_qty - v_item.returned_qty
      ELSE CASE WHEN p_qty IS NULL THEN v_item.fulfilled_qty - v_item.returned_qty
                ELSE coalesce((p_qty->>v_item.id::text)::numeric, 0) END
    END;

    IF p_mode = 'return' THEN
      IF v_units < 0 OR v_units > v_item.fulfilled_qty - v_item.returned_qty THEN
        RAISE EXCEPTION 'return exceeds shipped quantity' USING ERRCODE = 'OM049', DETAIL = 'quantity';
      END IF;
      FOR v_comp IN
        SELECT c.product_id, c.factor, c.component_id
        FROM app.order_line_components(p_tenant, v_item.id) c ORDER BY c.product_id
      LOOP
        IF v_comp.component_id IS NULL THEN
          v_q := v_units;
          v_open := v_item.fulfilled_qty - v_item.returned_qty;
        ELSE
          SELECT oc.returned_qty INTO v_r FROM public.order_item_components oc WHERE oc.id = v_comp.component_id;
          v_open := pg_catalog.round(v_item.fulfilled_qty * v_comp.factor, 4) - v_r;
          v_q := CASE WHEN p_qty IS NULL THEN v_open
                      ELSE pg_catalog.round(v_units * v_comp.factor, 4)
                           + coalesce((p_qty->>('c:' || v_comp.component_id::text))::numeric, 0) END;
        END IF;
        IF v_q < 0 OR v_q > v_open THEN
          RAISE EXCEPTION 'return exceeds shipped quantity' USING ERRCODE = 'OM049', DETAIL = 'quantity';
        END IF;
        CONTINUE WHEN v_q = 0;
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   p_bucket, v_q, 'return', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        IF v_comp.component_id IS NOT NULL THEN
          UPDATE public.order_item_components oc SET returned_qty = oc.returned_qty + v_q WHERE oc.id = v_comp.component_id;
        END IF;
      END LOOP;
      IF v_bundle THEN
        PERFORM app.order_line_sync_returned(p_tenant, v_item.id);
      ELSIF v_units > 0 THEN
        UPDATE public.order_items i SET returned_qty = i.returned_qty + v_units WHERE i.id = v_item.id;
      END IF;
      CONTINUE;
    END IF;

    CONTINUE WHEN v_units <= 0;

    IF p_mode = 'reserve' AND p_allow_short AND EXISTS (
         SELECT 1 FROM app.order_line_components(p_tenant, v_item.id) c
         LEFT JOIN public.stock_balances b
           ON b.tenant_id = p_tenant AND b.warehouse_id = v_order.warehouse_id AND b.product_id = c.product_id
         WHERE coalesce(b.available, 0) < pg_catalog.round(v_units * c.factor, 4)) THEN
      v_short := true;
      CONTINUE;
    END IF;

    FOR v_comp IN
      SELECT c.product_id, c.factor FROM app.order_line_components(p_tenant, v_item.id) c ORDER BY c.product_id
    LOOP
      v_q := pg_catalog.round(v_units * v_comp.factor, 4);
      CONTINUE WHEN v_q <= 0;
      IF p_mode = 'reserve' THEN
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'available', -v_q, 'reservation', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'reserved', v_q, 'reservation', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
      ELSIF p_mode = 'release' THEN
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'reserved', -v_q, 'release', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'available', v_q, 'release', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
      ELSIF p_mode = 'fulfil' THEN
        v_r := least(pg_catalog.round(v_item.reserved_qty * v_comp.factor, 4), v_q);
        IF v_r > 0 THEN
          v_leg := v_leg + 1;
          PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                     'reserved', -v_r, 'sale', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        END IF;
        IF v_q - v_r > 0 THEN
          v_leg := v_leg + 1;
          PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                     'available', -(v_q - v_r), 'sale', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        END IF;
      ELSE
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'reserved', v_q, 'sale_reversal', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
      END IF;
    END LOOP;

    UPDATE public.order_items i SET
      reserved_qty = CASE p_mode
        WHEN 'reserve' THEN i.reserved_qty + v_units
        WHEN 'release' THEN 0
        WHEN 'fulfil' THEN 0
        WHEN 'unfulfil' THEN i.reserved_qty + v_units
        ELSE i.reserved_qty END,
      fulfilled_qty = CASE p_mode
        WHEN 'fulfil' THEN i.fulfilled_qty + v_units
        WHEN 'unfulfil' THEN i.fulfilled_qty - v_units
        ELSE i.fulfilled_qty END
    WHERE i.id = v_item.id;
  END LOOP;

  last_leg := v_leg;
  short := v_short;
  RETURN NEXT;
END;
$$;

-- ===========================================================================
-- R5: RTO receiving per physical component
-- ===========================================================================
-- 020 function. items: [{order_item_id, component_id?, available_qty, damaged_qty}]. A combo line
-- given without component_id is received as whole sets (exploded through the snapshot); with
-- component_id each physical SKU is graded on its own. A line is graded one way per request.
CREATE OR REPLACE FUNCTION app.rpc_rto_receive(p jsonb, p_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_complete boolean := coalesce((p->>'complete')::boolean, false);
  v_reason text := nullif(pg_catalog.btrim(p->>'reason'), '');
  v_note uuid := nullif(p->>'credit_note_id', '')::uuid;
  v_prior jsonb;
  v_s public.shipments;
  v_o record;
  v_item jsonb;
  v_good numeric;
  v_bad numeric;
  v_comp uuid;
  v_key text;
  v_line_items text[] := '{}';
  v_comp_items text[] := '{}';
  v_avail jsonb := '{}'::jsonb;
  v_damaged jsonb := '{}'::jsonb;
  v_op record;
  v_op_id uuid;
  v_leg integer := 0;
  v_remaining numeric;
  v_receipt uuid := gen_random_uuid();
  v_key_rto text := p_idempotency_key || ':rto';
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_prior := app.doc_begin(v_tenant, 'rto_receive', p_idempotency_key, p);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.awb = p->>'awb' FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'awb';
  END IF;
  IF v_s.status NOT IN ('rto_in_transit', 'rto_delivered') THEN
    RAISE EXCEPTION 'shipment is not a returning parcel' USING ERRCODE = 'OM065',
      DETAIL = CASE WHEN v_s.status = 'rto_received' THEN 'already_received' ELSE 'not_in_rto' END;
  END IF;
  SELECT o.id, o.status, o.warehouse_id, o.source, o.channel_connection_id INTO v_o FROM public.orders o
  WHERE o.tenant_id = v_tenant AND o.id = v_s.order_id AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND OR v_o.status NOT IN ('shipped', 'delivered') OR v_o.warehouse_id IS NULL THEN
    RAISE EXCEPTION 'order is not in a returnable state' USING ERRCODE = 'OM065', DETAIL = 'order_status';
  END IF;
  IF v_note IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.credit_notes cn LEFT JOIN public.invoices i ON i.tenant_id = cn.tenant_id AND i.id = cn.invoice_id
       WHERE cn.tenant_id = v_tenant AND cn.id = v_note AND cn.status = 'issued' AND coalesce(cn.order_id, i.order_id) = v_o.id) THEN
    RAISE EXCEPTION 'credit note not found for this order' USING ERRCODE = 'OM002', DETAIL = 'credit_note_id';
  END IF;

  IF jsonb_typeof(p->'items') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'items') > 500 THEN
    RAISE EXCEPTION 'items required' USING ERRCODE = '22023', DETAIL = 'items';
  END IF;
  FOR v_item IN SELECT * FROM jsonb_array_elements(p->'items') LOOP
    v_good := coalesce(app.json_decimal_opt(v_item->'available_qty', 'items'), 0);
    v_bad := coalesce(app.json_decimal_opt(v_item->'damaged_qty', 'items'), 0);
    CONTINUE WHEN v_good + v_bad = 0;
    IF NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.id::text = v_item->>'order_item_id') THEN
      RAISE EXCEPTION 'order item not found' USING ERRCODE = 'OM002', DETAIL = 'order_item_id';
    END IF;
    BEGIN
      v_comp := nullif(v_item->>'component_id', '')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'component not found' USING ERRCODE = 'OM002', DETAIL = 'component_id';
    END;
    IF v_comp IS NULL THEN
      v_key := v_item->>'order_item_id';
      IF v_key = ANY (v_comp_items) THEN
        RAISE EXCEPTION 'line graded per set and per component' USING ERRCODE = '22023', DETAIL = 'items';
      END IF;
      v_line_items := v_line_items || v_key;
    ELSE
      IF NOT EXISTS (SELECT 1 FROM public.order_item_components c
                     WHERE c.tenant_id = v_tenant AND c.order_id = v_o.id AND c.id = v_comp
                       AND c.order_item_id::text = v_item->>'order_item_id') THEN
        RAISE EXCEPTION 'component not found' USING ERRCODE = 'OM002', DETAIL = 'component_id';
      END IF;
      IF (v_item->>'order_item_id') = ANY (v_line_items) THEN
        RAISE EXCEPTION 'line graded per set and per component' USING ERRCODE = '22023', DETAIL = 'items';
      END IF;
      v_comp_items := v_comp_items || (v_item->>'order_item_id');
      v_key := 'c:' || v_comp::text;
    END IF;
    IF v_avail ? v_key OR v_damaged ? v_key THEN
      RAISE EXCEPTION 'item listed twice' USING ERRCODE = '22023', DETAIL = 'items';
    END IF;
    IF v_good > 0 THEN
      v_avail := v_avail || jsonb_build_object(v_key, v_good);
    END IF;
    IF v_bad > 0 THEN
      v_damaged := v_damaged || jsonb_build_object(v_key, v_bad);
    END IF;
  END LOOP;
  IF v_avail = '{}'::jsonb AND v_damaged = '{}'::jsonb AND NOT v_complete THEN
    RAISE EXCEPTION 'nothing to receive' USING ERRCODE = '22023', DETAIL = 'items';
  END IF;

  IF v_avail <> '{}'::jsonb OR v_damaged <> '{}'::jsonb THEN
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'order_return', v_key_rto,
      jsonb_build_object('shipment_id', v_s.id, 'available', v_avail, 'damaged', v_damaged), v_reason, NULL);
    v_op_id := v_op.op_id;
    IF v_avail <> '{}'::jsonb THEN
      SELECT a.last_leg INTO v_leg FROM app.order_stock_apply(v_tenant, v_o.id, 'return', v_op_id, v_key_rto, v_leg, false, 'available', v_avail) a;
    END IF;
    IF v_damaged <> '{}'::jsonb THEN
      SELECT a.last_leg INTO v_leg FROM app.order_stock_apply(v_tenant, v_o.id, 'return', v_op_id, v_key_rto, v_leg, false, 'damaged', v_damaged) a;
    END IF;
  END IF;
  -- Physical units still out: combo lines count their components, other lines their own units.
  SELECT coalesce(sum(CASE WHEN EXISTS (SELECT 1 FROM public.order_item_components c
                                        WHERE c.tenant_id = i.tenant_id AND c.order_item_id = i.id)
    THEN (SELECT sum(pg_catalog.round(i.fulfilled_qty * c.qty_per_bundle, 4) - c.returned_qty)
          FROM public.order_item_components c WHERE c.tenant_id = i.tenant_id AND c.order_item_id = i.id)
    ELSE i.fulfilled_qty - i.returned_qty END), 0)
    INTO v_remaining
  FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id;
  v_complete := v_complete OR v_remaining = 0;
  IF v_complete AND v_remaining > 0 AND v_reason IS NULL THEN
    RAISE EXCEPTION 'reason required to close a short return' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;

  INSERT INTO public.rto_receipts (id, tenant_id, shipment_id, order_id, warehouse_id, stock_operation_id, credit_note_id,
                                   completed, short_quantity, reason, received_by)
  VALUES (v_receipt, v_tenant, v_s.id, v_o.id, v_o.warehouse_id, v_op_id, v_note, v_complete,
          CASE WHEN v_complete THEN v_remaining ELSE 0 END, pg_catalog.left(v_reason, 300), app.current_app_user_id());
  INSERT INTO public.rto_receipt_items (tenant_id, receipt_id, order_item_id, order_item_component_id, available_qty, damaged_qty)
  SELECT v_tenant, v_receipt,
         CASE WHEN k.id LIKE 'c:%' THEN (SELECT c.order_item_id FROM public.order_item_components c
                                         WHERE c.tenant_id = v_tenant AND c.id = pg_catalog.substr(k.id, 3)::uuid)
              ELSE k.id::uuid END,
         CASE WHEN k.id LIKE 'c:%' THEN pg_catalog.substr(k.id, 3)::uuid END,
         coalesce((v_avail->>k.id)::numeric, 0), coalesce((v_damaged->>k.id)::numeric, 0)
  FROM (SELECT jsonb_object_keys(v_avail || v_damaged) AS id) k;

  IF v_complete THEN
    UPDATE public.shipments SET status = 'rto_received', rto_received_at = pg_catalog.now() WHERE tenant_id = v_tenant AND id = v_s.id;
    UPDATE public.orders SET status = 'return_rto', returned_at = pg_catalog.now() WHERE tenant_id = v_tenant AND id = v_o.id;
    IF v_o.source = 'marketplace' AND v_o.channel_connection_id IS NOT NULL THEN
      PERFORM app.sync_enqueue_order_job(v_tenant, v_o.channel_connection_id, v_o.id, 'credit_note_fetch',
                                         'cn-fetch:' || pg_catalog.replace(v_o.id::text, '-', ''));
    END IF;
  END IF;
  v_result := jsonb_build_object('receipt_id', v_receipt, 'shipment_id', v_s.id, 'order_id', v_o.id, 'completed', v_complete,
                                 'remaining', v_remaining::text, 'credit_note_id', v_note);
  PERFORM app.doc_commit(v_tenant, 'rto_receive', p_idempotency_key, p, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- 018 function. A bundle return explodes into its components: against a referenced order through
-- the order's recipe snapshot, otherwise through today's recipe. A simple SKU returned against an
-- order is booked on the order's own lines first, then on combo components of that SKU.
CREATE OR REPLACE FUNCTION app.rpc_stock_return(
  p_warehouse_id uuid,
  p_product_id uuid,
  p_quantity numeric,
  p_condition text,
  p_reference_type text,
  p_reference_id text,
  p_channel text,
  p_reason text,
  p_notes text,
  p_idempotency_key text
)
RETURNS TABLE (operation_id uuid, transfer_id uuid, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_qty numeric;
  v_op record;
  v_bucket public.stock_bucket;
  v_order uuid;
  v_left numeric;
  v_take numeric;
  v_item record;
  v_comp record;
  v_prod record;
  v_legs jsonb := '{}'::jsonb;
  v_leg integer := 0;
  v_line record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_qty := app.stock_check_qty(p_quantity, false);
  IF p_condition IS NULL OR p_condition NOT IN ('resellable', 'damaged') THEN
    RAISE EXCEPTION 'invalid return condition' USING ERRCODE = '22023', DETAIL = 'condition';
  END IF;
  IF (p_reference_type IS NULL) <> (p_reference_id IS NULL) THEN
    RAISE EXCEPTION 'reference type and id go together' USING ERRCODE = '22023', DETAIL = 'reference_id';
  END IF;
  v_bucket := CASE p_condition WHEN 'resellable' THEN 'available' ELSE 'damaged' END;

  SELECT * INTO v_op FROM app.stock_begin_op(
    v_tenant, 'return', p_idempotency_key,
    jsonb_build_object('warehouse_id', p_warehouse_id, 'product_id', p_product_id,
                       'quantity', v_qty::numeric(14, 4)::text, 'condition', p_condition,
                       'reference_type', p_reference_type, 'reference_id', p_reference_id,
                       'channel', p_channel),
    p_reason, p_notes);
  IF v_op.replayed THEN
    RETURN QUERY SELECT v_op.op_id, NULL::uuid, true;
    RETURN;
  END IF;

  PERFORM 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = p_warehouse_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002';
  END IF;
  SELECT p.is_bundle, p.track_inventory INTO v_prod
  FROM public.products p WHERE p.tenant_id = v_tenant AND p.id = p_product_id AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002';
  END IF;
  IF NOT v_prod.is_bundle THEN
    PERFORM app.stock_assert_refs(v_tenant, p_warehouse_id, p_product_id);
  ELSIF v_qty <> pg_catalog.trunc(v_qty) THEN
    RAISE EXCEPTION 'bundles return in whole sets' USING ERRCODE = '22023', DETAIL = 'quantity';
  END IF;

  -- Order references: an internal order id must be a shipped order of this workspace; a marketplace
  -- order id that matches an ingested order is validated the same way. Unknown external ids (orders
  -- older than the integration) stay a free-text reference.
  IF p_reference_type = 'order' THEN
    IF p_reference_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      SELECT o.id INTO v_order FROM public.orders o
      WHERE o.tenant_id = v_tenant AND o.id = p_reference_id::uuid AND o.deleted_at IS NULL
      FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'reference_id';
      END IF;
    ELSIF p_channel IS NOT NULL THEN
      SELECT o.id INTO v_order FROM public.orders o
      WHERE o.tenant_id = v_tenant AND o.channel = p_channel AND o.external_order_id = p_reference_id
        AND o.deleted_at IS NULL
      FOR UPDATE;
    END IF;
  END IF;

  IF v_order IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.id = v_order
                   AND o.status IN ('shipped', 'delivered', 'return_rto')) THEN
      RAISE EXCEPTION 'order has not shipped' USING ERRCODE = 'OM049', DETAIL = 'order_state';
    END IF;
    v_left := v_qty;
    IF v_prod.is_bundle THEN
      -- Whole sets still out on each combo line of this bundle, through the line's snapshot.
      FOR v_line IN
        SELECT i.id, i.fulfilled_qty FROM public.order_items i
        WHERE i.tenant_id = v_tenant AND i.order_id = v_order AND i.product_id = p_product_id
          AND EXISTS (SELECT 1 FROM public.order_item_components c WHERE c.tenant_id = i.tenant_id AND c.order_item_id = i.id)
        ORDER BY i.line_no
        FOR UPDATE
      LOOP
        EXIT WHEN v_left <= 0;
        SELECT least(v_left, min(pg_catalog.trunc((pg_catalog.round(v_line.fulfilled_qty * c.qty_per_bundle, 4) - c.returned_qty)
                                                  / c.qty_per_bundle)))
          INTO v_take
        FROM public.order_item_components c WHERE c.tenant_id = v_tenant AND c.order_item_id = v_line.id;
        CONTINUE WHEN coalesce(v_take, 0) <= 0;
        FOR v_comp IN
          SELECT c.id, c.component_product_id, c.qty_per_bundle FROM public.order_item_components c
          WHERE c.tenant_id = v_tenant AND c.order_item_id = v_line.id ORDER BY c.component_product_id
        LOOP
          UPDATE public.order_item_components c SET returned_qty = c.returned_qty + pg_catalog.round(v_take * v_comp.qty_per_bundle, 4)
          WHERE c.id = v_comp.id;
          v_legs := v_legs || jsonb_build_object(v_comp.component_product_id::text,
            coalesce((v_legs->>v_comp.component_product_id::text)::numeric, 0) + pg_catalog.round(v_take * v_comp.qty_per_bundle, 4));
        END LOOP;
        PERFORM app.order_line_sync_returned(v_tenant, v_line.id);
        v_left := v_left - v_take;
      END LOOP;
    ELSE
      FOR v_item IN
        SELECT i.id, i.fulfilled_qty - i.returned_qty AS open_qty FROM public.order_items i
        WHERE i.tenant_id = v_tenant AND i.order_id = v_order AND i.product_id = p_product_id
          AND i.fulfilled_qty > i.returned_qty
        ORDER BY i.line_no
        FOR UPDATE
      LOOP
        EXIT WHEN v_left <= 0;
        v_take := least(v_left, v_item.open_qty);
        UPDATE public.order_items i SET returned_qty = i.returned_qty + v_take WHERE i.id = v_item.id;
        v_left := v_left - v_take;
      END LOOP;
      -- Then the same SKU shipped inside combos of this order (one component of a set comes back).
      FOR v_comp IN
        SELECT c.id, c.order_item_id, pg_catalog.round(i.fulfilled_qty * c.qty_per_bundle, 4) - c.returned_qty AS open_qty
        FROM public.order_item_components c
        JOIN public.order_items i ON i.tenant_id = c.tenant_id AND i.id = c.order_item_id
        WHERE c.tenant_id = v_tenant AND c.order_id = v_order AND c.component_product_id = p_product_id
        ORDER BY i.line_no, c.id
        FOR UPDATE OF i, c
      LOOP
        EXIT WHEN v_left <= 0;
        CONTINUE WHEN v_comp.open_qty <= 0;
        v_take := least(v_left, v_comp.open_qty);
        UPDATE public.order_item_components c SET returned_qty = c.returned_qty + v_take WHERE c.id = v_comp.id;
        PERFORM app.order_line_sync_returned(v_tenant, v_comp.order_item_id);
        v_left := v_left - v_take;
      END LOOP;
    END IF;
    IF v_left > 0 THEN
      RAISE EXCEPTION 'return exceeds shipped quantity' USING ERRCODE = 'OM049', DETAIL = 'quantity';
    END IF;
  ELSIF v_prod.is_bundle THEN
    SELECT coalesce(jsonb_object_agg(b.component_product_id::text, pg_catalog.round(v_qty * b.quantity, 4)), '{}'::jsonb)
      INTO v_legs
    FROM public.product_bundle_items b
    JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id AND c.track_inventory
    WHERE b.tenant_id = v_tenant AND b.bundle_product_id = p_product_id;
  END IF;

  IF NOT v_prod.is_bundle THEN
    PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 1, p_warehouse_id, p_product_id,
                               v_bucket, v_qty, 'return', p_reason, p_notes,
                               p_reference_type, p_reference_id, p_channel, NULL);
    RETURN QUERY SELECT v_op.op_id, NULL::uuid, false;
    RETURN;
  END IF;

  IF v_legs = '{}'::jsonb THEN
    RAISE EXCEPTION 'bundle has no components' USING ERRCODE = '22023', DETAIL = 'product_id';
  END IF;
  -- Components in ascending product order: lock, then post.
  FOR v_comp IN SELECT e.key::uuid AS product_id, e.value::numeric AS qty FROM jsonb_each_text(v_legs) e ORDER BY 1 LOOP
    PERFORM app.stock_lock_balances(v_tenant, v_comp.product_id, ARRAY[p_warehouse_id]);
  END LOOP;
  FOR v_comp IN SELECT e.key::uuid AS product_id, e.value::numeric AS qty FROM jsonb_each_text(v_legs) e ORDER BY 1 LOOP
    CONTINUE WHEN v_comp.qty <= 0;
    v_leg := v_leg + 1;
    PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, v_leg, p_warehouse_id, v_comp.product_id,
                               v_bucket, v_comp.qty, 'return', p_reason, p_notes,
                               p_reference_type, p_reference_id, p_channel, NULL);
  END LOOP;
  RETURN QUERY SELECT v_op.op_id, NULL::uuid, false;
END;
$$;

-- ===========================================================================
-- R6: marketplace fan-out, batched per transaction and flushed at commit
-- ===========================================================================
-- Pending entries live in a transaction-local setting ("P:<tenant>:<warehouse>:<product>;" for a
-- balance change, "B:<tenant>::<bundle>;" for a recipe change). A rolled-back subtransaction drops
-- its entries together with its trigger events.
CREATE FUNCTION app.inventory_push_mark(p_entry text)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cur text := coalesce(pg_catalog.current_setting('omschannel.inv_push_pending', true), '');
BEGIN
  IF pg_catalog.strpos(v_cur, p_entry || ';') = 0 THEN
    PERFORM pg_catalog.set_config('omschannel.inv_push_pending', v_cur || p_entry || ';', true);
  END IF;
END;
$$;

CREATE FUNCTION app.tg_stock_balances_mark_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.available = NEW.available THEN
    RETURN NULL;
  END IF;
  PERFORM app.inventory_push_mark('P:' || NEW.tenant_id::text || ':' || NEW.warehouse_id::text || ':' || NEW.product_id::text);
  RETURN NULL;
END;
$$;

CREATE FUNCTION app.tg_bundle_items_mark_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM app.inventory_push_mark('B:' || OLD.tenant_id::text || '::' || OLD.bundle_product_id::text);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM app.inventory_push_mark('B:' || NEW.tenant_id::text || '::' || NEW.bundle_product_id::text);
  END IF;
  RETURN NULL;
END;
$$;

-- Deferred flush: the first firing at commit enqueues every affected listing once, in ascending
-- listing-id order (the other firings find nothing pending). Runs as sync_runner like the 017 trigger;
-- RLS (app.sync_runner_scope) keeps a tenant request inside its own tenant whatever the entries say.
CREATE FUNCTION app.tg_inventory_push_flush()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_pending text := coalesce(pg_catalog.current_setting('omschannel.inv_push_pending', true), '');
  r record;
BEGIN
  IF v_pending = '' THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.set_config('omschannel.inv_push_pending', '', true);
  FOR r IN
    WITH e AS (
      SELECT pg_catalog.split_part(x, ':', 1) AS kind,
             pg_catalog.split_part(x, ':', 2)::uuid AS tenant_id,
             nullif(pg_catalog.split_part(x, ':', 3), '')::uuid AS warehouse_id,
             pg_catalog.split_part(x, ':', 4)::uuid AS product_id
      FROM pg_catalog.unnest(pg_catalog.string_to_array(v_pending, ';')) AS x
      WHERE x ~ '^[PB]:[0-9a-f-]{36}:([0-9a-f-]{36})?:[0-9a-f-]{36}$'
    ), targets AS (
      SELECT e.tenant_id, e.warehouse_id, e.product_id AS listed_product, false AS recipe FROM e WHERE e.kind = 'P'
      UNION
      SELECT e.tenant_id, e.warehouse_id, b.bundle_product_id, false
      FROM e JOIN public.product_bundle_items b ON b.tenant_id = e.tenant_id AND b.component_product_id = e.product_id
      WHERE e.kind = 'P'
      UNION
      SELECT e.tenant_id, NULL::uuid, e.product_id, true FROM e WHERE e.kind = 'B'
    )
    SELECT l.id, l.tenant_id, l.channel_connection_id, bool_and(t.recipe) AS recipe_only
    FROM targets t
    JOIN public.channel_listings l ON l.tenant_id = t.tenant_id AND l.product_id = t.listed_product
    JOIN public.sku_mappings m ON m.id = l.sku_mapping_id AND m.tenant_id = l.tenant_id
    JOIN public.channel_connections c ON c.id = l.channel_connection_id AND c.tenant_id = l.tenant_id
    WHERE l.status = 'live'
      AND c.status IN ('connected', 'sandbox')
      AND c.inventory_sync_enabled AND m.inventory_sync_enabled
      AND (t.warehouse_id IS NULL OR pg_catalog.cardinality(c.stock_warehouse_ids) = 0
           OR t.warehouse_id = ANY (c.stock_warehouse_ids))
    GROUP BY l.id, l.tenant_id, l.channel_connection_id
    ORDER BY l.id
  LOOP
    PERFORM app.sync_enqueue_inventory(r.tenant_id, r.id, r.channel_connection_id,
                                       CASE WHEN r.recipe_only THEN 'recipe_change' ELSE 'stock_change' END);
  END LOOP;
  RETURN NULL;
END;
$$;

DROP TRIGGER stock_balances_enqueue_push ON public.stock_balances;
DROP FUNCTION app.tg_stock_balances_enqueue_push();

CREATE TRIGGER stock_balances_mark_push
AFTER INSERT OR UPDATE OF available ON public.stock_balances
FOR EACH ROW EXECUTE FUNCTION app.tg_stock_balances_mark_push();
CREATE CONSTRAINT TRIGGER stock_balances_enqueue_push
AFTER INSERT OR UPDATE OF available ON public.stock_balances
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION app.tg_inventory_push_flush();

CREATE TRIGGER product_bundle_items_mark_push
AFTER INSERT OR UPDATE OR DELETE ON public.product_bundle_items
FOR EACH ROW EXECUTE FUNCTION app.tg_bundle_items_mark_push();
CREATE CONSTRAINT TRIGGER product_bundle_items_enqueue_push
AFTER INSERT OR UPDATE OR DELETE ON public.product_bundle_items
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION app.tg_inventory_push_flush();

-- 018 function; a bundle listing also carries its per-warehouse buildable quantity ("buildable").
CREATE OR REPLACE FUNCTION app.sync_job_context(p_job_id uuid, p_lease uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.sync_jobs := app.sync_lease(p_job_id, p_lease);
  v_conn record;
  v_out jsonb;
  v_listing jsonb := NULL;
  v_stock jsonb := NULL;
  v_order jsonb := NULL;
  v_hints jsonb := NULL;
  v_product_id uuid;
  v_is_bundle boolean;
  v_tracked boolean;
BEGIN
  SELECT c.id, c.channel, c.region, c.sandbox, c.status, c.external_account_ref, c.buffer_stock,
         c.max_listing_qty, c.stock_warehouse_ids, (c.credentials_ciphertext IS NOT NULL) AS has_credentials,
         c.orders_cursor, c.orders_synced_at
    INTO v_conn
  FROM public.channel_connections c
  WHERE c.id = v_job.channel_connection_id AND c.tenant_id = v_job.tenant_id;

  IF v_job.listing_id IS NOT NULL THEN
    SELECT pg_catalog.jsonb_build_object(
      'id', l.id, 'status', l.status, 'title', l.title,
      'selling_price', l.selling_price::text, 'mrp', l.mrp::text, 'currency', l.currency,
      'attributes', l.attributes, 'external_listing_id', coalesce(l.external_listing_id, m.external_listing_id),
      'external_sku', m.external_sku,
      'buffer_stock', coalesce(m.buffer_stock, v_conn.buffer_stock),
      'max_listing_qty', coalesce(m.max_listing_qty, v_conn.max_listing_qty),
      'product', pg_catalog.jsonb_build_object(
        'id', p.id, 'sku', p.sku, 'name', p.name, 'description', p.description, 'brand', p.brand,
        'category', p.category, 'barcode', p.barcode, 'barcode_type', p.barcode_type, 'hsn_sac', p.hsn_sac,
        'tax_code', p.tax_code, 'uom', p.uom, 'mrp', p.mrp::text, 'selling_price', p.selling_price::text,
        'weight_kg', p.weight_kg::text, 'length_cm', p.length_cm::text, 'width_cm', p.width_cm::text,
        'height_cm', p.height_cm::text, 'is_bundle', p.is_bundle, 'track_inventory', p.track_inventory,
        'deleted', p.deleted_at IS NOT NULL)),
      p.id, p.is_bundle, p.track_inventory
      INTO v_listing, v_product_id, v_is_bundle, v_tracked
    FROM public.channel_listings l
    JOIN public.sku_mappings m ON m.id = l.sku_mapping_id AND m.tenant_id = l.tenant_id
    JOIN public.products p ON p.id = l.product_id AND p.tenant_id = l.tenant_id
    WHERE l.id = v_job.listing_id AND l.tenant_id = v_job.tenant_id;

    IF v_job.job_type = 'inventory_push' THEN
      IF v_is_bundle THEN
        SELECT pg_catalog.jsonb_build_object('kind', 'bundle',
                 'buildable', app.bundle_available_qty(v_job.tenant_id, v_product_id, v_conn.stock_warehouse_ids)::text,
                 'components', coalesce(pg_catalog.jsonb_agg(
                 pg_catalog.jsonb_build_object('per_bundle', b.quantity::text, 'available', coalesce(s.avail, 0)::text,
                                               'tracked', cp.track_inventory)), '[]'::jsonb))
          INTO v_stock
        FROM public.product_bundle_items b
        JOIN public.products cp ON cp.id = b.component_product_id AND cp.tenant_id = b.tenant_id
        LEFT JOIN LATERAL (
          SELECT sum(sb.available) AS avail FROM public.stock_balances sb
          WHERE sb.tenant_id = b.tenant_id AND sb.product_id = b.component_product_id
            AND (cardinality(v_conn.stock_warehouse_ids) = 0 OR sb.warehouse_id = ANY (v_conn.stock_warehouse_ids))
        ) s ON true
        WHERE b.tenant_id = v_job.tenant_id AND b.bundle_product_id = v_product_id;
      ELSE
        SELECT pg_catalog.jsonb_build_object('kind', CASE WHEN v_tracked THEN 'simple' ELSE 'untracked' END,
                 'available', coalesce(sum(sb.available), 0)::text)
          INTO v_stock
        FROM public.stock_balances sb
        WHERE sb.tenant_id = v_job.tenant_id AND sb.product_id = v_product_id
          AND (cardinality(v_conn.stock_warehouse_ids) = 0 OR sb.warehouse_id = ANY (v_conn.stock_warehouse_ids));
      END IF;
    END IF;
  END IF;

  IF v_job.order_id IS NOT NULL THEN
    SELECT pg_catalog.jsonb_build_object(
      'id', o.id, 'external_order_id', o.external_order_id, 'status', o.status, 'external_status', o.external_status,
      'carrier', o.carrier, 'tracking_number', o.tracking_number, 'shipped_at', o.shipped_at,
      'items', coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                 'external_line_id', i.external_line_id, 'external_sku', i.external_sku, 'quantity', i.quantity::text)
                 ORDER BY i.line_no)
               FROM public.order_items i WHERE i.tenant_id = o.tenant_id AND i.order_id = o.id), '[]'::jsonb))
      INTO v_order
    FROM public.orders o WHERE o.tenant_id = v_job.tenant_id AND o.id = v_job.order_id;
  END IF;

  -- Sandbox simulator only: a few mapped SKUs (catalog list price) so mock orders hit real stock.
  IF v_conn.sandbox AND v_job.job_type = 'order_fetch' THEN
    SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('external_sku', x.external_sku, 'price', x.price)
                                         ORDER BY x.external_sku), '[]'::jsonb)
      INTO v_hints
    FROM (
      SELECT m.external_sku, coalesce(p.selling_price, p.mrp, 100)::text AS price
      FROM public.sku_mappings m
      JOIN public.products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id AND p.deleted_at IS NULL
      WHERE m.tenant_id = v_job.tenant_id AND m.channel_connection_id = v_conn.id
      ORDER BY m.external_sku
      LIMIT 10
    ) x;
  END IF;

  v_out := pg_catalog.jsonb_build_object(
    'sandbox_skus', v_hints,
    'job', pg_catalog.jsonb_build_object('id', v_job.id, 'tenant_id', v_job.tenant_id, 'job_type', v_job.job_type,
                                         'attempts', v_job.attempts, 'max_attempts', v_job.max_attempts,
                                         'idempotency_key', v_job.idempotency_key),
    'connection', pg_catalog.jsonb_build_object('id', v_conn.id, 'channel', v_conn.channel, 'region', v_conn.region,
                                                'sandbox', v_conn.sandbox, 'status', v_conn.status,
                                                'external_account_ref', v_conn.external_account_ref,
                                                'has_credentials', v_conn.has_credentials,
                                                'orders_cursor', v_conn.orders_cursor,
                                                'orders_synced_at', v_conn.orders_synced_at),
    'listing', v_listing,
    'stock', v_stock,
    'order', v_order);
  RETURN v_out;
END;
$$;

-- ===========================================================================
-- R8: bulk catalog import with bundle_items
-- ===========================================================================
-- 021 function. p_rows: [{row, sku, name, category, barcode, uom, cost_price, mrp, selling_price,
--   tax_code, weight_kg, warehouse_code, stock_qty, reason, bundle_items: [{sku, quantity}] | null}]
-- (shape already checked by Zod; re-checked here).
-- Row semantics:
--   unknown SKU + bundle_items       -> create a bundle (no stock_qty: bundle_not_stockable)
--   existing bundle + bundle_items   -> replace the recipe (bundle_update; identical recipe = noop)
--   existing simple SKU + bundle_items, or a SKU created earlier in the file -> bundle_type_change
--   existing bundle + stock_qty      -> bundle_not_stockable
-- Components match live SKUs case-insensitively (trimmed) or simple SKUs created in the same file.
-- Apply order: simple creates (row order), stock-ins (ascending warehouse, product), then bundles.
CREATE OR REPLACE FUNCTION app.rpc_catalog_import(p_rows jsonb, p_commit boolean, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_hash text;
  v_existing record;
  v_default record;
  v_limit integer;
  v_used bigint;
  v_room bigint;
  v_r jsonb;
  v_e jsonb;
  v_res jsonb;
  v_row integer;
  v_rows integer[] := '{}';
  v_sku text;
  v_qty numeric;
  v_wh_code text;
  v_wh_id uuid;
  v_prod record;
  v_found boolean;
  v_pid uuid;
  v_action text;
  v_errors jsonb;
  v_warnings jsonb;
  v_has_meta boolean;
  v_bundle jsonb;
  v_c jsonb;
  v_csku text;
  v_cqty numeric;
  v_ckeys text[];
  v_comps jsonb;
  v_live integer;
  v_live_prod record;
  v_batch_kind text;
  v_deleted boolean;
  v_pairs text[] := '{}';
  v_new_skus text[] := '{}';
  v_batch_skus jsonb := '{}'::jsonb;   -- lower(sku) -> 'simple' | 'bundle' | 'ambiguous' (valid creates only)
  v_barcodes text[] := '{}';
  v_created jsonb := '{}'::jsonb;
  v_plan jsonb := '[]'::jsonb;
  v_plan2 jsonb := '[]'::jsonb;
  v_out_rows jsonb := '{}'::jsonb;
  v_final jsonb := '[]'::jsonb;
  v_creates integer := 0;
  v_bundle_creates integer := 0;
  v_bundle_updates integer := 0;
  v_stock integer := 0;
  v_noop integer := 0;
  v_err integer := 0;
  v_units numeric := 0;
  v_summary jsonb;
  v_batch uuid;
  v_out jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_rows IS NULL OR pg_catalog.jsonb_typeof(p_rows) <> 'array'
     OR pg_catalog.jsonb_array_length(p_rows) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid import rows' USING ERRCODE = '22023', DETAIL = 'rows';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_rows::text, 'UTF8')), 'hex');

  IF p_commit THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,99}$' THEN
      RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023', DETAIL = 'idempotency_key';
    END IF;
    -- A double-clicked commit waits here for the first one, then replays its stored result.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('catalog_import:' || v_tenant::text || ':' || p_key, 0));
    SELECT b.id, b.request_hash, b.result INTO v_existing
    FROM public.catalog_import_batches b
    WHERE b.tenant_id = v_tenant AND b.idempotency_key = p_key;
    IF FOUND THEN
      IF v_existing.request_hash <> v_hash THEN
        RAISE EXCEPTION 'idempotency key reused with different rows' USING ERRCODE = 'OM003';
      END IF;
      RETURN v_existing.result || pg_catalog.jsonb_build_object('status', 'replayed', 'batch_id', v_existing.id);
    END IF;
  END IF;

  -- Default warehouse for blank warehouse_code: the workspace's first location (onboarding's).
  SELECT w.id, w.code INTO v_default
  FROM public.warehouses w WHERE w.tenant_id = v_tenant
  ORDER BY w.created_at, w.code LIMIT 1;

  -- Remaining SKU room (the products_20_plan_quota trigger re-checks under its lock on insert).
  SELECT p.max_skus INTO v_limit
  FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
  WHERE s.tenant_id = v_tenant AND s.status IN ('trialing', 'active', 'past_due')
  ORDER BY s.created_at DESC LIMIT 1;
  SELECT count(*) INTO v_used FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.deleted_at IS NULL;
  v_room := CASE WHEN v_limit IS NULL THEN NULL ELSE GREATEST(v_limit - v_used, 0) END;

  -- ---------------------------------------------------------------- classify (pass 1: every row)
  FOR v_r IN
    SELECT e.value FROM pg_catalog.jsonb_array_elements(p_rows) e
    ORDER BY (e.value->>'row')::integer
  LOOP
    v_row := (v_r->>'row')::integer;
    IF v_row IS NULL OR v_row < 1 OR v_row > 100000 OR v_row = ANY (v_rows) THEN
      RAISE EXCEPTION 'invalid row number' USING ERRCODE = '22023', DETAIL = 'row';
    END IF;
    v_rows := v_rows || v_row;
    v_sku := v_r->>'sku';
    IF v_sku IS NULL OR v_sku !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$' THEN
      RAISE EXCEPTION 'invalid sku' USING ERRCODE = '22023', DETAIL = 'sku';
    END IF;
    v_qty := nullif(v_r->>'stock_qty', '')::numeric;
    -- Same bounds as app.stock_check_qty (owner-only); app.rpc_stock_adjust re-checks on apply.
    IF v_qty IS NOT NULL AND (v_qty <= 0 OR v_qty <> pg_catalog.round(v_qty, 4) OR v_qty >= 10000000000) THEN
      RAISE EXCEPTION 'invalid quantity' USING ERRCODE = '22023', DETAIL = 'stock_qty';
    END IF;
    -- Recipe shape: 1..50 {sku, whole quantity 1..9999}.
    v_bundle := CASE WHEN pg_catalog.jsonb_typeof(v_r->'bundle_items') = 'array' THEN v_r->'bundle_items' END;
    IF v_r ? 'bundle_items' AND pg_catalog.jsonb_typeof(v_r->'bundle_items') NOT IN ('array', 'null') THEN
      RAISE EXCEPTION 'invalid bundle items' USING ERRCODE = '22023', DETAIL = 'bundle_items';
    END IF;
    IF v_bundle IS NOT NULL THEN
      IF pg_catalog.jsonb_array_length(v_bundle) NOT BETWEEN 1 AND 50 THEN
        RAISE EXCEPTION 'invalid bundle items' USING ERRCODE = '22023', DETAIL = 'bundle_items';
      END IF;
      FOR v_c IN SELECT x.value FROM pg_catalog.jsonb_array_elements(v_bundle) x LOOP
        IF pg_catalog.jsonb_typeof(v_c) <> 'object'
           OR pg_catalog.btrim(coalesce(v_c->>'sku', '')) !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$'
           OR coalesce(v_c->>'quantity', '') !~ '^[0-9]{1,4}$'
           OR (v_c->>'quantity')::integer NOT BETWEEN 1 AND 9999 THEN
          RAISE EXCEPTION 'invalid bundle items' USING ERRCODE = '22023', DETAIL = 'bundle_items';
        END IF;
      END LOOP;
    END IF;
    v_errors := '[]'::jsonb;
    v_warnings := '[]'::jsonb;
    v_pid := NULL;

    -- Warehouse (resolved for every row so blank and explicit default codes are one pair).
    v_wh_code := nullif(pg_catalog.upper(pg_catalog.btrim(v_r->>'warehouse_code')), '');
    IF v_wh_code IS NULL THEN
      v_wh_id := v_default.id;
      v_wh_code := v_default.code;
    ELSE
      SELECT w.id INTO v_wh_id FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.code = v_wh_code;
      IF NOT FOUND THEN
        v_wh_id := NULL;
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'warehouse_code', 'code', 'unknown_warehouse');
      END IF;
    END IF;
    IF v_qty IS NOT NULL AND v_wh_id IS NULL AND v_r->>'warehouse_code' IS NULL THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'warehouse_code', 'code', 'no_warehouse');
    END IF;
    IF (v_sku || '|' || coalesce(v_wh_id::text, v_wh_code, '')) = ANY (v_pairs) THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'sku', 'code', 'duplicate_row');
    ELSE
      v_pairs := v_pairs || (v_sku || '|' || coalesce(v_wh_id::text, v_wh_code, ''));
    END IF;
    IF v_bundle IS NOT NULL AND v_qty IS NOT NULL THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'bundle_not_stockable');
    END IF;

    v_has_meta := coalesce(v_r->>'name', v_r->>'category', v_r->>'barcode', v_r->>'uom', v_r->>'cost_price',
                           v_r->>'mrp', v_r->>'selling_price', v_r->>'tax_code', v_r->>'weight_kg') IS NOT NULL;

    SELECT p.id, p.is_bundle, p.track_inventory INTO v_prod
    FROM public.products p
    WHERE p.tenant_id = v_tenant AND p.sku = v_sku AND p.deleted_at IS NULL;
    v_found := FOUND;

    IF v_found AND v_prod.is_bundle THEN
      -- Existing bundle: recipe update (bundle_items) or nothing; it never holds stock.
      v_pid := v_prod.id;
      IF v_qty IS NOT NULL AND v_bundle IS NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'bundle_not_stockable');
      END IF;
      IF v_has_meta THEN
        v_warnings := v_warnings || '"metadata_ignored"'::jsonb;
      END IF;
      v_action := CASE WHEN v_bundle IS NOT NULL THEN 'bundle_update' ELSE 'noop' END;
      IF v_bundle IS NULL AND v_qty IS NULL THEN
        v_warnings := v_warnings || '"no_stock_qty"'::jsonb;
      END IF;
    ELSIF v_found OR v_sku = ANY (v_new_skus) THEN
      -- Existing SKU (or one created by an earlier row): stock-in only, metadata never overwritten.
      IF v_bundle IS NOT NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'bundle_type_change');
      ELSIF NOT v_found AND v_batch_skus->>pg_catalog.lower(v_sku) = 'bundle' AND v_qty IS NOT NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'bundle_not_stockable');
      END IF;
      IF v_found AND NOT v_prod.track_inventory THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'sku', 'code', 'not_stockable');
      END IF;
      IF v_found THEN
        v_pid := v_prod.id;
      END IF;
      IF v_has_meta THEN
        v_warnings := v_warnings || '"metadata_ignored"'::jsonb;
      END IF;
      v_action := CASE WHEN v_qty IS NULL THEN 'noop' ELSE 'stock_in' END;
      -- A recipe on a simple SKU is the user's intent: report the error alone, not "nothing to do".
      IF v_qty IS NULL AND v_bundle IS NULL THEN
        v_warnings := v_warnings || '"no_stock_qty"'::jsonb;
      END IF;
    ELSIF EXISTS (SELECT 1 FROM public.products p WHERE p.tenant_id = v_tenant AND p.sku = v_sku) THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'sku', 'code', 'sku_deleted');
      v_action := 'error';
    ELSE
      v_action := 'create';
      IF nullif(pg_catalog.btrim(v_r->>'name'), '') IS NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'name', 'code', 'name_required');
      END IF;
      IF v_r->>'selling_price' IS NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'selling_price', 'code', 'selling_price_required');
      END IF;
      IF v_r->>'barcode' IS NOT NULL THEN
        IF v_r->>'barcode' = ANY (v_barcodes) THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'barcode', 'code', 'duplicate_barcode');
        ELSIF EXISTS (SELECT 1 FROM public.products p
                      WHERE p.tenant_id = v_tenant AND p.barcode = v_r->>'barcode' AND p.deleted_at IS NULL) THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'barcode', 'code', 'barcode_taken');
        END IF;
      END IF;
      -- Quota last, so only otherwise-valid creates consume the remaining room.
      IF pg_catalog.jsonb_array_length(v_errors) = 0 AND v_room IS NOT NULL AND v_creates >= v_room THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'sku', 'code', 'quota_exceeded');
      END IF;
    END IF;

    IF pg_catalog.jsonb_array_length(v_errors) > 0 THEN
      v_action := 'error';
      v_err := v_err + 1;
    ELSIF v_action = 'create' THEN
      v_creates := v_creates + 1;
      v_new_skus := v_new_skus || v_sku;
      v_batch_skus := v_batch_skus || pg_catalog.jsonb_build_object(pg_catalog.lower(v_sku),
        CASE WHEN v_batch_skus ? pg_catalog.lower(v_sku) THEN 'ambiguous'
             WHEN v_bundle IS NOT NULL THEN 'bundle' ELSE 'simple' END);
      IF v_bundle IS NOT NULL THEN
        v_bundle_creates := v_bundle_creates + 1;
      END IF;
      IF v_r->>'barcode' IS NOT NULL THEN
        v_barcodes := v_barcodes || (v_r->>'barcode');
      END IF;
      IF v_qty IS NOT NULL THEN
        v_units := v_units + v_qty;
      END IF;
    ELSIF v_action = 'bundle_update' THEN
      v_bundle_updates := v_bundle_updates + 1;
    ELSIF v_action = 'stock_in' THEN
      v_stock := v_stock + 1;
      v_units := v_units + v_qty;
    ELSE
      v_noop := v_noop + 1;
    END IF;

    v_res := pg_catalog.jsonb_build_object(
      'row', v_row, 'sku', v_sku, 'action', v_action,
      'warehouse_code', CASE WHEN v_qty IS NOT NULL THEN v_wh_code END,
      'stock_qty', CASE WHEN v_qty IS NOT NULL THEN v_qty::numeric(14, 4)::text END,
      'product_id', v_pid, 'errors', v_errors, 'warnings', v_warnings,
      'is_bundle', v_bundle IS NOT NULL OR (v_found AND v_prod.is_bundle), 'bundle_items', NULL);
    v_plan := v_plan || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('res', v_res, 'in', v_r, 'wh_id', v_wh_id, 'qty', v_qty, 'bundle', v_bundle));
  END LOOP;

  -- ---------------------------------------------------------------- classify (pass 2: recipes)
  FOR v_e IN SELECT e.value FROM pg_catalog.jsonb_array_elements(v_plan) e LOOP
    v_res := v_e->'res';
    v_bundle := CASE WHEN pg_catalog.jsonb_typeof(v_e->'bundle') = 'array' THEN v_e->'bundle' END;
    IF v_bundle IS NOT NULL THEN
      v_errors := '[]'::jsonb;
      v_ckeys := '{}';
      v_comps := '[]'::jsonb;
      FOR v_c IN SELECT x.value FROM pg_catalog.jsonb_array_elements(v_bundle) x LOOP
        v_csku := pg_catalog.btrim(v_c->>'sku');
        v_cqty := (v_c->>'quantity')::numeric;
        IF pg_catalog.lower(v_csku) = pg_catalog.lower(v_res->>'sku') THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_self', 'sku', v_csku);
          CONTINUE;
        END IF;
        IF pg_catalog.lower(v_csku) = ANY (v_ckeys) THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_duplicate', 'sku', v_csku);
          CONTINUE;
        END IF;
        v_ckeys := v_ckeys || pg_catalog.lower(v_csku);
        SELECT count(*) INTO v_live FROM public.products p
        WHERE p.tenant_id = v_tenant AND pg_catalog.lower(p.sku) = pg_catalog.lower(v_csku) AND p.deleted_at IS NULL;
        v_batch_kind := v_batch_skus->>pg_catalog.lower(v_csku);
        IF (v_live + (CASE WHEN v_batch_kind IS NULL THEN 0 ELSE 1 END)) > 1 OR v_batch_kind = 'ambiguous' THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_ambiguous', 'sku', v_csku);
        ELSIF v_live = 1 THEN
          SELECT p.id, p.sku, p.is_bundle, p.track_inventory INTO v_live_prod FROM public.products p
          WHERE p.tenant_id = v_tenant AND pg_catalog.lower(p.sku) = pg_catalog.lower(v_csku) AND p.deleted_at IS NULL;
          IF v_live_prod.is_bundle THEN
            v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_is_bundle', 'sku', v_csku);
          ELSIF NOT v_live_prod.track_inventory THEN
            v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_not_stockable', 'sku', v_csku);
          ELSE
            v_comps := v_comps || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
              'sku', v_live_prod.sku, 'product_id', v_live_prod.id, 'quantity', v_cqty::integer));
          END IF;
        ELSIF v_batch_kind = 'bundle' THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_is_bundle', 'sku', v_csku);
        ELSIF v_batch_kind = 'simple' THEN
          SELECT s INTO v_csku FROM pg_catalog.unnest(v_new_skus) s WHERE pg_catalog.lower(s) = pg_catalog.lower(v_csku) LIMIT 1;
          v_comps := v_comps || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'sku', v_csku, 'product_id', NULL, 'quantity', v_cqty::integer));
        ELSE
          v_deleted := EXISTS (SELECT 1 FROM public.products p
                               WHERE p.tenant_id = v_tenant AND pg_catalog.lower(p.sku) = pg_catalog.lower(v_csku));
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items',
            'code', CASE WHEN v_deleted THEN 'component_deleted' ELSE 'component_not_found' END, 'sku', v_csku);
        END IF;
      END LOOP;

      IF pg_catalog.jsonb_array_length(v_errors) > 0 THEN
        IF v_res->>'action' = 'create' THEN
          v_creates := v_creates - 1;
          v_bundle_creates := v_bundle_creates - 1;
        ELSIF v_res->>'action' = 'bundle_update' THEN
          v_bundle_updates := v_bundle_updates - 1;
        END IF;
        IF v_res->>'action' <> 'error' THEN
          v_err := v_err + 1;
        END IF;
        v_res := v_res || pg_catalog.jsonb_build_object('action', 'error', 'errors', (v_res->'errors') || v_errors);
      ELSE
        v_res := pg_catalog.jsonb_set(v_res, '{bundle_items}', v_comps);
        -- Same recipe as today: nothing to change.
        IF v_res->>'action' = 'bundle_update' AND NOT EXISTS (
             SELECT 1 FROM (
               SELECT (x->>'product_id')::uuid AS pid, (x->>'quantity')::numeric AS q FROM pg_catalog.jsonb_array_elements(v_comps) x
             ) n FULL JOIN (
               SELECT b.component_product_id AS pid, b.quantity AS q FROM public.product_bundle_items b
               WHERE b.tenant_id = v_tenant AND b.bundle_product_id = (v_res->>'product_id')::uuid
             ) o ON o.pid = n.pid
             WHERE n.pid IS NULL OR o.pid IS NULL OR n.q <> o.q) THEN
          v_bundle_updates := v_bundle_updates - 1;
          v_noop := v_noop + 1;
          v_res := v_res || pg_catalog.jsonb_build_object('action', 'noop',
                                                          'warnings', (v_res->'warnings') || '"bundle_unchanged"'::jsonb);
        END IF;
      END IF;
    END IF;
    v_plan2 := v_plan2 || pg_catalog.jsonb_build_array(v_e || pg_catalog.jsonb_build_object('res', v_res));
  END LOOP;
  v_plan := v_plan2;

  v_summary := pg_catalog.jsonb_build_object(
    'total_rows', pg_catalog.jsonb_array_length(p_rows), 'create', v_creates, 'stock_in', v_stock,
    'noop', v_noop, 'errors', v_err, 'units_in', v_units::numeric(14, 4)::text,
    'bundle_create', v_bundle_creates, 'bundle_update', v_bundle_updates);

  IF NOT p_commit OR v_err > 0 THEN
    SELECT coalesce(pg_catalog.jsonb_agg(e->'res' ORDER BY (e->'res'->>'row')::integer), '[]'::jsonb)
      INTO v_final FROM pg_catalog.jsonb_array_elements(v_plan) e;
    RETURN pg_catalog.jsonb_build_object(
      'status', CASE WHEN p_commit THEN 'rejected' ELSE 'preview' END,
      'batch_id', NULL, 'summary', v_summary, 'rows', v_final);
  END IF;

  -- ---------------------------------------------------------------- apply 1: simple creates
  FOR v_e IN SELECT e.value FROM pg_catalog.jsonb_array_elements(v_plan) e
             WHERE e.value->'res'->>'action' = 'create' AND pg_catalog.jsonb_typeof(e.value->'bundle') IS DISTINCT FROM 'array'
             ORDER BY (e.value->'res'->>'row')::integer LOOP
    v_r := v_e->'in';
    INSERT INTO public.products (
      tenant_id, sku, name, category, barcode, uom, cost_price, mrp, selling_price, tax_code, weight_kg,
      is_bundle, track_inventory
    ) VALUES (
      v_tenant, v_r->>'sku', pg_catalog.btrim(v_r->>'name'), v_r->>'category', v_r->>'barcode',
      coalesce(v_r->>'uom', 'ea'), (v_r->>'cost_price')::numeric, (v_r->>'mrp')::numeric,
      (v_r->>'selling_price')::numeric, v_r->>'tax_code', (v_r->>'weight_kg')::numeric, false, true
    )
    RETURNING id INTO v_pid;
    v_created := v_created || pg_catalog.jsonb_build_object(v_r->>'sku', v_pid);
  END LOOP;

  -- ---------------------------------------------------------------- apply 2: stock-ins, lock order
  FOR v_e IN
    SELECT e.value || pg_catalog.jsonb_build_object('pid', coalesce(e.value->'res'->>'product_id', v_created->>(e.value->'in'->>'sku'))) AS value
    FROM pg_catalog.jsonb_array_elements(v_plan) e
    WHERE e.value->'res'->>'action' IN ('create', 'stock_in') AND nullif(e.value->>'qty', '') IS NOT NULL
    ORDER BY e.value->>'wh_id', coalesce(e.value->'res'->>'product_id', v_created->>(e.value->'in'->>'sku'))
  LOOP
    PERFORM app.rpc_stock_adjust(
      (v_e->>'wh_id')::uuid, (v_e->>'pid')::uuid, 'available'::public.stock_bucket, (v_e->>'qty')::numeric,
      CASE WHEN v_e->'res'->>'action' = 'create' THEN 'opening' ELSE 'receipt' END,
      coalesce(nullif(pg_catalog.btrim(v_e->'in'->>'reason'), ''), 'CSV import'), NULL,
      p_key || ':r' || (v_e->'res'->>'row'));
  END LOOP;

  -- ---------------------------------------------------------------- apply 3: bundles
  FOR v_e IN SELECT e.value FROM pg_catalog.jsonb_array_elements(v_plan) e
             WHERE e.value->'res'->>'action' IN ('create', 'bundle_update') AND pg_catalog.jsonb_typeof(e.value->'bundle') = 'array'
             ORDER BY (e.value->'res'->>'row')::integer LOOP
    v_r := v_e->'in';
    v_res := v_e->'res';
    IF v_res->>'action' = 'create' THEN
      INSERT INTO public.products (
        tenant_id, sku, name, category, barcode, uom, cost_price, mrp, selling_price, tax_code, weight_kg,
        is_bundle, track_inventory
      ) VALUES (
        v_tenant, v_r->>'sku', pg_catalog.btrim(v_r->>'name'), v_r->>'category', v_r->>'barcode',
        coalesce(v_r->>'uom', 'ea'), (v_r->>'cost_price')::numeric, (v_r->>'mrp')::numeric,
        (v_r->>'selling_price')::numeric, v_r->>'tax_code', (v_r->>'weight_kg')::numeric, true, false
      )
      RETURNING id INTO v_pid;
      v_created := v_created || pg_catalog.jsonb_build_object(v_r->>'sku', v_pid);
    ELSE
      v_pid := (v_res->>'product_id')::uuid;
      PERFORM 1 FROM public.products p WHERE p.tenant_id = v_tenant AND p.id = v_pid AND p.deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'sku';
      END IF;
      DELETE FROM public.product_bundle_items b WHERE b.tenant_id = v_tenant AND b.bundle_product_id = v_pid;
    END IF;
    INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
    SELECT v_tenant, v_pid, coalesce((x->>'product_id')::uuid, (v_created->>(x->>'sku'))::uuid), (x->>'quantity')::numeric
    FROM pg_catalog.jsonb_array_elements(v_res->'bundle_items') x;
  END LOOP;

  -- Results in row order, with the ids of everything created.
  FOR v_e IN SELECT e.value FROM pg_catalog.jsonb_array_elements(v_plan) e ORDER BY (e.value->'res'->>'row')::integer LOOP
    v_res := v_e->'res';
    IF v_res->>'product_id' IS NULL AND v_created ? (v_res->>'sku') THEN
      v_res := pg_catalog.jsonb_set(v_res, '{product_id}', v_created->(v_res->>'sku'));
    END IF;
    IF pg_catalog.jsonb_typeof(v_res->'bundle_items') = 'array' THEN
      SELECT pg_catalog.jsonb_agg(CASE WHEN x->>'product_id' IS NULL
               THEN pg_catalog.jsonb_set(x, '{product_id}', v_created->(x->>'sku')) ELSE x END)
        INTO v_comps FROM pg_catalog.jsonb_array_elements(v_res->'bundle_items') x;
      v_res := pg_catalog.jsonb_set(v_res, '{bundle_items}', v_comps);
    END IF;
    v_final := v_final || pg_catalog.jsonb_build_array(v_res);
  END LOOP;

  v_out := pg_catalog.jsonb_build_object('summary', v_summary, 'rows', v_final);
  INSERT INTO public.catalog_import_batches (
    tenant_id, idempotency_key, request_hash, row_count, created_count, stocked_count, result
  ) VALUES (
    v_tenant, p_key, v_hash, pg_catalog.jsonb_array_length(p_rows), v_creates,
    (SELECT count(*)::integer FROM pg_catalog.jsonb_array_elements(v_final) f
     WHERE f->>'stock_qty' IS NOT NULL AND f->>'action' IN ('create', 'stock_in')),
    v_out
  )
  RETURNING id INTO v_batch;
  RETURN v_out || pg_catalog.jsonb_build_object('status', 'committed', 'batch_id', v_batch);
END;
$$;

-- ===========================================================================
-- Ownership + EXECUTE (internals owner-only)
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO ledger_writer, sync_runner;
ALTER FUNCTION app.bundle_component_costs(uuid[]) OWNER TO ledger_writer;
ALTER FUNCTION app.order_line_components(uuid, uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.order_line_sync_returned(uuid, uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.tg_order_items_snapshot_components() OWNER TO ledger_writer;
ALTER FUNCTION app.tg_inventory_push_flush() OWNER TO sync_runner;
REVOKE CREATE ON SCHEMA app FROM ledger_writer, sync_runner;

REVOKE ALL ON FUNCTION
  app.order_line_components(uuid, uuid),
  app.order_line_sync_returned(uuid, uuid),
  app.tg_order_items_snapshot_components(),
  app.tg_order_item_components_immutable(),
  app.inventory_push_mark(text),
  app.tg_stock_balances_mark_push(),
  app.tg_bundle_items_mark_push(),
  app.tg_inventory_push_flush()
FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker;
-- Mark triggers run as whichever role writes the row (ledger_writer, app_runtime, migration owner).
GRANT EXECUTE ON FUNCTION app.inventory_push_mark(text) TO ledger_writer, app_runtime;
REVOKE ALL ON FUNCTION app.bundle_component_costs(uuid[]) FROM PUBLIC, anon, authenticated, service_role, app_login, sync_worker;
GRANT EXECUTE ON FUNCTION app.bundle_component_costs(uuid[]) TO app_runtime;

-- ===========================================================================
-- Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
BEGIN
  IF has_table_privilege('app_runtime', 'public.order_item_components', 'INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_any_column_privilege('app_runtime', 'public.order_item_components', 'INSERT,UPDATE') THEN
    RAISE EXCEPTION 'app_runtime must not write public.order_item_components directly';
  END IF;
  IF has_table_privilege('ledger_writer', 'public.order_item_components', 'DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'recipe snapshots must not be deletable';
  END IF;
  IF has_function_privilege('app_runtime', 'app.order_line_components(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.tg_inventory_push_flush()', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.order_stock_apply(uuid, uuid, text, uuid, text, integer, boolean, public.stock_bucket, jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION '6.6 internals must not be executable by app_runtime';
  END IF;
  FOR r IN
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
           EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid) AS has_policy
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF NOT (r.relrowsecurity AND r.relforcerowsecurity AND r.has_policy) THEN
      RAISE EXCEPTION 'RLS coverage gap on public.%', r.relname;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public.order_item_components'::regclass
                 AND a.attname = 'tenant_id' AND a.attnotnull) THEN
    RAISE EXCEPTION 'public.order_item_components must have tenant_id NOT NULL';
  END IF;
END $$;
