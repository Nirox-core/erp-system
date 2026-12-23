-- Phase 8 Part 1: procurement (suppliers, purchase orders, atomic goods receiving with weighted
-- average cost), supplier payments, marketplace settlement + freight / COD reconciliation, risk
-- alerts, the super-admin control plane and audited support impersonation.
--
-- Security model additions (nothing released is weakened):
--   * Procurement / reconciliation tables: RLS FORCE, readable by tenant_admin and
--     operations_manager only, written only by ledger_writer SECURITY DEFINER RPCs. Warehouse staff
--     receive goods through functions that never return a cost, total or supplier price.
--   * Platform context: app.set_platform_context_jwt() verifies the access token, checks
--     platform_admins and signs a transaction-bound actor. Every /admin RPC calls
--     app.require_super_admin(); none is executable by a tenant session (app_runtime).
--   * Impersonation context: a signed tenant context that also carries the impersonation session id.
--     It is re-validated against impersonation_sessions on entry and on every locked role check, and
--     every audit row written under it becomes actor_type = 'impersonated_admin'.
--
-- New SQLSTATEs: OM080 purchase order state, OM081 over-receive, OM082 workspace suspended,
-- OM083 impersonation expired, OM084 impersonation active, OM085 blocked while impersonating,
-- OM086 supplier in use, OM087 reconciliation state, OM088 platform target not allowed.

-- ===========================================================================
-- A. Shared catalogs: series, movement / operation types
-- ===========================================================================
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
    WHEN 'purchase_order' THEN 'PO-'
  END;
$$;

-- Replace one exact fragment of a released function. Fails the migration if the fragment is not
-- found exactly once, so a drifted definition can never be patched silently.
CREATE FUNCTION app.p8_patch_function(p_fn regprocedure, p_find text, p_replace text)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_def text := pg_catalog.pg_get_functiondef(p_fn);
  v_hits integer := (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, p_find, ''))) / pg_catalog.length(p_find);
BEGIN
  IF v_hits <> 1 THEN
    RAISE EXCEPTION 'expected one match in %, found %', p_fn, v_hits;
  END IF;
  EXECUTE pg_catalog.replace(v_def, p_find, p_replace);
END;
$$;

-- Prefix collisions: the two newer series (manifest, purchase_order) take part in the check.
SELECT app.p8_patch_function('app.rpc_document_series_set(text, text, integer)'::regprocedure,
  '''credit_note'', ''receipt'', ''quotation''])', '''credit_note'', ''receipt'', ''quotation'', ''manifest'', ''purchase_order''])');

ALTER TABLE public.stock_ledger DROP CONSTRAINT stock_ledger_movement_type_check;
ALTER TABLE public.stock_ledger ADD CONSTRAINT stock_ledger_movement_type_check CHECK (movement_type IN (
  'opening', 'receipt', 'adjustment', 'bucket_move', 'transfer_out', 'transfer_in', 'transfer_receive', 'transfer_cancel',
  'return', 'reservation', 'sale', 'release', 'sale_reversal', 'purchase_receipt'));
ALTER TABLE public.stock_operations DROP CONSTRAINT stock_operations_type_check;
ALTER TABLE public.stock_operations ADD CONSTRAINT stock_operations_type_check CHECK (op_type IN (
  'adjustment', 'bucket_move', 'transfer_dispatch', 'transfer_receive', 'transfer_cancel', 'return', 'order_reserve',
  'order_release', 'order_fulfil', 'order_return', 'order_unfulfil', 'pos_sale', 'credit_note_return', 'quote_reserve',
  'quote_release', 'po_receive'));

-- ===========================================================================
-- B. Procurement tables
-- ===========================================================================
ALTER TABLE public.suppliers
  ADD COLUMN tax_id text,
  ADD COLUMN payment_terms_days integer NOT NULL DEFAULT 30,
  ADD COLUMN lead_time_days integer NOT NULL DEFAULT 7,
  ADD COLUMN notes text,
  ADD COLUMN created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  ADD CONSTRAINT suppliers_shape CHECK (
    char_length(btrim(name)) BETWEEN 1 AND 160 AND currency ~ '^[A-Z]{3}$'
    AND (tax_id IS NULL OR tax_id ~ '^[A-Za-z0-9 ./-]{2,40}$')
    AND payment_terms_days BETWEEN 0 AND 365 AND lead_time_days BETWEEN 0 AND 365
    AND (notes IS NULL OR char_length(notes) <= 2000)
    AND jsonb_typeof(contact) = 'object' AND char_length(contact::text) <= 4096) NOT VALID;
CREATE UNIQUE INDEX suppliers_tenant_name_live_key ON public.suppliers (tenant_id, lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE public.supplier_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  supplier_id uuid NOT NULL,
  product_id uuid NOT NULL,
  supplier_sku text,
  default_price numeric(14, 4),
  lead_time_days integer,
  is_preferred boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_products_supplier_fkey FOREIGN KEY (tenant_id, supplier_id) REFERENCES public.suppliers (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT supplier_products_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT supplier_products_key UNIQUE (tenant_id, supplier_id, product_id),
  CONSTRAINT supplier_products_shape CHECK (
    (default_price IS NULL OR default_price >= 0) AND (lead_time_days IS NULL OR lead_time_days BETWEEN 0 AND 365)
    AND (supplier_sku IS NULL OR supplier_sku ~ '^[[:print:]]{1,80}$'))
);
CREATE INDEX supplier_products_tenant_product_idx ON public.supplier_products (tenant_id, product_id);

ALTER TABLE public.purchase_orders
  ADD COLUMN warehouse_id uuid,
  ADD COLUMN base_currency char(3),
  ADD COLUMN exchange_rate numeric(20, 10),
  ADD COLUMN subtotal numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN tax_total numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN shipping_total numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN base_total numeric(14, 4),
  ADD COLUMN received_total numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN amount_paid numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN expected_at date,
  ADD COLUMN due_date date,
  ADD COLUMN notes text,
  ADD COLUMN cancel_reason text,
  ADD COLUMN created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  ADD COLUMN sent_at timestamptz,
  ADD COLUMN completed_at timestamptz,
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT purchase_orders_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT purchase_orders_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT purchase_orders_status_check CHECK (status IN ('draft', 'sent', 'partially_received', 'completed', 'cancelled')) NOT VALID,
  ADD CONSTRAINT purchase_orders_money_check CHECK (
    subtotal >= 0 AND tax_total >= 0 AND shipping_total >= 0 AND received_total >= 0 AND amount_paid >= 0
    AND (exchange_rate IS NULL OR (exchange_rate > 0 AND exchange_rate < 10000000))),
  ADD CONSTRAINT purchase_orders_text_check CHECK (
    (notes IS NULL OR char_length(notes) <= 2000) AND (cancel_reason IS NULL OR char_length(cancel_reason) <= 300));
CREATE INDEX purchase_orders_tenant_supplier_idx ON public.purchase_orders (tenant_id, supplier_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX purchase_orders_tenant_live_idx ON public.purchase_orders (tenant_id, created_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE public.purchase_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  purchase_order_id uuid NOT NULL,
  line_no integer NOT NULL,
  product_id uuid NOT NULL,
  sku text NOT NULL,
  name text NOT NULL,
  supplier_sku text,
  quantity_ordered numeric(14, 4) NOT NULL,
  quantity_received numeric(14, 4) NOT NULL DEFAULT 0,
  unit_price numeric(14, 4) NOT NULL,
  tax_rate numeric(7, 4) NOT NULL DEFAULT 0,
  line_subtotal numeric(14, 4) NOT NULL,
  tax_amount numeric(14, 4) NOT NULL,
  line_total numeric(14, 4) NOT NULL,
  -- Tax excluded (recoverable input tax), freight share included, locked at the PO's FX rate.
  landed_unit_cost_base numeric(14, 4) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_order_items_po_fkey FOREIGN KEY (tenant_id, purchase_order_id) REFERENCES public.purchase_orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT purchase_order_items_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT purchase_order_items_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT purchase_order_items_product_key UNIQUE (tenant_id, purchase_order_id, product_id),
  CONSTRAINT purchase_order_items_line_key UNIQUE (tenant_id, purchase_order_id, line_no),
  CONSTRAINT purchase_order_items_shape CHECK (
    quantity_ordered > 0 AND quantity_received >= 0 AND quantity_received <= quantity_ordered
    AND unit_price >= 0 AND tax_rate BETWEEN 0 AND 100 AND landed_unit_cost_base >= 0
    AND line_total = line_subtotal + tax_amount)
);
CREATE INDEX purchase_order_items_tenant_product_idx ON public.purchase_order_items (tenant_id, product_id);

CREATE TABLE public.purchase_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  purchase_order_id uuid NOT NULL,
  receipt_number text NOT NULL,
  warehouse_id uuid NOT NULL,
  stock_operation_id uuid NOT NULL,
  reference text,
  notes text,
  result jsonb NOT NULL,
  received_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  received_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_receipts_po_fkey FOREIGN KEY (tenant_id, purchase_order_id) REFERENCES public.purchase_orders (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT purchase_receipts_warehouse_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT purchase_receipts_op_fkey FOREIGN KEY (tenant_id, stock_operation_id) REFERENCES public.stock_operations (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT purchase_receipts_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT purchase_receipts_op_key UNIQUE (tenant_id, stock_operation_id),
  CONSTRAINT purchase_receipts_number_key UNIQUE (tenant_id, receipt_number),
  CONSTRAINT purchase_receipts_text_check CHECK (
    (reference IS NULL OR char_length(reference) <= 80) AND (notes IS NULL OR char_length(notes) <= 1000))
);
CREATE INDEX purchase_receipts_tenant_po_idx ON public.purchase_receipts (tenant_id, purchase_order_id, received_at DESC);

-- Immutable cost layers: FIFO valuation and the WAC history of a product come from here.
CREATE TABLE public.purchase_receipt_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  purchase_receipt_id uuid NOT NULL,
  purchase_order_item_id uuid NOT NULL,
  product_id uuid NOT NULL,
  quantity numeric(14, 4) NOT NULL,
  landed_unit_cost_base numeric(14, 4) NOT NULL,
  on_hand_before numeric(14, 4) NOT NULL,
  previous_cost numeric(14, 4),
  new_cost numeric(14, 4) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT purchase_receipt_items_receipt_fkey FOREIGN KEY (tenant_id, purchase_receipt_id) REFERENCES public.purchase_receipts (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT purchase_receipt_items_line_fkey FOREIGN KEY (tenant_id, purchase_order_item_id) REFERENCES public.purchase_order_items (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT purchase_receipt_items_product_fkey FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT purchase_receipt_items_shape CHECK (quantity > 0 AND landed_unit_cost_base >= 0 AND new_cost >= 0)
);
CREATE INDEX purchase_receipt_items_tenant_product_idx ON public.purchase_receipt_items (tenant_id, product_id, seq DESC);
CREATE INDEX purchase_receipt_items_tenant_receipt_idx ON public.purchase_receipt_items (tenant_id, purchase_receipt_id);

CREATE TABLE public.supplier_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  supplier_id uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  amount numeric(14, 4) NOT NULL,
  currency char(3) NOT NULL,
  base_currency char(3) NOT NULL,
  exchange_rate numeric(20, 10) NOT NULL,
  base_amount numeric(14, 4) NOT NULL,
  method text NOT NULL,
  reference text,
  notes text,
  paid_at date NOT NULL,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  voided_at timestamptz,
  voided_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  void_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT supplier_payments_supplier_fkey FOREIGN KEY (tenant_id, supplier_id) REFERENCES public.suppliers (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT supplier_payments_po_fkey FOREIGN KEY (tenant_id, purchase_order_id) REFERENCES public.purchase_orders (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT supplier_payments_shape CHECK (
    amount > 0 AND base_amount >= 0 AND exchange_rate > 0
    AND method IN ('bank_transfer', 'upi', 'card', 'cash', 'cheque', 'other')
    AND (reference IS NULL OR char_length(reference) <= 120) AND (notes IS NULL OR char_length(notes) <= 1000)
    AND (voided_at IS NULL) = (void_reason IS NULL))
);
CREATE INDEX supplier_payments_tenant_po_idx ON public.supplier_payments (tenant_id, purchase_order_id, created_at DESC);
CREATE INDEX supplier_payments_tenant_supplier_idx ON public.supplier_payments (tenant_id, supplier_id, paid_at DESC);

-- ===========================================================================
-- C. Reconciliation tables
-- ===========================================================================
CREATE TABLE public.marketplace_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  channel text NOT NULL,
  channel_connection_id uuid,
  settlement_ref text NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  currency char(3) NOT NULL,
  gross_sales numeric(14, 4) NOT NULL,
  commission numeric(14, 4) NOT NULL,
  platform_fees numeric(14, 4) NOT NULL,
  shipping_charges numeric(14, 4) NOT NULL,
  return_deductions numeric(14, 4) NOT NULL,
  tax_withheld numeric(14, 4) NOT NULL,
  other_adjustments numeric(14, 4) NOT NULL,
  expected_payout numeric(14, 4) NOT NULL,
  actual_payout numeric(14, 4),
  -- actual bank deposit minus the payout the statement lines add up to.
  payout_variance numeric(14, 4) GENERATED ALWAYS AS (actual_payout - expected_payout) STORED,
  -- commission charged above (+) or below (-) the agreed rate, for lines that carry one.
  commission_variance numeric(14, 4) NOT NULL DEFAULT 0,
  line_count integer NOT NULL,
  flagged_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open',
  source text NOT NULL,
  review_note text,
  reviewed_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketplace_settlements_conn_fkey FOREIGN KEY (tenant_id, channel_connection_id) REFERENCES public.channel_connections (tenant_id, id) ON DELETE SET NULL (channel_connection_id),
  CONSTRAINT marketplace_settlements_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT marketplace_settlements_ref_key UNIQUE (tenant_id, channel, settlement_ref),
  CONSTRAINT marketplace_settlements_math CHECK (
    expected_payout = gross_sales - commission - platform_fees - shipping_charges - return_deductions - tax_withheld + other_adjustments),
  CONSTRAINT marketplace_settlements_shape CHECK (
    channel ~ '^[a-z0-9_]{1,40}$' AND settlement_ref ~ '^[A-Za-z0-9][A-Za-z0-9._/:#-]{1,79}$' AND period_end >= period_start
    AND currency ~ '^[A-Z]{3}$' AND status IN ('open', 'disputed', 'reconciled') AND source IN ('sandbox', 'csv', 'manual')
    AND gross_sales >= 0 AND commission >= 0 AND platform_fees >= 0 AND shipping_charges >= 0 AND return_deductions >= 0
    AND tax_withheld >= 0 AND (review_note IS NULL OR char_length(review_note) <= 500))
);
CREATE INDEX marketplace_settlements_tenant_status_idx ON public.marketplace_settlements (tenant_id, status, period_end DESC);

CREATE TABLE public.marketplace_settlement_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  settlement_id uuid NOT NULL,
  line_no integer NOT NULL,
  line_type text NOT NULL,
  external_order_id text,
  order_id uuid,
  gross_amount numeric(14, 4) NOT NULL,
  commission numeric(14, 4) NOT NULL,
  platform_fee numeric(14, 4) NOT NULL,
  shipping_charge numeric(14, 4) NOT NULL,
  return_deduction numeric(14, 4) NOT NULL,
  tax_withheld numeric(14, 4) NOT NULL,
  other_adjustment numeric(14, 4) NOT NULL,
  net_amount numeric(14, 4) NOT NULL,
  expected_commission numeric(14, 4),
  erp_gross numeric(14, 4),
  flags text[] NOT NULL DEFAULT '{}'::text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT marketplace_settlement_lines_parent_fkey FOREIGN KEY (tenant_id, settlement_id) REFERENCES public.marketplace_settlements (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT marketplace_settlement_lines_order_fkey FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE SET NULL (order_id),
  CONSTRAINT marketplace_settlement_lines_key UNIQUE (tenant_id, settlement_id, line_no),
  CONSTRAINT marketplace_settlement_lines_math CHECK (
    net_amount = gross_amount - commission - platform_fee - shipping_charge - return_deduction - tax_withheld + other_adjustment),
  CONSTRAINT marketplace_settlement_lines_shape CHECK (
    line_type IN ('sale', 'return', 'rto', 'adjustment') AND (external_order_id IS NULL OR external_order_id ~ '^[[:print:]]{1,120}$')
    AND gross_amount >= 0 AND commission >= 0 AND platform_fee >= 0 AND shipping_charge >= 0 AND return_deduction >= 0
    AND tax_withheld >= 0 AND (expected_commission IS NULL OR expected_commission >= 0)
    AND flags <@ ARRAY['order_not_found', 'gross_mismatch', 'commission_mismatch', 'return_not_in_erp'])
);
CREATE INDEX marketplace_settlement_lines_tenant_order_idx ON public.marketplace_settlement_lines (tenant_id, order_id) WHERE order_id IS NOT NULL;

ALTER TABLE public.freight_reconciliation
  ADD COLUMN weight_variance_kg numeric(12, 4) GENERATED ALWAYS AS (billed_weight_kg - quoted_weight_kg) STORED,
  ADD COLUMN bill_reference text,
  ADD COLUMN bill_source text,
  ADD COLUMN billed_at timestamptz,
  ADD COLUMN cod_remittance_status text NOT NULL DEFAULT 'not_applicable',
  ADD COLUMN cod_remitted_at date,
  ADD COLUMN dispute_reason text,
  ADD COLUMN disputed_at timestamptz,
  ADD COLUMN resolved_at timestamptz,
  ADD COLUMN resolution text,
  ADD COLUMN resolution_note text,
  ADD COLUMN credit_amount numeric(14, 4),
  ADD COLUMN reviewed_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  ADD CONSTRAINT freight_reconciliation_review_shape CHECK (
    cod_remittance_status IN ('not_applicable', 'pending', 'partial', 'remitted')
    AND (bill_source IS NULL OR bill_source IN ('manual', 'csv', 'sandbox'))
    AND (bill_reference IS NULL OR char_length(bill_reference) <= 80)
    AND (dispute_reason IS NULL OR char_length(dispute_reason) <= 300)
    AND (resolution IS NULL OR resolution IN ('matched', 'accepted', 'credited', 'rejected'))
    AND (resolution_note IS NULL OR char_length(resolution_note) <= 500)
    AND (credit_amount IS NULL OR credit_amount >= 0));
UPDATE public.freight_reconciliation SET cod_remittance_status = CASE
  WHEN cod_expected_amount = 0 THEN 'not_applicable'
  WHEN coalesce(cod_remitted_amount, 0) = 0 THEN 'pending'
  WHEN cod_remitted_amount < cod_expected_amount THEN 'partial' ELSE 'remitted' END;
CREATE INDEX freight_reconciliation_tenant_cod_idx ON public.freight_reconciliation (tenant_id, cod_remittance_status) WHERE cod_remittance_status IN ('pending', 'partial');

-- Keeps the COD status right for every writer (shipment creation included).
CREATE FUNCTION app.tg_freight_cod_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.cod_remittance_status := CASE
    WHEN NEW.cod_expected_amount = 0 AND coalesce(NEW.cod_remitted_amount, 0) = 0 THEN 'not_applicable'
    WHEN coalesce(NEW.cod_remitted_amount, 0) = 0 THEN 'pending'
    WHEN NEW.cod_remitted_amount < NEW.cod_expected_amount THEN 'partial'
    ELSE 'remitted' END;
  RETURN NEW;
END;
$$;
CREATE TRIGGER freight_reconciliation_10_cod BEFORE INSERT OR UPDATE ON public.freight_reconciliation
  FOR EACH ROW EXECUTE FUNCTION app.tg_freight_cod_status();

CREATE TABLE public.risk_settings (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  dead_stock_days integer NOT NULL DEFAULT 60,
  overdue_grace_days integer NOT NULL DEFAULT 0,
  weight_variance_pct integer NOT NULL DEFAULT 10,
  weight_min_shipments integer NOT NULL DEFAULT 3,
  sync_failure_threshold integer NOT NULL DEFAULT 3,
  last_scan_at timestamptz,
  updated_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT risk_settings_bounds CHECK (
    dead_stock_days BETWEEN 7 AND 730 AND overdue_grace_days BETWEEN 0 AND 90 AND weight_variance_pct BETWEEN 1 AND 100
    AND weight_min_shipments BETWEEN 1 AND 100 AND sync_failure_threshold BETWEEN 1 AND 100)
);

-- ===========================================================================
-- D. Platform tables
-- ===========================================================================
ALTER TABLE public.tenants ADD COLUMN suspended_at timestamptz;

CREATE TABLE public.platform_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  metric_key text NOT NULL,
  limit_value bigint,  -- NULL = unlimited
  reason text NOT NULL,
  set_by uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_overrides_key UNIQUE (tenant_id, metric_key),
  CONSTRAINT platform_overrides_shape CHECK (
    metric_key IN ('skus', 'monthly_orders', 'warehouses', 'channels', 'pos_registers', 'seats', 'metered_messages', 'ai_credits')
    AND (limit_value IS NULL OR limit_value BETWEEN 0 AND 1000000000) AND char_length(reason) BETWEEN 5 AND 500)
);

CREATE TABLE public.platform_feature_flags (
  flag_key text PRIMARY KEY,
  enabled boolean NOT NULL,
  updated_by uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_feature_flags_key_format CHECK (flag_key ~ '^[a-z][a-z0-9_]{1,59}$')
);

CREATE TABLE public.impersonation_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  actor_user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE RESTRICT,
  auth_session_id uuid NOT NULL,
  session_hash text NOT NULL UNIQUE,
  reason text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  end_reason text,
  CONSTRAINT impersonation_sessions_shape CHECK (
    session_hash ~ '^[0-9a-f]{64}$' AND char_length(reason) BETWEEN 5 AND 500
    AND expires_at > started_at AND expires_at <= started_at + interval '60 minutes'
    AND (ended_at IS NULL) = (end_reason IS NULL) AND (end_reason IS NULL OR end_reason IN ('stopped', 'expired', 'signed_out')))
);
CREATE INDEX impersonation_sessions_tenant_idx ON public.impersonation_sessions (tenant_id, started_at DESC);
CREATE UNIQUE INDEX impersonation_sessions_one_open_key ON public.impersonation_sessions (actor_user_id) WHERE ended_at IS NULL;

-- Trial conversion and churn need dates the plan-change RPCs overwrite.
ALTER TABLE public.subscriptions
  ADD COLUMN trial_started_at timestamptz,
  ADD COLUMN converted_at timestamptz,
  ADD COLUMN canceled_at timestamptz;
UPDATE public.subscriptions SET trial_started_at = created_at WHERE status = 'trialing' OR trial_ends_at IS NOT NULL;
UPDATE public.subscriptions SET canceled_at = updated_at WHERE status = 'canceled';
CREATE FUNCTION app.tg_subscriptions_lifecycle()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.status = 'trialing' AND NEW.trial_started_at IS NULL THEN
    NEW.trial_started_at := pg_catalog.now();
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'trialing' AND NEW.status = 'active' THEN
    NEW.converted_at := pg_catalog.now();
  END IF;
  IF NEW.status = 'canceled' THEN
    NEW.canceled_at := coalesce(NEW.canceled_at, pg_catalog.now());
  ELSE
    NEW.canceled_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER subscriptions_20_lifecycle BEFORE INSERT OR UPDATE ON public.subscriptions
  FOR EACH ROW EXECUTE FUNCTION app.tg_subscriptions_lifecycle();

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['supplier_products', 'purchase_order_items', 'supplier_payments', 'marketplace_settlements', 'risk_settings',
                             'platform_overrides', 'platform_feature_flags'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.set_updated_at()', tbl || '_updated_at', tbl);
  END LOOP;
END $$;

-- Cross-tenant references are refused before any lock.
CREATE TRIGGER suppliers_05_guard BEFORE INSERT OR UPDATE ON public.suppliers
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();
CREATE TRIGGER supplier_products_05_guard BEFORE INSERT OR UPDATE ON public.supplier_products
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('supplier_id=suppliers', 'product_id=products');
CREATE TRIGGER purchase_orders_05_guard BEFORE INSERT OR UPDATE ON public.purchase_orders
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('supplier_id=suppliers', 'warehouse_id=warehouses');
CREATE TRIGGER purchase_order_items_05_guard BEFORE INSERT OR UPDATE ON public.purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('purchase_order_id=purchase_orders', 'product_id=products');
CREATE TRIGGER purchase_receipts_05_guard BEFORE INSERT OR UPDATE ON public.purchase_receipts
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('purchase_order_id=purchase_orders', 'warehouse_id=warehouses');
CREATE TRIGGER purchase_receipt_items_05_guard BEFORE INSERT OR UPDATE ON public.purchase_receipt_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('purchase_receipt_id=purchase_receipts', 'purchase_order_item_id=purchase_order_items', 'product_id=products');
CREATE TRIGGER supplier_payments_05_guard BEFORE INSERT OR UPDATE ON public.supplier_payments
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('supplier_id=suppliers', 'purchase_order_id=purchase_orders');
CREATE TRIGGER marketplace_settlements_05_guard BEFORE INSERT OR UPDATE ON public.marketplace_settlements
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('channel_connection_id=channel_connections');
CREATE TRIGGER marketplace_settlement_lines_05_guard BEFORE INSERT OR UPDATE ON public.marketplace_settlement_lines
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('settlement_id=marketplace_settlements', 'order_id=orders');
CREATE TRIGGER risk_settings_05_guard BEFORE INSERT OR UPDATE ON public.risk_settings
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();

-- Purchase orders lock the base currency too (their landed costs are stored in it).
CREATE OR REPLACE FUNCTION app.tg_tenants_base_currency_lock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.base_currency IS DISTINCT FROM OLD.base_currency AND OLD.base_currency IS NOT NULL AND (
       EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = OLD.id)
    OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.tenant_id = OLD.id)
    OR EXISTS (SELECT 1 FROM public.quotations q WHERE q.tenant_id = OLD.id)
    OR EXISTS (SELECT 1 FROM public.credit_notes c WHERE c.tenant_id = OLD.id)
    OR EXISTS (SELECT 1 FROM public.purchase_orders p WHERE p.tenant_id = OLD.id)
  ) THEN
    RAISE EXCEPTION 'base currency is locked once documents exist' USING ERRCODE = '22023', DETAIL = 'base_currency';
  END IF;
  RETURN NEW;
END;
$$;

-- ===========================================================================
-- E. Request context: suspension, impersonation, platform actor
-- ===========================================================================
-- One-shot per transaction, enforced by a row tenant roles cannot touch (a GUC can be cleared).
-- Tenant, impersonation and platform contexts share the claim, so one transaction never mixes them.
CREATE FUNCTION app.context_claim()
RETURNS xid8
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_xid xid8 := pg_catalog.pg_current_xact_id();
BEGIN
  INSERT INTO app.context_claims (xid) VALUES (v_xid) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'request context already set for this transaction' USING ERRCODE = '42501';
  END IF;
  -- Opportunistic pruning of claims from finished transactions; never blocks on other sessions.
  IF pg_catalog.random() < 0.02 THEN
    DELETE FROM app.context_claims c
    WHERE c.xid IN (
      SELECT c2.xid FROM app.context_claims c2
      WHERE c2.xid < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())
      LIMIT 5000
      FOR UPDATE SKIP LOCKED
    );
  END IF;
  RETURN v_xid;
END;
$$;

CREATE OR REPLACE FUNCTION app.set_request_context(p_user_id uuid, p_tenant_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text;
  v_suspended timestamptz;
  v_xid xid8;
BEGIN
  IF p_user_id IS NULL OR p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'user and tenant are required' USING ERRCODE = '22023';
  END IF;
  v_xid := app.context_claim();

  SELECT tm.role::text, t.suspended_at INTO v_role, v_suspended
  FROM public.tenant_memberships tm
  JOIN public.users u ON u.id = tm.user_id
  JOIN public.tenants t ON t.id = tm.tenant_id
  WHERE tm.user_id = p_user_id
    AND tm.tenant_id = p_tenant_id
    AND u.deleted_at IS NULL;

  IF v_role IS NULL THEN
    RAISE EXCEPTION 'no active membership for this tenant' USING ERRCODE = '42501';
  END IF;
  IF v_suspended IS NOT NULL THEN
    RAISE EXCEPTION 'workspace is suspended' USING ERRCODE = 'OM082';
  END IF;

  PERFORM pg_catalog.set_config('app.current_tenant_id', p_tenant_id::text, true);
  PERFORM pg_catalog.set_config('app.current_user_id', p_user_id::text, true);
  PERFORM pg_catalog.set_config('app.current_role', v_role, true);
  PERFORM pg_catalog.set_config('app.impersonation_id', '', true);
  PERFORM pg_catalog.set_config('app.ctx_sig',
    app.context_sig(v_xid::text || '|' || p_tenant_id::text || '|' || p_user_id::text || '|' || v_role), true);
  RETURN v_role;
END;
$$;

-- The impersonation id is part of the signed payload: adding, changing or clearing it in a session
-- invalidates the whole context.
CREATE OR REPLACE FUNCTION app.verified_context()
RETURNS TABLE (tenant_id uuid, user_id uuid, role text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t text := coalesce(current_setting('app.current_tenant_id', true), '');
  v_u text := coalesce(current_setting('app.current_user_id', true), '');
  v_r text := coalesce(current_setting('app.current_role', true), '');
  v_i text := coalesce(current_setting('app.impersonation_id', true), '');
  v_s text := coalesce(current_setting('app.ctx_sig', true), '');
  v_xid xid8 := pg_catalog.pg_current_xact_id_if_assigned();
BEGIN
  IF v_t = '' OR v_u = '' OR v_r = '' OR v_s = '' OR v_xid IS NULL THEN
    RETURN;
  END IF;
  IF v_s IS DISTINCT FROM app.context_sig(v_xid::text || '|' || v_t || '|' || v_u || '|' || v_r
                                          || CASE WHEN v_i = '' THEN '' ELSE '|imp:' || v_i END) THEN
    RETURN;
  END IF;
  tenant_id := v_t::uuid;
  user_id := v_u::uuid;
  role := v_r;
  RETURN NEXT;
END;
$$;

-- NULL outside a verified impersonation context.
CREATE FUNCTION app.current_impersonation_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT nullif(current_setting('app.impersonation_id', true), '')::uuid FROM app.verified_context();
$$;

-- Support context: tenant_admin rights in one workspace for a platform admin, for as long as the
-- impersonation session is live. Suspended workspaces stay reachable (support must be able to look).
CREATE FUNCTION app.set_impersonation_context(p_user_id uuid, p_auth_session uuid, p_tenant_id uuid, p_session_hash text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
  v_xid xid8;
BEGIN
  v_xid := app.context_claim();
  IF NOT app.is_platform_admin(p_user_id) THEN
    RAISE EXCEPTION 'platform admin required' USING ERRCODE = '42501';
  END IF;
  SELECT s.id INTO v_id FROM public.impersonation_sessions s
  WHERE s.session_hash = p_session_hash AND s.actor_user_id = p_user_id AND s.auth_session_id = p_auth_session
    AND s.tenant_id = p_tenant_id AND s.ended_at IS NULL AND s.expires_at > pg_catalog.now();
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'impersonation session is not active' USING ERRCODE = 'OM083';
  END IF;
  PERFORM pg_catalog.set_config('app.current_tenant_id', p_tenant_id::text, true);
  PERFORM pg_catalog.set_config('app.current_user_id', p_user_id::text, true);
  PERFORM pg_catalog.set_config('app.current_role', 'tenant_admin', true);
  PERFORM pg_catalog.set_config('app.impersonation_id', v_id::text, true);
  PERFORM pg_catalog.set_config('app.ctx_sig', app.context_sig(v_xid::text || '|' || p_tenant_id::text || '|' || p_user_id::text
                                || '|tenant_admin|imp:' || v_id::text), true);
  RETURN 'tenant_admin';
END;
$$;

CREATE FUNCTION app.set_impersonation_context_jwt(p_access_token text, p_tenant_id uuid, p_session_hash text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
BEGIN
  SELECT vt.user_id, vt.session_id INTO v_t FROM app.verify_access_token(p_access_token) vt;
  RETURN app.set_impersonation_context(v_t.user_id, v_t.session_id, p_tenant_id, p_session_hash);
END;
$$;

-- What the shell needs to resolve the target workspace; no row when the session is not live.
CREATE FUNCTION app.session_impersonation(p_access_token text, p_session_hash text)
RETURNS TABLE (session_id uuid, tenant_id uuid, tenant_name text, tenant_slug text, onboarding_completed boolean, expires_at timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.id, t.id, t.name, t.slug, t.onboarding_completed_at IS NOT NULL, s.expires_at
  FROM app.verify_access_token(p_access_token) vt
  JOIN public.impersonation_sessions s ON s.actor_user_id = vt.user_id AND s.auth_session_id = vt.session_id
  JOIN public.tenants t ON t.id = s.tenant_id
  WHERE s.session_hash = p_session_hash AND s.ended_at IS NULL AND s.expires_at > pg_catalog.now()
    AND app.is_platform_admin(vt.user_id);
$$;

-- Serialises a write with a concurrent stop / platform-admin removal.
CREATE FUNCTION app.impersonation_assert_live()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM 1 FROM public.impersonation_sessions s
  WHERE s.id = app.current_impersonation_id() AND s.ended_at IS NULL AND s.expires_at > pg_catalog.clock_timestamp()
  FOR SHARE;
  IF NOT FOUND OR NOT app.is_platform_admin(app.current_app_user_id()) THEN
    RAISE EXCEPTION 'impersonation session is not active' USING ERRCODE = 'OM083';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION app.require_role_locked(p_roles text[])
RETURNS text
LANGUAGE plpgsql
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
  -- No membership row exists for an impersonating platform admin: the session row is the grant.
  IF app.current_impersonation_id() IS NOT NULL THEN
    PERFORM app.impersonation_assert_live();
    RETURN app.current_role();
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

-- Used only by member management and self-service plan changes: never available to support.
CREATE OR REPLACE FUNCTION app.require_tenant_admin()
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
BEGIN
  IF app.current_impersonation_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not available while impersonating' USING ERRCODE = 'OM085';
  END IF;
  IF app.current_role() IS DISTINCT FROM 'tenant_admin' THEN
    RAISE EXCEPTION 'tenant_admin role required' USING ERRCODE = '42501';
  END IF;
  SELECT tm.role::text INTO v_role
  FROM public.tenant_memberships tm
  JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
  WHERE tm.tenant_id = v_tenant AND tm.user_id = app.current_app_user_id()
  FOR SHARE OF tm;
  IF v_role IS DISTINCT FROM 'tenant_admin' THEN
    RAISE EXCEPTION 'tenant_admin role required' USING ERRCODE = '42501';
  END IF;
  RETURN v_tenant;
END;
$$;

-- Accounts, memberships, billing and stored third-party secrets are off limits while impersonating.
-- Arguments: the protected columns; none = every write to the table.
CREATE FUNCTION app.tg_block_impersonation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_new jsonb;
  v_old jsonb;
  v_col text;
BEGIN
  IF app.current_impersonation_id() IS NOT NULL THEN
    IF TG_NARGS = 0 THEN
      RAISE EXCEPTION 'not available while impersonating' USING ERRCODE = 'OM085';
    END IF;
    v_new := CASE WHEN TG_OP = 'DELETE' THEN '{}'::jsonb ELSE to_jsonb(NEW) END;
    v_old := CASE WHEN TG_OP = 'INSERT' THEN '{}'::jsonb ELSE to_jsonb(OLD) END;
    FOREACH v_col IN ARRAY TG_ARGV LOOP
      IF nullif(v_new->v_col, 'null'::jsonb) IS DISTINCT FROM nullif(v_old->v_col, 'null'::jsonb) THEN
        RAISE EXCEPTION 'not available while impersonating' USING ERRCODE = 'OM085';
      END IF;
    END LOOP;
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
CREATE TRIGGER users_01_impersonation BEFORE INSERT OR UPDATE OR DELETE ON public.users
  FOR EACH ROW EXECUTE FUNCTION app.tg_block_impersonation();
CREATE TRIGGER tenant_memberships_01_impersonation BEFORE INSERT OR UPDATE OR DELETE ON public.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION app.tg_block_impersonation();
CREATE TRIGGER tenant_invitations_01_impersonation BEFORE INSERT OR UPDATE OR DELETE ON public.tenant_invitations
  FOR EACH ROW EXECUTE FUNCTION app.tg_block_impersonation();
CREATE TRIGGER subscriptions_01_impersonation BEFORE INSERT OR UPDATE OR DELETE ON public.subscriptions
  FOR EACH ROW EXECUTE FUNCTION app.tg_block_impersonation();
CREATE TRIGGER channel_connections_01_impersonation BEFORE INSERT OR UPDATE OR DELETE ON public.channel_connections
  FOR EACH ROW EXECUTE FUNCTION app.tg_block_impersonation('credentials_ciphertext', 'webhook_secret_ciphertext');
CREATE TRIGGER courier_connections_01_impersonation BEFORE INSERT OR UPDATE OR DELETE ON public.courier_connections
  FOR EACH ROW EXECUTE FUNCTION app.tg_block_impersonation('credentials_ciphertext', 'webhook_secret_ciphertext');
CREATE TRIGGER notification_channel_configs_01_impersonation BEFORE INSERT OR UPDATE OR DELETE ON public.notification_channel_configs
  FOR EACH ROW EXECUTE FUNCTION app.tg_block_impersonation('credentials_ciphertext', 'target');

-- Own profile row (an impersonating admin is not a member of the target workspace).
CREATE POLICY users_select_self ON public.users FOR SELECT TO app_runtime
  USING (id = (SELECT app.current_app_user_id()));

-- ---------------------------------------------------------------------------
-- Platform actor (super_admin control plane)
-- ---------------------------------------------------------------------------
CREATE FUNCTION app.platform_actor()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_u text := coalesce(current_setting('app.platform_actor', true), '');
  v_a text := coalesce(current_setting('app.platform_auth_session', true), '');
  v_s text := coalesce(current_setting('app.platform_sig', true), '');
  v_xid xid8 := pg_catalog.pg_current_xact_id_if_assigned();
BEGIN
  IF v_u = '' OR v_s = '' OR v_xid IS NULL
     OR v_s IS DISTINCT FROM app.context_sig('platform|' || v_xid::text || '|' || v_u || '|' || v_a) THEN
    RETURN NULL;
  END IF;
  RETURN v_u::uuid;
END;
$$;

CREATE FUNCTION app.set_platform_context(p_user_id uuid, p_auth_session uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_xid xid8;
BEGIN
  v_xid := app.context_claim();
  IF p_user_id IS NULL OR p_auth_session IS NULL OR NOT app.is_platform_admin(p_user_id) THEN
    RAISE EXCEPTION 'super_admin required' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.set_config('app.platform_actor', p_user_id::text, true);
  PERFORM pg_catalog.set_config('app.platform_auth_session', p_auth_session::text, true);
  PERFORM pg_catalog.set_config('app.platform_sig',
    app.context_sig('platform|' || v_xid::text || '|' || p_user_id::text || '|' || p_auth_session::text), true);
  RETURN p_user_id;
END;
$$;

CREATE FUNCTION app.set_platform_context_jwt(p_access_token text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
BEGIN
  SELECT vt.user_id, vt.session_id INTO v_t FROM app.verify_access_token(p_access_token) vt;
  RETURN app.set_platform_context(v_t.user_id, v_t.session_id);
END;
$$;

-- First statement of every /admin RPC. Re-reads the grant under lock; p_write also refuses while the
-- actor has a live impersonation session, whatever cookies the request carries.
CREATE FUNCTION app.require_super_admin(p_write boolean DEFAULT true)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := app.platform_actor();
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'super_admin required' USING ERRCODE = '42501';
  END IF;
  PERFORM 1 FROM public.platform_admins pa JOIN public.users u ON u.id = pa.user_id AND u.deleted_at IS NULL
  WHERE pa.user_id = v_actor FOR SHARE OF pa;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'super_admin required' USING ERRCODE = '42501';
  END IF;
  IF p_write AND EXISTS (SELECT 1 FROM public.impersonation_sessions s
                         WHERE s.actor_user_id = v_actor AND s.ended_at IS NULL AND s.expires_at > pg_catalog.now()) THEN
    RAISE EXCEPTION 'stop impersonating first' USING ERRCODE = 'OM084';
  END IF;
  RETURN v_actor;
END;
$$;

CREATE FUNCTION app.require_reason(p_reason text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v text := pg_catalog.btrim(coalesce(p_reason, ''));
BEGIN
  IF pg_catalog.char_length(v) NOT BETWEEN 5 AND 500 THEN
    RAISE EXCEPTION 'a reason is required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  RETURN v;
END;
$$;

-- ---------------------------------------------------------------------------
-- Audit log: impersonated and platform actors
-- ---------------------------------------------------------------------------
-- Same redaction, timestamp and actor rules as migration 015. Added: any row a user writes under an
-- impersonation context is stamped with the real actor, and platform rows need the signed actor.
CREATE OR REPLACE FUNCTION app.audit_logs_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_imp uuid := app.current_impersonation_id();
  v_actor uuid := app.current_app_user_id();
BEGIN
  IF v_actor IS NULL AND current_user = 'audit_writer' THEN
    v_actor := app.platform_actor();  -- EXECUTE is held by audit_writer only
  END IF;
  NEW.created_at := pg_catalog.now();
  NEW.actor_type := coalesce(NEW.actor_type, 'user');
  NEW.status := coalesce(NEW.status, 'success');
  NEW.old_values := app.redact_audit_json(coalesce(NEW.old_values, '{}'::jsonb));
  NEW.new_values := app.redact_audit_json(coalesce(NEW.new_values, '{}'::jsonb));
  NEW.metadata := app.redact_audit_json(coalesce(NEW.metadata, '{}'::jsonb));
  -- otp / pin only as whole words, so "Updated shipping address" is kept.
  IF NEW.summary ~* '(password|passwd|token|secret|api[_-]?key|private[_-]?key|credential|authorization|cookie|jwt|service[_-]?role)'
     OR NEW.summary ~* '(^|[^a-z0-9])(otp|m?pin(?![_[:space:]-]?code))([^a-z0-9]|$)' THEN
    NEW.summary := '[redacted]';
  END IF;
  IF v_imp IS NOT NULL AND NEW.actor_type = 'user' THEN
    NEW.actor_type := 'impersonated_admin';
    NEW.impersonator_id := app.current_app_user_id();
    NEW.metadata := NEW.metadata || pg_catalog.jsonb_build_object(
      'impersonated_by', app.current_app_user_id(), 'impersonation_session_id', v_imp);
  ELSIF NEW.actor_type = 'impersonated_admin' THEN
    RAISE EXCEPTION 'impersonated audit rows are not writable from this path' USING ERRCODE = '42501';
  END IF;
  IF NEW.actor_type IN ('user', 'impersonated_admin')
     AND NEW.actor_user_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'audit actor must match the verified session user' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP POLICY audit_logs_insert ON public.audit_logs;
CREATE POLICY audit_logs_insert ON public.audit_logs FOR INSERT
  WITH CHECK (
    app.tenant_matches(tenant_id)
    AND status IN ('success', 'denied', 'failed')
    AND actor_user_id IS NOT NULL
    AND actor_user_id = (SELECT app.current_app_user_id())
    AND CASE WHEN (SELECT app.current_impersonation_id()) IS NULL
             THEN actor_type = 'user' AND impersonator_id IS NULL
             ELSE actor_type = 'impersonated_admin' AND impersonator_id = actor_user_id END
  );
CREATE POLICY audit_logs_platform_insert ON public.audit_logs FOR INSERT TO audit_writer
  WITH CHECK (
    actor_type = 'user' AND actor_user_id = (SELECT app.platform_actor()) AND impersonator_id IS NULL
    AND status IN ('success', 'denied', 'failed') AND action ~ '^(admin|impersonation)\.[a-z_]{3,60}$'
  );

-- Cron has no signed-in user: one narrow 'system' row per scan that raised something.
CREATE POLICY audit_logs_risk_scan_insert ON public.audit_logs FOR INSERT TO audit_writer
  WITH CHECK (
    actor_type = 'system' AND actor_user_id IS NULL AND impersonator_id IS NULL
    AND status = 'success' AND action = 'risk.scan_completed'
  );

CREATE FUNCTION app.audit_risk_scan(p_tenant uuid, p_raised integer)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.audit_logs (tenant_id, actor_user_id, actor_type, action, entity_type, summary, status, metadata)
  VALUES (p_tenant, NULL, 'system', 'risk.scan_completed', 'risk_settings', 'Scheduled risk scan raised alerts', 'success',
          jsonb_build_object('raised', p_raised));
$$;

CREATE FUNCTION app.platform_audit(
  p_tenant uuid, p_action text, p_entity_type text, p_entity_id text, p_summary text,
  p_old jsonb, p_new jsonb, p_metadata jsonb, p_status text DEFAULT 'success')
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.audit_logs (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, summary, status,
                                 old_values, new_values, metadata)
  VALUES (p_tenant, app.platform_actor(), 'user', p_action, p_entity_type, p_entity_id, p_summary, p_status,
          coalesce(p_old, '{}'::jsonb), coalesce(p_new, '{}'::jsonb), coalesce(p_metadata, '{}'::jsonb));
$$;

-- Bootstrap: memberships plus the suspension flag (a suspended workspace cannot be entered).
DROP FUNCTION app.session_bootstrap(text);
CREATE FUNCTION app.session_bootstrap(p_access_token text)
RETURNS TABLE (
  user_id uuid, email text, full_name text, is_platform_admin boolean, tenant_id uuid, tenant_name text,
  tenant_slug text, role text, onboarding_completed boolean, tenant_suspended boolean
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT
    vt.user_id,
    vt.email,
    pu.full_name,
    app.is_platform_admin(vt.user_id),
    t.id,
    t.name,
    t.slug,
    tm.role::text,
    (t.onboarding_completed_at IS NOT NULL),
    (t.suspended_at IS NOT NULL)
  FROM app.verify_access_token(p_access_token) vt
  JOIN public.users pu ON pu.id = vt.user_id
  LEFT JOIN public.tenant_memberships tm ON tm.user_id = vt.user_id
  LEFT JOIN public.tenants t ON t.id = tm.tenant_id
  ORDER BY t.name NULLS LAST, t.id;
$$;

-- ===========================================================================
-- F. Plan limits with platform overrides, global feature flags
-- ===========================================================================
-- Override row > plan limit. NULL = unlimited. Callers inside a tenant context can only ask about it.
CREATE FUNCTION app.effective_limit(p_tenant uuid, p_metric text, p_plan_limit bigint)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ctx uuid := app.current_tenant_id();
  v_limit bigint;
BEGIN
  IF v_ctx IS NOT NULL AND v_ctx IS DISTINCT FROM p_tenant THEN
    RAISE EXCEPTION 'cannot read limits of another workspace' USING ERRCODE = '42501';
  END IF;
  SELECT o.limit_value INTO v_limit FROM public.platform_overrides o
  WHERE o.tenant_id = p_tenant AND o.metric_key = p_metric;
  RETURN CASE WHEN FOUND THEN v_limit ELSE p_plan_limit END;
END;
$$;

CREATE OR REPLACE FUNCTION app.feature_enabled(p_flag text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  -- Workspace flag > platform-wide flag > on.
  SELECT coalesce(
    (SELECT f.enabled FROM public.feature_flags f
     WHERE f.tenant_id = (SELECT app.current_tenant_id()) AND f.flag_key = p_flag),
    (SELECT g.enabled FROM public.platform_feature_flags g WHERE g.flag_key = p_flag),
    true);
$$;

CREATE OR REPLACE FUNCTION app.tg_enforce_plan_quota()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_metric text := TG_ARGV[0];
  v_plan record;
  v_limit bigint;
  v_used bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND r.rolbypassrls) THEN
    RETURN NEW;
  END IF;

  -- Marketplace ingestion by the queue worker (app.order_apply_sync_result pins p_tenant in every statement):
  -- the order already exists on the marketplace, so it is counted (it is a row) but never refused.
  IF v_metric = 'monthly_orders' AND current_user = 'ledger_writer'
     AND pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') THEN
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

  -- Unlimited order plans (Founder/Internal): no per-tenant lock on the checkout hot path.
  IF v_metric = 'monthly_orders' THEN
    SELECT p.max_monthly_orders AS lim, s.status, s.trial_ends_at INTO v_plan
    FROM public.subscriptions s
    JOIN public.plans p ON p.id = s.plan_id
    WHERE s.tenant_id = NEW.tenant_id AND s.status IN ('trialing', 'active', 'past_due')
    ORDER BY s.created_at DESC
    LIMIT 1;
    IF FOUND AND app.effective_limit(NEW.tenant_id, v_metric, v_plan.lim) IS NULL
       AND NOT (v_plan.status = 'trialing' AND v_plan.trial_ends_at IS NOT NULL AND v_plan.trial_ends_at <= pg_catalog.now()) THEN
      RETURN NEW;
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('plan_quota:' || NEW.tenant_id::text, 0));

  SELECT p.max_warehouses, p.max_channels, p.max_staff_seats, p.max_skus, p.max_monthly_orders,
         p.max_pos_registers, s.status, s.trial_ends_at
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
  ELSIF v_metric = 'monthly_orders' THEN
    v_limit := v_plan.max_monthly_orders;
    SELECT count(*) INTO v_used FROM public.orders o
    WHERE o.tenant_id = NEW.tenant_id AND o.deleted_at IS NULL
      AND o.created_at >= pg_catalog.date_trunc('month', pg_catalog.now());
  ELSIF v_metric = 'pos_registers' THEN
    v_limit := v_plan.max_pos_registers;
    SELECT count(*) INTO v_used FROM public.pos_registers r
    WHERE r.tenant_id = NEW.tenant_id AND r.is_active;
  ELSE
    RAISE EXCEPTION 'unknown quota metric %', v_metric USING ERRCODE = '22023';
  END IF;
  v_limit := app.effective_limit(NEW.tenant_id, v_metric, v_limit);

  IF v_limit IS NOT NULL AND v_used >= v_limit THEN
    RAISE EXCEPTION 'plan quota exceeded for %', v_metric
      USING ERRCODE = 'OM011', DETAIL = pg_catalog.format('%s of %s used', v_used, v_limit);
  END IF;
  RETURN NEW;
END;
$$;

-- The other three places that read a plan limit.
SELECT app.p8_patch_function('app.rpc_catalog_import(jsonb, boolean, text)'::regprocedure,
  'SELECT p.max_skus INTO v_limit', 'SELECT app.effective_limit(v_tenant, ''skus'', p.max_skus) INTO v_limit');
SELECT app.p8_patch_function('app.notify_claim_jobs(integer, integer, uuid, boolean)'::regprocedure,
  'SELECT CASE WHEN p.is_internal THEN NULL ELSE coalesce(p.whatsapp_credits_monthly, 0) END INTO v_limit',
  'SELECT app.effective_limit(v_row.tenant_id, ''metered_messages'', CASE WHEN p.is_internal THEN NULL ELSE coalesce(p.whatsapp_credits_monthly, 0) END) INTO v_limit');
SELECT app.p8_patch_function('app.rpc_change_plan(text, text, text)'::regprocedure,
  'SET limit_value = v_target.max_monthly_orders', 'SET limit_value = app.effective_limit(v_tenant, ''monthly_orders'', v_target.max_monthly_orders)');

-- ===========================================================================
-- G. Procurement RPCs (owner ledger_writer)
-- ===========================================================================
-- Stale-tab check at the millisecond precision JavaScript dates carry.
CREATE FUNCTION app.assert_fresh(p_current timestamptz, p_expected timestamptz)
RETURNS void
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
BEGIN
  IF p_expected IS NULL
     OR pg_catalog.date_trunc('milliseconds', p_current) IS DISTINCT FROM pg_catalog.date_trunc('milliseconds', p_expected) THEN
    RAISE EXCEPTION 'record changed since it was loaded' USING ERRCODE = 'OM041';
  END IF;
END;
$$;

CREATE FUNCTION app.rpc_supplier_save(p jsonb, p_supplier_id uuid, p_expected_updated_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_id uuid := p_supplier_id;
  v_row record;
  v_e jsonb;
  v_pid uuid;
  v_seen uuid[] := '{}'::uuid[];
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF v_id IS NULL THEN
    INSERT INTO public.suppliers (tenant_id, name, currency, contact, tax_id, payment_terms_days, lead_time_days, notes, created_by)
    VALUES (v_tenant, pg_catalog.btrim(p->>'name'), p->>'currency', coalesce(p->'contact', '{}'::jsonb), p->>'tax_id',
            coalesce((p->>'payment_terms_days')::integer, 30), coalesce((p->>'lead_time_days')::integer, 7), p->>'notes',
            app.current_app_user_id())
    RETURNING id INTO v_id;
  ELSE
    SELECT s.id, s.updated_at INTO v_row FROM public.suppliers s
    WHERE s.tenant_id = v_tenant AND s.id = v_id AND s.deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'supplier not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_id';
    END IF;
    PERFORM app.assert_fresh(v_row.updated_at, p_expected_updated_at);
    UPDATE public.suppliers s SET
      name = pg_catalog.btrim(p->>'name'), currency = p->>'currency', contact = coalesce(p->'contact', '{}'::jsonb), tax_id = p->>'tax_id',
      payment_terms_days = coalesce((p->>'payment_terms_days')::integer, 30),
      lead_time_days = coalesce((p->>'lead_time_days')::integer, 7), notes = p->>'notes'
    WHERE s.tenant_id = v_tenant AND s.id = v_id;
  END IF;

  -- "products" present = the full supplied-SKU list; absent = unchanged.
  IF jsonb_typeof(p->'products') = 'array' THEN
    IF jsonb_array_length(p->'products') > 500 THEN
      RAISE EXCEPTION 'too many supplied products' USING ERRCODE = '22023', DETAIL = 'products';
    END IF;
    FOR v_e IN SELECT e.value FROM jsonb_array_elements(p->'products') e LOOP
      v_pid := (v_e->>'product_id')::uuid;
      IF v_pid IS NULL OR v_pid = ANY (v_seen) THEN
        RAISE EXCEPTION 'duplicate product' USING ERRCODE = '22023', DETAIL = 'products';
      END IF;
      v_seen := v_seen || v_pid;
      IF EXISTS (SELECT 1 FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.id = v_pid AND (pr.is_bundle OR NOT pr.track_inventory)) THEN
        RAISE EXCEPTION 'product does not hold stock' USING ERRCODE = 'OM022', DETAIL = 'products';
      END IF;
      INSERT INTO public.supplier_products AS sp (tenant_id, supplier_id, product_id, supplier_sku, default_price, lead_time_days, is_preferred)
      VALUES (v_tenant, v_id, v_pid, nullif(v_e->>'supplier_sku', ''),
              CASE WHEN v_e->>'default_price' IS NULL THEN NULL ELSE app.json_decimal(v_e->'default_price', 'products') END,
              (v_e->>'lead_time_days')::integer, coalesce((v_e->>'is_preferred')::boolean, false))
      ON CONFLICT (tenant_id, supplier_id, product_id) DO UPDATE SET
        supplier_sku = EXCLUDED.supplier_sku, default_price = EXCLUDED.default_price,
        lead_time_days = EXCLUDED.lead_time_days, is_preferred = EXCLUDED.is_preferred;
    END LOOP;
    DELETE FROM public.supplier_products sp WHERE sp.tenant_id = v_tenant AND sp.supplier_id = v_id AND NOT (sp.product_id = ANY (v_seen));
  END IF;
  RETURN jsonb_build_object('supplier_id', v_id, 'created', p_supplier_id IS NULL);
END;
$$;

CREATE FUNCTION app.rpc_supplier_delete(p_supplier_id uuid, p_expected_updated_at timestamptz)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_row record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT s.id, s.updated_at INTO v_row FROM public.suppliers s
  WHERE s.tenant_id = v_tenant AND s.id = p_supplier_id AND s.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'supplier not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_id';
  END IF;
  PERFORM app.assert_fresh(v_row.updated_at, p_expected_updated_at);
  IF EXISTS (SELECT 1 FROM public.purchase_orders po WHERE po.tenant_id = v_tenant AND po.supplier_id = p_supplier_id
             AND po.deleted_at IS NULL AND po.status IN ('draft', 'sent', 'partially_received')) THEN
    RAISE EXCEPTION 'supplier has open purchase orders' USING ERRCODE = 'OM086', DETAIL = 'open_purchase_orders';
  END IF;
  UPDATE public.suppliers s SET deleted_at = pg_catalog.now() WHERE s.tenant_id = v_tenant AND s.id = p_supplier_id;
END;
$$;

-- Create (idempotent by key) or edit a draft purchase order. Every amount is computed here.
--   landed unit cost = (line subtotal + share of shipping) / quantity * exchange rate, tax excluded.
CREATE FUNCTION app.rpc_po_save(p jsonb, p_po_id uuid, p_expected_updated_at timestamptz, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_prior jsonb;
  v_id uuid := p_po_id;
  v_po record;
  v_sup record;
  v_number text;
  v_cur text := p->>'currency';
  v_base text;
  v_rate numeric;
  v_minor integer;
  v_ship numeric;
  v_sub numeric := 0;
  v_tax numeric := 0;
  v_qty_total numeric := 0;
  v_total numeric;
  v_e jsonb;
  v_n integer := 0;
  v_seen uuid[] := '{}'::uuid[];
  v_prod record;
  v_qty numeric;
  v_price numeric;
  v_tr numeric;
  v_ls numeric;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_po_id IS NULL THEN
    v_prior := app.doc_begin(v_tenant, 'po_create', p_key, p);
    IF v_prior IS NOT NULL THEN
      RETURN v_prior || jsonb_build_object('replayed', true);
    END IF;
  END IF;

  -- Refuse foreign references before taking any lock.
  SELECT s.id INTO v_sup FROM public.suppliers s
  WHERE s.tenant_id = v_tenant AND s.id = (p->>'supplier_id')::uuid AND s.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'supplier not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = (p->>'warehouse_id')::uuid) THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'warehouse_id';
  END IF;
  IF jsonb_typeof(p->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'lines') NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'a purchase order needs 1 to 200 lines' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;

  IF p_po_id IS NOT NULL THEN
    SELECT po.id, po.status, po.updated_at, po.po_number INTO v_po FROM public.purchase_orders po
    WHERE po.tenant_id = v_tenant AND po.id = p_po_id AND po.deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'purchase order not found' USING ERRCODE = 'OM002', DETAIL = 'purchase_order_id';
    END IF;
    PERFORM app.assert_fresh(v_po.updated_at, p_expected_updated_at);
    IF v_po.status <> 'draft' THEN
      RAISE EXCEPTION 'only drafts can be edited' USING ERRCODE = 'OM080', DETAIL = v_po.status;
    END IF;
    v_number := v_po.po_number;
  END IF;
  -- Serialises with rpc_supplier_delete, which counts open purchase orders.
  PERFORM 1 FROM public.suppliers s WHERE s.tenant_id = v_tenant AND s.id = v_sup.id AND s.deleted_at IS NULL FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'supplier not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_id';
  END IF;

  IF v_cur IS NULL OR v_cur !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'invalid currency' USING ERRCODE = '22023', DETAIL = 'currency';
  END IF;
  v_base := pg_catalog.btrim(app.tenant_base_currency(v_tenant));
  IF v_cur = v_base THEN
    v_rate := 1;
  ELSIF p->>'exchange_rate' IS NULL THEN
    v_rate := app.fx_rate(v_tenant, v_cur, v_base);
  ELSIF p->>'exchange_rate' !~ '^[0-9]{1,7}(\.[0-9]{1,10})?$' OR (p->>'exchange_rate')::numeric <= 0 THEN
    RAISE EXCEPTION 'invalid exchange rate' USING ERRCODE = '22023', DETAIL = 'exchange_rate';
  ELSE
    v_rate := (p->>'exchange_rate')::numeric;
  END IF;
  v_minor := app.currency_minor_units(v_cur);
  v_ship := app.assert_money(app.json_decimal(coalesce(p->'shipping_total', '"0"'::jsonb), 'shipping_total'), v_cur, 'shipping_total');

  IF v_id IS NULL THEN
    v_number := app.doc_next_number(v_tenant, 'purchase_order');
    INSERT INTO public.purchase_orders (tenant_id, supplier_id, po_number, status, currency, base_currency, exchange_rate, warehouse_id, created_by)
    VALUES (v_tenant, v_sup.id, v_number, 'draft', v_cur, v_base, v_rate, (p->>'warehouse_id')::uuid, app.current_app_user_id())
    RETURNING id INTO v_id;
  ELSE
    DELETE FROM public.purchase_order_items i WHERE i.tenant_id = v_tenant AND i.purchase_order_id = v_id;
  END IF;

  FOR v_e IN SELECT e.value FROM jsonb_array_elements(p->'lines') WITH ORDINALITY e(value, n) ORDER BY e.n LOOP
    v_n := v_n + 1;
    SELECT pr.id, pr.sku, pr.name, pr.is_bundle, pr.track_inventory INTO v_prod FROM public.products pr
    WHERE pr.tenant_id = v_tenant AND pr.id = (v_e->>'product_id')::uuid AND pr.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'lines';
    END IF;
    -- Combos are virtual: order their components instead.
    IF v_prod.is_bundle OR NOT v_prod.track_inventory THEN
      RAISE EXCEPTION 'product does not hold stock' USING ERRCODE = 'OM022', DETAIL = v_prod.sku;
    END IF;
    IF v_prod.id = ANY (v_seen) THEN
      RAISE EXCEPTION 'a product can appear on one line only' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    v_seen := v_seen || v_prod.id;
    v_qty := app.stock_check_qty(app.json_decimal(v_e->'quantity', 'lines'), false);
    v_price := app.json_decimal(v_e->'unit_price', 'lines');
    v_tr := app.json_decimal(coalesce(v_e->'tax_rate', '"0"'::jsonb), 'lines');
    IF v_tr > 100 THEN
      RAISE EXCEPTION 'invalid tax rate' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    v_ls := pg_catalog.round(v_qty * v_price, v_minor);
    IF v_ls >= 10000000000 THEN
      RAISE EXCEPTION 'line amount too large' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    INSERT INTO public.purchase_order_items (tenant_id, purchase_order_id, line_no, product_id, sku, name, supplier_sku, quantity_ordered,
                                             unit_price, tax_rate, line_subtotal, tax_amount, line_total, landed_unit_cost_base)
    VALUES (v_tenant, v_id, v_n, v_prod.id, v_prod.sku, v_prod.name, nullif(v_e->>'supplier_sku', ''), v_qty, v_price, v_tr, v_ls,
            pg_catalog.round(v_ls * v_tr / 100, v_minor), v_ls + pg_catalog.round(v_ls * v_tr / 100, v_minor), 0);
    v_sub := v_sub + v_ls;
    v_tax := v_tax + pg_catalog.round(v_ls * v_tr / 100, v_minor);
    v_qty_total := v_qty_total + v_qty;
  END LOOP;
  v_total := v_sub + v_tax + v_ship;
  IF v_total >= 10000000000 OR v_total * v_rate >= 10000000000 THEN
    RAISE EXCEPTION 'purchase order total too large' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;

  -- Shipping by line value (by quantity when every line is free). One rounding, at the end.
  UPDATE public.purchase_order_items i SET landed_unit_cost_base = pg_catalog.round(
    CASE WHEN v_sub > 0 THEN i.line_subtotal * (v_sub + v_ship) * v_rate / (v_sub * i.quantity_ordered)
         ELSE v_ship * v_rate / v_qty_total END, 4)
  WHERE i.tenant_id = v_tenant AND i.purchase_order_id = v_id;

  UPDATE public.purchase_orders po SET
    supplier_id = v_sup.id, warehouse_id = (p->>'warehouse_id')::uuid, currency = v_cur, base_currency = v_base, exchange_rate = v_rate,
    subtotal = v_sub, tax_total = v_tax, shipping_total = v_ship, total = v_total,
    base_total = pg_catalog.round(v_total * v_rate, app.currency_minor_units(v_base)),
    expected_at = (p->>'expected_at')::date, notes = p->>'notes'
  WHERE po.tenant_id = v_tenant AND po.id = v_id;

  v_result := jsonb_build_object('purchase_order_id', v_id, 'po_number', v_number, 'total', v_total::numeric(14, 4)::text,
                                 'currency', v_cur, 'exchange_rate', v_rate::text);
  IF p_po_id IS NULL THEN
    PERFORM app.doc_commit(v_tenant, 'po_create', p_key, p, v_result);
  END IF;
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_po_transition(p_po_id uuid, p_action text, p_reason text, p_expected_updated_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_po public.purchase_orders;
  v_new text;
  v_terms integer;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT po.* INTO v_po FROM public.purchase_orders po
  WHERE po.tenant_id = v_tenant AND po.id = p_po_id AND po.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'purchase order not found' USING ERRCODE = 'OM002', DETAIL = 'purchase_order_id';
  END IF;
  PERFORM app.assert_fresh(v_po.updated_at, p_expected_updated_at);
  IF p_action = 'send' AND v_po.status = 'draft' THEN
    v_new := 'sent';
    SELECT s.payment_terms_days INTO v_terms FROM public.suppliers s
    WHERE s.tenant_id = v_tenant AND s.id = v_po.supplier_id AND s.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'supplier not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_id';
    END IF;
    UPDATE public.purchase_orders po SET status = v_new, sent_at = pg_catalog.now(),
      due_date = (pg_catalog.now() AT TIME ZONE 'UTC')::date + v_terms
    WHERE po.tenant_id = v_tenant AND po.id = p_po_id;
  ELSIF p_action = 'cancel' AND v_po.status IN ('draft', 'sent', 'partially_received') THEN
    -- Received goods stay in stock and stay payable; only the open remainder is cancelled.
    v_new := 'cancelled';
    IF pg_catalog.char_length(pg_catalog.btrim(coalesce(p_reason, ''))) NOT BETWEEN 3 AND 300 THEN
      RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
    END IF;
    UPDATE public.purchase_orders po SET status = v_new, cancelled_at = pg_catalog.now(), cancel_reason = pg_catalog.btrim(p_reason)
    WHERE po.tenant_id = v_tenant AND po.id = p_po_id;
  ELSIF p_action = 'delete' AND v_po.status IN ('draft', 'cancelled') THEN
    v_new := 'deleted';
    IF EXISTS (SELECT 1 FROM public.purchase_receipts r WHERE r.tenant_id = v_tenant AND r.purchase_order_id = p_po_id)
       OR EXISTS (SELECT 1 FROM public.supplier_payments sp WHERE sp.tenant_id = v_tenant AND sp.purchase_order_id = p_po_id) THEN
      RAISE EXCEPTION 'purchase order has receipts or payments' USING ERRCODE = 'OM080', DETAIL = 'has_history';
    END IF;
    UPDATE public.purchase_orders po SET deleted_at = pg_catalog.now() WHERE po.tenant_id = v_tenant AND po.id = p_po_id;
  ELSIF p_action IN ('send', 'cancel', 'delete') THEN
    RAISE EXCEPTION 'transition not allowed' USING ERRCODE = 'OM080', DETAIL = v_po.status;
  ELSE
    RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023', DETAIL = 'action';
  END IF;
  RETURN jsonb_build_object('purchase_order_id', p_po_id, 'po_number', v_po.po_number, 'old_status', v_po.status, 'status', v_new);
END;
$$;

-- Goods receiving. Lock order: operation key -> purchase order -> its lines -> products (id order) ->
-- balances (product, warehouse order), the same product-then-balance order as every other stock flow.
-- The product row lock also blocks every ledger write for those SKUs, so the on-hand quantity used for
-- the weighted average cannot move. Neither the arguments, the stored result nor any error carries a cost.
CREATE FUNCTION app.rpc_po_receive(p_po_id uuid, p_lines jsonb, p_warehouse_id uuid, p_reference text, p_notes text, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_po public.purchase_orders;
  v_wh uuid;
  v_op record;
  v_result jsonb;
  v_ids uuid[];
  v_products uuid[];
  v_l record;
  v_leg integer := 0;
  v_on_hand numeric;
  v_new_cost numeric;
  v_receipt uuid := pg_catalog.gen_random_uuid();
  v_no text;
  v_open boolean;
  v_received numeric;
  v_lines jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'nothing to receive' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  -- Foreign references are refused before any lock.
  SELECT coalesce(p_warehouse_id, po.warehouse_id) INTO v_wh FROM public.purchase_orders po
  WHERE po.tenant_id = v_tenant AND po.id = p_po_id AND po.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'purchase order not found' USING ERRCODE = 'OM002', DETAIL = 'purchase_order_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = v_wh) THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'warehouse_id';
  END IF;

  SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'po_receive', p_key,
    jsonb_build_object('purchase_order_id', p_po_id, 'warehouse_id', v_wh, 'lines', p_lines), NULL, p_notes);
  IF v_op.replayed THEN
    SELECT r.result INTO STRICT v_result FROM public.purchase_receipts r
    WHERE r.tenant_id = v_tenant AND r.stock_operation_id = v_op.op_id;
    RETURN v_result || jsonb_build_object('replayed', true);
  END IF;

  SELECT po.* INTO v_po FROM public.purchase_orders po
  WHERE po.tenant_id = v_tenant AND po.id = p_po_id AND po.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'purchase order not found' USING ERRCODE = 'OM002', DETAIL = 'purchase_order_id';
  END IF;
  IF v_po.status NOT IN ('sent', 'partially_received') THEN
    RAISE EXCEPTION 'purchase order is not open for receiving' USING ERRCODE = 'OM080', DETAIL = v_po.status;
  END IF;
  -- Costs are stored in the currency the PO was locked against.
  IF pg_catalog.btrim(app.tenant_base_currency(v_tenant)) IS DISTINCT FROM pg_catalog.btrim(v_po.base_currency) THEN
    RAISE EXCEPTION 'base currency changed since this order was created' USING ERRCODE = 'OM080', DETAIL = 'base_currency';
  END IF;

  SELECT pg_catalog.array_agg((e.value->>'item_id')::uuid) INTO v_ids FROM jsonb_array_elements(p_lines) e;
  IF (SELECT count(DISTINCT x) FROM unnest(v_ids) x) <> jsonb_array_length(p_lines) THEN
    RAISE EXCEPTION 'each line can be received once per receipt' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  PERFORM 1 FROM public.purchase_order_items i
  WHERE i.tenant_id = v_tenant AND i.purchase_order_id = p_po_id ORDER BY i.id FOR UPDATE;
  SELECT pg_catalog.array_agg(i.product_id ORDER BY i.product_id) INTO v_products FROM public.purchase_order_items i
  WHERE i.tenant_id = v_tenant AND i.purchase_order_id = p_po_id AND i.id = ANY (v_ids);
  IF coalesce(cardinality(v_products), 0) <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'purchase order line not found' USING ERRCODE = 'OM002', DETAIL = 'lines';
  END IF;
  PERFORM 1 FROM public.products pr
  WHERE pr.tenant_id = v_tenant AND pr.id = ANY (v_products) AND pr.deleted_at IS NULL ORDER BY pr.id FOR UPDATE;
  IF (SELECT count(*) FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.id = ANY (v_products) AND pr.deleted_at IS NULL)
     <> cardinality(v_products) THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'lines';
  END IF;

  v_no := v_po.po_number || '/R' || (SELECT count(*) + 1 FROM public.purchase_receipts r
                                     WHERE r.tenant_id = v_tenant AND r.purchase_order_id = p_po_id)::text;
  -- Result is written once, complete, so the receipt row stays insert-only.
  SELECT jsonb_agg(jsonb_build_object('item_id', i.id, 'sku', i.sku, 'quantity', q.qty::numeric(14, 4)::text,
           'received_total', (i.quantity_received + q.qty)::numeric(14, 4)::text,
           'remaining', (i.quantity_ordered - i.quantity_received - q.qty)::numeric(14, 4)::text) ORDER BY i.line_no),
         bool_or(i.quantity_received + q.qty > i.quantity_ordered)
    INTO v_lines, v_open
  FROM public.purchase_order_items i
  JOIN (SELECT (e.value->>'item_id')::uuid AS id, app.stock_check_qty(app.json_decimal(e.value->'quantity', 'lines'), false) AS qty
        FROM jsonb_array_elements(p_lines) e) q ON q.id = i.id
  WHERE i.tenant_id = v_tenant AND i.purchase_order_id = p_po_id;
  IF v_open THEN
    RAISE EXCEPTION 'cannot receive more than ordered' USING ERRCODE = 'OM081', DETAIL = 'quantity';
  END IF;
  SELECT bool_or(i.quantity_received + coalesce(q.qty, 0) < i.quantity_ordered) INTO v_open
  FROM public.purchase_order_items i
  LEFT JOIN (SELECT (e.value->>'item_id')::uuid AS id, (e.value->>'quantity')::numeric AS qty FROM jsonb_array_elements(p_lines) e) q ON q.id = i.id
  WHERE i.tenant_id = v_tenant AND i.purchase_order_id = p_po_id;

  v_result := jsonb_build_object('receipt_id', v_receipt, 'receipt_number', v_no, 'purchase_order_id', p_po_id, 'po_number', v_po.po_number,
    'warehouse_id', v_wh, 'status', CASE WHEN v_open THEN 'partially_received' ELSE 'completed' END, 'lines', v_lines);
  INSERT INTO public.purchase_receipts (id, tenant_id, purchase_order_id, receipt_number, warehouse_id, stock_operation_id, reference, notes, result, received_by)
  VALUES (v_receipt, v_tenant, p_po_id, v_no, v_wh, v_op.op_id, nullif(pg_catalog.btrim(p_reference), ''), nullif(pg_catalog.btrim(p_notes), ''),
          v_result, app.current_app_user_id());

  FOR v_l IN
    SELECT i.id, i.product_id, i.landed_unit_cost_base, (e.value->>'quantity')::numeric AS qty
    FROM jsonb_array_elements(p_lines) e
    JOIN public.purchase_order_items i ON i.tenant_id = v_tenant AND i.id = (e.value->>'item_id')::uuid
    ORDER BY i.product_id
  LOOP
    v_leg := v_leg + 1;
    PERFORM app.stock_lock_balances(v_tenant, v_l.product_id, ARRAY[v_wh]);
    -- Everything the workspace owns of this SKU, in every location and bucket, before this receipt.
    SELECT coalesce(sum(b.available + b.reserved + b.damaged + b.in_transit), 0) INTO v_on_hand
    FROM public.stock_balances b WHERE b.tenant_id = v_tenant AND b.product_id = v_l.product_id;

    INSERT INTO public.purchase_receipt_items (tenant_id, purchase_receipt_id, purchase_order_item_id, product_id, quantity,
                                               landed_unit_cost_base, on_hand_before, previous_cost, new_cost)
    SELECT v_tenant, v_receipt, v_l.id, v_l.product_id, v_l.qty, v_l.landed_unit_cost_base, v_on_hand, pr.cost_price,
           CASE WHEN v_on_hand <= 0 OR pr.cost_price IS NULL THEN v_l.landed_unit_cost_base
                ELSE pg_catalog.round((v_on_hand * pr.cost_price + v_l.qty * v_l.landed_unit_cost_base) / (v_on_hand + v_l.qty), 4) END
    FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.id = v_l.product_id
    RETURNING new_cost INTO v_new_cost;

    UPDATE public.products pr SET cost_price = v_new_cost
    WHERE pr.tenant_id = v_tenant AND pr.id = v_l.product_id AND pr.cost_price IS DISTINCT FROM v_new_cost;
    PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_key, v_leg, v_wh, v_l.product_id, 'available', v_l.qty, 'purchase_receipt',
                               NULL, NULL, 'purchase_order', p_po_id::text);
    UPDATE public.purchase_order_items i SET quantity_received = i.quantity_received + v_l.qty
    WHERE i.tenant_id = v_tenant AND i.id = v_l.id;
  END LOOP;

  -- Value of what has arrived so far, freight share included (payable if the rest is cancelled).
  SELECT CASE WHEN bool_and(i.quantity_received = i.quantity_ordered) THEN v_po.total
              ELSE pg_catalog.round(sum(i.line_total * i.quantity_received / i.quantity_ordered)
                   + CASE WHEN v_po.subtotal > 0 THEN v_po.shipping_total * sum(i.line_subtotal * i.quantity_received / i.quantity_ordered) / v_po.subtotal
                          ELSE v_po.shipping_total * sum(i.quantity_received) / sum(i.quantity_ordered) END,
                   app.currency_minor_units(v_po.currency)) END
    INTO v_received
  FROM public.purchase_order_items i WHERE i.tenant_id = v_tenant AND i.purchase_order_id = p_po_id;
  UPDATE public.purchase_orders po SET status = v_result->>'status', received_total = least(v_received, v_po.total),
    completed_at = CASE WHEN v_open THEN NULL ELSE pg_catalog.now() END
  WHERE po.tenant_id = v_tenant AND po.id = p_po_id;
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- What a purchase order still commits the workspace to pay.
CREATE FUNCTION app.po_payable(p_status text, p_total numeric, p_received_total numeric)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_status WHEN 'draft' THEN 0 WHEN 'cancelled' THEN p_received_total ELSE p_total END;
$$;

CREATE FUNCTION app.rpc_supplier_payment(p jsonb, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_prior jsonb;
  v_po public.purchase_orders;
  v_amount numeric;
  v_rate numeric;
  v_balance numeric;
  v_id uuid;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'supplier_payment', p_key, p);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT po.* INTO v_po FROM public.purchase_orders po
  WHERE po.tenant_id = v_tenant AND po.id = (p->>'purchase_order_id')::uuid AND po.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'purchase order not found' USING ERRCODE = 'OM002', DETAIL = 'purchase_order_id';
  END IF;
  IF v_po.status = 'draft' THEN
    RAISE EXCEPTION 'send the purchase order before paying it' USING ERRCODE = 'OM080', DETAIL = 'draft';
  END IF;
  v_amount := app.assert_money(app.json_decimal(p->'amount', 'amount'), v_po.currency, 'amount');
  v_balance := app.po_payable(v_po.status, v_po.total, v_po.received_total) - v_po.amount_paid;
  IF v_amount <= 0 OR v_amount > v_balance THEN
    RAISE EXCEPTION 'payment exceeds the open balance' USING ERRCODE = 'OM044', DETAIL = 'balance';
  END IF;
  IF p->>'exchange_rate' IS NULL OR v_po.currency = v_po.base_currency THEN
    v_rate := v_po.exchange_rate;
  ELSIF p->>'exchange_rate' !~ '^[0-9]{1,7}(\.[0-9]{1,10})?$' OR (p->>'exchange_rate')::numeric <= 0 THEN
    RAISE EXCEPTION 'invalid exchange rate' USING ERRCODE = '22023', DETAIL = 'exchange_rate';
  ELSE
    v_rate := (p->>'exchange_rate')::numeric;
  END IF;
  IF (p->>'paid_at')::date > (pg_catalog.now() + interval '1 day')::date THEN
    RAISE EXCEPTION 'payment date is in the future' USING ERRCODE = '22023', DETAIL = 'paid_at';
  END IF;
  INSERT INTO public.supplier_payments (tenant_id, supplier_id, purchase_order_id, amount, currency, base_currency, exchange_rate, base_amount,
                                        method, reference, notes, paid_at, created_by)
  VALUES (v_tenant, v_po.supplier_id, v_po.id, v_amount, v_po.currency, v_po.base_currency, v_rate,
          pg_catalog.round(v_amount * v_rate, app.currency_minor_units(v_po.base_currency)),
          p->>'method', p->>'reference', p->>'notes', (p->>'paid_at')::date, app.current_app_user_id())
  RETURNING id INTO v_id;
  UPDATE public.purchase_orders po SET amount_paid = po.amount_paid + v_amount WHERE po.tenant_id = v_tenant AND po.id = v_po.id;
  v_result := jsonb_build_object('payment_id', v_id, 'purchase_order_id', v_po.id, 'po_number', v_po.po_number,
    'amount', v_amount::numeric(14, 4)::text, 'currency', v_po.currency, 'balance_due', (v_balance - v_amount)::numeric(14, 4)::text);
  PERFORM app.doc_commit(v_tenant, 'supplier_payment', p_key, p, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_supplier_payment_void(p_payment_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_po uuid;
  v_pay public.supplier_payments;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin']);
  IF pg_catalog.char_length(pg_catalog.btrim(coalesce(p_reason, ''))) NOT BETWEEN 3 AND 300 THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  SELECT sp.purchase_order_id INTO v_po FROM public.supplier_payments sp WHERE sp.tenant_id = v_tenant AND sp.id = p_payment_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment not found' USING ERRCODE = 'OM002', DETAIL = 'payment_id';
  END IF;
  -- Same lock order as rpc_supplier_payment: the purchase order first.
  PERFORM 1 FROM public.purchase_orders po WHERE po.tenant_id = v_tenant AND po.id = v_po FOR UPDATE;
  SELECT sp.* INTO v_pay FROM public.supplier_payments sp WHERE sp.tenant_id = v_tenant AND sp.id = p_payment_id FOR UPDATE;
  IF v_pay.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'payment is already void' USING ERRCODE = 'OM043', DETAIL = 'void';
  END IF;
  UPDATE public.supplier_payments sp SET voided_at = pg_catalog.now(), voided_by = app.current_app_user_id(), void_reason = pg_catalog.btrim(p_reason)
  WHERE sp.tenant_id = v_tenant AND sp.id = p_payment_id;
  UPDATE public.purchase_orders po SET amount_paid = po.amount_paid - v_pay.amount WHERE po.tenant_id = v_tenant AND po.id = v_po;
  RETURN jsonb_build_object('payment_id', p_payment_id, 'purchase_order_id', v_po, 'amount', v_pay.amount::text, 'currency', v_pay.currency);
END;
$$;

-- Cost-blind receiving desk (warehouse staff and managers): no price, total, currency or cost, ever.
CREATE FUNCTION app.po_receiving_list(p_search text, p_limit integer, p_offset integer)
RETURNS TABLE (id uuid, po_number text, status text, supplier_name text, warehouse_id uuid, warehouse_code text, expected_at date,
               line_count integer, units_ordered numeric, units_received numeric, total_rows bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_q text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_search, ''))), '');
BEGIN
  IF coalesce(app.current_role(), '') NOT IN ('tenant_admin', 'operations_manager', 'warehouse_staff') THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT po.id, po.po_number, po.status, s.name, po.warehouse_id, w.code, po.expected_at, x.n, x.ordered, x.received, count(*) OVER ()
  FROM public.purchase_orders po
  JOIN public.suppliers s ON s.tenant_id = po.tenant_id AND s.id = po.supplier_id
  LEFT JOIN public.warehouses w ON w.tenant_id = po.tenant_id AND w.id = po.warehouse_id
  CROSS JOIN LATERAL (SELECT count(*)::integer AS n, sum(i.quantity_ordered) AS ordered, sum(i.quantity_received) AS received
                      FROM public.purchase_order_items i WHERE i.tenant_id = po.tenant_id AND i.purchase_order_id = po.id) x
  WHERE po.tenant_id = v_tenant AND po.deleted_at IS NULL AND po.status IN ('sent', 'partially_received')
    AND (v_q IS NULL OR pg_catalog.strpos(pg_catalog.lower(po.po_number || ' ' || s.name), v_q) > 0
         OR EXISTS (SELECT 1 FROM public.purchase_order_items i WHERE i.tenant_id = po.tenant_id AND i.purchase_order_id = po.id
                    AND pg_catalog.lower(i.sku) = v_q))
  ORDER BY po.expected_at NULLS LAST, po.created_at
  LIMIT least(greatest(coalesce(p_limit, 25), 1), 100) OFFSET greatest(coalesce(p_offset, 0), 0);
END;
$$;

CREATE FUNCTION app.po_receiving_detail(p_po_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_out jsonb;
BEGIN
  IF coalesce(app.current_role(), '') NOT IN ('tenant_admin', 'operations_manager', 'warehouse_staff') THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  SELECT jsonb_build_object(
    'id', po.id, 'po_number', po.po_number, 'status', po.status, 'supplier_name', s.name, 'warehouse_id', po.warehouse_id,
    'warehouse_code', w.code, 'expected_at', po.expected_at,
    'lines', (SELECT coalesce(jsonb_agg(jsonb_build_object('item_id', i.id, 'line_no', i.line_no, 'product_id', i.product_id, 'sku', i.sku,
                'name', i.name, 'barcode', pr.barcode, 'supplier_sku', i.supplier_sku, 'quantity_ordered', i.quantity_ordered::text,
                'quantity_received', i.quantity_received::text, 'remaining', (i.quantity_ordered - i.quantity_received)::text) ORDER BY i.line_no), '[]'::jsonb)
              FROM public.purchase_order_items i JOIN public.products pr ON pr.tenant_id = i.tenant_id AND pr.id = i.product_id
              WHERE i.tenant_id = v_tenant AND i.purchase_order_id = po.id),
    'receipts', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'receipt_number', r.receipt_number, 'received_at', r.received_at,
                   'reference', r.reference, 'notes', r.notes, 'warehouse_id', r.warehouse_id, 'lines', r.result->'lines') ORDER BY r.received_at DESC), '[]'::jsonb)
                 FROM public.purchase_receipts r WHERE r.tenant_id = v_tenant AND r.purchase_order_id = po.id))
    INTO v_out
  FROM public.purchase_orders po
  JOIN public.suppliers s ON s.tenant_id = po.tenant_id AND s.id = po.supplier_id
  LEFT JOIN public.warehouses w ON w.tenant_id = po.tenant_id AND w.id = po.warehouse_id
  WHERE po.tenant_id = v_tenant AND po.id = p_po_id AND po.deleted_at IS NULL
    AND po.status IN ('sent', 'partially_received', 'completed', 'cancelled');
  RETURN v_out;
END;
$$;

-- Stock on hand valued two ways, in the workspace base currency.
--   WAC  = on hand * products.cost_price
--   FIFO = on hand is made of the newest receipts; anything older than the first receipt is valued at the
--          cost the product had before it (or its current cost when it was never received on a PO).
CREATE FUNCTION app.inventory_valuation(p_search text, p_limit integer, p_offset integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_q text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_search, ''))), '');
  v_out jsonb;
BEGIN
  IF coalesce(app.current_role(), '') NOT IN ('tenant_admin', 'operations_manager') THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  WITH on_hand AS (
    SELECT b.product_id, sum(b.available + b.reserved + b.damaged + b.in_transit) AS qty, sum(b.damaged) AS damaged
    FROM public.stock_balances b WHERE b.tenant_id = v_tenant GROUP BY b.product_id
    HAVING sum(b.available + b.reserved + b.damaged + b.in_transit) > 0
  ), layers AS (
    SELECT ri.product_id, ri.quantity, ri.landed_unit_cost_base AS cost, ri.previous_cost,
           coalesce(sum(ri.quantity) OVER (PARTITION BY ri.product_id ORDER BY ri.seq DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS newer,
           row_number() OVER (PARTITION BY ri.product_id ORDER BY ri.seq) AS age_rank
    FROM public.purchase_receipt_items ri WHERE ri.tenant_id = v_tenant
  ), fifo AS (
    SELECT l.product_id, sum(least(l.quantity, greatest(oh.qty - l.newer, 0))) AS covered,
           sum(least(l.quantity, greatest(oh.qty - l.newer, 0)) * l.cost) AS value,
           max(l.previous_cost) FILTER (WHERE l.age_rank = 1) AS opening_cost
    FROM layers l JOIN on_hand oh ON oh.product_id = l.product_id GROUP BY l.product_id
  ), valued AS (
    SELECT p.id, p.sku, p.name, oh.qty, oh.damaged, p.cost_price,
           pg_catalog.round(oh.qty * coalesce(p.cost_price, 0), 4) AS wac_value,
           pg_catalog.round(coalesce(f.value, 0) + (oh.qty - coalesce(f.covered, 0)) * coalesce(f.opening_cost, p.cost_price, 0), 4) AS fifo_value
    FROM on_hand oh
    JOIN public.products p ON p.tenant_id = v_tenant AND p.id = oh.product_id AND p.deleted_at IS NULL
    LEFT JOIN fifo f ON f.product_id = oh.product_id
  ), hits AS (
    SELECT v.*, count(*) OVER () AS total_rows FROM valued v
    WHERE v_q IS NULL OR pg_catalog.strpos(pg_catalog.lower(v.sku || ' ' || v.name), v_q) > 0
    ORDER BY v.wac_value DESC, v.sku
    LIMIT least(greatest(coalesce(p_limit, 50), 1), 200) OFFSET greatest(coalesce(p_offset, 0), 0)
  )
  SELECT jsonb_build_object(
    'currency', pg_catalog.btrim(app.tenant_base_currency(v_tenant)),
    'units', (SELECT coalesce(sum(v.qty), 0)::text FROM valued v),
    'wac_value', (SELECT coalesce(sum(v.wac_value), 0)::numeric(20, 4)::text FROM valued v),
    'fifo_value', (SELECT coalesce(sum(v.fifo_value), 0)::numeric(20, 4)::text FROM valued v),
    'uncosted_skus', (SELECT count(*) FROM valued v WHERE v.cost_price IS NULL),
    'total_rows', coalesce((SELECT max(h.total_rows) FROM hits h), 0),
    'rows', coalesce((SELECT jsonb_agg(jsonb_build_object('product_id', h.id, 'sku', h.sku, 'name', h.name, 'on_hand', h.qty::text,
              'damaged', h.damaged::text, 'unit_cost', h.cost_price::text, 'wac_value', h.wac_value::text, 'fifo_value', h.fifo_value::text)
              ORDER BY h.wac_value DESC, h.sku) FROM hits h), '[]'::jsonb))
    INTO v_out;
  RETURN v_out;
END;
$$;

-- WAC writes come from ledger_writer (app.rpc_po_receive), including for warehouse staff who may not
-- edit the catalog. ledger_writer holds UPDATE on cost_price and updated_at only.
SELECT app.p8_patch_function('app.tg_products_validate()'::regprocedure,
  'AND coalesce(app.current_role(), '''') NOT IN (''tenant_admin'', ''operations_manager'') THEN',
  'AND NOT (current_user = ''ledger_writer'' AND TG_OP = ''UPDATE'') AND coalesce(app.current_role(), '''') NOT IN (''tenant_admin'', ''operations_manager'') THEN');

-- ===========================================================================
-- H. Marketplace settlement reconciliation
-- ===========================================================================
-- Statement lines in, every total and flag computed here. Deductions are positive amounts;
-- other_adjustment is signed (reimbursements +, penalties -).
CREATE FUNCTION app.rpc_settlement_import(p jsonb, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_prior jsonb;
  v_id uuid;
  v_channel text := p->>'channel';
  v_cur text := p->>'currency';
  v_source text := p->>'source';
  v_conn uuid := (p->>'channel_connection_id')::uuid;
  v_actual numeric;
  v_t record;
  v_status text;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'settlement_import', p_key, p);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  IF v_source = 'sandbox' AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant AND t.sandbox_mode) THEN
    RAISE EXCEPTION 'sandbox mode is off for this workspace' USING ERRCODE = 'OM072';
  END IF;
  IF v_conn IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.channel_connections c WHERE c.tenant_id = v_tenant AND c.id = v_conn AND c.channel = v_channel) THEN
    RAISE EXCEPTION 'channel connection not found' USING ERRCODE = 'OM002', DETAIL = 'channel_connection_id';
  END IF;
  IF jsonb_typeof(p->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'lines') NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'a settlement needs 1 to 2000 lines' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  v_actual := CASE WHEN p->>'actual_payout' IS NULL THEN NULL ELSE app.json_decimal(p->'actual_payout', 'actual_payout', true) END;

  INSERT INTO public.marketplace_settlements (tenant_id, channel, channel_connection_id, settlement_ref, period_start, period_end, currency,
    gross_sales, commission, platform_fees, shipping_charges, return_deductions, tax_withheld, other_adjustments, expected_payout,
    actual_payout, line_count, source, created_by)
  VALUES (v_tenant, v_channel, v_conn, p->>'settlement_ref', (p->>'period_start')::date, (p->>'period_end')::date, v_cur,
    0, 0, 0, 0, 0, 0, 0, 0, v_actual, jsonb_array_length(p->'lines'), v_source, app.current_app_user_id())
  RETURNING id INTO v_id;

  INSERT INTO public.marketplace_settlement_lines (tenant_id, settlement_id, line_no, line_type, external_order_id, order_id, gross_amount,
    commission, platform_fee, shipping_charge, return_deduction, tax_withheld, other_adjustment, net_amount, expected_commission, erp_gross, flags)
  SELECT v_tenant, v_id, l.n, l.line_type, l.ref, o.id, l.gross, l.commission, l.fee, l.ship, l.ret, l.tax, l.other,
         l.gross - l.commission - l.fee - l.ship - l.ret - l.tax + l.other, l.expected, o.grand_total,
         pg_catalog.array_remove(ARRAY[
           CASE WHEN l.ref IS NOT NULL AND o.id IS NULL THEN 'order_not_found' END,
           CASE WHEN o.id IS NOT NULL AND l.line_type = 'sale' AND o.currency = v_cur AND l.gross <> o.grand_total THEN 'gross_mismatch' END,
           CASE WHEN l.expected IS NOT NULL AND l.commission <> l.expected THEN 'commission_mismatch' END,
           CASE WHEN o.id IS NOT NULL AND l.line_type IN ('return', 'rto') AND o.status NOT IN ('return_rto', 'cancelled')
                     AND NOT EXISTS (SELECT 1 FROM public.order_items oi WHERE oi.tenant_id = v_tenant AND oi.order_id = o.id AND oi.returned_qty > 0)
                THEN 'return_not_in_erp' END], NULL)
  FROM (
    SELECT e.n::integer AS n, coalesce(e.value->>'line_type', 'sale') AS line_type, nullif(e.value->>'external_order_id', '') AS ref,
           app.json_decimal(coalesce(e.value->'gross_amount', '"0"'), 'lines') AS gross,
           app.json_decimal(coalesce(e.value->'commission', '"0"'), 'lines') AS commission,
           app.json_decimal(coalesce(e.value->'platform_fee', '"0"'), 'lines') AS fee,
           app.json_decimal(coalesce(e.value->'shipping_charge', '"0"'), 'lines') AS ship,
           app.json_decimal(coalesce(e.value->'return_deduction', '"0"'), 'lines') AS ret,
           app.json_decimal(coalesce(e.value->'tax_withheld', '"0"'), 'lines') AS tax,
           app.json_decimal(coalesce(e.value->'other_adjustment', '"0"'), 'lines', true) AS other,
           CASE WHEN e.value->>'expected_commission' IS NULL THEN NULL ELSE app.json_decimal(e.value->'expected_commission', 'lines') END AS expected
    FROM jsonb_array_elements(p->'lines') WITH ORDINALITY e(value, n)
  ) l
  LEFT JOIN public.orders o ON o.tenant_id = v_tenant AND o.channel = v_channel AND o.external_order_id = l.ref AND o.deleted_at IS NULL;

  SELECT sum(l.gross_amount) AS gross, sum(l.commission) AS commission, sum(l.platform_fee) AS fee, sum(l.shipping_charge) AS ship,
         sum(l.return_deduction) AS ret, sum(l.tax_withheld) AS tax, sum(l.other_adjustment) AS other, sum(l.net_amount) AS net,
         coalesce(sum(l.commission - l.expected_commission), 0) AS commission_variance,
         (count(*) FILTER (WHERE cardinality(l.flags) > 0))::integer AS flagged
    INTO v_t
  FROM public.marketplace_settlement_lines l WHERE l.tenant_id = v_tenant AND l.settlement_id = v_id;
  v_status := CASE WHEN v_actual = v_t.net AND v_t.flagged = 0 THEN 'reconciled' ELSE 'open' END;
  UPDATE public.marketplace_settlements s SET gross_sales = v_t.gross, commission = v_t.commission, platform_fees = v_t.fee,
    shipping_charges = v_t.ship, return_deductions = v_t.ret, tax_withheld = v_t.tax, other_adjustments = v_t.other, expected_payout = v_t.net,
    commission_variance = v_t.commission_variance, flagged_count = v_t.flagged, status = v_status
  WHERE s.tenant_id = v_tenant AND s.id = v_id;

  v_result := jsonb_build_object('settlement_id', v_id, 'status', v_status, 'line_count', jsonb_array_length(p->'lines'), 'flagged_count', v_t.flagged,
    'expected_payout', v_t.net::text, 'actual_payout', v_actual::text, 'payout_variance', (v_actual - v_t.net)::text,
    'commission_variance', v_t.commission_variance::text);
  PERFORM app.doc_commit(v_tenant, 'settlement_import', p_key, p, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_settlement_review(p_id uuid, p_status text, p_actual_payout text, p_note text, p_expected_updated_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_s public.marketplace_settlements;
  v_actual numeric;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT s.* INTO v_s FROM public.marketplace_settlements s WHERE s.tenant_id = v_tenant AND s.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'settlement not found' USING ERRCODE = 'OM002', DETAIL = 'settlement_id';
  END IF;
  PERFORM app.assert_fresh(v_s.updated_at, p_expected_updated_at);
  IF p_status IS NULL OR p_status NOT IN ('open', 'disputed', 'reconciled') THEN
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023', DETAIL = 'status';
  END IF;
  v_actual := CASE WHEN p_actual_payout IS NULL THEN v_s.actual_payout ELSE app.json_decimal(to_jsonb(p_actual_payout), 'actual_payout', true) END;
  IF p_status = 'reconciled' AND v_actual IS NULL THEN
    RAISE EXCEPTION 'record the bank payout first' USING ERRCODE = 'OM087', DETAIL = 'actual_payout';
  END IF;
  -- Closing with an unexplained difference (or opening a dispute) needs a note for the audit trail.
  IF (p_status = 'disputed' OR (p_status = 'reconciled' AND (v_actual <> v_s.expected_payout OR v_s.flagged_count > 0)))
     AND nullif(pg_catalog.btrim(coalesce(p_note, '')), '') IS NULL THEN
    RAISE EXCEPTION 'a note is required' USING ERRCODE = '22023', DETAIL = 'note';
  END IF;
  UPDATE public.marketplace_settlements s SET status = p_status, actual_payout = v_actual, review_note = nullif(pg_catalog.btrim(p_note), ''),
    reviewed_by = app.current_app_user_id(), reviewed_at = pg_catalog.now()
  WHERE s.tenant_id = v_tenant AND s.id = p_id;
  RETURN jsonb_build_object('settlement_id', p_id, 'settlement_ref', v_s.settlement_ref, 'old_status', v_s.status, 'status', p_status,
    'old_actual_payout', v_s.actual_payout::text, 'actual_payout', v_actual::text, 'payout_variance', (v_actual - v_s.expected_payout)::text);
END;
$$;

-- ===========================================================================
-- I. Freight & COD reconciliation
-- ===========================================================================
-- Rows: { shipment_id | awb, billed_amount?, billed_weight_kg?, bill_reference?, cod_remitted_amount?, cod_remitted_at? }.
-- All or nothing. A field that is absent keeps its value. Over-billing opens the row for review; a bill at or
-- under the quote closes it as matched.
CREATE FUNCTION app.rpc_freight_record(p_rows jsonb, p_source text, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('rows', p_rows, 'source', p_source);
  v_prior jsonb;
  v_e record;
  v_f public.freight_reconciliation;
  v_seen uuid[] := '{}'::uuid[];
  v_billed numeric;
  v_weight numeric;
  v_status text;
  v_discrepancies integer := 0;
  v_n integer := 0;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'freight_record', p_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  IF p_source IS NULL OR p_source NOT IN ('manual', 'csv', 'sandbox') THEN
    RAISE EXCEPTION 'invalid source' USING ERRCODE = '22023', DETAIL = 'source';
  END IF;
  IF p_source = 'sandbox' AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = v_tenant AND t.sandbox_mode) THEN
    RAISE EXCEPTION 'sandbox mode is off for this workspace' USING ERRCODE = 'OM072';
  END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR jsonb_array_length(p_rows) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'nothing to record' USING ERRCODE = '22023', DETAIL = 'rows';
  END IF;

  FOR v_e IN
    SELECT e.n, e.value AS r, f.id AS recon_id
    FROM jsonb_array_elements(p_rows) WITH ORDINALITY e(value, n)
    LEFT JOIN LATERAL (
      SELECT fr.id FROM public.freight_reconciliation fr JOIN public.shipments s ON s.tenant_id = fr.tenant_id AND s.id = fr.shipment_id
      WHERE fr.tenant_id = v_tenant AND fr.status <> 'void'
        AND CASE WHEN e.value->>'shipment_id' IS NOT NULL THEN s.id = (e.value->>'shipment_id')::uuid ELSE s.awb = e.value->>'awb' END
      ORDER BY fr.created_at DESC LIMIT 1) f ON true
    ORDER BY f.id NULLS FIRST
  LOOP
    IF v_e.recon_id IS NULL THEN
      RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'row_' || v_e.n;
    END IF;
    IF v_e.recon_id = ANY (v_seen) THEN
      RAISE EXCEPTION 'shipment listed twice' USING ERRCODE = '22023', DETAIL = 'rows';
    END IF;
    v_seen := v_seen || v_e.recon_id;
    SELECT fr.* INTO v_f FROM public.freight_reconciliation fr WHERE fr.tenant_id = v_tenant AND fr.id = v_e.recon_id FOR UPDATE;
    v_billed := CASE WHEN v_e.r->>'billed_amount' IS NULL THEN v_f.billed_amount ELSE app.json_decimal(v_e.r->'billed_amount', 'billed_amount') END;
    v_weight := CASE WHEN v_e.r->>'billed_weight_kg' IS NULL THEN v_f.billed_weight_kg ELSE app.json_decimal(v_e.r->'billed_weight_kg', 'billed_weight_kg') END;
    IF v_e.r->>'cod_remitted_amount' IS NOT NULL AND app.json_decimal(v_e.r->'cod_remitted_amount', 'cod_remitted_amount') > v_f.cod_expected_amount THEN
      RAISE EXCEPTION 'more COD than was collected' USING ERRCODE = 'OM087', DETAIL = 'cod_remitted_amount';
    END IF;
    -- A bill reopens a closed row only when it changes the billed figures.
    v_status := v_f.status;
    IF v_billed IS DISTINCT FROM v_f.billed_amount OR v_weight IS DISTINCT FROM v_f.billed_weight_kg THEN
      v_status := CASE WHEN v_f.status = 'disputed' THEN 'disputed'
                       WHEN v_billed > v_f.expected_amount OR v_weight > v_f.quoted_weight_kg OR v_f.expected_amount IS NULL THEN 'open'
                       ELSE 'resolved' END;
    END IF;
    UPDATE public.freight_reconciliation fr SET
      billed_amount = v_billed, billed_weight_kg = v_weight, variance = v_billed - v_f.expected_amount,
      billed_at = CASE WHEN v_billed IS DISTINCT FROM v_f.billed_amount OR v_weight IS DISTINCT FROM v_f.billed_weight_kg THEN pg_catalog.now() ELSE fr.billed_at END,
      bill_source = p_source, bill_reference = coalesce(nullif(v_e.r->>'bill_reference', ''), fr.bill_reference),
      cod_remitted_amount = CASE WHEN v_e.r->>'cod_remitted_amount' IS NULL THEN fr.cod_remitted_amount
                                 ELSE app.json_decimal(v_e.r->'cod_remitted_amount', 'cod_remitted_amount') END,
      cod_remitted_at = coalesce((v_e.r->>'cod_remitted_at')::date, fr.cod_remitted_at),
      status = v_status,
      resolution = CASE WHEN v_status = v_f.status THEN fr.resolution WHEN v_status = 'resolved' THEN 'matched' END,
      resolved_at = CASE WHEN v_status = v_f.status THEN fr.resolved_at WHEN v_status = 'resolved' THEN pg_catalog.now() END,
      -- A reopened bill drops the credit agreed against the old figures.
      credit_amount = CASE WHEN v_status = v_f.status THEN fr.credit_amount END
    WHERE fr.tenant_id = v_tenant AND fr.id = v_f.id;
    v_n := v_n + 1;
    IF v_status IN ('open', 'disputed') AND (v_billed > v_f.expected_amount OR v_weight > v_f.quoted_weight_kg) THEN
      v_discrepancies := v_discrepancies + 1;
    END IF;
  END LOOP;
  v_result := jsonb_build_object('updated', v_n, 'discrepancies', v_discrepancies);
  PERFORM app.doc_commit(v_tenant, 'freight_record', p_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

CREATE FUNCTION app.rpc_freight_review(p_id uuid, p_action text, p_resolution text, p_credit_amount text, p_note text, p_expected_updated_at timestamptz)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_f public.freight_reconciliation;
  v_note text := nullif(pg_catalog.btrim(coalesce(p_note, '')), '');
  v_credit numeric := CASE WHEN p_credit_amount IS NULL THEN NULL ELSE app.json_decimal(to_jsonb(p_credit_amount), 'credit_amount') END;
  v_new text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT fr.* INTO v_f FROM public.freight_reconciliation fr WHERE fr.tenant_id = v_tenant AND fr.id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'freight record not found' USING ERRCODE = 'OM002', DETAIL = 'reconciliation_id';
  END IF;
  PERFORM app.assert_fresh(v_f.updated_at, p_expected_updated_at);
  IF p_action = 'dispute' AND v_f.status IN ('open', 'resolved') AND (v_f.billed_amount IS NOT NULL OR v_f.billed_weight_kg IS NOT NULL) THEN
    IF v_note IS NULL THEN
      RAISE EXCEPTION 'dispute reason required' USING ERRCODE = '22023', DETAIL = 'note';
    END IF;
    v_new := 'disputed';
    UPDATE public.freight_reconciliation fr SET status = v_new, dispute_reason = pg_catalog.left(v_note, 300), disputed_at = pg_catalog.now(),
      resolution = NULL, resolution_note = NULL, credit_amount = NULL, resolved_at = NULL, reviewed_by = app.current_app_user_id()
    WHERE fr.tenant_id = v_tenant AND fr.id = p_id;
  ELSIF p_action = 'resolve' AND v_f.status IN ('open', 'disputed') THEN
    IF p_resolution IS NULL OR p_resolution NOT IN ('accepted', 'credited', 'rejected') OR (p_resolution = 'credited') <> (v_credit IS NOT NULL AND v_credit > 0) THEN
      RAISE EXCEPTION 'invalid resolution' USING ERRCODE = '22023', DETAIL = 'resolution';
    END IF;
    IF v_credit > coalesce(v_f.billed_amount, 0) THEN
      RAISE EXCEPTION 'credit exceeds the bill' USING ERRCODE = 'OM087', DETAIL = 'credit_amount';
    END IF;
    v_new := 'resolved';
    UPDATE public.freight_reconciliation fr SET status = v_new, resolution = p_resolution, resolution_note = v_note, credit_amount = v_credit,
      resolved_at = pg_catalog.now(), reviewed_by = app.current_app_user_id()
    WHERE fr.tenant_id = v_tenant AND fr.id = p_id;
  ELSE
    RAISE EXCEPTION 'not possible in this state' USING ERRCODE = 'OM087', DETAIL = v_f.status;
  END IF;
  RETURN jsonb_build_object('reconciliation_id', p_id, 'shipment_id', v_f.shipment_id, 'old_status', v_f.status, 'status', v_new,
    'variance', v_f.variance::text, 'weight_variance_kg', v_f.weight_variance_kg::text, 'credit_amount', v_credit::text);
END;
$$;

-- ===========================================================================
-- J. Risk alerts through the Phase 7 pipeline
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.notify_event_valid(p_event text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_event IN ('order.created', 'order.cancelled', 'order.sla_warning', 'return.created', 'inventory.low_stock',
                     'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed',
                     'crm.followup_due', 'ndr.action_needed', 'risk.dead_stock', 'risk.single_supplier',
                     'risk.overdue_receivable', 'risk.weight_discrepancy', 'risk.sync_failures');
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
    WHEN p_event IN ('return.created', 'inventory.low_stock')
      THEN ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']
    WHEN p_event IN ('ndr.action_needed', 'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed',
                     'risk.dead_stock', 'risk.single_supplier', 'risk.overdue_receivable', 'risk.weight_discrepancy', 'risk.sync_failures')
      THEN ARRAY['tenant_admin', 'operations_manager']
    ELSE ARRAY[]::text[]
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
    WHEN 'return.created' THEN '/orders?status=return_rto'
    WHEN 'inventory.low_stock' THEN '/inventory?lowStockOnly=1'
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
  END;
$$;

-- One digest per check (per account / carrier / connection where the reader acts on one), with the
-- period in the dedupe key: rescans inside the period raise nothing.
CREATE FUNCTION app.risk_scan_tenant(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_set public.risk_settings;
  v_r record;
  v_week text := pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'IYYY"W"IW');
  v_month text := pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY"M"MM');
  v_day text := pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYYMMDD');
  v_found jsonb;
  v_raised integer := 0;
  v_dead integer := 0;
  v_single integer := 0;
  v_overdue integer := 0;
  v_weight integer := 0;
  v_sync integer := 0;
BEGIN
  INSERT INTO public.risk_settings (tenant_id) VALUES (p_tenant) ON CONFLICT (tenant_id) DO NOTHING;
  UPDATE public.risk_settings s SET last_scan_at = pg_catalog.now() WHERE s.tenant_id = p_tenant RETURNING s.* INTO v_set;

  -- Dead stock: on hand, older than the window, and not sold (directly or inside a combo) within it.
  WITH stale AS (
    SELECT p.sku, sum(b.available + b.reserved) AS qty
    FROM public.stock_balances b
    JOIN public.products p ON p.tenant_id = b.tenant_id AND p.id = b.product_id AND p.deleted_at IS NULL
    WHERE b.tenant_id = p_tenant AND b.available + b.reserved > 0
      AND EXISTS (SELECT 1 FROM public.stock_ledger l WHERE l.tenant_id = p_tenant AND l.product_id = b.product_id
                  AND l.created_at < pg_catalog.now() - pg_catalog.make_interval(days => v_set.dead_stock_days))
      AND NOT EXISTS (SELECT 1 FROM public.stock_ledger l WHERE l.tenant_id = p_tenant AND l.product_id = b.product_id AND l.movement_type = 'sale'
                      AND l.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => v_set.dead_stock_days))
    GROUP BY p.sku
  )
  SELECT jsonb_build_object('count', count(*), 'days', v_set.dead_stock_days,
           'skus', (SELECT jsonb_agg(x.sku) FROM (SELECT s2.sku FROM stale s2 ORDER BY s2.qty DESC, s2.sku LIMIT 10) x)), count(*)
    INTO v_found, v_dead FROM stale;
  IF v_dead > 0 AND app.notify_emit(p_tenant, 'risk.dead_stock', NULL, NULL, NULL, NULL, 'risk.dead_stock:' || v_week,
       v_dead || CASE WHEN v_dead = 1 THEN ' SKU has' ELSE ' SKUs have' END || ' not sold in ' || v_set.dead_stock_days || ' days',
       pg_catalog.left('Top SKUs: ' || (SELECT pg_catalog.string_agg(x, ', ') FROM jsonb_array_elements_text(v_found->'skus') x), 480),
       '/inventory', v_found, '{}'::uuid[]) IS NOT NULL THEN
    v_raised := v_raised + 1;
  END IF;

  WITH single AS (
    SELECT p.sku FROM public.supplier_products sp
    JOIN public.suppliers s ON s.tenant_id = sp.tenant_id AND s.id = sp.supplier_id AND s.deleted_at IS NULL
    JOIN public.products p ON p.tenant_id = sp.tenant_id AND p.id = sp.product_id AND p.deleted_at IS NULL
    WHERE sp.tenant_id = p_tenant GROUP BY p.id, p.sku HAVING count(*) = 1
  )
  SELECT jsonb_build_object('count', count(*), 'skus', (SELECT jsonb_agg(x.sku) FROM (SELECT s2.sku FROM single s2 ORDER BY s2.sku LIMIT 10) x)), count(*)
    INTO v_found, v_single FROM single;
  IF v_single > 0 AND app.notify_emit(p_tenant, 'risk.single_supplier', NULL, NULL, NULL, NULL, 'risk.single_supplier:' || v_month,
       v_single || CASE WHEN v_single = 1 THEN ' SKU depends' ELSE ' SKUs depend' END || ' on a single supplier',
       pg_catalog.left('SKUs: ' || (SELECT pg_catalog.string_agg(x, ', ') FROM jsonb_array_elements_text(v_found->'skus') x), 480),
       '/procurement/suppliers', v_found, '{}'::uuid[]) IS NOT NULL THEN
    v_raised := v_raised + 1;
  END IF;

  FOR v_r IN
    SELECT a.id, a.name, count(*)::integer AS n, max((pg_catalog.now() AT TIME ZONE 'UTC')::date - i.due_date) AS days
    FROM public.invoices i JOIN public.b2b_accounts a ON a.tenant_id = i.tenant_id AND a.id = i.b2b_account_id AND a.deleted_at IS NULL
    WHERE i.tenant_id = p_tenant AND i.deleted_at IS NULL AND i.invoice_type = 'tax_invoice' AND i.status IN ('issued', 'partially_paid')
      AND i.balance_due > 0 AND i.due_date < (pg_catalog.now() AT TIME ZONE 'UTC')::date - v_set.overdue_grace_days
    GROUP BY a.id, a.name ORDER BY days DESC, a.id LIMIT 20
  LOOP
    v_overdue := v_overdue + 1;
    IF app.notify_emit(p_tenant, 'risk.overdue_receivable', 'b2b_account', v_r.id, NULL, NULL, 'risk.overdue:' || v_r.id::text || ':' || v_week,
         pg_catalog.left(v_r.name, 100) || ': ' || v_r.n || CASE WHEN v_r.n = 1 THEN ' invoice' ELSE ' invoices' END || ' overdue',
         'Oldest is ' || v_r.days || ' days past due', '/crm?account=' || v_r.id::text,
         jsonb_build_object('invoices', v_r.n, 'days_overdue', v_r.days), '{}'::uuid[]) IS NOT NULL THEN
      v_raised := v_raised + 1;
    END IF;
  END LOOP;

  FOR v_r IN
    SELECT coalesce(s.carrier, s.provider) AS carrier, count(*)::integer AS n, sum(fr.weight_variance_kg) AS kg
    FROM public.freight_reconciliation fr JOIN public.shipments s ON s.tenant_id = fr.tenant_id AND s.id = fr.shipment_id
    WHERE fr.tenant_id = p_tenant AND fr.status IN ('open', 'disputed') AND fr.billed_at > pg_catalog.now() - interval '30 days'
      AND fr.weight_variance_kg > fr.quoted_weight_kg * v_set.weight_variance_pct / 100
    GROUP BY 1 HAVING count(*) >= v_set.weight_min_shipments ORDER BY n DESC, 1 LIMIT 10
  LOOP
    v_weight := v_weight + 1;
    IF app.notify_emit(p_tenant, 'risk.weight_discrepancy', NULL, NULL, NULL, NULL,
         'risk.weight:' || pg_catalog.md5(v_r.carrier) || ':' || v_week,
         pg_catalog.left(v_r.carrier, 80) || ' over-weighed ' || v_r.n || ' shipments', 'Billed weight is above the booked weight; review and dispute',
         '/reconciliation/freight', jsonb_build_object('carrier', v_r.carrier, 'shipments', v_r.n, 'excess_kg', v_r.kg::text), '{}'::uuid[]) IS NOT NULL THEN
      v_raised := v_raised + 1;
    END IF;
  END LOOP;

  FOR v_r IN
    SELECT coalesce(j.channel_connection_id, j.courier_connection_id) AS conn, j.channel_connection_id IS NOT NULL AS is_channel,
           CASE WHEN c.id IS NOT NULL THEN app.notify_channel_label(c.channel) ELSE coalesce(k.provider, 'Courier') END AS label, count(*)::integer AS n
    FROM public.sync_jobs j
    LEFT JOIN public.channel_connections c ON c.tenant_id = j.tenant_id AND c.id = j.channel_connection_id
    LEFT JOIN public.courier_connections k ON k.tenant_id = j.tenant_id AND k.id = j.courier_connection_id
    WHERE j.tenant_id = p_tenant AND j.status IN ('failed', 'dead') AND j.updated_at > pg_catalog.now() - interval '24 hours'
    GROUP BY 1, 2, 3 HAVING count(*) >= v_set.sync_failure_threshold ORDER BY n DESC, 1 LIMIT 10
  LOOP
    v_sync := v_sync + 1;
    IF app.notify_emit(p_tenant, 'risk.sync_failures', CASE WHEN v_r.is_channel THEN 'channel_connection' END,
         CASE WHEN v_r.is_channel THEN v_r.conn END, NULL, NULL, 'risk.sync:' || v_r.conn::text || ':' || v_day,
         v_r.label || ': ' || v_r.n || ' sync jobs failed in 24 hours', NULL,
         CASE WHEN v_r.is_channel THEN '/integrations/sync?connectionId=' || v_r.conn::text ELSE '/logistics' END,
         jsonb_build_object('failed_jobs', v_r.n), '{}'::uuid[]) IS NOT NULL THEN
      v_raised := v_raised + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('raised', v_raised, 'dead_stock_skus', v_dead, 'single_supplier_skus', v_single, 'overdue_accounts', v_overdue,
                            'weight_carriers', v_weight, 'failing_connections', v_sync);
END;
$$;

CREATE FUNCTION app.rpc_risk_scan()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('risk_scan:' || v_tenant::text, 0));
  RETURN app.risk_scan_tenant(v_tenant);
END;
$$;

-- Cron (sync_worker login, no tenant context): workspaces not scanned for 20 hours, oldest first.
CREATE FUNCTION app.risk_scan_due(p_limit integer)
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
  v_one integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid scan limit' USING ERRCODE = '22023', DETAIL = 'limit';
  END IF;
  FOR v_t IN
    SELECT t.id FROM public.tenants t LEFT JOIN public.risk_settings s ON s.tenant_id = t.id
    WHERE t.suspended_at IS NULL AND coalesce(s.enabled, true) AND coalesce(s.last_scan_at, '-infinity') < pg_catalog.now() - interval '20 hours'
    ORDER BY s.last_scan_at NULLS FIRST, t.id LIMIT p_limit
  LOOP
    CONTINUE WHEN NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('risk_scan:' || v_t.id::text, 0));
    BEGIN
      v_one := (app.risk_scan_tenant(v_t.id)->>'raised')::integer;
      IF v_one > 0 THEN
        PERFORM app.audit_risk_scan(v_t.id, v_one);
      END IF;
      v_raised := v_raised + v_one;
      v_scanned := v_scanned + 1;
    EXCEPTION WHEN OTHERS THEN
      -- One bad workspace must not stop the rest; it is counted, logged and tried again next day.
      RAISE WARNING 'risk scan failed for tenant %: %', v_t.id, SQLSTATE;
      v_failed := v_failed + 1;
      INSERT INTO public.risk_settings AS s (tenant_id, last_scan_at) VALUES (v_t.id, pg_catalog.now())
      ON CONFLICT (tenant_id) DO UPDATE SET last_scan_at = EXCLUDED.last_scan_at;
    END;
  END LOOP;
  RETURN jsonb_build_object('scanned', v_scanned, 'raised', v_raised, 'failed', v_failed);
END;
$$;

CREATE FUNCTION app.rpc_risk_settings_save(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_old jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  INSERT INTO public.risk_settings (tenant_id) VALUES (v_tenant) ON CONFLICT (tenant_id) DO NOTHING;
  SELECT to_jsonb(s) - ARRAY['tenant_id', 'created_at', 'updated_at', 'updated_by', 'last_scan_at'] INTO v_old
  FROM public.risk_settings s WHERE s.tenant_id = v_tenant FOR UPDATE;
  UPDATE public.risk_settings s SET enabled = (p->>'enabled')::boolean, dead_stock_days = (p->>'dead_stock_days')::integer,
    overdue_grace_days = (p->>'overdue_grace_days')::integer, weight_variance_pct = (p->>'weight_variance_pct')::integer,
    weight_min_shipments = (p->>'weight_min_shipments')::integer, sync_failure_threshold = (p->>'sync_failure_threshold')::integer,
    updated_by = app.current_app_user_id()
  WHERE s.tenant_id = v_tenant;
  RETURN v_old;
END;
$$;

-- ===========================================================================
-- K. Analytics views (Phase 9 reads these): new columns appended, cost and AR scoped by role
-- ===========================================================================
CREATE OR REPLACE VIEW public.v_sku_profitability AS
SELECT p.tenant_id, p.id AS product_id, p.sku, p.name, p.cost_price, p.selling_price,
  CASE WHEN p.selling_price IS NOT NULL AND p.cost_price IS NOT NULL AND p.selling_price > 0
       THEN (p.selling_price - p.cost_price) / p.selling_price * 100 END AS margin_pct
FROM public.products p
WHERE p.deleted_at IS NULL AND p.tenant_id = (SELECT app.current_tenant_id())
  AND (SELECT app.current_role()) IN ('tenant_admin', 'operations_manager');

CREATE OR REPLACE VIEW public.v_b2b_receivables_aging AS
SELECT i.tenant_id, i.id AS invoice_id, i.invoice_number, i.grand_total, i.status, i.created_at,
  now()::date - i.created_at::date AS age_days,
  i.b2b_account_id, i.currency, i.balance_due, i.due_date, greatest(now()::date - i.due_date, 0) AS days_overdue
FROM public.invoices i
WHERE i.deleted_at IS NULL AND i.b2b_account_id IS NOT NULL AND i.invoice_type = 'tax_invoice'
  AND i.status IN ('issued', 'partially_paid') AND i.balance_due > 0
  AND i.tenant_id = (SELECT app.current_tenant_id())
  AND (SELECT app.current_role()) IN ('tenant_admin', 'operations_manager');

CREATE OR REPLACE VIEW public.v_freight_variances AS
SELECT fr.tenant_id, fr.shipment_id, fr.billed_amount, fr.expected_amount, fr.variance, fr.status, fr.currency, fr.quoted_weight_kg,
  fr.billed_weight_kg, fr.cod_expected_amount, fr.cod_remitted_amount, fr.weight_variance_kg, fr.cod_remittance_status, fr.cod_remitted_at,
  fr.billed_at, fr.resolution, fr.credit_amount
FROM public.freight_reconciliation fr
WHERE fr.tenant_id = (SELECT app.current_tenant_id()) AND fr.status <> 'void'
  AND (SELECT app.current_role()) IN ('tenant_admin', 'operations_manager');

CREATE OR REPLACE VIEW public.v_inventory_velocity AS
SELECT sl.tenant_id, sl.product_id, p.sku,
  sum(abs(sl.quantity_delta)) FILTER (WHERE sl.quantity_delta < 0) AS units_out_30d_hint,
  max(sl.created_at) AS last_movement_at,
  coalesce(-sum(sl.quantity_delta) FILTER (WHERE sl.movement_type = 'sale'), 0) AS units_sold_30d,
  coalesce(sum(sl.quantity_delta) FILTER (WHERE sl.movement_type = 'purchase_receipt'), 0) AS units_purchased_30d
FROM public.stock_ledger sl
JOIN public.products p ON p.id = sl.product_id AND p.tenant_id = sl.tenant_id
WHERE sl.tenant_id = (SELECT app.current_tenant_id()) AND sl.created_at >= now() - interval '30 days' AND p.deleted_at IS NULL
GROUP BY sl.tenant_id, sl.product_id, p.sku;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.v_sku_profitability, public.v_b2b_receivables_aging, public.v_freight_variances,
  public.v_inventory_velocity FROM app_runtime;

-- Entity history: managers see procurement / reconciliation records; warehouse staff see receipts only.
CREATE OR REPLACE FUNCTION app.settings_audit_action_visible(p_role text, p_action text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_role = 'tenant_admin' THEN true
    WHEN p_role = 'operations_manager' THEN
      p_action ~ '^(catalog|stock|location|marketplace|order|pos|invoice|crm|quote|courier|shipment|alert|export|supplier|purchase_order|settlement|freight|risk)\.'
      AND p_action !~* 'credential'
    ELSE false
  END;
$$;
SELECT app.p8_patch_function('app.can_read_entity_history(text, text)'::regprocedure,
  '''notification_settings''', '''notification_settings'', ''supplier'', ''purchase_order'', ''supplier_payment'', ''marketplace_settlement'', ''freight_reconciliation'', ''risk_settings''');

-- ===========================================================================
-- L. Safe requeue core, shared by merchants (rpc_sync_retry) and the control plane
-- ===========================================================================
-- Caller has authorized the tenant. Same rules as before: connection usable, listing state, no newer job.
DO $$
DECLARE
  v_def text := pg_catalog.pg_get_functiondef('app.rpc_sync_retry(uuid)'::regprocedure);
  v_from integer := pg_catalog.strpos(v_def, '  SELECT j.* INTO v_job FROM public.sync_jobs j');
  v_body text;
BEGIN
  IF v_from = 0 THEN
    RAISE EXCEPTION 'rpc_sync_retry has drifted';
  END IF;
  v_body := pg_catalog.substr(v_def, v_from);
  v_body := pg_catalog.left(v_body, pg_catalog.strpos(v_body, '$function$') - 1);
  EXECUTE 'CREATE FUNCTION app.sync_retry_apply(v_tenant uuid, p_job_id uuid) RETURNS uuid LANGUAGE plpgsql SET search_path = '''' AS $body$
DECLARE
  v_job record;
  v_conn_status text;
BEGIN
' || v_body || '$body$';
END $$;

CREATE OR REPLACE FUNCTION app.rpc_sync_retry(p_job_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  RETURN app.sync_retry_apply(v_tenant, p_job_id);
END;
$$;

-- ===========================================================================
-- M. Super-admin control plane (owner postgres, EXECUTE app_login only)
-- ===========================================================================
-- Every function starts with app.require_super_admin(); reads pass false, so support can still look
-- while an impersonation session is open.
CREATE FUNCTION app.tenant_plan_usage(p_tenant uuid)
RETURNS TABLE (metric_key text, used bigint, plan_limit bigint, overridden boolean, effective_limit bigint, reason text)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT m.k, m.used, m.lim, o.id IS NOT NULL, CASE WHEN o.id IS NOT NULL THEN o.limit_value ELSE m.lim END, o.reason
  FROM (SELECT p.* FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
        WHERE s.tenant_id = p_tenant ORDER BY (s.status <> 'canceled') DESC, s.created_at DESC LIMIT 1) p
  CROSS JOIN LATERAL (VALUES
    (1, 'skus', p.max_skus::bigint, (SELECT count(*) FROM public.products x WHERE x.tenant_id = p_tenant AND x.deleted_at IS NULL)),
    (2, 'monthly_orders', p.max_monthly_orders, (SELECT count(*) FROM public.orders x WHERE x.tenant_id = p_tenant AND x.deleted_at IS NULL
        AND x.created_at >= pg_catalog.date_trunc('month', pg_catalog.now()))),
    (3, 'warehouses', p.max_warehouses, (SELECT count(*) FROM public.warehouses x WHERE x.tenant_id = p_tenant)),
    (4, 'channels', p.max_channels, (SELECT count(*) FROM public.channel_connections x WHERE x.tenant_id = p_tenant)),
    (5, 'pos_registers', p.max_pos_registers, (SELECT count(*) FROM public.pos_registers x WHERE x.tenant_id = p_tenant AND x.is_active)),
    (6, 'seats', p.max_staff_seats, (SELECT count(*) FROM public.tenant_memberships x WHERE x.tenant_id = p_tenant)
        + (SELECT count(*) FROM public.tenant_invitations i WHERE i.tenant_id = p_tenant AND i.accepted_at IS NULL AND i.revoked_at IS NULL
           AND i.expires_at > pg_catalog.now())),
    (7, 'metered_messages', CASE WHEN p.is_internal THEN NULL ELSE coalesce(p.whatsapp_credits_monthly, 0) END,
        coalesce((SELECT u.used_value FROM public.usage_counters u WHERE u.tenant_id = p_tenant AND u.metric_key = 'metered_messages'
                  AND u.period_start = pg_catalog.date_trunc('month', pg_catalog.now())), 0)),
    (8, 'ai_credits', p.ai_credits_monthly, (SELECT coalesce(sum(a.credits_used), 0) FROM public.ai_usage_logs a WHERE a.tenant_id = p_tenant
        AND a.created_at >= pg_catalog.date_trunc('month', pg_catalog.now())))
  ) AS m(ord, k, lim, used)
  LEFT JOIN public.platform_overrides o ON o.tenant_id = p_tenant AND o.metric_key = m.k
  ORDER BY m.ord;
$$;

-- One row per workspace with its current subscription.
CREATE FUNCTION app.platform_tenants()
RETURNS TABLE (tenant_id uuid, name text, slug text, country_code text, currency text, sandbox_mode boolean, created_at timestamptz,
               suspended_at timestamptz, onboarded boolean, subscription_id uuid, plan_code text, plan_name text, is_internal boolean,
               subscription_status text, provider text, trial_ends_at timestamptz, state text, mrr_currency text, mrr numeric)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT t.id, t.name, t.slug, pg_catalog.btrim(t.country_code), pg_catalog.btrim(t.base_currency), t.sandbox_mode, t.created_at, t.suspended_at,
    t.onboarding_completed_at IS NOT NULL, s.id, s.code, s.plan_name, coalesce(s.is_internal, false), s.status, s.billing_provider, s.trial_ends_at,
    CASE WHEN t.suspended_at IS NOT NULL THEN 'suspended'
         WHEN s.status = 'trialing' AND s.trial_ends_at <= pg_catalog.now() THEN 'trial_expired'
         ELSE coalesce(s.status, 'none') END,
    c.code,
    -- Recurring revenue: paid plans on a live provider. Founder and sandbox subscriptions pay nothing.
    CASE WHEN s.status IN ('active', 'past_due') AND t.suspended_at IS NULL AND NOT s.is_internal AND s.billing_provider IN ('razorpay', 'stripe')
         THEN (s.prices_minor->>c.code)::numeric / pg_catalog.power(10::numeric, app.currency_minor_units(c.code)) ELSE 0 END
  FROM public.tenants t
  LEFT JOIN LATERAL (
    SELECT s2.id, s2.status, s2.billing_provider, s2.trial_ends_at, p.code, p.name AS plan_name, p.is_internal, p.prices_minor
    FROM public.subscriptions s2 JOIN public.plans p ON p.id = s2.plan_id
    WHERE s2.tenant_id = t.id ORDER BY (s2.status <> 'canceled') DESC, s2.created_at DESC LIMIT 1) s ON true
  CROSS JOIN LATERAL (SELECT CASE WHEN s.prices_minor ? pg_catalog.btrim(t.base_currency) THEN pg_catalog.btrim(t.base_currency) ELSE 'USD' END AS code) c;
$$;

CREATE FUNCTION app.rpc_admin_kpis()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_out jsonb;
BEGIN
  PERFORM app.require_super_admin(false);
  WITH t AS (SELECT * FROM app.platform_tenants()),
  trials AS (
    SELECT count(*) AS started, count(*) FILTER (WHERE s.converted_at IS NOT NULL) AS converted
    FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id AND NOT p.is_internal
    WHERE s.trial_started_at >= pg_catalog.now() - interval '90 days'
  ), churn AS (
    SELECT count(*) FILTER (WHERE s.canceled_at >= pg_catalog.now() - interval '30 days') AS lost,
           count(*) FILTER (WHERE s.created_at < pg_catalog.now() - interval '30 days'
                            AND (s.canceled_at IS NULL OR s.canceled_at >= pg_catalog.now() - interval '30 days')) AS opening
    FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id AND NOT p.is_internal
    WHERE s.status <> 'trialing' AND (s.status <> 'canceled' OR s.converted_at IS NOT NULL OR s.trial_started_at IS NULL)
  )
  SELECT jsonb_build_object(
    'revenue', coalesce((SELECT jsonb_agg(jsonb_build_object('currency', r.cur, 'mrr', r.mrr::numeric(20, 2)::text,
                 'arr', (r.mrr * 12)::numeric(20, 2)::text, 'tenants', r.n) ORDER BY r.cur)
               FROM (SELECT t.mrr_currency AS cur, sum(t.mrr) AS mrr, count(*) AS n FROM t WHERE t.mrr > 0 GROUP BY 1) r), '[]'::jsonb),
    'tenants', (SELECT jsonb_build_object('total', count(*), 'active', count(*) FILTER (WHERE t.state IN ('active', 'past_due')),
                  'trialing', count(*) FILTER (WHERE t.state = 'trialing'), 'trial_expired', count(*) FILTER (WHERE t.state = 'trial_expired'),
                  'past_due', count(*) FILTER (WHERE t.state = 'past_due'), 'suspended', count(*) FILTER (WHERE t.state = 'suspended'),
                  'canceled', count(*) FILTER (WHERE t.state = 'canceled'), 'internal', count(*) FILTER (WHERE t.is_internal),
                  'sandbox_billing', count(*) FILTER (WHERE t.provider = 'sandbox'),
                  'new_30d', count(*) FILTER (WHERE t.created_at >= pg_catalog.now() - interval '30 days')) FROM t),
    'trial_conversion', (SELECT jsonb_build_object('window_days', 90, 'started', x.started, 'converted', x.converted,
                  'rate_pct', CASE WHEN x.started > 0 THEN pg_catalog.round(x.converted * 100.0 / x.started, 2)::text END) FROM trials x),
    'churn', (SELECT jsonb_build_object('window_days', 30, 'canceled', x.lost, 'opening', x.opening,
                  'rate_pct', CASE WHEN x.opening > 0 THEN pg_catalog.round(x.lost * 100.0 / x.opening, 2)::text END) FROM churn x),
    'failures_24h', jsonb_build_object(
      'sync_jobs', (SELECT count(*) FROM public.sync_jobs j WHERE j.status IN ('failed', 'dead') AND j.updated_at > pg_catalog.now() - interval '24 hours'),
      'webhooks', (SELECT count(*) FROM public.sync_logs l WHERE l.direction = 'inbound' AND l.status = 'failed' AND l.created_at > pg_catalog.now() - interval '24 hours'),
      'notifications', (SELECT count(*) FROM public.notification_outbox o WHERE o.status IN ('failed', 'dead') AND o.updated_at > pg_catalog.now() - interval '24 hours')))
    INTO v_out;
  RETURN v_out;
END;
$$;

CREATE FUNCTION app.rpc_admin_tenants(p_search text, p_state text, p_plan text, p_limit integer, p_offset integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_q text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_search, ''))), '');
  v_out jsonb;
BEGIN
  PERFORM app.require_super_admin(false);
  WITH hits AS (
    SELECT t.*, count(*) OVER () AS total_rows FROM app.platform_tenants() t
    WHERE (v_q IS NULL OR pg_catalog.strpos(pg_catalog.lower(t.name || ' ' || t.slug), v_q) > 0 OR t.tenant_id::text = v_q)
      AND (p_state IS NULL OR t.state = p_state) AND (p_plan IS NULL OR t.plan_code = p_plan)
    ORDER BY t.created_at DESC, t.tenant_id
    LIMIT least(greatest(coalesce(p_limit, 25), 1), 100) OFFSET greatest(coalesce(p_offset, 0), 0)
  )
  SELECT jsonb_build_object('total_rows', coalesce(max(h.total_rows), 0), 'rows', coalesce(jsonb_agg(jsonb_build_object(
      'id', h.tenant_id, 'name', h.name, 'slug', h.slug, 'country_code', h.country_code, 'currency', h.currency, 'state', h.state,
      'plan_code', h.plan_code, 'plan_name', h.plan_name, 'is_internal', h.is_internal, 'provider', h.provider, 'sandbox_mode', h.sandbox_mode,
      'trial_ends_at', h.trial_ends_at, 'suspended_at', h.suspended_at, 'created_at', h.created_at,
      'members', (SELECT count(*) FROM public.tenant_memberships m WHERE m.tenant_id = h.tenant_id),
      'has_overrides', EXISTS (SELECT 1 FROM public.platform_overrides o WHERE o.tenant_id = h.tenant_id)) ORDER BY h.created_at DESC, h.tenant_id), '[]'::jsonb))
    INTO v_out FROM hits h;
  RETURN v_out;
END;
$$;

-- Every plan tier for the /admin pickers (app_login has no table access of its own).
CREATE FUNCTION app.rpc_admin_plans()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM app.require_super_admin(false);
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('code', p.code, 'name', p.name, 'tier_rank', p.tier_rank, 'is_internal', p.is_internal)
                          ORDER BY p.is_internal, p.tier_rank, p.code), '[]'::jsonb) FROM public.plans p);
END;
$$;

CREATE FUNCTION app.rpc_admin_tenant_detail(p_tenant uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_out jsonb;
BEGIN
  PERFORM app.require_super_admin(false);
  SELECT jsonb_build_object('tenant', to_jsonb(t) - ARRAY['mrr_currency', 'mrr'],
    'usage', (SELECT coalesce(jsonb_agg(jsonb_build_object('metric', u.metric_key, 'used', u.used, 'plan_limit', u.plan_limit, 'overridden', u.overridden,
                'limit', u.effective_limit, 'reason', u.reason)), '[]'::jsonb) FROM app.tenant_plan_usage(p_tenant) u),
    'feature_flags', (SELECT coalesce(jsonb_agg(jsonb_build_object('key', k.key, 'tenant_value', f.enabled, 'platform_value', g.enabled,
                'effective', coalesce(f.enabled, g.enabled, true)) ORDER BY k.key), '[]'::jsonb)
              FROM (SELECT f1.flag_key AS key FROM public.feature_flags f1 WHERE f1.tenant_id = p_tenant UNION SELECT g1.flag_key FROM public.platform_feature_flags g1) k
              LEFT JOIN public.feature_flags f ON f.tenant_id = p_tenant AND f.flag_key = k.key
              LEFT JOIN public.platform_feature_flags g ON g.flag_key = k.key),
    'members', (SELECT coalesce(jsonb_agg(jsonb_build_object('user_id', m.user_id, 'email', u.email, 'full_name', u.full_name, 'role', m.role) ORDER BY m.created_at), '[]'::jsonb)
              FROM (SELECT * FROM public.tenant_memberships m1 WHERE m1.tenant_id = p_tenant ORDER BY m1.created_at LIMIT 100) m JOIN public.users u ON u.id = m.user_id),
    'can_impersonate', NOT EXISTS (SELECT 1 FROM public.tenant_memberships m JOIN public.platform_admins pa ON pa.user_id = m.user_id WHERE m.tenant_id = p_tenant),
    'connections', (SELECT coalesce(jsonb_agg(jsonb_build_object('channel', c.channel, 'status', c.status, 'sandbox', c.sandbox) ORDER BY c.channel), '[]'::jsonb)
              FROM public.channel_connections c WHERE c.tenant_id = p_tenant))
    INTO v_out FROM app.platform_tenants() t WHERE t.tenant_id = p_tenant;
  IF v_out IS NULL THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE = 'OM002', DETAIL = 'tenant_id';
  END IF;
  RETURN v_out;
END;
$$;

-- Plan change on a customer's behalf. Unlike app.rpc_change_plan this may move down (no OM019) and to or
-- from the internal plan. Usage above the new limits is refused unless explicitly accepted: existing rows
-- stay, new ones are blocked by the quota trigger.
CREATE FUNCTION app.rpc_admin_plan_change(p_tenant uuid, p_plan_code text, p_reason text, p_allow_over_limit boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reason text;
  v_target public.plans;
  v_sub record;
  v_over text[];
  v_provider text;
  v_live boolean;
  v_kind text;
  v_result jsonb;
BEGIN
  PERFORM app.require_super_admin();
  v_reason := app.require_reason(p_reason);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('plan_quota:' || p_tenant::text, 0));
  SELECT p.* INTO v_target FROM public.plans p WHERE p.code = p_plan_code;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plan not found' USING ERRCODE = 'OM002', DETAIL = 'plan_code';
  END IF;
  SELECT s.id, s.status, s.billing_provider, s.external_subscription_id, p.code AS plan_code, p.tier_rank, p.is_internal INTO v_sub
  FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
  WHERE s.tenant_id = p_tenant ORDER BY (s.status <> 'canceled') DESC, s.created_at DESC LIMIT 1 FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no subscription' USING ERRCODE = 'OM010';
  END IF;
  IF v_sub.plan_code = p_plan_code AND v_sub.status = 'active' THEN
    RAISE EXCEPTION 'already on this plan' USING ERRCODE = 'OM016';
  END IF;
  v_live := coalesce(v_sub.billing_provider, '') IN ('razorpay', 'stripe') AND v_sub.status <> 'canceled';
  -- Provider ids stay on a live subscription so billing can still be reconciled with the gateway.
  v_provider := CASE WHEN v_live THEN v_sub.billing_provider WHEN v_target.is_internal THEN 'internal' ELSE 'sandbox' END;
  v_kind := CASE WHEN v_target.is_internal THEN 'internal' WHEN v_sub.is_internal THEN 'leave_internal'
                 WHEN v_target.tier_rank < v_sub.tier_rank THEN 'downgrade' WHEN v_target.tier_rank > v_sub.tier_rank THEN 'upgrade' ELSE 'reactivate' END;
  UPDATE public.subscriptions s SET plan_id = v_target.id, status = 'active', billing_provider = v_provider,
    external_subscription_id = CASE WHEN v_live THEN s.external_subscription_id ELSE 'admin:' || pg_catalog.gen_random_uuid()::text END,
    current_period_start = CASE WHEN v_live THEN s.current_period_start ELSE pg_catalog.now() END,
    current_period_end = CASE WHEN v_live THEN s.current_period_end WHEN v_target.is_internal THEN NULL ELSE pg_catalog.now() + interval '1 month' END,
    trial_ends_at = NULL
  WHERE s.id = v_sub.id;
  SELECT pg_catalog.array_agg(u.metric_key) INTO v_over FROM app.tenant_plan_usage(p_tenant) u
  WHERE u.metric_key IN ('skus', 'warehouses', 'channels', 'pos_registers', 'seats') AND u.effective_limit IS NOT NULL AND u.used > u.effective_limit;
  IF v_over IS NOT NULL AND NOT coalesce(p_allow_over_limit, false) THEN
    RAISE EXCEPTION 'plan does not fit current usage' USING ERRCODE = 'OM017', DETAIL = v_over[1];
  END IF;
  UPDATE public.usage_counters c SET limit_value = app.effective_limit(p_tenant, 'monthly_orders', v_target.max_monthly_orders)
  WHERE c.tenant_id = p_tenant AND c.metric_key = 'monthly_orders' AND c.period_start = pg_catalog.date_trunc('month', pg_catalog.now());
  v_result := jsonb_build_object('old_plan', v_sub.plan_code, 'new_plan', v_target.code, 'old_status', v_sub.status, 'new_status', 'active',
    'kind', v_kind, 'provider', v_provider, 'billing_sync_required', v_live, 'over_limit', to_jsonb(coalesce(v_over, '{}'::text[])));
  PERFORM app.platform_audit(p_tenant, 'admin.plan_changed', 'subscription', v_sub.id::text,
    'Plan changed from ' || v_sub.plan_code || ' to ' || v_target.code || ' by platform staff',
    jsonb_build_object('plan', v_sub.plan_code, 'status', v_sub.status), jsonb_build_object('plan', v_target.code, 'status', 'active'),
    jsonb_build_object('reason', v_reason, 'kind', v_kind, 'billing_sync_required', v_live, 'over_limit', to_jsonb(coalesce(v_over, '{}'::text[]))));
  RETURN v_result;
END;
$$;

-- p_mode: 'set' (p_limit NULL = unlimited) or 'clear' (back to the plan limit).
CREATE FUNCTION app.rpc_admin_quota_override_set(p_tenant uuid, p_metric text, p_mode text, p_limit bigint, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := app.require_super_admin();
  v_reason text := app.require_reason(p_reason);
  v_old record;
  v_new record;
BEGIN
  IF p_mode IS NULL OR p_mode NOT IN ('set', 'clear') THEN
    RAISE EXCEPTION 'invalid mode' USING ERRCODE = '22023', DETAIL = 'mode';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('plan_quota:' || p_tenant::text, 0));
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant) THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE = 'OM002', DETAIL = 'tenant_id';
  END IF;
  SELECT u.* INTO v_old FROM app.tenant_plan_usage(p_tenant) u WHERE u.metric_key = p_metric;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unknown quota or no subscription' USING ERRCODE = '22023', DETAIL = 'metric';
  END IF;
  IF p_mode = 'set' THEN
    INSERT INTO public.platform_overrides (tenant_id, metric_key, limit_value, reason, set_by) VALUES (p_tenant, p_metric, p_limit, v_reason, v_actor)
    ON CONFLICT (tenant_id, metric_key) DO UPDATE SET limit_value = EXCLUDED.limit_value, reason = EXCLUDED.reason, set_by = EXCLUDED.set_by;
  ELSE
    DELETE FROM public.platform_overrides o WHERE o.tenant_id = p_tenant AND o.metric_key = p_metric;
  END IF;
  SELECT u.* INTO v_new FROM app.tenant_plan_usage(p_tenant) u WHERE u.metric_key = p_metric;
  UPDATE public.usage_counters c SET limit_value = v_new.effective_limit
  WHERE c.tenant_id = p_tenant AND c.metric_key = p_metric AND c.period_start = pg_catalog.date_trunc('month', pg_catalog.now());
  PERFORM app.platform_audit(p_tenant, 'admin.quota_override_' || CASE p_mode WHEN 'set' THEN 'set' ELSE 'cleared' END, 'tenant', p_tenant::text,
    'Quota override ' || CASE p_mode WHEN 'set' THEN 'set' ELSE 'cleared' END || ' for ' || p_metric,
    jsonb_build_object('metric', p_metric, 'limit', coalesce(v_old.effective_limit::text, 'unlimited')),
    jsonb_build_object('metric', p_metric, 'limit', coalesce(v_new.effective_limit::text, 'unlimited')), jsonb_build_object('reason', v_reason));
  RETURN jsonb_build_object('metric', p_metric, 'used', v_new.used, 'plan_limit', v_new.plan_limit, 'overridden', v_new.overridden, 'limit', v_new.effective_limit);
END;
$$;

CREATE FUNCTION app.rpc_admin_tenant_suspend(p_tenant uuid, p_suspend boolean, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reason text;
  v_at timestamptz;
  v_name text;
BEGIN
  PERFORM app.require_super_admin();
  v_reason := app.require_reason(p_reason);
  SELECT t.suspended_at, t.name INTO v_at, v_name FROM public.tenants t WHERE t.id = p_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE = 'OM002', DETAIL = 'tenant_id';
  END IF;
  IF p_suspend IS NULL OR p_suspend = (v_at IS NOT NULL) THEN
    RAISE EXCEPTION 'already in this state' USING ERRCODE = 'OM088', DETAIL = 'unchanged';
  END IF;
  IF p_suspend AND EXISTS (SELECT 1 FROM app.platform_tenants() t WHERE t.tenant_id = p_tenant AND t.is_internal) THEN
    RAISE EXCEPTION 'the internal workspace cannot be suspended' USING ERRCODE = 'OM088', DETAIL = 'internal_workspace';
  END IF;
  UPDATE public.tenants t SET suspended_at = CASE WHEN p_suspend THEN pg_catalog.now() END WHERE t.id = p_tenant;
  PERFORM app.platform_audit(p_tenant, CASE WHEN p_suspend THEN 'admin.tenant_suspended' ELSE 'admin.tenant_unsuspended' END, 'tenant', p_tenant::text,
    'Workspace ' || CASE WHEN p_suspend THEN 'suspended' ELSE 'reactivated' END || ' by platform staff',
    jsonb_build_object('suspended', NOT p_suspend), jsonb_build_object('suspended', p_suspend), jsonb_build_object('reason', v_reason));
  RETURN jsonb_build_object('tenant_id', p_tenant, 'name', v_name, 'suspended', p_suspend);
END;
$$;

-- p_tenant NULL = platform-wide default. p_enabled NULL = remove the row (inherit).
CREATE FUNCTION app.rpc_admin_feature_flag_set(p_tenant uuid, p_flag text, p_enabled boolean, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := app.require_super_admin();
  v_reason text := app.require_reason(p_reason);
  v_old boolean;
BEGIN
  IF p_flag IS NULL OR p_flag !~ '^[a-z][a-z0-9_]{1,59}$' THEN
    RAISE EXCEPTION 'invalid flag' USING ERRCODE = '22023', DETAIL = 'flag_key';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('feature_flag:' || coalesce(p_tenant::text, '*') || ':' || p_flag, 0));
  IF p_tenant IS NULL THEN
    SELECT g.enabled INTO v_old FROM public.platform_feature_flags g WHERE g.flag_key = p_flag;
    IF p_enabled IS NULL THEN
      DELETE FROM public.platform_feature_flags g WHERE g.flag_key = p_flag;
    ELSE
      INSERT INTO public.platform_feature_flags (flag_key, enabled, updated_by) VALUES (p_flag, p_enabled, v_actor)
      ON CONFLICT (flag_key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by;
    END IF;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant) THEN
      RAISE EXCEPTION 'workspace not found' USING ERRCODE = 'OM002', DETAIL = 'tenant_id';
    END IF;
    SELECT f.enabled INTO v_old FROM public.feature_flags f WHERE f.tenant_id = p_tenant AND f.flag_key = p_flag;
    IF p_enabled IS NULL THEN
      DELETE FROM public.feature_flags f WHERE f.tenant_id = p_tenant AND f.flag_key = p_flag;
    ELSE
      INSERT INTO public.feature_flags (tenant_id, flag_key, enabled) VALUES (p_tenant, p_flag, p_enabled)
      ON CONFLICT (tenant_id, flag_key) DO UPDATE SET enabled = EXCLUDED.enabled;
    END IF;
  END IF;
  PERFORM app.platform_audit(p_tenant, 'admin.feature_flag_set', 'feature_flag', p_flag, 'Feature flag ' || p_flag || ' changed',
    jsonb_build_object('enabled', coalesce(v_old::text, 'inherit')), jsonb_build_object('enabled', coalesce(p_enabled::text, 'inherit')),
    jsonb_build_object('reason', v_reason, 'scope', CASE WHEN p_tenant IS NULL THEN 'platform' ELSE 'tenant' END));
  RETURN jsonb_build_object('tenant_id', p_tenant, 'flag_key', p_flag, 'old', v_old, 'enabled', p_enabled);
END;
$$;

CREATE FUNCTION app.rpc_admin_feature_flags()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM app.require_super_admin(false);
  RETURN (SELECT coalesce(jsonb_agg(jsonb_build_object('key', k.key, 'platform_value', g.enabled, 'updated_at', g.updated_at,
            'tenants_on', (SELECT count(*) FROM public.feature_flags f WHERE f.flag_key = k.key AND f.enabled),
            'tenants_off', (SELECT count(*) FROM public.feature_flags f WHERE f.flag_key = k.key AND NOT f.enabled)) ORDER BY k.key), '[]'::jsonb)
          FROM (SELECT f1.flag_key AS key FROM public.feature_flags f1 UNION SELECT g1.flag_key FROM public.platform_feature_flags g1) k
          LEFT JOIN public.platform_feature_flags g ON g.flag_key = k.key);
END;
$$;

-- kind: sync_job | webhook | notification. Never returns request / response payloads.
CREATE FUNCTION app.rpc_admin_failures(p_kind text, p_tenant uuid, p_limit integer, p_offset integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_out jsonb;
BEGIN
  PERFORM app.require_super_admin(false);
  IF p_kind IS NULL OR p_kind NOT IN ('sync_job', 'webhook', 'notification') THEN
    RAISE EXCEPTION 'invalid kind' USING ERRCODE = '22023', DETAIL = 'kind';
  END IF;
  WITH f AS (
    SELECT j.id, j.tenant_id, j.job_type AS label, coalesce(c.channel, k.provider) AS source, j.status, j.attempts, j.last_error_code AS error_code,
           j.updated_at AS failed_at, j.channel_connection_id IS NOT NULL OR j.job_type IN ('tracking_poll', 'courier_test', 'label_fetch') AS retryable
    FROM public.sync_jobs j LEFT JOIN public.channel_connections c ON c.id = j.channel_connection_id
    LEFT JOIN public.courier_connections k ON k.id = j.courier_connection_id
    WHERE p_kind = 'sync_job' AND j.status IN ('failed', 'dead') AND (p_tenant IS NULL OR j.tenant_id = p_tenant)
    UNION ALL
    SELECT l.id, l.tenant_id, l.event, coalesce(c.channel, k.provider), l.status, l.attempt, l.error_code, l.created_at, false
    FROM public.sync_logs l LEFT JOIN public.channel_connections c ON c.id = l.channel_connection_id
    LEFT JOIN public.courier_connections k ON k.id = l.courier_connection_id
    WHERE p_kind = 'webhook' AND l.direction = 'inbound' AND l.status = 'failed' AND l.created_at > pg_catalog.now() - interval '30 days'
      AND (p_tenant IS NULL OR l.tenant_id = p_tenant)
    UNION ALL
    SELECT o.id, o.tenant_id, n.event_type, o.channel, o.status, o.attempts, o.last_error_code, o.updated_at, NOT o.metered
    FROM public.notification_outbox o JOIN public.notifications n ON n.id = o.notification_id
    WHERE p_kind = 'notification' AND o.status IN ('failed', 'dead') AND (p_tenant IS NULL OR o.tenant_id = p_tenant)
  ), page AS (
    SELECT f.*, t.name AS tenant_name, count(*) OVER () AS total_rows FROM f JOIN public.tenants t ON t.id = f.tenant_id
    ORDER BY f.failed_at DESC, f.id LIMIT least(greatest(coalesce(p_limit, 25), 1), 100) OFFSET greatest(coalesce(p_offset, 0), 0)
  )
  SELECT jsonb_build_object('total_rows', coalesce(max(p.total_rows), 0),
           'rows', coalesce(jsonb_agg(to_jsonb(p) - 'total_rows' ORDER BY p.failed_at DESC, p.id), '[]'::jsonb)) INTO v_out FROM page p;
  RETURN v_out;
END;
$$;

-- Marketplace jobs follow the merchant retry rules. Courier jobs that book, cancel or schedule something
-- with a carrier are left to the merchant: replaying them could buy a second label.
CREATE FUNCTION app.rpc_admin_requeue(p_kind text, p_id uuid, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reason text;
  v_job record;
BEGIN
  PERFORM app.require_super_admin();
  v_reason := app.require_reason(p_reason);
  IF p_kind = 'sync_job' THEN
    SELECT j.id, j.tenant_id, j.status, j.job_type AS label, j.channel_connection_id, j.courier_connection_id INTO v_job
    FROM public.sync_jobs j WHERE j.id = p_id FOR UPDATE;
  ELSIF p_kind = 'notification' THEN
    SELECT o.id, o.tenant_id, o.status, o.channel AS label, o.metered INTO v_job FROM public.notification_outbox o WHERE o.id = p_id FOR UPDATE;
  ELSE
    RAISE EXCEPTION 'invalid kind' USING ERRCODE = '22023', DETAIL = 'kind';
  END IF;
  IF v_job.id IS NULL THEN
    RAISE EXCEPTION 'job not found' USING ERRCODE = 'OM002', DETAIL = 'job_id';
  END IF;
  IF v_job.status NOT IN ('failed', 'dead') THEN
    RAISE EXCEPTION 'only failed jobs can be retried' USING ERRCODE = 'OM033';
  END IF;
  BEGIN
    IF p_kind = 'notification' THEN
      IF v_job.metered THEN
        RAISE EXCEPTION 'paid messages are not replayed' USING ERRCODE = 'OM033', DETAIL = 'merchant_only';
      END IF;
      UPDATE public.notification_outbox o SET status = 'queued', attempts = 0, run_after = pg_catalog.now(), completed_at = NULL,
        lease_token = NULL, leased_until = NULL WHERE o.id = p_id;
    ELSIF v_job.channel_connection_id IS NOT NULL THEN
      PERFORM app.sync_retry_apply(v_job.tenant_id, p_id);
    ELSIF v_job.label IN ('tracking_poll', 'courier_test', 'label_fetch') THEN
      IF NOT EXISTS (SELECT 1 FROM public.courier_connections k WHERE k.id = v_job.courier_connection_id AND k.tenant_id = v_job.tenant_id
                     AND k.status <> 'disconnected') THEN
        RAISE EXCEPTION 'courier is not connected' USING ERRCODE = 'OM030', DETAIL = 'connection_inactive';
      END IF;
      UPDATE public.sync_jobs j SET status = 'queued', attempts = 0, run_after = pg_catalog.now(), completed_at = NULL,
        lease_token = NULL, leased_until = NULL WHERE j.id = p_id;
    ELSE
      RAISE EXCEPTION 'only the merchant can repeat this courier action' USING ERRCODE = 'OM033', DETAIL = 'merchant_only';
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'a newer job is already queued' USING ERRCODE = 'OM033', DETAIL = 'already_queued';
  END;
  PERFORM app.platform_audit(v_job.tenant_id, 'admin.job_requeued', p_kind, p_id::text, 'Failed ' || v_job.label || ' job queued again by platform staff',
    jsonb_build_object('status', v_job.status), jsonb_build_object('status', 'queued'), jsonb_build_object('reason', v_reason, 'job_type', v_job.label));
  RETURN jsonb_build_object('kind', p_kind, 'id', p_id, 'tenant_id', v_job.tenant_id, 'status', 'queued');
END;
$$;

-- Messaging and AI usage this month, per workspace. AI rows stay at zero until Phase 9 writes ai_usage_logs.
CREATE FUNCTION app.rpc_admin_usage(p_limit integer, p_offset integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_from timestamptz := pg_catalog.date_trunc('month', pg_catalog.now());
  v_out jsonb;
BEGIN
  PERFORM app.require_super_admin(false);
  WITH sent AS (
    SELECT d.tenant_id, count(*) FILTER (WHERE d.channel = 'whatsapp') AS whatsapp, count(*) FILTER (WHERE d.channel = 'sms') AS sms,
           count(*) FILTER (WHERE d.sandbox) AS simulated, count(*) AS messages
    FROM public.notification_delivery_logs d WHERE d.created_at >= v_from AND d.status IN ('sent', 'sent_sandbox') GROUP BY d.tenant_id
  ), ai AS (
    SELECT a.tenant_id, sum(a.credits_used) AS credits FROM public.ai_usage_logs a WHERE a.created_at >= v_from GROUP BY a.tenant_id
  ), rows AS (
    SELECT t.id, t.name, coalesce(u.used_value, 0) AS metered_used, u.limit_value AS metered_limit, coalesce(s.whatsapp, 0) AS whatsapp,
           coalesce(s.sms, 0) AS sms, coalesce(s.simulated, 0) AS simulated, coalesce(s.messages, 0) AS messages, coalesce(ai.credits, 0) AS ai_credits
    FROM public.tenants t
    LEFT JOIN public.usage_counters u ON u.tenant_id = t.id AND u.metric_key = 'metered_messages' AND u.period_start = v_from
    LEFT JOIN sent s ON s.tenant_id = t.id LEFT JOIN ai ON ai.tenant_id = t.id
  ), page AS (
    SELECT r.* FROM rows r ORDER BY r.metered_used DESC, r.messages DESC, r.name, r.id
    LIMIT least(greatest(coalesce(p_limit, 25), 1), 100) OFFSET greatest(coalesce(p_offset, 0), 0)
  )
  SELECT jsonb_build_object('period_start', v_from,
    'totals', (SELECT jsonb_build_object('metered_used', coalesce(sum(r.metered_used), 0), 'whatsapp', coalesce(sum(r.whatsapp), 0), 'sms', coalesce(sum(r.sms), 0),
                 'simulated', coalesce(sum(r.simulated), 0), 'messages', coalesce(sum(r.messages), 0), 'ai_credits', coalesce(sum(r.ai_credits), 0)) FROM rows r),
    'total_rows', (SELECT count(*) FROM rows), 'rows', (SELECT coalesce(jsonb_agg(to_jsonb(p)), '[]'::jsonb) FROM page p)) INTO v_out;
  RETURN v_out;
END;
$$;

-- Platform trail only: control-plane actions, impersonation and what was done while impersonating.
CREATE FUNCTION app.rpc_admin_audit_logs(p_tenant uuid, p_action_prefix text, p_limit integer, p_offset integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_out jsonb;
BEGIN
  PERFORM app.require_super_admin(false);
  WITH page AS (
    SELECT a.id, a.tenant_id, t.name AS tenant_name, a.action, a.entity_type, a.entity_id, a.summary, a.status, a.actor_type, u.email AS actor_email,
           a.old_values, a.new_values, a.metadata, a.created_at, count(*) OVER () AS total_rows
    FROM public.audit_logs a LEFT JOIN public.tenants t ON t.id = a.tenant_id LEFT JOIN public.users u ON u.id = a.actor_user_id
    WHERE (a.action LIKE 'admin.%' OR a.action LIKE 'impersonation.%' OR a.actor_type = 'impersonated_admin')
      AND (p_tenant IS NULL OR a.tenant_id = p_tenant) AND (p_action_prefix IS NULL OR pg_catalog.starts_with(a.action, p_action_prefix))
    ORDER BY a.created_at DESC, a.id LIMIT least(greatest(coalesce(p_limit, 50), 1), 200) OFFSET greatest(coalesce(p_offset, 0), 0)
  )
  SELECT jsonb_build_object('total_rows', coalesce(max(p.total_rows), 0),
           'rows', coalesce(jsonb_agg(to_jsonb(p) - 'total_rows' ORDER BY p.created_at DESC, p.id), '[]'::jsonb)) INTO v_out FROM page p;
  RETURN v_out;
END;
$$;

-- ---------------------------------------------------------------------------
-- Impersonation sessions
-- ---------------------------------------------------------------------------
CREATE FUNCTION app.impersonation_close(p_actor uuid, p_only_expired boolean, p_end_reason text)
RETURNS integer
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_s record;
  v_reason text;
  v_n integer := 0;
BEGIN
  FOR v_s IN SELECT s.id, s.tenant_id, s.started_at, s.expires_at FROM public.impersonation_sessions s
             WHERE s.actor_user_id = p_actor AND s.ended_at IS NULL AND (NOT p_only_expired OR s.expires_at <= pg_catalog.now())
             ORDER BY s.id FOR UPDATE LOOP
    v_reason := CASE WHEN v_s.expires_at <= pg_catalog.now() THEN 'expired' ELSE p_end_reason END;
    UPDATE public.impersonation_sessions s SET ended_at = pg_catalog.now(), end_reason = v_reason WHERE s.id = v_s.id;
    PERFORM app.platform_audit(v_s.tenant_id, 'impersonation.ended', 'impersonation_session', v_s.id::text, 'Support access ended', NULL, NULL,
      jsonb_build_object('end_reason', v_reason, 'started_at', v_s.started_at, 'expires_at', v_s.expires_at));
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;

-- p_session_hash = sha256 of a random token that only the caller's HttpOnly cookie holds.
CREATE FUNCTION app.rpc_admin_impersonation_start(p_tenant uuid, p_reason text, p_session_hash text, p_ttl_minutes integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := app.require_super_admin(false);
  v_reason text := app.require_reason(p_reason);
  v_name text;
  v_s public.impersonation_sessions;
BEGIN
  -- Serialises two starts by the same actor.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('impersonation:' || v_actor::text, 0));
  PERFORM app.impersonation_close(v_actor, true, 'expired');
  IF EXISTS (SELECT 1 FROM public.impersonation_sessions s WHERE s.actor_user_id = v_actor AND s.ended_at IS NULL) THEN
    RAISE EXCEPTION 'already impersonating' USING ERRCODE = 'OM084';
  END IF;
  IF p_ttl_minutes IS NULL OR p_ttl_minutes NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'invalid duration' USING ERRCODE = '22023', DETAIL = 'ttl_minutes';
  END IF;
  SELECT t.name INTO v_name FROM public.tenants t WHERE t.id = p_tenant AND t.onboarding_completed_at IS NOT NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE = 'OM002', DETAIL = 'tenant_id';
  END IF;
  IF EXISTS (SELECT 1 FROM public.tenant_memberships m JOIN public.platform_admins pa ON pa.user_id = m.user_id WHERE m.tenant_id = p_tenant) THEN
    RAISE EXCEPTION 'workspace belongs to platform staff' USING ERRCODE = 'OM088', DETAIL = 'platform_staff';
  END IF;
  INSERT INTO public.impersonation_sessions (tenant_id, actor_user_id, auth_session_id, session_hash, reason, expires_at)
  VALUES (p_tenant, v_actor, pg_catalog.current_setting('app.platform_auth_session')::uuid, p_session_hash, v_reason,
          pg_catalog.now() + pg_catalog.make_interval(mins => p_ttl_minutes))
  RETURNING * INTO v_s;
  PERFORM app.platform_audit(p_tenant, 'impersonation.started', 'impersonation_session', v_s.id::text, 'Support access started', NULL, NULL,
    jsonb_build_object('reason', v_reason, 'expires_at', v_s.expires_at));
  RETURN jsonb_build_object('session_id', v_s.id, 'tenant_id', p_tenant, 'tenant_name', v_name, 'expires_at', v_s.expires_at);
END;
$$;

-- Ends every open session of the caller ('expired' only closes those already past their time).
-- Works while impersonating and after expiry; safe to repeat.
CREATE FUNCTION app.rpc_admin_impersonation_stop(p_end_reason text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := app.require_super_admin(false);
BEGIN
  IF p_end_reason IS NULL OR p_end_reason NOT IN ('stopped', 'signed_out', 'expired') THEN
    RAISE EXCEPTION 'invalid end reason' USING ERRCODE = '22023', DETAIL = 'end_reason';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('impersonation:' || v_actor::text, 0));
  RETURN app.impersonation_close(v_actor, p_end_reason = 'expired', p_end_reason);
END;
$$;

CREATE FUNCTION app.rpc_admin_impersonation_sessions(p_limit integer, p_offset integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_out jsonb;
BEGIN
  PERFORM app.require_super_admin(false);
  WITH page AS (
    SELECT s.id, s.tenant_id, t.name AS tenant_name, u.email AS actor_email, s.reason, s.started_at, s.expires_at, s.ended_at,
           CASE WHEN s.ended_at IS NOT NULL THEN s.end_reason WHEN s.expires_at <= pg_catalog.now() THEN 'expired' ELSE 'active' END AS state,
           count(*) OVER () AS total_rows
    FROM public.impersonation_sessions s JOIN public.tenants t ON t.id = s.tenant_id JOIN public.users u ON u.id = s.actor_user_id
    ORDER BY s.started_at DESC, s.id LIMIT least(greatest(coalesce(p_limit, 25), 1), 100) OFFSET greatest(coalesce(p_offset, 0), 0)
  )
  SELECT jsonb_build_object('total_rows', coalesce(max(p.total_rows), 0),
           'rows', coalesce(jsonb_agg(to_jsonb(p) - 'total_rows' ORDER BY p.started_at DESC, p.id), '[]'::jsonb)) INTO v_out FROM page p;
  RETURN v_out;
END;
$$;

-- ===========================================================================
-- N. RLS, grants, ownership
-- ===========================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['supplier_products', 'purchase_order_items', 'purchase_receipts', 'purchase_receipt_items', 'supplier_payments',
                             'marketplace_settlements', 'marketplace_settlement_lines', 'risk_settings', 'platform_overrides',
                             'platform_feature_flags', 'impersonation_sessions'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['supplier_products', 'purchase_order_items', 'purchase_receipts', 'purchase_receipt_items', 'supplier_payments',
                             'marketplace_settlements', 'marketplace_settlement_lines', 'risk_settings'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))',
                   tbl || '_tenant_isolation', tbl);
  END LOOP;
  -- Prices, costs and payouts: managers only, for every tenant session.
  FOREACH tbl IN ARRAY ARRAY['suppliers', 'supplier_products', 'purchase_orders', 'purchase_order_items', 'purchase_receipts', 'purchase_receipt_items',
                             'supplier_payments', 'marketplace_settlements', 'marketplace_settlement_lines', 'risk_settings'] LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM app_runtime', tbl);
    EXECUTE format('GRANT SELECT ON public.%I TO app_runtime', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO app_runtime '
                   'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))', tbl || '_read_scope', tbl);
    EXECUTE format('GRANT SELECT, INSERT ON public.%I TO ledger_writer', tbl);
  END LOOP;
  -- Tables the daily risk scan reads without a tenant context.
  FOREACH tbl IN ARRAY ARRAY['suppliers', 'supplier_products', 'risk_settings'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO ledger_writer USING ((SELECT app.sync_runner_scope(tenant_id))) '
                   'WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)))', tbl || '_ledger_worker', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['b2b_accounts', 'sync_jobs'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO ledger_writer USING ((SELECT app.sync_runner_scope(tenant_id)))',
                   tbl || '_ledger_worker', tbl);
  END LOOP;
END $$;
CREATE POLICY platform_overrides_deny ON public.platform_overrides FOR ALL USING (false);
CREATE POLICY impersonation_sessions_deny ON public.impersonation_sessions FOR ALL USING (false);
CREATE POLICY platform_feature_flags_read ON public.platform_feature_flags FOR SELECT USING (true);
GRANT SELECT (flag_key, enabled) ON public.platform_feature_flags TO app_runtime;

GRANT UPDATE ON public.suppliers, public.supplier_products, public.purchase_orders, public.purchase_order_items, public.supplier_payments,
  public.marketplace_settlements, public.risk_settings TO ledger_writer;
-- Draft lines and the supplied-SKU list are replaced as a whole; nothing else is ever deleted.
GRANT DELETE ON public.supplier_products, public.purchase_order_items TO ledger_writer;
GRANT UPDATE (cost_price) ON public.products TO ledger_writer;
GRANT SELECT (id, tenant_id, status, job_type, channel_connection_id, courier_connection_id, updated_at) ON public.sync_jobs TO ledger_writer;
GRANT SELECT (suspended_at) ON public.tenants TO ledger_writer;

CREATE FUNCTION app.tg_purchase_receipt_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'goods receipts are append-only' USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER purchase_receipts_00_immutable BEFORE UPDATE ON public.purchase_receipts
  FOR EACH ROW EXECUTE FUNCTION app.tg_purchase_receipt_immutable();
CREATE TRIGGER purchase_receipt_items_00_immutable BEFORE UPDATE ON public.purchase_receipt_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_purchase_receipt_immutable();

-- Ownership.
GRANT CREATE ON SCHEMA app TO ledger_writer, audit_writer;
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'rpc_supplier_save(jsonb, uuid, timestamptz)', 'rpc_supplier_delete(uuid, timestamptz)', 'rpc_po_save(jsonb, uuid, timestamptz, text)',
    'rpc_po_transition(uuid, text, text, timestamptz)', 'rpc_po_receive(uuid, jsonb, uuid, text, text, text)', 'rpc_supplier_payment(jsonb, text)',
    'rpc_supplier_payment_void(uuid, text)', 'po_receiving_list(text, integer, integer)', 'po_receiving_detail(uuid)',
    'inventory_valuation(text, integer, integer)', 'rpc_settlement_import(jsonb, text)', 'rpc_settlement_review(uuid, text, text, text, timestamptz)',
    'rpc_freight_record(jsonb, text, text)', 'rpc_freight_review(uuid, text, text, text, text, timestamptz)', 'rpc_risk_scan()',
    'rpc_risk_settings_save(jsonb)', 'risk_scan_due(integer)', 'risk_scan_tenant(uuid)', 'assert_fresh(timestamptz, timestamptz)'] LOOP
    EXECUTE 'ALTER FUNCTION app.' || f || ' OWNER TO ledger_writer';
    EXECUTE 'REVOKE ALL ON FUNCTION app.' || f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    IF f !~ '^(risk_scan|assert_fresh)' THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION app.' || f || ' TO app_runtime';
    END IF;
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'rpc_admin_kpis()', 'rpc_admin_tenants(text, text, text, integer, integer)', 'rpc_admin_tenant_detail(uuid)',
    'rpc_admin_plan_change(uuid, text, text, boolean)', 'rpc_admin_quota_override_set(uuid, text, text, bigint, text)',
    'rpc_admin_tenant_suspend(uuid, boolean, text)', 'rpc_admin_feature_flag_set(uuid, text, boolean, text)', 'rpc_admin_feature_flags()',
    'rpc_admin_failures(text, uuid, integer, integer)', 'rpc_admin_requeue(text, uuid, text)', 'rpc_admin_usage(integer, integer)',
    'rpc_admin_audit_logs(uuid, text, integer, integer)', 'rpc_admin_impersonation_start(uuid, text, text, integer)',
    'rpc_admin_impersonation_stop(text)', 'rpc_admin_impersonation_sessions(integer, integer)', 'rpc_admin_plans()',
    'session_bootstrap(text)', 'session_impersonation(text, text)', 'set_platform_context_jwt(text)', 'set_impersonation_context_jwt(text, uuid, text)'] LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION app.' || f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'GRANT EXECUTE ON FUNCTION app.' || f || ' TO app_login';
  END LOOP;
  -- Owner-only internals.
  FOREACH f IN ARRAY ARRAY[
    'context_claim()', 'set_impersonation_context(uuid, uuid, uuid, text)', 'set_platform_context(uuid, uuid)', 'platform_actor()',
    'require_super_admin(boolean)', 'require_reason(text)', 'platform_audit(uuid, text, text, text, text, jsonb, jsonb, jsonb, text)',
    'audit_risk_scan(uuid, integer)', 'current_impersonation_id()', 'impersonation_assert_live()', 'effective_limit(uuid, text, bigint)', 'tenant_plan_usage(uuid)', 'platform_tenants()',
    'impersonation_close(uuid, boolean, text)', 'sync_retry_apply(uuid, uuid)', 'po_payable(text, numeric, numeric)', 'tg_block_impersonation()',
    'tg_freight_cod_status()', 'tg_subscriptions_lifecycle()', 'tg_purchase_receipt_immutable()'] LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION app.' || f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
  END LOOP;
END $$;
ALTER FUNCTION app.platform_audit(uuid, text, text, text, text, jsonb, jsonb, jsonb, text) OWNER TO audit_writer;
ALTER FUNCTION app.audit_risk_scan(uuid, integer) OWNER TO audit_writer;
REVOKE CREATE ON SCHEMA app FROM ledger_writer, audit_writer;

GRANT EXECUTE ON FUNCTION app.risk_scan_due(integer) TO sync_worker;
GRANT EXECUTE ON FUNCTION app.audit_risk_scan(uuid, integer) TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.po_payable(text, numeric, numeric) TO app_runtime, ledger_writer;
GRANT EXECUTE ON FUNCTION app.current_impersonation_id() TO app_runtime, ledger_writer, tenant_provisioner, sync_runner, audit_writer;
GRANT EXECUTE ON FUNCTION app.impersonation_assert_live() TO tenant_provisioner;
GRANT EXECUTE ON FUNCTION app.platform_actor() TO audit_writer;
GRANT EXECUTE ON FUNCTION app.effective_limit(uuid, text, bigint) TO app_runtime, ledger_writer, tenant_provisioner, sync_runner;
GRANT EXECUTE ON FUNCTION app.sync_retry_apply(uuid, uuid) TO sync_runner;

DROP FUNCTION app.p8_patch_function(regprocedure, text, text);

-- ===========================================================================
-- O. Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity, EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid) AS has_policy
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF NOT (r.relrowsecurity AND r.relforcerowsecurity AND r.has_policy) THEN
      RAISE EXCEPTION 'RLS coverage gap on public.%', r.relname;
    END IF;
  END LOOP;
  FOR r IN SELECT unnest(ARRAY['suppliers', 'supplier_products', 'purchase_orders', 'purchase_order_items', 'purchase_receipts', 'purchase_receipt_items',
                               'supplier_payments', 'marketplace_settlements', 'marketplace_settlement_lines', 'risk_settings', 'platform_overrides',
                               'platform_feature_flags', 'impersonation_sessions']) AS t LOOP
    IF has_table_privilege('app_runtime', 'public.' || r.t, 'INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege('app_runtime', 'public.' || r.t, 'INSERT,UPDATE') THEN
      RAISE EXCEPTION 'app_runtime must not write public.% directly', r.t;
    END IF;
  END LOOP;
  IF has_any_column_privilege('app_runtime', 'public.impersonation_sessions', 'SELECT') OR has_any_column_privilege('app_login', 'public.impersonation_sessions', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.tenants', 'suspended_at', 'UPDATE') THEN
    RAISE EXCEPTION 'platform state must not be reachable from tenant sessions';
  END IF;
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.prosecdef, p.proconfig, p.prosrc FROM pg_proc p
    WHERE p.pronamespace = 'app'::regnamespace AND p.proname LIKE 'rpc\_admin\_%'
  LOOP
    IF NOT r.prosecdef OR NOT ('search_path=""' = ANY (r.proconfig)) OR r.prosrc !~ 'app\.require_super_admin\(' THEN
      RAISE EXCEPTION 'control-plane function % is not guarded', r.f;
    END IF;
    IF has_function_privilege('app_runtime', r.f, 'EXECUTE') OR has_function_privilege('sync_worker', r.f, 'EXECUTE') OR has_function_privilege('anon', r.f, 'EXECUTE') THEN
      RAISE EXCEPTION 'control-plane function % is reachable from a tenant session', r.f;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('app_login', 'app_runtime', 'ledger_writer', 'sync_runner', 'tenant_provisioner', 'audit_writer')
             AND (rolbypassrls OR rolsuper)) THEN
    RAISE EXCEPTION 'application roles must not bypass RLS';
  END IF;
END $$;
