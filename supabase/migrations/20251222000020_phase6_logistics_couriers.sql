-- Phase 6 (Part 1): courier connections, shipping rules, shipments, tracking, NDR, manifests, RTO.
--
--  L1  courier_connections: region + provider validation, several credential profiles per carrier,
--      AES-256-GCM blob written by the Node server. app_runtime has no SELECT on either ciphertext
--      column, nor on the masked preview (admin / ops read it through a definer function).
--      API credentials are readable only for a job the sync worker currently leases.
--  L2  shipping_rules: plain table, admin / ops writes.
--  L3  shipments, boxes, events, NDR cases, manifests, freight, RTO receipts: written only by the
--      definer RPCs below (owner ledger_writer). One active shipment per order.
--  L4  sync_jobs carries courier jobs (courier_connection_id / shipment_id). The marketplace claim
--      function ignores them; app.courier_claim_jobs serves them.
--  L5  Public tracking: buyer-safe allowlist, callable only by the anonymous audit_writer login.
--  L6  Analytics views: v_channel_rto_metrics counted status 'rto', which orders never hold since 018.
--
--  Error codes: OM060 courier connection cannot be used, OM061 shipment state, OM062 wrong shipping
--  route (marketplace-managed vs self-ship), OM063 order already has a shipment, OM064 NDR case state,
--  OM065 RTO state. DETAIL always names a field or state, never row data.

-- ===========================================================================
-- Reference helpers (mirror adapters/courier/registry.ts and lib/logistics/*)
-- ===========================================================================
CREATE FUNCTION app.courier_provider_valid(p_provider text, p_region text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_provider IN ('shiprocket', 'delhivery', 'bluedart', 'dtdc') THEN p_region = 'IN'
    WHEN p_provider IN ('shipengine', 'easypost', 'shippo') THEN p_region IN ('US', 'UK', 'EU', 'GLOBAL')
    WHEN p_provider IN ('dhl', 'fedex', 'ups', 'manual_transport') THEN p_region IN ('IN', 'US', 'UK', 'EU', 'AE', 'GLOBAL')
    WHEN p_provider = 'usps' THEN p_region = 'US'
    WHEN p_provider = 'aramex' THEN p_region IN ('IN', 'AE', 'GLOBAL')
    WHEN p_provider = 'royal_mail' THEN p_region = 'UK'
    WHEN p_provider = 'dpd' THEN p_region IN ('UK', 'EU')
    ELSE false
  END;
$$;

-- Who ships the order. Flipkart (Ekart) and Meesho always do; Amazon does unless the order was
-- classified as self-ship, because booking a second carrier on an FBA / Easy Ship order is worse
-- than asking a manager to classify it.
CREATE FUNCTION app.order_shipping_route(p_source text, p_channel text, p_mode text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_source <> 'marketplace' THEN 'self_ship'
    WHEN p_channel IN ('flipkart', 'meesho') THEN 'marketplace_managed'
    WHEN p_mode IS NOT NULL THEN p_mode
    WHEN p_channel = 'amazon' THEN 'marketplace_managed'
    ELSE 'self_ship'
  END;
$$;

-- Volumetric weight in kg from cm, rounded once. 1 in = 2.54 cm, 1 lb = 0.45359237 kg (exact).
CREATE FUNCTION app.courier_volumetric_kg(p_l numeric, p_w numeric, p_h numeric, p_divisor numeric, p_unit text)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_unit
    WHEN 'in3_per_lb' THEN pg_catalog.round(p_l * p_w * p_h * 0.45359237 / (16.387064 * p_divisor), 4)
    ELSE pg_catalog.round(p_l * p_w * p_h / p_divisor, 4)
  END;
$$;

-- 019 function plus the manifest series.
CREATE OR REPLACE FUNCTION app.document_series_default_prefix(p_series text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_series
    WHEN 'sales_order' THEN 'SO-'
    WHEN 'tax_invoice' THEN 'INV-'
    WHEN 'pos' THEN 'POS-'
    WHEN 'b2b' THEN 'B2B-'
    WHEN 'proforma' THEN 'PF-'
    WHEN 'delivery_challan' THEN 'DC-'
    WHEN 'credit_note' THEN 'CN-'
    WHEN 'receipt' THEN 'RCPT-'
    WHEN 'quotation' THEN 'QT-'
    WHEN 'manifest' THEN 'MF-'
  END;
$$;

-- Buyer-facing support contact on the tracking page (tenant_admin edits, like other branding).
ALTER TABLE public.tenants
  ADD COLUMN support_email text,
  ADD COLUMN support_phone text;
ALTER TABLE public.tenants
  ADD CONSTRAINT tenants_support_email_format CHECK (support_email IS NULL OR support_email ~ '^[^@\s]{1,64}@[^@\s]{1,190}$'),
  ADD CONSTRAINT tenants_support_phone_format CHECK (support_phone IS NULL OR support_phone ~ '^[0-9+() -]{3,24}$');
GRANT UPDATE (support_email, support_phone) ON public.tenants TO app_runtime;

ALTER TABLE public.orders ADD COLUMN shipping_mode text;
ALTER TABLE public.orders
  ADD CONSTRAINT orders_shipping_mode_check CHECK (shipping_mode IS NULL OR shipping_mode IN ('self_ship', 'marketplace_managed'));

-- ===========================================================================
-- L1: courier_connections
-- ===========================================================================
UPDATE public.courier_connections SET profile = 'b2b_surface' WHERE profile = 'b2b_surface_ltl';
ALTER TABLE public.courier_connections
  ADD COLUMN region text,
  ADD COLUMN display_name text,
  ADD COLUMN external_account_ref text,
  ADD COLUMN credentials_preview jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN credentials_updated_at timestamptz,
  ADD COLUMN webhook_secret_ciphertext bytea,
  ADD COLUMN webhook_secret_key_version smallint,
  ADD COLUMN webhook_secret_updated_at timestamptz,
  ADD COLUMN volumetric_divisor numeric(10, 2) NOT NULL DEFAULT 5000,
  ADD COLUMN volumetric_unit text NOT NULL DEFAULT 'cm3_per_kg',
  ADD COLUMN pickup_warehouse_id uuid,
  ADD COLUMN last_error_code text,
  ADD COLUMN last_error_at timestamptz,
  ADD COLUMN last_used_at timestamptz,
  ADD COLUMN created_by uuid;
UPDATE public.courier_connections SET region = CASE
  WHEN provider IN ('shiprocket', 'delhivery', 'bluedart', 'dtdc') THEN 'IN'
  WHEN provider = 'usps' THEN 'US' WHEN provider IN ('royal_mail', 'dpd') THEN 'UK' ELSE 'GLOBAL' END;
ALTER TABLE public.courier_connections ALTER COLUMN region SET NOT NULL;

ALTER TABLE public.courier_connections DROP CONSTRAINT courier_connections_tenant_id_provider_profile_sandbox_key;
ALTER TABLE public.courier_connections
  ADD CONSTRAINT courier_connections_profile_key UNIQUE (tenant_id, provider, region, profile, sandbox),
  ADD CONSTRAINT courier_connections_provider_check CHECK (app.courier_provider_valid(provider, region)),
  ADD CONSTRAINT courier_connections_profile_check CHECK (profile IN ('b2c_express', 'b2b_surface')),
  ADD CONSTRAINT courier_connections_status_check CHECK (status IN ('pending', 'connected', 'sandbox', 'error', 'disconnected')),
  ADD CONSTRAINT courier_connections_sandbox_status CHECK (
    (status <> 'sandbox' OR sandbox) AND (status <> 'connected' OR NOT sandbox)),
  ADD CONSTRAINT courier_connections_cipher_pair CHECK (
    (credentials_ciphertext IS NULL) = (credentials_key_version IS NULL)
    AND (webhook_secret_ciphertext IS NULL) = (webhook_secret_key_version IS NULL)),
  ADD CONSTRAINT courier_connections_sandbox_no_secrets CHECK (NOT sandbox OR credentials_ciphertext IS NULL),
  ADD CONSTRAINT courier_connections_manual_no_secrets CHECK (
    provider <> 'manual_transport' OR (NOT sandbox AND credentials_ciphertext IS NULL AND webhook_secret_ciphertext IS NULL)),
  ADD CONSTRAINT courier_connections_cipher_size CHECK (
    (credentials_ciphertext IS NULL OR octet_length(credentials_ciphertext) BETWEEN 32 AND 16384)
    AND (webhook_secret_ciphertext IS NULL OR octet_length(webhook_secret_ciphertext) BETWEEN 32 AND 1024)),
  ADD CONSTRAINT courier_connections_key_version_check CHECK (
    coalesce(credentials_key_version, 1) >= 1 AND coalesce(webhook_secret_key_version, 1) >= 1),
  ADD CONSTRAINT courier_connections_preview_shape CHECK (
    jsonb_typeof(credentials_preview) = 'object' AND char_length(credentials_preview::text) <= 1024),
  ADD CONSTRAINT courier_connections_text_check CHECK (
    (display_name IS NULL OR display_name ~ '^[[:print:]]{1,80}$')
    AND (external_account_ref IS NULL OR external_account_ref ~ '^[[:print:]]{1,200}$')
    AND (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,60}$')),
  ADD CONSTRAINT courier_connections_volumetric_check CHECK (
    volumetric_divisor BETWEEN 1 AND 100000 AND volumetric_unit IN ('cm3_per_kg', 'in3_per_lb')),
  ADD CONSTRAINT courier_connections_warehouse_fkey
    FOREIGN KEY (tenant_id, pickup_warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE SET NULL (pickup_warehouse_id);

CREATE FUNCTION app.tg_courier_connections_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'app_runtime' THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    -- Foreign rows / references are refused before the role lock.
    IF NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
      RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
    END IF;
    IF NEW.pickup_warehouse_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM public.warehouses w WHERE w.id = NEW.pickup_warehouse_id AND w.tenant_id = NEW.tenant_id) THEN
      RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'pickup_warehouse_id';
    END IF;
  END IF;
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);

  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'disconnected' THEN
      RAISE EXCEPTION 'disconnect the courier before removing it' USING ERRCODE = 'OM032';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_by := app.current_app_user_id();
    NEW.status := 'pending';
    NEW.last_error_code := NULL;
    NEW.last_error_at := NULL;
    NEW.last_used_at := NULL;
  ELSIF NEW.credentials_ciphertext IS DISTINCT FROM OLD.credentials_ciphertext THEN
    -- New keys are unverified until the worker tests them.
    NEW.status := 'pending';
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'pending' THEN
    -- Only the worker marks a live connection connected / error; disconnect goes through the RPC.
    RAISE EXCEPTION 'status transition not allowed' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'pending' THEN
    NEW.status := CASE WHEN NEW.sandbox THEN 'sandbox' WHEN NEW.provider = 'manual_transport' THEN 'connected' ELSE 'pending' END;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER courier_connections_05_guard
BEFORE INSERT OR UPDATE OR DELETE ON public.courier_connections
FOR EACH ROW EXECUTE FUNCTION app.tg_courier_connections_guard();

-- ===========================================================================
-- L2: shipping_rules
-- ===========================================================================
ALTER TABLE public.shipping_rules
  ADD COLUMN is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN service_code text,
  ADD COLUMN created_by uuid;
ALTER TABLE public.shipping_rules
  ADD CONSTRAINT shipping_rules_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT shipping_rules_name_check CHECK (name ~ '^[[:print:]]{1,80}$' AND name = btrim(name)),
  ADD CONSTRAINT shipping_rules_priority_check CHECK (priority BETWEEN 1 AND 10000),
  ADD CONSTRAINT shipping_rules_service_check CHECK (service_code IS NULL OR service_code ~ '^[a-z0-9_]{1,60}$'),
  ADD CONSTRAINT shipping_rules_conditions_shape CHECK (
    jsonb_typeof(conditions) = 'object' AND char_length(conditions::text) <= 4096);
ALTER TABLE public.shipping_rules ALTER COLUMN courier_connection_id SET NOT NULL;
CREATE TRIGGER shipping_rules_05_guard BEFORE INSERT OR UPDATE ON public.shipping_rules
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('courier_connection_id=courier_connections', 'roles=tenant_admin|operations_manager');
CREATE TRIGGER shipping_rules_06_stamp BEFORE INSERT ON public.shipping_rules
  FOR EACH ROW EXECUTE FUNCTION app.tg_stamp_created_by();

-- ===========================================================================
-- L3: manifests, shipments, boxes, events, NDR, freight, RTO
-- ===========================================================================
ALTER TABLE public.pickup_manifests
  ADD COLUMN provider text NOT NULL DEFAULT 'manual_transport',
  ADD COLUMN carrier text,
  ADD COLUMN warehouse_id uuid,
  ADD COLUMN storage_path text,
  ADD COLUMN handed_over_at timestamptz,
  ADD COLUMN created_by uuid,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.pickup_manifests ALTER COLUMN provider DROP DEFAULT;
ALTER TABLE public.pickup_manifests
  ADD CONSTRAINT pickup_manifests_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT pickup_manifests_status_check CHECK (status IN ('draft', 'handed_over')),
  ADD CONSTRAINT pickup_manifests_warehouse_fkey
    FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT pickup_manifests_path_scope CHECK (
    storage_path IS NULL OR (storage_path LIKE tenant_id::text || '/manifests/%' AND storage_path !~ '\.\.' AND char_length(storage_path) <= 200));
CREATE TRIGGER pickup_manifests_updated_at BEFORE UPDATE ON public.pickup_manifests
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.shipments ALTER COLUMN awb DROP NOT NULL;  -- booked asynchronously
ALTER TABLE public.shipments
  ADD COLUMN route text NOT NULL DEFAULT 'manual',
  ADD COLUMN sandbox boolean NOT NULL DEFAULT false,
  ADD COLUMN provider text NOT NULL DEFAULT 'manual_transport',
  ADD COLUMN profile text,
  ADD COLUMN courier_connection_id uuid,
  ADD COLUMN channel_connection_id uuid,
  ADD COLUMN warehouse_id uuid,
  ADD COLUMN service_code text,
  ADD COLUMN service_name text,
  ADD COLUMN courier_reference text,
  ADD COLUMN label_format text NOT NULL DEFAULT 'thermal_4x6',
  ADD COLUMN payment_mode text NOT NULL DEFAULT 'prepaid',
  ADD COLUMN cod_amount numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN currency char(3),
  ADD COLUMN box_count integer NOT NULL DEFAULT 1,
  ADD COLUMN dead_weight_kg numeric(12, 4),
  ADD COLUMN volumetric_weight_kg numeric(12, 4),
  ADD COLUMN billable_weight_kg numeric(12, 4),
  ADD COLUMN volumetric_divisor numeric(10, 2),
  ADD COLUMN volumetric_unit text,
  ADD COLUMN dest_city text,
  ADD COLUMN dest_region text,
  ADD COLUMN dest_postal_code text,
  ADD COLUMN dest_country text,
  ADD COLUMN estimated_delivery_at timestamptz,
  ADD COLUMN status_event_at timestamptz,
  ADD COLUMN transporter_name text,
  ADD COLUMN vehicle_number text,
  ADD COLUMN lr_number text,
  ADD COLUMN eway_bill_number text,
  ADD COLUMN eway_bill_valid_until timestamptz,
  ADD COLUMN manifest_id uuid,
  ADD COLUMN pickup_at timestamptz,
  ADD COLUMN pickup_reference text,
  ADD COLUMN booked_at timestamptz,
  ADD COLUMN picked_up_at timestamptz,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN cancel_requested_at timestamptz,
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancel_reason text,
  ADD COLUMN rto_received_at timestamptz,
  ADD COLUMN last_polled_at timestamptz,
  ADD COLUMN last_error_code text,
  ADD COLUMN created_by uuid;
ALTER TABLE public.shipments ALTER COLUMN route DROP DEFAULT, ALTER COLUMN provider DROP DEFAULT;
ALTER TABLE public.shipments ALTER COLUMN status SET DEFAULT 'pending';
ALTER TABLE public.shipments
  ADD CONSTRAINT shipments_status_check CHECK (status IN (
    'pending', 'created', 'pickup_scheduled', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'ndr',
    'rto_in_transit', 'rto_delivered', 'rto_received', 'lost', 'cancelled', 'failed')),
  ADD CONSTRAINT shipments_awb_required CHECK (awb IS NOT NULL OR status IN ('pending', 'cancelled', 'failed')),
  ADD CONSTRAINT shipments_awb_format CHECK (awb IS NULL OR awb ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,59}$'),
  ADD CONSTRAINT shipments_route_check CHECK (
    CASE route
      WHEN 'courier' THEN courier_connection_id IS NOT NULL AND provider <> 'manual_transport'
      WHEN 'manual' THEN provider = 'manual_transport' AND NOT sandbox
      WHEN 'marketplace' THEN courier_connection_id IS NULL
      ELSE false END),
  ADD CONSTRAINT shipments_payment_check CHECK (
    payment_mode IN ('prepaid', 'cod', 'credit') AND cod_amount >= 0 AND (payment_mode = 'cod' OR cod_amount = 0)
    AND (cod_amount = 0 OR currency IS NOT NULL) AND (currency IS NULL OR currency ~ '^[A-Z]{3}$')),
  ADD CONSTRAINT shipments_label_check CHECK (
    label_format IN ('thermal_4x6', 'a4') AND (label_storage_path IS NULL
      OR (label_storage_path LIKE tenant_id::text || '/labels/%' AND label_storage_path !~ '\.\.' AND char_length(label_storage_path) <= 200))),
  ADD CONSTRAINT shipments_weights_check CHECK (
    box_count BETWEEN 0 AND 100 AND coalesce(dead_weight_kg, 0) >= 0 AND coalesce(volumetric_weight_kg, 0) >= 0
    AND coalesce(billable_weight_kg, 0) >= coalesce(dead_weight_kg, 0)),
  ADD CONSTRAINT shipments_text_check CHECK (
    (service_code IS NULL OR service_code ~ '^[a-z0-9_]{1,60}$') AND char_length(coalesce(service_name, '')) <= 80
    AND char_length(coalesce(carrier, '')) <= 80 AND char_length(coalesce(courier_reference, '')) <= 120
    AND char_length(coalesce(transporter_name, '')) <= 80 AND char_length(coalesce(pickup_reference, '')) <= 120
    AND (vehicle_number IS NULL OR vehicle_number ~ '^[A-Za-z0-9 -]{4,20}$')
    AND (lr_number IS NULL OR lr_number ~ '^[A-Za-z0-9/_.-]{1,40}$')
    AND (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,60}$')
    AND char_length(coalesce(cancel_reason, '')) <= 300),
  ADD CONSTRAINT shipments_eway_check CHECK (
    (eway_bill_number IS NULL) = (eway_bill_valid_until IS NULL) AND (eway_bill_number IS NULL OR eway_bill_number ~ '^[0-9]{12}$')),
  ADD CONSTRAINT shipments_courier_fkey
    FOREIGN KEY (tenant_id, courier_connection_id) REFERENCES public.courier_connections (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT shipments_channel_fkey
    FOREIGN KEY (tenant_id, channel_connection_id) REFERENCES public.channel_connections (tenant_id, id) ON DELETE SET NULL (channel_connection_id),
  ADD CONSTRAINT shipments_warehouse_fkey
    FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT shipments_manifest_fkey
    FOREIGN KEY (tenant_id, manifest_id) REFERENCES public.pickup_manifests (tenant_id, id) ON DELETE RESTRICT;
-- The backstop against a second AWB for the same order.
CREATE UNIQUE INDEX shipments_one_active_per_order_key ON public.shipments (tenant_id, order_id)
  WHERE order_id IS NOT NULL AND status NOT IN ('cancelled', 'failed');
CREATE INDEX shipments_tenant_status_idx ON public.shipments (tenant_id, status, created_at DESC);
CREATE INDEX shipments_tenant_connection_idx ON public.shipments (tenant_id, courier_connection_id, status);
CREATE INDEX shipments_tenant_manifest_idx ON public.shipments (tenant_id, manifest_id) WHERE manifest_id IS NOT NULL;
-- Worker-only (cross-tenant) polling path.
CREATE INDEX shipments_poll_idx ON public.shipments (last_polled_at NULLS FIRST)
  WHERE route = 'courier' AND NOT sandbox AND status IN (
    'created', 'pickup_scheduled', 'picked_up', 'in_transit', 'out_for_delivery', 'ndr', 'rto_in_transit');

ALTER TABLE public.shipment_boxes
  ADD COLUMN length_cm numeric(12, 4),
  ADD COLUMN width_cm numeric(12, 4),
  ADD COLUMN height_cm numeric(12, 4),
  ADD COLUMN volumetric_weight_kg numeric(12, 4),
  ADD COLUMN billable_weight_kg numeric(12, 4),
  ADD COLUMN child_awb text,
  ADD COLUMN contents jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.shipment_boxes
  ADD CONSTRAINT shipment_boxes_number_key UNIQUE (tenant_id, shipment_id, box_number),
  ADD CONSTRAINT shipment_boxes_dims_check CHECK (
    coalesce(length_cm, 0) >= 0 AND coalesce(width_cm, 0) >= 0 AND coalesce(height_cm, 0) >= 0),
  ADD CONSTRAINT shipment_boxes_awb_format CHECK (child_awb IS NULL OR child_awb ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,59}$'),
  ADD CONSTRAINT shipment_boxes_contents_shape CHECK (
    jsonb_typeof(contents) = 'array' AND char_length(contents::text) <= 16384);

ALTER TABLE public.tracking_events
  ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY,
  ADD COLUMN status text,
  ADD COLUMN description text,
  ADD COLUMN source text NOT NULL DEFAULT 'system',
  ADD COLUMN dedupe_key text;
UPDATE public.tracking_events SET dedupe_key = id::text;
ALTER TABLE public.tracking_events ALTER COLUMN dedupe_key SET NOT NULL;
ALTER TABLE public.tracking_events
  ADD CONSTRAINT tracking_events_dedupe_key UNIQUE (tenant_id, shipment_id, dedupe_key),
  ADD CONSTRAINT tracking_events_status_check CHECK (status IS NULL OR status IN (
    'created', 'pickup_scheduled', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'ndr',
    'rto_in_transit', 'rto_delivered', 'lost', 'cancelled')),
  ADD CONSTRAINT tracking_events_source_check CHECK (source IN ('system', 'webhook', 'poll', 'sandbox', 'manual')),
  ADD CONSTRAINT tracking_events_shape CHECK (
    event_code ~ '^[A-Za-z0-9_.:-]{1,60}$' AND dedupe_key ~ '^[[:print:]]{1,160}$'
    AND char_length(coalesce(location, '')) <= 120 AND char_length(coalesce(description, '')) <= 300
    AND char_length(raw_payload::text) <= 4096);

ALTER TABLE public.ndr_cases
  ADD COLUMN reason_code text,
  ADD COLUMN attempt_count integer NOT NULL DEFAULT 1,
  ADD COLUMN last_attempt_at timestamptz,
  ADD COLUMN action_deadline_at timestamptz,
  ADD COLUMN action text,
  ADD COLUMN action_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN action_requested_at timestamptz,
  ADD COLUMN action_requested_by uuid,
  ADD COLUMN last_error_code text,
  ADD COLUMN resolved_at timestamptz;
ALTER TABLE public.ndr_cases
  ADD CONSTRAINT ndr_cases_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT ndr_cases_status_check CHECK (status IN ('open', 'action_requested', 'action_submitted', 'resolved', 'rto')),
  ADD CONSTRAINT ndr_cases_action_check CHECK (action IS NULL OR action IN ('reattempt', 'update_contact', 'confirm_rto')),
  ADD CONSTRAINT ndr_cases_shape CHECK (
    attempt_count BETWEEN 1 AND 100 AND (reason_code IS NULL OR reason_code ~ '^[a-z0-9_]{1,60}$')
    AND (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,60}$') AND char_length(coalesce(reason, '')) <= 300
    AND jsonb_typeof(action_payload) = 'object' AND char_length(action_payload::text) <= 2048);
CREATE UNIQUE INDEX ndr_cases_one_active_key ON public.ndr_cases (tenant_id, shipment_id)
  WHERE status IN ('open', 'action_requested', 'action_submitted');
CREATE INDEX ndr_cases_tenant_deadline_idx ON public.ndr_cases (tenant_id, status, action_deadline_at);

-- Quoted at booking; the carrier's bill (Phase 8) fills billed_* and variance. NULL = not billed yet.
ALTER TABLE public.freight_reconciliation
  ALTER COLUMN billed_amount DROP NOT NULL,
  ALTER COLUMN expected_amount DROP NOT NULL,
  ALTER COLUMN variance DROP NOT NULL,
  ADD COLUMN currency char(3),
  ADD COLUMN quoted_weight_kg numeric(12, 4),
  ADD COLUMN billed_weight_kg numeric(12, 4),
  ADD COLUMN cod_expected_amount numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN cod_remitted_amount numeric(14, 4),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.freight_reconciliation
  ADD CONSTRAINT freight_reconciliation_shipment_key UNIQUE (tenant_id, shipment_id),
  ADD CONSTRAINT freight_reconciliation_status_check CHECK (status IN ('quoted', 'open', 'disputed', 'resolved', 'void')),
  ADD CONSTRAINT freight_reconciliation_cod_check CHECK (
    cod_expected_amount >= 0 AND coalesce(cod_remitted_amount, 0) >= 0
    AND coalesce(quoted_weight_kg, 0) >= 0 AND coalesce(billed_weight_kg, 0) >= 0),
  ADD CONSTRAINT freight_reconciliation_variance_math CHECK (
    variance IS NULL OR (billed_amount IS NOT NULL AND expected_amount IS NOT NULL AND variance = billed_amount - expected_amount)) NOT VALID;
CREATE TRIGGER freight_reconciliation_updated_at BEFORE UPDATE ON public.freight_reconciliation
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.rto_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  shipment_id uuid NOT NULL,
  order_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  stock_operation_id uuid,
  credit_note_id uuid,
  completed boolean NOT NULL,
  short_quantity numeric(14, 4) NOT NULL DEFAULT 0,
  reason text,
  received_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rto_receipts_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT rto_receipts_shipment_fkey FOREIGN KEY (tenant_id, shipment_id) REFERENCES public.shipments (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rto_receipts_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rto_receipts_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rto_receipts_credit_note_fkey FOREIGN KEY (tenant_id, credit_note_id) REFERENCES public.credit_notes (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rto_receipts_shape CHECK (
    short_quantity >= 0 AND char_length(coalesce(reason, '')) <= 300 AND (short_quantity = 0 OR (completed AND reason IS NOT NULL)))
);
CREATE INDEX rto_receipts_tenant_shipment_idx ON public.rto_receipts (tenant_id, shipment_id, created_at);
-- A shipment is closed by exactly one receipt.
CREATE UNIQUE INDEX rto_receipts_one_completion_key ON public.rto_receipts (tenant_id, shipment_id) WHERE completed;

CREATE TABLE public.rto_receipt_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  receipt_id uuid NOT NULL,
  order_item_id uuid NOT NULL,
  available_qty numeric(14, 4) NOT NULL DEFAULT 0,
  damaged_qty numeric(14, 4) NOT NULL DEFAULT 0,
  CONSTRAINT rto_receipt_items_item_key UNIQUE (tenant_id, receipt_id, order_item_id),
  CONSTRAINT rto_receipt_items_receipt_fkey FOREIGN KEY (tenant_id, receipt_id) REFERENCES public.rto_receipts (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT rto_receipt_items_item_fkey FOREIGN KEY (tenant_id, order_item_id) REFERENCES public.order_items (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT rto_receipt_items_qty CHECK (available_qty >= 0 AND damaged_qty >= 0 AND available_qty + damaged_qty > 0)
);
CREATE INDEX rto_receipt_items_tenant_order_item_idx ON public.rto_receipt_items (tenant_id, order_item_id);

CREATE TRIGGER pickup_manifests_05_guard BEFORE INSERT OR UPDATE ON public.pickup_manifests
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('courier_connection_id=courier_connections', 'warehouse_id=warehouses');
CREATE TRIGGER shipments_05_guard BEFORE INSERT OR UPDATE ON public.shipments
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('order_id=orders', 'courier_connection_id=courier_connections',
    'channel_connection_id=channel_connections', 'warehouse_id=warehouses', 'manifest_id=pickup_manifests');
CREATE TRIGGER shipment_boxes_05_guard BEFORE INSERT OR UPDATE ON public.shipment_boxes
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('shipment_id=shipments');
CREATE TRIGGER tracking_events_05_guard BEFORE INSERT OR UPDATE ON public.tracking_events
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('shipment_id=shipments');
CREATE TRIGGER ndr_cases_05_guard BEFORE INSERT OR UPDATE ON public.ndr_cases
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('shipment_id=shipments');
CREATE TRIGGER freight_reconciliation_05_guard BEFORE INSERT OR UPDATE ON public.freight_reconciliation
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('shipment_id=shipments');
CREATE TRIGGER rto_receipts_05_guard BEFORE INSERT OR UPDATE ON public.rto_receipts
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('shipment_id=shipments', 'order_id=orders', 'warehouse_id=warehouses',
    'credit_note_id=credit_notes');
CREATE TRIGGER rto_receipt_items_05_guard BEFORE INSERT OR UPDATE ON public.rto_receipt_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('receipt_id=rto_receipts', 'order_item_id=order_items');

-- ===========================================================================
-- L4: sync_jobs / sync_logs carry courier work
-- ===========================================================================
ALTER TABLE public.sync_jobs
  ALTER COLUMN channel_connection_id DROP NOT NULL,
  ADD COLUMN courier_connection_id uuid,
  ADD COLUMN shipment_id uuid,
  DROP CONSTRAINT sync_jobs_type_check;
ALTER TABLE public.sync_jobs
  ADD CONSTRAINT sync_jobs_type_check CHECK (job_type IN (
    'connection_test', 'listing_publish', 'listing_update', 'listing_deactivate', 'inventory_push',
    'order_fetch', 'fulfillment_update', 'invoice_fetch', 'credit_note_fetch',
    'courier_test', 'shipment_create', 'shipment_cancel', 'pickup_schedule', 'label_fetch', 'tracking_poll', 'ndr_submit')),
  ADD CONSTRAINT sync_jobs_target_check CHECK (
    CASE
      WHEN job_type = 'courier_test' THEN courier_connection_id IS NOT NULL AND channel_connection_id IS NULL AND shipment_id IS NULL
      WHEN job_type = 'label_fetch' THEN shipment_id IS NOT NULL AND (courier_connection_id IS NULL) <> (channel_connection_id IS NULL)
      WHEN job_type IN ('shipment_create', 'shipment_cancel', 'pickup_schedule', 'tracking_poll', 'ndr_submit')
        THEN shipment_id IS NOT NULL AND courier_connection_id IS NOT NULL AND channel_connection_id IS NULL
      ELSE channel_connection_id IS NOT NULL AND courier_connection_id IS NULL AND shipment_id IS NULL
    END),
  ADD CONSTRAINT sync_jobs_courier_fkey
    FOREIGN KEY (tenant_id, courier_connection_id) REFERENCES public.courier_connections (tenant_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT sync_jobs_shipment_fkey
    FOREIGN KEY (tenant_id, shipment_id) REFERENCES public.shipments (tenant_id, id) ON DELETE CASCADE;
CREATE UNIQUE INDEX sync_jobs_shipment_inflight_key ON public.sync_jobs (tenant_id, shipment_id, job_type)
  WHERE shipment_id IS NOT NULL AND status IN ('queued', 'running');
CREATE UNIQUE INDEX sync_jobs_courier_test_inflight_key ON public.sync_jobs (tenant_id, courier_connection_id)
  WHERE job_type = 'courier_test' AND status IN ('queued', 'running');
CREATE INDEX sync_jobs_tenant_courier_idx ON public.sync_jobs (tenant_id, courier_connection_id, created_at DESC)
  WHERE courier_connection_id IS NOT NULL;

ALTER TABLE public.sync_logs
  ADD COLUMN courier_connection_id uuid,
  ADD COLUMN shipment_id uuid;
CREATE INDEX sync_logs_tenant_shipment_idx ON public.sync_logs (tenant_id, shipment_id, created_at DESC) WHERE shipment_id IS NOT NULL;

-- 017 function; courier jobs are left to app.courier_claim_jobs (they need their own failure handling).
CREATE OR REPLACE FUNCTION app.sync_claim_jobs(
  p_limit integer, p_lease_seconds integer, p_tenant uuid DEFAULT NULL, p_sandbox_only boolean DEFAULT false
)
RETURNS TABLE (
  job_id uuid, lease_token uuid, tenant_id uuid, channel_connection_id uuid, channel text, region text,
  sandbox boolean, job_type text, listing_id uuid, attempts integer, max_attempts integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 50);
  v_lease integer := least(greatest(coalesce(p_lease_seconds, 120), 30), 900);
BEGIN
  UPDATE public.sync_jobs j
  SET status = 'cancelled', completed_at = pg_catalog.now(), last_error_code = 'superseded',
      lease_token = NULL, leased_until = NULL
  WHERE j.status = 'running' AND j.leased_until < pg_catalog.now()
    AND (p_tenant IS NULL OR j.tenant_id = p_tenant)
    AND j.job_type = 'inventory_push'
    AND EXISTS (
      SELECT 1 FROM public.sync_jobs o
      WHERE o.tenant_id = j.tenant_id AND o.listing_id = j.listing_id AND o.id <> j.id
        AND o.job_type = 'inventory_push'
        AND (o.status = 'queued'
             OR (o.status = 'running' AND o.leased_until < pg_catalog.now()
                 AND (o.created_at, o.id) > (j.created_at, j.id))));

  UPDATE public.sync_jobs j
  SET status = CASE WHEN j.attempts >= j.max_attempts THEN 'dead' ELSE 'queued' END,
      completed_at = CASE WHEN j.attempts >= j.max_attempts THEN pg_catalog.now() END,
      last_error_code = 'lease_expired', lease_token = NULL, leased_until = NULL,
      run_after = pg_catalog.now()
  WHERE j.status = 'running' AND j.leased_until < pg_catalog.now()
    AND j.shipment_id IS NULL AND j.courier_connection_id IS NULL
    AND (p_tenant IS NULL OR j.tenant_id = p_tenant);

  RETURN QUERY
  WITH picked AS (
    SELECT j.id
    FROM public.sync_jobs j
    JOIN public.channel_connections c ON c.id = j.channel_connection_id AND c.tenant_id = j.tenant_id
    WHERE j.status = 'queued' AND j.run_after <= pg_catalog.now()
      AND j.shipment_id IS NULL
      AND (p_tenant IS NULL OR j.tenant_id = p_tenant)
      AND (NOT coalesce(p_sandbox_only, false) OR c.sandbox)
    ORDER BY j.run_after
    LIMIT v_limit
    FOR UPDATE OF j SKIP LOCKED
  ), claimed AS (
    UPDATE public.sync_jobs j
    SET status = 'running', attempts = j.attempts + 1, lease_token = gen_random_uuid(),
        leased_until = pg_catalog.now() + pg_catalog.make_interval(secs => v_lease)
    FROM picked
    WHERE j.id = picked.id
    RETURNING j.id, j.lease_token, j.tenant_id, j.channel_connection_id, j.job_type, j.listing_id,
              j.attempts, j.max_attempts
  )
  SELECT cl.id, cl.lease_token, cl.tenant_id, cl.channel_connection_id, c.channel, c.region, c.sandbox,
         cl.job_type, cl.listing_id, cl.attempts, cl.max_attempts
  FROM claimed cl
  JOIN public.channel_connections c ON c.id = cl.channel_connection_id AND c.tenant_id = cl.tenant_id;
END;
$$;

-- Internal enqueue. The connection row is share-locked so a concurrent disconnect cannot leave a
-- fresh job behind. One in-flight job per shipment + type: a repeat returns the existing job.
CREATE FUNCTION app.courier_enqueue_job(
  p_tenant uuid, p_courier uuid, p_channel uuid, p_shipment uuid, p_job_type text, p_key text, p_request jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_status text;
  v_id uuid;
  v_existing record;
BEGIN
  IF p_courier IS NOT NULL THEN
    SELECT c.status INTO v_status FROM public.courier_connections c
    WHERE c.tenant_id = p_tenant AND c.id = p_courier FOR SHARE;
  ELSE
    SELECT c.status INTO v_status FROM public.channel_connections c
    WHERE c.tenant_id = p_tenant AND c.id = p_channel FOR SHARE;
  END IF;
  IF v_status IS NULL OR v_status = 'disconnected' OR (p_job_type <> 'courier_test' AND v_status NOT IN ('connected', 'sandbox')) THEN
    RAISE EXCEPTION 'courier is not connected' USING ERRCODE = 'OM060', DETAIL = 'connection_inactive';
  END IF;
  INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, courier_connection_id, shipment_id, job_type,
                                idempotency_key, request, created_by)
  VALUES (p_tenant, p_channel, p_courier, p_shipment, p_job_type, p_key, coalesce(p_request, '{}'::jsonb), app.current_app_user_id())
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;
  SELECT j.id, j.job_type, j.shipment_id, j.courier_connection_id INTO v_existing FROM public.sync_jobs j
  WHERE j.tenant_id = p_tenant AND j.idempotency_key = p_key;
  IF FOUND THEN
    IF v_existing.job_type <> p_job_type OR v_existing.shipment_id IS DISTINCT FROM p_shipment
       OR v_existing.courier_connection_id IS DISTINCT FROM p_courier THEN
      RAISE EXCEPTION 'idempotency key reused with different parameters' USING ERRCODE = 'OM003';
    END IF;
    RETURN v_existing.id;
  END IF;
  SELECT j.id INTO v_id FROM public.sync_jobs j
  WHERE j.tenant_id = p_tenant AND j.job_type = p_job_type AND j.status IN ('queued', 'running')
    AND j.shipment_id IS NOT DISTINCT FROM p_shipment AND j.courier_connection_id IS NOT DISTINCT FROM p_courier;
  RETURN v_id;
END;
$$;

-- Cancels queued work for a shipment. Returns true when a job of p_blocking type is already running.
CREATE FUNCTION app.courier_cancel_jobs(p_tenant uuid, p_shipment uuid, p_blocking text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public.sync_jobs j
  WHERE j.tenant_id = p_tenant AND j.shipment_id = p_shipment AND j.status IN ('queued', 'running')
  ORDER BY j.id FOR UPDATE;
  IF p_blocking IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.sync_jobs j WHERE j.tenant_id = p_tenant AND j.shipment_id = p_shipment
         AND j.job_type = p_blocking AND j.status = 'running') THEN
    RETURN true;
  END IF;
  UPDATE public.sync_jobs SET status = 'cancelled', completed_at = pg_catalog.now(), last_error_code = 'shipment_cancelled'
  WHERE tenant_id = p_tenant AND shipment_id = p_shipment AND status = 'queued';
  RETURN false;
END;
$$;

-- ===========================================================================
-- Shipment lifecycle internals (owner ledger_writer)
-- Lock order everywhere: shipment -> order -> stock balances; NDR case after its shipment.
-- ===========================================================================

-- First physical movement ships the order: stock leaves the building, tracking goes on the order and
-- self-ship marketplaces are told. A carrier scan must never be lost because stock does not add up, so
-- worker calls record the problem on the shipment; a user action is refused with the real error.
CREATE FUNCTION app.shipment_ship_order(p_tenant uuid, p_shipment uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_s public.shipments;
  v_o record;
  v_op record;
  v_key text := 'ship:' || pg_catalog.replace(p_shipment::text, '-', '');
BEGIN
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = p_tenant AND s.id = p_shipment;
  IF v_s.order_id IS NULL THEN
    RETURN;
  END IF;
  SELECT o.id, o.status, o.source, o.channel_connection_id INTO v_o FROM public.orders o
  WHERE o.tenant_id = p_tenant AND o.id = v_s.order_id FOR UPDATE;
  IF v_o.status NOT IN ('confirmed', 'packed') THEN
    RETURN;
  END IF;
  BEGIN
    SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_fulfil', v_key,
      jsonb_build_object('order_id', v_o.id, 'shipment_id', p_shipment), NULL, NULL);
    PERFORM app.order_stock_apply(p_tenant, v_o.id, 'fulfil', v_op.op_id, v_key, 0);
  EXCEPTION WHEN SQLSTATE 'OM001' OR SQLSTATE 'OM002' OR SQLSTATE 'OM022' OR SQLSTATE 'OM043' THEN
    IF app.current_tenant_id() IS NOT NULL THEN
      RAISE;
    END IF;
    UPDATE public.shipments SET last_error_code = 'order_stock_blocked' WHERE tenant_id = p_tenant AND id = p_shipment;
    RETURN;
  END;
  UPDATE public.orders o SET status = 'shipped', shipped_at = pg_catalog.now(), stock_short = false,
    carrier = pg_catalog.left(v_s.carrier, 80), tracking_number = v_s.awb
  WHERE o.tenant_id = p_tenant AND o.id = v_o.id;
  IF v_o.source = 'marketplace' AND v_o.channel_connection_id IS NOT NULL THEN
    IF v_s.route <> 'marketplace' THEN
      PERFORM app.sync_enqueue_order_job(p_tenant, v_o.channel_connection_id, v_o.id, 'fulfillment_update',
                                         'ful:' || pg_catalog.replace(p_shipment::text, '-', ''));
    END IF;
    PERFORM app.sync_enqueue_order_job(p_tenant, v_o.channel_connection_id, v_o.id, 'invoice_fetch',
                                       'inv-fetch:' || pg_catalog.replace(v_o.id::text, '-', ''));
  END IF;
END;
$$;

CREATE FUNCTION app.shipment_set_cancelled(p_tenant uuid, p_shipment uuid)
RETURNS void
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  -- The stored handover sheet still lists this parcel: drop it so the next print is rendered again.
  UPDATE public.pickup_manifests m SET storage_path = NULL FROM public.shipments s
  WHERE s.tenant_id = p_tenant AND s.id = p_shipment AND m.tenant_id = p_tenant AND m.id = s.manifest_id AND m.status = 'draft';
  UPDATE public.shipments SET status = 'cancelled', cancelled_at = pg_catalog.now(), cancel_requested_at = NULL,
    manifest_id = NULL, last_error_code = NULL
  WHERE tenant_id = p_tenant AND id = p_shipment;
  UPDATE public.freight_reconciliation SET status = 'void' WHERE tenant_id = p_tenant AND shipment_id = p_shipment AND status = 'quoted';
$$;

-- Records one event (idempotent by dedupe key) and moves the shipment forward when the event says so.
-- Returns 'duplicate', 'recorded' (history only: late, out of order, or no state change) or 'applied'.
CREATE FUNCTION app.shipment_apply_event(p_tenant uuid, p_shipment uuid, p_event jsonb, p_source text)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_s public.shipments;
  v_new text := p_event->>'status';
  -- A carrier clock running ahead must not block the events that follow.
  v_at timestamptz := least(coalesce((p_event->>'event_at')::timestamptz, pg_catalog.now()), pg_catalog.now());
  v_reason text := pg_catalog.left(nullif(p_event->>'reason_code', ''), 60);
  v_id uuid;
BEGIN
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = p_tenant AND s.id = p_shipment FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'shipment_id';
  END IF;
  INSERT INTO public.tracking_events (tenant_id, shipment_id, event_code, status, event_at, location, description, source, dedupe_key, raw_payload)
  VALUES (p_tenant, p_shipment, coalesce(nullif(p_event->>'event_code', ''), v_new, 'unknown'), v_new, v_at,
          pg_catalog.left(nullif(p_event->>'location', ''), 120), pg_catalog.left(nullif(p_event->>'description', ''), 300),
          p_source, p_event->>'dedupe_key', '{}'::jsonb)
  ON CONFLICT (tenant_id, shipment_id, dedupe_key) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    RETURN 'duplicate';
  END IF;

  IF v_new IS NULL
     OR v_s.status IN ('pending', 'cancelled', 'failed', 'delivered', 'lost', 'rto_received')
     OR v_at < v_s.status_event_at
     OR (v_new = v_s.status AND v_new <> 'ndr')
     OR (v_new = 'created')
     OR (v_new = 'pickup_scheduled' AND v_s.status <> 'created')
     OR (v_new IN ('picked_up', 'cancelled') AND v_s.status NOT IN ('created', 'pickup_scheduled'))
     OR (v_s.status = 'rto_in_transit' AND v_new NOT IN ('rto_delivered', 'lost'))
     OR v_s.status = 'rto_delivered' THEN
    RETURN 'recorded';
  END IF;

  IF v_new = 'cancelled' THEN
    PERFORM app.shipment_set_cancelled(p_tenant, p_shipment);
    UPDATE public.shipments SET status_event_at = v_at WHERE tenant_id = p_tenant AND id = p_shipment;
    RETURN 'applied';
  END IF;

  UPDATE public.shipments s SET
    status = v_new, status_event_at = v_at, last_error_code = NULL,
    -- Collected before the carrier processed the cancellation: the cancellation is moot.
    cancel_requested_at = CASE WHEN v_new = 'pickup_scheduled' THEN s.cancel_requested_at END,
    picked_up_at = CASE WHEN v_new = 'pickup_scheduled' THEN NULL ELSE coalesce(s.picked_up_at, v_at) END,
    delivered_at = CASE WHEN v_new = 'delivered' THEN v_at END
  WHERE s.tenant_id = p_tenant AND s.id = p_shipment;

  IF v_new <> 'pickup_scheduled' THEN
    PERFORM app.shipment_ship_order(p_tenant, p_shipment);
  END IF;
  IF v_new = 'delivered' THEN
    UPDATE public.orders o SET status = 'delivered', delivered_at = v_at
    WHERE o.tenant_id = p_tenant AND o.id = v_s.order_id AND o.status = 'shipped';
  END IF;

  IF v_new = 'ndr' THEN
    INSERT INTO public.ndr_cases (tenant_id, shipment_id, status, reason_code, reason, attempt_count, last_attempt_at, action_deadline_at)
    VALUES (p_tenant, p_shipment, 'open', coalesce(v_reason, 'unspecified'), pg_catalog.left(nullif(p_event->>'description', ''), 300),
            least(greatest(coalesce((p_event->>'attempt')::integer, 1), 1), 100), v_at,
            coalesce((p_event->>'action_deadline_at')::timestamptz, v_at + interval '48 hours'))
    ON CONFLICT (tenant_id, shipment_id) WHERE status IN ('open', 'action_requested', 'action_submitted')
    DO UPDATE SET status = 'open', reason_code = EXCLUDED.reason_code, reason = EXCLUDED.reason,
      attempt_count = least(greatest(EXCLUDED.attempt_count, public.ndr_cases.attempt_count + 1), 100),
      last_attempt_at = EXCLUDED.last_attempt_at, action_deadline_at = EXCLUDED.action_deadline_at, last_error_code = NULL;
  ELSIF v_new IN ('delivered', 'lost') THEN
    UPDATE public.ndr_cases SET status = 'resolved', resolution = v_new, resolved_at = pg_catalog.now()
    WHERE tenant_id = p_tenant AND shipment_id = p_shipment AND status IN ('open', 'action_requested', 'action_submitted');
  ELSIF v_new IN ('rto_in_transit', 'rto_delivered') THEN
    UPDATE public.ndr_cases SET status = 'rto', resolution = 'rto', resolved_at = pg_catalog.now()
    WHERE tenant_id = p_tenant AND shipment_id = p_shipment AND status IN ('open', 'action_requested', 'action_submitted');
  END IF;
  RETURN 'applied';
END;
$$;

-- Applies a worker outcome. Returns NULL, or an error code that makes the job fail.
CREATE FUNCTION app.shipment_apply_job_result(p_tenant uuid, p_shipment uuid, p_job_type text, p_request jsonb, p_out jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_s public.shipments;
  v_awb text := nullif(p_out->>'awb', '');
  v_path text := nullif(p_out->>'label_path', '');
  v_ev jsonb;
BEGIN
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = p_tenant AND s.id = p_shipment FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'shipment_missing';
  END IF;

  IF v_awb IS NOT NULL AND v_s.status = 'pending' THEN
    IF v_awb !~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,59}$' THEN
      RETURN 'invalid_awb';
    END IF;
    IF EXISTS (SELECT 1 FROM public.shipments x WHERE x.tenant_id = p_tenant AND x.awb = v_awb AND x.id <> p_shipment) THEN
      RETURN 'awb_conflict';
    END IF;
    UPDATE public.shipments s SET awb = v_awb, status = 'created', booked_at = pg_catalog.now(), last_error_code = NULL,
      carrier = coalesce(pg_catalog.left(nullif(p_out->>'carrier', ''), 80), s.carrier),
      courier_reference = pg_catalog.left(nullif(p_out->>'courier_reference', ''), 120),
      estimated_delivery_at = coalesce((p_out->>'estimated_delivery_at')::timestamptz, s.estimated_delivery_at)
    WHERE s.tenant_id = p_tenant AND s.id = p_shipment;
    IF jsonb_typeof(p_out->'child_awbs') = 'array' THEN
      UPDATE public.shipment_boxes b SET child_awb = c.awb
      FROM jsonb_array_elements_text(p_out->'child_awbs') WITH ORDINALITY AS c(awb, n)
      WHERE b.tenant_id = p_tenant AND b.shipment_id = p_shipment AND b.box_number = c.n
        AND c.awb ~ '^[A-Za-z0-9][A-Za-z0-9._-]{3,59}$';
    END IF;
    PERFORM app.shipment_apply_event(p_tenant, p_shipment,
      jsonb_build_object('status', 'created', 'event_code', 'created', 'dedupe_key', 'system:created'), 'system');
  ELSIF p_job_type = 'shipment_create' AND v_s.status = 'pending' THEN
    RETURN 'invalid_awb';
  END IF;

  IF p_job_type = 'shipment_create' AND v_s.status = 'pending' THEN
    -- The AWB exists at the carrier now; losing it to a label problem would strand the parcel.
    BEGIN
      PERFORM app.courier_enqueue_job(p_tenant, v_s.courier_connection_id, NULL, p_shipment, 'label_fetch',
                                      'lbl:' || pg_catalog.replace(p_shipment::text, '-', ''), '{}'::jsonb);
    EXCEPTION WHEN SQLSTATE 'OM060' THEN
      UPDATE public.shipments SET last_error_code = 'label_pending' WHERE tenant_id = p_tenant AND id = p_shipment;
    END;
  ELSIF p_job_type = 'label_fetch' THEN
    IF v_path IS NULL OR v_path NOT LIKE p_tenant::text || '/labels/' || p_shipment::text || '/%' OR v_path ~ '\.\.' THEN
      RETURN 'invalid_label_path';
    END IF;
    IF v_s.status = 'pending' AND v_awb IS NULL THEN
      RETURN 'invalid_awb';
    END IF;
    IF v_s.status IN ('cancelled', 'failed') THEN
      RETURN 'shipment_closed';
    END IF;
    UPDATE public.shipments SET label_storage_path = v_path, last_error_code = NULL WHERE tenant_id = p_tenant AND id = p_shipment;
  ELSIF p_job_type = 'shipment_cancel' THEN
    IF v_s.status IN ('created', 'pickup_scheduled') THEN
      PERFORM app.courier_cancel_jobs(p_tenant, p_shipment, NULL);
      PERFORM app.shipment_set_cancelled(p_tenant, p_shipment);
    END IF;
  ELSIF p_job_type = 'pickup_schedule' THEN
    UPDATE public.shipments SET pickup_reference = pg_catalog.left(nullif(p_out->>'pickup_reference', ''), 120),
      pickup_at = coalesce((p_out->>'pickup_at')::timestamptz, (p_request->>'pickup_at')::timestamptz)
    WHERE tenant_id = p_tenant AND id = p_shipment;
    PERFORM app.shipment_apply_event(p_tenant, p_shipment,
      jsonb_build_object('status', 'pickup_scheduled', 'event_code', 'pickup_scheduled', 'dedupe_key', 'system:pickup'), 'system');
  ELSIF p_job_type = 'ndr_submit' THEN
    UPDATE public.ndr_cases SET status = 'action_submitted', last_error_code = NULL
    WHERE tenant_id = p_tenant AND id = (p_request->>'ndr_case_id')::uuid AND status = 'action_requested';
  ELSIF p_job_type = 'tracking_poll' THEN
    UPDATE public.shipments SET last_polled_at = pg_catalog.now() WHERE tenant_id = p_tenant AND id = p_shipment;
  END IF;

  IF p_job_type IN ('tracking_poll', 'ndr_submit') AND jsonb_typeof(p_out->'events') = 'array' THEN
    FOR v_ev IN SELECT e FROM jsonb_array_elements(p_out->'events') e ORDER BY e->>'event_at' LIMIT 100 LOOP
      PERFORM app.shipment_apply_event(p_tenant, p_shipment, v_ev, CASE WHEN v_s.sandbox THEN 'sandbox' ELSE 'poll' END);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

-- A job gave up: leave the shipment in a state the user can act on.
CREATE FUNCTION app.shipment_apply_job_failure(p_tenant uuid, p_shipment uuid, p_job_type text, p_request jsonb, p_code text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_s public.shipments;
BEGIN
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = p_tenant AND s.id = p_shipment FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE public.shipments s SET last_error_code = p_code,
    status = CASE WHEN s.status = 'pending' AND p_job_type IN ('shipment_create', 'label_fetch') THEN 'failed' ELSE s.status END,
    cancel_requested_at = CASE WHEN p_job_type = 'shipment_cancel' THEN NULL ELSE s.cancel_requested_at END,
    last_polled_at = CASE WHEN p_job_type = 'tracking_poll' THEN pg_catalog.now() ELSE s.last_polled_at END
  WHERE s.tenant_id = p_tenant AND s.id = p_shipment;
  IF v_s.status = 'pending' THEN
    UPDATE public.freight_reconciliation SET status = 'void' WHERE tenant_id = p_tenant AND shipment_id = p_shipment;
  END IF;
  IF p_job_type = 'ndr_submit' THEN
    UPDATE public.ndr_cases SET status = 'open', last_error_code = p_code
    WHERE tenant_id = p_tenant AND id = (p_request->>'ndr_case_id')::uuid AND status = 'action_requested';
  END IF;
END;
$$;

-- Everything a carrier needs for one shipment. Worker only; no cost, margin or internal notes.
CREATE FUNCTION app.shipment_job_payload(p_tenant uuid, p_shipment uuid, p_request jsonb)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'id', s.id, 'route', s.route, 'status', s.status, 'awb', s.awb, 'carrier', s.carrier, 'provider', s.provider,
    'service_code', s.service_code, 'service_name', s.service_name, 'label_format', s.label_format,
    'payment_mode', s.payment_mode, 'cod_amount', s.cod_amount::text, 'currency', s.currency,
    'billable_weight_kg', s.billable_weight_kg::text, 'pickup_at', coalesce(p_request->>'pickup_at', s.pickup_at::text),
    'eway_bill_number', s.eway_bill_number, 'estimated_delivery_at', s.estimated_delivery_at,
    'order', jsonb_build_object('number', coalesce(o.order_number, o.external_order_id), 'external_order_id', o.external_order_id),
    'ship_to', jsonb_build_object('name', o.customer_name, 'phone', o.customer_phone, 'address', o.shipping_address),
    'ship_from', jsonb_build_object('name', t.name, 'location', w.name, 'address', w.address),
    'boxes', (SELECT coalesce(jsonb_agg(jsonb_build_object('number', b.box_number, 'weight_kg', b.weight_kg::text,
        'length_cm', b.length_cm::text, 'width_cm', b.width_cm::text, 'height_cm', b.height_cm::text, 'child_awb', b.child_awb)
        ORDER BY b.box_number), '[]'::jsonb)
      FROM public.shipment_boxes b WHERE b.tenant_id = s.tenant_id AND b.shipment_id = s.id),
    'ndr', (SELECT jsonb_build_object('id', n.id, 'action', n.action, 'payload', n.action_payload)
      FROM public.ndr_cases n WHERE n.tenant_id = s.tenant_id AND n.shipment_id = s.id AND n.id = (p_request->>'ndr_case_id')::uuid))
  FROM public.shipments s
  JOIN public.tenants t ON t.id = s.tenant_id
  LEFT JOIN public.orders o ON o.tenant_id = s.tenant_id AND o.id = s.order_id
  LEFT JOIN public.warehouses w ON w.tenant_id = s.tenant_id AND w.id = s.warehouse_id
  WHERE s.tenant_id = p_tenant AND s.id = p_shipment;
$$;

-- Verified webhook events for one connection. Unknown AWBs are counted, never guessed across tenants.
CREATE FUNCTION app.shipment_ingest_events(p_tenant uuid, p_connection uuid, p_events jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ev jsonb;
  v_shipment uuid;
  v_res text;
  v_applied integer := 0;
  v_recorded integer := 0;
  v_duplicate integer := 0;
  v_unmatched integer := 0;
BEGIN
  -- Ordered by AWB so two deliveries with overlapping shipments lock them in the same order.
  FOR v_ev IN SELECT e FROM jsonb_array_elements(p_events) e ORDER BY e->>'awb', e->>'event_at' LOOP
    SELECT s.id INTO v_shipment FROM public.shipments s
    WHERE s.tenant_id = p_tenant AND s.courier_connection_id = p_connection AND s.awb = v_ev->>'awb';
    IF v_shipment IS NULL THEN
      SELECT b.shipment_id INTO v_shipment FROM public.shipment_boxes b
      JOIN public.shipments s ON s.tenant_id = b.tenant_id AND s.id = b.shipment_id AND s.courier_connection_id = p_connection
      WHERE b.tenant_id = p_tenant AND b.child_awb = v_ev->>'awb' LIMIT 1;
      IF v_shipment IS NULL THEN
        v_unmatched := v_unmatched + 1;
        CONTINUE;
      END IF;
      -- A carton scan is history for the shipment, not its overall state.
      v_ev := v_ev - 'status';
    END IF;
    v_res := app.shipment_apply_event(p_tenant, v_shipment, v_ev, 'webhook');
    v_applied := v_applied + (v_res = 'applied')::integer;
    v_recorded := v_recorded + (v_res = 'recorded')::integer;
    v_duplicate := v_duplicate + (v_res = 'duplicate')::integer;
  END LOOP;
  RETURN jsonb_build_object('applied', v_applied, 'recorded', v_recorded, 'duplicate', v_duplicate, 'unmatched', v_unmatched);
END;
$$;

-- ===========================================================================
-- Tenant RPCs (owner ledger_writer, EXECUTE app_runtime)
-- ===========================================================================
CREATE FUNCTION app.rpc_order_shipping_mode_set(p_order_id uuid, p_mode text, p_expected_updated_at timestamptz)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_o record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_mode IS NULL OR p_mode NOT IN ('self_ship', 'marketplace_managed') THEN
    RAISE EXCEPTION 'invalid shipping mode' USING ERRCODE = '22023', DETAIL = 'mode';
  END IF;
  SELECT o.* INTO v_o FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = p_order_id AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  IF p_expected_updated_at IS NULL
     OR pg_catalog.date_trunc('milliseconds', v_o.updated_at) <> pg_catalog.date_trunc('milliseconds', p_expected_updated_at) THEN
    RAISE EXCEPTION 'order changed since it was loaded' USING ERRCODE = 'OM041';
  END IF;
  IF v_o.source <> 'marketplace' OR v_o.channel IN ('flipkart', 'meesho') THEN
    RAISE EXCEPTION 'shipping route is fixed for this channel' USING ERRCODE = 'OM062', DETAIL = 'route_fixed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.order_id = v_o.id AND s.status NOT IN ('cancelled', 'failed')) THEN
    RAISE EXCEPTION 'order already has a shipment' USING ERRCODE = 'OM063', DETAIL = 'order_id';
  END IF;
  UPDATE public.orders SET shipping_mode = p_mode WHERE tenant_id = v_tenant AND id = v_o.id;
  RETURN app.order_shipping_route(v_o.source, v_o.channel, v_o.shipping_mode);
END;
$$;

-- Books one shipment for an order. Weights, COD amount, destination and shipping route are derived
-- here; the caller supplies cartons, service and the server-side rate quote.
CREATE FUNCTION app.rpc_shipment_create(p jsonb, p_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_route text := p->>'route';
  -- The quote is recomputed by the server on a retry; it must not turn a replay into a conflict.
  v_request jsonb := p - ARRAY['quoted_freight', 'quoted_currency', 'estimated_delivery_at', 'carrier', 'service_name'];
  v_prior jsonb;
  v_conn record;
  v_o public.orders;
  v_mode text;
  v_id uuid := gen_random_uuid();
  v_awb text;
  v_status text := 'pending';
  v_sandbox boolean := false;
  v_channel uuid;
  v_provider text;
  v_carrier text;
  v_divisor numeric := 5000;
  v_unit text := 'cm3_per_kg';
  v_box jsonb;
  v_item jsonb;
  v_n integer := 0;
  v_w numeric; v_l numeric; v_wd numeric; v_h numeric; v_vol numeric;
  v_dead numeric := 0; v_volume numeric := 0; v_bill numeric := 0;
  v_cod numeric := 0;
  v_freight numeric := app.json_decimal_opt(p->'quoted_freight', 'quoted_freight');
  v_currency text;
  v_job uuid;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF v_route IS NULL OR v_route NOT IN ('courier', 'manual', 'marketplace') THEN
    RAISE EXCEPTION 'invalid shipping route' USING ERRCODE = '22023', DETAIL = 'route';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'shipment_create', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;

  -- Foreign / unknown connections are refused before the order is locked.
  SELECT NULL::uuid AS id, NULL::text AS provider, NULL::text AS profile, NULL::boolean AS sandbox INTO v_conn;
  IF nullif(p->>'courier_connection_id', '') IS NOT NULL THEN
    SELECT c.id, c.provider, c.profile, c.sandbox, c.status, c.volumetric_divisor, c.volumetric_unit INTO v_conn
    FROM public.courier_connections c WHERE c.tenant_id = v_tenant AND c.id = (p->>'courier_connection_id')::uuid;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'courier connection not found' USING ERRCODE = 'OM002', DETAIL = 'courier_connection_id';
    END IF;
    IF v_conn.status NOT IN ('connected', 'sandbox') THEN
      RAISE EXCEPTION 'courier is not connected' USING ERRCODE = 'OM060', DETAIL = 'connection_inactive';
    END IF;
    IF v_route = 'marketplace' OR (v_route = 'manual') <> (v_conn.provider = 'manual_transport') THEN
      RAISE EXCEPTION 'courier does not match the shipping route' USING ERRCODE = 'OM060', DETAIL = 'connection_route';
    END IF;
    v_divisor := v_conn.volumetric_divisor;
    v_unit := v_conn.volumetric_unit;
  ELSIF v_route = 'courier' THEN
    RAISE EXCEPTION 'courier connection required' USING ERRCODE = '22023', DETAIL = 'courier_connection_id';
  END IF;

  SELECT o.* INTO v_o FROM public.orders o
  WHERE o.tenant_id = v_tenant AND o.id = (p->>'order_id')::uuid AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  v_mode := app.order_shipping_route(v_o.source, v_o.channel, v_o.shipping_mode);
  IF (v_mode = 'marketplace_managed') <> (v_route = 'marketplace') THEN
    RAISE EXCEPTION 'wrong shipping route for this order' USING ERRCODE = 'OM062', DETAIL = v_mode;
  END IF;
  IF EXISTS (SELECT 1 FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.order_id = v_o.id AND s.status NOT IN ('cancelled', 'failed')) THEN
    RAISE EXCEPTION 'order already has a shipment' USING ERRCODE = 'OM063', DETAIL = 'order_id';
  END IF;
  IF v_o.status NOT IN ('confirmed', 'packed') THEN
    RAISE EXCEPTION 'order is not ready to ship' USING ERRCODE = 'OM061', DETAIL = 'order_status';
  END IF;
  IF v_o.stock_short THEN
    RAISE EXCEPTION 'order is short of stock' USING ERRCODE = 'OM061', DETAIL = 'stock_short';
  END IF;
  IF v_o.warehouse_id IS NULL THEN
    RAISE EXCEPTION 'order has no fulfilment location' USING ERRCODE = 'OM061', DETAIL = 'warehouse_missing';
  END IF;
  IF v_route = 'courier' AND (nullif(v_o.shipping_address->>'postal_code', '') IS NULL
                              OR nullif(v_o.shipping_address->>'country_code', '') IS NULL) THEN
    RAISE EXCEPTION 'order address is incomplete' USING ERRCODE = 'OM061', DETAIL = 'address_incomplete';
  END IF;

  IF v_route = 'courier' THEN
    v_provider := v_conn.provider;
    v_sandbox := v_conn.sandbox;
    v_carrier := pg_catalog.left(coalesce(nullif(p->>'carrier', ''), v_conn.provider), 80);
    IF v_freight IS NULL THEN
      RAISE EXCEPTION 'rate quote required' USING ERRCODE = '22023', DETAIL = 'quoted_freight';
    END IF;
  ELSIF v_route = 'manual' THEN
    v_provider := 'manual_transport';
    v_status := 'created';
    IF v_freight IS NOT NULL AND coalesce(app.current_role(), '') NOT IN ('tenant_admin', 'operations_manager') THEN
      RAISE EXCEPTION 'freight cost is restricted' USING ERRCODE = '42501';
    END IF;
    v_carrier := nullif(pg_catalog.btrim(p->>'transporter_name'), '');
    IF v_carrier IS NULL THEN
      RAISE EXCEPTION 'transporter name required' USING ERRCODE = '22023', DETAIL = 'transporter_name';
    END IF;
    -- Random, so manual tracking links cannot be walked.
    v_awb := 'MT' || upper(pg_catalog.substr(pg_catalog.replace(gen_random_uuid()::text, '-', ''), 1, 12));
  ELSE
    v_provider := v_o.channel;
    v_carrier := pg_catalog.left(coalesce(v_o.carrier, v_o.channel), 80);
    SELECT c.id, c.sandbox INTO v_channel, v_sandbox FROM public.channel_connections c
    WHERE c.tenant_id = v_tenant AND c.id = v_o.channel_connection_id AND c.status IN ('connected', 'sandbox');
    IF v_channel IS NULL THEN
      RAISE EXCEPTION 'channel is not connected' USING ERRCODE = 'OM060', DETAIL = 'connection_inactive';
    END IF;
  END IF;

  IF v_o.payment_type = 'cod' AND v_o.payment_status <> 'paid' THEN
    v_cod := greatest(v_o.grand_total - coalesce((SELECT sum(y.amount) FROM public.payments y
      LEFT JOIN public.invoices i ON i.tenant_id = y.tenant_id AND i.id = y.invoice_id
      WHERE y.tenant_id = v_tenant AND coalesce(y.order_id, i.order_id) = v_o.id AND y.status = 'completed' AND y.currency = v_o.currency), 0), 0);
  END IF;
  v_currency := coalesce(nullif(p->>'quoted_currency', ''), v_o.currency);

  INSERT INTO public.shipments (
    id, tenant_id, order_id, awb, carrier, status, route, sandbox, provider, profile, courier_connection_id, channel_connection_id,
    warehouse_id, service_code, service_name, label_format, payment_mode, cod_amount, currency, volumetric_divisor, volumetric_unit,
    dest_city, dest_region, dest_postal_code, dest_country, estimated_delivery_at, transporter_name, vehicle_number, lr_number,
    eway_bill_number, eway_bill_valid_until, booked_at, status_event_at, created_by)
  VALUES (
    v_id, v_tenant, v_o.id, v_awb, v_carrier, v_status, v_route, v_sandbox, v_provider,
    CASE WHEN v_route <> 'marketplace' THEN coalesce(v_conn.profile, 'b2b_surface') END,
    v_conn.id, v_channel, v_o.warehouse_id, nullif(p->>'service_code', ''), nullif(p->>'service_name', ''),
    coalesce(nullif(p->>'label_format', ''), 'thermal_4x6'), v_o.payment_type, v_cod, v_o.currency, v_divisor, v_unit,
    pg_catalog.left(v_o.shipping_address->>'city', 120), pg_catalog.left(v_o.shipping_address->>'region', 80),
    pg_catalog.left(v_o.shipping_address->>'postal_code', 20), pg_catalog.left(v_o.shipping_address->>'country_code', 2),
    (p->>'estimated_delivery_at')::timestamptz,
    CASE WHEN v_route = 'manual' THEN v_carrier END, nullif(p->>'vehicle_number', ''), nullif(p->>'lr_number', ''),
    nullif(p->>'eway_bill_number', ''), (p->>'eway_bill_valid_until')::timestamptz,
    CASE WHEN v_awb IS NOT NULL THEN pg_catalog.now() END, NULL, app.current_app_user_id());

  IF jsonb_typeof(p->'boxes') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'boxes') > 100
     OR (v_route <> 'marketplace' AND jsonb_array_length(p->'boxes') = 0) THEN
    RAISE EXCEPTION 'cartons required' USING ERRCODE = '22023', DETAIL = 'boxes';
  END IF;
  FOR v_box IN SELECT b FROM jsonb_array_elements(p->'boxes') WITH ORDINALITY AS x(b, n) ORDER BY n LOOP
    v_n := v_n + 1;
    v_w := app.json_decimal(v_box->'weight_kg', 'boxes');
    v_l := app.json_decimal(v_box->'length_cm', 'boxes');
    v_wd := app.json_decimal(v_box->'width_cm', 'boxes');
    v_h := app.json_decimal(v_box->'height_cm', 'boxes');
    IF v_w <= 0 OR v_l <= 0 OR v_wd <= 0 OR v_h <= 0 OR v_w > 10000 OR greatest(v_l, v_wd, v_h) > 2000 THEN
      RAISE EXCEPTION 'invalid carton' USING ERRCODE = '22023', DETAIL = 'boxes';
    END IF;
    v_vol := app.courier_volumetric_kg(v_l, v_wd, v_h, v_divisor, v_unit);
    INSERT INTO public.shipment_boxes (tenant_id, shipment_id, box_number, weight_kg, length_cm, width_cm, height_cm,
                                       volumetric_weight_kg, billable_weight_kg, contents)
    VALUES (v_tenant, v_id, v_n, v_w, v_l, v_wd, v_h, v_vol, greatest(v_w, v_vol), coalesce(v_box->'contents', '[]'::jsonb));
    v_dead := v_dead + v_w;
    v_volume := v_volume + v_vol;
    v_bill := v_bill + greatest(v_w, v_vol);
  END LOOP;
  -- Packing list: every line belongs to this order and no line is packed more than once over.
  FOR v_item IN
    SELECT jsonb_build_object('id', c->>'order_item_id', 'qty', sum(app.json_decimal(c->'quantity', 'contents')))
    FROM public.shipment_boxes b CROSS JOIN LATERAL jsonb_array_elements(b.contents) c
    WHERE b.tenant_id = v_tenant AND b.shipment_id = v_id GROUP BY c->>'order_item_id'
  LOOP
    IF NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id
                   AND i.id::text = v_item->>'id' AND (v_item->>'qty')::numeric BETWEEN 0.0001 AND i.quantity) THEN
      RAISE EXCEPTION 'carton contents do not match the order' USING ERRCODE = '22023', DETAIL = 'contents';
    END IF;
  END LOOP;
  UPDATE public.shipments SET box_count = v_n, dead_weight_kg = v_dead, volumetric_weight_kg = v_volume, billable_weight_kg = v_bill
  WHERE tenant_id = v_tenant AND id = v_id;

  IF v_route <> 'marketplace' THEN
    INSERT INTO public.freight_reconciliation (tenant_id, shipment_id, expected_amount, currency, quoted_weight_kg, cod_expected_amount, status)
    VALUES (v_tenant, v_id, v_freight, v_currency, v_bill, v_cod, 'quoted');
  END IF;

  IF v_route = 'courier' THEN
    v_job := app.courier_enqueue_job(v_tenant, v_conn.id, NULL, v_id, 'shipment_create',
                                     'shp:' || pg_catalog.replace(v_id::text, '-', ''), '{}'::jsonb);
  ELSIF v_route = 'marketplace' THEN
    v_job := app.courier_enqueue_job(v_tenant, NULL, v_channel, v_id, 'label_fetch',
                                     'lbl:' || pg_catalog.replace(v_id::text, '-', ''), '{}'::jsonb);
  ELSE
    PERFORM app.shipment_apply_event(v_tenant, v_id,
      jsonb_build_object('status', 'created', 'event_code', 'created', 'dedupe_key', 'system:created'), 'system');
  END IF;
  v_result := jsonb_build_object('shipment_id', v_id, 'status', v_status, 'awb', v_awb, 'job_id', v_job, 'billable_weight_kg', v_bill::text);
  PERFORM app.doc_commit(v_tenant, 'shipment_create', p_idempotency_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_shipment_cancel(p_shipment_id uuid, p_expected_updated_at timestamptz, p_reason text, p_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('shipment_id', p_shipment_id, 'reason', p_reason);
  v_prior jsonb;
  v_s public.shipments;
  v_status text := 'cancelled';
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF nullif(pg_catalog.btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'shipment_cancel', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'shipment_id';
  END IF;
  IF p_expected_updated_at IS NULL
     OR pg_catalog.date_trunc('milliseconds', v_s.updated_at) <> pg_catalog.date_trunc('milliseconds', p_expected_updated_at) THEN
    RAISE EXCEPTION 'shipment changed since it was loaded' USING ERRCODE = 'OM041';
  END IF;
  IF v_s.status NOT IN ('pending', 'created', 'pickup_scheduled') THEN
    RAISE EXCEPTION 'shipment was already picked up or closed' USING ERRCODE = 'OM061', DETAIL = v_s.status;
  END IF;
  IF v_s.cancel_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'cancellation already requested' USING ERRCODE = 'OM061', DETAIL = 'cancel_pending';
  END IF;
  UPDATE public.shipments SET cancel_reason = pg_catalog.left(pg_catalog.btrim(p_reason), 300) WHERE tenant_id = v_tenant AND id = v_s.id;
  IF v_s.status = 'pending' OR v_s.route <> 'courier' THEN
    -- A booking in progress may already exist at the carrier: wait for its result.
    IF app.courier_cancel_jobs(v_tenant, v_s.id, 'shipment_create') THEN
      RAISE EXCEPTION 'booking in progress' USING ERRCODE = 'OM061', DETAIL = 'booking_in_progress';
    END IF;
    PERFORM app.shipment_set_cancelled(v_tenant, v_s.id);
  ELSE
    v_status := 'cancel_requested';
    UPDATE public.pickup_manifests SET storage_path = NULL WHERE tenant_id = v_tenant AND id = v_s.manifest_id AND status = 'draft';
    UPDATE public.shipments SET cancel_requested_at = pg_catalog.now(), manifest_id = NULL WHERE tenant_id = v_tenant AND id = v_s.id;
    PERFORM app.courier_enqueue_job(v_tenant, v_s.courier_connection_id, NULL, v_s.id, 'shipment_cancel',
                                    'cxl:' || p_idempotency_key, '{}'::jsonb);
  END IF;
  v_result := jsonb_build_object('shipment_id', v_s.id, 'status', v_status, 'previous_status', v_s.status);
  PERFORM app.doc_commit(v_tenant, 'shipment_cancel', p_idempotency_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_pickup_schedule(p_shipment_ids uuid[], p_pickup_at timestamptz, p_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('shipment_ids', p_shipment_ids, 'pickup_at', p_pickup_at);
  v_prior jsonb;
  v_s public.shipments;
  v_n integer := 0;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF p_shipment_ids IS NULL OR cardinality(p_shipment_ids) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'select 1 to 100 shipments' USING ERRCODE = '22023', DETAIL = 'shipment_ids';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'pickup_schedule', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  IF p_pickup_at IS NULL OR p_pickup_at NOT BETWEEN pg_catalog.now() - interval '1 hour' AND pg_catalog.now() + interval '30 days' THEN
    RAISE EXCEPTION 'pickup time out of range' USING ERRCODE = '22023', DETAIL = 'pickup_at';
  END IF;
  FOR v_s IN SELECT s.* FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.id = ANY (p_shipment_ids) ORDER BY s.id FOR UPDATE LOOP
    v_n := v_n + 1;
    IF v_s.route = 'marketplace' THEN
      RAISE EXCEPTION 'the marketplace collects this shipment' USING ERRCODE = 'OM062', DETAIL = 'marketplace_managed';
    END IF;
    IF v_s.status <> 'created' OR v_s.cancel_requested_at IS NOT NULL THEN
      RAISE EXCEPTION 'shipment is not awaiting pickup' USING ERRCODE = 'OM061',
        DETAIL = CASE WHEN v_s.cancel_requested_at IS NOT NULL THEN 'cancel_pending' ELSE v_s.status END;
    END IF;
    IF v_s.route = 'courier' THEN
      PERFORM app.courier_enqueue_job(v_tenant, v_s.courier_connection_id, NULL, v_s.id, 'pickup_schedule',
        'pkp:' || pg_catalog.md5(p_idempotency_key || v_s.id::text), jsonb_build_object('pickup_at', p_pickup_at));
    ELSE
      UPDATE public.shipments SET pickup_at = p_pickup_at WHERE tenant_id = v_tenant AND id = v_s.id;
      PERFORM app.shipment_apply_event(v_tenant, v_s.id,
        jsonb_build_object('status', 'pickup_scheduled', 'event_code', 'pickup_scheduled', 'dedupe_key', 'system:pickup'), 'manual');
    END IF;
  END LOOP;
  IF v_n <> (SELECT count(DISTINCT x) FROM pg_catalog.unnest(p_shipment_ids) x) THEN
    RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'shipment_ids';
  END IF;
  v_result := jsonb_build_object('count', v_n, 'pickup_at', p_pickup_at);
  PERFORM app.doc_commit(v_tenant, 'pickup_schedule', p_idempotency_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_manifest_create(p_shipment_ids uuid[], p_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('shipment_ids', p_shipment_ids);
  v_prior jsonb;
  v_s public.shipments;
  v_first public.shipments;
  v_n integer := 0;
  v_id uuid := gen_random_uuid();
  v_number text;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF p_shipment_ids IS NULL OR cardinality(p_shipment_ids) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'select 1 to 200 shipments' USING ERRCODE = '22023', DETAIL = 'shipment_ids';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'manifest_create', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  FOR v_s IN SELECT s.* FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.id = ANY (p_shipment_ids) ORDER BY s.id FOR UPDATE LOOP
    v_n := v_n + 1;
    IF v_s.status NOT IN ('created', 'pickup_scheduled') OR v_s.cancel_requested_at IS NOT NULL OR v_s.manifest_id IS NOT NULL THEN
      RAISE EXCEPTION 'shipment cannot join a manifest' USING ERRCODE = 'OM061',
        DETAIL = CASE WHEN v_s.manifest_id IS NOT NULL THEN 'on_manifest' WHEN v_s.cancel_requested_at IS NOT NULL THEN 'cancel_pending' ELSE v_s.status END;
    END IF;
    IF v_n = 1 THEN
      v_first := v_s;
    ELSIF v_s.provider <> v_first.provider OR v_s.warehouse_id IS DISTINCT FROM v_first.warehouse_id
       OR v_s.courier_connection_id IS DISTINCT FROM v_first.courier_connection_id OR v_s.carrier IS DISTINCT FROM v_first.carrier THEN
      RAISE EXCEPTION 'one manifest covers one carrier account and location' USING ERRCODE = 'OM061', DETAIL = 'mixed_carriers';
    END IF;
  END LOOP;
  IF v_n <> (SELECT count(DISTINCT x) FROM pg_catalog.unnest(p_shipment_ids) x) THEN
    RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'shipment_ids';
  END IF;
  v_number := app.doc_next_number(v_tenant, 'manifest');
  INSERT INTO public.pickup_manifests (id, tenant_id, manifest_number, courier_connection_id, provider, carrier, warehouse_id, created_by)
  VALUES (v_id, v_tenant, v_number, v_first.courier_connection_id, v_first.provider, v_first.carrier, v_first.warehouse_id, app.current_app_user_id());
  UPDATE public.shipments SET manifest_id = v_id WHERE tenant_id = v_tenant AND id = ANY (p_shipment_ids);
  v_result := jsonb_build_object('manifest_id', v_id, 'manifest_number', v_number, 'count', v_n);
  PERFORM app.doc_commit(v_tenant, 'manifest_create', p_idempotency_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- The driver took the parcels: every shipment is picked up and its order ships, all or nothing.
CREATE FUNCTION app.rpc_manifest_handover(p_manifest_id uuid, p_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('manifest_id', p_manifest_id);
  v_prior jsonb;
  v_m public.pickup_manifests;
  v_s record;
  v_n integer := 0;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  v_prior := app.doc_begin(v_tenant, 'manifest_handover', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT m.* INTO v_m FROM public.pickup_manifests m WHERE m.tenant_id = v_tenant AND m.id = p_manifest_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'manifest not found' USING ERRCODE = 'OM002', DETAIL = 'manifest_id';
  END IF;
  IF v_m.status <> 'draft' THEN
    RAISE EXCEPTION 'manifest already handed over' USING ERRCODE = 'OM061', DETAIL = 'handed_over';
  END IF;
  FOR v_s IN SELECT s.id FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.manifest_id = v_m.id ORDER BY s.id LOOP
    -- 'recorded' is fine here: the carrier's own scan may have arrived first.
    PERFORM app.shipment_apply_event(v_tenant, v_s.id, jsonb_build_object('status', 'picked_up', 'event_code', 'handed_over',
      'dedupe_key', 'manifest:' || v_m.id::text), 'manual');
    v_n := v_n + 1;
  END LOOP;
  IF v_n = 0 THEN
    RAISE EXCEPTION 'manifest is empty' USING ERRCODE = 'OM061', DETAIL = 'manifest_empty';
  END IF;
  UPDATE public.pickup_manifests SET status = 'handed_over', handed_over_at = pg_catalog.now() WHERE tenant_id = v_tenant AND id = v_m.id;
  v_result := jsonb_build_object('manifest_id', v_m.id, 'manifest_number', v_m.manifest_number, 'count', v_n);
  PERFORM app.doc_commit(v_tenant, 'manifest_handover', p_idempotency_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- Where the rendered PDF was stored (the CHECK keeps it under the tenant's prefix).
CREATE FUNCTION app.rpc_manifest_document_set(p_manifest_id uuid, p_path text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  UPDATE public.pickup_manifests SET storage_path = p_path WHERE tenant_id = v_tenant AND id = p_manifest_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'manifest not found' USING ERRCODE = 'OM002', DETAIL = 'manifest_id';
  END IF;
END;
$$;

-- Ask the worker for a fresh label or tracking status.
CREATE FUNCTION app.rpc_shipment_sync(p_shipment_id uuid, p_job_type text, p_idempotency_key text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_s public.shipments;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF p_job_type IS NULL OR p_job_type NOT IN ('label_fetch', 'tracking_poll') THEN
    RAISE EXCEPTION 'invalid job type' USING ERRCODE = '22023', DETAIL = 'job_type';
  END IF;
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'shipment_id';
  END IF;
  IF v_s.route = 'manual' OR (v_s.route = 'marketplace' AND p_job_type = 'tracking_poll') THEN
    RAISE EXCEPTION 'nothing to fetch for this shipment' USING ERRCODE = 'OM061', DETAIL = 'not_syncable';
  END IF;
  IF v_s.status IN ('pending', 'cancelled', 'failed') THEN
    RAISE EXCEPTION 'shipment is not booked' USING ERRCODE = 'OM061', DETAIL = v_s.status;
  END IF;
  RETURN app.courier_enqueue_job(v_tenant, v_s.courier_connection_id, v_s.channel_connection_id, v_s.id, p_job_type,
                                 'syn:' || p_idempotency_key, '{}'::jsonb);
END;
$$;

-- Status entry by hand: sandbox simulator steps, and local transport that has no carrier feed.
-- Live carrier shipments only move on signed webhooks or polls.
CREATE FUNCTION app.rpc_shipment_record_event(p_shipment_id uuid, p_status text, p_location text, p_reason_code text, p_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('shipment_id', p_shipment_id, 'status', p_status, 'location', p_location, 'reason', p_reason_code);
  v_prior jsonb;
  v_s public.shipments;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF p_status IS NULL OR p_status NOT IN ('picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'ndr', 'rto_in_transit', 'rto_delivered') THEN
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023', DETAIL = 'status';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'shipment_event', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'shipment_id';
  END IF;
  IF NOT v_s.sandbox AND v_s.route <> 'manual' THEN
    RAISE EXCEPTION 'live shipments are updated by the carrier' USING ERRCODE = 'OM061', DETAIL = 'live_shipment';
  END IF;
  -- Confirming a return, or closing an open delivery case, is the NDR desk's decision (rpc_ndr_action).
  IF p_status = 'rto_in_transit' OR (p_status IN ('delivered', 'rto_delivered') AND EXISTS (
       SELECT 1 FROM public.ndr_cases n WHERE n.tenant_id = v_tenant AND n.shipment_id = v_s.id
         AND n.status IN ('open', 'action_requested', 'action_submitted'))) THEN
    PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  END IF;
  IF app.shipment_apply_event(v_tenant, v_s.id, jsonb_build_object('status', p_status, 'event_code', p_status, 'location', p_location,
       'reason_code', p_reason_code, 'dedupe_key', 'user:' || p_idempotency_key),
       CASE WHEN v_s.sandbox THEN 'sandbox' ELSE 'manual' END) <> 'applied' THEN
    RAISE EXCEPTION 'shipment cannot move to that status' USING ERRCODE = 'OM061', DETAIL = v_s.status;
  END IF;
  v_result := jsonb_build_object('shipment_id', v_s.id, 'previous_status', v_s.status, 'status', p_status, 'sandbox', v_s.sandbox);
  PERFORM app.doc_commit(v_tenant, 'shipment_event', p_idempotency_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_ndr_action(p_case_id uuid, p_action text, p_payload jsonb, p_expected_updated_at timestamptz, p_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_request jsonb := jsonb_build_object('case_id', p_case_id, 'action', p_action, 'payload', v_payload);
  v_prior jsonb;
  v_shipment uuid;
  v_s public.shipments;
  v_c public.ndr_cases;
  v_status text;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_action IS NULL OR p_action NOT IN ('reattempt', 'update_contact', 'confirm_rto') THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023', DETAIL = 'action';
  END IF;
  IF p_action = 'update_contact' AND nullif(v_payload->>'phone', '') IS NULL AND nullif(v_payload->>'address_line', '') IS NULL THEN
    RAISE EXCEPTION 'new phone or address required' USING ERRCODE = '22023', DETAIL = 'phone';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'ndr_action', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT n.shipment_id INTO v_shipment FROM public.ndr_cases n WHERE n.tenant_id = v_tenant AND n.id = p_case_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'delivery case not found' USING ERRCODE = 'OM002', DETAIL = 'case_id';
  END IF;
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.id = v_shipment FOR UPDATE;
  SELECT n.* INTO v_c FROM public.ndr_cases n WHERE n.tenant_id = v_tenant AND n.id = p_case_id FOR UPDATE;
  IF p_expected_updated_at IS NULL
     OR pg_catalog.date_trunc('milliseconds', v_c.updated_at) <> pg_catalog.date_trunc('milliseconds', p_expected_updated_at) THEN
    RAISE EXCEPTION 'case changed since it was loaded' USING ERRCODE = 'OM041';
  END IF;
  IF v_c.status <> 'open' THEN
    RAISE EXCEPTION 'case is not waiting for an action' USING ERRCODE = 'OM064', DETAIL = v_c.status;
  END IF;
  IF v_s.route = 'marketplace' THEN
    RAISE EXCEPTION 'the marketplace handles this delivery' USING ERRCODE = 'OM064', DETAIL = 'marketplace_managed';
  END IF;
  v_status := CASE WHEN v_s.route = 'courier' THEN 'action_requested' ELSE 'action_submitted' END;
  UPDATE public.ndr_cases SET status = v_status, action = p_action, action_payload = v_payload, last_error_code = NULL,
    action_requested_at = pg_catalog.now(), action_requested_by = app.current_app_user_id()
  WHERE tenant_id = v_tenant AND id = v_c.id;
  IF v_s.route = 'courier' THEN
    PERFORM app.courier_enqueue_job(v_tenant, v_s.courier_connection_id, NULL, v_s.id, 'ndr_submit',
                                    'ndr:' || p_idempotency_key, jsonb_build_object('ndr_case_id', v_c.id));
  ELSIF p_action = 'confirm_rto' THEN
    PERFORM app.shipment_apply_event(v_tenant, v_s.id, jsonb_build_object('status', 'rto_in_transit', 'event_code', 'rto_confirmed',
      'dedupe_key', 'ndr:' || v_c.id::text || ':rto'), 'manual');
    v_status := 'rto';
  END IF;
  v_result := jsonb_build_object('case_id', v_c.id, 'shipment_id', v_s.id, 'status', v_status);
  PERFORM app.doc_commit(v_tenant, 'ndr_action', p_idempotency_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- Returned parcel back on the shelf. Each line goes to Available and / or Damaged through the same
-- ledger path as every other return, so the per-line shipped quantity caps all receipts together.
-- The stock trigger queues the marketplace inventory pushes.
CREATE FUNCTION app.rpc_rto_receive(p jsonb, p_idempotency_key text)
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
  v_avail jsonb := '{}'::jsonb;
  v_damaged jsonb := '{}'::jsonb;
  v_op record;
  v_op_id uuid;
  v_leg integer := 0;
  v_remaining numeric;
  v_receipt uuid := gen_random_uuid();
  v_key text := p_idempotency_key || ':rto';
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
    IF v_avail ? (v_item->>'order_item_id') OR v_damaged ? (v_item->>'order_item_id') THEN
      RAISE EXCEPTION 'item listed twice' USING ERRCODE = '22023', DETAIL = 'items';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.id::text = v_item->>'order_item_id') THEN
      RAISE EXCEPTION 'order item not found' USING ERRCODE = 'OM002', DETAIL = 'order_item_id';
    END IF;
    IF v_good > 0 THEN
      v_avail := v_avail || jsonb_build_object(v_item->>'order_item_id', v_good);
    END IF;
    IF v_bad > 0 THEN
      v_damaged := v_damaged || jsonb_build_object(v_item->>'order_item_id', v_bad);
    END IF;
  END LOOP;
  IF v_avail = '{}'::jsonb AND v_damaged = '{}'::jsonb AND NOT v_complete THEN
    RAISE EXCEPTION 'nothing to receive' USING ERRCODE = '22023', DETAIL = 'items';
  END IF;

  IF v_avail <> '{}'::jsonb OR v_damaged <> '{}'::jsonb THEN
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'order_return', v_key,
      jsonb_build_object('shipment_id', v_s.id, 'available', v_avail, 'damaged', v_damaged), v_reason, NULL);
    v_op_id := v_op.op_id;
    IF v_avail <> '{}'::jsonb THEN
      SELECT a.last_leg INTO v_leg FROM app.order_stock_apply(v_tenant, v_o.id, 'return', v_op_id, v_key, v_leg, false, 'available', v_avail) a;
    END IF;
    IF v_damaged <> '{}'::jsonb THEN
      SELECT a.last_leg INTO v_leg FROM app.order_stock_apply(v_tenant, v_o.id, 'return', v_op_id, v_key, v_leg, false, 'damaged', v_damaged) a;
    END IF;
  END IF;
  SELECT coalesce(sum(i.fulfilled_qty - i.returned_qty), 0) INTO v_remaining
  FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id;
  v_complete := v_complete OR v_remaining = 0;
  IF v_complete AND v_remaining > 0 AND v_reason IS NULL THEN
    RAISE EXCEPTION 'reason required to close a short return' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;

  INSERT INTO public.rto_receipts (id, tenant_id, shipment_id, order_id, warehouse_id, stock_operation_id, credit_note_id,
                                   completed, short_quantity, reason, received_by)
  VALUES (v_receipt, v_tenant, v_s.id, v_o.id, v_o.warehouse_id, v_op_id, v_note, v_complete,
          CASE WHEN v_complete THEN v_remaining ELSE 0 END, pg_catalog.left(v_reason, 300), app.current_app_user_id());
  INSERT INTO public.rto_receipt_items (tenant_id, receipt_id, order_item_id, available_qty, damaged_qty)
  SELECT v_tenant, v_receipt, k.id::uuid, coalesce((v_avail->>k.id)::numeric, 0), coalesce((v_damaged->>k.id)::numeric, 0)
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

-- An order with a live AWB cannot be cancelled by staff until the shipment is. Marketplace ingestion
-- (no tenant context) is let through: the channel's cancellation is a fact, not a request.
CREATE FUNCTION app.tg_orders_shipment_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NEW.status = 'cancelled' AND OLD.status <> 'cancelled' AND app.current_tenant_id() IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.shipments s WHERE s.tenant_id = NEW.tenant_id AND s.order_id = NEW.id AND s.status NOT IN ('cancelled', 'failed')) THEN
    RAISE EXCEPTION 'cancel the shipment first' USING ERRCODE = 'OM061', DETAIL = 'order_has_shipment';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER orders_30_shipment_guard BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION app.tg_orders_shipment_guard();

-- ===========================================================================
-- Courier connection RPCs (owner sync_runner, EXECUTE app_runtime)
-- ===========================================================================
CREATE FUNCTION app.rpc_courier_test(p_connection_id uuid, p_idempotency_key text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_provider text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT c.provider INTO v_provider FROM public.courier_connections c WHERE c.tenant_id = v_tenant AND c.id = p_connection_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'courier connection not found' USING ERRCODE = 'OM002', DETAIL = 'courier_connection_id';
  END IF;
  IF v_provider = 'manual_transport' THEN
    RAISE EXCEPTION 'nothing to test' USING ERRCODE = 'OM060', DETAIL = 'not_testable';
  END IF;
  -- A test of the previous keys must not vouch for the new ones.
  UPDATE public.sync_jobs SET status = 'cancelled', completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
    last_error_code = 'superseded'
  WHERE tenant_id = v_tenant AND courier_connection_id = p_connection_id AND job_type = 'courier_test'
    AND status IN ('queued', 'running') AND idempotency_key <> p_idempotency_key;
  RETURN app.courier_enqueue_job(v_tenant, p_connection_id, NULL, NULL, 'courier_test', p_idempotency_key, '{}'::jsonb);
END;
$$;

CREATE FUNCTION app.rpc_courier_disconnect(p_connection_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_status text;
  v_n integer;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT c.status INTO v_status FROM public.courier_connections c WHERE c.tenant_id = v_tenant AND c.id = p_connection_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'courier connection not found' USING ERRCODE = 'OM002', DETAIL = 'courier_connection_id';
  END IF;
  IF v_status = 'disconnected' THEN
    RETURN 0;
  END IF;
  -- Dropping these mid-flight would strand a booking, cancellation or buyer request.
  IF EXISTS (SELECT 1 FROM public.sync_jobs j WHERE j.tenant_id = v_tenant AND j.courier_connection_id = p_connection_id
             AND j.status IN ('queued', 'running') AND j.job_type IN ('shipment_create', 'shipment_cancel', 'pickup_schedule', 'ndr_submit')) THEN
    RAISE EXCEPTION 'courier work is still in progress' USING ERRCODE = 'OM060', DETAIL = 'jobs_in_progress';
  END IF;
  -- A booked parcel needs its account for cancellation, tracking and delivery cases.
  IF EXISTS (SELECT 1 FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.courier_connection_id = p_connection_id
             AND s.route = 'courier' AND s.status NOT IN ('delivered', 'lost', 'rto_received', 'cancelled', 'failed')) THEN
    RAISE EXCEPTION 'courier still has open shipments' USING ERRCODE = 'OM060', DETAIL = 'shipments_open';
  END IF;
  UPDATE public.sync_jobs SET status = 'cancelled', completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
    last_error_code = 'connection_disconnected'
  WHERE tenant_id = v_tenant AND courier_connection_id = p_connection_id AND status IN ('queued', 'running');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  UPDATE public.courier_connections SET status = 'disconnected', credentials_ciphertext = NULL, credentials_key_version = NULL,
    credentials_preview = '{}'::jsonb, credentials_updated_at = pg_catalog.now(),
    webhook_secret_ciphertext = NULL, webhook_secret_key_version = NULL, webhook_secret_updated_at = NULL
  WHERE tenant_id = v_tenant AND id = p_connection_id;
  RETURN v_n;
END;
$$;

-- Masked previews, admins and operations managers only.
CREATE FUNCTION app.courier_credential_previews()
RETURNS TABLE (connection_id uuid, preview jsonb, credentials_set boolean, credentials_updated_at timestamptz, webhook_secret_set boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF app.current_role() IS NULL OR app.current_role() NOT IN ('tenant_admin', 'operations_manager') THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT c.id, c.credentials_preview, c.credentials_ciphertext IS NOT NULL, c.credentials_updated_at, c.webhook_secret_ciphertext IS NOT NULL
  FROM public.courier_connections c WHERE c.tenant_id = app.require_tenant();
END;
$$;

-- ===========================================================================
-- Worker functions (owner sync_runner, EXECUTE sync_worker)
-- ===========================================================================
CREATE FUNCTION app.courier_claim_jobs(p_limit integer, p_lease_seconds integer, p_tenant uuid DEFAULT NULL, p_sandbox_only boolean DEFAULT false)
RETURNS TABLE (
  job_id uuid, lease_token uuid, tenant_id uuid, job_type text, courier_connection_id uuid, channel_connection_id uuid,
  provider text, profile text, region text, sandbox boolean, shipment_id uuid, attempts integer, max_attempts integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_job record;
BEGIN
  -- Expired leases: retry, or give up and leave the shipment in an actionable state.
  FOR v_job IN
    UPDATE public.sync_jobs j
    SET status = CASE WHEN j.attempts >= j.max_attempts THEN 'dead' ELSE 'queued' END,
        completed_at = CASE WHEN j.attempts >= j.max_attempts THEN pg_catalog.now() END,
        last_error_code = 'lease_expired', lease_token = NULL, leased_until = NULL, run_after = pg_catalog.now()
    WHERE j.status = 'running' AND j.leased_until < pg_catalog.now()
      AND (j.shipment_id IS NOT NULL OR j.courier_connection_id IS NOT NULL)
      AND (p_tenant IS NULL OR j.tenant_id = p_tenant)
    RETURNING j.tenant_id, j.shipment_id, j.job_type, j.request, j.status
  LOOP
    IF v_job.status = 'dead' AND v_job.shipment_id IS NOT NULL THEN
      PERFORM app.shipment_apply_job_failure(v_job.tenant_id, v_job.shipment_id, v_job.job_type, v_job.request, 'lease_expired');
    END IF;
  END LOOP;

  RETURN QUERY
  WITH picked AS (
    SELECT j.id
    FROM public.sync_jobs j
    LEFT JOIN public.courier_connections cc ON cc.id = j.courier_connection_id AND cc.tenant_id = j.tenant_id
    LEFT JOIN public.channel_connections c ON c.id = j.channel_connection_id AND c.tenant_id = j.tenant_id
    WHERE j.status = 'queued' AND j.run_after <= pg_catalog.now()
      AND (j.shipment_id IS NOT NULL OR j.courier_connection_id IS NOT NULL)
      AND (p_tenant IS NULL OR j.tenant_id = p_tenant)
      AND (NOT coalesce(p_sandbox_only, false) OR coalesce(cc.sandbox, c.sandbox, false))
    ORDER BY j.run_after, j.created_at
    LIMIT least(greatest(coalesce(p_limit, 5), 1), 25)
    FOR UPDATE OF j SKIP LOCKED
  ), claimed AS (
    UPDATE public.sync_jobs j
    SET status = 'running', attempts = j.attempts + 1, lease_token = gen_random_uuid(),
        leased_until = pg_catalog.now() + pg_catalog.make_interval(secs => least(greatest(coalesce(p_lease_seconds, 120), 30), 900))
    FROM picked WHERE j.id = picked.id
    RETURNING j.*
  )
  SELECT cl.id, cl.lease_token, cl.tenant_id, cl.job_type, cl.courier_connection_id, cl.channel_connection_id,
         coalesce(cc.provider, c.channel), cc.profile, coalesce(cc.region, c.region), coalesce(cc.sandbox, c.sandbox), cl.shipment_id,
         cl.attempts, cl.max_attempts
  FROM claimed cl
  LEFT JOIN public.courier_connections cc ON cc.id = cl.courier_connection_id AND cc.tenant_id = cl.tenant_id
  LEFT JOIN public.channel_connections c ON c.id = cl.channel_connection_id AND c.tenant_id = cl.tenant_id;
END;
$$;

CREATE FUNCTION app.courier_job_context(p_job_id uuid, p_lease uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.sync_jobs := app.sync_lease(p_job_id, p_lease);
BEGIN
  RETURN jsonb_build_object('job_type', v_job.job_type,
    'shipment', CASE WHEN v_job.shipment_id IS NOT NULL THEN app.shipment_job_payload(v_job.tenant_id, v_job.shipment_id, v_job.request) END);
END;
$$;

-- The only reader of courier API credentials: one live connection, for a job the caller leases now.
CREATE FUNCTION app.courier_job_credentials(p_job_id uuid, p_lease uuid)
RETURNS TABLE (ciphertext bytea, key_version smallint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.sync_jobs := app.sync_lease(p_job_id, p_lease);
BEGIN
  RETURN QUERY
  SELECT c.credentials_ciphertext, c.credentials_key_version FROM public.courier_connections c
  WHERE c.id = v_job.courier_connection_id AND c.tenant_id = v_job.tenant_id
    AND NOT c.sandbox AND c.status <> 'disconnected' AND c.credentials_ciphertext IS NOT NULL;
END;
$$;

CREATE FUNCTION app.courier_job_finish(p_job_id uuid, p_lease uuid, p_outcome jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.sync_jobs := app.sync_lease(p_job_id, p_lease);
  v_ok boolean := coalesce((p_outcome->>'ok')::boolean, false);
  v_retryable boolean := coalesce((p_outcome->>'retryable')::boolean, false);
  v_code text := nullif(p_outcome->>'error_code', '');
  v_message text := pg_catalog.left(nullif(p_outcome->>'error_message', ''), 500);
  v_http integer := nullif(p_outcome->>'http_status', '')::integer;
  v_status text;
  v_log text;
BEGIN
  IF jsonb_typeof(p_outcome) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'outcome must be an object' USING ERRCODE = '22023';
  END IF;
  IF v_ok AND v_job.shipment_id IS NOT NULL THEN
    v_code := app.shipment_apply_job_result(v_job.tenant_id, v_job.shipment_id, v_job.job_type, v_job.request, coalesce(p_outcome->'result', '{}'::jsonb));
    IF v_code IS NOT NULL THEN
      v_ok := false;
      v_retryable := false;
      v_message := 'carrier response was not usable';
    END IF;
  END IF;
  IF NOT v_ok AND (v_code IS NULL OR v_code !~ '^[a-z0-9_]{1,60}$') THEN
    v_code := 'adapter_error';
  END IF;

  IF v_ok THEN
    v_status := 'succeeded';
    v_log := 'success';
  ELSIF v_retryable AND v_job.attempts < v_job.max_attempts THEN
    v_status := 'queued';
    v_log := 'retry';
  ELSE
    v_status := CASE WHEN v_retryable THEN 'dead' ELSE 'failed' END;
    v_log := v_status;
  END IF;
  UPDATE public.sync_jobs SET status = v_status, lease_token = NULL, leased_until = NULL,
    completed_at = CASE WHEN v_status <> 'queued' THEN pg_catalog.now() END,
    last_error_code = CASE WHEN v_ok THEN NULL ELSE v_code END, last_error = CASE WHEN v_ok THEN NULL ELSE v_message END,
    run_after = CASE WHEN v_status = 'queued' THEN pg_catalog.now() + pg_catalog.make_interval(secs =>
      (least(30 * power(2, greatest(v_job.attempts - 1, 0)), 21600) * (0.9 + random() * 0.2))::double precision) ELSE run_after END
  WHERE id = v_job.id;
  IF v_status IN ('failed', 'dead') AND v_job.shipment_id IS NOT NULL THEN
    PERFORM app.shipment_apply_job_failure(v_job.tenant_id, v_job.shipment_id, v_job.job_type, v_job.request, v_code);
  END IF;

  IF v_job.courier_connection_id IS NOT NULL THEN
    UPDATE public.courier_connections c SET
      status = CASE WHEN v_job.job_type <> 'courier_test' OR c.sandbox THEN c.status
                    WHEN v_ok THEN 'connected' WHEN v_status IN ('failed', 'dead') THEN 'error' ELSE c.status END,
      last_used_at = CASE WHEN v_ok THEN pg_catalog.now() ELSE c.last_used_at END,
      last_error_code = CASE WHEN v_ok THEN NULL ELSE v_code END,
      last_error_at = CASE WHEN v_ok THEN NULL ELSE pg_catalog.now() END
    WHERE c.tenant_id = v_job.tenant_id AND c.id = v_job.courier_connection_id AND c.status <> 'disconnected';
  END IF;

  INSERT INTO public.sync_logs (tenant_id, channel_connection_id, courier_connection_id, shipment_id, job_id, direction, status, event,
                                attempt, duration_ms, http_status, error_code, error_message, payload)
  VALUES (v_job.tenant_id, v_job.channel_connection_id, v_job.courier_connection_id, v_job.shipment_id, v_job.id,
          CASE WHEN v_job.job_type IN ('label_fetch', 'tracking_poll') THEN 'inbound' ELSE 'outbound' END, v_log, v_job.job_type,
          v_job.attempts, nullif(p_outcome->>'duration_ms', '')::integer, v_http, CASE WHEN v_ok THEN NULL ELSE v_code END,
          CASE WHEN v_ok THEN NULL ELSE v_message END,
          CASE WHEN jsonb_typeof(p_outcome->'log_payload') = 'object' THEN p_outcome->'log_payload' ELSE '{}'::jsonb END);
  RETURN v_status;
END;
$$;

-- Polling fallback for carriers whose webhooks are missing or late (cron worker only).
CREATE FUNCTION app.courier_schedule_polls(p_limit integer, p_interval_seconds integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_s record;
  v_n integer := 0;
  v_bucket bigint;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 OR p_interval_seconds IS NULL OR p_interval_seconds NOT BETWEEN 300 AND 86400 THEN
    RAISE EXCEPTION 'invalid poll parameters' USING ERRCODE = '22023', DETAIL = 'limit';
  END IF;
  v_bucket := floor(extract(epoch FROM pg_catalog.now()) / p_interval_seconds)::bigint;
  FOR v_s IN
    SELECT s.tenant_id, s.id, s.courier_connection_id FROM public.shipments s
    JOIN public.courier_connections c ON c.tenant_id = s.tenant_id AND c.id = s.courier_connection_id AND c.status = 'connected'
    WHERE s.route = 'courier' AND NOT s.sandbox
      AND s.status IN ('created', 'pickup_scheduled', 'picked_up', 'in_transit', 'out_for_delivery', 'ndr', 'rto_in_transit')
      AND coalesce(s.last_polled_at, s.booked_at, '-infinity'::timestamptz) < pg_catalog.now() - pg_catalog.make_interval(secs => p_interval_seconds)
      AND NOT EXISTS (SELECT 1 FROM public.sync_jobs j WHERE j.tenant_id = s.tenant_id AND j.shipment_id = s.id
                      AND j.job_type = 'tracking_poll' AND j.status IN ('queued', 'running'))
    ORDER BY s.last_polled_at NULLS FIRST, s.id
    LIMIT p_limit
  LOOP
    PERFORM app.courier_enqueue_job(v_s.tenant_id, v_s.courier_connection_id, NULL, v_s.id, 'tracking_poll',
                                    'trk:' || pg_catalog.replace(v_s.id::text, '-', '') || ':' || v_bucket, '{}'::jsonb);
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- Webhook verification key only. API credentials stay behind the lease above.
CREATE FUNCTION app.courier_webhook_secret(p_connection_id uuid)
RETURNS TABLE (tenant_id uuid, provider text, profile text, region text, sandbox boolean, ciphertext bytea, key_version smallint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT c.tenant_id, c.provider, c.profile, c.region, c.sandbox, c.webhook_secret_ciphertext, c.webhook_secret_key_version
  FROM public.courier_connections c WHERE c.id = p_connection_id AND c.status IN ('connected', 'sandbox');
END;
$$;

-- Called after the signature was verified in Node.
CREATE FUNCTION app.courier_webhook_ingest(p_connection_id uuid, p_events jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
  v_result jsonb;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid events' USING ERRCODE = '22023', DETAIL = 'events';
  END IF;
  SELECT c.tenant_id INTO v_tenant FROM public.courier_connections c
  WHERE c.id = p_connection_id AND c.status IN ('connected', 'sandbox') AND c.webhook_secret_ciphertext IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'courier connection not found' USING ERRCODE = 'OM002', DETAIL = 'courier_connection_id';
  END IF;
  v_result := app.shipment_ingest_events(v_tenant, p_connection_id, p_events);
  INSERT INTO public.sync_logs (tenant_id, courier_connection_id, direction, status, event, payload)
  VALUES (v_tenant, p_connection_id, 'inbound', 'success', 'webhook.tracking', v_result);
  -- Replays and unmatched scans change nothing, so they add no action-log row.
  IF (v_result->>'applied')::integer > 0 THEN
    PERFORM app.audit_log_nonsession('webhook', 'webhook.received', 'courier_connection', p_connection_id::text, v_tenant,
      'Courier tracking update applied', 'success', '{}'::jsonb, '{}'::jsonb, v_result);
  END IF;
  RETURN v_result;
END;
$$;

-- Branded tracking link for the marketplace write-back of a leased fulfillment_update job.
CREATE FUNCTION app.sync_job_tracking_ref(p_job_id uuid, p_lease uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.sync_jobs := app.sync_lease(p_job_id, p_lease);
BEGIN
  RETURN (SELECT jsonb_build_object('tenant_slug', t.slug, 'awb', s.awb)
    FROM public.shipments s JOIN public.tenants t ON t.id = s.tenant_id
    WHERE s.tenant_id = v_job.tenant_id AND s.order_id = v_job.order_id AND s.awb IS NOT NULL
      AND s.status NOT IN ('cancelled', 'failed'));
END;
$$;

-- ===========================================================================
-- L5: public tracking
-- ===========================================================================
-- Owner-run lookup returning ids only. Links stop working when revoked, when the shipment was
-- cancelled, and 90 days after it finished.
CREATE FUNCTION app.public_tracking_resolve(p_slug text, p_awb text)
RETURNS TABLE (tenant_id uuid, shipment_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.tenant_id, s.id FROM public.tenants t JOIN public.shipments s ON s.tenant_id = t.id
  WHERE t.slug = p_slug AND s.awb = p_awb AND s.public_tracking_revoked_at IS NULL
    AND s.status NOT IN ('pending', 'cancelled', 'failed')
    -- Measured from when the journey ended: later label / tracking syncs touch the row but must not revive a link.
    AND (s.status NOT IN ('delivered', 'lost', 'rto_delivered', 'rto_received')
         OR coalesce(s.rto_received_at, s.delivered_at, s.status_event_at, s.created_at) > pg_catalog.now() - interval '90 days');
$$;

-- An AWB is guessable, so nothing here identifies the buyer: the city is masked, and carrier free
-- text (which can name the recipient) is never returned. "server" is dropped by the DTO mapper.
CREATE FUNCTION app.public_tracking_get(p_slug text, p_awb text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ref record;
BEGIN
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'public tracking refused inside a tenant request' USING ERRCODE = '42501';
  END IF;
  SELECT r.tenant_id, r.shipment_id INTO v_ref FROM app.public_tracking_resolve(p_slug, p_awb) r;
  IF v_ref.shipment_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.set_config('app.public_link_tenant', v_ref.tenant_id::text, true);
  RETURN (
    SELECT jsonb_build_object(
      -- A local transporter's name is typed by staff and may name a driver, so it is not published.
      'awb', s.awb, 'carrier', CASE WHEN s.route <> 'manual' THEN s.carrier END, 'status', s.status, 'estimated_delivery_at', s.estimated_delivery_at,
      'delivered_at', s.delivered_at, 'box_count', s.box_count, 'sandbox', s.sandbox,
      'destination', jsonb_build_object(
        'city', CASE WHEN nullif(s.dest_city, '') IS NOT NULL THEN pg_catalog.left(s.dest_city, 2) || '•••' END,
        'region', s.dest_region, 'country', s.dest_country),
      'seller', jsonb_build_object('name', t.name, 'accent_color', t.accent_color, 'support_email', t.support_email, 'support_phone', t.support_phone),
      'events', (SELECT coalesce(jsonb_agg(jsonb_build_object('status', e.status, 'at', e.event_at,
          'location', CASE WHEN e.source <> 'manual' AND e.status IN ('picked_up', 'in_transit', 'rto_in_transit') AND e.location !~ '[0-9]{4,}' AND e.location !~ '@'
                           THEN pg_catalog.left(e.location, 60) END)
          ORDER BY e.event_at, e.seq), '[]'::jsonb)
        FROM (SELECT x.* FROM public.tracking_events x WHERE x.tenant_id = s.tenant_id AND x.shipment_id = s.id AND x.status IS NOT NULL
              ORDER BY x.event_at DESC, x.seq DESC LIMIT 100) e),
      'server', jsonb_build_object('tenant_id', t.id, 'logo_path', t.logo_path, 'timezone', t.timezone))
    FROM public.shipments s JOIN public.tenants t ON t.id = s.tenant_id
    WHERE s.tenant_id = v_ref.tenant_id AND s.id = v_ref.shipment_id);
END;
$$;

-- ===========================================================================
-- L6: analytics views (same names, column order and owner; new columns appended)
-- ===========================================================================
GRANT SELECT (tenant_id, order_id, status) ON public.shipments TO ai_view_owner;
CREATE OR REPLACE VIEW public.v_channel_rto_metrics AS
SELECT
  o.tenant_id,
  o.channel,
  count(*) FILTER (WHERE x.is_rto) AS rto_count,
  count(*) AS order_count,
  CASE
    WHEN count(*) > 0 THEN (count(*) FILTER (WHERE x.is_rto)::numeric / count(*)::numeric) * 100
    ELSE 0
  END AS rto_rate_pct
FROM public.orders o
CROSS JOIN LATERAL (
  SELECT o.status = 'return_rto' OR EXISTS (
    SELECT 1 FROM public.shipments s WHERE s.tenant_id = o.tenant_id AND s.order_id = o.id
      AND s.status IN ('rto_in_transit', 'rto_delivered', 'rto_received')) AS is_rto
) x
WHERE o.deleted_at IS NULL
  AND o.tenant_id = (SELECT app.current_tenant_id())
GROUP BY o.tenant_id, o.channel;

-- Freight cost: admins and operations managers only (the view bypasses the table's own policies).
CREATE OR REPLACE VIEW public.v_freight_variances AS
SELECT
  fr.tenant_id,
  fr.shipment_id,
  fr.billed_amount,
  fr.expected_amount,
  fr.variance,
  fr.status,
  fr.currency,
  fr.quoted_weight_kg,
  fr.billed_weight_kg,
  fr.cod_expected_amount,
  fr.cod_remitted_amount
FROM public.freight_reconciliation fr
WHERE fr.tenant_id = (SELECT app.current_tenant_id())
  AND fr.status <> 'void'
  AND (SELECT app.current_role()) IN ('tenant_admin', 'operations_manager');

-- 019 function; operations managers also see courier setup and delivery-case history.
CREATE OR REPLACE FUNCTION app.can_read_entity_history(p_role text, p_entity_type text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_role
    WHEN 'tenant_admin' THEN true
    WHEN 'operations_manager' THEN p_entity_type IN (
      'product', 'stock_ledger', 'stock_transfer', 'warehouse', 'channel_connection', 'sku_mapping',
      'channel_listing', 'sync_job', 'order', 'invoice', 'credit_note', 'payment', 'b2b_account', 'pos_register',
      'pos_session', 'exchange_rate', 'quotation', 'crm_lead', 'crm_deal', 'crm_contact', 'price_list', 'shipment', 'notification',
      'courier_connection', 'shipping_rule', 'ndr_case', 'pickup_manifest'
    )
    WHEN 'warehouse_staff' THEN p_entity_type IN (
      'product', 'order', 'shipment', 'stock_ledger', 'stock_transfer', 'warehouse', 'pickup_manifest')
    WHEN 'sales_rep' THEN p_entity_type IN ('quotation', 'crm_lead', 'crm_deal', 'crm_contact')
    ELSE false
  END;
$$;

-- ===========================================================================
-- Ownership + EXECUTE
-- ===========================================================================
DO $$
DECLARE
  f text;
  v_ledger text[] := ARRAY[
    'shipment_ship_order(uuid, uuid)', 'shipment_set_cancelled(uuid, uuid)', 'shipment_apply_event(uuid, uuid, jsonb, text)',
    'shipment_apply_job_result(uuid, uuid, text, jsonb, jsonb)', 'shipment_apply_job_failure(uuid, uuid, text, jsonb, text)',
    'shipment_job_payload(uuid, uuid, jsonb)', 'shipment_ingest_events(uuid, uuid, jsonb)', 'public_tracking_get(text, text)'];
  v_ledger_rpc text[] := ARRAY[
    'rpc_order_shipping_mode_set(uuid, text, timestamptz)', 'rpc_shipment_create(jsonb, text)',
    'rpc_shipment_cancel(uuid, timestamptz, text, text)', 'rpc_pickup_schedule(uuid[], timestamptz, text)',
    'rpc_manifest_create(uuid[], text)', 'rpc_manifest_handover(uuid, text)', 'rpc_manifest_document_set(uuid, text)',
    'rpc_shipment_sync(uuid, text, text)', 'rpc_shipment_record_event(uuid, text, text, text, text)',
    'rpc_ndr_action(uuid, text, jsonb, timestamptz, text)', 'rpc_rto_receive(jsonb, text)'];
  v_runner text[] := ARRAY['courier_enqueue_job(uuid, uuid, uuid, uuid, text, text, jsonb)', 'courier_cancel_jobs(uuid, uuid, text)'];
  v_runner_rpc text[] := ARRAY['rpc_courier_test(uuid, text)', 'rpc_courier_disconnect(uuid)', 'courier_credential_previews()'];
  v_worker text[] := ARRAY[
    'courier_claim_jobs(integer, integer, uuid, boolean)', 'courier_job_context(uuid, uuid)', 'courier_job_credentials(uuid, uuid)',
    'courier_job_finish(uuid, uuid, jsonb)', 'courier_schedule_polls(integer, integer)', 'courier_webhook_secret(uuid)',
    'courier_webhook_ingest(uuid, jsonb)', 'sync_job_tracking_ref(uuid, uuid)'];
  v_other text[] := ARRAY['public_tracking_resolve(text, text)', 'courier_provider_valid(text, text)', 'order_shipping_route(text, text, text)',
    'courier_volumetric_kg(numeric, numeric, numeric, numeric, text)', 'tg_courier_connections_guard()', 'tg_orders_shipment_guard()'];
BEGIN
  GRANT CREATE ON SCHEMA app TO ledger_writer, sync_runner;
  FOREACH f IN ARRAY v_ledger || v_ledger_rpc LOOP EXECUTE format('ALTER FUNCTION app.%s OWNER TO ledger_writer', f); END LOOP;
  FOREACH f IN ARRAY v_runner || v_runner_rpc || v_worker LOOP EXECUTE format('ALTER FUNCTION app.%s OWNER TO sync_runner', f); END LOOP;
  REVOKE CREATE ON SCHEMA app FROM ledger_writer, sync_runner;
  FOREACH f IN ARRAY v_ledger || v_ledger_rpc || v_runner || v_runner_rpc || v_worker || v_other LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION app.%s FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime, sync_worker, audit_writer', f);
  END LOOP;
  FOREACH f IN ARRAY v_ledger_rpc || v_runner_rpc LOOP EXECUTE format('GRANT EXECUTE ON FUNCTION app.%s TO app_runtime', f); END LOOP;
  FOREACH f IN ARRAY v_worker LOOP EXECUTE format('GRANT EXECUTE ON FUNCTION app.%s TO sync_worker', f); END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION app.courier_provider_valid(text, text) TO app_runtime, sync_runner, ledger_writer;
GRANT EXECUTE ON FUNCTION app.order_shipping_route(text, text, text) TO app_runtime, ledger_writer;
GRANT EXECUTE ON FUNCTION app.courier_volumetric_kg(numeric, numeric, numeric, numeric, text) TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.courier_enqueue_job(uuid, uuid, uuid, uuid, text, text, jsonb), app.courier_cancel_jobs(uuid, uuid, text) TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.shipment_apply_job_result(uuid, uuid, text, jsonb, jsonb), app.shipment_apply_job_failure(uuid, uuid, text, jsonb, text),
  app.shipment_job_payload(uuid, uuid, jsonb), app.shipment_ingest_events(uuid, uuid, jsonb) TO sync_runner;
GRANT EXECUTE ON FUNCTION app.public_tracking_resolve(text, text) TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.public_tracking_get(text, text) TO audit_writer;
-- Signed courier webhooks log their own state changes (the function refuses tenant requests).
GRANT EXECUTE ON FUNCTION app.audit_log_nonsession(text, text, text, text, uuid, text, text, jsonb, jsonb, jsonb, uuid) TO sync_runner;

-- ===========================================================================
-- Table privileges + RLS
-- ===========================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['rto_receipts', 'rto_receipt_items'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))',
      tbl || '_tenant_isolation', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['courier_connections', 'shipping_rules', 'shipments', 'shipment_boxes', 'tracking_events', 'ndr_cases',
                             'pickup_manifests', 'freight_reconciliation', 'rto_receipts', 'rto_receipt_items'] LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, app_runtime', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
  -- Queue worker and pinned public link (app.sync_runner_scope); never wider than a tenant session.
  FOREACH tbl IN ARRAY ARRAY['courier_connections', 'shipments', 'shipment_boxes', 'tracking_events', 'ndr_cases', 'pickup_manifests', 'freight_reconciliation'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO ledger_writer '
      'USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)))', tbl || '_ledger_worker', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['courier_connections', 'shipments'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO sync_runner '
      'USING (app.sync_runner_scope(tenant_id)) WITH CHECK (app.sync_runner_scope(tenant_id))', tbl || '_sync_runner', tbl);
  END LOOP;
END $$;
CREATE POLICY tenants_sync_runner_select ON public.tenants FOR SELECT TO sync_runner USING ((SELECT app.sync_runner_scope(id)));

GRANT SELECT, INSERT, UPDATE ON public.shipments, public.shipment_boxes, public.ndr_cases, public.pickup_manifests,
  public.freight_reconciliation TO ledger_writer;
GRANT SELECT, INSERT ON public.tracking_events, public.rto_receipts, public.rto_receipt_items TO ledger_writer;
GRANT SELECT (id, tenant_id, provider, profile, region, sandbox, status, volumetric_divisor, volumetric_unit) ON public.courier_connections TO ledger_writer;
GRANT SELECT (support_email, support_phone) ON public.tenants TO ledger_writer;

GRANT SELECT, UPDATE (status, last_error_code, last_error_at, last_used_at, credentials_ciphertext, credentials_key_version, credentials_preview,
  credentials_updated_at, webhook_secret_ciphertext, webhook_secret_key_version, webhook_secret_updated_at, updated_at)
  ON public.courier_connections TO sync_runner;
GRANT SELECT (id, tenant_id, order_id, awb, status, route, sandbox, courier_connection_id, last_polled_at, booked_at) ON public.shipments TO sync_runner;
GRANT SELECT (id, slug) ON public.tenants TO sync_runner;

-- courier_connections: both ciphertexts are write-only, and the preview is readable only through
-- app.courier_credential_previews().
GRANT SELECT (id, tenant_id, provider, profile, region, sandbox, status, display_name, external_account_ref, volumetric_divisor, volumetric_unit,
  pickup_warehouse_id, last_error_code, last_error_at, last_used_at, created_by, created_at, updated_at) ON public.courier_connections TO app_runtime;
GRANT INSERT (id, tenant_id, provider, profile, region, sandbox, display_name, external_account_ref, credentials_ciphertext, credentials_key_version,
  credentials_preview, credentials_updated_at, volumetric_divisor, volumetric_unit, pickup_warehouse_id) ON public.courier_connections TO app_runtime;
GRANT UPDATE (status, display_name, external_account_ref, credentials_ciphertext, credentials_key_version, credentials_preview, credentials_updated_at,
  webhook_secret_ciphertext, webhook_secret_key_version, webhook_secret_updated_at, volumetric_divisor, volumetric_unit, pickup_warehouse_id)
  ON public.courier_connections TO app_runtime;
GRANT DELETE ON public.courier_connections TO app_runtime;

GRANT SELECT, DELETE ON public.shipping_rules TO app_runtime;
GRANT INSERT (id, tenant_id, name, priority, conditions, courier_connection_id, service_code, is_active),
  UPDATE (name, priority, conditions, courier_connection_id, service_code, is_active) ON public.shipping_rules TO app_runtime;

GRANT SELECT (id, tenant_id, order_id, awb, carrier, status, label_storage_path, created_at, updated_at, route, sandbox, provider, profile,
  courier_connection_id, channel_connection_id, warehouse_id, service_code, service_name, courier_reference, label_format, payment_mode, cod_amount,
  currency, box_count, dead_weight_kg, volumetric_weight_kg, billable_weight_kg, volumetric_divisor, volumetric_unit, dest_city, dest_region,
  dest_postal_code, dest_country, estimated_delivery_at, status_event_at, transporter_name, vehicle_number, lr_number, eway_bill_number,
  eway_bill_valid_until, manifest_id, pickup_at, pickup_reference, booked_at, picked_up_at, delivered_at, cancel_requested_at, cancelled_at,
  cancel_reason, rto_received_at, last_polled_at, last_error_code, created_by, public_tracking_revoked_at) ON public.shipments TO app_runtime;
GRANT SELECT ON public.shipment_boxes, public.pickup_manifests, public.freight_reconciliation, public.rto_receipts, public.rto_receipt_items TO app_runtime;
GRANT SELECT (id, tenant_id, shipment_id, seq, event_code, status, event_at, location, description, source, created_at) ON public.tracking_events TO app_runtime;
-- action_payload holds a buyer's corrected phone / address: worker only.
GRANT SELECT (id, tenant_id, shipment_id, status, reason, resolution, reason_code, attempt_count, last_attempt_at, action_deadline_at, action,
  action_requested_at, action_requested_by, last_error_code, resolved_at, created_at, updated_at) ON public.ndr_cases TO app_runtime;

-- Reads follow the order: a sales rep sees shipments of the orders they can see.
CREATE POLICY shipments_read_scope ON public.shipments AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff', 'viewer')
         OR EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = shipments.tenant_id AND o.id = shipments.order_id));
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['shipment_boxes', 'tracking_events', 'ndr_cases'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'', ''warehouse_staff'', ''viewer'') '
      'OR EXISTS (SELECT 1 FROM public.shipments s WHERE s.tenant_id = %I.tenant_id AND s.id = %I.shipment_id))', tbl || '_read_scope', tbl, tbl, tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['courier_connections', 'shipping_rules', 'pickup_manifests', 'rto_receipts', 'rto_receipt_items'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'', ''warehouse_staff''))', tbl || '_read_scope', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['courier_connections', 'shipping_rules'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO app_runtime '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))', tbl || '_write_roles_insert', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'')) '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))', tbl || '_write_roles_update', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR DELETE TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))', tbl || '_write_roles_delete', tbl);
  END LOOP;
END $$;
CREATE POLICY freight_reconciliation_read_scope ON public.freight_reconciliation AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));

-- ===========================================================================
-- Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
  tbl text;
BEGIN
  IF has_column_privilege('app_runtime', 'public.courier_connections', 'credentials_ciphertext', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.courier_connections', 'webhook_secret_ciphertext', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.courier_connections', 'credentials_preview', 'SELECT')
     OR has_column_privilege('ledger_writer', 'public.courier_connections', 'credentials_ciphertext', 'SELECT') THEN
    RAISE EXCEPTION 'courier credentials must not be readable outside sync_runner';
  END IF;
  FOREACH tbl IN ARRAY ARRAY['shipments', 'shipment_boxes', 'tracking_events', 'ndr_cases', 'pickup_manifests', 'freight_reconciliation',
                             'rto_receipts', 'rto_receipt_items'] LOOP
    IF has_table_privilege('app_runtime', 'public.' || tbl, 'INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege('app_runtime', 'public.' || tbl, 'INSERT,UPDATE') THEN
      RAISE EXCEPTION 'app_runtime must not write public.% directly', tbl;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid, p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'app' AND (p.proname LIKE 'courier\_%' OR p.proname LIKE 'shipment\_%' OR p.proname LIKE 'public\_tracking%') LOOP
    IF r.proname NOT IN ('courier_credential_previews', 'courier_provider_valid') AND has_function_privilege('app_runtime', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'app_runtime must not execute app.%', r.proname;
    END IF;
    IF r.proname <> 'public_tracking_get' AND has_function_privilege('audit_writer', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'audit_writer must not execute app.%', r.proname;
    END IF;
  END LOOP;
  IF has_any_column_privilege('sync_worker', 'public.courier_connections', 'SELECT')
     OR has_any_column_privilege('audit_writer', 'public.shipments', 'SELECT') THEN
    RAISE EXCEPTION 'worker / public logins must not hold logistics table privileges';
  END IF;
  FOR r IN
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid) AS has_policy
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF NOT (r.relrowsecurity AND r.relforcerowsecurity AND r.has_policy) THEN
      RAISE EXCEPTION 'RLS coverage gap on public.%', r.relname;
    END IF;
  END LOOP;
END $$;
