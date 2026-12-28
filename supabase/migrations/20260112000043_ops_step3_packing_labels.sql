-- Ops Step 3A: packing labels.
--   Private shipping-labels bucket stays tenant-prefixed. Existing courier paths
--   `{tenant}/labels/{shipmentId}/...` and `{tenant}/manifests/{manifestId}.pdf` keep working.
--   New order labels live at `{tenant}/{orderId}/original|cropped-{uuid}.pdf`.
--   Crop boxes are PDF user-space ratios (origin bottom-left), 0..1.
-- Rollback: drop trigger/functions, tables, restore bucket limits from 009, restore notify helpers.
SET lock_timeout = '5s';

-- ---------------------------------------------------------------------------
-- Bucket: private, PDF only, 4 MB. Courier labels are PDFs and stay under this cap.
-- ---------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('shipping-labels', 'shipping-labels', false, 4194304, ARRAY['application/pdf'])
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = 4194304,
    allowed_mime_types = ARRAY['application/pdf'];

DROP POLICY IF EXISTS shipping_labels_tenant ON storage.objects;
CREATE POLICY shipping_labels_tenant ON storage.objects
  FOR ALL
  USING (
    bucket_id = 'shipping-labels'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
    AND (
      (storage.foldername(name))[2] IN ('labels', 'manifests')
      OR (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
  )
  WITH CHECK (
    bucket_id = 'shipping-labels'
    AND (storage.foldername(name))[1] = app.current_tenant_id()::text
    AND (
      (storage.foldername(name))[2] IN ('labels', 'manifests')
      OR (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
  );

-- ---------------------------------------------------------------------------
-- Crop-box checker (PDF origin, normalized 0..1)
-- ---------------------------------------------------------------------------
CREATE FUNCTION app.label_crop_box_ok(p_box jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT jsonb_typeof(p_box) = 'object'
    AND p_box ?& ARRAY['pageIndex', 'x', 'y', 'width', 'height']
    AND jsonb_typeof(p_box -> 'pageIndex') = 'number'
    AND jsonb_typeof(p_box -> 'x') = 'number'
    AND jsonb_typeof(p_box -> 'y') = 'number'
    AND jsonb_typeof(p_box -> 'width') = 'number'
    AND jsonb_typeof(p_box -> 'height') = 'number'
    AND (p_box ->> 'pageIndex')::numeric = trunc((p_box ->> 'pageIndex')::numeric)
    AND (p_box ->> 'pageIndex')::integer BETWEEN 0 AND 7
    AND (p_box ->> 'x')::numeric >= 0 AND (p_box ->> 'x')::numeric < 1
    AND (p_box ->> 'y')::numeric >= 0 AND (p_box ->> 'y')::numeric < 1
    AND (p_box ->> 'width')::numeric > 0.05
    AND (p_box ->> 'height')::numeric > 0.05
    AND (p_box ->> 'x')::numeric + (p_box ->> 'width')::numeric <= 1
    AND (p_box ->> 'y')::numeric + (p_box ->> 'height')::numeric <= 1;
$$;
REVOKE ALL ON FUNCTION app.label_crop_box_ok(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.label_crop_box_ok(jsonb) TO app_runtime;

-- ---------------------------------------------------------------------------
-- order_labels: one live label per order
-- ---------------------------------------------------------------------------
CREATE TABLE public.order_labels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES public.orders (id) ON DELETE CASCADE,
  original_path text NOT NULL,
  cropped_path text NOT NULL,
  preset text NOT NULL,
  crop_box jsonb NOT NULL,
  page_count integer NOT NULL DEFAULT 1,
  file_size_bytes integer NOT NULL,
  source text NOT NULL DEFAULT 'manual',
  uploaded_by uuid,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  printed_at timestamptz,
  printed_by uuid,
  print_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_labels_preset_check CHECK (preset IN ('flipkart', 'meesho', 'amazon', 'custom')),
  CONSTRAINT order_labels_source_check CHECK (source IN ('manual', 'marketplace')),
  CONSTRAINT order_labels_crop_box_check CHECK (app.label_crop_box_ok(crop_box)),
  CONSTRAINT order_labels_page_count_check CHECK (page_count BETWEEN 1 AND 8),
  CONSTRAINT order_labels_file_size_check CHECK (file_size_bytes BETWEEN 1 AND 4194304),
  CONSTRAINT order_labels_print_count_check CHECK (print_count >= 0),
  CONSTRAINT order_labels_path_check CHECK (
    original_path ~ ('^' || tenant_id::text || '/' || order_id::text || '/original-[0-9a-f-]{36}\.pdf$')
    AND cropped_path ~ ('^' || tenant_id::text || '/' || order_id::text || '/cropped-[0-9a-f-]{36}\.pdf$')
  )
);
CREATE UNIQUE INDEX order_labels_tenant_order_key ON public.order_labels (tenant_id, order_id);
CREATE INDEX order_labels_tenant_printed_idx ON public.order_labels (tenant_id, printed_at);
CREATE INDEX order_labels_tenant_updated_idx ON public.order_labels (tenant_id, updated_at);

CREATE FUNCTION app.tg_order_labels_order_tenant()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.orders o
    WHERE o.id = NEW.order_id AND o.tenant_id = NEW.tenant_id AND o.deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION 'order label order is missing' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_order_labels_order_tenant() FROM PUBLIC;

CREATE TRIGGER order_labels_05_guard BEFORE INSERT OR UPDATE ON public.order_labels
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();
CREATE TRIGGER order_labels_10_order BEFORE INSERT OR UPDATE ON public.order_labels
  FOR EACH ROW EXECUTE FUNCTION app.tg_order_labels_order_tenant();
CREATE TRIGGER order_labels_updated_at BEFORE UPDATE ON public.order_labels
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.order_labels ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_labels FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.order_labels FROM PUBLIC, anon, authenticated, service_role, app_runtime;
GRANT SELECT ON public.order_labels TO app_runtime;
GRANT INSERT (
  tenant_id, order_id, original_path, cropped_path, preset, crop_box, page_count, file_size_bytes,
  source, uploaded_by, uploaded_at, printed_at, printed_by, print_count
) ON public.order_labels TO app_runtime;
GRANT UPDATE (
  original_path, cropped_path, preset, crop_box, page_count, file_size_bytes, source,
  uploaded_by, uploaded_at, printed_at, printed_by, print_count
) ON public.order_labels TO app_runtime;

CREATE POLICY order_labels_tenant_isolation ON public.order_labels
  FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));
CREATE POLICY order_labels_role_scope ON public.order_labels AS RESTRICTIVE FOR ALL TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff'))
  WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff'));

-- ---------------------------------------------------------------------------
-- Per-store remembered crop
-- ---------------------------------------------------------------------------
CREATE TABLE public.store_label_crop_prefs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  store_key text NOT NULL,
  preset text NOT NULL,
  crop_box jsonb NOT NULL,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT store_label_crop_prefs_store_key_check CHECK (store_key ~ '^[A-Za-z0-9:_-]{1,80}$'),
  CONSTRAINT store_label_crop_prefs_preset_check CHECK (preset IN ('flipkart', 'meesho', 'amazon', 'custom')),
  CONSTRAINT store_label_crop_prefs_crop_box_check CHECK (app.label_crop_box_ok(crop_box))
);
CREATE UNIQUE INDEX store_label_crop_prefs_tenant_store_key ON public.store_label_crop_prefs (tenant_id, store_key);

CREATE TRIGGER store_label_crop_prefs_05_guard BEFORE INSERT OR UPDATE ON public.store_label_crop_prefs
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();
CREATE TRIGGER store_label_crop_prefs_updated_at BEFORE UPDATE ON public.store_label_crop_prefs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.store_label_crop_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.store_label_crop_prefs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.store_label_crop_prefs FROM PUBLIC, anon, authenticated, service_role, app_runtime;
GRANT SELECT ON public.store_label_crop_prefs TO app_runtime;
GRANT INSERT (tenant_id, store_key, preset, crop_box, updated_by) ON public.store_label_crop_prefs TO app_runtime;
GRANT UPDATE (preset, crop_box, updated_by) ON public.store_label_crop_prefs TO app_runtime;

CREATE POLICY store_label_crop_prefs_tenant_isolation ON public.store_label_crop_prefs
  FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));
CREATE POLICY store_label_crop_prefs_role_scope ON public.store_label_crop_prefs AS RESTRICTIVE FOR ALL TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff'))
  WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff'));

-- ---------------------------------------------------------------------------
-- Alert catalog: order.label_ready (new-order alert unchanged)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.notify_event_valid(p_event text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_event IN ('order.created', 'order.cancelled', 'order.sla_warning', 'order.label_ready', 'return.created',
                     'inventory.low_stock', 'inventory.expiring_soon', 'inventory.expired',
                     'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed',
                     'crm.followup_due', 'ndr.action_needed', 'risk.dead_stock', 'risk.single_supplier',
                     'risk.overdue_receivable', 'risk.weight_discrepancy', 'risk.sync_failures', 'ai.digest_ready', 'security.alert');
$$;

CREATE OR REPLACE FUNCTION app.notify_event_roles(p_event text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_event IN ('order.created', 'order.cancelled', 'order.sla_warning')
      THEN ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff', 'viewer']
    WHEN p_event IN ('return.created', 'inventory.low_stock', 'inventory.expiring_soon', 'inventory.expired', 'order.label_ready')
      THEN ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']
    WHEN p_event IN ('ndr.action_needed', 'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed',
                     'risk.dead_stock', 'risk.single_supplier', 'risk.overdue_receivable', 'risk.weight_discrepancy', 'risk.sync_failures',
                     'ai.digest_ready')
      THEN ARRAY['tenant_admin', 'operations_manager']
    WHEN p_event = 'security.alert' THEN ARRAY['tenant_admin']
    ELSE ARRAY[]::text[]
  END;
$$;

CREATE OR REPLACE FUNCTION app.notify_event_severity(p_event text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_event IN ('order.cancelled', 'ndr.action_needed') THEN 'critical'
    WHEN p_event IN ('order.created', 'order.label_ready', 'quote.accepted', 'ai.digest_ready') THEN 'info'
    ELSE 'warning'
  END;
$$;

CREATE OR REPLACE FUNCTION app.notify_list_link(p_event text, p_channel text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_event
    WHEN 'order.created' THEN CASE WHEN p_channel ~ '^[a-z0-9_]{1,40}$' THEN '/orders?channel=' || p_channel ELSE '/orders' END
    WHEN 'order.cancelled' THEN '/orders?status=cancelled'
    WHEN 'order.sla_warning' THEN '/orders?sla=due_soon'
    WHEN 'order.label_ready' THEN '/logistics/packing'
    WHEN 'return.created' THEN '/orders?status=return_rto'
    WHEN 'inventory.low_stock' THEN '/inventory?lowStockOnly=1'
    WHEN 'inventory.expiring_soon' THEN '/inventory?expiry=expiring_soon'
    WHEN 'inventory.expired' THEN '/inventory?expiry=expired'
    WHEN 'sync.failed' THEN '/integrations/sync'
    WHEN 'quote.accepted' THEN '/quotations?status=accepted'
    WHEN 'quote.revision_requested' THEN '/quotations?status=revision_requested'
    WHEN 'quote.margin_approval_needed' THEN '/quotations?status=pending_margin_approval'
    WHEN 'crm.followup_due' THEN '/crm'
    WHEN 'ndr.action_needed' THEN '/logistics/ndr'
    WHEN 'risk.dead_stock' THEN '/inventory'
    WHEN 'risk.single_supplier' THEN '/procurement/suppliers'
    WHEN 'risk.overdue_receivable' THEN '/b2b'
    WHEN 'risk.weight_discrepancy' THEN '/reconciliation/freight'
    WHEN 'risk.sync_failures' THEN '/integrations/sync'
    WHEN 'ai.digest_ready' THEN '/ai/digests'
    WHEN 'security.alert' THEN '/settings/security-events'
  END;
$$;

-- app_runtime cannot call notify_emit. This definer checks the session tenant, then emits.
CREATE FUNCTION app.rpc_order_label_ready(p_order_id uuid)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_number text;
  v_channel text;
  v_id uuid;
BEGIN
  v_tenant := app.current_tenant_id();
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'no tenant session' USING ERRCODE = '42501';
  END IF;
  IF (SELECT app.current_role()) NOT IN ('tenant_admin', 'operations_manager', 'warehouse_staff') THEN
    RAISE EXCEPTION 'role cannot ready a label' USING ERRCODE = '42501';
  END IF;
  SELECT coalesce(o.order_number, o.external_order_id, o.id::text), o.channel
    INTO v_number, v_channel
  FROM public.orders o
  WHERE o.id = p_order_id AND o.tenant_id = v_tenant AND o.deleted_at IS NULL;
  IF v_number IS NULL THEN
    RAISE EXCEPTION 'order missing' USING ERRCODE = 'OM002';
  END IF;
  v_id := app.notify_emit(
    v_tenant,
    'order.label_ready',
    'order',
    p_order_id,
    v_channel,
    NULL,
    'order.label_ready:' || p_order_id::text || ':' || extract(epoch from clock_timestamp())::bigint::text,
    'Label ready to pack',
    'Order ' || v_number || ' has a shipping label ready.',
    '/logistics/packing',
    jsonb_build_object('order_id', p_order_id),
    NULL,
    'info'
  );
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION app.rpc_order_label_ready(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.rpc_order_label_ready(uuid) TO app_runtime;
