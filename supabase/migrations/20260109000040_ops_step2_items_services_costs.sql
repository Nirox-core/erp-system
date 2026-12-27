-- Ops Step 2: selling items, associated items (boxes, tape), reusable services and Products (combos), and a cost breakdown.
--   A. products.item_kind / is_sellable / is_transport_service / service_tax_mode, with strict checks and a conversion guard.
--      One trigger (app.tg_refuse_item_kinds) keeps associated items off customer documents and channels, and services off purchase orders.
--   B. order_associated_items: the boxes and tape an order needs. Taken when the order leaves (whatever is there, never below 0, never a
--      reason to hold the order), put back exactly when the order is cancelled or its invoice is voided.
--   C. products.purchase_cost is what the supplier is paid; cost_price is purchase_cost plus product_extra_costs, computed here only.
--      A Product's cost is always calculated live by app.product_full_costs (components + its own extras) and never stored.
--      Stock is bought and valued on purchase_cost; margins, quotes and profit use the full cost.
-- Rollback: restore the functions patched here from 022, 025, 026, 036, 037, 038 and 039 and v_sku_profitability from 026, then drop the three
-- tables, the triggers and functions created here, and the five products columns.
SET lock_timeout = '5s';

-- Text patch of a deployed function: fails unless the text occurs exactly p_hits times. CREATE OR REPLACE keeps owner and grants.
CREATE FUNCTION app.p40_patch(p_fn regprocedure, p_find text, p_replace text, p_hits integer DEFAULT 1)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  -- A migration applied from a Windows checkout left CRLF in the stored body.
  v_def text := pg_catalog.replace(pg_catalog.pg_get_functiondef(p_fn), E'\r\n', E'\n');
  v_find text := pg_catalog.replace(p_find, E'\r\n', E'\n');
  v_hits integer := (length(v_def) - length(replace(v_def, v_find, ''))) / length(v_find);
BEGIN
  IF v_hits <> p_hits THEN
    RAISE EXCEPTION 'expected % match(es) in %, found %: %', p_hits, p_fn, v_hits, p_find;
  END IF;
  EXECUTE pg_catalog.replace(v_def, v_find, pg_catalog.replace(p_replace, E'\r\n', E'\n'));
END;
$$;
REVOKE ALL ON FUNCTION app.p40_patch(regprocedure, text, text, integer) FROM PUBLIC;

-- ===========================================================================
-- A. Item types
-- ===========================================================================
ALTER TABLE public.products
  ADD COLUMN item_kind text NOT NULL DEFAULT 'goods',
  ADD COLUMN is_sellable boolean NOT NULL DEFAULT true,
  ADD COLUMN is_transport_service boolean NOT NULL DEFAULT false,
  ADD COLUMN service_tax_mode text NOT NULL DEFAULT 'standard',
  ADD COLUMN purchase_cost numeric(14, 4),
  ADD CONSTRAINT products_item_kind_check CHECK (item_kind IN ('goods', 'associated', 'service')),
  ADD CONSTRAINT products_sellable_matches_kind CHECK (is_sellable = (item_kind <> 'associated')),
  ADD CONSTRAINT products_transport_is_service CHECK (NOT is_transport_service OR item_kind = 'service'),
  ADD CONSTRAINT products_service_tax_mode_check CHECK (
    service_tax_mode IN ('standard', 'same_as_goods') AND (service_tax_mode = 'standard' OR item_kind = 'service')),
  ADD CONSTRAINT products_bundle_is_goods CHECK (NOT is_bundle OR (item_kind = 'goods' AND is_sellable AND NOT track_inventory AND NOT track_expiry)),
  ADD CONSTRAINT products_service_holds_no_stock CHECK (item_kind <> 'service' OR (NOT is_bundle AND NOT track_inventory AND NOT track_expiry)),
  ADD CONSTRAINT products_purchase_cost_nonneg CHECK (purchase_cost IS NULL OR purchase_cost >= 0);
CREATE INDEX products_tenant_kind_idx ON public.products (tenant_id, item_kind) WHERE deleted_at IS NULL AND item_kind <> 'goods';
GRANT SELECT (item_kind, is_sellable, is_transport_service, service_tax_mode),
      UPDATE (item_kind, is_sellable, is_transport_service, service_tax_mode) ON public.products TO app_runtime;
-- Same rule as cost_price: the app may write it, and reads it back only through app.product_costs().
GRANT UPDATE (purchase_cost) ON public.products TO app_runtime;
GRANT UPDATE (purchase_cost) ON public.products TO ledger_writer;

-- Nothing changed for these rows, so their "last edited" stamp must not move either.
ALTER TABLE public.products DISABLE TRIGGER products_updated_at;
UPDATE public.products SET purchase_cost = cost_price WHERE NOT is_bundle AND cost_price IS NOT NULL;
ALTER TABLE public.products ENABLE TRIGGER products_updated_at;

-- Refuses item types a table must never hold. Args: the refused kinds, separated by '|'.
CREATE FUNCTION app.tg_refuse_item_kinds()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_kind text;
BEGIN
  -- Rewriting an unrelated column is always allowed; sending a listing to its channel is checked again.
  IF NEW.product_id IS NULL OR (TG_OP = 'UPDATE' AND NEW.product_id IS NOT DISTINCT FROM OLD.product_id
       AND NOT (to_jsonb(NEW)->>'status' = 'queued' AND to_jsonb(OLD)->>'status' IS DISTINCT FROM 'queued')) THEN
    RETURN NEW;
  END IF;
  -- Waits for a type change in flight (app.tg_products_item_kind takes the exclusive side), then reads its result.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('item_kind:' || NEW.tenant_id::text, 0));
  SELECT p.item_kind INTO v_kind FROM public.products p WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id;
  IF v_kind = ANY (pg_catalog.string_to_array(TG_ARGV[0], '|')) THEN
    RAISE EXCEPTION 'this item type cannot be used here' USING ERRCODE = 'OM024', DETAIL = v_kind || '_item';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_refuse_item_kinds() FROM PUBLIC;
CREATE TRIGGER order_items_06_item_kind BEFORE INSERT OR UPDATE ON public.order_items
FOR EACH ROW EXECUTE FUNCTION app.tg_refuse_item_kinds('associated');
CREATE TRIGGER quotation_items_06_item_kind BEFORE INSERT OR UPDATE ON public.quotation_items
FOR EACH ROW EXECUTE FUNCTION app.tg_refuse_item_kinds('associated');
CREATE TRIGGER price_list_items_06_item_kind BEFORE INSERT OR UPDATE ON public.price_list_items
FOR EACH ROW EXECUTE FUNCTION app.tg_refuse_item_kinds('associated');
CREATE TRIGGER purchase_order_items_06_item_kind BEFORE INSERT OR UPDATE ON public.purchase_order_items
FOR EACH ROW EXECUTE FUNCTION app.tg_refuse_item_kinds('service');
CREATE TRIGGER sku_mappings_06_item_kind BEFORE INSERT OR UPDATE ON public.sku_mappings
FOR EACH ROW EXECUTE FUNCTION app.tg_refuse_item_kinds('associated|service');
CREATE TRIGGER channel_listings_06_item_kind BEFORE INSERT OR UPDATE ON public.channel_listings
FOR EACH ROW EXECUTE FUNCTION app.tg_refuse_item_kinds('associated|service');
CREATE TRIGGER store_listings_06_item_kind BEFORE INSERT OR UPDATE ON public.store_listings
FOR EACH ROW EXECUTE FUNCTION app.tg_refuse_item_kinds('associated|service');

-- Conversion guard. DETAIL names what is in the way: open_orders | open_returns | open_quotations | live_listings | stock | open_purchase_orders |
-- bundle_component (used in a Product that would be left without a selling item, or cannot hold a service) | component_untracked.
CREATE FUNCTION app.tg_products_item_kind()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_block text;
BEGIN
  IF NEW.item_kind IS NOT DISTINCT FROM OLD.item_kind THEN
    RETURN NEW;
  END IF;
  -- No order, quote, listing or purchase line can be written for this workspace while the type changes.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('item_kind:' || OLD.tenant_id::text, 0));
  IF OLD.item_kind <> 'associated' THEN
    IF EXISTS (
      SELECT 1 FROM public.orders o
      WHERE o.tenant_id = OLD.tenant_id AND o.deleted_at IS NULL AND o.status IN ('pending', 'confirmed', 'packed', 'shipped')
        AND (EXISTS (SELECT 1 FROM public.order_items i WHERE i.tenant_id = o.tenant_id AND i.order_id = o.id AND i.product_id = OLD.id)
          OR EXISTS (SELECT 1 FROM public.order_item_components c WHERE c.tenant_id = o.tenant_id AND c.order_id = o.id AND c.component_product_id = OLD.id))) THEN
      v_block := 'open_orders';
    ELSIF EXISTS (
      -- Receiving it would skip the stock entry (now a service) or book in goods that were never counted out.
      SELECT 1 FROM public.return_request_items i JOIN public.return_requests r ON r.tenant_id = i.tenant_id AND r.id = i.return_request_id
      WHERE i.tenant_id = OLD.tenant_id AND OLD.id IN (i.product_id, i.component_product_id) AND r.resolved_at IS NULL) THEN
      v_block := 'open_returns';
    ELSIF EXISTS (
      SELECT 1 FROM public.quotation_items i JOIN public.quotations q ON q.tenant_id = i.tenant_id AND q.id = i.quotation_id
      WHERE i.tenant_id = OLD.tenant_id AND i.product_id = OLD.id AND q.deleted_at IS NULL AND q.status NOT IN ('converted', 'cancelled')) THEN
      v_block := 'open_quotations';
    ELSIF EXISTS (SELECT 1 FROM public.channel_listings l WHERE l.tenant_id = OLD.tenant_id AND l.product_id = OLD.id
                    AND (l.on_channel OR l.status IN ('queued', 'live', 'deactivating')))
       OR EXISTS (SELECT 1 FROM public.store_listings s WHERE s.tenant_id = OLD.tenant_id AND s.product_id = OLD.id AND s.is_listed) THEN
      v_block := 'live_listings';
    END IF;
  END IF;
  IF v_block IS NULL AND NEW.item_kind = 'service' THEN
    IF EXISTS (SELECT 1 FROM public.stock_balances b WHERE b.tenant_id = OLD.tenant_id AND b.product_id = OLD.id
                 AND (b.available <> 0 OR b.reserved <> 0 OR b.damaged <> 0 OR b.in_transit <> 0)) THEN
      v_block := 'stock';
    ELSIF EXISTS (
      SELECT 1 FROM public.purchase_order_items i JOIN public.purchase_orders o ON o.tenant_id = i.tenant_id AND o.id = i.purchase_order_id
      WHERE i.tenant_id = OLD.tenant_id AND i.product_id = OLD.id AND o.deleted_at IS NULL AND o.status IN ('draft', 'sent', 'partially_received')) THEN
      v_block := 'open_purchase_orders';
    END IF;
  END IF;
  IF v_block IS NULL AND EXISTS (
    SELECT 1 FROM public.product_bundle_items bi JOIN public.products b ON b.tenant_id = bi.tenant_id AND b.id = bi.bundle_product_id AND b.deleted_at IS NULL
    WHERE bi.tenant_id = OLD.tenant_id AND bi.component_product_id = OLD.id
      AND (NEW.item_kind = 'service'
        OR (NEW.item_kind = 'associated' AND NOT EXISTS (
          SELECT 1 FROM public.product_bundle_items x JOIN public.products g ON g.tenant_id = x.tenant_id AND g.id = x.component_product_id AND g.item_kind = 'goods'
          WHERE x.tenant_id = bi.tenant_id AND x.bundle_product_id = bi.bundle_product_id AND g.id <> OLD.id)))) THEN
    v_block := 'bundle_component';
  END IF;
  IF v_block IS NULL AND NEW.item_kind = 'goods' AND NOT NEW.track_inventory AND EXISTS (
    SELECT 1 FROM public.product_bundle_items bi JOIN public.products b ON b.tenant_id = bi.tenant_id AND b.id = bi.bundle_product_id AND b.deleted_at IS NULL
    WHERE bi.tenant_id = OLD.tenant_id AND bi.component_product_id = OLD.id) THEN
    v_block := 'component_untracked';
  END IF;
  IF v_block IS NOT NULL THEN
    RAISE EXCEPTION 'item type cannot change: %', v_block USING ERRCODE = 'OM023', DETAIL = v_block;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_products_item_kind() FROM PUBLIC;
-- Before products_10_validate, so the reason named here wins over its generic "has stock".
CREATE TRIGGER products_08_item_kind BEFORE UPDATE OF item_kind ON public.products
FOR EACH ROW EXECUTE FUNCTION app.tg_products_item_kind();

-- A component that starts or stops counting changes what its Products can sell: push the new quantity to the channels.
CREATE FUNCTION app.tg_products_kind_mark_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM app.inventory_push_mark('B:' || b.tenant_id::text || '::' || b.bundle_product_id::text)
  FROM public.product_bundle_items b WHERE b.tenant_id = NEW.tenant_id AND b.component_product_id = NEW.id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_products_kind_mark_push() FROM PUBLIC;
CREATE TRIGGER products_40_kind_mark_push AFTER UPDATE OF item_kind ON public.products
FOR EACH ROW WHEN (OLD.item_kind IS DISTINCT FROM NEW.item_kind) EXECUTE FUNCTION app.tg_products_kind_mark_push();
CREATE CONSTRAINT TRIGGER products_kind_enqueue_push AFTER UPDATE OF item_kind ON public.products DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD.item_kind IS DISTINCT FROM NEW.item_kind) EXECUTE FUNCTION app.tg_inventory_push_flush();

-- Recipes: selling items and associated items; never a service or another Product.
SELECT app.p40_patch('app.tg_bundle_items_validate()'::regprocedure,
$f$  SELECT p.is_bundle, p.track_inventory INTO v_comp$f$,
$r$  SELECT p.is_bundle, p.track_inventory, p.item_kind INTO v_comp$r$);
SELECT app.p40_patch('app.tg_bundle_items_validate()'::regprocedure,
$f$  IF NOT v_comp.track_inventory THEN$f$,
$r$  IF v_comp.item_kind = 'service' THEN
    RAISE EXCEPTION 'a service cannot be part of a product' USING ERRCODE = 'OM024', DETAIL = 'service_item';
  END IF;
  -- Boxes and tape may be kept without counting them.
  IF NOT v_comp.track_inventory AND v_comp.item_kind <> 'associated' THEN$r$);
SELECT app.p40_patch('app.tg_products_component_tracking()'::regprocedure,
$f$  IF OLD.track_inventory AND NOT NEW.track_inventory AND EXISTS ($f$,
$r$  IF OLD.track_inventory AND NOT NEW.track_inventory AND NEW.item_kind <> 'associated' AND EXISTS ($r$);

-- Checked at commit (or SET CONSTRAINTS ... IMMEDIATE): recipes are replaced row by row.
CREATE FUNCTION app.tg_bundle_needs_selling_item()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
  v_bundle uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.bundle_product_id ELSE NEW.bundle_product_id END;
BEGIN
  IF EXISTS (SELECT 1 FROM public.product_bundle_items b JOIN public.products p ON p.tenant_id = b.tenant_id AND p.id = b.bundle_product_id AND p.deleted_at IS NULL
             WHERE b.tenant_id = v_tenant AND b.bundle_product_id = v_bundle)
     AND NOT EXISTS (SELECT 1 FROM public.product_bundle_items b JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id
                     WHERE b.tenant_id = v_tenant AND b.bundle_product_id = v_bundle AND c.item_kind = 'goods') THEN
    RAISE EXCEPTION 'a product needs at least one selling item' USING ERRCODE = 'OM024', DETAIL = 'selling_item_required';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_bundle_needs_selling_item() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER product_bundle_items_selling_item AFTER INSERT OR UPDATE OR DELETE ON public.product_bundle_items
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.tg_bundle_needs_selling_item();

-- A recipe is part of its Product: whoever changes it (drawer, CSV import) moves the Product's "last edited" stamp, so an open form
-- that still shows the old recipe is refused as stale. Touching purchase_cost of a Product changes nothing else (products_16_cost).
CREATE FUNCTION app.tg_bundle_items_touch_product()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.products p SET purchase_cost = p.purchase_cost
  FROM (SELECT DISTINCT c.tenant_id, c.bundle_product_id FROM changed c) x
  WHERE p.tenant_id = x.tenant_id AND p.id = x.bundle_product_id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_bundle_items_touch_product() FROM PUBLIC;
CREATE TRIGGER product_bundle_items_60_touch_insert AFTER INSERT ON public.product_bundle_items
REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION app.tg_bundle_items_touch_product();
CREATE TRIGGER product_bundle_items_60_touch_update AFTER UPDATE ON public.product_bundle_items
REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION app.tg_bundle_items_touch_product();
CREATE TRIGGER product_bundle_items_60_touch_delete AFTER DELETE ON public.product_bundle_items
REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION app.tg_bundle_items_touch_product();

CREATE FUNCTION app.product_is_service(p_tenant uuid, p_product uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.products p WHERE p.tenant_id = p_tenant AND p.id = p_product AND p.item_kind = 'service');
$$;

-- ===========================================================================
-- B. Associated items on orders
-- ===========================================================================
CREATE TABLE public.order_associated_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  order_id uuid NOT NULL,
  order_item_id uuid NOT NULL,
  product_id uuid NOT NULL,
  quantity_needed numeric(14, 4) NOT NULL,
  quantity_taken numeric(14, 4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_associated_items_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT order_associated_items_line_key UNIQUE (tenant_id, order_item_id, product_id),
  CONSTRAINT order_associated_items_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT order_associated_items_item_fkey FOREIGN KEY (tenant_id, order_item_id) REFERENCES public.order_items (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT order_associated_items_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_associated_items_qty CHECK (quantity_needed > 0 AND quantity_taken >= 0 AND quantity_taken <= quantity_needed)
);
CREATE INDEX order_associated_items_tenant_order_idx ON public.order_associated_items (tenant_id, order_id);
CREATE INDEX order_associated_items_tenant_product_idx ON public.order_associated_items (tenant_id, product_id);
CREATE TRIGGER order_associated_items_05_guard BEFORE INSERT OR UPDATE ON public.order_associated_items
FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('order_id=orders', 'order_item_id=order_items', 'product_id=products');

ALTER TABLE public.order_associated_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_associated_items FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_associated_items FROM PUBLIC, anon, authenticated, app_runtime;
GRANT SELECT ON public.order_associated_items TO app_runtime;
GRANT SELECT, INSERT ON public.order_associated_items TO ledger_writer;
GRANT UPDATE (quantity_taken) ON public.order_associated_items TO ledger_writer;
CREATE POLICY order_associated_items_tenant_isolation ON public.order_associated_items
  FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));
-- Same read scope as order_items: a sales rep sees only the orders they can see.
CREATE POLICY order_associated_items_read_scope ON public.order_associated_items AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff', 'viewer')
         OR EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = order_associated_items.tenant_id AND o.id = order_associated_items.order_id));
CREATE POLICY order_associated_items_ledger_worker ON public.order_associated_items FOR ALL TO ledger_writer
  USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)));

SELECT app.p40_patch('app.tg_order_items_snapshot_components()'::regprocedure,
$f$AND c.id = b.component_product_id AND c.track_inventory
  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id AND p.is_bundle;$f$,
$r$AND c.id = b.component_product_id AND c.track_inventory AND c.item_kind = 'goods'
  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id AND p.is_bundle;
  -- Boxes and tape are kept apart: reservations, scans and returns read order_item_components only.
  INSERT INTO public.order_associated_items (tenant_id, order_id, order_item_id, product_id, quantity_needed)
  SELECT NEW.tenant_id, NEW.order_id, NEW.id, b.component_product_id, pg_catalog.round(NEW.quantity * b.quantity, 4)
  FROM public.products p
  JOIN public.product_bundle_items b ON b.tenant_id = p.tenant_id AND b.bundle_product_id = p.id
  JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id AND c.item_kind = 'associated'
  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id AND p.is_bundle AND pg_catalog.round(NEW.quantity * b.quantity, 4) > 0;$r$);

-- Takes what is on the shelf (fulfil), or puts back exactly what was taken (unfulfil, release). Never raises for a shortage.
-- The caller has locked the balance rows. Batches are read off the ledger, not recorded in stock_batch_allocations: the packing gate
-- counts those, and a roll of tape must not ask for a scan or hold an order because it expired.
CREATE FUNCTION app.order_associated_apply(p_tenant uuid, p_order uuid, p_mode text, p_op uuid, p_key text, p_leg integer,
                                           p_warehouse uuid, p_reason text, p_channel text)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_a record;
  v_b record;
  v_leg integer := p_leg;
  v_left numeric;
  v_q numeric;
  v_moved numeric;
  v_sign integer := CASE WHEN p_mode = 'fulfil' THEN -1 ELSE 1 END;
  v_type text := CASE WHEN p_mode = 'fulfil' THEN 'sale' ELSE 'sale_reversal' END;
BEGIN
  IF p_warehouse IS NULL OR p_mode NOT IN ('fulfil', 'unfulfil', 'release') THEN
    RETURN v_leg;
  END IF;
  FOR v_a IN
    SELECT a.id, a.product_id, a.quantity_needed, a.quantity_taken, p.track_expiry
    FROM public.order_associated_items a
    JOIN public.products p ON p.tenant_id = a.tenant_id AND p.id = a.product_id AND p.deleted_at IS NULL AND p.track_inventory
    WHERE a.tenant_id = p_tenant AND a.order_id = p_order
    ORDER BY a.product_id, a.id
    FOR UPDATE OF a
  LOOP
    IF p_mode = 'fulfil' THEN
      v_left := least(app.stock_sellable(p_tenant, p_warehouse, v_a.product_id), v_a.quantity_needed - v_a.quantity_taken);
    ELSE
      v_left := v_a.quantity_taken;
    END IF;
    CONTINUE WHEN v_left <= 0;
    v_moved := 0;
    IF NOT v_a.track_expiry THEN
      v_leg := v_leg + 1;
      PERFORM app.stock_post_row(p_tenant, p_op, 'op:' || p_key || ':' || v_leg::text, p_warehouse, v_a.product_id, NULL, 'available',
                                 v_sign * v_left, v_type, p_reason, NULL, 'order', p_order::text, p_channel, NULL);
      v_moved := v_left;
    ELSE
      FOR v_b IN
        SELECT s.id, s.expiry_date,
          CASE WHEN p_mode = 'fulfil' THEN CASE WHEN s.expiry_date >= app.tenant_today(p_tenant) THEN s.available_qty ELSE 0 END
               ELSE (SELECT coalesce(-sum(l.quantity_delta), 0) FROM public.stock_ledger l
                     WHERE l.tenant_id = p_tenant AND l.product_id = v_a.product_id AND l.batch_id = s.id AND l.warehouse_id = p_warehouse
                       AND l.reference_type = 'order' AND l.reference_id = p_order::text AND l.bucket = 'available'
                       AND l.movement_type IN ('sale', 'sale_reversal')) END AS open_qty
        FROM public.stock_batches s
        WHERE s.tenant_id = p_tenant AND s.warehouse_id = p_warehouse AND s.product_id = v_a.product_id
        ORDER BY s.expiry_date, s.id
        FOR UPDATE OF s
      LOOP
        EXIT WHEN v_left <= 0;
        CONTINUE WHEN v_b.open_qty <= 0;
        v_q := least(v_left, v_b.open_qty);
        v_leg := v_leg + 1;
        PERFORM app.stock_post_row(p_tenant, p_op, 'op:' || p_key || ':' || v_leg::text, p_warehouse, v_a.product_id, v_b.id, 'available',
                                   v_sign * v_q, v_type, p_reason, NULL, 'order', p_order::text, p_channel, NULL);
        v_left := v_left - v_q;
        v_moved := v_moved + v_q;
      END LOOP;
    END IF;
    UPDATE public.order_associated_items a SET quantity_taken = a.quantity_taken - v_sign * v_moved
    WHERE a.tenant_id = p_tenant AND a.id = v_a.id AND v_moved > 0;
  END LOOP;
  RETURN v_leg;
END;
$$;

SELECT app.p40_patch('app.order_stock_apply(uuid,uuid,text,uuid,text,integer,boolean,public.stock_bucket,jsonb)'::regprocedure,
$f$    WHERE i.tenant_id = p_tenant AND i.order_id = p_order
    ORDER BY 1
  LOOP$f$,
$r$    WHERE i.tenant_id = p_tenant AND i.order_id = p_order
    UNION
    SELECT a.product_id
    FROM public.order_associated_items a
    JOIN public.products p ON p.tenant_id = a.tenant_id AND p.id = a.product_id AND p.deleted_at IS NULL AND p.track_inventory
    WHERE a.tenant_id = p_tenant AND a.order_id = p_order AND p_mode IN ('fulfil', 'unfulfil', 'release') AND v_order.warehouse_id IS NOT NULL
    ORDER BY 1
  LOOP$r$);
SELECT app.p40_patch('app.order_stock_apply(uuid,uuid,text,uuid,text,integer,boolean,public.stock_bucket,jsonb)'::regprocedure,
$f$  last_leg := v_leg;$f$,
$r$  -- Boxes and tape last, and only what is there: they never decide whether the order can go. Customer returns leave them out.
  v_leg := app.order_associated_apply(p_tenant, p_order, p_mode, p_op, p_key, v_leg, v_order.warehouse_id, v_reason, v_order.channel);
  last_leg := v_leg;$r$);

-- Availability, reservations and channel stock count selling items only.
SELECT app.p40_patch('app.bundle_available_by_warehouse(uuid,uuid,uuid[])'::regprocedure,
$f$AND c.id = bi.component_product_id AND c.track_inventory$f$, $r$AND c.id = bi.component_product_id AND c.track_inventory AND c.item_kind = 'goods'$r$);
SELECT app.p40_patch('app.order_item_components(uuid,uuid)'::regprocedure,
$f$AND c.id = b.component_product_id AND c.track_inventory$f$, $r$AND c.id = b.component_product_id AND c.track_inventory AND c.item_kind = 'goods'$r$);
SELECT app.p40_patch('app.sellable_units(uuid,uuid,uuid[])'::regprocedure,
$f$AND c.id = b.component_product_id AND c.track_inventory$f$, $r$AND c.id = b.component_product_id AND c.track_inventory AND c.item_kind = 'goods'$r$);
SELECT app.p40_patch('app.tg_inventory_push_flush()'::regprocedure,
$f$      WHERE e.kind = 'P'
      UNION$f$,
$r$      JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id AND c.item_kind = 'goods'
      WHERE e.kind = 'P'
      UNION$r$);
SELECT app.p40_patch('app.expiry_push(uuid,uuid[])'::regprocedure,
$f$        SELECT 1 FROM public.product_bundle_items b
        WHERE$f$,
$r$        SELECT 1 FROM public.product_bundle_items b
        JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id AND c.item_kind = 'goods'
        WHERE$r$);
SELECT app.p40_patch('app.sync_job_context(uuid,uuid)'::regprocedure,
$f$        WHERE b.tenant_id = v_job.tenant_id AND b.bundle_product_id = v_product_id;$f$,
$r$        WHERE b.tenant_id = v_job.tenant_id AND b.bundle_product_id = v_product_id AND cp.item_kind = 'goods';$r$);
-- A mapping left behind by an item that became a box: the marketplace line is kept, unmapped, instead of refusing the order.
SELECT app.p40_patch('app.order_ingest_one(uuid,uuid,text,uuid,jsonb)'::regprocedure,
$f$      JOIN public.products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id AND p.deleted_at IS NULL
$f$,
$r$      JOIN public.products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id AND p.deleted_at IS NULL AND p.item_kind <> 'associated'
$r$);

-- Services: nothing to pick, scan or put back on a shelf.
SELECT app.p40_patch('app.order_pack_requirements(uuid,uuid,boolean)'::regprocedure,
$f$      WHERE i.tenant_id = p_tenant AND i.order_id = p_order AND i.product_id IS NOT NULL$f$,
$r$      WHERE i.tenant_id = p_tenant AND i.order_id = p_order AND i.product_id IS NOT NULL AND NOT app.product_is_service(p_tenant, i.product_id)$r$);
SELECT app.p40_patch('app.rpc_return_create(jsonb,text)'::regprocedure,
$f$    v_component := nullif(v_e->>'component_product_id', '')::uuid;$f$,
$r$    IF app.product_is_service(v_tenant, v_item.product_id) THEN
      RAISE EXCEPTION 'a service cannot be sent back' USING ERRCODE = 'OM024', DETAIL = 'service_item';
    END IF;
    v_component := nullif(v_e->>'component_product_id', '')::uuid;$r$);
SELECT app.p40_patch('app.rpc_rto_receive(jsonb,text)'::regprocedure,
$f$    BEGIN
      v_comp := nullif(v_item->>'component_id', '')::uuid;$f$,
$r$    IF EXISTS (SELECT 1 FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.id::text = v_item->>'order_item_id' AND app.product_is_service(v_tenant, i.product_id)) THEN
      RAISE EXCEPTION 'a service cannot be received' USING ERRCODE = 'OM024', DETAIL = 'service_item';
    END IF;
    BEGIN
      v_comp := nullif(v_item->>'component_id', '')::uuid;$r$);
SELECT app.p40_patch('app.rpc_rto_receive(jsonb,text)'::regprocedure,
$f$  FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id;$f$,
$r$  FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND NOT app.product_is_service(v_tenant, i.product_id);$r$);
SELECT app.p40_patch('app.rpc_return_receive(uuid,jsonb,timestamptz,text)'::regprocedure,
$f$  FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id;$f$,
$r$  FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND NOT app.product_is_service(v_tenant, i.product_id);$r$);
DO $$
BEGIN
  -- Signature differs between releases of this function: patch the one that exists.
  PERFORM app.p40_patch(p.oid::regprocedure,
    '    IF p_restock_condition IS NOT NULL AND v_item.order_item_id IS NOT NULL THEN',
    '    IF p_restock_condition IS NOT NULL AND v_item.order_item_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.order_items oi WHERE oi.tenant_id = v_tenant AND oi.id = v_item.order_item_id AND app.product_is_service(v_tenant, oi.product_id)) THEN')
  FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname = 'rpc_credit_note_issue';
END $$;

SELECT app.p40_patch('app.doc_validate_lines(uuid,jsonb,text,boolean,boolean)'::regprocedure,
$f$      SELECT p.sku, p.name, p.hsn_sac, p.uom, p.selling_price INTO v_prod$f$,
$r$      SELECT p.sku, p.name, p.hsn_sac, p.uom, p.selling_price, p.item_kind INTO v_prod$r$);
SELECT app.p40_patch('app.doc_validate_lines(uuid,jsonb,text,boolean,boolean)'::regprocedure,
$f$      v_sku := v_prod.sku; v_name := v_prod.name;$f$,
$r$      IF v_prod.item_kind = 'associated' THEN
        RAISE EXCEPTION 'associated items are not sold' USING ERRCODE = 'OM024', DETAIL = 'associated_item';
      END IF;
      v_sku := v_prod.sku; v_name := v_prod.name;$r$);

-- ===========================================================================
-- C. Cost breakdown
-- ===========================================================================
CREATE TABLE public.product_extra_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  label text NOT NULL,
  basis text NOT NULL,
  value numeric(14, 4) NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_extra_costs_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT product_extra_costs_label CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
  CONSTRAINT product_extra_costs_basis CHECK (basis IN ('percent', 'amount')),
  CONSTRAINT product_extra_costs_value CHECK (value >= 0 AND (basis <> 'percent' OR value <= 1000)),
  CONSTRAINT product_extra_costs_sort CHECK (sort_order BETWEEN 0 AND 1000)
);
CREATE INDEX product_extra_costs_tenant_product_idx ON public.product_extra_costs (tenant_id, product_id, sort_order);
CREATE TABLE public.tenant_default_extra_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  label text NOT NULL,
  basis text NOT NULL,
  value numeric(14, 4) NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenant_default_extra_costs_label CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
  CONSTRAINT tenant_default_extra_costs_basis CHECK (basis IN ('percent', 'amount')),
  CONSTRAINT tenant_default_extra_costs_value CHECK (value >= 0 AND (basis <> 'percent' OR value <= 1000)),
  CONSTRAINT tenant_default_extra_costs_sort CHECK (sort_order BETWEEN 0 AND 1000)
);
CREATE INDEX tenant_default_extra_costs_tenant_idx ON public.tenant_default_extra_costs (tenant_id, sort_order);

CREATE TRIGGER product_extra_costs_updated_at BEFORE UPDATE ON public.product_extra_costs
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER tenant_default_extra_costs_updated_at BEFORE UPDATE ON public.tenant_default_extra_costs
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER product_extra_costs_05_guard BEFORE INSERT OR UPDATE ON public.product_extra_costs
FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('product_id=products', 'roles=tenant_admin|operations_manager');
CREATE TRIGGER tenant_default_extra_costs_05_guard BEFORE INSERT OR UPDATE ON public.tenant_default_extra_costs
FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager');

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['product_extra_costs', 'tenant_default_extra_costs'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    -- No direct access at all: read through app.product_extra_cost_lines / app.tenant_default_extra_cost_lines, written by the two RPCs.
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, app_runtime', t);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON public.%I TO ledger_writer', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))', t || '_tenant_isolation', t);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO app_runtime USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
                   t || '_read_scope', t);
  END LOOP;
END $$;
-- The daily digest runs without a workspace in session: it must see a Product's extras, or a loss is missed.
CREATE POLICY product_extra_costs_ledger_worker ON public.product_extra_costs FOR SELECT TO ledger_writer
  USING ((SELECT app.sync_runner_scope(tenant_id)));

-- At most 20 lines per product, and per workspace default list.
CREATE FUNCTION app.tg_extra_costs_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
  v_product uuid := (to_jsonb(NEW)->>'product_id')::uuid;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('extra_costs:' || coalesce(v_product, NEW.tenant_id)::text, 0));
  IF TG_TABLE_NAME = 'product_extra_costs' THEN
    SELECT count(*) INTO v_count FROM public.product_extra_costs x WHERE x.tenant_id = NEW.tenant_id AND x.product_id = v_product;
  ELSE
    SELECT count(*) INTO v_count FROM public.tenant_default_extra_costs x WHERE x.tenant_id = NEW.tenant_id;
  END IF;
  IF v_count >= 20 THEN
    RAISE EXCEPTION 'at most 20 extra cost lines' USING ERRCODE = '22023', DETAIL = 'extra_costs';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_extra_costs_limit() FROM PUBLIC;
CREATE TRIGGER product_extra_costs_10_limit BEFORE INSERT ON public.product_extra_costs FOR EACH ROW EXECUTE FUNCTION app.tg_extra_costs_limit();
CREATE TRIGGER tenant_default_extra_costs_10_limit BEFORE INSERT ON public.tenant_default_extra_costs FOR EACH ROW EXECUTE FUNCTION app.tg_extra_costs_limit();

-- Every line is worked out on the base (never on another extra) and rounded on its own, so the breakdown adds up to the total.
CREATE FUNCTION app.extra_cost_total(p_tenant uuid, p_product uuid, p_base numeric)
RETURNS numeric
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT coalesce(sum(CASE x.basis WHEN 'percent' THEN pg_catalog.round(p_base * x.value / 100, 4) ELSE x.value END), 0)
  FROM public.product_extra_costs x WHERE x.tenant_id = p_tenant AND x.product_id = p_product;
$$;

-- cost_price is never typed in: it is what the item costs to buy plus its extras.
CREATE FUNCTION app.tg_products_cost()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.is_bundle THEN
    -- Calculated from its components whenever it is read (app.product_full_costs).
    NEW.purchase_cost := NULL;
    NEW.cost_price := NULL;
    RETURN NEW;
  END IF;
  -- A writer that only knows cost_price (seed data, older code) means the price paid.
  IF TG_OP = 'INSERT' THEN
    NEW.purchase_cost := coalesce(NEW.purchase_cost, NEW.cost_price);
  ELSIF NEW.cost_price IS DISTINCT FROM OLD.cost_price AND NEW.purchase_cost IS NOT DISTINCT FROM OLD.purchase_cost THEN
    NEW.purchase_cost := NEW.cost_price;
  END IF;
  NEW.cost_price := CASE WHEN NEW.purchase_cost IS NOT NULL
    THEN NEW.purchase_cost + app.extra_cost_total(NEW.tenant_id, NEW.id, NEW.purchase_cost) END;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_products_cost() FROM PUBLIC;
CREATE TRIGGER products_16_cost BEFORE INSERT OR UPDATE OF purchase_cost, cost_price ON public.products
FOR EACH ROW EXECUTE FUNCTION app.tg_products_cost();

CREATE FUNCTION app.tg_extra_costs_recalculate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- Touching purchase_cost runs products_16_cost. A Product's cost is not stored, so only its "last edited" stamp moves.
  UPDATE public.products p SET purchase_cost = p.purchase_cost
  FROM (SELECT DISTINCT c.tenant_id, c.product_id FROM changed c) x
  WHERE p.tenant_id = x.tenant_id AND p.id = x.product_id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_extra_costs_recalculate() FROM PUBLIC;
CREATE TRIGGER product_extra_costs_20_recalc_insert AFTER INSERT ON public.product_extra_costs
REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION app.tg_extra_costs_recalculate();
CREATE TRIGGER product_extra_costs_20_recalc_update AFTER UPDATE ON public.product_extra_costs
REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION app.tg_extra_costs_recalculate();
CREATE TRIGGER product_extra_costs_20_recalc_delete AFTER DELETE ON public.product_extra_costs
REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION app.tg_extra_costs_recalculate();

-- THE cost of a product, for every consumer. Items: purchase cost and extras. Products: the full cost of every component (selling and
-- associated) plus the Product's own extras; unknown (NULL) when any component has no cost or there are no components.
CREATE FUNCTION app.product_full_costs(p_tenant uuid, p_ids uuid[])
RETURNS TABLE (product_id uuid, purchase_cost numeric, component_cost numeric, extra_cost numeric, full_cost numeric)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT x.id, x.purchase_cost, x.component_cost,
         CASE WHEN x.is_bundle THEN x.extra ELSE x.cost_price - x.purchase_cost END,
         CASE WHEN x.is_bundle THEN x.component_cost + x.extra ELSE x.cost_price END
  FROM (
    SELECT p.id, p.is_bundle, CASE WHEN NOT p.is_bundle THEN p.purchase_cost END AS purchase_cost, p.cost_price, c.component_cost,
           CASE WHEN p.is_bundle THEN app.extra_cost_total(p.tenant_id, p.id, c.component_cost) END AS extra
    FROM public.products p
    LEFT JOIN LATERAL (
      SELECT CASE WHEN count(*) > 0 AND count(*) = count(cp.cost_price) THEN pg_catalog.round(sum(cp.cost_price * b.quantity), 4) END AS component_cost
      FROM public.product_bundle_items b JOIN public.products cp ON cp.tenant_id = b.tenant_id AND cp.id = b.component_product_id
      WHERE b.tenant_id = p.tenant_id AND b.bundle_product_id = p.id) c ON p.is_bundle
    WHERE p.tenant_id = p_tenant AND (p_ids IS NULL OR p.id = ANY (p_ids))
  ) x;
$$;

-- The app's only way to a cost: admins and operations managers get rows, everyone else gets none.
DROP FUNCTION app.product_costs(uuid[]);
CREATE FUNCTION app.product_costs(p_product_ids uuid[])
RETURNS TABLE (product_id uuid, cost_price numeric, purchase_cost numeric, component_cost numeric, extra_cost numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF coalesce(app.current_role(), '') NOT IN ('tenant_admin', 'operations_manager') THEN
    RETURN;
  END IF;
  IF p_product_ids IS NOT NULL AND pg_catalog.cardinality(p_product_ids) > 10000 THEN
    RAISE EXCEPTION 'too many products' USING ERRCODE = '22023', DETAIL = 'product_ids';
  END IF;
  RETURN QUERY SELECT f.product_id, f.full_cost, f.purchase_cost, f.component_cost, f.extra_cost FROM app.product_full_costs(app.require_tenant(), p_product_ids) f;
END;
$$;
DROP FUNCTION app.bundle_component_costs(uuid[]);
CREATE FUNCTION app.bundle_component_costs(p_product_ids uuid[])
RETURNS TABLE (product_id uuid, component_cost numeric, extra_cost numeric, full_cost numeric)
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
  RETURN QUERY SELECT f.product_id, f.component_cost, f.extra_cost, f.full_cost FROM app.product_full_costs(v_tenant, p_product_ids) f
  WHERE EXISTS (SELECT 1 FROM public.product_bundle_items b WHERE b.tenant_id = v_tenant AND b.bundle_product_id = f.product_id);
END;
$$;
CREATE FUNCTION app.product_extra_cost_lines(p_product_ids uuid[])
RETURNS TABLE (product_id uuid, lines jsonb)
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
  RETURN QUERY SELECT x.product_id, jsonb_agg(jsonb_build_object('label', x.label, 'basis', x.basis, 'value', x.value::text, 'sortOrder', x.sort_order) ORDER BY x.sort_order, x.id)
  FROM public.product_extra_costs x WHERE x.tenant_id = v_tenant AND x.product_id = ANY (p_product_ids) GROUP BY x.product_id;
END;
$$;

-- Shared shape check: [{label, basis, value, sortOrder?}], at most 20. Blank order = the order given.
CREATE FUNCTION app.extra_cost_lines_check(p_lines jsonb)
RETURNS TABLE (label text, basis text, value numeric, sort_order integer)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_e record;
BEGIN
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(p_lines) > 20 THEN
    RAISE EXCEPTION 'at most 20 extra cost lines' USING ERRCODE = '22023', DETAIL = 'extra_costs';
  END IF;
  FOR v_e IN SELECT e.v, e.n FROM jsonb_array_elements(p_lines) WITH ORDINALITY e(v, n) ORDER BY e.n LOOP
    label := pg_catalog.btrim(v_e.v->>'label');
    basis := v_e.v->>'basis';
    value := app.json_decimal(v_e.v->'value', 'extra_costs');
    IF label IS NULL OR pg_catalog.char_length(label) NOT BETWEEN 1 AND 80 OR basis IS NULL OR basis NOT IN ('percent', 'amount')
       OR (basis = 'percent' AND value > 1000) OR coalesce(v_e.v->>'sortOrder', '0') !~ '^[0-9]{1,3}$' THEN
      RAISE EXCEPTION 'invalid extra cost line' USING ERRCODE = '22023', DETAIL = 'extra_costs';
    END IF;
    sort_order := coalesce((v_e.v->>'sortOrder')::integer, v_e.n::integer - 1);
    RETURN NEXT;
  END LOOP;
END;
$$;
CREATE FUNCTION app.rpc_product_extra_costs_set(p_product_id uuid, p_lines jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  PERFORM 1 FROM public.products p WHERE p.tenant_id = v_tenant AND p.id = p_product_id AND p.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
  END IF;
  DELETE FROM public.product_extra_costs x WHERE x.tenant_id = v_tenant AND x.product_id = p_product_id;
  INSERT INTO public.product_extra_costs (tenant_id, product_id, label, basis, value, sort_order)
  SELECT v_tenant, p_product_id, l.label, l.basis, l.value, l.sort_order FROM app.extra_cost_lines_check(p_lines) l;
END;
$$;
CREATE FUNCTION app.tenant_default_extra_cost_lines()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
BEGIN
  IF coalesce(app.current_role(), '') NOT IN ('tenant_admin', 'operations_manager') THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  RETURN (SELECT jsonb_build_object(
      'lines', coalesce(jsonb_agg(jsonb_build_object('label', x.label, 'basis', x.basis, 'value', x.value::text, 'sortOrder', x.sort_order) ORDER BY x.sort_order, x.id), '[]'::jsonb),
      'updatedAt', max(x.updated_at))
    FROM public.tenant_default_extra_costs x WHERE x.tenant_id = v_tenant);
END;
$$;
-- p_expected_updated_at: the updatedAt the caller loaded; NULL = the list was empty.
CREATE FUNCTION app.rpc_tenant_default_extra_costs_set(p_lines jsonb, p_expected_updated_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_current timestamptz;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('extra_costs:' || v_tenant::text, 0));
  SELECT max(x.updated_at) INTO v_current FROM public.tenant_default_extra_costs x WHERE x.tenant_id = v_tenant;
  IF pg_catalog.date_trunc('milliseconds', v_current) IS DISTINCT FROM pg_catalog.date_trunc('milliseconds', p_expected_updated_at) THEN
    RAISE EXCEPTION 'record changed since it was loaded' USING ERRCODE = 'OM041';
  END IF;
  DELETE FROM public.tenant_default_extra_costs x WHERE x.tenant_id = v_tenant;
  INSERT INTO public.tenant_default_extra_costs (tenant_id, label, basis, value, sort_order, created_at, updated_at)
  SELECT v_tenant, l.label, l.basis, l.value, l.sort_order, pg_catalog.clock_timestamp(), pg_catalog.clock_timestamp() FROM app.extra_cost_lines_check(p_lines) l;
  RETURN app.tenant_default_extra_cost_lines();
END;
$$;

-- ---------------------------------------------------------------------------
-- What is paid for stock: purchase_cost
-- ---------------------------------------------------------------------------
SELECT app.p40_patch('app.rpc_po_receive(uuid,jsonb,uuid,text,text,text)'::regprocedure, 'pr.cost_price', 'pr.purchase_cost', 4);
SELECT app.p40_patch('app.rpc_po_receive(uuid,jsonb,uuid,text,text,text)'::regprocedure, 'SET cost_price = v_new_cost', 'SET purchase_cost = v_new_cost');
SELECT app.p40_patch('app.rpc_po_receive(uuid,jsonb,uuid,text,text,text)'::regprocedure,
$f$    SELECT i.id, i.product_id, i.landed_unit_cost_base, (e.value->>'quantity')::numeric AS qty$f$,
$r$    SELECT i.id, i.product_id, i.landed_unit_cost_base, (e.value->>'quantity')::numeric AS qty,
           -- Boxes and tape that are not counted: the receipt records the latest price, and no stock moves.
           EXISTS (SELECT 1 FROM public.products x WHERE x.tenant_id = v_tenant AND x.id = i.product_id AND x.item_kind = 'associated' AND NOT x.track_inventory) AS cost_only$r$);
SELECT app.p40_patch('app.rpc_po_receive(uuid,jsonb,uuid,text,text,text)'::regprocedure,
$f$    PERFORM app.stock_lock_balances(v_tenant, v_l.product_id, ARRAY[v_wh]);$f$,
$r$    IF NOT v_l.cost_only THEN
      PERFORM app.stock_lock_balances(v_tenant, v_l.product_id, ARRAY[v_wh]);
    END IF;$r$);
SELECT app.p40_patch('app.rpc_po_receive(uuid,jsonb,uuid,text,text,text)'::regprocedure,
$f$    PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_key, v_leg, v_wh, v_l.product_id, 'available', v_l.qty, 'purchase_receipt',
                               NULL, NULL, 'purchase_order', p_po_id::text);$f$,
$r$    IF NOT v_l.cost_only THEN
      PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_key, v_leg, v_wh, v_l.product_id, 'available', v_l.qty, 'purchase_receipt',
                                 NULL, NULL, 'purchase_order', p_po_id::text);
    END IF;$r$);
SELECT app.p40_patch('app.rpc_po_save(jsonb,uuid,timestamptz,text)'::regprocedure,
$f$    SELECT pr.id, pr.sku, pr.name, pr.is_bundle, pr.track_inventory INTO v_prod$f$,
$r$    SELECT pr.id, pr.sku, pr.name, pr.is_bundle, pr.track_inventory, pr.item_kind INTO v_prod$r$);
SELECT app.p40_patch('app.rpc_po_save(jsonb,uuid,timestamptz,text)'::regprocedure,
$f$    IF v_prod.is_bundle OR NOT v_prod.track_inventory THEN$f$,
$r$    IF v_prod.item_kind = 'service' THEN
      RAISE EXCEPTION 'services are not bought on purchase orders' USING ERRCODE = 'OM024', DETAIL = 'service_item';
    END IF;
    IF v_prod.is_bundle OR (NOT v_prod.track_inventory AND v_prod.item_kind <> 'associated') THEN$r$);
SELECT app.p40_patch('app.rpc_supplier_save(jsonb,uuid,timestamptz)'::regprocedure,
$f$(pr.is_bundle OR NOT pr.track_inventory)$f$, $r$(pr.is_bundle OR (NOT pr.track_inventory AND pr.item_kind <> 'associated'))$r$);
SELECT app.p40_patch('app.rpc_buying_list_draft_po(jsonb,boolean,text)'::regprocedure, 'pr.cost_price::text', 'pr.purchase_cost::text', 2);
SELECT app.p40_patch('app.rpc_ai_forecast_inputs(jsonb)'::regprocedure, 'p2.cost_price', 'p2.purchase_cost AS cost_price');

SELECT app.p40_patch('app.inventory_valuation(text,integer,integer)'::regprocedure,
$f$oh.qty, oh.damaged, p.cost_price,$f$, $r$oh.qty, oh.damaged, p.purchase_cost AS cost_price,$r$);
SELECT app.p40_patch('app.inventory_valuation(text,integer,integer)'::regprocedure, 'oh.qty * coalesce(p.cost_price, 0)', 'oh.qty * coalesce(p.purchase_cost, 0)');
SELECT app.p40_patch('app.inventory_valuation(text,integer,integer)'::regprocedure, 'coalesce(f.opening_cost, p.cost_price, 0)', 'coalesce(f.opening_cost, p.purchase_cost, 0)');

-- Buying list: open orders also ask for boxes and tape. Those are not reserved, so what open orders still need comes off what is on hand.
SELECT app.p40_patch('app.buying_list_facts(uuid)'::regprocedure,
$f$    SELECT coalesce(o.warehouse_id, v_default) AS warehouse_id, c.product_id,
           sum(pg_catalog.round((i.quantity - i.fulfilled_qty) * c.factor, 4)) AS demand,
           coalesce(sum(pg_catalog.round((i.quantity - i.fulfilled_qty) * c.factor, 4)) FILTER (WHERE c.component_id IS NOT NULL), 0) AS combo,
           sum(pg_catalog.round(i.reserved_qty * c.factor, 4)) AS reserved,
           count(DISTINCT o.id) AS orders
    FROM public.orders o
    JOIN public.order_items i ON i.tenant_id = o.tenant_id AND i.order_id = o.id AND i.quantity > i.fulfilled_qty
    CROSS JOIN LATERAL app.order_line_components(v_tenant, i.id) c
    WHERE o.tenant_id = v_tenant AND o.deleted_at IS NULL AND o.status IN ('pending', 'confirmed', 'packed')
    GROUP BY 1, 2$f$,
$r$    SELECT z.warehouse_id, z.product_id, sum(z.demand) AS demand, sum(z.combo) AS combo, sum(z.reserved) AS reserved, sum(z.packing) AS packing,
           count(DISTINCT z.order_id) AS orders
    FROM (
      SELECT coalesce(o.warehouse_id, v_default) AS warehouse_id, c.product_id, o.id AS order_id,
             pg_catalog.round((i.quantity - i.fulfilled_qty) * c.factor, 4) AS demand,
             CASE WHEN c.component_id IS NOT NULL THEN pg_catalog.round((i.quantity - i.fulfilled_qty) * c.factor, 4) ELSE 0 END AS combo,
             pg_catalog.round(i.reserved_qty * c.factor, 4) AS reserved, 0::numeric AS packing
      FROM public.orders o
      JOIN public.order_items i ON i.tenant_id = o.tenant_id AND i.order_id = o.id AND i.quantity > i.fulfilled_qty
      CROSS JOIN LATERAL app.order_line_components(v_tenant, i.id) c
      WHERE o.tenant_id = v_tenant AND o.deleted_at IS NULL AND o.status IN ('pending', 'confirmed', 'packed')
      UNION ALL
      SELECT coalesce(o.warehouse_id, v_default), a.product_id, o.id, a.quantity_needed - a.quantity_taken, a.quantity_needed - a.quantity_taken,
             0, a.quantity_needed - a.quantity_taken
      FROM public.orders o
      JOIN public.order_associated_items a ON a.tenant_id = o.tenant_id AND a.order_id = o.id AND a.quantity_needed > a.quantity_taken
      WHERE o.tenant_id = v_tenant AND o.deleted_at IS NULL AND o.status IN ('pending', 'confirmed', 'packed')
    ) z
    GROUP BY 1, 2$r$);
SELECT app.p40_patch('app.buying_list_facts(uuid)'::regprocedure,
$f$p.replenishment_mode AS mode, p.cost_price,$f$, $r$p.replenishment_mode AS mode, p.purchase_cost AS cost_price, coalesce(d.packing, 0) AS packing,$r$);
SELECT app.p40_patch('app.buying_list_facts(uuid)'::regprocedure,
$f$THEN d.demand > 0 ELSE coalesce(ws.reorder_point, p.reorder_point, 0) > 0 END$f$,
$r$THEN d.demand > 0 ELSE coalesce(ws.reorder_point, p.reorder_point, 0) > 0 OR d.packing > 0 END$r$);
SELECT app.p40_patch('app.buying_list_facts(uuid)'::regprocedure,
$f$ELSE f.sellable + f.on_order + f.in_draft < f.reorder_point END$f$, $r$ELSE f.sellable + f.on_order + f.in_draft - f.packing < f.reorder_point END$r$);
SELECT app.p40_patch('app.buying_list_facts(uuid)'::regprocedure,
$f$      'order_count', n.orders,$f$, $r$      'packing_demand_qty', n.packing::numeric(14, 4)::text, 'order_count', n.orders,$r$);

-- ---------------------------------------------------------------------------
-- What a sale costs: the full cost
-- ---------------------------------------------------------------------------
SELECT app.p40_patch('app.quote_apply_margin(uuid,uuid)'::regprocedure,
$f$    SELECT x.id, coalesce(p.cost_price, CASE WHEN p.is_bundle THEN (
             SELECT CASE WHEN count(*) = count(cp.cost_price) THEN sum(cp.cost_price * b.quantity) END
             FROM public.product_bundle_items b
             JOIN public.products cp ON cp.tenant_id = b.tenant_id AND cp.id = b.component_product_id
             WHERE b.tenant_id = p_tenant AND b.bundle_product_id = p.id) END) AS cost
    FROM public.quotation_items x
    LEFT JOIN public.products p ON p.tenant_id = x.tenant_id AND p.id = x.product_id$f$,
$r$    SELECT x.id, f.full_cost AS cost
    FROM public.quotation_items x
    LEFT JOIN app.product_full_costs(p_tenant, ARRAY(SELECT y.product_id FROM public.quotation_items y
                                                     WHERE y.tenant_id = p_tenant AND y.quotation_id = p_quote AND y.product_id IS NOT NULL)) f ON f.product_id = x.product_id$r$);
SELECT app.p40_patch('app.ai_detect_anomalies(uuid,integer)'::regprocedure,
$f$      - s.units * coalesce(p.cost_price, CASE WHEN p.is_bundle THEN (
          SELECT CASE WHEN count(*) = count(c.cost_price) THEN sum(c.cost_price * b.quantity) END
          FROM public.product_bundle_items b JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id
          WHERE b.tenant_id = p_tenant AND b.bundle_product_id = p.id) END) AS net
    FROM sales s JOIN public.products p ON p.tenant_id = p_tenant AND p.id = s.product_id AND p.deleted_at IS NULL$f$,
$r$      - s.units * k.full_cost AS net
    FROM sales s JOIN public.products p ON p.tenant_id = p_tenant AND p.id = s.product_id AND p.deleted_at IS NULL
    LEFT JOIN app.product_full_costs(p_tenant, NULL) k ON k.product_id = p.id$r$);
-- Dead stock is money tied up on the shelf: what was paid for it.
SELECT app.p40_patch('app.ai_detect_anomalies(uuid,integer)'::regprocedure, 'sum(b.available + b.reserved) * p.cost_price AS val', 'sum(b.available + b.reserved) * p.purchase_cost AS val');
SELECT app.p40_patch('app.ai_detect_anomalies(uuid,integer)'::regprocedure, 'GROUP BY p.id, p.sku, p.name, p.cost_price', 'GROUP BY p.id, p.sku, p.name, p.purchase_cost');

CREATE OR REPLACE VIEW public.v_sku_profitability WITH (security_barrier = true) AS
WITH ctx AS (
  SELECT t.id AS tenant_id, coalesce(t.base_currency, 'INR')::text AS currency FROM public.tenants t WHERE t.id = (SELECT app.current_tenant_id())
), lines AS (
  SELECT oi.product_id, oi.order_id,
    CASE WHEN o.status = 'return_rto' THEN 0 ELSE oi.quantity - oi.returned_qty END AS units,
    CASE WHEN o.status = 'return_rto' OR oi.quantity = 0 THEN 0
         ELSE oi.taxable_value * (oi.quantity - oi.returned_qty) / oi.quantity END
      * CASE WHEN o.currency::text = ctx.currency THEN 1 ELSE o.exchange_rate END AS revenue,
    CASE WHEN sum(oi.taxable_value) OVER w > 0 THEN oi.taxable_value / sum(oi.taxable_value) OVER w ELSE 1.0 / count(*) OVER w END AS share
  FROM ctx
  JOIN public.orders o ON o.tenant_id = ctx.tenant_id
  JOIN public.order_items oi ON oi.tenant_id = o.tenant_id AND oi.order_id = o.id
  WHERE o.deleted_at IS NULL AND o.status <> 'cancelled' AND o.placed_at >= now() - interval '30 days'
  WINDOW w AS (PARTITION BY oi.order_id)
), freight AS (
  SELECT s.order_id, sum(coalesce(fr.billed_amount, fr.expected_amount, 0) - coalesce(fr.credit_amount, 0)) AS amount
  FROM ctx
  JOIN public.freight_reconciliation fr ON fr.tenant_id = ctx.tenant_id AND fr.status <> 'void' AND (fr.currency IS NULL OR fr.currency::text = ctx.currency)
  JOIN public.shipments s ON s.tenant_id = fr.tenant_id AND s.id = fr.shipment_id
  WHERE s.order_id IS NOT NULL
  GROUP BY s.order_id
), sales AS (
  SELECT l.product_id, sum(l.units) AS units, sum(l.revenue) AS revenue, sum(coalesce(f.amount, 0) * l.share) AS freight
  FROM lines l LEFT JOIN freight f ON f.order_id = l.order_id
  WHERE l.product_id IS NOT NULL
  GROUP BY l.product_id
), base AS (
  SELECT p.tenant_id, p.id, p.sku, p.name, p.selling_price, p.is_bundle, ctx.currency, k.cost_price AS cost,
    coalesce(s.units, 0) AS units, coalesce(s.revenue, 0) AS revenue, coalesce(s.freight, 0) AS freight
  FROM ctx
  JOIN public.products p ON p.tenant_id = ctx.tenant_id
  LEFT JOIN app.product_costs(NULL) k ON k.product_id = p.id
  LEFT JOIN sales s ON s.product_id = p.id
  WHERE p.deleted_at IS NULL AND p.is_sellable
)
SELECT b.tenant_id, b.id AS product_id, b.sku, b.name, b.cost::numeric(14, 4) AS cost_price, b.selling_price,
  CASE WHEN b.selling_price > 0 AND b.cost IS NOT NULL THEN (b.selling_price - b.cost) / b.selling_price * 100 END AS margin_pct,
  b.is_bundle, b.currency,
  round(b.units, 4) AS units_sold_30d,
  round(b.revenue, 4) AS revenue_30d,
  round(b.cost * b.units, 4) AS cogs_30d,
  round(b.freight, 4) AS freight_30d,
  round(b.revenue - b.cost * b.units - b.freight, 4) AS net_profit_30d,
  CASE WHEN b.revenue > 0 AND b.cost IS NOT NULL THEN round((b.revenue - b.cost * b.units - b.freight) / b.revenue * 100, 2) END AS net_margin_pct_30d
FROM base b
WHERE (SELECT app.current_role()) IN ('tenant_admin', 'operations_manager') AND (SELECT app.ai_view_visible('v_sku_profitability'));

-- ===========================================================================
-- D. Catalog CSV import: type (selling | associated | service | product)
-- ===========================================================================
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$  v_out jsonb;
BEGIN$f$,
$r$  v_out jsonb;
  v_type text;      -- as given: 'selling' | 'associated' | 'service' | 'product' | NULL
  v_kind text;      -- of a new row: 'simple' | 'associated' | 'service' | 'bundle'
  v_goods integer;
BEGIN$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$    v_errors := '[]'::jsonb;
    v_warnings := '[]'::jsonb;
    v_pid := NULL;
$f$,
$r$    v_errors := '[]'::jsonb;
    v_warnings := '[]'::jsonb;
    v_pid := NULL;
    v_type := nullif(pg_catalog.lower(pg_catalog.btrim(v_r->>'type')), '');
    IF v_type IS NOT NULL AND v_type NOT IN ('selling', 'associated', 'service', 'product') THEN
      RAISE EXCEPTION 'invalid item type' USING ERRCODE = '22023', DETAIL = 'type';
    END IF;
    v_kind := CASE coalesce(v_type, CASE WHEN v_bundle IS NOT NULL THEN 'product' ELSE 'selling' END)
                WHEN 'product' THEN 'bundle' WHEN 'selling' THEN 'simple' ELSE v_type END;
    IF v_bundle IS NOT NULL AND v_kind <> 'bundle' THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'type', 'code', 'type_has_no_components');
    END IF;
$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$    SELECT p.id, p.is_bundle, p.track_inventory, p.track_expiry INTO v_prod
    FROM public.products p
    WHERE p.tenant_id = v_tenant AND p.sku = v_sku AND p.deleted_at IS NULL;
    v_found := FOUND;
$f$,
$r$    SELECT p.id, p.is_bundle, p.track_inventory, p.track_expiry, p.item_kind INTO v_prod
    FROM public.products p
    WHERE p.tenant_id = v_tenant AND p.sku = v_sku AND p.deleted_at IS NULL;
    v_found := FOUND;
    IF v_type IS NOT NULL AND (
         (v_found AND v_kind <> CASE WHEN v_prod.is_bundle THEN 'bundle' WHEN v_prod.item_kind = 'goods' THEN 'simple' ELSE v_prod.item_kind END)
         OR (NOT v_found AND v_sku = ANY (v_new_skus) AND v_kind IS DISTINCT FROM v_batch_skus->>pg_catalog.lower(v_sku))) THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'type', 'code', 'type_change');
    END IF;
$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'bundle_not_stockable');
      END IF;
      IF v_found AND NOT v_prod.track_inventory THEN$f$,
$r$        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'bundle_not_stockable');
      ELSIF NOT v_found AND v_batch_skus->>pg_catalog.lower(v_sku) = 'service' AND v_qty IS NOT NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'service_not_stockable');
      END IF;
      IF v_found AND NOT v_prod.track_inventory AND v_prod.item_kind = 'service' AND v_qty IS NOT NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'service_not_stockable');
      ELSIF v_found AND NOT v_prod.track_inventory AND (v_prod.item_kind = 'goods' OR v_qty IS NOT NULL) THEN$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$      IF v_r->>'selling_price' IS NULL THEN$f$,
$r$      IF v_kind = 'bundle' AND v_bundle IS NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'bundle_items_required');
      END IF;
      IF v_kind = 'service' AND v_qty IS NOT NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'service_not_stockable');
      END IF;
      IF v_kind = 'bundle' AND v_r->>'cost_price' IS NOT NULL THEN
        v_warnings := v_warnings || '"bundle_cost_calculated"'::jsonb;
      END IF;
      IF v_r->>'selling_price' IS NULL AND v_kind <> 'associated' THEN$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$                     ELSE v_bno IS NOT NULL AND v_bundle IS NULL END;$f$,
$r$                     ELSE v_bno IS NOT NULL AND v_kind IN ('simple', 'associated') END;$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$             WHEN v_bundle IS NOT NULL THEN 'bundle' ELSE 'simple' END);$f$, $r$             ELSE v_kind END);$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$      v_ckeys := '{}';$f$,
$r$      v_ckeys := '{}';
      v_goods := 0;$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$          SELECT p.id, p.sku, p.is_bundle, p.track_inventory INTO v_live_prod FROM public.products p$f$,
$r$          SELECT p.id, p.sku, p.is_bundle, p.track_inventory, p.item_kind INTO v_live_prod FROM public.products p$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$          ELSIF NOT v_live_prod.track_inventory THEN
            v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_not_stockable', 'sku', v_csku);
          ELSE$f$,
$r$          ELSIF v_live_prod.item_kind = 'service' THEN
            v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_is_service', 'sku', v_csku);
          ELSIF NOT v_live_prod.track_inventory AND v_live_prod.item_kind = 'goods' THEN
            v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_not_stockable', 'sku', v_csku);
          ELSE
            v_goods := v_goods + CASE WHEN v_live_prod.item_kind = 'goods' THEN 1 ELSE 0 END;$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$        ELSIF v_batch_kind = 'simple' THEN$f$,
$r$        ELSIF v_batch_kind = 'service' THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_is_service', 'sku', v_csku);
        ELSIF v_batch_kind IN ('simple', 'associated') THEN
          v_goods := v_goods + CASE WHEN v_batch_kind = 'simple' THEN 1 ELSE 0 END;$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$            'code', CASE WHEN v_deleted THEN 'component_deleted' ELSE 'component_not_found' END, 'sku', v_csku);
        END IF;
      END LOOP;
$f$,
$r$            'code', CASE WHEN v_deleted THEN 'component_deleted' ELSE 'component_not_found' END, 'sku', v_csku);
        END IF;
      END LOOP;
      IF v_goods = 0 AND pg_catalog.jsonb_array_length(v_errors) = 0 THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'selling_item_required');
      END IF;
$r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$    v_r := v_e->'in';
    INSERT INTO public.products (
      tenant_id, sku, name, category, barcode, uom, cost_price, mrp, selling_price, tax_code, weight_kg,
      is_bundle, track_inventory, track_expiry
    ) VALUES ($f$,
$r$    v_r := v_e->'in';
    v_kind := CASE pg_catalog.lower(pg_catalog.btrim(v_r->>'type')) WHEN 'associated' THEN 'associated' WHEN 'service' THEN 'service' ELSE 'goods' END;
    INSERT INTO public.products (
      tenant_id, sku, name, category, barcode, uom, purchase_cost, mrp, selling_price, tax_code, weight_kg,
      is_bundle, item_kind, is_sellable, track_inventory, track_expiry
    ) VALUES ($r$);
SELECT app.p40_patch('app.rpc_catalog_import(jsonb,boolean,text)'::regprocedure,
$f$(v_r->>'weight_kg')::numeric, false, true, nullif($f$,
$r$(v_r->>'weight_kg')::numeric, false, v_kind, v_kind <> 'associated', v_kind <> 'service', nullif($r$);

DROP FUNCTION app.p40_patch(regprocedure, text, text, integer);

-- ===========================================================================
-- Ownership, grants, assertions
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO ledger_writer;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.proname FROM pg_proc p
    WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'product_is_service', 'order_associated_apply', 'extra_cost_total', 'product_full_costs', 'product_costs', 'bundle_component_costs', 'product_extra_cost_lines',
      'extra_cost_lines_check', 'rpc_product_extra_costs_set', 'tenant_default_extra_cost_lines', 'rpc_tenant_default_extra_costs_set')
  LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || r.f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'ALTER FUNCTION ' || r.f || ' OWNER TO ledger_writer';
    IF r.proname IN ('product_is_service', 'product_costs', 'bundle_component_costs', 'product_extra_cost_lines', 'rpc_product_extra_costs_set',
                     'tenant_default_extra_cost_lines', 'rpc_tenant_default_extra_costs_set') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION ' || r.f || ' TO app_runtime';
    END IF;
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;
-- v_sku_profitability reads costs through this function; it answers admins and operations managers of the active workspace only.
GRANT EXECUTE ON FUNCTION app.product_costs(uuid[]) TO ai_readonly;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['order_associated_items', 'product_extra_costs', 'tenant_default_extra_costs'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = ('public.' || t)::regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION '% must force RLS', t;
    END IF;
    IF has_any_column_privilege('anon', 'public.' || t, 'SELECT') OR has_any_column_privilege('authenticated', 'public.' || t, 'SELECT')
       OR has_any_column_privilege('app_runtime', 'public.' || t, 'INSERT,UPDATE') OR has_table_privilege('app_runtime', 'public.' || t, 'DELETE') THEN
      RAISE EXCEPTION 'unexpected direct access to %', t;
    END IF;
  END LOOP;
  IF has_column_privilege('app_runtime', 'public.products', 'purchase_cost', 'SELECT') OR has_column_privilege('app_runtime', 'public.products', 'cost_price', 'SELECT')
     OR has_any_column_privilege('app_runtime', 'public.product_extra_costs', 'SELECT') OR has_any_column_privilege('app_runtime', 'public.tenant_default_extra_costs', 'SELECT') THEN
    RAISE EXCEPTION 'costs are read through app.product_costs only';
  END IF;
  IF has_function_privilege('app_runtime', 'app.product_full_costs(uuid,uuid[])', 'EXECUTE') OR has_function_privilege('app_runtime', 'app.extra_cost_total(uuid,uuid,numeric)', 'EXECUTE')
     OR has_function_privilege('ai_readonly', 'app.product_full_costs(uuid,uuid[])', 'EXECUTE') THEN
    RAISE EXCEPTION 'the internal cost helpers have no role check: they are not for sessions';
  END IF;
  IF (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = 'public.v_sku_profitability'::regclass) <> 'ai_view_owner' THEN
    RAISE EXCEPTION 'v_sku_profitability changed owner';
  END IF;
END $$;

RESET lock_timeout;
