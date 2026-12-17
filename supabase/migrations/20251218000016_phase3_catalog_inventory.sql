-- Phase 3: product catalog, multi-warehouse inventory, stock balance snapshot, atomic ledger RPCs.
--
--  C1  Catalog: barcode symbology, variants (single level, attributes), bundles/kits (virtual,
--      never hold stock), descriptive fields, tax profile link, track_inventory for services.
--      SKU / barcode uniqueness only among live (non-deleted) products so a SKU can be reused.
--  C2  Plan quota on active SKUs (same per-tenant advisory lock as Phase 2). Foreign-tenant
--      references are rejected by a BEFORE trigger that fires ahead of the quota trigger.
--  C3  Catalog writes: tenant_admin / operations_manager only (restrictive RLS + column grants).
--  I1  Bins/shelves per warehouse; per-warehouse reorder point / reorder qty / default bin.
--  I2  stock_balances snapshot (available / reserved / damaged / in_transit) maintained by a
--      BEFORE INSERT trigger on stock_ledger in the same statement: every write path (RPCs,
--      seed, future order flows) keeps snapshot == SUM(ledger) and cannot go negative.
--  I3  stock_operations (append-only, idempotency key + request fingerprint) groups ledger legs.
--  I4  Stock RPCs (adjust, bucket move, transfer dispatch/receive/cancel, customer return,
--      reorder settings) owned by non-bypass ledger_writer; role re-checked under
--      FOR SHARE OF tm. sales_rep / viewer can read availability only (no ledger history).
--  I5  stock_alerts: one open low-stock / out-of-stock alert per (warehouse, SKU); data layer
--      for Phase 7 delivery.
--
--  Error codes: OM001 insufficient stock, OM002 not found, OM003 idempotency key reused with
--  different parameters, OM011 quota, OM020 product in use (DETAIL stock|variants|bundle_component),
--  OM021 transfer not in transit, OM022 product cannot hold stock (bundle / non-tracked).

-- ===========================================================================
-- RBAC helper: role re-read under FOR SHARE (serialises with concurrent demotion/removal)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.require_role_locked(p_roles text[])
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
BEGIN
  IF p_roles IS NULL OR app.current_role() IS NULL OR NOT (app.current_role() = ANY (p_roles)) THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  SELECT tm.role::text INTO v_role
  FROM public.tenant_memberships tm
  JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
  WHERE tm.tenant_id = v_tenant AND tm.user_id = app.current_app_user_id()
  FOR SHARE OF tm;
  IF v_role IS NULL OR NOT (v_role = ANY (p_roles)) THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  RETURN v_role;
END;
$$;

GRANT CREATE ON SCHEMA app TO tenant_provisioner;
ALTER FUNCTION app.require_role_locked(text[]) OWNER TO tenant_provisioner;
REVOKE CREATE ON SCHEMA app FROM tenant_provisioner;
REVOKE ALL ON FUNCTION app.require_role_locked(text[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.require_role_locked(text[]) TO app_runtime, ledger_writer;

-- ===========================================================================
-- C1: catalog columns and constraints
-- ===========================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tax_profiles_tenant_id_id_key') THEN
    ALTER TABLE public.tax_profiles ADD CONSTRAINT tax_profiles_tenant_id_id_key UNIQUE (tenant_id, id);
  END IF;
END $$;

ALTER TABLE public.products
  ADD COLUMN description text,
  ADD COLUMN brand text,
  ADD COLUMN category text,
  ADD COLUMN barcode_type text,
  ADD COLUMN variant_attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN tax_profile_id uuid,
  ADD COLUMN track_inventory boolean NOT NULL DEFAULT true;

ALTER TABLE public.products
  ADD CONSTRAINT products_tax_profile_fkey
    FOREIGN KEY (tenant_id, tax_profile_id) REFERENCES public.tax_profiles (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT products_sku_format CHECK (sku ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$'),
  ADD CONSTRAINT products_name_length CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
  ADD CONSTRAINT products_description_length CHECK (description IS NULL OR char_length(description) <= 5000),
  ADD CONSTRAINT products_brand_length CHECK (brand IS NULL OR char_length(brand) BETWEEN 1 AND 120),
  ADD CONSTRAINT products_category_length CHECK (category IS NULL OR char_length(category) BETWEEN 1 AND 120),
  ADD CONSTRAINT products_uom_format CHECK (uom ~ '^[a-z]{1,10}$'),
  ADD CONSTRAINT products_hsn_sac_format CHECK (hsn_sac IS NULL OR hsn_sac ~ '^[0-9]{2,8}$'),
  ADD CONSTRAINT products_tax_code_format CHECK (tax_code IS NULL OR tax_code ~ '^[A-Za-z0-9._ -]{1,40}$'),
  ADD CONSTRAINT products_barcode_format CHECK (barcode IS NULL OR barcode ~ '^[[:print:]]{1,128}$'),
  ADD CONSTRAINT products_barcode_type_check CHECK (
    barcode_type IS NULL OR barcode_type IN ('ean13', 'ean8', 'upc_a', 'upc_e', 'code128', 'qr', 'other')),
  ADD CONSTRAINT products_barcode_type_needs_barcode CHECK (barcode_type IS NULL OR barcode IS NOT NULL),
  ADD CONSTRAINT products_barcode_digits CHECK (
    barcode_type IS NULL
    OR (barcode_type = 'ean13' AND barcode ~ '^[0-9]{13}$')
    OR (barcode_type = 'ean8' AND barcode ~ '^[0-9]{8}$')
    OR (barcode_type = 'upc_a' AND barcode ~ '^[0-9]{12}$')
    OR (barcode_type = 'upc_e' AND barcode ~ '^[0-9]{8}$')
    OR barcode_type IN ('code128', 'qr', 'other')),
  ADD CONSTRAINT products_variant_attributes_object CHECK (
    jsonb_typeof(variant_attributes) = 'object' AND char_length(variant_attributes::text) <= 2048),
  ADD CONSTRAINT products_bundle_not_tracked CHECK (NOT (is_bundle AND track_inventory));

-- Live-only uniqueness: a soft-deleted SKU / barcode can be reused.
ALTER TABLE public.products DROP CONSTRAINT IF EXISTS products_tenant_id_sku_key;
CREATE UNIQUE INDEX products_tenant_sku_live_key
  ON public.products (tenant_id, sku) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX products_tenant_barcode_live_key
  ON public.products (tenant_id, barcode) WHERE deleted_at IS NULL AND barcode IS NOT NULL;
CREATE INDEX products_tenant_variant_idx
  ON public.products (tenant_id, variant_of) WHERE variant_of IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX products_tenant_name_idx
  ON public.products (tenant_id, lower(name)) WHERE deleted_at IS NULL;

-- ===========================================================================
-- C1: bundles / kits (virtual; availability is derived from components)
-- ===========================================================================
CREATE TABLE public.product_bundle_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  bundle_product_id uuid NOT NULL,
  component_product_id uuid NOT NULL,
  quantity numeric(14, 4) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_bundle_items_unique UNIQUE (tenant_id, bundle_product_id, component_product_id),
  CONSTRAINT product_bundle_items_not_self CHECK (bundle_product_id <> component_product_id),
  CONSTRAINT product_bundle_items_qty_positive CHECK (quantity > 0),
  CONSTRAINT product_bundle_items_bundle_fkey
    FOREIGN KEY (tenant_id, bundle_product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT product_bundle_items_component_fkey
    FOREIGN KEY (tenant_id, component_product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX product_bundle_items_component_idx ON public.product_bundle_items (tenant_id, component_product_id);
CREATE TRIGGER product_bundle_items_updated_at
BEFORE UPDATE ON public.product_bundle_items
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE FUNCTION app.tg_bundle_items_validate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  -- RLS limits these lookups to the session's own tenant: a foreign id reads as "not found".
  IF NOT EXISTS (
    SELECT 1 FROM public.products p
    WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.bundle_product_id
      AND p.is_bundle AND p.deleted_at IS NULL
    FOR SHARE OF p
  ) THEN
    RAISE EXCEPTION 'bundle product not found' USING ERRCODE = 'OM002';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.products p
    WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.component_product_id
      AND NOT p.is_bundle AND p.deleted_at IS NULL
    FOR SHARE OF p
  ) THEN
    RAISE EXCEPTION 'component product not found or is a bundle' USING ERRCODE = 'OM002';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_bundle_items_validate() FROM PUBLIC;
CREATE TRIGGER product_bundle_items_validate
BEFORE INSERT OR UPDATE ON public.product_bundle_items
FOR EACH ROW EXECUTE FUNCTION app.tg_bundle_items_validate();

-- ===========================================================================
-- C1: product images (private bucket objects; path scoped to tenant + product)
-- ===========================================================================
CREATE TABLE public.product_images (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  product_id uuid NOT NULL,
  storage_path text NOT NULL,
  content_type text NOT NULL,
  byte_size integer NOT NULL,
  sort_order smallint NOT NULL DEFAULT 0,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT product_images_path_unique UNIQUE (tenant_id, storage_path),
  CONSTRAINT product_images_product_fkey
    FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT product_images_path_scope CHECK (
    storage_path LIKE tenant_id::text || '/products/' || product_id::text || '/%'
    AND storage_path !~ '\.\.' AND char_length(storage_path) <= 255),
  CONSTRAINT product_images_content_type CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  CONSTRAINT product_images_size CHECK (byte_size > 0 AND byte_size <= 5242880),
  CONSTRAINT product_images_sort CHECK (sort_order BETWEEN 0 AND 99)
);
CREATE INDEX product_images_tenant_product_idx ON public.product_images (tenant_id, product_id, sort_order);

CREATE OR REPLACE FUNCTION app.tg_product_images_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  NEW.created_at := pg_catalog.now();
  NEW.created_by := app.current_app_user_id();
  IF NOT EXISTS (
    SELECT 1 FROM public.products p
    WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id AND p.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002';
  END IF;
  IF (SELECT count(*) FROM public.product_images i
      WHERE i.tenant_id = NEW.tenant_id AND i.product_id = NEW.product_id) >= 8 THEN
    RAISE EXCEPTION 'image limit reached' USING ERRCODE = '22023', DETAIL = 'image_limit';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_product_images_limit() FROM PUBLIC;
CREATE TRIGGER product_images_limit
BEFORE INSERT ON public.product_images
FOR EACH ROW EXECUTE FUNCTION app.tg_product_images_limit();

-- ===========================================================================
-- I1: bins / shelves and per-warehouse SKU settings
-- ===========================================================================
CREATE TABLE public.warehouse_bins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL,
  code text NOT NULL,
  name text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT warehouse_bins_code_unique UNIQUE (tenant_id, warehouse_id, code),
  CONSTRAINT warehouse_bins_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT warehouse_bins_tenant_wh_id_key UNIQUE (tenant_id, warehouse_id, id),
  CONSTRAINT warehouse_bins_warehouse_fkey
    FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT warehouse_bins_code_format CHECK (code ~ '^[A-Z0-9][A-Z0-9._-]{0,31}$'),
  CONSTRAINT warehouse_bins_name_length CHECK (name IS NULL OR char_length(name) BETWEEN 1 AND 80)
);
CREATE TRIGGER warehouse_bins_updated_at
BEFORE UPDATE ON public.warehouse_bins
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.warehouse_product_settings (
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL,
  product_id uuid NOT NULL,
  bin_id uuid,
  reorder_point numeric(14, 4),
  reorder_qty numeric(14, 4),
  updated_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, warehouse_id, product_id),
  CONSTRAINT warehouse_product_settings_warehouse_fkey
    FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT warehouse_product_settings_product_fkey
    FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT warehouse_product_settings_bin_fkey
    FOREIGN KEY (tenant_id, warehouse_id, bin_id)
    REFERENCES public.warehouse_bins (tenant_id, warehouse_id, id) ON DELETE RESTRICT,
  CONSTRAINT warehouse_product_settings_reorder_nonneg CHECK (coalesce(reorder_point, 0) >= 0),
  CONSTRAINT warehouse_product_settings_reorder_qty_positive CHECK (reorder_qty IS NULL OR reorder_qty > 0)
);

-- ===========================================================================
-- I3: stock operations (append-only idempotency + grouping of ledger legs)
-- ===========================================================================
CREATE TABLE public.stock_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  op_type text NOT NULL,
  idempotency_key text NOT NULL,
  request jsonb NOT NULL,
  reason text,
  notes text,
  actor_user_id uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_operations_key_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT stock_operations_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT stock_operations_type_check CHECK (op_type IN (
    'adjustment', 'bucket_move', 'transfer_dispatch', 'transfer_receive', 'transfer_cancel', 'return')),
  CONSTRAINT stock_operations_key_format CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$'),
  CONSTRAINT stock_operations_reason_length CHECK (reason IS NULL OR char_length(reason) <= 200),
  CONSTRAINT stock_operations_notes_length CHECK (notes IS NULL OR char_length(notes) <= 1000)
);
CREATE INDEX stock_operations_tenant_created_idx ON public.stock_operations (tenant_id, created_at DESC);

-- ===========================================================================
-- Transfers (dispatch -> in_transit -> received | cancelled)
-- ===========================================================================
CREATE TABLE public.stock_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  from_warehouse_id uuid NOT NULL,
  to_warehouse_id uuid NOT NULL,
  product_id uuid NOT NULL,
  quantity numeric(14, 4) NOT NULL,
  received_quantity numeric(14, 4),
  damaged_quantity numeric(14, 4),
  status text NOT NULL DEFAULT 'in_transit',
  notes text,
  dispatch_operation_id uuid NOT NULL,
  receive_operation_id uuid,
  cancel_operation_id uuid,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  received_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  cancelled_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  received_at timestamptz,
  cancelled_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stock_transfers_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT stock_transfers_distinct CHECK (from_warehouse_id <> to_warehouse_id),
  CONSTRAINT stock_transfers_qty_positive CHECK (quantity > 0),
  CONSTRAINT stock_transfers_status_check CHECK (status IN ('in_transit', 'received', 'cancelled')),
  CONSTRAINT stock_transfers_receipt_math CHECK (
    (status = 'received') = (received_quantity IS NOT NULL)
    AND (received_quantity IS NULL OR (received_quantity >= 0 AND damaged_quantity >= 0
         AND received_quantity + damaged_quantity = quantity))),
  CONSTRAINT stock_transfers_notes_length CHECK (notes IS NULL OR char_length(notes) <= 1000),
  CONSTRAINT stock_transfers_from_fkey
    FOREIGN KEY (tenant_id, from_warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_transfers_to_fkey
    FOREIGN KEY (tenant_id, to_warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_transfers_product_fkey
    FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_transfers_dispatch_op_fkey
    FOREIGN KEY (tenant_id, dispatch_operation_id) REFERENCES public.stock_operations (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_transfers_receive_op_fkey
    FOREIGN KEY (tenant_id, receive_operation_id) REFERENCES public.stock_operations (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_transfers_cancel_op_fkey
    FOREIGN KEY (tenant_id, cancel_operation_id) REFERENCES public.stock_operations (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX stock_transfers_tenant_status_idx ON public.stock_transfers (tenant_id, status, created_at DESC);
CREATE UNIQUE INDEX stock_transfers_dispatch_op_key ON public.stock_transfers (tenant_id, dispatch_operation_id);
CREATE TRIGGER stock_transfers_updated_at
BEFORE UPDATE ON public.stock_transfers
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ===========================================================================
-- I2: stock balance snapshot + alerts
-- ===========================================================================
CREATE TABLE public.stock_balances (
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL,
  product_id uuid NOT NULL,
  available numeric(14, 4) NOT NULL DEFAULT 0,
  reserved numeric(14, 4) NOT NULL DEFAULT 0,
  damaged numeric(14, 4) NOT NULL DEFAULT 0,
  in_transit numeric(14, 4) NOT NULL DEFAULT 0,
  last_ledger_id uuid,
  last_movement_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, warehouse_id, product_id),
  CONSTRAINT stock_balances_warehouse_fkey
    FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_balances_product_fkey
    FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_balances_nonneg CHECK (available >= 0 AND reserved >= 0 AND damaged >= 0 AND in_transit >= 0)
);
CREATE INDEX stock_balances_tenant_product_idx ON public.stock_balances (tenant_id, product_id);

CREATE TABLE public.stock_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL,
  product_id uuid NOT NULL,
  alert_type text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  threshold numeric(14, 4) NOT NULL,
  available_at_open numeric(14, 4) NOT NULL,
  available_now numeric(14, 4) NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CONSTRAINT stock_alerts_type_check CHECK (alert_type IN ('low_stock', 'out_of_stock')),
  CONSTRAINT stock_alerts_status_check CHECK (status IN ('open', 'resolved')),
  CONSTRAINT stock_alerts_resolved_at CHECK ((status = 'resolved') = (resolved_at IS NOT NULL)),
  CONSTRAINT stock_alerts_warehouse_fkey
    FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT stock_alerts_product_fkey
    FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX stock_alerts_one_open_key
  ON public.stock_alerts (tenant_id, warehouse_id, product_id) WHERE status = 'open';
CREATE INDEX stock_alerts_tenant_status_idx ON public.stock_alerts (tenant_id, status, opened_at DESC);

CREATE OR REPLACE FUNCTION app.tg_stock_alerts_resolved_final()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.status = 'resolved' THEN
    RAISE EXCEPTION 'resolved stock alerts are immutable' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_stock_alerts_resolved_final() FROM PUBLIC;
CREATE TRIGGER stock_alerts_resolved_final
BEFORE UPDATE ON public.stock_alerts
FOR EACH ROW EXECUTE FUNCTION app.tg_stock_alerts_resolved_final();

-- ===========================================================================
-- Ledger columns
-- ===========================================================================
ALTER TABLE public.stock_ledger
  ADD COLUMN movement_type text NOT NULL DEFAULT 'adjustment',
  ADD COLUMN reason text,
  ADD COLUMN actor_user_id uuid,
  ADD COLUMN channel text,
  ADD COLUMN movement_group_id uuid,
  ADD COLUMN transfer_id uuid,
  -- Monotonic insertion order: legs of one transaction share created_at (= now()).
  ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;

ALTER TABLE public.stock_ledger
  ADD CONSTRAINT stock_ledger_movement_type_check CHECK (movement_type IN (
    'opening', 'receipt', 'adjustment', 'bucket_move', 'transfer_out', 'transfer_in',
    'transfer_receive', 'transfer_cancel', 'return')),
  ADD CONSTRAINT stock_ledger_reason_length CHECK (reason IS NULL OR char_length(reason) <= 200),
  ADD CONSTRAINT stock_ledger_notes_length CHECK (notes IS NULL OR char_length(notes) <= 1000),
  ADD CONSTRAINT stock_ledger_channel_format CHECK (channel IS NULL OR channel ~ '^[a-z0-9_]{1,40}$'),
  ADD CONSTRAINT stock_ledger_reference_type_format CHECK (
    reference_type IS NULL OR reference_type ~ '^[a-z0-9_]{1,40}$'),
  ADD CONSTRAINT stock_ledger_reference_id_length CHECK (
    reference_id IS NULL OR char_length(reference_id) BETWEEN 1 AND 120),
  ADD CONSTRAINT stock_ledger_actor_fkey
    FOREIGN KEY (actor_user_id) REFERENCES public.users (id) ON DELETE RESTRICT,
  ADD CONSTRAINT stock_ledger_group_fkey
    FOREIGN KEY (tenant_id, movement_group_id) REFERENCES public.stock_operations (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT stock_ledger_transfer_fkey
    FOREIGN KEY (tenant_id, transfer_id) REFERENCES public.stock_transfers (tenant_id, id) ON DELETE RESTRICT;

CREATE INDEX stock_ledger_tenant_wh_product_idx
  ON public.stock_ledger (tenant_id, warehouse_id, product_id, seq DESC);
CREATE INDEX stock_ledger_tenant_product_seq_idx
  ON public.stock_ledger (tenant_id, product_id, seq DESC);
CREATE INDEX stock_ledger_tenant_group_idx
  ON public.stock_ledger (tenant_id, movement_group_id) WHERE movement_group_id IS NOT NULL;
CREATE INDEX stock_ledger_tenant_transfer_idx
  ON public.stock_ledger (tenant_id, transfer_id) WHERE transfer_id IS NOT NULL;

-- ===========================================================================
-- Immutability for operations (same rules as stock_ledger / audit_logs)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.tg_stock_operations_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'stock_operations rows are immutable' USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION app.tg_stock_operations_immutable() FROM PUBLIC;
CREATE TRIGGER stock_operations_immutable
BEFORE UPDATE OR DELETE ON public.stock_operations
FOR EACH ROW EXECUTE FUNCTION app.tg_stock_operations_immutable();
CREATE TRIGGER stock_operations_no_truncate
BEFORE TRUNCATE ON public.stock_operations
FOR EACH STATEMENT EXECUTE FUNCTION app.tg_stock_operations_immutable();

-- ===========================================================================
-- I5: alert evaluation (invoker; runs as ledger_writer or the seeding superuser)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.stock_eval_alert(p_tenant uuid, p_warehouse uuid, p_product uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_avail numeric(14, 4);
  v_threshold numeric(14, 4);
  v_open_id uuid;
  v_open_type text;
  v_type text;
BEGIN
  SELECT b.available INTO v_avail
  FROM public.stock_balances b
  WHERE b.tenant_id = p_tenant AND b.warehouse_id = p_warehouse AND b.product_id = p_product;
  v_avail := coalesce(v_avail, 0);

  -- Per-warehouse override, else product default. Deleted / bundle / non-tracked: no alert.
  SELECT coalesce(s.reorder_point, p.reorder_point::numeric, 0) INTO v_threshold
  FROM public.products p
  LEFT JOIN public.warehouse_product_settings s
    ON s.tenant_id = p.tenant_id AND s.product_id = p.id AND s.warehouse_id = p_warehouse
  WHERE p.tenant_id = p_tenant AND p.id = p_product
    AND p.deleted_at IS NULL AND p.track_inventory;

  SELECT a.id, a.alert_type INTO v_open_id, v_open_type
  FROM public.stock_alerts a
  WHERE a.tenant_id = p_tenant AND a.warehouse_id = p_warehouse AND a.product_id = p_product
    AND a.status = 'open'
  FOR UPDATE;

  IF v_threshold IS NULL OR v_threshold <= 0 OR v_avail > v_threshold THEN
    IF v_open_id IS NOT NULL THEN
      UPDATE public.stock_alerts
      SET status = 'resolved', resolved_at = pg_catalog.now(), available_now = v_avail
      WHERE id = v_open_id;
    END IF;
    RETURN;
  END IF;

  v_type := CASE WHEN v_avail <= 0 THEN 'out_of_stock' ELSE 'low_stock' END;
  IF v_open_id IS NULL THEN
    INSERT INTO public.stock_alerts (
      tenant_id, warehouse_id, product_id, alert_type, threshold, available_at_open, available_now
    ) VALUES (p_tenant, p_warehouse, p_product, v_type, v_threshold, v_avail, v_avail)
    ON CONFLICT (tenant_id, warehouse_id, product_id) WHERE status = 'open' DO NOTHING;
  ELSE
    UPDATE public.stock_alerts
    SET alert_type = v_type, threshold = v_threshold, available_now = v_avail
    WHERE id = v_open_id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION app.stock_eval_alert(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.stock_eval_alert(uuid, uuid, uuid) TO ledger_writer;

-- ===========================================================================
-- I2: ledger -> snapshot, in the same statement (lock, no-negative check, balance_after)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.tg_stock_ledger_apply()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_prod record;
  v_bal record;
  v_new numeric(14, 4);
BEGIN
  -- Server-stamped; never trusted from the caller.
  NEW.created_at := pg_catalog.now();
  NEW.actor_user_id := app.current_app_user_id();

  -- FOR SHARE: a concurrent soft delete (row UPDATE) waits for this movement, and vice versa.
  SELECT p.is_bundle, p.track_inventory INTO v_prod
  FROM public.products p
  WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.product_id AND p.deleted_at IS NULL
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002';
  END IF;
  IF v_prod.is_bundle OR NOT v_prod.track_inventory THEN
    RAISE EXCEPTION 'product does not hold stock' USING ERRCODE = 'OM022';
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
REVOKE ALL ON FUNCTION app.tg_stock_ledger_apply() FROM PUBLIC;
CREATE TRIGGER stock_ledger_apply
BEFORE INSERT ON public.stock_ledger
FOR EACH ROW EXECUTE FUNCTION app.tg_stock_ledger_apply();

-- Backfill (production may already hold ledger rows; local migrations run before seed).
INSERT INTO public.stock_balances (tenant_id, warehouse_id, product_id, available, reserved, damaged, in_transit, last_movement_at)
SELECT sl.tenant_id, sl.warehouse_id, sl.product_id,
  coalesce(sum(sl.quantity_delta) FILTER (WHERE sl.bucket = 'available'), 0),
  coalesce(sum(sl.quantity_delta) FILTER (WHERE sl.bucket = 'reserved'), 0),
  coalesce(sum(sl.quantity_delta) FILTER (WHERE sl.bucket = 'damaged'), 0),
  coalesce(sum(sl.quantity_delta) FILTER (WHERE sl.bucket = 'in_transit'), 0),
  max(sl.created_at)
FROM public.stock_ledger sl
GROUP BY sl.tenant_id, sl.warehouse_id, sl.product_id
ON CONFLICT (tenant_id, warehouse_id, product_id) DO NOTHING;

-- ===========================================================================
-- C1 / C2: product validation (fires before the quota trigger: names sort 10 < 20)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.tg_products_validate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_bypass boolean := EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND r.rolbypassrls);
  v_parent record;
BEGIN
  -- Foreign-tenant rows are refused before any lookup or quota lock.
  IF NOT v_bypass AND NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;
  -- BEFORE triggers run ahead of RLS WITH CHECK: deny non-catalog roles here so they never
  -- reach the quota trigger's advisory lock or plan lookup.
  IF NOT v_bypass
     AND coalesce(app.current_role(), '') NOT IN ('tenant_admin', 'operations_manager') THEN
    RAISE EXCEPTION 'role not permitted to edit the catalog' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
      RAISE EXCEPTION 'tenant cannot change' USING ERRCODE = '42501';
    END IF;
    IF OLD.deleted_at IS NOT NULL AND NOT v_bypass THEN
      -- Deleted rows are frozen for tenant sessions (no restore that would bypass the SKU quota).
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002';
    END IF;
    IF NEW.is_bundle IS DISTINCT FROM OLD.is_bundle THEN
      RAISE EXCEPTION 'bundle flag is fixed after creation' USING ERRCODE = '22023', DETAIL = 'is_bundle';
    END IF;
    IF NEW.track_inventory IS DISTINCT FROM OLD.track_inventory AND EXISTS (
      SELECT 1 FROM public.stock_balances b
      WHERE b.tenant_id = NEW.tenant_id AND b.product_id = NEW.id
        AND (b.available <> 0 OR b.reserved <> 0 OR b.damaged <> 0 OR b.in_transit <> 0)
    ) THEN
      RAISE EXCEPTION 'product has stock' USING ERRCODE = 'OM020', DETAIL = 'stock';
    END IF;
  END IF;

  IF NEW.variant_of IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.variant_of IS DISTINCT FROM OLD.variant_of) THEN
    SELECT p.variant_of, p.is_bundle INTO v_parent
    FROM public.products p
    WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.variant_of AND p.deleted_at IS NULL
    FOR SHARE OF p;  -- serialises with a concurrent soft-delete of the parent (which takes FOR UPDATE)
    IF NOT FOUND THEN
      RAISE EXCEPTION 'parent product not found' USING ERRCODE = 'OM002';
    END IF;
    IF v_parent.is_bundle OR NEW.is_bundle THEN
      RAISE EXCEPTION 'bundles cannot have variants or be variants' USING ERRCODE = '22023', DETAIL = 'variant_of';
    END IF;
    IF v_parent.variant_of IS NOT NULL THEN
      RAISE EXCEPTION 'variants are one level deep' USING ERRCODE = '22023', DETAIL = 'variant_of';
    END IF;
    IF TG_OP = 'UPDATE' AND EXISTS (
      SELECT 1 FROM public.products c
      WHERE c.tenant_id = NEW.tenant_id AND c.variant_of = NEW.id AND c.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'a parent product cannot become a variant' USING ERRCODE = '22023', DETAIL = 'variant_of';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.stock_balances b
      WHERE b.tenant_id = NEW.tenant_id AND b.product_id = NEW.id
        AND (b.available <> 0 OR b.reserved <> 0 OR b.damaged <> 0 OR b.in_transit <> 0)
    ) THEN
      RAISE EXCEPTION 'product has stock' USING ERRCODE = 'OM020', DETAIL = 'stock';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.products c
      WHERE c.tenant_id = NEW.tenant_id AND c.variant_of = NEW.id AND c.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'product has live variants' USING ERRCODE = 'OM020', DETAIL = 'variants';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.product_bundle_items bi
      JOIN public.products b ON b.tenant_id = bi.tenant_id AND b.id = bi.bundle_product_id
      WHERE bi.tenant_id = NEW.tenant_id AND bi.component_product_id = NEW.id AND b.deleted_at IS NULL
    ) THEN
      RAISE EXCEPTION 'product is a bundle component' USING ERRCODE = 'OM020', DETAIL = 'bundle_component';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_products_validate() FROM PUBLIC;

CREATE TRIGGER products_10_validate
BEFORE INSERT OR UPDATE ON public.products
FOR EACH ROW EXECUTE FUNCTION app.tg_products_validate();

-- Re-evaluate per-warehouse alerts when the default reorder point changes or the SKU is deleted.
CREATE OR REPLACE FUNCTION app.tg_products_stock_alerts()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT b.warehouse_id FROM public.stock_balances b
    WHERE b.tenant_id = NEW.tenant_id AND b.product_id = NEW.id
    UNION
    SELECT a.warehouse_id FROM public.stock_alerts a
    WHERE a.tenant_id = NEW.tenant_id AND a.product_id = NEW.id AND a.status = 'open'
  LOOP
    PERFORM app.stock_eval_alert(NEW.tenant_id, r.warehouse_id, NEW.id);
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_products_stock_alerts() FROM PUBLIC;

CREATE TRIGGER products_30_stock_alerts
AFTER UPDATE OF reorder_point, deleted_at, track_inventory ON public.products
FOR EACH ROW
WHEN (OLD.reorder_point IS DISTINCT FROM NEW.reorder_point
      OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
      OR OLD.track_inventory IS DISTINCT FROM NEW.track_inventory)
EXECUTE FUNCTION app.tg_products_stock_alerts();

-- ===========================================================================
-- C2: SKU quota (Phase 2 trigger function + 'skus' metric)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.tg_enforce_plan_quota()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_metric text := TG_ARGV[0];
  v_plan record;
  v_limit integer;
  v_used bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND r.rolbypassrls) THEN
    RETURN NEW;
  END IF;

  -- Tenant sessions may only add rows to their own workspace. Checked before taking any
  -- lock or reading plan data so a foreign tenant id can neither contend another tenant's
  -- quota lock nor learn anything about it. The tenant_provisioner definer RPCs authorize
  -- their target tenant themselves (onboarding runs before a tenant context exists).
  IF current_user <> 'tenant_provisioner'
     AND NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('plan_quota:' || NEW.tenant_id::text, 0));

  SELECT p.max_warehouses, p.max_channels, p.max_staff_seats, p.max_skus, s.status, s.trial_ends_at
    INTO v_plan
  FROM public.subscriptions s
  JOIN public.plans p ON p.id = s.plan_id
  WHERE s.tenant_id = NEW.tenant_id
    AND s.status IN ('trialing', 'active', 'past_due')
  ORDER BY s.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'no active subscription for this workspace' USING ERRCODE = 'OM010';
  END IF;
  IF v_plan.status = 'trialing' AND v_plan.trial_ends_at IS NOT NULL
     AND v_plan.trial_ends_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'trial has ended; choose a plan to add more resources' USING ERRCODE = 'OM012';
  END IF;

  IF v_metric = 'warehouses' THEN
    v_limit := v_plan.max_warehouses;
    SELECT count(*) INTO v_used FROM public.warehouses w WHERE w.tenant_id = NEW.tenant_id;
  ELSIF v_metric = 'channels' THEN
    v_limit := v_plan.max_channels;
    SELECT count(*) INTO v_used FROM public.channel_connections c WHERE c.tenant_id = NEW.tenant_id;
  ELSIF v_metric = 'seats' THEN
    v_limit := v_plan.max_staff_seats;
    SELECT
      (SELECT count(*) FROM public.tenant_memberships tm WHERE tm.tenant_id = NEW.tenant_id)
      + (SELECT count(*) FROM public.tenant_invitations i
         WHERE i.tenant_id = NEW.tenant_id AND i.accepted_at IS NULL AND i.revoked_at IS NULL
           AND i.expires_at > pg_catalog.now())
    INTO v_used;
  ELSIF v_metric = 'skus' THEN
    v_limit := v_plan.max_skus;
    SELECT count(*) INTO v_used FROM public.products pr
    WHERE pr.tenant_id = NEW.tenant_id AND pr.deleted_at IS NULL;
  ELSE
    RAISE EXCEPTION 'unknown quota metric %', v_metric USING ERRCODE = '22023';
  END IF;

  IF v_limit IS NOT NULL AND v_used >= v_limit THEN
    RAISE EXCEPTION 'plan quota exceeded for %', v_metric
      USING ERRCODE = 'OM011', DETAIL = pg_catalog.format('%s of %s used', v_used, v_limit);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_enforce_plan_quota() FROM PUBLIC;

CREATE TRIGGER products_20_plan_quota BEFORE INSERT ON public.products
  FOR EACH ROW EXECUTE FUNCTION app.tg_enforce_plan_quota('skus');

-- ===========================================================================
-- I4: stock RPC internals (owned by ledger_writer, not executable by tenant sessions)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.stock_assert_refs(p_tenant uuid, p_warehouse uuid, p_product uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_prod record;
BEGIN
  PERFORM 1 FROM public.warehouses w WHERE w.tenant_id = p_tenant AND w.id = p_warehouse;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002';
  END IF;
  SELECT p.is_bundle, p.track_inventory INTO v_prod
  FROM public.products p
  WHERE p.tenant_id = p_tenant AND p.id = p_product AND p.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002';
  END IF;
  IF v_prod.is_bundle OR NOT v_prod.track_inventory THEN
    RAISE EXCEPTION 'product does not hold stock' USING ERRCODE = 'OM022';
  END IF;
END;
$$;

-- Locks product (FOR SHARE) then balance rows in warehouse-id order: same order as the ledger
-- trigger, so opposite-direction transfers cannot deadlock.
CREATE OR REPLACE FUNCTION app.stock_lock_balances(p_tenant uuid, p_product uuid, p_warehouses uuid[])
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public.products p
  WHERE p.tenant_id = p_tenant AND p.id = p_product AND p.deleted_at IS NULL
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002';
  END IF;
  INSERT INTO public.stock_balances (tenant_id, warehouse_id, product_id)
  SELECT p_tenant, w, p_product FROM pg_catalog.unnest(p_warehouses) AS w
  ON CONFLICT (tenant_id, warehouse_id, product_id) DO NOTHING;
  PERFORM 1 FROM public.stock_balances b
  WHERE b.tenant_id = p_tenant AND b.product_id = p_product AND b.warehouse_id = ANY (p_warehouses)
  ORDER BY b.warehouse_id
  FOR UPDATE;
END;
$$;

-- Idempotency: serialise on (tenant, key); a replay with identical request returns the original
-- operation, a different request with the same key is OM003.
CREATE OR REPLACE FUNCTION app.stock_begin_op(
  p_tenant uuid, p_op_type text, p_key text, p_request jsonb, p_reason text, p_notes text
)
RETURNS TABLE (op_id uuid, replayed boolean)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_existing record;
  v_request jsonb := p_request || jsonb_build_object('op_type', p_op_type);
BEGIN
  IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$' THEN
    RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023', DETAIL = 'idempotency_key';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stock_op:' || p_tenant::text || ':' || p_key, 0));

  SELECT o.id, o.request INTO v_existing
  FROM public.stock_operations o
  WHERE o.tenant_id = p_tenant AND o.idempotency_key = p_key;
  IF FOUND THEN
    IF v_existing.request IS DISTINCT FROM v_request THEN
      RAISE EXCEPTION 'idempotency key reused with different parameters' USING ERRCODE = 'OM003';
    END IF;
    op_id := v_existing.id;
    replayed := true;
    RETURN NEXT;
    RETURN;
  END IF;

  INSERT INTO public.stock_operations (tenant_id, op_type, idempotency_key, request, reason, notes, actor_user_id)
  VALUES (p_tenant, p_op_type, p_key, v_request, nullif(pg_catalog.btrim(p_reason), ''),
          nullif(pg_catalog.btrim(p_notes), ''), app.current_app_user_id())
  RETURNING id INTO op_id;
  replayed := false;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION app.stock_post_leg(
  p_tenant uuid, p_op uuid, p_key text, p_leg integer, p_warehouse uuid, p_product uuid,
  p_bucket public.stock_bucket, p_delta numeric, p_movement_type text, p_reason text, p_notes text,
  p_reference_type text DEFAULT NULL, p_reference_id text DEFAULT NULL, p_channel text DEFAULT NULL,
  p_transfer uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  -- balance_after is computed by the stock_ledger_apply trigger from the locked snapshot row.
  INSERT INTO public.stock_ledger (
    tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, movement_type,
    reason, notes, reference_type, reference_id, channel, idempotency_key, movement_group_id, transfer_id
  ) VALUES (
    p_tenant, p_warehouse, p_product, p_bucket, p_delta, 0, p_movement_type,
    nullif(pg_catalog.btrim(p_reason), ''), nullif(pg_catalog.btrim(p_notes), ''),
    p_reference_type, p_reference_id, p_channel, 'op:' || p_key || ':' || p_leg::text, p_op, p_transfer
  )
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION app.stock_check_qty(p_qty numeric, p_allow_negative boolean)
RETURNS numeric
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
BEGIN
  IF p_qty IS NULL OR p_qty = 0 OR (NOT p_allow_negative AND p_qty < 0)
     OR p_qty <> pg_catalog.round(p_qty, 4) OR pg_catalog.abs(p_qty) >= 10000000000 THEN
    RAISE EXCEPTION 'invalid quantity' USING ERRCODE = '22023', DETAIL = 'quantity';
  END IF;
  RETURN p_qty;
END;
$$;

-- ===========================================================================
-- I4: stock RPCs (callable by app_runtime inside withTenant)
-- ===========================================================================

-- Manual adjustment, goods receipt, or opening balance. available / damaged buckets only:
-- reserved belongs to order flows (Phase 5), in_transit to transfers.
CREATE OR REPLACE FUNCTION app.rpc_stock_adjust(
  p_warehouse_id uuid,
  p_product_id uuid,
  p_bucket public.stock_bucket,
  p_quantity_delta numeric,
  p_movement_type text,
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
DECLARE
  v_tenant uuid := app.require_tenant();
  v_qty numeric;
  v_op record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_qty := app.stock_check_qty(p_quantity_delta, true);
  IF p_movement_type IS NULL OR p_movement_type NOT IN ('opening', 'receipt', 'adjustment') THEN
    RAISE EXCEPTION 'invalid movement type' USING ERRCODE = '22023', DETAIL = 'movement_type';
  END IF;
  IF p_bucket IS NULL OR p_bucket NOT IN ('available', 'damaged') THEN
    RAISE EXCEPTION 'bucket not adjustable here' USING ERRCODE = '22023', DETAIL = 'bucket';
  END IF;
  IF p_movement_type IN ('opening', 'receipt') AND (v_qty < 0 OR p_bucket <> 'available') THEN
    RAISE EXCEPTION 'receipts add available stock' USING ERRCODE = '22023', DETAIL = 'quantity';
  END IF;
  IF p_movement_type = 'adjustment' AND nullif(pg_catalog.btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;

  SELECT * INTO v_op FROM app.stock_begin_op(
    v_tenant, 'adjustment', p_idempotency_key,
    jsonb_build_object('warehouse_id', p_warehouse_id, 'product_id', p_product_id, 'bucket', p_bucket,
                       'quantity', v_qty::numeric(14, 4)::text, 'movement_type', p_movement_type),
    p_reason, p_notes);
  IF v_op.replayed THEN
    RETURN QUERY SELECT v_op.op_id, NULL::uuid, true;
    RETURN;
  END IF;

  PERFORM app.stock_assert_refs(v_tenant, p_warehouse_id, p_product_id);
  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 1, p_warehouse_id, p_product_id,
                             p_bucket, v_qty, p_movement_type, p_reason, p_notes);
  RETURN QUERY SELECT v_op.op_id, NULL::uuid, false;
END;
$$;

-- Move quantity between available and damaged in one warehouse (two legs, one snapshot row).
CREATE OR REPLACE FUNCTION app.rpc_stock_move_bucket(
  p_warehouse_id uuid,
  p_product_id uuid,
  p_from_bucket public.stock_bucket,
  p_to_bucket public.stock_bucket,
  p_quantity numeric,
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
DECLARE
  v_tenant uuid := app.require_tenant();
  v_qty numeric;
  v_op record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_qty := app.stock_check_qty(p_quantity, false);
  IF p_from_bucket IS NULL OR p_to_bucket IS NULL OR p_from_bucket = p_to_bucket
     OR p_from_bucket NOT IN ('available', 'damaged') OR p_to_bucket NOT IN ('available', 'damaged') THEN
    RAISE EXCEPTION 'invalid bucket move' USING ERRCODE = '22023', DETAIL = 'bucket';
  END IF;
  IF nullif(pg_catalog.btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;

  SELECT * INTO v_op FROM app.stock_begin_op(
    v_tenant, 'bucket_move', p_idempotency_key,
    jsonb_build_object('warehouse_id', p_warehouse_id, 'product_id', p_product_id,
                       'from_bucket', p_from_bucket, 'to_bucket', p_to_bucket,
                       'quantity', v_qty::numeric(14, 4)::text),
    p_reason, p_notes);
  IF v_op.replayed THEN
    RETURN QUERY SELECT v_op.op_id, NULL::uuid, true;
    RETURN;
  END IF;

  PERFORM app.stock_assert_refs(v_tenant, p_warehouse_id, p_product_id);
  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 1, p_warehouse_id, p_product_id,
                             p_from_bucket, -v_qty, 'bucket_move', p_reason, p_notes);
  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 2, p_warehouse_id, p_product_id,
                             p_to_bucket, v_qty, 'bucket_move', p_reason, p_notes);
  RETURN QUERY SELECT v_op.op_id, NULL::uuid, false;
END;
$$;

-- Dispatch: source available -> destination in_transit.
CREATE OR REPLACE FUNCTION app.rpc_stock_transfer_dispatch(
  p_from_warehouse_id uuid,
  p_to_warehouse_id uuid,
  p_product_id uuid,
  p_quantity numeric,
  p_notes text,
  p_idempotency_key text
)
RETURNS TABLE (operation_id uuid, transfer_id uuid, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_qty numeric;
  v_op record;
  v_transfer uuid;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_qty := app.stock_check_qty(p_quantity, false);
  IF p_from_warehouse_id IS NULL OR p_from_warehouse_id = p_to_warehouse_id THEN
    RAISE EXCEPTION 'source and destination must differ' USING ERRCODE = '22023', DETAIL = 'to_warehouse_id';
  END IF;

  SELECT * INTO v_op FROM app.stock_begin_op(
    v_tenant, 'transfer_dispatch', p_idempotency_key,
    jsonb_build_object('from_warehouse_id', p_from_warehouse_id, 'to_warehouse_id', p_to_warehouse_id,
                       'product_id', p_product_id, 'quantity', v_qty::numeric(14, 4)::text),
    NULL, p_notes);
  IF v_op.replayed THEN
    RETURN QUERY
      SELECT v_op.op_id, t.id, true FROM public.stock_transfers t
      WHERE t.tenant_id = v_tenant AND t.dispatch_operation_id = v_op.op_id;
    RETURN;
  END IF;

  PERFORM app.stock_assert_refs(v_tenant, p_from_warehouse_id, p_product_id);
  PERFORM app.stock_assert_refs(v_tenant, p_to_warehouse_id, p_product_id);
  PERFORM app.stock_lock_balances(v_tenant, p_product_id, ARRAY[p_from_warehouse_id, p_to_warehouse_id]);

  INSERT INTO public.stock_transfers (
    tenant_id, from_warehouse_id, to_warehouse_id, product_id, quantity, notes,
    dispatch_operation_id, created_by
  ) VALUES (
    v_tenant, p_from_warehouse_id, p_to_warehouse_id, p_product_id, v_qty,
    nullif(pg_catalog.btrim(p_notes), ''), v_op.op_id, app.current_app_user_id()
  )
  RETURNING id INTO v_transfer;

  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 1, p_from_warehouse_id, p_product_id,
                             'available', -v_qty, 'transfer_out', NULL, p_notes,
                             'stock_transfer', v_transfer::text, NULL, v_transfer);
  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 2, p_to_warehouse_id, p_product_id,
                             'in_transit', v_qty, 'transfer_in', NULL, p_notes,
                             'stock_transfer', v_transfer::text, NULL, v_transfer);
  RETURN QUERY SELECT v_op.op_id, v_transfer, false;
END;
$$;

-- Receive at destination: in_transit -> available (+ optional damaged-on-arrival split).
CREATE OR REPLACE FUNCTION app.rpc_stock_transfer_receive(
  p_transfer_id uuid,
  p_damaged_quantity numeric,
  p_notes text,
  p_idempotency_key text
)
RETURNS TABLE (operation_id uuid, transfer_id uuid, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_op record;
  v_t record;
  v_damaged numeric := coalesce(p_damaged_quantity, 0);
  v_good numeric;
  v_leg integer := 1;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF v_damaged < 0 OR v_damaged <> pg_catalog.round(v_damaged, 4) THEN
    RAISE EXCEPTION 'invalid damaged quantity' USING ERRCODE = '22023', DETAIL = 'damaged_quantity';
  END IF;

  SELECT * INTO v_op FROM app.stock_begin_op(
    v_tenant, 'transfer_receive', p_idempotency_key,
    jsonb_build_object('transfer_id', p_transfer_id, 'damaged_quantity', v_damaged::numeric(14, 4)::text),
    NULL, p_notes);
  IF v_op.replayed THEN
    RETURN QUERY SELECT v_op.op_id, p_transfer_id, true;
    RETURN;
  END IF;

  SELECT t.* INTO v_t FROM public.stock_transfers t
  WHERE t.tenant_id = v_tenant AND t.id = p_transfer_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer not found' USING ERRCODE = 'OM002';
  END IF;
  IF v_t.status <> 'in_transit' THEN
    RAISE EXCEPTION 'transfer is %', v_t.status USING ERRCODE = 'OM021', DETAIL = v_t.status;
  END IF;
  IF v_damaged > v_t.quantity THEN
    RAISE EXCEPTION 'damaged quantity exceeds transfer' USING ERRCODE = '22023', DETAIL = 'damaged_quantity';
  END IF;
  v_good := v_t.quantity - v_damaged;

  PERFORM app.stock_lock_balances(v_tenant, v_t.product_id, ARRAY[v_t.to_warehouse_id]);
  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, v_leg, v_t.to_warehouse_id, v_t.product_id,
                             'in_transit', -v_t.quantity, 'transfer_receive', NULL, p_notes,
                             'stock_transfer', v_t.id::text, NULL, v_t.id);
  IF v_good > 0 THEN
    v_leg := v_leg + 1;
    PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, v_leg, v_t.to_warehouse_id, v_t.product_id,
                               'available', v_good, 'transfer_receive', NULL, p_notes,
                               'stock_transfer', v_t.id::text, NULL, v_t.id);
  END IF;
  IF v_damaged > 0 THEN
    v_leg := v_leg + 1;
    PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, v_leg, v_t.to_warehouse_id, v_t.product_id,
                               'damaged', v_damaged, 'transfer_receive', 'damaged on arrival', p_notes,
                               'stock_transfer', v_t.id::text, NULL, v_t.id);
  END IF;

  UPDATE public.stock_transfers SET
    status = 'received', received_quantity = v_good, damaged_quantity = v_damaged,
    received_at = pg_catalog.now(), received_by = app.current_app_user_id(),
    receive_operation_id = v_op.op_id
  WHERE id = v_t.id;
  RETURN QUERY SELECT v_op.op_id, v_t.id, false;
END;
$$;

-- Cancel in-transit: destination in_transit -> source available.
CREATE OR REPLACE FUNCTION app.rpc_stock_transfer_cancel(
  p_transfer_id uuid,
  p_reason text,
  p_idempotency_key text
)
RETURNS TABLE (operation_id uuid, transfer_id uuid, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_op record;
  v_t record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF nullif(pg_catalog.btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;

  SELECT * INTO v_op FROM app.stock_begin_op(
    v_tenant, 'transfer_cancel', p_idempotency_key,
    jsonb_build_object('transfer_id', p_transfer_id), p_reason, NULL);
  IF v_op.replayed THEN
    RETURN QUERY SELECT v_op.op_id, p_transfer_id, true;
    RETURN;
  END IF;

  SELECT t.* INTO v_t FROM public.stock_transfers t
  WHERE t.tenant_id = v_tenant AND t.id = p_transfer_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'transfer not found' USING ERRCODE = 'OM002';
  END IF;
  IF v_t.status <> 'in_transit' THEN
    RAISE EXCEPTION 'transfer is %', v_t.status USING ERRCODE = 'OM021', DETAIL = v_t.status;
  END IF;

  PERFORM app.stock_lock_balances(v_tenant, v_t.product_id, ARRAY[v_t.from_warehouse_id, v_t.to_warehouse_id]);
  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 1, v_t.to_warehouse_id, v_t.product_id,
                             'in_transit', -v_t.quantity, 'transfer_cancel', p_reason, NULL,
                             'stock_transfer', v_t.id::text, NULL, v_t.id);
  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 2, v_t.from_warehouse_id, v_t.product_id,
                             'available', v_t.quantity, 'transfer_cancel', p_reason, NULL,
                             'stock_transfer', v_t.id::text, NULL, v_t.id);

  UPDATE public.stock_transfers SET
    status = 'cancelled', cancelled_at = pg_catalog.now(), cancelled_by = app.current_app_user_id(),
    cancel_operation_id = v_op.op_id
  WHERE id = v_t.id;
  RETURN QUERY SELECT v_op.op_id, v_t.id, false;
END;
$$;

-- Customer return: + quantity into available (resellable) or damaged.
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
DECLARE
  v_tenant uuid := app.require_tenant();
  v_qty numeric;
  v_op record;
  v_bucket public.stock_bucket;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_qty := app.stock_check_qty(p_quantity, false);
  IF p_condition IS NULL OR p_condition NOT IN ('resellable', 'damaged') THEN
    RAISE EXCEPTION 'invalid return condition' USING ERRCODE = '22023', DETAIL = 'condition';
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

  PERFORM app.stock_assert_refs(v_tenant, p_warehouse_id, p_product_id);
  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 1, p_warehouse_id, p_product_id,
                             v_bucket, v_qty, 'return', p_reason, p_notes,
                             p_reference_type, p_reference_id, p_channel, NULL);
  RETURN QUERY SELECT v_op.op_id, NULL::uuid, false;
END;
$$;

-- Per-warehouse reorder point / qty / default bin. Returns the previous values for the audit row.
CREATE OR REPLACE FUNCTION app.rpc_stock_set_reorder(
  p_warehouse_id uuid,
  p_product_id uuid,
  p_reorder_point numeric,
  p_reorder_qty numeric,
  p_bin_id uuid
)
RETURNS TABLE (old_reorder_point numeric, old_reorder_qty numeric, old_bin_id uuid, existed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_old record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF (p_reorder_point IS NOT NULL AND (p_reorder_point < 0 OR p_reorder_point <> pg_catalog.round(p_reorder_point, 4)))
     OR (p_reorder_qty IS NOT NULL AND (p_reorder_qty <= 0 OR p_reorder_qty <> pg_catalog.round(p_reorder_qty, 4))) THEN
    RAISE EXCEPTION 'invalid reorder settings' USING ERRCODE = '22023', DETAIL = 'reorder_point';
  END IF;
  PERFORM app.stock_assert_refs(v_tenant, p_warehouse_id, p_product_id);
  IF p_bin_id IS NOT NULL THEN
    PERFORM 1 FROM public.warehouse_bins wb
    WHERE wb.tenant_id = v_tenant AND wb.warehouse_id = p_warehouse_id AND wb.id = p_bin_id AND wb.is_active;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'bin not found' USING ERRCODE = 'OM002';
    END IF;
  END IF;

  PERFORM app.stock_lock_balances(v_tenant, p_product_id, ARRAY[p_warehouse_id]);
  SELECT s.reorder_point, s.reorder_qty, s.bin_id INTO v_old
  FROM public.warehouse_product_settings s
  WHERE s.tenant_id = v_tenant AND s.warehouse_id = p_warehouse_id AND s.product_id = p_product_id
  FOR UPDATE;
  existed := FOUND;
  old_reorder_point := v_old.reorder_point;
  old_reorder_qty := v_old.reorder_qty;
  old_bin_id := v_old.bin_id;

  INSERT INTO public.warehouse_product_settings (
    tenant_id, warehouse_id, product_id, bin_id, reorder_point, reorder_qty, updated_by, updated_at
  ) VALUES (
    v_tenant, p_warehouse_id, p_product_id, p_bin_id, p_reorder_point, p_reorder_qty,
    app.current_app_user_id(), pg_catalog.now()
  )
  ON CONFLICT (tenant_id, warehouse_id, product_id) DO UPDATE SET
    bin_id = EXCLUDED.bin_id,
    reorder_point = EXCLUDED.reorder_point,
    reorder_qty = EXCLUDED.reorder_qty,
    updated_by = EXCLUDED.updated_by,
    updated_at = EXCLUDED.updated_at;

  PERFORM app.stock_eval_alert(v_tenant, p_warehouse_id, p_product_id);
  RETURN NEXT;
END;
$$;

-- Legacy Phase 1 RPC kept for compatibility (tests, tooling). Same contract: one ledger row
-- keyed by the raw idempotency key + one stock.adjust audit row. Balance now comes from the
-- snapshot (trigger), not a ledger SUM; role re-checked under FOR SHARE.
CREATE OR REPLACE FUNCTION app.rpc_stock_ledger_adjust(
  p_warehouse_id uuid,
  p_product_id uuid,
  p_bucket public.stock_bucket,
  p_quantity_delta numeric,
  p_idempotency_key text,
  p_reference_type text DEFAULT NULL,
  p_reference_id text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_actor uuid := app.current_app_user_id();
  v_id uuid;
  v_balance numeric;
  v_existing record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF p_idempotency_key IS NULL OR p_idempotency_key = '' THEN
    RAISE EXCEPTION 'idempotency key required' USING ERRCODE = '22023';
  END IF;
  IF p_quantity_delta IS NULL OR p_quantity_delta = 0 THEN
    RAISE EXCEPTION 'quantity delta must be non-zero' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.warehouses WHERE id = p_warehouse_id AND tenant_id = v_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002';
  END IF;
  PERFORM 1 FROM public.products WHERE id = p_product_id AND tenant_id = v_tenant AND deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('stock_op:' || v_tenant::text || ':' || p_idempotency_key, 0));
  SELECT id, warehouse_id, product_id, bucket, quantity_delta INTO v_existing
  FROM public.stock_ledger
  WHERE tenant_id = v_tenant AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.warehouse_id <> p_warehouse_id
       OR v_existing.product_id <> p_product_id
       OR v_existing.bucket <> p_bucket
       OR v_existing.quantity_delta <> p_quantity_delta THEN
      RAISE EXCEPTION 'idempotency key reused with different parameters' USING ERRCODE = 'OM003';
    END IF;
    RETURN v_existing.id;
  END IF;

  INSERT INTO public.stock_ledger (
    tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after,
    movement_type, reference_type, reference_id, idempotency_key
  ) VALUES (
    v_tenant, p_warehouse_id, p_product_id, p_bucket, p_quantity_delta, 0,
    'adjustment', p_reference_type, p_reference_id, p_idempotency_key
  )
  RETURNING id, balance_after INTO v_id, v_balance;

  INSERT INTO public.audit_logs (tenant_id, actor_user_id, action, entity_type, entity_id, metadata)
  VALUES (
    v_tenant, v_actor, 'stock.adjust', 'stock_ledger', v_id::text,
    jsonb_build_object(
      'warehouse_id', p_warehouse_id,
      'product_id', p_product_id,
      'bucket', p_bucket,
      'quantity_delta', p_quantity_delta,
      'balance_after', v_balance,
      'reference_type', p_reference_type,
      'reference_id', p_reference_id,
      'idempotency_key', p_idempotency_key
    )
  );
  RETURN v_id;
END;
$$;

-- ===========================================================================
-- Ownership + execute grants
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO ledger_writer;
ALTER FUNCTION app.stock_eval_alert(uuid, uuid, uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.tg_products_stock_alerts() OWNER TO ledger_writer;
ALTER FUNCTION app.stock_assert_refs(uuid, uuid, uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.stock_lock_balances(uuid, uuid, uuid[]) OWNER TO ledger_writer;
ALTER FUNCTION app.stock_begin_op(uuid, text, text, jsonb, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.stock_post_leg(uuid, uuid, text, integer, uuid, uuid, public.stock_bucket, numeric, text, text, text, text, text, text, uuid)
  OWNER TO ledger_writer;
ALTER FUNCTION app.stock_check_qty(numeric, boolean) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_stock_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_stock_move_bucket(uuid, uuid, public.stock_bucket, public.stock_bucket, numeric, text, text, text)
  OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_stock_transfer_dispatch(uuid, uuid, uuid, numeric, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_stock_transfer_receive(uuid, numeric, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_stock_transfer_cancel(uuid, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_stock_return(uuid, uuid, numeric, text, text, text, text, text, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_stock_set_reorder(uuid, uuid, numeric, numeric, uuid) OWNER TO ledger_writer;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;

-- Internals: owner (ledger_writer) only.
REVOKE ALL ON FUNCTION
  app.stock_assert_refs(uuid, uuid, uuid),
  app.stock_lock_balances(uuid, uuid, uuid[]),
  app.stock_begin_op(uuid, text, text, jsonb, text, text),
  app.stock_post_leg(uuid, uuid, text, integer, uuid, uuid, public.stock_bucket, numeric, text, text, text, text, text, text, uuid),
  app.stock_check_qty(numeric, boolean),
  app.tg_products_stock_alerts()
FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login;

-- Public stock RPCs: tenant sessions (app_runtime) only.
REVOKE ALL ON FUNCTION
  app.rpc_stock_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text, text),
  app.rpc_stock_move_bucket(uuid, uuid, public.stock_bucket, public.stock_bucket, numeric, text, text, text),
  app.rpc_stock_transfer_dispatch(uuid, uuid, uuid, numeric, text, text),
  app.rpc_stock_transfer_receive(uuid, numeric, text, text),
  app.rpc_stock_transfer_cancel(uuid, text, text),
  app.rpc_stock_return(uuid, uuid, numeric, text, text, text, text, text, text, text),
  app.rpc_stock_set_reorder(uuid, uuid, numeric, numeric, uuid)
FROM PUBLIC, anon, authenticated, service_role, app_login;
GRANT EXECUTE ON FUNCTION
  app.rpc_stock_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text, text),
  app.rpc_stock_move_bucket(uuid, uuid, public.stock_bucket, public.stock_bucket, numeric, text, text, text),
  app.rpc_stock_transfer_dispatch(uuid, uuid, uuid, numeric, text, text),
  app.rpc_stock_transfer_receive(uuid, numeric, text, text),
  app.rpc_stock_transfer_cancel(uuid, text, text),
  app.rpc_stock_return(uuid, uuid, numeric, text, text, text, text, text, text, text),
  app.rpc_stock_set_reorder(uuid, uuid, numeric, numeric, uuid)
TO app_runtime;

-- ledger_writer table rights (it is NOLOGIN; only reachable through the definer functions above).
GRANT SELECT, INSERT, UPDATE ON public.stock_balances TO ledger_writer;
GRANT SELECT, INSERT, UPDATE ON public.stock_alerts TO ledger_writer;
GRANT SELECT, INSERT ON public.stock_operations TO ledger_writer;
GRANT SELECT, INSERT, UPDATE (status, received_quantity, damaged_quantity, received_at, received_by,
  receive_operation_id, cancelled_at, cancelled_by, cancel_operation_id, updated_at)
  ON public.stock_transfers TO ledger_writer;
GRANT SELECT, INSERT, UPDATE ON public.warehouse_product_settings TO ledger_writer;
GRANT SELECT ON public.warehouse_bins, public.product_bundle_items TO ledger_writer;

-- ===========================================================================
-- RLS + app_runtime privileges for new tables
-- ===========================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'product_bundle_items', 'product_images', 'warehouse_bins', 'warehouse_product_settings',
    'stock_operations', 'stock_transfers', 'stock_balances', 'stock_alerts'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))',
      tbl || '_tenant_isolation', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, app_runtime', tbl);
    EXECUTE format('GRANT SELECT ON public.%I TO app_runtime', tbl);
  END LOOP;
END $$;

-- Catalog-maintained tables: tenant_admin / operations_manager writes (restrictive on top of tenant isolation).
GRANT INSERT, UPDATE, DELETE ON public.product_bundle_items TO app_runtime;
GRANT INSERT, DELETE ON public.product_images TO app_runtime;
GRANT UPDATE (sort_order) ON public.product_images TO app_runtime;
GRANT INSERT ON public.warehouse_bins TO app_runtime;
GRANT UPDATE (name, is_active) ON public.warehouse_bins TO app_runtime;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['products', 'product_bundle_items', 'product_images', 'warehouse_bins']
  LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO app_runtime '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
      tbl || '_write_roles_insert', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'')) '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
      tbl || '_write_roles_update', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR DELETE TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
      tbl || '_write_roles_delete', tbl);
  END LOOP;
END $$;

-- Products: column-level update surface (tenant_id, id, is_bundle, created_at are fixed).
REVOKE UPDATE ON public.products FROM app_runtime;
GRANT UPDATE (sku, name, barcode, barcode_type, description, brand, category, variant_of, variant_attributes,
  uom, cost_price, mrp, selling_price, weight_kg, length_cm, width_cm, height_cm, hsn_sac, tax_code,
  tax_profile_id, reorder_point, track_inventory, deleted_at)
  ON public.products TO app_runtime;

-- Warehouses: code / tenant are fixed after creation.
REVOKE UPDATE ON public.warehouses FROM app_runtime;
GRANT UPDATE (name, is_retail_store, address) ON public.warehouses TO app_runtime;

-- Ledger history (actors, notes, references): stock roles only. sales_rep / viewer read
-- availability from stock_balances.
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['stock_ledger', 'stock_operations', 'stock_transfers']
  LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'', ''warehouse_staff''))',
      tbl || '_read_roles', tbl);
  END LOOP;
END $$;

-- Entity history: transfers and locations open on stock-role timelines.
CREATE OR REPLACE FUNCTION app.can_read_entity_history(p_role text, p_entity_type text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_role
    WHEN 'tenant_admin' THEN true
    WHEN 'operations_manager' THEN p_entity_type IN (
      'product', 'stock_ledger', 'stock_transfer', 'warehouse', 'channel_connection', 'order', 'invoice',
      'credit_note', 'quotation', 'crm_lead', 'crm_deal', 'crm_contact', 'shipment', 'notification'
    )
    WHEN 'warehouse_staff' THEN p_entity_type IN (
      'product', 'order', 'shipment', 'stock_ledger', 'stock_transfer', 'warehouse')
    WHEN 'sales_rep' THEN p_entity_type IN ('quotation', 'crm_lead', 'crm_deal', 'crm_contact')
    ELSE false
  END;
$$;

-- ===========================================================================
-- Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
BEGIN
  IF has_table_privilege('app_runtime', 'public.stock_ledger', 'INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'app_runtime must not write stock_ledger';
  END IF;
  IF has_table_privilege('app_runtime', 'public.stock_balances', 'INSERT,UPDATE,DELETE')
     OR has_table_privilege('app_runtime', 'public.stock_operations', 'INSERT,UPDATE,DELETE')
     OR has_table_privilege('app_runtime', 'public.stock_transfers', 'INSERT,UPDATE,DELETE')
     OR has_table_privilege('app_runtime', 'public.stock_alerts', 'INSERT,UPDATE,DELETE')
     OR has_table_privilege('app_runtime', 'public.warehouse_product_settings', 'INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'app_runtime must not write stock snapshot / operation tables directly';
  END IF;
  IF has_function_privilege('app_runtime', 'app.stock_post_leg(uuid, uuid, text, integer, uuid, uuid, public.stock_bucket, numeric, text, text, text, text, text, text, uuid)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.stock_begin_op(uuid, text, text, jsonb, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'app_runtime must not call ledger internals';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('ledger_writer', 'tenant_provisioner')
             AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'definer owner roles must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
  END IF;
  FOR r IN
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
           EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid) AS has_policy
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF NOT (r.relrowsecurity AND r.relforcerowsecurity AND r.has_policy) THEN
      RAISE EXCEPTION 'RLS coverage gap on public.%', r.relname;
    END IF;
  END LOOP;
END $$;
