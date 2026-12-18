-- Phase 5A (Part 1): unified order hub, B2C POS, B2B billing, invoice vault, multi-currency locks.
--
--  O1  Cost boundary: app_runtime has column-level SELECT on products WITHOUT cost_price. Cost is
--      readable only through app.product_costs(), which answers tenant_admin / operations_manager.
--  O2  Orders: unified channels (marketplaces, offline_pos, b2b_wholesale, crm_direct, manual),
--      statuses pending -> confirmed -> packed -> shipped -> delivered | cancelled | return_rto,
--      payment types prepaid / cod / credit, dispatch SLA, locked currency + exchange rate.
--      order_items track reserved / fulfilled / returned quantities per line.
--  O3  Stock coupling: reservation (available -> reserved), sale (reserved / available -> out),
--      release (reserved -> available), sale_reversal (void: out -> reserved), return (restock).
--      Every leg goes through app.stock_post_leg (snapshot row lock, no-negative check).
--  O4  Invoice vault: tax invoices, proformas, delivery challans, credit notes, payment receipts,
--      marketplace documents (source = marketplace), gap-free numbering per (tenant, series) under
--      a row lock held to commit. Totals are computed by the server TaxEngine and re-verified here
--      (line arithmetic, header sums, tax-vs-rate tolerance); base-currency totals and the exchange
--      rate are resolved and locked here, never taken from the caller.
--  O5  POS registers (plan quota) and sessions (one open session per register, cash expectation).
--  O6  B2B accounts: tax id, addresses, credit terms / limit / hold, wholesale tier; credit check
--      on tax-invoice issue (override is explicit and audited by the caller).
--  O7  Marketplace jobs: order_fetch / fulfillment_update / invoice_fetch / credit_note_fetch on
--      the Phase 4 outbox; ingestion runs as ledger_writer under the worker scope.
--  O8  Monthly order and POS register quotas under the Phase 2 per-tenant advisory lock (worker
--      ingestion is counted but never blocked: marketplace orders already exist).
--  O9  Carry-forward: listing_deactivate on product soft delete, returns validated against
--      shipped quantity, lost-in-transit transfer receipts.
--
--  Roles: every RPC is SECURITY DEFINER owned by ledger_writer (NOLOGIN, NOBYPASSRLS) with an
--  empty search_path, re-checks the role under FOR SHARE OF tm (app.require_role_locked), and is
--  executable by app_runtime only. app_runtime has SELECT only on order / invoice tables.
--
--  Error codes (new): OM040 invalid order transition (DETAIL from>to), OM041 stale record,
--  OM042 credit limit (DETAIL credit_limit | credit_hold), OM043 document state (DETAIL names it),
--  OM044 payment mismatch (DETAIL payments_total | cash_tendered | overpayment | method),
--  OM045 exchange rate missing, OM046 price override not permitted, OM047 totals mismatch
--  (DETAIL names the field), OM048 POS session (DETAIL session_closed | session_open |
--  register_inactive), OM049 return exceeds shipped quantity.

-- ===========================================================================
-- Helpers
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.currency_minor_units(p_currency text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_currency IN ('JPY', 'KRW', 'VND', 'CLP', 'ISK', 'UGX', 'XAF', 'XOF', 'PYG', 'RWF', 'KMF', 'GNF', 'DJF', 'VUV', 'XPF') THEN 0
    WHEN p_currency IN ('BHD', 'KWD', 'OMR', 'JOD', 'TND', 'IQD', 'LYD') THEN 3
    ELSE 2
  END;
$$;
REVOKE ALL ON FUNCTION app.currency_minor_units(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.currency_minor_units(text) TO app_runtime, ledger_writer, sync_runner;

GRANT EXECUTE ON FUNCTION app.sync_runner_scope(uuid) TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.require_tenant() TO ledger_writer;

-- ===========================================================================
-- O1: cost_price boundary
-- ===========================================================================
REVOKE SELECT ON public.products FROM app_runtime;
DO $$
DECLARE
  v_cols text;
BEGIN
  SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum) INTO v_cols
  FROM pg_attribute a
  WHERE a.attrelid = 'public.products'::regclass AND a.attnum > 0 AND NOT a.attisdropped
    AND a.attname <> 'cost_price';
  EXECUTE format('GRANT SELECT (%s) ON public.products TO app_runtime', v_cols);
END $$;

-- Cost-aware roles get rows; every other role gets none (callers LEFT JOIN, so cost is NULL).
CREATE OR REPLACE FUNCTION app.product_costs(p_product_ids uuid[])
RETURNS TABLE (product_id uuid, cost_price numeric)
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
  IF p_product_ids IS NOT NULL AND cardinality(p_product_ids) > 10000 THEN
    RAISE EXCEPTION 'too many products' USING ERRCODE = '22023', DETAIL = 'product_ids';
  END IF;
  RETURN QUERY
  SELECT p.id, p.cost_price
  FROM public.products p
  WHERE p.tenant_id = v_tenant AND (p_product_ids IS NULL OR p.id = ANY (p_product_ids));
END;
$$;

-- ===========================================================================
-- O2: vocabulary normalisation for Phase 1/2 rows (seeded dashboard data)
-- ===========================================================================
UPDATE public.orders SET channel = CASE channel WHEN 'pos' THEN 'offline_pos' WHEN 'b2b' THEN 'b2b_wholesale' ELSE channel END
WHERE channel IN ('pos', 'b2b');
UPDATE public.orders SET status = 'return_rto' WHERE status = 'rto';

-- ===========================================================================
-- O6: b2b_accounts
-- ===========================================================================
ALTER TABLE public.b2b_accounts
  ADD COLUMN legal_name text,
  ADD COLUMN tax_id_type text,
  ADD COLUMN email text,
  ADD COLUMN phone text,
  ADD COLUMN shipping_address jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN country_code char(2),
  ADD COLUMN place_of_supply text,
  ADD COLUMN currency char(3),
  ADD COLUMN credit_terms text NOT NULL DEFAULT 'due_on_receipt',
  ADD COLUMN credit_hold boolean NOT NULL DEFAULT false,
  ADD COLUMN wholesale_tier text,
  ADD COLUMN tax_exempt boolean NOT NULL DEFAULT false,
  ADD COLUMN notes text,
  ADD COLUMN created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT;

UPDATE public.b2b_accounts SET credit_terms = CASE
  WHEN credit_terms_days IS NULL OR credit_terms_days = 0 THEN 'due_on_receipt'
  WHEN credit_terms_days <= 7 THEN 'net_7'
  WHEN credit_terms_days <= 15 THEN 'net_15'
  WHEN credit_terms_days <= 30 THEN 'net_30'
  WHEN credit_terms_days <= 45 THEN 'net_45'
  WHEN credit_terms_days <= 60 THEN 'net_60'
  ELSE 'net_90' END;

ALTER TABLE public.b2b_accounts
  ADD CONSTRAINT b2b_accounts_name_length CHECK (char_length(btrim(name)) BETWEEN 2 AND 200),
  ADD CONSTRAINT b2b_accounts_legal_name_length CHECK (legal_name IS NULL OR char_length(legal_name) BETWEEN 2 AND 200),
  ADD CONSTRAINT b2b_accounts_tax_id_format CHECK (tax_id IS NULL OR tax_id ~ '^[A-Za-z0-9 -]{2,32}$'),
  ADD CONSTRAINT b2b_accounts_tax_id_type_check CHECK (
    tax_id_type IS NULL OR tax_id_type IN ('gstin', 'vat', 'trn', 'ein', 'abn', 'gst_hst', 'other')),
  ADD CONSTRAINT b2b_accounts_email_format CHECK (email IS NULL OR email ~ '^[^@\s]{1,64}@[^@\s]{1,190}$'),
  ADD CONSTRAINT b2b_accounts_phone_format CHECK (phone IS NULL OR phone ~ '^[0-9+() -]{5,24}$'),
  ADD CONSTRAINT b2b_accounts_country_format CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$'),
  ADD CONSTRAINT b2b_accounts_pos_format CHECK (place_of_supply IS NULL OR place_of_supply ~ '^[A-Z0-9-]{1,10}$'),
  ADD CONSTRAINT b2b_accounts_currency_format CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT b2b_accounts_credit_terms_check CHECK (
    credit_terms IN ('due_on_receipt', 'net_7', 'net_15', 'net_30', 'net_45', 'net_60', 'net_90')),
  ADD CONSTRAINT b2b_accounts_tier_format CHECK (wholesale_tier IS NULL OR wholesale_tier ~ '^[A-Za-z0-9 _-]{1,40}$'),
  ADD CONSTRAINT b2b_accounts_notes_length CHECK (notes IS NULL OR char_length(notes) <= 2000),
  ADD CONSTRAINT b2b_accounts_address_shape CHECK (
    jsonb_typeof(billing_address) = 'object' AND char_length(billing_address::text) <= 1000
    AND jsonb_typeof(shipping_address) = 'object' AND char_length(shipping_address::text) <= 1000);

-- credit_terms_days becomes derived (kept for Phase 1 readers).
CREATE OR REPLACE FUNCTION app.credit_terms_days(p_terms text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_terms
    WHEN 'net_7' THEN 7 WHEN 'net_15' THEN 15 WHEN 'net_30' THEN 30 WHEN 'net_45' THEN 45
    WHEN 'net_60' THEN 60 WHEN 'net_90' THEN 90 ELSE 0 END;
$$;
REVOKE ALL ON FUNCTION app.credit_terms_days(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.credit_terms_days(text) TO app_runtime, ledger_writer;

CREATE INDEX b2b_accounts_tenant_live_idx ON public.b2b_accounts (tenant_id, lower(name)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX b2b_accounts_tenant_tax_id_live_key
  ON public.b2b_accounts (tenant_id, upper(tax_id)) WHERE deleted_at IS NULL AND tax_id IS NOT NULL;

-- ===========================================================================
-- Exchange rates (append-only history; 1 base_currency = rate quote_currency)
-- ===========================================================================
ALTER TABLE public.exchange_rates ALTER COLUMN rate TYPE numeric(20, 10);
ALTER TABLE public.exchange_rates
  ADD COLUMN source text NOT NULL DEFAULT 'manual',
  ADD COLUMN created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT;
ALTER TABLE public.exchange_rates
  ADD CONSTRAINT exchange_rates_currency_format CHECK (
    base_currency ~ '^[A-Z]{3}$' AND quote_currency ~ '^[A-Z]{3}$' AND base_currency <> quote_currency),
  ADD CONSTRAINT exchange_rates_rate_bounds CHECK (rate > 0 AND rate < 10000000),
  ADD CONSTRAINT exchange_rates_source_check CHECK (source IN ('manual', 'api', 'marketplace'));
CREATE INDEX exchange_rates_tenant_pair_locked_idx
  ON public.exchange_rates (tenant_id, base_currency, quote_currency, locked_at DESC);

-- ===========================================================================
-- Document numbering series (gap-free per tenant + series under a row lock)
-- ===========================================================================
ALTER TABLE public.invoice_number_series
  ADD COLUMN series_key text,
  ADD COLUMN padding integer NOT NULL DEFAULT 6;
UPDATE public.invoice_number_series
SET series_key = 'custom_' || left(md5(prefix), 8)
WHERE series_key IS NULL;
ALTER TABLE public.invoice_number_series ALTER COLUMN series_key SET NOT NULL;
ALTER TABLE public.invoice_number_series
  ADD CONSTRAINT invoice_number_series_key_unique UNIQUE (tenant_id, series_key),
  ADD CONSTRAINT invoice_number_series_key_format CHECK (series_key ~ '^[a-z][a-z0-9_]{1,39}$'),
  ADD CONSTRAINT invoice_number_series_prefix_format CHECK (prefix ~ '^[A-Za-z0-9/_-]{1,16}$'),
  ADD CONSTRAINT invoice_number_series_padding_check CHECK (padding BETWEEN 1 AND 12);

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
  END;
$$;

-- ===========================================================================
-- O5: POS registers and sessions
-- ===========================================================================
CREATE TABLE public.pos_registers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL,
  code text NOT NULL,
  name text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_registers_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT pos_registers_code_unique UNIQUE (tenant_id, code),
  CONSTRAINT pos_registers_warehouse_fkey
    FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT pos_registers_code_format CHECK (code ~ '^[A-Z0-9][A-Z0-9-]{1,19}$'),
  CONSTRAINT pos_registers_name_length CHECK (char_length(btrim(name)) BETWEEN 2 AND 80)
);
CREATE INDEX pos_registers_tenant_warehouse_idx ON public.pos_registers (tenant_id, warehouse_id);
CREATE TRIGGER pos_registers_updated_at
BEFORE UPDATE ON public.pos_registers
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.pos_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  register_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open',
  currency char(3) NOT NULL,
  opening_float numeric(14, 4) NOT NULL DEFAULT 0,
  expected_cash numeric(14, 4),
  counted_cash numeric(14, 4),
  notes text,
  opened_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  closed_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pos_sessions_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT pos_sessions_register_fkey
    FOREIGN KEY (tenant_id, register_id) REFERENCES public.pos_registers (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT pos_sessions_status_check CHECK (status IN ('open', 'closed')),
  CONSTRAINT pos_sessions_closed_shape CHECK (
    (status = 'closed') = (closed_at IS NOT NULL AND counted_cash IS NOT NULL AND expected_cash IS NOT NULL)),
  CONSTRAINT pos_sessions_amounts_nonneg CHECK (
    opening_float >= 0 AND coalesce(counted_cash, 0) >= 0 AND coalesce(expected_cash, 0) >= 0),
  CONSTRAINT pos_sessions_notes_length CHECK (notes IS NULL OR char_length(notes) <= 1000)
);
CREATE UNIQUE INDEX pos_sessions_one_open_key ON public.pos_sessions (tenant_id, register_id) WHERE status = 'open';
CREATE INDEX pos_sessions_tenant_opened_idx ON public.pos_sessions (tenant_id, opened_at DESC);
CREATE TRIGGER pos_sessions_updated_at
BEFORE UPDATE ON public.pos_sessions
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ===========================================================================
-- O2: orders
-- ===========================================================================
UPDATE public.orders SET payment_status = CASE
  WHEN payment_status IN ('paid', 'refunded', 'partially_paid', 'unpaid') THEN payment_status
  ELSE 'unpaid' END;

ALTER TABLE public.orders
  ADD COLUMN order_number text,
  ADD COLUMN source text NOT NULL DEFAULT 'manual',
  ADD COLUMN channel_connection_id uuid,
  ADD COLUMN payment_type text NOT NULL DEFAULT 'prepaid',
  ADD COLUMN customer_name text,
  ADD COLUMN customer_phone text,
  ADD COLUMN customer_email text,
  ADD COLUMN customer_tax_id text,
  ADD COLUMN billing_address jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN shipping_address jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN place_of_supply text,
  ADD COLUMN tax_profile_id uuid,
  ADD COLUMN tax_regime text,
  ADD COLUMN prices_include_tax boolean NOT NULL DEFAULT false,
  ADD COLUMN discount_total numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN shipping_total numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN rounding_adjustment numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN base_currency char(3),
  ADD COLUMN exchange_rate numeric(20, 10),
  ADD COLUMN base_grand_total numeric(14, 4),
  ADD COLUMN pos_session_id uuid,
  ADD COLUMN stock_short boolean NOT NULL DEFAULT false,
  ADD COLUMN carrier text,
  ADD COLUMN tracking_number text,
  ADD COLUMN external_status text,
  ADD COLUMN cancel_reason text,
  ADD COLUMN notes text,
  ADD COLUMN created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  ADD COLUMN placed_at timestamptz,
  ADD COLUMN confirmed_at timestamptz,
  ADD COLUMN packed_at timestamptz,
  ADD COLUMN shipped_at timestamptz,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN returned_at timestamptz;

UPDATE public.orders SET
  payment_type = CASE WHEN channel = 'b2b_wholesale' THEN 'credit' ELSE 'prepaid' END,
  source = CASE
    WHEN channel = 'offline_pos' THEN 'pos'
    WHEN channel = 'b2b_wholesale' THEN 'b2b'
    WHEN channel IN ('amazon', 'flipkart', 'shopify', 'woocommerce', 'meesho', 'ebay', 'walmart', 'noon', 'sandbox_simulator')
      THEN 'marketplace'
    ELSE 'manual' END,
  placed_at = created_at;

ALTER TABLE public.orders
  ALTER COLUMN payment_status SET DEFAULT 'unpaid',
  ALTER COLUMN payment_status SET NOT NULL,
  ALTER COLUMN placed_at SET DEFAULT now(),
  ALTER COLUMN placed_at SET NOT NULL;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_channel_check CHECK (channel IN (
    'amazon', 'flipkart', 'shopify', 'woocommerce', 'meesho', 'ebay', 'walmart', 'noon', 'sandbox_simulator',
    'offline_pos', 'b2b_wholesale', 'crm_direct', 'manual')),
  ADD CONSTRAINT orders_status_check CHECK (status IN (
    'pending', 'confirmed', 'packed', 'shipped', 'delivered', 'cancelled', 'return_rto')),
  ADD CONSTRAINT orders_payment_type_check CHECK (payment_type IN ('prepaid', 'cod', 'credit')),
  ADD CONSTRAINT orders_payment_status_check CHECK (payment_status IN ('unpaid', 'partially_paid', 'paid', 'refunded')),
  ADD CONSTRAINT orders_source_check CHECK (source IN ('manual', 'pos', 'b2b', 'marketplace', 'quote')),
  ADD CONSTRAINT orders_currency_format CHECK (currency ~ '^[A-Z]{3}$' AND (base_currency IS NULL OR base_currency ~ '^[A-Z]{3}$')),
  ADD CONSTRAINT orders_fx_shape CHECK (
    (exchange_rate IS NULL OR exchange_rate > 0) AND ((exchange_rate IS NULL) = (base_grand_total IS NULL))),
  ADD CONSTRAINT orders_extra_amounts CHECK (
    discount_total >= 0 AND shipping_total >= 0 AND abs(rounding_adjustment) < 1
    AND (base_grand_total IS NULL OR base_grand_total >= 0)),
  ADD CONSTRAINT orders_grand_total_math CHECK (
    source = 'marketplace' OR grand_total = subtotal + tax_total + shipping_total + rounding_adjustment),
  ADD CONSTRAINT orders_order_number_format CHECK (order_number IS NULL OR order_number ~ '^[A-Za-z0-9/_-]{1,40}$'),
  ADD CONSTRAINT orders_external_id_format CHECK (external_order_id IS NULL OR external_order_id ~ '^[[:print:]]{1,120}$'),
  ADD CONSTRAINT orders_marketplace_ref CHECK (source <> 'marketplace' OR external_order_id IS NOT NULL),
  ADD CONSTRAINT orders_customer_lengths CHECK (
    (customer_name IS NULL OR char_length(customer_name) <= 200)
    AND (customer_phone IS NULL OR customer_phone ~ '^[0-9+() -]{3,24}$')
    AND (customer_email IS NULL OR customer_email ~ '^[^@\s]{1,64}@[^@\s]{1,190}$')
    AND (customer_tax_id IS NULL OR customer_tax_id ~ '^[A-Za-z0-9 -]{2,32}$')),
  ADD CONSTRAINT orders_address_shape CHECK (
    jsonb_typeof(billing_address) = 'object' AND char_length(billing_address::text) <= 1000
    AND jsonb_typeof(shipping_address) = 'object' AND char_length(shipping_address::text) <= 1000),
  ADD CONSTRAINT orders_pos_format CHECK (place_of_supply IS NULL OR place_of_supply ~ '^[A-Z0-9-]{1,10}$'),
  ADD CONSTRAINT orders_text_lengths CHECK (
    (notes IS NULL OR char_length(notes) <= 2000) AND (cancel_reason IS NULL OR char_length(cancel_reason) <= 300)
    AND (carrier IS NULL OR char_length(carrier) <= 80) AND (tracking_number IS NULL OR tracking_number ~ '^[[:print:]]{1,80}$')
    AND (external_status IS NULL OR char_length(external_status) <= 60)),
  ADD CONSTRAINT orders_metadata_shape CHECK (jsonb_typeof(metadata) = 'object' AND char_length(metadata::text) <= 8192),
  ADD CONSTRAINT orders_connection_tenant_fkey
    FOREIGN KEY (tenant_id, channel_connection_id) REFERENCES public.channel_connections (tenant_id, id) ON DELETE SET NULL (channel_connection_id),
  ADD CONSTRAINT orders_tax_profile_tenant_fkey
    FOREIGN KEY (tenant_id, tax_profile_id) REFERENCES public.tax_profiles (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT orders_pos_session_tenant_fkey
    FOREIGN KEY (tenant_id, pos_session_id) REFERENCES public.pos_sessions (tenant_id, id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX orders_tenant_order_number_key ON public.orders (tenant_id, order_number) WHERE order_number IS NOT NULL;
CREATE INDEX orders_tenant_created_live_idx ON public.orders (tenant_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX orders_tenant_channel_status_idx ON public.orders (tenant_id, channel, status, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX orders_tenant_sla_idx ON public.orders (tenant_id, sla_due_at)
  WHERE deleted_at IS NULL AND status IN ('pending', 'confirmed', 'packed');
CREATE INDEX orders_tenant_b2b_idx ON public.orders (tenant_id, b2b_account_id) WHERE b2b_account_id IS NOT NULL;

CREATE TABLE public.order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  order_id uuid NOT NULL,
  line_no integer NOT NULL,
  product_id uuid,
  external_line_id text,
  external_sku text,
  sku text,
  name text NOT NULL,
  hsn_sac text,
  uom text NOT NULL DEFAULT 'ea',
  quantity numeric(14, 4) NOT NULL,
  unit_price numeric(14, 4) NOT NULL,
  discount numeric(14, 4) NOT NULL DEFAULT 0,
  taxable_value numeric(14, 4) NOT NULL,
  tax_rate numeric(7, 4) NOT NULL DEFAULT 0,
  tax_amount numeric(14, 4) NOT NULL DEFAULT 0,
  tax_components jsonb NOT NULL DEFAULT '[]'::jsonb,
  line_total numeric(14, 4) NOT NULL,
  reserved_qty numeric(14, 4) NOT NULL DEFAULT 0,
  fulfilled_qty numeric(14, 4) NOT NULL DEFAULT 0,
  returned_qty numeric(14, 4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_items_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT order_items_line_unique UNIQUE (tenant_id, order_id, line_no),
  CONSTRAINT order_items_order_fkey
    FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT order_items_product_fkey
    FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_items_line_no_check CHECK (line_no BETWEEN 1 AND 500),
  CONSTRAINT order_items_amounts CHECK (
    quantity > 0 AND unit_price >= 0 AND discount >= 0 AND taxable_value >= 0 AND tax_amount >= 0
    AND line_total >= 0 AND tax_rate BETWEEN 0 AND 100 AND line_total = taxable_value + tax_amount),
  CONSTRAINT order_items_stock_math CHECK (
    reserved_qty >= 0 AND fulfilled_qty >= 0 AND returned_qty >= 0
    AND reserved_qty + fulfilled_qty <= quantity AND returned_qty <= fulfilled_qty),
  CONSTRAINT order_items_text_lengths CHECK (
    char_length(btrim(name)) BETWEEN 1 AND 300 AND (sku IS NULL OR char_length(sku) <= 120)
    AND (external_sku IS NULL OR external_sku ~ '^[[:print:]]{1,120}$')
    AND (external_line_id IS NULL OR external_line_id ~ '^[[:print:]]{1,120}$')
    AND (hsn_sac IS NULL OR hsn_sac ~ '^[0-9]{2,8}$') AND uom ~ '^[a-z]{1,10}$'),
  CONSTRAINT order_items_components_shape CHECK (
    jsonb_typeof(tax_components) = 'array' AND jsonb_array_length(tax_components) <= 8)
);
CREATE INDEX order_items_tenant_order_idx ON public.order_items (tenant_id, order_id, line_no);
CREATE INDEX order_items_tenant_product_idx ON public.order_items (tenant_id, product_id) WHERE product_id IS NOT NULL;
CREATE TRIGGER order_items_updated_at
BEFORE UPDATE ON public.order_items
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ===========================================================================
-- O4: invoices (tax invoice / proforma / delivery challan; ERP or marketplace copy)
-- ===========================================================================
ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_tenant_id_invoice_number_key;
ALTER TABLE public.invoices
  ADD COLUMN source text NOT NULL DEFAULT 'erp',
  ADD COLUMN series_key text,
  ADD COLUMN channel text,
  ADD COLUMN b2b_account_id uuid,
  ADD COLUMN channel_connection_id uuid,
  ADD COLUMN external_invoice_id text,
  ADD COLUMN buyer jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN seller jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN place_of_supply text,
  ADD COLUMN supply_type text,
  ADD COLUMN reverse_charge boolean NOT NULL DEFAULT false,
  ADD COLUMN tax_regime text,
  ADD COLUMN tax_profile_id uuid,
  ADD COLUMN prices_include_tax boolean NOT NULL DEFAULT false,
  ADD COLUMN discount_total numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN shipping_total numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN rounding_adjustment numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN base_currency char(3),
  ADD COLUMN exchange_rate numeric(20, 10),
  ADD COLUMN base_subtotal numeric(14, 4),
  ADD COLUMN base_tax_total numeric(14, 4),
  ADD COLUMN base_grand_total numeric(14, 4),
  ADD COLUMN amount_paid numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN amount_credited numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN tax_breakdown jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN irn text,
  ADD COLUMN eway_bill_no text,
  ADD COLUMN due_date date,
  ADD COLUMN credit_terms text,
  ADD COLUMN notes text,
  ADD COLUMN pos_session_id uuid,
  ADD COLUMN created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  ADD COLUMN voided_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  ADD COLUMN issued_at timestamptz,
  ADD COLUMN voided_at timestamptz,
  ADD COLUMN void_reason text;

ALTER TABLE public.invoices
  ADD COLUMN balance_due numeric(14, 4) GENERATED ALWAYS AS (grand_total - amount_paid - amount_credited) STORED;

ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_type_check CHECK (invoice_type IN ('tax_invoice', 'proforma', 'delivery_challan')),
  ADD CONSTRAINT invoices_status_check CHECK (status IN ('draft', 'issued', 'partially_paid', 'paid', 'void')),
  ADD CONSTRAINT invoices_source_check CHECK (source IN ('erp', 'marketplace')),
  ADD CONSTRAINT invoices_series_format CHECK (series_key IS NULL OR series_key ~ '^[a-z][a-z0-9_]{1,39}$'),
  ADD CONSTRAINT invoices_number_format CHECK (invoice_number ~ '^[[:print:]]{1,60}$'),
  ADD CONSTRAINT invoices_marketplace_ref CHECK (source <> 'marketplace' OR external_invoice_id IS NOT NULL),
  ADD CONSTRAINT invoices_external_format CHECK (external_invoice_id IS NULL OR external_invoice_id ~ '^[[:print:]]{1,120}$'),
  ADD CONSTRAINT invoices_supply_type_check CHECK (
    supply_type IS NULL OR supply_type IN ('intra_state', 'inter_state', 'export', 'domestic', 'cross_border')),
  ADD CONSTRAINT invoices_currency_format CHECK (currency ~ '^[A-Z]{3}$' AND (base_currency IS NULL OR base_currency ~ '^[A-Z]{3}$')),
  ADD CONSTRAINT invoices_fx_shape CHECK (
    (exchange_rate IS NULL OR exchange_rate > 0)
    AND ((exchange_rate IS NULL) = (base_grand_total IS NULL))
    AND ((base_grand_total IS NULL) = (base_subtotal IS NULL) AND (base_subtotal IS NULL) = (base_tax_total IS NULL))),
  ADD CONSTRAINT invoices_money_shape CHECK (
    discount_total >= 0 AND shipping_total >= 0 AND abs(rounding_adjustment) < 1
    AND amount_paid >= 0 AND amount_credited >= 0 AND amount_paid <= grand_total AND amount_credited <= grand_total),
  ADD CONSTRAINT invoices_grand_total_math CHECK (
    source = 'marketplace' OR grand_total = subtotal + tax_total + shipping_total + rounding_adjustment),
  ADD CONSTRAINT invoices_void_shape CHECK ((status = 'void') = (voided_at IS NOT NULL)),
  ADD CONSTRAINT invoices_issued_shape CHECK (status = 'draft' OR issued_at IS NOT NULL),
  ADD CONSTRAINT invoices_json_shape CHECK (
    jsonb_typeof(buyer) = 'object' AND char_length(buyer::text) <= 4096
    AND jsonb_typeof(seller) = 'object' AND char_length(seller::text) <= 4096
    AND jsonb_typeof(tax_breakdown) = 'array' AND char_length(tax_breakdown::text) <= 8192),
  ADD CONSTRAINT invoices_text_lengths CHECK (
    (notes IS NULL OR char_length(notes) <= 2000) AND (void_reason IS NULL OR char_length(void_reason) <= 300)
    AND (irn IS NULL OR irn ~ '^[A-Za-z0-9]{1,64}$') AND (eway_bill_no IS NULL OR eway_bill_no ~ '^[0-9]{12}$')
    AND (credit_terms IS NULL OR credit_terms IN ('due_on_receipt', 'net_7', 'net_15', 'net_30', 'net_45', 'net_60', 'net_90'))),
  ADD CONSTRAINT invoices_pdf_path_scope CHECK (
    pdf_storage_path IS NULL OR (pdf_storage_path LIKE tenant_id::text || '/%' AND pdf_storage_path !~ '\.\.'
                                 AND char_length(pdf_storage_path) <= 300)),
  ADD CONSTRAINT invoices_b2b_account_tenant_fkey
    FOREIGN KEY (tenant_id, b2b_account_id) REFERENCES public.b2b_accounts (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT invoices_connection_tenant_fkey
    FOREIGN KEY (tenant_id, channel_connection_id) REFERENCES public.channel_connections (tenant_id, id) ON DELETE SET NULL (channel_connection_id),
  ADD CONSTRAINT invoices_tax_profile_tenant_fkey
    FOREIGN KEY (tenant_id, tax_profile_id) REFERENCES public.tax_profiles (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT invoices_pos_session_tenant_fkey
    FOREIGN KEY (tenant_id, pos_session_id) REFERENCES public.pos_sessions (tenant_id, id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX invoices_tenant_erp_number_key ON public.invoices (tenant_id, invoice_number) WHERE source = 'erp';
CREATE UNIQUE INDEX invoices_tenant_marketplace_key ON public.invoices (tenant_id, channel_connection_id, external_invoice_id)
  WHERE source = 'marketplace';
-- One live tax invoice / delivery challan per order (void and re-issue to correct).
CREATE UNIQUE INDEX invoices_one_active_per_order_key ON public.invoices (tenant_id, order_id, invoice_type)
  WHERE source = 'erp' AND status <> 'void' AND invoice_type IN ('tax_invoice', 'delivery_challan');
CREATE INDEX invoices_tenant_issued_idx ON public.invoices (tenant_id, issued_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX invoices_tenant_order_idx ON public.invoices (tenant_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX invoices_tenant_b2b_open_idx ON public.invoices (tenant_id, b2b_account_id)
  WHERE deleted_at IS NULL AND status IN ('issued', 'partially_paid') AND invoice_type = 'tax_invoice';

ALTER TABLE public.invoice_items
  ADD COLUMN line_no integer,
  ADD COLUMN order_item_id uuid,
  ADD COLUMN sku text,
  ADD COLUMN hsn_sac text,
  ADD COLUMN uom text NOT NULL DEFAULT 'ea',
  ADD COLUMN discount numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN taxable_value numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN tax_rate numeric(7, 4) NOT NULL DEFAULT 0,
  ADD COLUMN tax_components jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN credited_qty numeric(14, 4) NOT NULL DEFAULT 0;
ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT invoice_items_order_item_fkey
    FOREIGN KEY (tenant_id, order_item_id) REFERENCES public.order_items (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT invoice_items_math CHECK (
    discount >= 0 AND taxable_value >= 0 AND tax_rate BETWEEN 0 AND 100
    AND line_total = taxable_value + tax_amount AND credited_qty >= 0 AND credited_qty <= quantity),
  ADD CONSTRAINT invoice_items_text_lengths CHECK (
    char_length(description) BETWEEN 1 AND 300 AND (sku IS NULL OR char_length(sku) <= 120)
    AND (hsn_sac IS NULL OR hsn_sac ~ '^[0-9]{2,8}$') AND uom ~ '^[a-z]{1,10}$'),
  ADD CONSTRAINT invoice_items_components_shape CHECK (
    jsonb_typeof(tax_components) = 'array' AND jsonb_array_length(tax_components) <= 8);

-- ===========================================================================
-- O4: credit notes
-- ===========================================================================
ALTER TABLE public.credit_notes DROP CONSTRAINT IF EXISTS credit_notes_tenant_id_credit_number_key;
ALTER TABLE public.credit_notes
  ADD COLUMN order_id uuid,
  ADD COLUMN status text NOT NULL DEFAULT 'issued',
  ADD COLUMN source text NOT NULL DEFAULT 'erp',
  ADD COLUMN channel_connection_id uuid,
  ADD COLUMN external_id text,
  ADD COLUMN currency char(3),
  ADD COLUMN subtotal numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN tax_total numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN base_currency char(3),
  ADD COLUMN exchange_rate numeric(20, 10),
  ADD COLUMN base_amount numeric(14, 4),
  ADD COLUMN tax_breakdown jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN restocked boolean NOT NULL DEFAULT false,
  ADD COLUMN restock_condition text,
  ADD COLUMN pdf_storage_path text,
  ADD COLUMN created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  ADD COLUMN issued_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
UPDATE public.credit_notes cn SET currency = i.currency
FROM public.invoices i WHERE i.id = cn.invoice_id AND cn.currency IS NULL;
ALTER TABLE public.credit_notes
  ADD CONSTRAINT credit_notes_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT credit_notes_status_check CHECK (status IN ('issued', 'void')),
  ADD CONSTRAINT credit_notes_source_check CHECK (source IN ('erp', 'marketplace')),
  ADD CONSTRAINT credit_notes_number_format CHECK (credit_number ~ '^[[:print:]]{1,60}$'),
  ADD CONSTRAINT credit_notes_currency_format CHECK (
    (currency IS NULL OR currency ~ '^[A-Z]{3}$') AND (base_currency IS NULL OR base_currency ~ '^[A-Z]{3}$')),
  ADD CONSTRAINT credit_notes_math CHECK (
    subtotal >= 0 AND tax_total >= 0 AND (source = 'marketplace' OR amount = subtotal + tax_total)),
  ADD CONSTRAINT credit_notes_restock_check CHECK (
    (restocked = (restock_condition IS NOT NULL)) AND (restock_condition IS NULL OR restock_condition IN ('resellable', 'damaged'))),
  ADD CONSTRAINT credit_notes_external_format CHECK (external_id IS NULL OR external_id ~ '^[[:print:]]{1,120}$'),
  ADD CONSTRAINT credit_notes_marketplace_ref CHECK (source <> 'marketplace' OR external_id IS NOT NULL),
  ADD CONSTRAINT credit_notes_json_shape CHECK (
    jsonb_typeof(tax_breakdown) = 'array' AND char_length(tax_breakdown::text) <= 8192),
  ADD CONSTRAINT credit_notes_reason_length CHECK (reason IS NULL OR char_length(reason) <= 300),
  ADD CONSTRAINT credit_notes_pdf_path_scope CHECK (
    pdf_storage_path IS NULL OR (pdf_storage_path LIKE tenant_id::text || '/%' AND pdf_storage_path !~ '\.\.'
                                 AND char_length(pdf_storage_path) <= 300)),
  ADD CONSTRAINT credit_notes_order_tenant_fkey
    FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT credit_notes_connection_tenant_fkey
    FOREIGN KEY (tenant_id, channel_connection_id) REFERENCES public.channel_connections (tenant_id, id) ON DELETE SET NULL (channel_connection_id);
CREATE UNIQUE INDEX credit_notes_tenant_erp_number_key ON public.credit_notes (tenant_id, credit_number) WHERE source = 'erp';
CREATE UNIQUE INDEX credit_notes_tenant_marketplace_key ON public.credit_notes (tenant_id, channel_connection_id, external_id)
  WHERE source = 'marketplace';
CREATE INDEX credit_notes_tenant_invoice_idx ON public.credit_notes (tenant_id, invoice_id);
CREATE TRIGGER credit_notes_updated_at
BEFORE UPDATE ON public.credit_notes
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.credit_note_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  credit_note_id uuid NOT NULL,
  invoice_item_id uuid NOT NULL,
  quantity numeric(14, 4) NOT NULL,
  taxable_value numeric(14, 4) NOT NULL,
  tax_amount numeric(14, 4) NOT NULL,
  line_total numeric(14, 4) NOT NULL,
  tax_components jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT credit_note_items_unique UNIQUE (tenant_id, credit_note_id, invoice_item_id),
  CONSTRAINT credit_note_items_note_fkey
    FOREIGN KEY (tenant_id, credit_note_id) REFERENCES public.credit_notes (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT credit_note_items_invoice_item_fkey
    FOREIGN KEY (tenant_id, invoice_item_id) REFERENCES public.invoice_items (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT credit_note_items_math CHECK (
    quantity > 0 AND taxable_value >= 0 AND tax_amount >= 0 AND line_total = taxable_value + tax_amount),
  CONSTRAINT credit_note_items_components_shape CHECK (
    jsonb_typeof(tax_components) = 'array' AND jsonb_array_length(tax_components) <= 8)
);
CREATE INDEX credit_note_items_tenant_note_idx ON public.credit_note_items (tenant_id, credit_note_id);

-- ===========================================================================
-- O4: payments (split tender, receipts, idempotent webhooks)
-- ===========================================================================
ALTER TABLE public.payments
  ADD COLUMN b2b_account_id uuid,
  ADD COLUMN receipt_number text,
  ADD COLUMN status text NOT NULL DEFAULT 'completed',
  ADD COLUMN source text NOT NULL DEFAULT 'manual',
  ADD COLUMN reference text,
  ADD COLUMN tendered_amount numeric(14, 4),
  ADD COLUMN change_amount numeric(14, 4),
  ADD COLUMN pos_session_id uuid,
  ADD COLUMN base_currency char(3),
  ADD COLUMN exchange_rate numeric(20, 10),
  ADD COLUMN base_amount numeric(14, 4),
  ADD COLUMN received_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT;
ALTER TABLE public.payments
  ADD CONSTRAINT payments_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT payments_method_check CHECK (method IN ('cash', 'upi', 'card', 'bank_transfer', 'cheque', 'other')),
  ADD CONSTRAINT payments_status_check CHECK (status IN ('completed', 'void')),
  ADD CONSTRAINT payments_source_check CHECK (source IN ('manual', 'pos', 'webhook', 'marketplace')),
  ADD CONSTRAINT payments_currency_format CHECK (currency ~ '^[A-Z]{3}$' AND (base_currency IS NULL OR base_currency ~ '^[A-Z]{3}$')),
  ADD CONSTRAINT payments_tender_shape CHECK (
    (tendered_amount IS NULL AND change_amount IS NULL)
    OR (method = 'cash' AND tendered_amount >= amount AND change_amount = tendered_amount - amount)),
  ADD CONSTRAINT payments_reference_format CHECK (reference IS NULL OR reference ~ '^[[:print:]]{1,80}$'),
  ADD CONSTRAINT payments_external_format CHECK (external_payment_id IS NULL OR external_payment_id ~ '^[[:print:]]{1,120}$'),
  ADD CONSTRAINT payments_receipt_format CHECK (receipt_number IS NULL OR receipt_number ~ '^[[:print:]]{1,60}$'),
  ADD CONSTRAINT payments_fx_shape CHECK ((exchange_rate IS NULL) = (base_amount IS NULL)),
  ADD CONSTRAINT payments_b2b_account_tenant_fkey
    FOREIGN KEY (tenant_id, b2b_account_id) REFERENCES public.b2b_accounts (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT payments_pos_session_tenant_fkey
    FOREIGN KEY (tenant_id, pos_session_id) REFERENCES public.pos_sessions (tenant_id, id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX payments_tenant_external_key ON public.payments (tenant_id, external_payment_id) WHERE external_payment_id IS NOT NULL;
CREATE UNIQUE INDEX payments_tenant_receipt_key ON public.payments (tenant_id, receipt_number) WHERE receipt_number IS NOT NULL;
CREATE INDEX payments_tenant_session_idx ON public.payments (tenant_id, pos_session_id) WHERE pos_session_id IS NOT NULL;
CREATE INDEX payments_tenant_received_idx ON public.payments (tenant_id, received_at DESC);

-- ===========================================================================
-- Document idempotency (append-only): replay returns the stored result
-- ===========================================================================
CREATE TABLE public.document_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  op_type text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  result jsonb NOT NULL,
  actor_user_id uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT document_operations_key_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT document_operations_type_check CHECK (op_type ~ '^[a-z_]{3,40}$'),
  CONSTRAINT document_operations_key_format CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$'),
  CONSTRAINT document_operations_result_shape CHECK (jsonb_typeof(result) = 'object' AND char_length(result::text) <= 2048)
);
CREATE INDEX document_operations_tenant_created_idx ON public.document_operations (tenant_id, created_at DESC);
CREATE TRIGGER document_operations_immutable
BEFORE UPDATE OR DELETE ON public.document_operations
FOR EACH ROW EXECUTE FUNCTION app.tg_stock_operations_immutable();
CREATE TRIGGER document_operations_no_truncate
BEFORE TRUNCATE ON public.document_operations
FOR EACH STATEMENT EXECUTE FUNCTION app.tg_stock_operations_immutable();

-- ===========================================================================
-- O3: stock movement vocabulary
-- ===========================================================================
ALTER TABLE public.stock_ledger DROP CONSTRAINT stock_ledger_movement_type_check;
ALTER TABLE public.stock_ledger
  ADD CONSTRAINT stock_ledger_movement_type_check CHECK (movement_type IN (
    'opening', 'receipt', 'adjustment', 'bucket_move', 'transfer_out', 'transfer_in',
    'transfer_receive', 'transfer_cancel', 'return', 'reservation', 'sale', 'release', 'sale_reversal'));

ALTER TABLE public.stock_operations DROP CONSTRAINT stock_operations_type_check;
ALTER TABLE public.stock_operations
  ADD CONSTRAINT stock_operations_type_check CHECK (op_type IN (
    'adjustment', 'bucket_move', 'transfer_dispatch', 'transfer_receive', 'transfer_cancel', 'return',
    'order_reserve', 'order_release', 'order_fulfil', 'order_return', 'order_unfulfil', 'pos_sale',
    'credit_note_return'));

-- Lost in transit: received + damaged + lost = dispatched.
ALTER TABLE public.stock_transfers ADD COLUMN lost_quantity numeric(14, 4);
ALTER TABLE public.stock_transfers DROP CONSTRAINT stock_transfers_receipt_math;
ALTER TABLE public.stock_transfers
  ADD CONSTRAINT stock_transfers_receipt_math CHECK (
    (status = 'received') = (received_quantity IS NOT NULL)
    AND (received_quantity IS NULL OR (received_quantity >= 0 AND damaged_quantity >= 0
         AND coalesce(lost_quantity, 0) >= 0
         AND received_quantity + damaged_quantity + coalesce(lost_quantity, 0) = quantity)));

-- ===========================================================================
-- Guards: foreign-tenant rows / references and role refused before quota locks
-- ===========================================================================
-- TG_ARGV: optional 'roles=a|b' (checked for app_runtime under FOR SHARE OF tm), then
-- 'column=table' pairs whose uuid must name a row of the same tenant (invisible = not found).
CREATE OR REPLACE FUNCTION app.tg_tenant_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_ctx uuid := app.current_tenant_id();
  v_new jsonb := to_jsonb(NEW);
  v_old jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END;
  v_spec text;
  v_col text;
  v_tbl text;
  v_val uuid;
  v_ok boolean;
  i integer;
BEGIN
  -- Migration owner / seed, and onboarding (tenant_provisioner authorizes its own target tenant).
  IF current_user = 'tenant_provisioner'
     OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = current_user AND r.rolbypassrls) THEN
    RETURN NEW;
  END IF;
  IF v_ctx IS NULL THEN
    -- Only the queue worker writes without a request context (marketplace ingestion).
    IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') THEN
      RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.tenant_id IS DISTINCT FROM v_ctx THEN
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
    RAISE EXCEPTION 'tenant cannot change' USING ERRCODE = '42501';
  END IF;

  FOR i IN 0 .. TG_NARGS - 1 LOOP
    v_spec := TG_ARGV[i];
    IF v_spec LIKE 'roles=%' THEN
      IF current_user = 'app_runtime' THEN
        PERFORM app.require_role_locked(pg_catalog.string_to_array(pg_catalog.substr(v_spec, 7), '|'));
      END IF;
      CONTINUE;
    END IF;
    v_col := pg_catalog.split_part(v_spec, '=', 1);
    v_tbl := pg_catalog.split_part(v_spec, '=', 2);
    v_val := (v_new->>v_col)::uuid;
    CONTINUE WHEN v_val IS NULL;
    CONTINUE WHEN TG_OP = 'UPDATE' AND (v_old->>v_col)::uuid IS NOT DISTINCT FROM v_val;
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM public.%I t WHERE t.id = $1 AND t.tenant_id = $2)', v_tbl)
      INTO v_ok USING v_val, NEW.tenant_id;
    IF NOT v_ok THEN
      RAISE EXCEPTION '% not found', v_col USING ERRCODE = 'OM002', DETAIL = v_col;
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_tenant_guard() FROM PUBLIC;

CREATE TRIGGER orders_05_guard BEFORE INSERT OR UPDATE ON public.orders
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard(
    'warehouse_id=warehouses', 'b2b_account_id=b2b_accounts', 'channel_connection_id=channel_connections',
    'tax_profile_id=tax_profiles', 'pos_session_id=pos_sessions');
CREATE TRIGGER pos_registers_05_guard BEFORE INSERT OR UPDATE ON public.pos_registers
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager', 'warehouse_id=warehouses');
CREATE TRIGGER b2b_accounts_05_guard BEFORE INSERT OR UPDATE ON public.b2b_accounts
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager');
CREATE TRIGGER exchange_rates_05_guard BEFORE INSERT ON public.exchange_rates
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager');
CREATE TRIGGER tax_profiles_05_guard BEFORE INSERT OR UPDATE ON public.tax_profiles
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin');

-- Server-stamped columns on tenant-written rows.
CREATE OR REPLACE FUNCTION app.tg_stamp_created_by()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user = 'app_runtime' THEN
    NEW.created_by := app.current_app_user_id();
    IF TG_TABLE_NAME = 'exchange_rates' THEN
      NEW.locked_at := pg_catalog.now();
      NEW.created_at := pg_catalog.now();
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_stamp_created_by() FROM PUBLIC;
CREATE TRIGGER pos_registers_06_stamp BEFORE INSERT ON public.pos_registers
  FOR EACH ROW EXECUTE FUNCTION app.tg_stamp_created_by();
CREATE TRIGGER b2b_accounts_06_stamp BEFORE INSERT ON public.b2b_accounts
  FOR EACH ROW EXECUTE FUNCTION app.tg_stamp_created_by();
CREATE TRIGGER exchange_rates_06_stamp BEFORE INSERT ON public.exchange_rates
  FOR EACH ROW EXECUTE FUNCTION app.tg_stamp_created_by();

-- b2b_accounts: soft-deleted rows are frozen for tenant sessions; credit_terms_days is derived.
CREATE OR REPLACE FUNCTION app.tg_b2b_accounts_rules()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.deleted_at IS NOT NULL AND current_user = 'app_runtime' THEN
    RAISE EXCEPTION 'b2b account not found' USING ERRCODE = 'OM002';
  END IF;
  NEW.credit_terms_days := app.credit_terms_days(NEW.credit_terms);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_b2b_accounts_rules() FROM PUBLIC;
CREATE TRIGGER b2b_accounts_10_rules BEFORE INSERT OR UPDATE ON public.b2b_accounts
  FOR EACH ROW EXECUTE FUNCTION app.tg_b2b_accounts_rules();

-- ===========================================================================
-- O8: plan quotas (Phase 2 trigger + monthly_orders + pos_registers)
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
    IF FOUND AND v_plan.lim IS NULL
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

  IF v_limit IS NOT NULL AND v_used >= v_limit THEN
    RAISE EXCEPTION 'plan quota exceeded for %', v_metric
      USING ERRCODE = 'OM011', DETAIL = pg_catalog.format('%s of %s used', v_used, v_limit);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_enforce_plan_quota() FROM PUBLIC;

CREATE TRIGGER orders_20_plan_quota BEFORE INSERT ON public.orders
  FOR EACH ROW EXECUTE FUNCTION app.tg_enforce_plan_quota('monthly_orders');
CREATE TRIGGER pos_registers_20_plan_quota BEFORE INSERT ON public.pos_registers
  FOR EACH ROW EXECUTE FUNCTION app.tg_enforce_plan_quota('pos_registers');
-- Re-activating a register counts against the quota as well.
CREATE TRIGGER pos_registers_21_plan_quota_reactivate BEFORE UPDATE OF is_active ON public.pos_registers
  FOR EACH ROW WHEN (NOT OLD.is_active AND NEW.is_active)
  EXECUTE FUNCTION app.tg_enforce_plan_quota('pos_registers');

-- ===========================================================================
-- Internals (owned by ledger_writer; not executable by tenant sessions)
-- ===========================================================================

-- Strict decimal from jsonb text/number: plain digits, <= 4 decimals, bounded.
CREATE OR REPLACE FUNCTION app.json_decimal(p_value jsonb, p_field text, p_allow_negative boolean DEFAULT false)
RETURNS numeric
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_text text;
BEGIN
  IF p_value IS NULL OR jsonb_typeof(p_value) NOT IN ('string', 'number') THEN
    RAISE EXCEPTION 'invalid decimal' USING ERRCODE = '22023', DETAIL = p_field;
  END IF;
  v_text := p_value #>> '{}';
  IF v_text !~ (CASE WHEN p_allow_negative THEN '^-?[0-9]{1,10}(\.[0-9]{1,4})?$' ELSE '^[0-9]{1,10}(\.[0-9]{1,4})?$' END) THEN
    RAISE EXCEPTION 'invalid decimal' USING ERRCODE = '22023', DETAIL = p_field;
  END IF;
  RETURN v_text::numeric;
END;
$$;

-- Optional variant: absent / JSON null -> NULL; anything present must still be a strict decimal.
CREATE OR REPLACE FUNCTION app.json_decimal_opt(p_value jsonb, p_field text, p_allow_negative boolean DEFAULT false)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN p_value IS NULL OR jsonb_typeof(p_value) = 'null' THEN NULL
              ELSE app.json_decimal(p_value, p_field, p_allow_negative) END;
$$;

-- Money must be a whole number of minor units of the document currency.
CREATE OR REPLACE FUNCTION app.assert_money(p_amount numeric, p_currency text, p_field text)
RETURNS numeric
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
BEGIN
  IF p_amount IS NULL OR p_amount <> pg_catalog.round(p_amount, app.currency_minor_units(p_currency)) THEN
    RAISE EXCEPTION 'amount has more decimals than the currency allows' USING ERRCODE = 'OM047', DETAIL = p_field;
  END IF;
  RETURN p_amount;
END;
$$;

-- Idempotency for document RPCs: same key + same request -> stored result; different request -> OM003.
CREATE OR REPLACE FUNCTION app.doc_begin(p_tenant uuid, p_op_type text, p_key text, p_request jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_existing record;
BEGIN
  IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,99}$' THEN
    RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023', DETAIL = 'idempotency_key';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('doc_op:' || p_tenant::text || ':' || p_key, 0));
  SELECT d.op_type, d.request_hash, d.result INTO v_existing
  FROM public.document_operations d
  WHERE d.tenant_id = p_tenant AND d.idempotency_key = p_key;
  IF FOUND THEN
    IF v_existing.op_type <> p_op_type OR v_existing.request_hash <> pg_catalog.md5(p_request::text) THEN
      RAISE EXCEPTION 'idempotency key reused with different parameters' USING ERRCODE = 'OM003';
    END IF;
    RETURN v_existing.result;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION app.doc_commit(p_tenant uuid, p_op_type text, p_key text, p_request jsonb, p_result jsonb)
RETURNS void
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  INSERT INTO public.document_operations (tenant_id, op_type, idempotency_key, request_hash, result, actor_user_id)
  VALUES (p_tenant, p_op_type, p_key, pg_catalog.md5(p_request::text), p_result, app.current_app_user_id());
$$;

-- Gap-free numbering: the series row stays locked until commit (a rollback returns the number).
CREATE OR REPLACE FUNCTION app.doc_next_number(p_tenant uuid, p_series text)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_prefix text := app.document_series_default_prefix(p_series);
  v_row record;
BEGIN
  IF v_prefix IS NULL THEN
    RAISE EXCEPTION 'unknown document series' USING ERRCODE = '22023', DETAIL = 'series_key';
  END IF;
  INSERT INTO public.invoice_number_series (tenant_id, series_key, prefix, next_number)
  VALUES (p_tenant, p_series, v_prefix, 1)
  ON CONFLICT (tenant_id, series_key) DO NOTHING;
  UPDATE public.invoice_number_series s
  SET next_number = s.next_number + 1
  WHERE s.tenant_id = p_tenant AND s.series_key = p_series
  RETURNING s.prefix, s.next_number - 1 AS n, s.padding INTO v_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'document series not visible' USING ERRCODE = '42501';
  END IF;
  RETURN v_row.prefix || pg_catalog.lpad(v_row.n::text, greatest(v_row.padding, pg_catalog.length(v_row.n::text)), '0');
END;
$$;

-- Locked FX rate (document currency -> tenant base): latest rate at or before now, direct or inverse.
CREATE OR REPLACE FUNCTION app.fx_rate(p_tenant uuid, p_from text, p_to text)
RETURNS numeric
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_rate numeric;
BEGIN
  IF p_from IS NULL OR p_to IS NULL THEN
    RAISE EXCEPTION 'currency required' USING ERRCODE = '22023', DETAIL = 'currency';
  END IF;
  IF p_from = p_to THEN
    RETURN 1;
  END IF;
  SELECT r.rate INTO v_rate FROM public.exchange_rates r
  WHERE r.tenant_id = p_tenant AND r.base_currency = p_from AND r.quote_currency = p_to AND r.locked_at <= pg_catalog.now()
  ORDER BY r.locked_at DESC, r.created_at DESC LIMIT 1;
  IF v_rate IS NOT NULL THEN
    RETURN v_rate;
  END IF;
  SELECT pg_catalog.round(1 / r.rate, 10) INTO v_rate FROM public.exchange_rates r
  WHERE r.tenant_id = p_tenant AND r.base_currency = p_to AND r.quote_currency = p_from AND r.locked_at <= pg_catalog.now()
  ORDER BY r.locked_at DESC, r.created_at DESC LIMIT 1;
  IF v_rate IS NULL OR v_rate <= 0 THEN
    RAISE EXCEPTION 'no exchange rate for % to %', p_from, p_to USING ERRCODE = 'OM045', DETAIL = 'exchange_rate';
  END IF;
  RETURN v_rate;
END;
$$;

CREATE OR REPLACE FUNCTION app.tenant_base_currency(p_tenant uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT coalesce(t.base_currency, 'INR')::text FROM public.tenants t WHERE t.id = p_tenant;
$$;

-- Validates TaxEngine-computed lines (document currency) and enriches them from the catalog.
-- The caller's numbers are re-checked: gross = round(qty * unit_price) - discount; exclusive ->
-- taxable = gross, inclusive -> taxable + tax = gross; components sum to the tax and the rate;
-- the tax is within component rounding of taxable * rate. sku / name / hsn / uom come from the
-- product row, never from the caller. p_list_price_only: unit price must equal the catalog
-- selling price with no discount and no custom lines (roles without price-override rights).
CREATE OR REPLACE FUNCTION app.doc_validate_lines(
  p_tenant uuid, p_lines jsonb, p_currency text, p_incl boolean, p_list_price_only boolean
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_minor integer := app.currency_minor_units(p_currency);
  v_unit numeric := pg_catalog.power(10::numeric, -v_minor);
  v_line jsonb;
  v_comp jsonb;
  v_out jsonb := '[]'::jsonb;
  v_prod record;
  v_product_id uuid;
  v_qty numeric; v_price numeric; v_disc numeric; v_taxable numeric; v_rate numeric; v_tax numeric; v_total numeric;
  v_gross numeric; v_comp_sum numeric; v_comp_rate numeric; v_n integer; v_no integer := 0;
  v_name text; v_sku text; v_hsn text; v_uom text; v_comps jsonb;
BEGIN
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'between 1 and 200 lines required' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_no := v_no + 1;
    IF jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'invalid line' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    v_qty := app.json_decimal(v_line->'quantity', 'quantity');
    v_price := app.json_decimal(v_line->'unit_price', 'unit_price');
    v_disc := app.json_decimal(coalesce(v_line->'discount', '"0"'::jsonb), 'discount');
    v_taxable := app.assert_money(app.json_decimal(v_line->'taxable_value', 'taxable_value'), p_currency, 'taxable_value');
    v_rate := app.json_decimal(coalesce(v_line->'tax_rate', '"0"'::jsonb), 'tax_rate');
    v_tax := app.assert_money(app.json_decimal(coalesce(v_line->'tax_amount', '"0"'::jsonb), 'tax_amount'), p_currency, 'tax_amount');
    v_total := app.assert_money(app.json_decimal(v_line->'line_total', 'line_total'), p_currency, 'line_total');
    PERFORM app.assert_money(v_disc, p_currency, 'discount');
    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'quantity must be positive' USING ERRCODE = '22023', DETAIL = 'quantity';
    END IF;
    IF v_rate > 100 THEN
      RAISE EXCEPTION 'tax rate out of range' USING ERRCODE = '22023', DETAIL = 'tax_rate';
    END IF;

    v_product_id := nullif(v_line->>'product_id', '')::uuid;
    IF v_product_id IS NOT NULL THEN
      SELECT p.sku, p.name, p.hsn_sac, p.uom, p.selling_price INTO v_prod
      FROM public.products p
      WHERE p.tenant_id = p_tenant AND p.id = v_product_id AND p.deleted_at IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
      END IF;
      v_sku := v_prod.sku; v_name := v_prod.name; v_hsn := v_prod.hsn_sac; v_uom := v_prod.uom;
      IF p_list_price_only AND (v_prod.selling_price IS NULL OR v_price <> v_prod.selling_price OR v_disc <> 0) THEN
        RAISE EXCEPTION 'price override not permitted' USING ERRCODE = 'OM046', DETAIL = 'unit_price';
      END IF;
    ELSE
      IF p_list_price_only THEN
        RAISE EXCEPTION 'custom lines not permitted' USING ERRCODE = 'OM046', DETAIL = 'product_id';
      END IF;
      v_sku := NULL;
      v_name := pg_catalog.btrim(v_line->>'description');
      v_hsn := nullif(pg_catalog.btrim(v_line->>'hsn_sac'), '');
      v_uom := coalesce(nullif(v_line->>'uom', ''), 'ea');
      IF v_name IS NULL OR pg_catalog.char_length(v_name) NOT BETWEEN 1 AND 300 THEN
        RAISE EXCEPTION 'description required' USING ERRCODE = '22023', DETAIL = 'description';
      END IF;
      IF v_hsn IS NOT NULL AND v_hsn !~ '^[0-9]{2,8}$' THEN
        RAISE EXCEPTION 'invalid hsn/sac' USING ERRCODE = '22023', DETAIL = 'hsn_sac';
      END IF;
      IF v_uom !~ '^[a-z]{1,10}$' THEN
        RAISE EXCEPTION 'invalid uom' USING ERRCODE = '22023', DETAIL = 'uom';
      END IF;
    END IF;

    v_gross := pg_catalog.round(v_qty * v_price, v_minor);
    IF v_disc > v_gross THEN
      RAISE EXCEPTION 'discount exceeds line amount' USING ERRCODE = '22023', DETAIL = 'discount';
    END IF;
    v_gross := v_gross - v_disc;
    IF (p_incl AND v_taxable + v_tax <> v_gross) OR (NOT p_incl AND v_taxable <> v_gross) THEN
      RAISE EXCEPTION 'line amount does not match quantity x price' USING ERRCODE = 'OM047', DETAIL = 'taxable_value';
    END IF;
    IF v_total <> v_taxable + v_tax THEN
      RAISE EXCEPTION 'line total mismatch' USING ERRCODE = 'OM047', DETAIL = 'line_total';
    END IF;

    v_comps := coalesce(v_line->'tax_components', '[]'::jsonb);
    IF jsonb_typeof(v_comps) <> 'array' OR jsonb_array_length(v_comps) > 8 THEN
      RAISE EXCEPTION 'invalid tax components' USING ERRCODE = '22023', DETAIL = 'tax_components';
    END IF;
    v_comp_sum := 0; v_comp_rate := 0; v_n := 0;
    FOR v_comp IN SELECT * FROM jsonb_array_elements(v_comps) LOOP
      v_n := v_n + 1;
      IF jsonb_typeof(v_comp) <> 'object' OR coalesce(v_comp->>'code', '') !~ '^[A-Z][A-Z0-9_]{0,15}$' THEN
        RAISE EXCEPTION 'invalid tax component' USING ERRCODE = '22023', DETAIL = 'tax_components';
      END IF;
      v_comp_rate := v_comp_rate + app.json_decimal(v_comp->'rate', 'tax_components');
      v_comp_sum := v_comp_sum + app.assert_money(app.json_decimal(v_comp->'amount', 'tax_components'), p_currency, 'tax_components');
    END LOOP;
    IF (v_n = 0 AND (v_tax <> 0 OR v_rate <> 0)) OR (v_n > 0 AND (v_comp_sum <> v_tax OR v_comp_rate <> v_rate)) THEN
      RAISE EXCEPTION 'tax components do not add up' USING ERRCODE = 'OM047', DETAIL = 'tax_components';
    END IF;
    IF pg_catalog.abs(v_tax - v_taxable * v_rate / 100) > greatest(v_n, 1) * v_unit THEN
      RAISE EXCEPTION 'tax does not match rate' USING ERRCODE = 'OM047', DETAIL = 'tax_amount';
    END IF;

    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'line_no', v_no, 'product_id', v_product_id, 'sku', v_sku, 'name', v_name, 'hsn_sac', v_hsn, 'uom', v_uom,
      'quantity', v_qty, 'unit_price', v_price, 'discount', v_disc, 'taxable_value', v_taxable,
      'tax_rate', v_rate, 'tax_amount', v_tax, 'line_total', v_total,
      'tax_components', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                           'code', c->>'code', 'rate', (c#>>'{rate}')::numeric, 'amount', (c#>>'{amount}')::numeric)), '[]'::jsonb)
                         FROM jsonb_array_elements(v_comps) c)));
  END LOOP;
  RETURN v_out;
END;
$$;

-- Header totals: recomputed from validated lines and compared with the caller's.
CREATE OR REPLACE FUNCTION app.doc_check_totals(p_lines jsonb, p_totals jsonb, p_currency text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_sub numeric; v_tax numeric; v_disc numeric; v_round numeric; v_grand numeric;
BEGIN
  IF p_totals IS NULL OR jsonb_typeof(p_totals) <> 'object' THEN
    RAISE EXCEPTION 'totals required' USING ERRCODE = '22023', DETAIL = 'totals';
  END IF;
  SELECT coalesce(sum((l->>'taxable_value')::numeric), 0), coalesce(sum((l->>'tax_amount')::numeric), 0),
         coalesce(sum((l->>'discount')::numeric), 0)
    INTO v_sub, v_tax, v_disc
  FROM jsonb_array_elements(p_lines) l;
  v_round := app.assert_money(app.json_decimal(coalesce(p_totals->'rounding_adjustment', '"0"'::jsonb), 'rounding_adjustment', true),
                              p_currency, 'rounding_adjustment');
  IF pg_catalog.abs(v_round) >= 1 THEN
    RAISE EXCEPTION 'rounding adjustment too large' USING ERRCODE = 'OM047', DETAIL = 'rounding_adjustment';
  END IF;
  IF coalesce(p_totals->>'shipping_total', '0') !~ '^0+(\.0+)?$' THEN
    RAISE EXCEPTION 'add shipping as a line item' USING ERRCODE = '22023', DETAIL = 'shipping_total';
  END IF;
  v_grand := v_sub + v_tax + v_round;
  IF v_grand < 0 THEN
    RAISE EXCEPTION 'negative total' USING ERRCODE = 'OM047', DETAIL = 'grand_total';
  END IF;
  IF app.json_decimal(p_totals->'subtotal', 'subtotal') <> v_sub THEN
    RAISE EXCEPTION 'subtotal mismatch' USING ERRCODE = 'OM047', DETAIL = 'subtotal';
  END IF;
  IF app.json_decimal(p_totals->'tax_total', 'tax_total') <> v_tax THEN
    RAISE EXCEPTION 'tax total mismatch' USING ERRCODE = 'OM047', DETAIL = 'tax_total';
  END IF;
  IF app.json_decimal(coalesce(p_totals->'discount_total', '"0"'::jsonb), 'discount_total') <> v_disc THEN
    RAISE EXCEPTION 'discount total mismatch' USING ERRCODE = 'OM047', DETAIL = 'discount_total';
  END IF;
  IF app.json_decimal(p_totals->'grand_total', 'grand_total') <> v_grand THEN
    RAISE EXCEPTION 'grand total mismatch' USING ERRCODE = 'OM047', DETAIL = 'grand_total';
  END IF;
  RETURN jsonb_build_object('subtotal', v_sub, 'tax_total', v_tax, 'discount_total', v_disc,
                            'rounding_adjustment', v_round, 'grand_total', v_grand);
END;
$$;

-- Tax summary by component + rate (GSTR-1 / VAT return friendly).
CREATE OR REPLACE FUNCTION app.doc_tax_breakdown(p_lines jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('code', code, 'rate', rate, 'taxable_value', taxable, 'amount', amount)
                            ORDER BY code, rate), '[]'::jsonb)
  FROM (
    SELECT c->>'code' AS code, (c->>'rate')::numeric AS rate,
           sum((l->>'taxable_value')::numeric) AS taxable, sum((c->>'amount')::numeric) AS amount
    FROM jsonb_array_elements(p_lines) l
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(l->'tax_components', '[]'::jsonb)) c
    GROUP BY 1, 2
  ) s;
$$;

-- Stock-holding components of an order line (bundles explode; services hold no stock).
CREATE OR REPLACE FUNCTION app.order_item_components(p_tenant uuid, p_product uuid)
RETURNS TABLE (product_id uuid, factor numeric)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT p.id, 1::numeric
  FROM public.products p
  WHERE p.tenant_id = p_tenant AND p.id = p_product AND NOT p.is_bundle AND p.track_inventory
  UNION ALL
  SELECT b.component_product_id, b.quantity
  FROM public.products p
  JOIN public.product_bundle_items b ON b.tenant_id = p.tenant_id AND b.bundle_product_id = p.id
  JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id AND c.track_inventory
  WHERE p.tenant_id = p_tenant AND p.id = p_product AND p.is_bundle;
$$;

-- Applies an order stock transition, all lines, in product-id lock order (deadlock-free).
--   reserve  : available -> reserved for the unreserved, unfulfilled remainder
--   release  : reserved -> available
--   fulfil   : reserved -> out, then available -> out for the rest (sale)
--   unfulfil : out -> reserved (invoice void before dispatch)
--   return   : out -> p_bucket (all returnable, or p_qty {order_item_id: qty})
-- p_allow_short (reserve only): a line whose components are short is skipped, not refused.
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
  v_ref text;
  v_reason text;
BEGIN
  IF p_mode NOT IN ('reserve', 'release', 'fulfil', 'unfulfil', 'return') THEN
    RAISE EXCEPTION 'invalid stock mode' USING ERRCODE = '22023';
  END IF;
  SELECT o.id, o.warehouse_id, o.channel, coalesce(o.order_number, o.external_order_id) AS ref
    INTO v_order
  FROM public.orders o WHERE o.tenant_id = p_tenant AND o.id = p_order;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  v_ref := p_order::text;
  v_reason := pg_catalog.left('order ' || coalesce(v_order.ref, p_order::text), 200);

  IF v_order.warehouse_id IS NULL AND EXISTS (
       SELECT 1 FROM public.order_items i
       CROSS JOIN LATERAL app.order_item_components(p_tenant, i.product_id) c
       WHERE i.tenant_id = p_tenant AND i.order_id = p_order) THEN
    RAISE EXCEPTION 'order has no fulfilment location' USING ERRCODE = 'OM043', DETAIL = 'warehouse_id';
  END IF;

  -- Lock every balance this order can touch, in product order, before any leg.
  FOR v_prod IN
    SELECT DISTINCT c.product_id
    FROM public.order_items i
    CROSS JOIN LATERAL app.order_item_components(p_tenant, i.product_id) c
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
    v_units := CASE p_mode
      WHEN 'reserve' THEN v_item.quantity - v_item.reserved_qty - v_item.fulfilled_qty
      WHEN 'release' THEN v_item.reserved_qty
      WHEN 'fulfil' THEN v_item.quantity - v_item.fulfilled_qty
      WHEN 'unfulfil' THEN v_item.fulfilled_qty - v_item.returned_qty
      ELSE CASE WHEN p_qty IS NULL THEN v_item.fulfilled_qty - v_item.returned_qty
                ELSE coalesce((p_qty->>v_item.id::text)::numeric, 0) END
    END;
    IF p_mode = 'return' AND (v_units < 0 OR v_units > v_item.fulfilled_qty - v_item.returned_qty) THEN
      RAISE EXCEPTION 'return exceeds shipped quantity' USING ERRCODE = 'OM049', DETAIL = 'quantity';
    END IF;
    CONTINUE WHEN v_units <= 0;

    IF p_mode = 'reserve' AND p_allow_short AND EXISTS (
         SELECT 1 FROM app.order_item_components(p_tenant, v_item.product_id) c
         LEFT JOIN public.stock_balances b
           ON b.tenant_id = p_tenant AND b.warehouse_id = v_order.warehouse_id AND b.product_id = c.product_id
         WHERE coalesce(b.available, 0) < pg_catalog.round(v_units * c.factor, 4)) THEN
      v_short := true;
      CONTINUE;
    END IF;

    FOR v_comp IN
      SELECT c.product_id, c.factor FROM app.order_item_components(p_tenant, v_item.product_id) c ORDER BY c.product_id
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
      ELSIF p_mode = 'unfulfil' THEN
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'reserved', v_q, 'sale_reversal', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
      ELSE
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   p_bucket, v_q, 'return', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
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
        ELSE i.fulfilled_qty END,
      returned_qty = CASE p_mode WHEN 'return' THEN i.returned_qty + v_units ELSE i.returned_qty END
    WHERE i.id = v_item.id;
  END LOOP;

  last_leg := v_leg;
  short := v_short;
  RETURN NEXT;
END;
$$;

-- Writes an order + lines from a validated header / line set (shared by create, POS, ingestion).
CREATE OR REPLACE FUNCTION app.order_insert(p_tenant uuid, p_h jsonb, p_lines jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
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
  IF coalesce((p_h->>'lenient_fx')::boolean, false) THEN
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
    tax_profile_id, tax_regime, prices_include_tax, place_of_supply,
    customer_name, customer_phone, customer_email, customer_tax_id, billing_address, shipping_address,
    sla_due_at, placed_at, notes, external_status, metadata, created_by,
    confirmed_at, delivered_at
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
    nullif(p_h->>'place_of_supply', ''),
    nullif(p_h->>'customer_name', ''), nullif(p_h->>'customer_phone', ''), nullif(p_h->>'customer_email', ''),
    nullif(p_h->>'customer_tax_id', ''), coalesce(p_h->'billing_address', '{}'::jsonb), coalesce(p_h->'shipping_address', '{}'::jsonb),
    nullif(p_h->>'sla_due_at', '')::timestamptz, coalesce(nullif(p_h->>'placed_at', '')::timestamptz, pg_catalog.now()),
    nullif(p_h->>'notes', ''), nullif(p_h->>'external_status', ''), coalesce(p_h->'metadata', '{}'::jsonb),
    app.current_app_user_id(),
    CASE WHEN p_h->>'status' IN ('confirmed', 'packed', 'shipped', 'delivered') THEN pg_catalog.now() END,
    CASE WHEN p_h->>'status' = 'delivered' THEN pg_catalog.now() END
  )
  RETURNING id INTO v_id;

  INSERT INTO public.order_items (
    tenant_id, order_id, line_no, product_id, external_line_id, external_sku, sku, name, hsn_sac, uom,
    quantity, unit_price, discount, taxable_value, tax_rate, tax_amount, tax_components, line_total
  )
  SELECT p_tenant, v_id, (l->>'line_no')::integer, nullif(l->>'product_id', '')::uuid,
         nullif(l->>'external_line_id', ''), nullif(l->>'external_sku', ''), nullif(l->>'sku', ''), l->>'name',
         nullif(l->>'hsn_sac', ''), coalesce(nullif(l->>'uom', ''), 'ea'),
         (l->>'quantity')::numeric, (l->>'unit_price')::numeric, coalesce((l->>'discount')::numeric, 0),
         (l->>'taxable_value')::numeric, coalesce((l->>'tax_rate')::numeric, 0), coalesce((l->>'tax_amount')::numeric, 0),
         coalesce(l->'tax_components', '[]'::jsonb), (l->>'line_total')::numeric
  FROM jsonb_array_elements(p_lines) l;
  RETURN v_id;
END;
$$;

-- Tax profile resolution for a document: own tenant, regime + inclusive flag from the profile.
CREATE OR REPLACE FUNCTION app.doc_tax_profile(p_tenant uuid, p_profile uuid)
RETURNS TABLE (id uuid, tax_regime text, prices_include_tax boolean, config jsonb)
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
  RETURN QUERY
  SELECT t.id, t.tax_regime, coalesce((t.config->>'prices_include_tax')::boolean, false), t.config
  FROM public.tax_profiles t
  WHERE t.tenant_id = p_tenant AND (t.id = p_profile OR (p_profile IS NULL AND t.is_default))
  ORDER BY t.is_default DESC, t.created_at
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tax profile not found' USING ERRCODE = 'OM002', DETAIL = 'tax_profile_id';
  END IF;
END;
$$;

-- Outstanding receivable for a B2B account, in tenant base currency.
CREATE OR REPLACE FUNCTION app.b2b_outstanding(p_tenant uuid, p_account uuid)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT coalesce(sum(pg_catalog.round(i.balance_due * coalesce(i.exchange_rate, 1), 4)), 0)
  FROM public.invoices i
  WHERE i.tenant_id = p_tenant AND i.b2b_account_id = p_account AND i.deleted_at IS NULL
    AND i.source = 'erp' AND i.invoice_type = 'tax_invoice' AND i.status IN ('issued', 'partially_paid');
$$;

-- Copies an order into an ERP document (tax invoice / proforma / challan) with snapshots, a fresh
-- locked exchange rate and the next number of the series.
CREATE OR REPLACE FUNCTION app.invoice_from_order(
  p_tenant uuid, p_order uuid, p_type text, p_series text, p_status text, p_due date, p_notes text, p_paid numeric
)
RETURNS TABLE (invoice_id uuid, invoice_number text)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_o record;
  v_t record;
  v_tp record;
  v_acct record;
  v_wh record;
  v_number text;
  v_id uuid;
  v_base text;
  v_rate numeric;
  v_minor integer;
  v_lines jsonb;
  v_supply text;
  v_buyer jsonb;
  v_seller jsonb;
  v_buyer_country text;
BEGIN
  SELECT o.* INTO v_o FROM public.orders o WHERE o.tenant_id = p_tenant AND o.id = p_order;
  SELECT t.name, t.legal_name, t.country_code, t.invoice_footer INTO v_t FROM public.tenants t WHERE t.id = p_tenant;
  SELECT tp.* INTO v_tp FROM app.doc_tax_profile(p_tenant, v_o.tax_profile_id) tp;
  SELECT w.name, w.address INTO v_wh FROM public.warehouses w WHERE w.tenant_id = p_tenant AND w.id = v_o.warehouse_id;
  -- Unconditional SELECT INTO: with no account the record is assigned all-NULL fields (safe to read).
  SELECT a.* INTO v_acct FROM public.b2b_accounts a WHERE a.tenant_id = p_tenant AND a.id = v_o.b2b_account_id;

  v_base := app.tenant_base_currency(p_tenant);
  v_rate := app.fx_rate(p_tenant, v_o.currency, v_base);
  v_minor := app.currency_minor_units(v_base);
  v_number := app.doc_next_number(p_tenant, p_series);

  v_buyer_country := coalesce(v_acct.country_code, nullif(v_o.billing_address->>'country_code', ''), v_t.country_code);
  v_buyer := jsonb_strip_nulls(jsonb_build_object(
    'name', coalesce(v_acct.legal_name, v_acct.name, v_o.customer_name),
    'tax_id', coalesce(v_acct.tax_id, v_o.customer_tax_id),
    'tax_id_type', v_acct.tax_id_type,
    'email', coalesce(v_acct.email, v_o.customer_email),
    'phone', coalesce(v_acct.phone, v_o.customer_phone),
    'country_code', v_buyer_country,
    'billing_address', CASE WHEN v_o.billing_address <> '{}'::jsonb THEN v_o.billing_address ELSE v_acct.billing_address END,
    'shipping_address', CASE WHEN v_o.shipping_address <> '{}'::jsonb THEN v_o.shipping_address ELSE v_acct.shipping_address END));
  v_seller := jsonb_strip_nulls(jsonb_build_object(
    'name', v_t.name, 'legal_name', v_t.legal_name, 'country_code', v_t.country_code,
    'tax_id', v_tp.config->>'tax_id', 'home_region', v_tp.config->>'home_region', 'eori', v_tp.config->>'eori',
    'ship_from', v_wh.name, 'ship_from_address', v_wh.address, 'footer', v_t.invoice_footer));

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'taxable_value', i.taxable_value, 'tax_components', i.tax_components) ORDER BY i.line_no), '[]'::jsonb)
    INTO v_lines
  FROM public.order_items i WHERE i.tenant_id = p_tenant AND i.order_id = p_order;

  v_supply := CASE
    WHEN v_buyer_country IS DISTINCT FROM v_t.country_code THEN 'export'
    WHEN v_tp.tax_regime = 'IN_GST' AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_lines) l, jsonb_array_elements(l->'tax_components') c WHERE c->>'code' = 'IGST')
      THEN 'inter_state'
    WHEN v_tp.tax_regime = 'IN_GST' THEN 'intra_state'
    ELSE 'domestic' END;

  INSERT INTO public.invoices (
    tenant_id, order_id, invoice_number, invoice_type, status, source, series_key, channel, b2b_account_id,
    buyer, seller, place_of_supply, supply_type, reverse_charge, tax_regime, tax_profile_id, prices_include_tax,
    currency, base_currency, exchange_rate, subtotal, discount_total, tax_total, shipping_total, rounding_adjustment,
    grand_total, base_subtotal, base_tax_total, base_grand_total, amount_paid, tax_breakdown,
    due_date, credit_terms, notes, pos_session_id, created_by, issued_at
  ) VALUES (
    p_tenant, p_order, v_number, p_type, p_status, 'erp', p_series, v_o.channel, v_o.b2b_account_id,
    v_buyer, v_seller, v_o.place_of_supply, v_supply,
    coalesce((v_o.metadata->>'reverse_charge')::boolean, false), v_tp.tax_regime, v_tp.id, v_o.prices_include_tax,
    v_o.currency, v_base, v_rate, v_o.subtotal, v_o.discount_total, v_o.tax_total, v_o.shipping_total, v_o.rounding_adjustment,
    v_o.grand_total,
    pg_catalog.round(v_o.subtotal * v_rate, v_minor), pg_catalog.round(v_o.tax_total * v_rate, v_minor),
    pg_catalog.round(v_o.grand_total * v_rate, v_minor), coalesce(p_paid, 0), app.doc_tax_breakdown(v_lines),
    p_due, v_acct.credit_terms, nullif(pg_catalog.btrim(p_notes), ''), v_o.pos_session_id, app.current_app_user_id(),
    CASE WHEN p_status = 'draft' THEN NULL ELSE pg_catalog.now() END
  )
  RETURNING id INTO v_id;

  INSERT INTO public.invoice_items (
    tenant_id, invoice_id, line_no, order_item_id, product_id, sku, description, hsn_sac, uom, quantity, unit_price,
    discount, taxable_value, tax_rate, tax_amount, tax_components, line_total
  )
  SELECT p_tenant, v_id, i.line_no, i.id, i.product_id, i.sku, i.name, i.hsn_sac, i.uom, i.quantity, i.unit_price,
         i.discount, i.taxable_value, i.tax_rate, i.tax_amount, i.tax_components, i.line_total
  FROM public.order_items i WHERE i.tenant_id = p_tenant AND i.order_id = p_order;

  invoice_id := v_id;
  invoice_number := v_number;
  RETURN NEXT;
END;
$$;

-- ===========================================================================
-- Public RPCs (app_runtime inside withTenant). Role re-checked under FOR SHARE OF tm.
-- ===========================================================================

-- Manual / B2B / CRM-direct order. confirm = true reserves stock in the same transaction.
CREATE OR REPLACE FUNCTION app.rpc_order_create(p_order jsonb, p_idempotency_key text)
RETURNS TABLE (order_id uuid, order_number text, status text, stock_short boolean, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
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

  SELECT tp.* INTO v_tp FROM app.doc_tax_profile(v_tenant, nullif(p_order->>'tax_profile_id', '')::uuid) tp;
  v_lines := app.doc_validate_lines(v_tenant, p_order->'lines', v_currency, v_tp.prices_include_tax, false);
  v_totals := app.doc_check_totals(v_lines, p_order->'totals', v_currency);
  v_number := app.doc_next_number(v_tenant, 'sales_order');

  v_id := app.order_insert(v_tenant, v_totals || jsonb_build_object(
    'channel', v_channel,
    'source', CASE v_channel WHEN 'b2b_wholesale' THEN 'b2b' ELSE 'manual' END,
    'order_number', v_number, 'status', CASE WHEN v_confirm THEN 'confirmed' ELSE 'pending' END,
    'payment_type', v_payment_type, 'warehouse_id', v_wh, 'b2b_account_id', v_acct, 'currency', v_currency,
    'tax_profile_id', v_tp.id, 'tax_regime', v_tp.tax_regime, 'prices_include_tax', v_tp.prices_include_tax,
    'place_of_supply', upper(nullif(p_order->>'place_of_supply', '')),
    'customer_name', v_customer->>'name', 'customer_phone', v_customer->>'phone',
    'customer_email', v_customer->>'email', 'customer_tax_id', v_customer->>'tax_id',
    'billing_address', coalesce(p_order->'billing_address', '{}'::jsonb),
    'shipping_address', coalesce(p_order->'shipping_address', '{}'::jsonb),
    'sla_due_at', p_order->>'sla_due_at', 'notes', p_order->>'notes',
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
$$;

-- Status workflow with stock coupling and optimistic concurrency (p_expected_updated_at).
CREATE OR REPLACE FUNCTION app.rpc_order_transition(
  p_order_id uuid, p_to_status text, p_expected_updated_at timestamptz, p_reason text,
  p_return_condition text, p_carrier text, p_tracking_number text, p_idempotency_key text
)
RETURNS TABLE (order_id uuid, from_status text, to_status text, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('order_id', p_order_id, 'to', p_to_status, 'reason', p_reason,
    'condition', p_return_condition, 'carrier', p_carrier, 'tracking', p_tracking_number);
  v_prior jsonb;
  v_o record;
  v_op record;
  v_apply record;
  v_key text := p_idempotency_key || ':stk';
  v_role text;
BEGIN
  IF p_to_status IS NULL OR p_to_status NOT IN ('confirmed', 'packed', 'shipped', 'delivered', 'cancelled', 'return_rto') THEN
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023', DETAIL = 'status';
  END IF;
  v_role := app.require_role_locked(CASE WHEN p_to_status IN ('confirmed', 'cancelled')
    THEN ARRAY['tenant_admin', 'operations_manager']
    ELSE ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff'] END);
  IF p_to_status = 'return_rto' AND (p_return_condition IS NULL OR p_return_condition NOT IN ('resellable', 'damaged')) THEN
    RAISE EXCEPTION 'return condition required' USING ERRCODE = '22023', DETAIL = 'condition';
  END IF;
  IF p_to_status = 'cancelled' AND nullif(pg_catalog.btrim(p_reason), '') IS NULL THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;

  v_prior := app.doc_begin(v_tenant, 'order_transition', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT p_order_id, v_prior->>'from_status', p_to_status, true;
    RETURN;
  END IF;

  SELECT o.* INTO v_o FROM public.orders o
  WHERE o.tenant_id = v_tenant AND o.id = p_order_id AND o.deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  -- Compared at millisecond precision: that is what a client can round-trip.
  IF p_expected_updated_at IS NULL
     OR pg_catalog.date_trunc('milliseconds', v_o.updated_at) <> pg_catalog.date_trunc('milliseconds', p_expected_updated_at) THEN
    RAISE EXCEPTION 'order changed since it was loaded' USING ERRCODE = 'OM041';
  END IF;
  IF NOT (
       (v_o.status = 'pending' AND p_to_status IN ('confirmed', 'cancelled'))
    OR (v_o.status = 'confirmed' AND p_to_status IN ('packed', 'shipped', 'cancelled'))
    OR (v_o.status = 'packed' AND p_to_status IN ('shipped', 'cancelled'))
    OR (v_o.status = 'shipped' AND p_to_status IN ('delivered', 'return_rto'))
    OR (v_o.status = 'delivered' AND p_to_status = 'return_rto')) THEN
    RAISE EXCEPTION 'cannot move order from % to %', v_o.status, p_to_status
      USING ERRCODE = 'OM040', DETAIL = v_o.status || '>' || p_to_status;
  END IF;
  IF p_to_status = 'cancelled' AND EXISTS (
       SELECT 1 FROM public.invoices i
       WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.source = 'erp' AND i.status <> 'void'
         AND i.invoice_type IN ('tax_invoice', 'delivery_challan')) THEN
    RAISE EXCEPTION 'void the invoice before cancelling' USING ERRCODE = 'OM043', DETAIL = 'order_invoiced';
  END IF;

  IF p_to_status IN ('confirmed', 'cancelled', 'shipped', 'return_rto') THEN
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant,
      CASE p_to_status WHEN 'confirmed' THEN 'order_reserve' WHEN 'cancelled' THEN 'order_release'
                       WHEN 'shipped' THEN 'order_fulfil' ELSE 'order_return' END,
      v_key, jsonb_build_object('order_id', v_o.id, 'to', p_to_status), p_reason, NULL);
    SELECT * INTO v_apply FROM app.order_stock_apply(
      v_tenant, v_o.id,
      CASE p_to_status WHEN 'confirmed' THEN 'reserve' WHEN 'cancelled' THEN 'release'
                       WHEN 'shipped' THEN 'fulfil' ELSE 'return' END,
      v_op.op_id, v_key, 0, false,
      CASE WHEN p_return_condition = 'damaged' THEN 'damaged'::public.stock_bucket ELSE 'available'::public.stock_bucket END);
  END IF;

  UPDATE public.orders o SET
    status = p_to_status,
    confirmed_at = CASE WHEN p_to_status = 'confirmed' THEN pg_catalog.now() ELSE o.confirmed_at END,
    packed_at = CASE WHEN p_to_status = 'packed' THEN pg_catalog.now() ELSE o.packed_at END,
    shipped_at = CASE WHEN p_to_status = 'shipped' THEN pg_catalog.now() ELSE o.shipped_at END,
    delivered_at = CASE WHEN p_to_status = 'delivered' THEN pg_catalog.now() ELSE o.delivered_at END,
    cancelled_at = CASE WHEN p_to_status = 'cancelled' THEN pg_catalog.now() ELSE o.cancelled_at END,
    returned_at = CASE WHEN p_to_status = 'return_rto' THEN pg_catalog.now() ELSE o.returned_at END,
    cancel_reason = CASE WHEN p_to_status = 'cancelled' THEN pg_catalog.left(pg_catalog.btrim(p_reason), 300) ELSE o.cancel_reason END,
    carrier = coalesce(nullif(pg_catalog.btrim(p_carrier), ''), o.carrier),
    tracking_number = coalesce(nullif(pg_catalog.btrim(p_tracking_number), ''), o.tracking_number),
    stock_short = CASE WHEN p_to_status IN ('shipped', 'cancelled') THEN false ELSE o.stock_short END
  WHERE o.id = v_o.id;

  -- Self-shipped marketplace order: tell the marketplace (async, idempotent per order + job type).
  IF p_to_status = 'shipped' AND v_o.source = 'marketplace' AND v_o.channel_connection_id IS NOT NULL
     AND nullif(pg_catalog.btrim(p_tracking_number), '') IS NOT NULL THEN
    PERFORM app.sync_enqueue_order_job(v_tenant, v_o.channel_connection_id, v_o.id, 'fulfillment_update',
                                       'ful:' || pg_catalog.replace(v_o.id::text, '-', ''));
  END IF;
  IF p_to_status = 'shipped' AND v_o.source = 'marketplace' AND v_o.channel_connection_id IS NOT NULL THEN
    PERFORM app.sync_enqueue_order_job(v_tenant, v_o.channel_connection_id, v_o.id, 'invoice_fetch',
                                       'inv-fetch:' || pg_catalog.replace(v_o.id::text, '-', ''));
  END IF;
  -- RTO / return on a marketplace order: pull the marketplace credit note.
  IF p_to_status = 'return_rto' AND v_o.source = 'marketplace' AND v_o.channel_connection_id IS NOT NULL THEN
    PERFORM app.sync_enqueue_order_job(v_tenant, v_o.channel_connection_id, v_o.id, 'credit_note_fetch',
                                       'cn-fetch:' || pg_catalog.replace(v_o.id::text, '-', ''));
  END IF;

  PERFORM app.doc_commit(v_tenant, 'order_transition', p_idempotency_key, v_request,
                         jsonb_build_object('order_id', v_o.id, 'from_status', v_o.status));
  RETURN QUERY SELECT v_o.id, v_o.status::text, p_to_status, false;
END;
$$;

-- POS sessions -------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.rpc_pos_session_open(p_register_id uuid, p_opening_float numeric, p_idempotency_key text)
RETURNS TABLE (session_id uuid, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('register_id', p_register_id, 'opening_float', p_opening_float::text);
  v_prior jsonb;
  v_reg record;
  v_id uuid;
  v_currency text := app.tenant_base_currency(app.require_tenant());
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'sales_rep']);
  IF p_opening_float IS NULL OR p_opening_float < 0 OR p_opening_float >= 10000000000 THEN
    RAISE EXCEPTION 'invalid opening float' USING ERRCODE = '22023', DETAIL = 'opening_float';
  END IF;
  PERFORM app.assert_money(p_opening_float, v_currency, 'opening_float');
  v_prior := app.doc_begin(v_tenant, 'pos_session_open', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT (v_prior->>'session_id')::uuid, true;
    RETURN;
  END IF;
  SELECT r.id, r.is_active INTO v_reg FROM public.pos_registers r
  WHERE r.tenant_id = v_tenant AND r.id = p_register_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'register not found' USING ERRCODE = 'OM002', DETAIL = 'register_id';
  END IF;
  IF NOT v_reg.is_active THEN
    RAISE EXCEPTION 'register is inactive' USING ERRCODE = 'OM048', DETAIL = 'register_inactive';
  END IF;
  IF EXISTS (SELECT 1 FROM public.pos_sessions s WHERE s.tenant_id = v_tenant AND s.register_id = p_register_id AND s.status = 'open') THEN
    RAISE EXCEPTION 'register already has an open session' USING ERRCODE = 'OM048', DETAIL = 'session_open';
  END IF;
  INSERT INTO public.pos_sessions (tenant_id, register_id, currency, opening_float, opened_by)
  VALUES (v_tenant, p_register_id, v_currency, p_opening_float, app.current_app_user_id())
  RETURNING id INTO v_id;
  PERFORM app.doc_commit(v_tenant, 'pos_session_open', p_idempotency_key, v_request, jsonb_build_object('session_id', v_id));
  RETURN QUERY SELECT v_id, false;
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_pos_session_close(p_session_id uuid, p_counted_cash numeric, p_notes text, p_idempotency_key text)
RETURNS TABLE (session_id uuid, expected_cash numeric, counted_cash numeric, variance numeric, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('session_id', p_session_id, 'counted_cash', p_counted_cash::text);
  v_prior jsonb;
  v_s record;
  v_expected numeric;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'sales_rep']);
  IF p_counted_cash IS NULL OR p_counted_cash < 0 OR p_counted_cash >= 10000000000 THEN
    RAISE EXCEPTION 'invalid counted cash' USING ERRCODE = '22023', DETAIL = 'counted_cash';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'pos_session_close', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT p_session_id, (v_prior->>'expected_cash')::numeric, p_counted_cash,
                        p_counted_cash - (v_prior->>'expected_cash')::numeric, true;
    RETURN;
  END IF;
  -- FOR UPDATE waits for in-flight checkouts (they hold FOR SHARE on the session).
  SELECT s.* INTO v_s FROM public.pos_sessions s WHERE s.tenant_id = v_tenant AND s.id = p_session_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'session not found' USING ERRCODE = 'OM002', DETAIL = 'session_id';
  END IF;
  IF app.current_role() = 'sales_rep' AND v_s.opened_by IS DISTINCT FROM app.current_app_user_id() THEN
    RAISE EXCEPTION 'only the opener or a manager can close this session' USING ERRCODE = '42501';
  END IF;
  IF v_s.status <> 'open' THEN
    RAISE EXCEPTION 'session is closed' USING ERRCODE = 'OM048', DETAIL = 'session_closed';
  END IF;
  PERFORM app.assert_money(p_counted_cash, v_s.currency, 'counted_cash');
  SELECT v_s.opening_float + coalesce(sum(p.amount), 0) INTO v_expected
  FROM public.payments p
  WHERE p.tenant_id = v_tenant AND p.pos_session_id = v_s.id AND p.method = 'cash' AND p.status = 'completed';
  UPDATE public.pos_sessions s SET status = 'closed', closed_at = pg_catalog.now(), closed_by = app.current_app_user_id(),
    expected_cash = v_expected, counted_cash = p_counted_cash, notes = nullif(pg_catalog.btrim(p_notes), '')
  WHERE s.id = v_s.id;
  PERFORM app.doc_commit(v_tenant, 'pos_session_close', p_idempotency_key, v_request,
                         jsonb_build_object('session_id', v_s.id, 'expected_cash', v_expected));
  RETURN QUERY SELECT v_s.id, v_expected, p_counted_cash, p_counted_cash - v_expected, false;
END;
$$;

-- POS checkout: order (delivered) + sale legs + paid tax invoice (POS- series) + split payments,
-- one transaction. Sales reps sell at catalog price (no overrides, no custom lines).
CREATE OR REPLACE FUNCTION app.rpc_pos_checkout(p_sale jsonb, p_idempotency_key text)
RETURNS TABLE (order_id uuid, invoice_id uuid, invoice_number text, grand_total numeric, change_due numeric, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
  v_prior jsonb;
  v_reg record;
  v_sess record;
  v_tp record;
  v_lines jsonb;
  v_totals jsonb;
  v_currency text;
  v_grand numeric;
  v_pay jsonb;
  v_paid numeric := 0;
  v_change numeric := 0;
  v_cash_lines integer := 0;
  v_amount numeric;
  v_tendered numeric;
  v_method text;
  v_order uuid;
  v_order_no text;
  v_inv record;
  v_op record;
  v_apply record;
  v_receipt text;
  v_customer jsonb := coalesce(p_sale->'customer', '{}'::jsonb);
  v_minor integer;
BEGIN
  v_role := app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'sales_rep']);
  IF p_sale IS NULL OR jsonb_typeof(p_sale) <> 'object' THEN
    RAISE EXCEPTION 'sale payload required' USING ERRCODE = '22023', DETAIL = 'sale';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'pos_checkout', p_idempotency_key, p_sale);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT (v_prior->>'order_id')::uuid, (v_prior->>'invoice_id')::uuid, v_prior->>'invoice_number',
                        (v_prior->>'grand_total')::numeric, (v_prior->>'change_due')::numeric, true;
    RETURN;
  END IF;

  SELECT r.id, r.warehouse_id, r.is_active INTO v_reg FROM public.pos_registers r
  WHERE r.tenant_id = v_tenant AND r.id = nullif(p_sale->>'register_id', '')::uuid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'register not found' USING ERRCODE = 'OM002', DETAIL = 'register_id';
  END IF;
  IF NOT v_reg.is_active THEN
    RAISE EXCEPTION 'register is inactive' USING ERRCODE = 'OM048', DETAIL = 'register_inactive';
  END IF;
  -- FOR SHARE: a concurrent close (FOR UPDATE) waits for this sale and counts its cash.
  SELECT s.id, s.currency INTO v_sess FROM public.pos_sessions s
  WHERE s.tenant_id = v_tenant AND s.register_id = v_reg.id AND s.status = 'open'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'open a register session first' USING ERRCODE = 'OM048', DETAIL = 'session_closed';
  END IF;
  v_currency := v_sess.currency;
  v_minor := app.currency_minor_units(v_currency);

  SELECT tp.* INTO v_tp FROM app.doc_tax_profile(v_tenant, nullif(p_sale->>'tax_profile_id', '')::uuid) tp;
  v_lines := app.doc_validate_lines(v_tenant, p_sale->'lines', v_currency, v_tp.prices_include_tax, v_role = 'sales_rep');
  v_totals := app.doc_check_totals(v_lines, p_sale->'totals', v_currency);
  v_grand := (v_totals->>'grand_total')::numeric;

  -- Split tender: amounts must cover the bill exactly; cash may be over-tendered (change).
  IF jsonb_typeof(p_sale->'payments') IS DISTINCT FROM 'array' OR jsonb_array_length(p_sale->'payments') NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'between 1 and 10 payments required' USING ERRCODE = 'OM044', DETAIL = 'payments_total';
  END IF;
  FOR v_pay IN SELECT * FROM jsonb_array_elements(p_sale->'payments') LOOP
    v_method := v_pay->>'method';
    IF v_method IS NULL OR v_method NOT IN ('cash', 'upi', 'card', 'bank_transfer') THEN
      RAISE EXCEPTION 'invalid payment method' USING ERRCODE = 'OM044', DETAIL = 'method';
    END IF;
    v_amount := app.assert_money(app.json_decimal(v_pay->'amount', 'payments_total'), v_currency, 'payments_total');
    IF v_amount <= 0 THEN
      RAISE EXCEPTION 'payment amount must be positive' USING ERRCODE = 'OM044', DETAIL = 'payments_total';
    END IF;
    IF v_method = 'cash' THEN
      v_cash_lines := v_cash_lines + 1;
      v_tendered := app.assert_money(app.json_decimal(coalesce(v_pay->'tendered', v_pay->'amount'), 'cash_tendered'),
                                     v_currency, 'cash_tendered');
      IF v_tendered < v_amount THEN
        RAISE EXCEPTION 'cash tendered is less than the amount' USING ERRCODE = 'OM044', DETAIL = 'cash_tendered';
      END IF;
      v_change := v_change + (v_tendered - v_amount);
    ELSIF v_pay ? 'tendered' THEN
      RAISE EXCEPTION 'only cash can be over-tendered' USING ERRCODE = 'OM044', DETAIL = 'cash_tendered';
    END IF;
    v_paid := v_paid + v_amount;
  END LOOP;
  IF v_cash_lines > 1 THEN
    RAISE EXCEPTION 'one cash payment per sale' USING ERRCODE = 'OM044', DETAIL = 'method';
  END IF;
  IF v_paid <> v_grand THEN
    RAISE EXCEPTION 'payments do not match the total' USING ERRCODE = 'OM044', DETAIL = 'payments_total';
  END IF;

  v_order_no := app.doc_next_number(v_tenant, 'sales_order');
  v_order := app.order_insert(v_tenant, v_totals || jsonb_build_object(
    'channel', 'offline_pos', 'source', 'pos', 'order_number', v_order_no, 'status', 'delivered',
    'payment_type', 'prepaid', 'payment_status', 'paid', 'warehouse_id', v_reg.warehouse_id,
    'pos_session_id', v_sess.id, 'currency', v_currency, 'tax_profile_id', v_tp.id, 'tax_regime', v_tp.tax_regime,
    'prices_include_tax', v_tp.prices_include_tax, 'place_of_supply', upper(nullif(p_sale->>'place_of_supply', '')),
    'customer_name', v_customer->>'name', 'customer_phone', v_customer->>'phone',
    'customer_email', v_customer->>'email', 'customer_tax_id', v_customer->>'tax_id',
    'notes', p_sale->>'notes'), v_lines);

  SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'pos_sale', p_idempotency_key || ':stk',
    jsonb_build_object('order_id', v_order), NULL, NULL);
  SELECT * INTO v_apply FROM app.order_stock_apply(v_tenant, v_order, 'fulfil', v_op.op_id, p_idempotency_key || ':stk', 0);

  SELECT * INTO v_inv FROM app.invoice_from_order(v_tenant, v_order, 'tax_invoice', 'pos', 'paid', NULL, NULL, v_grand);

  FOR v_pay IN SELECT * FROM jsonb_array_elements(p_sale->'payments') LOOP
    v_receipt := app.doc_next_number(v_tenant, 'receipt');
    v_amount := (v_pay#>>'{amount}')::numeric;
    INSERT INTO public.payments (
      tenant_id, invoice_id, order_id, method, amount, currency, receipt_number, source, reference,
      tendered_amount, change_amount, pos_session_id, base_currency, exchange_rate, base_amount, created_by
    )
    SELECT v_tenant, v_inv.invoice_id, v_order, v_pay->>'method', v_amount, v_currency, v_receipt, 'pos',
           nullif(pg_catalog.left(pg_catalog.btrim(v_pay->>'reference'), 80), ''),
           CASE WHEN v_pay->>'method' = 'cash' THEN coalesce((v_pay#>>'{tendered}')::numeric, v_amount) END,
           CASE WHEN v_pay->>'method' = 'cash' THEN coalesce((v_pay#>>'{tendered}')::numeric, v_amount) - v_amount END,
           v_sess.id, i.base_currency, i.exchange_rate,
           pg_catalog.round(v_amount * i.exchange_rate, app.currency_minor_units(i.base_currency)),
           app.current_app_user_id()
    FROM public.invoices i WHERE i.id = v_inv.invoice_id;
  END LOOP;

  PERFORM app.doc_commit(v_tenant, 'pos_checkout', p_idempotency_key, p_sale, jsonb_build_object(
    'order_id', v_order, 'invoice_id', v_inv.invoice_id, 'invoice_number', v_inv.invoice_number,
    'grand_total', v_grand, 'change_due', v_change));
  RETURN QUERY SELECT v_order, v_inv.invoice_id, v_inv.invoice_number, v_grand, v_change, false;
END;
$$;

-- Issue a document from an order. tax_invoice / delivery_challan move the goods (sale) if they
-- have not left yet; tax invoices on credit are checked against the account's credit limit.
CREATE OR REPLACE FUNCTION app.rpc_invoice_issue(
  p_order_id uuid, p_document_type text, p_due_date date, p_override_credit boolean, p_notes text, p_idempotency_key text
)
RETURNS TABLE (invoice_id uuid, invoice_number text, credit_overridden boolean, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('order_id', p_order_id, 'type', p_document_type, 'due', p_due_date,
                                        'override', coalesce(p_override_credit, false), 'notes', p_notes);
  v_prior jsonb;
  v_o record;
  v_acct record;
  v_inv record;
  v_op record;
  v_apply record;
  v_series text;
  v_due date := p_due_date;
  v_overridden boolean := false;
  v_outstanding numeric;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_document_type IS NULL OR p_document_type NOT IN ('tax_invoice', 'proforma', 'delivery_challan') THEN
    RAISE EXCEPTION 'invalid document type' USING ERRCODE = '22023', DETAIL = 'document_type';
  END IF;
  IF p_notes IS NOT NULL AND pg_catalog.char_length(p_notes) > 2000 THEN
    RAISE EXCEPTION 'notes too long' USING ERRCODE = '22023', DETAIL = 'notes';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'invoice_issue', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT (v_prior->>'invoice_id')::uuid, v_prior->>'invoice_number', (v_prior->>'credit_overridden')::boolean, true;
    RETURN;
  END IF;

  SELECT o.* INTO v_o FROM public.orders o
  WHERE o.tenant_id = v_tenant AND o.id = p_order_id AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  IF v_o.source IN ('marketplace', 'pos') THEN
    RAISE EXCEPTION 'this order is invoiced by its channel' USING ERRCODE = 'OM043', DETAIL = 'channel_invoiced';
  END IF;
  IF v_o.status IN ('cancelled', 'return_rto')
     OR (p_document_type <> 'proforma' AND v_o.status = 'pending') THEN
    RAISE EXCEPTION 'order state does not allow this document' USING ERRCODE = 'OM043', DETAIL = 'order_state';
  END IF;
  IF p_document_type IN ('tax_invoice', 'delivery_challan') AND EXISTS (
       SELECT 1 FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.source = 'erp'
         AND i.invoice_type = p_document_type AND i.status <> 'void') THEN
    RAISE EXCEPTION 'an active document of this type exists' USING ERRCODE = 'OM043', DETAIL = 'active_document';
  END IF;

  SELECT a.* INTO v_acct FROM public.b2b_accounts a
  WHERE a.tenant_id = v_tenant AND a.id = v_o.b2b_account_id FOR SHARE;
  IF v_acct.id IS NOT NULL THEN
    v_due := coalesce(v_due, (pg_catalog.now() AT TIME ZONE 'UTC')::date + app.credit_terms_days(v_acct.credit_terms));
  END IF;

  IF p_document_type IN ('tax_invoice', 'delivery_challan') AND v_o.payment_status <> 'paid' AND v_acct.id IS NOT NULL THEN
    -- Serialise credit checks per account (two invoices cannot both fit under the limit).
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('b2b_credit:' || v_acct.id::text, 0));
    v_outstanding := app.b2b_outstanding(v_tenant, v_acct.id);
    -- Goods already dispatched on a challan but not yet invoiced are exposure too.
    v_outstanding := v_outstanding + coalesce((
      SELECT sum(coalesce(o.base_grand_total, o.grand_total)) FROM public.orders o
      WHERE o.tenant_id = v_tenant AND o.b2b_account_id = v_acct.id AND o.id <> v_o.id AND o.deleted_at IS NULL
        AND o.payment_status <> 'paid' AND o.status NOT IN ('cancelled', 'return_rto')
        AND EXISTS (SELECT 1 FROM public.invoices c WHERE c.tenant_id = v_tenant AND c.order_id = o.id
                    AND c.invoice_type = 'delivery_challan' AND c.status <> 'void' AND c.deleted_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM public.invoices t WHERE t.tenant_id = v_tenant AND t.order_id = o.id
                        AND t.invoice_type = 'tax_invoice' AND t.status <> 'void' AND t.deleted_at IS NULL)), 0);
    IF v_acct.credit_hold OR (v_acct.credit_limit IS NOT NULL
        AND v_outstanding + coalesce(v_o.base_grand_total, v_o.grand_total) > v_acct.credit_limit) THEN
      IF NOT coalesce(p_override_credit, false) THEN
        RAISE EXCEPTION 'credit limit exceeded' USING ERRCODE = 'OM042',
          DETAIL = CASE WHEN v_acct.credit_hold THEN 'credit_hold' ELSE 'credit_limit' END;
      END IF;
      v_overridden := true;
    END IF;
  END IF;

  v_series := CASE p_document_type
    WHEN 'proforma' THEN 'proforma'
    WHEN 'delivery_challan' THEN 'delivery_challan'
    ELSE CASE WHEN v_o.channel = 'b2b_wholesale' THEN 'b2b' ELSE 'tax_invoice' END END;
  SELECT * INTO v_inv FROM app.invoice_from_order(v_tenant, v_o.id, p_document_type, v_series, 'issued',
    CASE WHEN p_document_type = 'tax_invoice' THEN v_due END, p_notes, 0);

  IF p_document_type IN ('tax_invoice', 'delivery_challan') THEN
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'order_fulfil', p_idempotency_key || ':stk',
      jsonb_build_object('order_id', v_o.id, 'invoice_id', v_inv.invoice_id), NULL, NULL);
    SELECT * INTO v_apply FROM app.order_stock_apply(v_tenant, v_o.id, 'fulfil', v_op.op_id, p_idempotency_key || ':stk', 0);
    UPDATE public.orders o SET stock_short = false WHERE o.id = v_o.id;
  END IF;

  PERFORM app.doc_commit(v_tenant, 'invoice_issue', p_idempotency_key, v_request, jsonb_build_object(
    'invoice_id', v_inv.invoice_id, 'invoice_number', v_inv.invoice_number, 'credit_overridden', v_overridden));
  RETURN QUERY SELECT v_inv.invoice_id, v_inv.invoice_number, v_overridden, false;
END;
$$;

-- Void: only unpaid, uncredited documents of orders whose goods have not been dispatched. Goods
-- moved by the voided document go back into the order's reservation.
CREATE OR REPLACE FUNCTION app.rpc_invoice_void(p_invoice_id uuid, p_reason text, p_idempotency_key text)
RETURNS TABLE (invoice_id uuid, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('invoice_id', p_invoice_id, 'reason', p_reason);
  v_prior jsonb;
  v_i record;
  v_o record;
  v_op record;
  v_apply record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF nullif(pg_catalog.btrim(p_reason), '') IS NULL OR pg_catalog.char_length(p_reason) > 300 THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'invoice_void', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT p_invoice_id, true;
    RETURN;
  END IF;
  SELECT i.* INTO v_i FROM public.invoices i
  WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND i.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  IF v_i.source <> 'erp' OR v_i.status <> 'issued' OR v_i.amount_paid <> 0 OR v_i.amount_credited <> 0 THEN
    RAISE EXCEPTION 'only unpaid, uncredited documents can be voided; issue a credit note' USING ERRCODE = 'OM043',
      DETAIL = 'invoice_state';
  END IF;
  SELECT o.* INTO v_o FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = v_i.order_id FOR UPDATE;
  IF v_i.invoice_type IN ('tax_invoice', 'delivery_challan') AND v_o.id IS NOT NULL THEN
    IF v_o.status IN ('shipped', 'delivered', 'return_rto') THEN
      RAISE EXCEPTION 'goods already dispatched; issue a credit note' USING ERRCODE = 'OM043', DETAIL = 'order_shipped';
    END IF;
    -- Goods go back only when no other live stock-moving document remains for the order.
    IF NOT EXISTS (SELECT 1 FROM public.invoices x WHERE x.tenant_id = v_tenant AND x.order_id = v_o.id AND x.id <> v_i.id
                   AND x.source = 'erp' AND x.status <> 'void' AND x.invoice_type IN ('tax_invoice', 'delivery_challan')) THEN
      SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'order_unfulfil', p_idempotency_key || ':stk',
        jsonb_build_object('invoice_id', v_i.id), p_reason, NULL);
      SELECT * INTO v_apply FROM app.order_stock_apply(v_tenant, v_o.id, 'unfulfil', v_op.op_id, p_idempotency_key || ':stk', 0);
    END IF;
  END IF;
  UPDATE public.invoices i SET status = 'void', voided_at = pg_catalog.now(), voided_by = app.current_app_user_id(),
    void_reason = pg_catalog.btrim(p_reason)
  WHERE i.id = v_i.id;
  PERFORM app.doc_commit(v_tenant, 'invoice_void', p_idempotency_key, v_request, jsonb_build_object('invoice_id', v_i.id));
  RETURN QUERY SELECT v_i.id, false;
END;
$$;

-- Credit note against a live tax invoice: proportional reversal of the locked invoice lines
-- (exact remainder on the final credit of a line); optional restock validated against shipped qty.
CREATE OR REPLACE FUNCTION app.rpc_credit_note_issue(
  p_invoice_id uuid, p_lines jsonb, p_reason text, p_restock_condition text, p_idempotency_key text
)
RETURNS TABLE (credit_note_id uuid, credit_number text, amount numeric, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('invoice_id', p_invoice_id, 'lines', p_lines, 'reason', p_reason,
                                        'restock', p_restock_condition);
  v_prior jsonb;
  v_i record;
  v_item record;
  v_line jsonb;
  v_qty numeric;
  v_minor integer;
  v_taxable numeric; v_tax numeric;
  v_prev_taxable numeric; v_prev_tax numeric;
  v_comps jsonb;
  v_note uuid;
  v_number text;
  v_sub numeric := 0; v_tax_total numeric := 0;
  v_restock jsonb := '{}'::jsonb;
  v_cn_lines jsonb := '[]'::jsonb;
  v_items jsonb := '[]'::jsonb;
  v_op record;
  v_apply record;
  v_seen uuid[] := ARRAY[]::uuid[];
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF nullif(pg_catalog.btrim(p_reason), '') IS NULL OR pg_catalog.char_length(p_reason) > 300 THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  IF p_restock_condition IS NOT NULL AND p_restock_condition NOT IN ('resellable', 'damaged') THEN
    RAISE EXCEPTION 'invalid restock condition' USING ERRCODE = '22023', DETAIL = 'condition';
  END IF;
  -- Restocking goods that have not left yet would let the later shipment post no sale. The order row
  -- is locked before the invoice (same order as invoice issue), so returns cannot deadlock with it.
  IF p_restock_condition IS NOT NULL THEN
    PERFORM 1 FROM public.orders o
    WHERE o.tenant_id = v_tenant
      AND o.id = (SELECT i.order_id FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id)
    FOR UPDATE;
  END IF;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'lines required' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'credit_note_issue', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT (v_prior->>'credit_note_id')::uuid, v_prior->>'credit_number', (v_prior->>'amount')::numeric, true;
    RETURN;
  END IF;
  IF p_restock_condition IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.invoices i JOIN public.orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
       WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND o.status NOT IN ('shipped', 'delivered', 'return_rto')) THEN
    RAISE EXCEPTION 'goods have not been dispatched; issue the credit note without restock' USING ERRCODE = 'OM043', DETAIL = 'order_state';
  END IF;

  SELECT i.* INTO v_i FROM public.invoices i
  WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND i.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  IF v_i.source <> 'erp' OR v_i.invoice_type <> 'tax_invoice' OR v_i.status NOT IN ('issued', 'partially_paid', 'paid') THEN
    RAISE EXCEPTION 'credit notes need a live tax invoice' USING ERRCODE = 'OM043', DETAIL = 'invoice_state';
  END IF;
  v_minor := app.currency_minor_units(v_i.currency);
  v_number := app.doc_next_number(v_tenant, 'credit_note');

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    SELECT ii.* INTO v_item FROM public.invoice_items ii
    WHERE ii.tenant_id = v_tenant AND ii.invoice_id = v_i.id AND ii.id = nullif(v_line->>'invoice_item_id', '')::uuid
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invoice line not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_item_id';
    END IF;
    IF v_item.id = ANY (v_seen) THEN
      RAISE EXCEPTION 'duplicate line' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    v_seen := v_seen || v_item.id;
    v_qty := app.json_decimal(v_line->'quantity', 'quantity');
    IF v_qty <= 0 OR v_qty > v_item.quantity - v_item.credited_qty THEN
      RAISE EXCEPTION 'credit exceeds invoiced quantity' USING ERRCODE = '22023', DETAIL = 'quantity';
    END IF;
    SELECT coalesce(sum(c.taxable_value), 0), coalesce(sum(c.tax_amount), 0) INTO v_prev_taxable, v_prev_tax
    FROM public.credit_note_items c JOIN public.credit_notes n ON n.id = c.credit_note_id AND n.tenant_id = c.tenant_id
    WHERE c.tenant_id = v_tenant AND c.invoice_item_id = v_item.id AND n.status = 'issued';
    IF v_qty = v_item.quantity - v_item.credited_qty THEN
      v_taxable := v_item.taxable_value - v_prev_taxable;
      v_tax := v_item.tax_amount - v_prev_tax;
    ELSE
      -- Round the gross share once, then the tax: taxable is the remainder, so a tax-inclusive
      -- line never credits more than the price of the units returned.
      v_tax := pg_catalog.round(v_item.tax_amount * v_qty / v_item.quantity, v_minor);
      v_taxable := pg_catalog.round((v_item.taxable_value + v_item.tax_amount) * v_qty / v_item.quantity, v_minor) - v_tax;
    END IF;
    -- Components follow the line proportionally; the last one absorbs the rounding remainder.
    SELECT coalesce(jsonb_agg(jsonb_build_object('code', x.code, 'rate', x.rate,
             'amount', CASE WHEN x.rn = x.cnt THEN v_tax - coalesce(x.before_sum, 0) ELSE x.amt END) ORDER BY x.rn), '[]'::jsonb)
      INTO v_comps
    FROM (
      SELECT c->>'code' AS code, (c->>'rate')::numeric AS rate,
             CASE WHEN v_item.tax_amount = 0 THEN 0
                  ELSE pg_catalog.round((c->>'amount')::numeric * v_tax / v_item.tax_amount, v_minor) END AS amt,
             sum(CASE WHEN v_item.tax_amount = 0 THEN 0
                      ELSE pg_catalog.round((c->>'amount')::numeric * v_tax / v_item.tax_amount, v_minor) END)
               OVER (ORDER BY ord ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before_sum,
             ord AS rn, count(*) OVER () AS cnt
      FROM jsonb_array_elements(v_item.tax_components) WITH ORDINALITY AS t(c, ord)
    ) x;

    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'invoice_item_id', v_item.id, 'quantity', v_qty, 'taxable_value', v_taxable, 'tax_amount', v_tax,
      'tax_components', v_comps));
    UPDATE public.invoice_items ii SET credited_qty = ii.credited_qty + v_qty WHERE ii.id = v_item.id;
    v_sub := v_sub + v_taxable;
    v_tax_total := v_tax_total + v_tax;
    v_cn_lines := v_cn_lines || jsonb_build_array(jsonb_build_object('taxable_value', v_taxable, 'tax_components', v_comps));
    IF p_restock_condition IS NOT NULL AND v_item.order_item_id IS NOT NULL THEN
      v_restock := v_restock || jsonb_build_object(v_item.order_item_id::text, v_qty);
    END IF;
  END LOOP;

  IF v_sub + v_tax_total <= 0 THEN
    RAISE EXCEPTION 'credit amount must be positive' USING ERRCODE = 'OM047', DETAIL = 'amount';
  END IF;
  IF v_i.amount_credited + v_sub + v_tax_total > v_i.grand_total THEN
    RAISE EXCEPTION 'credit exceeds invoice total' USING ERRCODE = 'OM047', DETAIL = 'amount';
  END IF;
  -- Header is written once the lines are known (amount > 0 is a table invariant).
  INSERT INTO public.credit_notes (
    tenant_id, invoice_id, order_id, credit_number, amount, reason, status, source, currency, subtotal, tax_total,
    base_currency, exchange_rate, base_amount, tax_breakdown, restocked, restock_condition, created_by
  ) VALUES (
    v_tenant, v_i.id, v_i.order_id, v_number, v_sub + v_tax_total, pg_catalog.btrim(p_reason), 'issued', 'erp',
    v_i.currency, v_sub, v_tax_total, v_i.base_currency, v_i.exchange_rate,
    CASE WHEN v_i.exchange_rate IS NULL THEN NULL
         ELSE pg_catalog.round((v_sub + v_tax_total) * v_i.exchange_rate, app.currency_minor_units(v_i.base_currency)) END,
    app.doc_tax_breakdown(v_cn_lines), p_restock_condition IS NOT NULL, p_restock_condition, app.current_app_user_id()
  ) RETURNING id INTO v_note;
  INSERT INTO public.credit_note_items (tenant_id, credit_note_id, invoice_item_id, quantity, taxable_value, tax_amount,
                                        line_total, tax_components)
  SELECT v_tenant, v_note, (x->>'invoice_item_id')::uuid, (x->>'quantity')::numeric, (x->>'taxable_value')::numeric,
         (x->>'tax_amount')::numeric, (x->>'taxable_value')::numeric + (x->>'tax_amount')::numeric, x->'tax_components'
  FROM jsonb_array_elements(v_items) x;
  UPDATE public.invoices i SET amount_credited = i.amount_credited + v_sub + v_tax_total WHERE i.id = v_i.id;

  IF p_restock_condition IS NOT NULL AND v_restock <> '{}'::jsonb THEN
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'credit_note_return', p_idempotency_key || ':stk',
      jsonb_build_object('credit_note_id', v_note), p_reason, NULL);
    SELECT * INTO v_apply FROM app.order_stock_apply(v_tenant, v_i.order_id, 'return', v_op.op_id, p_idempotency_key || ':stk', 0,
      false, CASE WHEN p_restock_condition = 'damaged' THEN 'damaged'::public.stock_bucket ELSE 'available'::public.stock_bucket END,
      v_restock);
  END IF;

  PERFORM app.doc_commit(v_tenant, 'credit_note_issue', p_idempotency_key, v_request, jsonb_build_object(
    'credit_note_id', v_note, 'credit_number', v_number, 'amount', v_sub + v_tax_total));
  RETURN QUERY SELECT v_note, v_number, v_sub + v_tax_total, false;
END;
$$;

-- Payment receipt (partial payments). A repeated external payment id (webhook retry) replays.
CREATE OR REPLACE FUNCTION app.rpc_payment_record(
  p_invoice_id uuid, p_method text, p_amount numeric, p_reference text, p_external_payment_id text, p_idempotency_key text
)
RETURNS TABLE (payment_id uuid, receipt_number text, invoice_status text, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('invoice_id', p_invoice_id, 'method', p_method, 'amount', p_amount::text,
                                        'reference', p_reference, 'external', p_external_payment_id);
  v_prior jsonb;
  v_i record;
  v_existing record;
  v_receipt text;
  v_id uuid;
  v_status text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_method IS NULL OR p_method NOT IN ('cash', 'upi', 'card', 'bank_transfer', 'cheque', 'other') THEN
    RAISE EXCEPTION 'invalid payment method' USING ERRCODE = 'OM044', DETAIL = 'method';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount >= 10000000000 THEN
    RAISE EXCEPTION 'invalid amount' USING ERRCODE = '22023', DETAIL = 'amount';
  END IF;
  IF p_reference IS NOT NULL AND p_reference !~ '^[[:print:]]{1,80}$' THEN
    RAISE EXCEPTION 'invalid reference' USING ERRCODE = '22023', DETAIL = 'reference';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'payment_record', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT (v_prior->>'payment_id')::uuid, v_prior->>'receipt_number', v_prior->>'invoice_status', true;
    RETURN;
  END IF;
  IF p_external_payment_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('payment_ext:' || v_tenant::text || ':' || p_external_payment_id, 0));
    SELECT p.id, p.receipt_number, p.invoice_id, p.amount INTO v_existing FROM public.payments p
    WHERE p.tenant_id = v_tenant AND p.external_payment_id = p_external_payment_id;
    IF FOUND THEN
      IF v_existing.invoice_id IS DISTINCT FROM p_invoice_id OR v_existing.amount <> p_amount THEN
        RAISE EXCEPTION 'external payment id reused with different parameters' USING ERRCODE = 'OM003';
      END IF;
      RETURN QUERY SELECT v_existing.id, v_existing.receipt_number,
        (SELECT i.status FROM public.invoices i WHERE i.id = v_existing.invoice_id), true;
      RETURN;
    END IF;
  END IF;

  SELECT i.* INTO v_i FROM public.invoices i
  WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND i.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  IF v_i.source <> 'erp' OR v_i.invoice_type <> 'tax_invoice' OR v_i.status NOT IN ('issued', 'partially_paid') THEN
    RAISE EXCEPTION 'invoice does not accept payments' USING ERRCODE = 'OM043', DETAIL = 'invoice_state';
  END IF;
  PERFORM app.assert_money(p_amount, v_i.currency, 'amount');
  IF p_amount > v_i.balance_due THEN
    RAISE EXCEPTION 'payment exceeds balance due' USING ERRCODE = 'OM044', DETAIL = 'overpayment';
  END IF;
  v_receipt := app.doc_next_number(v_tenant, 'receipt');
  INSERT INTO public.payments (
    tenant_id, invoice_id, order_id, b2b_account_id, method, amount, currency, receipt_number, source, reference,
    external_payment_id, base_currency, exchange_rate, base_amount, created_by
  ) VALUES (
    v_tenant, v_i.id, v_i.order_id, v_i.b2b_account_id, p_method, p_amount, v_i.currency, v_receipt,
    CASE WHEN p_external_payment_id IS NULL THEN 'manual' ELSE 'webhook' END, nullif(pg_catalog.btrim(p_reference), ''),
    p_external_payment_id, v_i.base_currency, v_i.exchange_rate,
    CASE WHEN v_i.exchange_rate IS NULL THEN NULL
         ELSE pg_catalog.round(p_amount * v_i.exchange_rate, app.currency_minor_units(v_i.base_currency)) END,
    app.current_app_user_id()
  ) RETURNING id INTO v_id;
  v_status := CASE WHEN v_i.balance_due - p_amount = 0 THEN 'paid' ELSE 'partially_paid' END;
  UPDATE public.invoices i SET amount_paid = i.amount_paid + p_amount, status = v_status WHERE i.id = v_i.id;
  IF v_i.order_id IS NOT NULL THEN
    UPDATE public.orders o SET payment_status = v_status WHERE o.tenant_id = v_tenant AND o.id = v_i.order_id;
  END IF;
  PERFORM app.doc_commit(v_tenant, 'payment_record', p_idempotency_key, v_request, jsonb_build_object(
    'payment_id', v_id, 'receipt_number', v_receipt, 'invoice_status', v_status));
  RETURN QUERY SELECT v_id, v_receipt, v_status, false;
END;
$$;

-- Prefix / padding per series (offline prefixes like POS-BLR-). Numbers already issued stay.
CREATE OR REPLACE FUNCTION app.rpc_document_series_set(p_series_key text, p_prefix text, p_padding integer)
RETURNS TABLE (old_prefix text, old_padding integer)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_old record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin']);
  IF app.document_series_default_prefix(p_series_key) IS NULL THEN
    RAISE EXCEPTION 'unknown document series' USING ERRCODE = '22023', DETAIL = 'series_key';
  END IF;
  IF p_prefix IS NULL OR p_prefix !~ '^[A-Za-z0-9/_-]{1,16}$' THEN
    RAISE EXCEPTION 'invalid prefix' USING ERRCODE = '22023', DETAIL = 'prefix';
  END IF;
  IF p_padding IS NULL OR p_padding NOT BETWEEN 1 AND 12 THEN
    RAISE EXCEPTION 'invalid padding' USING ERRCODE = '22023', DETAIL = 'padding';
  END IF;
  INSERT INTO public.invoice_number_series (tenant_id, series_key, prefix, next_number)
  VALUES (v_tenant, p_series_key, app.document_series_default_prefix(p_series_key), 1)
  ON CONFLICT (tenant_id, series_key) DO NOTHING;
  SELECT s.prefix, s.padding INTO v_old FROM public.invoice_number_series s
  WHERE s.tenant_id = v_tenant AND s.series_key = p_series_key FOR UPDATE;
  IF EXISTS (
       SELECT 1 FROM unnest(ARRAY['sales_order', 'tax_invoice', 'b2b', 'pos', 'proforma', 'delivery_challan',
                                  'credit_note', 'receipt']) AS k(series_key)
       LEFT JOIN public.invoice_number_series s ON s.tenant_id = v_tenant AND s.series_key = k.series_key
       WHERE k.series_key <> p_series_key
         AND coalesce(s.prefix, app.document_series_default_prefix(k.series_key)) = p_prefix) THEN
    RAISE EXCEPTION 'another series already uses this prefix' USING ERRCODE = '23505';
  END IF;
  UPDATE public.invoice_number_series s SET prefix = p_prefix, padding = p_padding
  WHERE s.tenant_id = v_tenant AND s.series_key = p_series_key;
  old_prefix := v_old.prefix;
  old_padding := v_old.padding;
  RETURN NEXT;
END;
$$;

-- ===========================================================================
-- Carry-forward: returns validated against shipped order quantity
-- ===========================================================================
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

  PERFORM app.stock_assert_refs(v_tenant, p_warehouse_id, p_product_id);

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
    IF v_left > 0 THEN
      RAISE EXCEPTION 'return exceeds shipped quantity' USING ERRCODE = 'OM049', DETAIL = 'quantity';
    END IF;
  END IF;

  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, 1, p_warehouse_id, p_product_id,
                             v_bucket, v_qty, 'return', p_reason, p_notes,
                             p_reference_type, p_reference_id, p_channel, NULL);
  RETURN QUERY SELECT v_op.op_id, NULL::uuid, false;
END;
$$;

-- ===========================================================================
-- Carry-forward: transfer receipt with a lost-in-transit quantity
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.rpc_stock_transfer_receive(
  p_transfer_id uuid,
  p_damaged_quantity numeric,
  p_lost_quantity numeric,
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
  v_op record;
  v_t record;
  v_damaged numeric := coalesce(p_damaged_quantity, 0);
  v_lost numeric := coalesce(p_lost_quantity, 0);
  v_good numeric;
  v_leg integer := 1;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF v_damaged < 0 OR v_damaged <> pg_catalog.round(v_damaged, 4) THEN
    RAISE EXCEPTION 'invalid damaged quantity' USING ERRCODE = '22023', DETAIL = 'damaged_quantity';
  END IF;
  IF v_lost < 0 OR v_lost <> pg_catalog.round(v_lost, 4) THEN
    RAISE EXCEPTION 'invalid lost quantity' USING ERRCODE = '22023', DETAIL = 'lost_quantity';
  END IF;
  IF v_lost > 0 AND nullif(pg_catalog.btrim(p_notes), '') IS NULL THEN
    RAISE EXCEPTION 'notes required for a loss' USING ERRCODE = '22023', DETAIL = 'notes';
  END IF;

  SELECT * INTO v_op FROM app.stock_begin_op(
    v_tenant, 'transfer_receive', p_idempotency_key,
    jsonb_build_object('transfer_id', p_transfer_id, 'damaged_quantity', v_damaged::numeric(14, 4)::text,
                       'lost_quantity', v_lost::numeric(14, 4)::text),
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
  IF v_damaged + v_lost > v_t.quantity THEN
    RAISE EXCEPTION 'damaged + lost exceeds transfer' USING ERRCODE = '22023', DETAIL = 'damaged_quantity';
  END IF;
  v_good := v_t.quantity - v_damaged - v_lost;

  PERFORM app.stock_lock_balances(v_tenant, v_t.product_id, ARRAY[v_t.to_warehouse_id]);
  -- The whole dispatched quantity leaves in_transit; lost units are not booked anywhere.
  PERFORM app.stock_post_leg(v_tenant, v_op.op_id, p_idempotency_key, v_leg, v_t.to_warehouse_id, v_t.product_id,
                             'in_transit', -v_t.quantity, 'transfer_receive',
                             CASE WHEN v_lost > 0 THEN pg_catalog.format('lost in transit: %s', v_lost) END, p_notes,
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
    status = 'received', received_quantity = v_good, damaged_quantity = v_damaged, lost_quantity = v_lost,
    received_at = pg_catalog.now(), received_by = app.current_app_user_id(),
    receive_operation_id = v_op.op_id
  WHERE id = v_t.id;
  RETURN QUERY SELECT v_op.op_id, v_t.id, false;
END;
$$;

-- ===========================================================================
-- Sync queue: order / fulfillment / invoice / credit-note jobs (carry-forward from Phase 4)
-- ===========================================================================
ALTER TABLE public.sync_jobs ADD COLUMN order_id uuid;
ALTER TABLE public.sync_jobs
  DROP CONSTRAINT sync_jobs_type_check,
  DROP CONSTRAINT sync_jobs_listing_required;
ALTER TABLE public.sync_jobs
  ADD CONSTRAINT sync_jobs_order_fkey
    FOREIGN KEY (tenant_id, order_id) REFERENCES public.orders (tenant_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT sync_jobs_type_check CHECK (job_type IN (
    'connection_test', 'listing_publish', 'listing_update', 'listing_deactivate', 'inventory_push',
    'order_fetch', 'fulfillment_update', 'invoice_fetch', 'credit_note_fetch')),
  ADD CONSTRAINT sync_jobs_listing_required CHECK (
    (job_type IN ('listing_publish', 'listing_update', 'listing_deactivate', 'inventory_push')) = (listing_id IS NOT NULL)),
  ADD CONSTRAINT sync_jobs_order_required CHECK (
    CASE job_type
      WHEN 'fulfillment_update' THEN order_id IS NOT NULL
      WHEN 'invoice_fetch' THEN order_id IS NOT NULL
      WHEN 'credit_note_fetch' THEN true
      ELSE order_id IS NULL END);
CREATE INDEX sync_jobs_tenant_order_idx ON public.sync_jobs (tenant_id, order_id, created_at DESC) WHERE order_id IS NOT NULL;
-- One in-flight job per order + type, and one in-flight connection-wide fetch per type.
CREATE UNIQUE INDEX sync_jobs_order_inflight_key ON public.sync_jobs (tenant_id, order_id, job_type)
  WHERE order_id IS NOT NULL AND status IN ('queued', 'running');
CREATE UNIQUE INDEX sync_jobs_fetch_inflight_key ON public.sync_jobs (tenant_id, channel_connection_id, job_type)
  WHERE order_id IS NULL AND job_type IN ('order_fetch', 'credit_note_fetch') AND status IN ('queued', 'running');

-- Incremental order polling (Flipkart polling fallback / Amazon Orders API LastUpdatedAfter).
ALTER TABLE public.channel_connections
  ADD COLUMN orders_cursor text,
  ADD COLUMN orders_synced_at timestamptz,
  ADD COLUMN orders_polled_at timestamptz,
  ADD COLUMN orders_failed_polls smallint NOT NULL DEFAULT 0;
ALTER TABLE public.channel_connections
  ADD CONSTRAINT channel_connections_orders_cursor_check CHECK (
    orders_cursor IS NULL OR (orders_cursor ~ '^[[:print:]]+$' AND char_length(orders_cursor) <= 500));

-- Internal enqueue for order-scoped jobs. Never raises for an inactive connection: the order flow
-- must not fail because a marketplace is disconnected (returns NULL instead).
CREATE OR REPLACE FUNCTION app.sync_enqueue_order_job(
  p_tenant uuid, p_connection uuid, p_order uuid, p_job_type text, p_key text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_conn record;
  v_id uuid;
BEGIN
  IF p_job_type NOT IN ('order_fetch', 'fulfillment_update', 'invoice_fetch', 'credit_note_fetch') THEN
    RAISE EXCEPTION 'invalid job type' USING ERRCODE = '22023', DETAIL = 'job_type';
  END IF;
  SELECT c.status, c.channel INTO v_conn FROM public.channel_connections c
  WHERE c.tenant_id = p_tenant AND c.id = p_connection
  FOR SHARE;
  IF NOT FOUND OR v_conn.status NOT IN ('connected', 'sandbox') OR v_conn.channel = 'pos' THEN
    RETURN NULL;
  END IF;
  SELECT j.id INTO v_id FROM public.sync_jobs j
  WHERE j.tenant_id = p_tenant AND j.job_type = p_job_type AND j.status IN ('queued', 'running')
    AND ((p_order IS NOT NULL AND j.order_id = p_order)
      OR (p_order IS NULL AND j.order_id IS NULL AND j.channel_connection_id = p_connection));
  IF FOUND THEN
    RETURN v_id;
  END IF;
  INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, order_id, job_type, idempotency_key, request, created_by)
  VALUES (p_tenant, p_connection, p_order, p_job_type, p_key,
          pg_catalog.jsonb_build_object('job_type', p_job_type, 'connection_id', p_connection, 'order_id', p_order),
          app.current_app_user_id())
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT j.id INTO v_id FROM public.sync_jobs j WHERE j.tenant_id = p_tenant AND j.idempotency_key = p_key;
  END IF;
  RETURN v_id;
END;
$$;

-- Tenant RPC: connection-level fetch jobs now include order_fetch / credit_note_fetch.
CREATE OR REPLACE FUNCTION app.rpc_sync_enqueue(
  p_job_type text, p_connection_id uuid, p_listing_id uuid, p_idempotency_key text
)
RETURNS TABLE (job_id uuid, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_conn record;
  v_listing record;
  v_existing record;
  v_id uuid;
  v_request jsonb;
  v_conn_level boolean := p_job_type IN ('connection_test', 'order_fetch', 'credit_note_fetch');
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_job_type IS NULL OR p_job_type NOT IN (
    'connection_test', 'listing_publish', 'listing_update', 'listing_deactivate', 'inventory_push',
    'order_fetch', 'credit_note_fetch') THEN
    RAISE EXCEPTION 'invalid job type' USING ERRCODE = '22023', DETAIL = 'job_type';
  END IF;
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$' THEN
    RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023', DETAIL = 'idempotency_key';
  END IF;
  IF v_conn_level <> (p_listing_id IS NULL) THEN
    RAISE EXCEPTION 'listing required for this job type' USING ERRCODE = '22023', DETAIL = 'listing_id';
  END IF;
  v_request := pg_catalog.jsonb_build_object(
    'job_type', p_job_type, 'connection_id', p_connection_id, 'listing_id', p_listing_id);

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('sync_job:' || v_tenant::text || ':' || p_idempotency_key, 0));
  SELECT j.id, j.request INTO v_existing
  FROM public.sync_jobs j WHERE j.tenant_id = v_tenant AND j.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.request IS DISTINCT FROM v_request THEN
      RAISE EXCEPTION 'idempotency key reused with different parameters' USING ERRCODE = 'OM003';
    END IF;
    job_id := v_existing.id;
    replayed := true;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT c.id, c.channel, c.status INTO v_conn
  FROM public.channel_connections c
  WHERE c.id = p_connection_id AND c.tenant_id = v_tenant
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel connection not found' USING ERRCODE = 'OM002', DETAIL = 'channel_connection_id';
  END IF;
  IF v_conn.channel = 'pos' THEN
    RAISE EXCEPTION 'channel does not sync' USING ERRCODE = 'OM030', DETAIL = 'not_syncable';
  END IF;
  IF p_job_type = 'connection_test' THEN
    IF v_conn.status = 'disconnected' THEN
      RAISE EXCEPTION 'channel is disconnected' USING ERRCODE = 'OM030', DETAIL = 'connection_inactive';
    END IF;
  ELSIF v_conn.status NOT IN ('connected', 'sandbox') THEN
    RAISE EXCEPTION 'channel is not connected' USING ERRCODE = 'OM030', DETAIL = 'connection_inactive';
  END IF;

  IF p_job_type IN ('order_fetch', 'credit_note_fetch') THEN
    -- A fetch already in flight covers this request.
    SELECT j.id INTO v_id FROM public.sync_jobs j
    WHERE j.tenant_id = v_tenant AND j.channel_connection_id = p_connection_id AND j.order_id IS NULL
      AND j.job_type = p_job_type AND j.status IN ('queued', 'running');
    IF FOUND THEN
      job_id := v_id;
      replayed := true;
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  IF NOT v_conn_level THEN
    SELECT l.id, l.status, p.deleted_at INTO v_listing
    FROM public.channel_listings l
    JOIN public.products p ON p.id = l.product_id AND p.tenant_id = l.tenant_id
    WHERE l.id = p_listing_id AND l.tenant_id = v_tenant AND l.channel_connection_id = p_connection_id
    FOR UPDATE OF l;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'listing not found' USING ERRCODE = 'OM002', DETAIL = 'listing_id';
    END IF;
    IF v_listing.deleted_at IS NOT NULL AND p_job_type <> 'listing_deactivate' THEN
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
    END IF;

    IF p_job_type = 'inventory_push' THEN
      IF v_listing.status <> 'live' THEN
        RAISE EXCEPTION 'listing is not live' USING ERRCODE = 'OM031', DETAIL = 'listing_state';
      END IF;
      job_id := app.sync_enqueue_inventory(v_tenant, p_listing_id, p_connection_id, 'manual');
      replayed := false;
      RETURN NEXT;
      RETURN;
    END IF;

    IF EXISTS (SELECT 1 FROM public.sync_jobs j
               WHERE j.tenant_id = v_tenant AND j.listing_id = p_listing_id
                 AND j.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate')
                 AND j.status IN ('queued', 'running')) THEN
      RAISE EXCEPTION 'listing has a pending marketplace operation' USING ERRCODE = 'OM031', DETAIL = 'listing_busy';
    END IF;
    IF (p_job_type = 'listing_publish' AND v_listing.status NOT IN ('draft', 'rejected', 'error', 'inactive'))
       OR (p_job_type = 'listing_update' AND v_listing.status <> 'live')
       OR (p_job_type = 'listing_deactivate' AND v_listing.status NOT IN ('live', 'error')) THEN
      RAISE EXCEPTION 'listing state does not allow this operation' USING ERRCODE = 'OM031', DETAIL = 'listing_state';
    END IF;

    UPDATE public.channel_listings l
    SET status = CASE p_job_type
                   WHEN 'listing_publish' THEN 'queued'
                   WHEN 'listing_deactivate' THEN 'deactivating'
                   ELSE l.status END
    WHERE l.id = p_listing_id AND l.tenant_id = v_tenant;
  END IF;

  INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, listing_id, job_type, idempotency_key, request, created_by)
  VALUES (v_tenant, p_connection_id, p_listing_id, p_job_type, p_idempotency_key, v_request, app.current_app_user_id())
  RETURNING id INTO v_id;
  job_id := v_id;
  replayed := false;
  RETURN NEXT;
END;
$$;

-- Tenant RPC: re-request a marketplace document or a fulfilment push for one order.
CREATE OR REPLACE FUNCTION app.rpc_sync_enqueue_order_job(p_job_type text, p_order_id uuid, p_idempotency_key text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_o record;
  v_id uuid;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_job_type IS NULL OR p_job_type NOT IN ('fulfillment_update', 'invoice_fetch', 'credit_note_fetch') THEN
    RAISE EXCEPTION 'invalid job type' USING ERRCODE = '22023', DETAIL = 'job_type';
  END IF;
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$' THEN
    RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023', DETAIL = 'idempotency_key';
  END IF;
  SELECT o.id, o.source, o.status, o.channel_connection_id, o.tracking_number INTO v_o
  FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = p_order_id AND o.deleted_at IS NULL;
  IF NOT FOUND OR v_o.source <> 'marketplace' OR v_o.channel_connection_id IS NULL THEN
    RAISE EXCEPTION 'marketplace order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  IF p_job_type = 'fulfillment_update' AND (v_o.status NOT IN ('shipped', 'delivered') OR v_o.tracking_number IS NULL) THEN
    RAISE EXCEPTION 'order has not shipped with tracking' USING ERRCODE = 'OM040', DETAIL = 'order_state';
  END IF;
  v_id := app.sync_enqueue_order_job(v_tenant, v_o.channel_connection_id, v_o.id, p_job_type, p_idempotency_key);
  IF v_id IS NULL THEN
    RAISE EXCEPTION 'channel is not connected' USING ERRCODE = 'OM030', DETAIL = 'connection_inactive';
  END IF;
  RETURN v_id;
END;
$$;

-- ===========================================================================
-- Marketplace ingestion (ledger_writer; reached only from sync_job_finish under a valid lease)
-- ===========================================================================

-- One marketplace order: create (with reservation / sale) or advance its status.
-- Returns created | updated | unchanged | conflict.
CREATE OR REPLACE FUNCTION app.order_ingest_one(
  p_tenant uuid, p_connection uuid, p_channel text, p_warehouse uuid, p_o jsonb
)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_ext text := pg_catalog.btrim(p_o->>'external_order_id');
  v_status text := p_o->>'status';
  v_ext_status text := pg_catalog.left(nullif(p_o->>'external_status', ''), 60);
  v_currency text := upper(p_o->>'currency');
  v_existing record;
  v_line jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_n integer := 0;
  v_qty numeric; v_price numeric; v_tax numeric; v_total numeric; v_rate numeric;
  v_prod record;
  v_sub numeric := 0; v_tax_total numeric := 0; v_line_sum numeric := 0;
  v_ship numeric; v_disc numeric; v_grand numeric;
  v_id uuid;
  v_payment text := CASE WHEN p_o->>'payment_type' = 'cod' THEN 'cod' ELSE 'prepaid' END;
  v_customer jsonb := coalesce(p_o->'customer', '{}'::jsonb);
  v_op record;
  v_apply record;
  v_short boolean := false;
  v_key text;
BEGIN
  IF v_ext IS NULL OR v_ext !~ '^[[:print:]]{1,120}$' THEN
    RAISE EXCEPTION 'invalid external order id' USING ERRCODE = '22023', DETAIL = 'external_order_id';
  END IF;
  IF v_status IS NULL OR v_status NOT IN ('pending', 'confirmed', 'packed', 'shipped', 'delivered', 'cancelled', 'return_rto') THEN
    RAISE EXCEPTION 'invalid order status' USING ERRCODE = '22023', DETAIL = 'status';
  END IF;

  SELECT o.* INTO v_existing FROM public.orders o
  WHERE o.tenant_id = p_tenant AND o.channel = p_channel AND o.external_order_id = v_ext
  FOR UPDATE;

  IF NOT FOUND THEN
    IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' THEN
      RAISE EXCEPTION 'invalid currency' USING ERRCODE = '22023', DETAIL = 'currency';
    END IF;
    IF jsonb_typeof(p_o->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(p_o->'lines') NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'order lines required' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_o->'lines') LOOP
      v_n := v_n + 1;
      v_qty := app.json_decimal(v_line->'quantity', 'quantity');
      v_price := app.json_decimal(v_line->'unit_price', 'unit_price');
      v_tax := coalesce(app.json_decimal_opt(v_line->'tax_amount', 'tax_amount'), 0);
      v_total := app.json_decimal(v_line->'line_total', 'line_total');
      v_rate := least(greatest(coalesce(app.json_decimal_opt(v_line->'tax_rate', 'tax_rate'), 0), 0), 100);
      IF v_qty IS NULL OR v_qty <= 0 OR v_price IS NULL OR v_total IS NULL OR v_tax > v_total THEN
        RAISE EXCEPTION 'invalid order line' USING ERRCODE = '22023', DETAIL = 'lines';
      END IF;
      -- Mapped SKU -> catalog product (unmapped lines are kept without stock effect).
      SELECT p.id, p.sku, p.name, p.hsn_sac, p.uom INTO v_prod
      FROM public.sku_mappings m
      JOIN public.products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id AND p.deleted_at IS NULL
      WHERE m.tenant_id = p_tenant AND m.channel_connection_id = p_connection
        AND m.external_sku = v_line->>'external_sku';
      v_lines := v_lines || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'line_no', v_n, 'product_id', v_prod.id, 'external_line_id', pg_catalog.left(v_line->>'external_line_id', 120),
        'external_sku', pg_catalog.left(v_line->>'external_sku', 120), 'sku', v_prod.sku,
        'name', pg_catalog.left(coalesce(v_prod.name, nullif(pg_catalog.btrim(v_line->>'name'), ''), v_line->>'external_sku', 'Item'), 300),
        'hsn_sac', CASE WHEN v_prod.hsn_sac ~ '^[0-9]{2,8}$' THEN v_prod.hsn_sac END,
        'uom', CASE WHEN v_prod.uom ~ '^[a-z]{1,10}$' THEN v_prod.uom END,
        'quantity', v_qty, 'unit_price', v_price, 'taxable_value', v_total - v_tax,
        'tax_rate', v_rate, 'tax_amount', v_tax, 'line_total', v_total)));
      v_sub := v_sub + (v_total - v_tax);
      v_tax_total := v_tax_total + v_tax;
      v_line_sum := v_line_sum + v_total;
    END LOOP;
    v_ship := coalesce(app.json_decimal_opt(p_o#>'{totals,shipping_total}', 'shipping_total'), 0);
    v_disc := coalesce(app.json_decimal_opt(p_o#>'{totals,discount_total}', 'discount_total'), 0);
    v_grand := coalesce(app.json_decimal_opt(p_o#>'{totals,grand_total}', 'grand_total'), v_line_sum + v_ship);

    v_id := app.order_insert(p_tenant, jsonb_build_object(
      'channel', p_channel, 'source', 'marketplace', 'external_order_id', v_ext, 'status', v_status,
      'external_status', v_ext_status, 'payment_type', v_payment,
      'payment_status', CASE WHEN v_payment = 'prepaid' THEN 'paid' ELSE 'unpaid' END,
      'warehouse_id', p_warehouse, 'channel_connection_id', p_connection, 'currency', v_currency, 'lenient_fx', true,
      'subtotal', v_sub, 'tax_total', v_tax_total, 'shipping_total', v_ship, 'discount_total', v_disc, 'grand_total', v_grand,
      'customer_name', pg_catalog.left(nullif(pg_catalog.btrim(v_customer->>'name'), ''), 200),
      'shipping_address', CASE WHEN jsonb_typeof(p_o->'shipping_address') = 'object'
                                    AND pg_catalog.char_length((p_o->'shipping_address')::text) <= 1000
                               THEN p_o->'shipping_address' END,
      'placed_at', p_o->>'placed_at', 'sla_due_at', p_o->>'sla_due_at'), v_lines);
    UPDATE public.orders o SET
      shipped_at = CASE WHEN v_status IN ('shipped', 'delivered') THEN pg_catalog.now() END,
      cancelled_at = CASE WHEN v_status = 'cancelled' THEN pg_catalog.now() END
    WHERE o.id = v_id;

    v_key := 'mko:' || pg_catalog.replace(v_id::text, '-', '');
    IF v_status IN ('pending', 'confirmed', 'packed') THEN
      SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_reserve', v_key || ':r', jsonb_build_object('order_id', v_id), NULL, NULL);
      SELECT * INTO v_apply FROM app.order_stock_apply(p_tenant, v_id, 'reserve', v_op.op_id, v_key || ':r', 0, true);
      v_short := v_apply.short;
    ELSIF v_status IN ('shipped', 'delivered') THEN
      BEGIN
        SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_fulfil', v_key || ':f', jsonb_build_object('order_id', v_id), NULL, NULL);
        SELECT * INTO v_apply FROM app.order_stock_apply(p_tenant, v_id, 'fulfil', v_op.op_id, v_key || ':f', 0);
      EXCEPTION WHEN SQLSTATE 'OM001' THEN
        v_short := true;  -- shipped by the marketplace with no stock on record: flag for reconciliation
      END;
    END IF;
    IF v_short THEN
      UPDATE public.orders o SET stock_short = true WHERE o.id = v_id;
    END IF;
    RETURN 'created';
  END IF;

  -- Existing order: forward-only status sync.
  IF v_existing.status = v_status THEN
    UPDATE public.orders o SET external_status = coalesce(v_ext_status, o.external_status)
    WHERE o.id = v_existing.id AND o.external_status IS DISTINCT FROM coalesce(v_ext_status, o.external_status);
    RETURN 'unchanged';
  END IF;
  v_key := 'mko:' || pg_catalog.replace(v_existing.id::text, '-', '');

  IF v_status = 'cancelled' AND v_existing.status IN ('pending', 'confirmed', 'packed') THEN
    SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_release', v_key || ':c', jsonb_build_object('order_id', v_existing.id), 'marketplace cancellation', NULL);
    IF NOT v_op.replayed THEN
      PERFORM app.order_stock_apply(p_tenant, v_existing.id, 'release', v_op.op_id, v_key || ':c', 0);
    END IF;
    UPDATE public.orders o SET status = 'cancelled', cancelled_at = pg_catalog.now(), stock_short = false,
      cancel_reason = 'marketplace cancellation', external_status = coalesce(v_ext_status, o.external_status)
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  ELSIF v_status IN ('confirmed', 'packed') AND v_existing.status IN ('pending', 'confirmed') THEN
    UPDATE public.orders o SET status = v_status, external_status = coalesce(v_ext_status, o.external_status),
      confirmed_at = coalesce(o.confirmed_at, pg_catalog.now()),
      packed_at = CASE WHEN v_status = 'packed' THEN pg_catalog.now() ELSE o.packed_at END
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  ELSIF v_status IN ('shipped', 'delivered') AND v_existing.status IN ('pending', 'confirmed', 'packed') THEN
    BEGIN
      SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_fulfil', v_key || ':f', jsonb_build_object('order_id', v_existing.id), NULL, NULL);
      IF NOT v_op.replayed THEN
        PERFORM app.order_stock_apply(p_tenant, v_existing.id, 'fulfil', v_op.op_id, v_key || ':f', 0);
      END IF;
      v_short := false;
    EXCEPTION WHEN SQLSTATE 'OM001' THEN
      v_short := true;
    END;
    UPDATE public.orders o SET status = v_status, external_status = coalesce(v_ext_status, o.external_status),
      shipped_at = pg_catalog.now(), delivered_at = CASE WHEN v_status = 'delivered' THEN pg_catalog.now() END,
      stock_short = v_short
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  ELSIF v_status = 'delivered' AND v_existing.status = 'shipped' THEN
    UPDATE public.orders o SET status = 'delivered', delivered_at = pg_catalog.now(),
      external_status = coalesce(v_ext_status, o.external_status)
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  ELSIF v_status = 'return_rto' AND v_existing.status IN ('shipped', 'delivered') THEN
    -- No automatic restock: the warehouse inspects the parcel and records rpc_stock_return
    -- against this order (resellable vs damaged).
    UPDATE public.orders o SET status = 'return_rto', returned_at = pg_catalog.now(),
      external_status = coalesce(v_ext_status, o.external_status)
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  END IF;
  -- Backward / unsupported move (e.g. a cancellation after dispatch): keep ours, record theirs.
  UPDATE public.orders o SET external_status = pg_catalog.left(coalesce(v_ext_status, v_status), 60)
  WHERE o.id = v_existing.id;
  RETURN 'conflict';
END;
$$;

-- One marketplace invoice / credit note (PDF already uploaded by the worker under the tenant folder).
CREATE OR REPLACE FUNCTION app.marketplace_document_ingest(
  p_tenant uuid, p_connection uuid, p_channel text, p_order uuid, p_d jsonb
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_kind text := p_d->>'kind';
  v_ext text := pg_catalog.btrim(p_d->>'external_id');
  v_number text := pg_catalog.btrim(coalesce(p_d->>'number', p_d->>'external_id'));
  v_currency text := upper(p_d->>'currency');
  v_path text := nullif(p_d->>'storage_path', '');
  v_sub numeric; v_tax numeric; v_grand numeric;
  v_order uuid := p_order;
  v_invoice uuid;
  v_base text := app.tenant_base_currency(p_tenant);
  v_rate numeric;
  v_minor integer := app.currency_minor_units(app.tenant_base_currency(p_tenant));
  v_issued timestamptz;
  v_inserted boolean;
BEGIN
  IF v_kind IS NULL OR v_kind NOT IN ('invoice', 'credit_note') THEN
    RAISE EXCEPTION 'invalid document kind' USING ERRCODE = '22023', DETAIL = 'kind';
  END IF;
  IF v_ext IS NULL OR v_ext !~ '^[[:print:]]{1,120}$' OR v_number !~ '^[[:print:]]{1,60}$' THEN
    RAISE EXCEPTION 'invalid document id' USING ERRCODE = '22023', DETAIL = 'external_id';
  END IF;
  -- The storage path is produced by the worker as <tenant>/<connection>/<kind>/<file>.pdf.
  IF v_path IS NOT NULL AND (v_path NOT LIKE p_tenant::text || '/' || p_connection::text || '/%'
                             OR v_path ~ '\.\.' OR v_path !~ '\.pdf$' OR pg_catalog.char_length(v_path) > 300) THEN
    RAISE EXCEPTION 'invalid storage path' USING ERRCODE = '22023', DETAIL = 'storage_path';
  END IF;
  v_sub := app.json_decimal_opt(p_d->'subtotal', 'subtotal');
  v_tax := app.json_decimal_opt(p_d->'tax_total', 'tax_total');
  v_grand := app.json_decimal_opt(p_d->'grand_total', 'grand_total');
  v_issued := coalesce(nullif(p_d->>'issued_at', '')::timestamptz, pg_catalog.now());
  IF v_order IS NULL AND nullif(p_d->>'external_order_id', '') IS NOT NULL THEN
    SELECT o.id INTO v_order FROM public.orders o
    WHERE o.tenant_id = p_tenant AND o.channel = p_channel AND o.external_order_id = p_d->>'external_order_id';
  END IF;
  IF v_kind = 'credit_note' THEN
    SELECT i.id INTO v_invoice FROM public.invoices i
    WHERE i.tenant_id = p_tenant AND i.source = 'marketplace' AND i.channel_connection_id = p_connection
      AND i.external_invoice_id = p_d->>'invoice_external_id';
  END IF;
  -- Channels that send a PDF but no amounts (sandbox, PDF-only feeds): copy them from the linked
  -- order (invoice) or marketplace invoice (credit note = full credit).
  IF v_sub IS NULL AND v_tax IS NULL AND v_grand IS NULL THEN
    IF v_kind = 'invoice' AND v_order IS NOT NULL THEN
      SELECT o.subtotal, o.tax_total, o.grand_total, coalesce(v_currency, o.currency::text)
        INTO v_sub, v_tax, v_grand, v_currency
      FROM public.orders o WHERE o.tenant_id = p_tenant AND o.id = v_order;
    ELSIF v_kind = 'credit_note' AND v_invoice IS NOT NULL THEN
      SELECT i.subtotal, i.tax_total, i.grand_total, coalesce(v_currency, i.currency::text)
        INTO v_sub, v_tax, v_grand, v_currency
      FROM public.invoices i WHERE i.tenant_id = p_tenant AND i.id = v_invoice;
    END IF;
  END IF;
  v_sub := coalesce(v_sub, 0);
  v_tax := coalesce(v_tax, 0);
  v_grand := coalesce(v_grand, v_sub + v_tax);
  IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'invalid currency' USING ERRCODE = '22023', DETAIL = 'currency';
  END IF;
  BEGIN
    v_rate := app.fx_rate(p_tenant, v_currency, v_base);
  EXCEPTION WHEN SQLSTATE 'OM045' THEN
    v_rate := NULL;
  END;

  IF v_kind = 'invoice' THEN
    INSERT INTO public.invoices (
      tenant_id, order_id, invoice_number, invoice_type, status, source, channel, channel_connection_id,
      external_invoice_id, currency, base_currency, exchange_rate, subtotal, tax_total, grand_total,
      base_subtotal, base_tax_total, base_grand_total, pdf_storage_path, issued_at
    ) VALUES (
      p_tenant, v_order, v_number, 'tax_invoice', 'issued', 'marketplace', p_channel, p_connection,
      v_ext, v_currency, v_base, v_rate, v_sub, v_tax, v_grand,
      CASE WHEN v_rate IS NOT NULL THEN pg_catalog.round(v_sub * v_rate, v_minor) END,
      CASE WHEN v_rate IS NOT NULL THEN pg_catalog.round(v_tax * v_rate, v_minor) END,
      CASE WHEN v_rate IS NOT NULL THEN pg_catalog.round(v_grand * v_rate, v_minor) END,
      v_path, v_issued
    )
    ON CONFLICT (tenant_id, channel_connection_id, external_invoice_id) WHERE source = 'marketplace'
    DO UPDATE SET pdf_storage_path = coalesce(EXCLUDED.pdf_storage_path, public.invoices.pdf_storage_path),
                  order_id = coalesce(public.invoices.order_id, EXCLUDED.order_id)
    RETURNING (xmax = 0) INTO v_inserted;
  ELSE
    INSERT INTO public.credit_notes (
      tenant_id, invoice_id, order_id, credit_number, amount, reason, status, source, channel_connection_id, external_id,
      currency, subtotal, tax_total, base_currency, exchange_rate, base_amount, pdf_storage_path, issued_at
    ) VALUES (
      p_tenant, v_invoice, v_order, v_number, v_grand, pg_catalog.left(nullif(p_d->>'reason', ''), 300), 'issued',
      'marketplace', p_connection, v_ext, v_currency, v_sub, v_tax, v_base, v_rate,
      CASE WHEN v_rate IS NOT NULL THEN pg_catalog.round(v_grand * v_rate, v_minor) END, v_path, v_issued
    )
    ON CONFLICT (tenant_id, channel_connection_id, external_id) WHERE source = 'marketplace'
    DO UPDATE SET pdf_storage_path = coalesce(EXCLUDED.pdf_storage_path, public.credit_notes.pdf_storage_path)
    RETURNING (xmax = 0) INTO v_inserted;
  END IF;
  RETURN v_inserted;
END;
$$;

-- Entry point from sync_job_finish. Pins the leased job's tenant as request context for the rest of
-- this transaction step (so every tenant-isolation policy and guard applies unchanged), processes each
-- order / document in its own subtransaction and returns counters for the job result + sync log.
CREATE OR REPLACE FUNCTION app.order_apply_sync_result(
  p_tenant uuid, p_connection uuid, p_order uuid, p_job_type text, p_outcome jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_conn record;
  v_wh uuid;
  v_item jsonb;
  v_res text;
  v_created integer := 0; v_updated integer := 0; v_unchanged integer := 0; v_conflict integer := 0;
  v_failed integer := 0; v_docs integer := 0;
  v_errors jsonb := '[]'::jsonb;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'worker only' USING ERRCODE = '42501';
  END IF;
  -- Context-less by design: ledger_writer's *_ledger_worker policies (app.sync_runner_scope) apply,
  -- and every statement below is pinned to p_tenant.
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'worker only' USING ERRCODE = '42501';
  END IF;

  SELECT c.id, c.channel, c.stock_warehouse_ids INTO v_conn
  FROM public.channel_connections c WHERE c.tenant_id = p_tenant AND c.id = p_connection;
  v_wh := coalesce(v_conn.stock_warehouse_ids[1],
                   (SELECT w.id FROM public.warehouses w WHERE w.tenant_id = p_tenant ORDER BY w.created_at, w.id LIMIT 1));

  IF p_job_type = 'order_fetch' THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(coalesce(p_outcome->'orders', '[]'::jsonb)) LOOP
      BEGIN
        v_res := app.order_ingest_one(p_tenant, p_connection, v_conn.channel, v_wh, v_item);
        CASE v_res
          WHEN 'created' THEN v_created := v_created + 1;
          WHEN 'updated' THEN v_updated := v_updated + 1;
          WHEN 'conflict' THEN v_conflict := v_conflict + 1;
          ELSE v_unchanged := v_unchanged + 1;
        END CASE;
      EXCEPTION WHEN OTHERS THEN
        v_failed := v_failed + 1;
        IF jsonb_array_length(v_errors) < 20 THEN
          v_errors := v_errors || jsonb_build_array(jsonb_build_object(
            'ref', pg_catalog.left(v_item->>'external_order_id', 120), 'sqlstate', SQLSTATE));
        END IF;
      END;
    END LOOP;
  ELSIF p_job_type = 'fulfillment_update' THEN
    UPDATE public.orders o
    SET external_status = coalesce(pg_catalog.left(nullif(p_outcome->>'external_status', ''), 60), o.external_status)
    WHERE o.tenant_id = p_tenant AND o.id = p_order;
  ELSIF p_job_type IN ('invoice_fetch', 'credit_note_fetch') THEN
    FOR v_item IN SELECT * FROM jsonb_array_elements(coalesce(p_outcome->'documents', '[]'::jsonb)) LOOP
      BEGIN
        IF app.marketplace_document_ingest(p_tenant, p_connection, v_conn.channel, p_order, v_item) THEN
          v_docs := v_docs + 1;
        ELSE
          v_unchanged := v_unchanged + 1;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        v_failed := v_failed + 1;
        IF jsonb_array_length(v_errors) < 20 THEN
          v_errors := v_errors || jsonb_build_array(jsonb_build_object(
            'ref', pg_catalog.left(v_item->>'external_id', 120), 'sqlstate', SQLSTATE));
        END IF;
      END;
    END LOOP;
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'created', nullif(v_created, 0), 'updated', nullif(v_updated, 0), 'unchanged', nullif(v_unchanged, 0),
    'conflicts', nullif(v_conflict, 0), 'documents', nullif(v_docs, 0), 'failed', nullif(v_failed, 0),
    'errors', CASE WHEN jsonb_array_length(v_errors) > 0 THEN v_errors END));
END;
$$;

-- ===========================================================================
-- Worker functions: order context + result application
-- ===========================================================================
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
        SELECT pg_catalog.jsonb_build_object('kind', 'bundle', 'components', coalesce(pg_catalog.jsonb_agg(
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

CREATE OR REPLACE FUNCTION app.sync_job_finish(p_job_id uuid, p_lease uuid, p_outcome jsonb)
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
  v_message text := left(nullif(p_outcome->>'error_message', ''), 500);
  v_external text := nullif(p_outcome->>'external_listing_id', '');
  v_errors jsonb := coalesce(p_outcome->'validation_errors', '[]'::jsonb);
  v_pushed integer := nullif(p_outcome->>'pushed_qty', '')::integer;
  v_duration integer := nullif(p_outcome->>'duration_ms', '')::integer;
  v_http integer := nullif(p_outcome->>'http_status', '')::integer;
  v_log jsonb := coalesce(p_outcome->'log_payload', '{}'::jsonb);
  v_cursor text := nullif(p_outcome->>'next_cursor', '');
  v_summary jsonb := NULL;
  v_status text;
  v_log_status text;
  v_delay numeric;
  v_sandbox boolean;
BEGIN
  IF jsonb_typeof(p_outcome) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'outcome must be an object' USING ERRCODE = '22023';
  END IF;
  IF v_code IS NOT NULL AND v_code !~ '^[a-z0-9_]{1,60}$' THEN
    v_code := 'adapter_error';
  END IF;
  IF v_external IS NOT NULL AND v_external !~ '^[[:print:]]{1,120}$' THEN
    RAISE EXCEPTION 'invalid external listing id' USING ERRCODE = '22023', DETAIL = 'external_listing_id';
  END IF;
  IF jsonb_typeof(v_errors) <> 'array' OR pg_catalog.jsonb_array_length(v_errors) > 50 THEN
    v_errors := '[]'::jsonb;
  END IF;
  IF jsonb_typeof(v_log) <> 'object' THEN
    v_log := '{}'::jsonb;
  END IF;
  IF v_pushed IS NOT NULL AND v_pushed < 0 THEN
    RAISE EXCEPTION 'pushed quantity cannot be negative' USING ERRCODE = '22023', DETAIL = 'pushed_qty';
  END IF;
  IF v_cursor IS NOT NULL AND (v_cursor !~ '^[[:print:]]+$' OR pg_catalog.char_length(v_cursor) > 500) THEN
    RAISE EXCEPTION 'invalid cursor' USING ERRCODE = '22023', DETAIL = 'next_cursor';
  END IF;
  -- Oversized pages are a contract violation (adapters page at <= 50 orders / 50 documents).
  IF v_ok AND (
       (jsonb_typeof(p_outcome->'orders') = 'array' AND pg_catalog.jsonb_array_length(p_outcome->'orders') > 100)
    OR (jsonb_typeof(p_outcome->'documents') = 'array' AND pg_catalog.jsonb_array_length(p_outcome->'documents') > 100)) THEN
    v_ok := false;
    v_retryable := false;
    v_code := 'payload_too_large';
    v_message := 'adapter returned more than 100 items in one page';
  END IF;
  SELECT c.sandbox INTO v_sandbox FROM public.channel_connections c
  WHERE c.id = v_job.channel_connection_id AND c.tenant_id = v_job.tenant_id;

  IF v_ok THEN
    v_status := 'succeeded';
    v_log_status := CASE WHEN p_outcome->>'skipped' = 'true' THEN 'skipped' ELSE 'success' END;

    IF v_job.job_type IN ('order_fetch', 'fulfillment_update', 'invoice_fetch', 'credit_note_fetch') THEN
      v_summary := app.order_apply_sync_result(v_job.tenant_id, v_job.channel_connection_id, v_job.order_id,
                                               v_job.job_type, p_outcome);
      v_log := v_log || pg_catalog.jsonb_build_object('ingest', v_summary);
    END IF;

    UPDATE public.sync_jobs
    SET status = v_status, completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
        last_error_code = NULL, last_error = NULL,
        result = pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
          'external_listing_id', v_external, 'pushed_qty', v_pushed, 'ingest', v_summary))
    WHERE id = v_job.id;

    IF v_job.job_type = 'connection_test' THEN
      UPDATE public.channel_connections
      SET status = CASE WHEN v_sandbox THEN 'sandbox' ELSE 'connected' END,
          last_sync_at = pg_catalog.now(), last_error_code = NULL, last_error_at = NULL
      WHERE id = v_job.channel_connection_id AND tenant_id = v_job.tenant_id AND status <> 'disconnected';
    ELSIF v_job.job_type = 'order_fetch' THEN
      -- An order that failed to ingest is fetched again (ingest is idempotent). After 5 polls the
      -- cursor moves on; the failed references stay in sync_logs.
      UPDATE public.channel_connections c
      SET last_sync_at = pg_catalog.now(),
          orders_polled_at = pg_catalog.now(),
          orders_synced_at = CASE WHEN x.retry THEN c.orders_synced_at ELSE pg_catalog.now() END,
          orders_cursor = CASE WHEN x.retry THEN c.orders_cursor ELSE coalesce(v_cursor, c.orders_cursor) END,
          orders_failed_polls = CASE WHEN x.retry THEN c.orders_failed_polls + 1 ELSE 0 END
      FROM (SELECT coalesce((v_summary->>'failed')::integer, 0) > 0 AND k.orders_failed_polls < 4 AS retry
            FROM public.channel_connections k
            WHERE k.id = v_job.channel_connection_id AND k.tenant_id = v_job.tenant_id) x
      WHERE c.id = v_job.channel_connection_id AND c.tenant_id = v_job.tenant_id;
    ELSE
      UPDATE public.channel_connections
      SET last_sync_at = pg_catalog.now()
      WHERE id = v_job.channel_connection_id AND tenant_id = v_job.tenant_id;
    END IF;

    IF v_job.job_type IN ('listing_publish', 'listing_update') THEN
      UPDATE public.channel_listings
      SET status = 'live', external_listing_id = coalesce(v_external, external_listing_id),
          validation_errors = '[]'::jsonb, last_published_at = pg_catalog.now()
      WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
      UPDATE public.sku_mappings m
      SET external_listing_id = coalesce(m.external_listing_id, v_external)
      FROM public.channel_listings l
      WHERE l.id = v_job.listing_id AND l.tenant_id = v_job.tenant_id
        AND m.id = l.sku_mapping_id AND m.tenant_id = l.tenant_id AND v_external IS NOT NULL;
      PERFORM app.sync_enqueue_inventory(v_job.tenant_id, v_job.listing_id, v_job.channel_connection_id, 'published');
    ELSIF v_job.job_type = 'listing_deactivate' THEN
      UPDATE public.channel_listings SET status = 'inactive'
      WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
    ELSIF v_job.job_type = 'inventory_push' AND v_pushed IS NOT NULL THEN
      UPDATE public.channel_listings
      SET last_pushed_qty = v_pushed, last_inventory_push_at = pg_catalog.now()
      WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
    END IF;
  ELSE
    v_code := coalesce(v_code, 'adapter_error');
    IF v_retryable AND v_job.job_type = 'inventory_push' AND EXISTS (
         SELECT 1 FROM public.sync_jobs o
         WHERE o.tenant_id = v_job.tenant_id AND o.listing_id = v_job.listing_id
           AND o.job_type = 'inventory_push' AND o.status = 'queued' AND o.id <> v_job.id) THEN
      v_status := 'cancelled';
      v_log_status := 'skipped';
      UPDATE public.sync_jobs
      SET status = 'cancelled', completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
          last_error_code = 'superseded', last_error = v_message
      WHERE id = v_job.id;
    ELSIF v_retryable AND v_job.attempts < v_job.max_attempts THEN
      v_status := 'queued';
      v_log_status := 'retry';
      v_delay := least(30 * power(2, greatest(v_job.attempts - 1, 0)), 21600) * (0.9 + random() * 0.2);
      UPDATE public.sync_jobs
      SET status = 'queued', lease_token = NULL, leased_until = NULL,
          run_after = pg_catalog.now() + pg_catalog.make_interval(secs => v_delay::double precision),
          last_error_code = v_code, last_error = v_message
      WHERE id = v_job.id;
    ELSE
      v_status := CASE WHEN v_retryable THEN 'dead' ELSE 'failed' END;
      v_log_status := CASE WHEN v_retryable THEN 'dead' ELSE 'failed' END;
      UPDATE public.sync_jobs
      SET status = v_status, completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
          last_error_code = v_code, last_error = v_message
      WHERE id = v_job.id;

      IF v_job.job_type = 'connection_test' THEN
        UPDATE public.channel_connections
        SET status = 'error', last_error_code = v_code, last_error_at = pg_catalog.now()
        WHERE id = v_job.channel_connection_id AND tenant_id = v_job.tenant_id
          AND status <> 'disconnected' AND NOT sandbox;
      ELSIF v_job.job_type = 'listing_publish' THEN
        UPDATE public.channel_listings
        SET status = CASE WHEN pg_catalog.jsonb_array_length(v_errors) > 0 THEN 'rejected' ELSE 'error' END,
            validation_errors = v_errors
        WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
      ELSIF v_job.job_type IN ('listing_update', 'listing_deactivate') THEN
        UPDATE public.channel_listings
        SET status = 'error', validation_errors = v_errors
        WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
      END IF;
      IF v_code IN ('credentials_invalid', 'credentials_missing', 'live_not_enabled') THEN
        UPDATE public.channel_connections
        SET last_error_code = v_code, last_error_at = pg_catalog.now()
        WHERE id = v_job.channel_connection_id AND tenant_id = v_job.tenant_id;
      END IF;
    END IF;
  END IF;

  INSERT INTO public.sync_logs (
    tenant_id, channel_connection_id, job_id, listing_id, direction, status, event, attempt,
    duration_ms, http_status, error_code, error_message, payload
  ) VALUES (
    v_job.tenant_id, v_job.channel_connection_id, v_job.id, v_job.listing_id,
    CASE WHEN v_job.job_type IN ('order_fetch', 'invoice_fetch', 'credit_note_fetch') THEN 'inbound' ELSE 'outbound' END,
    v_log_status, v_job.job_type, v_job.attempts, v_duration, v_http, CASE WHEN v_ok THEN NULL ELSE v_code END,
    CASE WHEN v_ok THEN NULL ELSE v_message END,
    pg_catalog.jsonb_strip_nulls(v_log || pg_catalog.jsonb_build_object('validation_errors',
      CASE WHEN pg_catalog.jsonb_array_length(v_errors) > 0 THEN v_errors END))
  );
  RETURN v_status;
END;
$$;

-- ===========================================================================
-- Carry-forward: soft-deleting a product deactivates its live marketplace listings
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.tg_products_deactivate_listings()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r record;
BEGIN
  IF OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NULL THEN
    RETURN NULL;
  END IF;
  FOR r IN
    SELECT l.id, l.channel_connection_id
    FROM public.channel_listings l
    JOIN public.channel_connections c ON c.id = l.channel_connection_id AND c.tenant_id = l.tenant_id
    WHERE l.tenant_id = NEW.tenant_id AND l.product_id = NEW.id
      AND l.status IN ('live', 'error') AND c.status IN ('connected', 'sandbox')
      AND NOT EXISTS (SELECT 1 FROM public.sync_jobs j
                      WHERE j.tenant_id = l.tenant_id AND j.listing_id = l.id
                        AND j.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate')
                        AND j.status IN ('queued', 'running'))
    ORDER BY l.id
    FOR UPDATE OF l
  LOOP
    UPDATE public.channel_listings SET status = 'deactivating' WHERE id = r.id AND tenant_id = NEW.tenant_id;
    INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, listing_id, job_type, idempotency_key, request, created_by)
    VALUES (NEW.tenant_id, r.channel_connection_id, r.id, 'listing_deactivate',
            'deact:' || pg_catalog.replace(gen_random_uuid()::text, '-', ''),
            pg_catalog.jsonb_build_object('job_type', 'listing_deactivate', 'connection_id', r.channel_connection_id,
                                          'listing_id', r.id, 'reason', 'product_deleted'),
            app.current_app_user_id());
  END LOOP;
  RETURN NULL;
END;
$$;
CREATE TRIGGER products_deactivate_listings
AFTER UPDATE OF deleted_at ON public.products
FOR EACH ROW EXECUTE FUNCTION app.tg_products_deactivate_listings();

-- Polling fallback (marketplace order notifications are not guaranteed): the cron worker asks for
-- order_fetch jobs on every active connection whose last successful poll is older than the interval.
-- Only callable by the sync_worker login with no tenant context; idempotent per time bucket.
CREATE OR REPLACE FUNCTION app.sync_schedule_order_polls(p_limit integer, p_interval_seconds integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_conn record;
  v_bucket bigint;
  v_n integer := 0;
  v_id uuid;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 500 OR p_interval_seconds IS NULL OR p_interval_seconds NOT BETWEEN 60 AND 86400 THEN
    RAISE EXCEPTION 'invalid poll parameters' USING ERRCODE = '22023', DETAIL = 'limit';
  END IF;
  v_bucket := floor(extract(epoch FROM pg_catalog.now()) / p_interval_seconds)::bigint;
  FOR v_conn IN
    SELECT c.tenant_id, c.id FROM public.channel_connections c
    WHERE c.status IN ('connected', 'sandbox') AND c.channel <> 'pos'
      AND coalesce(c.orders_polled_at, c.orders_synced_at, '-infinity'::timestamptz) < pg_catalog.now() - pg_catalog.make_interval(secs => p_interval_seconds)
      AND NOT EXISTS (
        SELECT 1 FROM public.sync_jobs j
        WHERE j.tenant_id = c.tenant_id AND j.channel_connection_id = c.id AND j.order_id IS NULL
          AND j.job_type = 'order_fetch' AND j.status IN ('queued', 'running'))
    ORDER BY coalesce(c.orders_polled_at, c.orders_synced_at) NULLS FIRST, c.id
    LIMIT p_limit
  LOOP
    v_id := app.sync_enqueue_order_job(v_conn.tenant_id, v_conn.id, NULL, 'order_fetch',
                                       'poll:' || pg_catalog.replace(v_conn.id::text, '-', '') || ':' || v_bucket);
    IF v_id IS NOT NULL THEN
      v_n := v_n + 1;
    END IF;
  END LOOP;
  RETURN v_n;
END;
$$;

-- The 4-argument receive is replaced by the lost-quantity version (callers updated in the same release).
DROP FUNCTION app.rpc_stock_transfer_receive(uuid, numeric, text, text);

-- ===========================================================================
-- Ownership: ledger_writer (document + stock RPCs), sync_runner (queue functions)
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO ledger_writer;
ALTER FUNCTION app.product_costs(uuid[]) OWNER TO ledger_writer;
ALTER FUNCTION app.json_decimal(jsonb, text, boolean) OWNER TO ledger_writer;
ALTER FUNCTION app.json_decimal_opt(jsonb, text, boolean) OWNER TO ledger_writer;
ALTER FUNCTION app.assert_money(numeric, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.doc_begin(uuid, text, text, jsonb) OWNER TO ledger_writer;
ALTER FUNCTION app.doc_commit(uuid, text, text, jsonb, jsonb) OWNER TO ledger_writer;
ALTER FUNCTION app.doc_next_number(uuid, text) OWNER TO ledger_writer;
ALTER FUNCTION app.fx_rate(uuid, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.tenant_base_currency(uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.doc_validate_lines(uuid, jsonb, text, boolean, boolean) OWNER TO ledger_writer;
ALTER FUNCTION app.doc_check_totals(jsonb, jsonb, text) OWNER TO ledger_writer;
ALTER FUNCTION app.doc_tax_breakdown(jsonb) OWNER TO ledger_writer;
ALTER FUNCTION app.order_item_components(uuid, uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.order_stock_apply(uuid, uuid, text, uuid, text, integer, boolean, public.stock_bucket, jsonb) OWNER TO ledger_writer;
ALTER FUNCTION app.order_insert(uuid, jsonb, jsonb) OWNER TO ledger_writer;
ALTER FUNCTION app.doc_tax_profile(uuid, uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.b2b_outstanding(uuid, uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.invoice_from_order(uuid, uuid, text, text, text, date, text, numeric) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_order_create(jsonb, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_order_transition(uuid, text, timestamptz, text, text, text, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_pos_session_open(uuid, numeric, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_pos_session_close(uuid, numeric, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_pos_checkout(jsonb, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_invoice_issue(uuid, text, date, boolean, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_invoice_void(uuid, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_credit_note_issue(uuid, jsonb, text, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_payment_record(uuid, text, numeric, text, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_document_series_set(text, text, integer) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_stock_transfer_receive(uuid, numeric, numeric, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.order_ingest_one(uuid, uuid, text, uuid, jsonb) OWNER TO ledger_writer;
ALTER FUNCTION app.marketplace_document_ingest(uuid, uuid, text, uuid, jsonb) OWNER TO ledger_writer;
ALTER FUNCTION app.order_apply_sync_result(uuid, uuid, uuid, text, jsonb) OWNER TO ledger_writer;
-- Calls require_role_locked and reads orders under the caller's tenant, like the other document RPCs.
ALTER FUNCTION app.rpc_sync_enqueue_order_job(text, uuid, text) OWNER TO ledger_writer;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;

GRANT CREATE ON SCHEMA app TO sync_runner;
ALTER FUNCTION app.sync_enqueue_order_job(uuid, uuid, uuid, text, text) OWNER TO sync_runner;
ALTER FUNCTION app.tg_products_deactivate_listings() OWNER TO sync_runner;
ALTER FUNCTION app.sync_schedule_order_polls(integer, integer) OWNER TO sync_runner;
REVOKE CREATE ON SCHEMA app FROM sync_runner;

-- ===========================================================================
-- EXECUTE: internals owner-only; public RPCs app_runtime only
-- ===========================================================================
REVOKE ALL ON FUNCTION
  app.json_decimal(jsonb, text, boolean),
  app.json_decimal_opt(jsonb, text, boolean),
  app.assert_money(numeric, text, text),
  app.doc_begin(uuid, text, text, jsonb),
  app.doc_commit(uuid, text, text, jsonb, jsonb),
  app.doc_next_number(uuid, text),
  app.fx_rate(uuid, text, text),
  app.tenant_base_currency(uuid),
  app.doc_validate_lines(uuid, jsonb, text, boolean, boolean),
  app.doc_check_totals(jsonb, jsonb, text),
  app.doc_tax_breakdown(jsonb),
  app.order_item_components(uuid, uuid),
  app.order_stock_apply(uuid, uuid, text, uuid, text, integer, boolean, public.stock_bucket, jsonb),
  app.order_insert(uuid, jsonb, jsonb),
  app.doc_tax_profile(uuid, uuid),
  app.b2b_outstanding(uuid, uuid),
  app.invoice_from_order(uuid, uuid, text, text, text, date, text, numeric),
  app.order_ingest_one(uuid, uuid, text, uuid, jsonb),
  app.marketplace_document_ingest(uuid, uuid, text, uuid, jsonb),
  app.order_apply_sync_result(uuid, uuid, uuid, text, jsonb),
  app.sync_enqueue_order_job(uuid, uuid, uuid, text, text),
  app.tg_products_deactivate_listings(),
  app.document_series_default_prefix(text)
FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker;
GRANT EXECUTE ON FUNCTION app.order_apply_sync_result(uuid, uuid, uuid, text, jsonb) TO sync_runner;
REVOKE ALL ON FUNCTION app.sync_schedule_order_polls(integer, integer)
  FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login;
GRANT EXECUTE ON FUNCTION app.sync_schedule_order_polls(integer, integer) TO sync_worker;
GRANT EXECUTE ON FUNCTION app.sync_enqueue_order_job(uuid, uuid, uuid, text, text) TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.document_series_default_prefix(text) TO ledger_writer, app_runtime;
GRANT EXECUTE ON FUNCTION app.current_app_user_id(), app.current_role(), app.current_tenant_id(), app.tenant_matches(uuid)
  TO ledger_writer;

REVOKE ALL ON FUNCTION
  app.product_costs(uuid[]),
  app.rpc_order_create(jsonb, text),
  app.rpc_order_transition(uuid, text, timestamptz, text, text, text, text, text),
  app.rpc_pos_session_open(uuid, numeric, text),
  app.rpc_pos_session_close(uuid, numeric, text, text),
  app.rpc_pos_checkout(jsonb, text),
  app.rpc_invoice_issue(uuid, text, date, boolean, text, text),
  app.rpc_invoice_void(uuid, text, text),
  app.rpc_credit_note_issue(uuid, jsonb, text, text, text),
  app.rpc_payment_record(uuid, text, numeric, text, text, text),
  app.rpc_document_series_set(text, text, integer),
  app.rpc_stock_transfer_receive(uuid, numeric, numeric, text, text),
  app.rpc_sync_enqueue_order_job(text, uuid, text)
FROM PUBLIC, anon, authenticated, service_role, app_login, sync_worker;
GRANT EXECUTE ON FUNCTION
  app.product_costs(uuid[]),
  app.rpc_order_create(jsonb, text),
  app.rpc_order_transition(uuid, text, timestamptz, text, text, text, text, text),
  app.rpc_pos_session_open(uuid, numeric, text),
  app.rpc_pos_session_close(uuid, numeric, text, text),
  app.rpc_pos_checkout(jsonb, text),
  app.rpc_invoice_issue(uuid, text, date, boolean, text, text),
  app.rpc_invoice_void(uuid, text, text),
  app.rpc_credit_note_issue(uuid, jsonb, text, text, text),
  app.rpc_payment_record(uuid, text, numeric, text, text, text),
  app.rpc_document_series_set(text, text, integer),
  app.rpc_stock_transfer_receive(uuid, numeric, numeric, text, text),
  app.rpc_sync_enqueue_order_job(text, uuid, text)
TO app_runtime;

-- ===========================================================================
-- ledger_writer table rights (NOLOGIN; reachable only through the definer functions)
-- FOR UPDATE / FOR SHARE need UPDATE on at least one column.
-- ===========================================================================
GRANT SELECT, INSERT, UPDATE ON public.orders, public.order_items, public.invoices, public.invoice_items,
  public.credit_notes, public.credit_note_items, public.invoice_number_series, public.pos_sessions TO ledger_writer;
GRANT SELECT, INSERT ON public.payments, public.document_operations TO ledger_writer;
GRANT SELECT, UPDATE (updated_at) ON public.pos_registers, public.b2b_accounts TO ledger_writer;
GRANT SELECT ON public.exchange_rates, public.tax_profiles, public.sku_mappings, public.plans, public.subscriptions
  TO ledger_writer;
GRANT SELECT (id, name, legal_name, country_code, invoice_footer, base_currency) ON public.tenants TO ledger_writer;
GRANT SELECT (id, tenant_id, channel, status, sandbox, stock_warehouse_ids) ON public.channel_connections TO ledger_writer;
GRANT UPDATE (lost_quantity) ON public.stock_transfers TO ledger_writer;

-- sync_runner: order context for adapters (no customer PII, no money) + polling cursor.
GRANT SELECT (id, tenant_id, external_order_id, status, external_status, carrier, tracking_number, shipped_at,
  source, channel_connection_id) ON public.orders TO sync_runner;
GRANT SELECT (id, tenant_id, order_id, line_no, external_line_id, external_sku, quantity) ON public.order_items TO sync_runner;
GRANT UPDATE (orders_cursor, orders_synced_at, orders_polled_at, orders_failed_polls) ON public.channel_connections TO sync_runner;
GRANT SELECT (orders_polled_at, orders_failed_polls) ON public.channel_connections TO sync_runner;
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['orders', 'order_items'] LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO sync_runner USING (app.sync_runner_scope(tenant_id))',
      tbl || '_sync_runner', tbl);
  END LOOP;
END $$;

-- ===========================================================================
-- RLS for new tables
-- ===========================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['order_items', 'pos_registers', 'pos_sessions', 'credit_note_items', 'document_operations']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))',
      tbl || '_tenant_isolation', tbl);
  END LOOP;
END $$;

-- ===========================================================================
-- app_runtime privileges: documents are written only through the RPCs above
-- ===========================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'orders', 'order_items', 'invoices', 'invoice_items', 'credit_notes', 'credit_note_items', 'payments',
    'document_operations', 'invoice_number_series', 'pos_sessions', 'pos_registers', 'b2b_accounts', 'exchange_rates'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, app_runtime', tbl);
    EXECUTE format('GRANT SELECT ON public.%I TO app_runtime', tbl);
  END LOOP;
END $$;

-- Plain master data written by Server Actions (guards: *_05_guard triggers + restrictive policies).
GRANT INSERT (id, tenant_id, warehouse_id, code, name, is_active) ON public.pos_registers TO app_runtime;
GRANT UPDATE (name, is_active) ON public.pos_registers TO app_runtime;
GRANT INSERT (id, tenant_id, name, legal_name, tax_id, tax_id_type, email, phone, billing_address, shipping_address,
  country_code, place_of_supply, currency, credit_limit, credit_terms, credit_hold, wholesale_tier, tax_exempt, notes)
  ON public.b2b_accounts TO app_runtime;
GRANT UPDATE (name, legal_name, tax_id, tax_id_type, email, phone, billing_address, shipping_address, country_code,
  place_of_supply, currency, credit_limit, credit_terms, credit_hold, wholesale_tier, tax_exempt, notes, deleted_at)
  ON public.b2b_accounts TO app_runtime;
GRANT INSERT (id, tenant_id, base_currency, quote_currency, rate, source) ON public.exchange_rates TO app_runtime;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['pos_registers', 'b2b_accounts', 'exchange_rates'] LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO app_runtime '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
      tbl || '_write_roles_insert', tbl);
  END LOOP;
  FOREACH tbl IN ARRAY ARRAY['pos_registers', 'b2b_accounts'] LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'')) '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
      tbl || '_write_roles_update', tbl);
  END LOOP;
END $$;

-- Tax profiles drive every document: tenant_admin only (onboarding inserts as tenant_provisioner).
CREATE POLICY tax_profiles_admin_insert ON public.tax_profiles AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK ((SELECT app.current_role()) = 'tenant_admin');
CREATE POLICY tax_profiles_admin_update ON public.tax_profiles AS RESTRICTIVE FOR UPDATE TO app_runtime
  USING ((SELECT app.current_role()) = 'tenant_admin') WITH CHECK ((SELECT app.current_role()) = 'tenant_admin');
CREATE POLICY tax_profiles_admin_delete ON public.tax_profiles AS RESTRICTIVE FOR DELETE TO app_runtime
  USING ((SELECT app.current_role()) = 'tenant_admin');

-- ===========================================================================
-- Read scopes (restrictive, on top of tenant isolation)
--   orders / order_items: everyone except sales_rep sees all; sales_rep sees orders they created
--     (POS sales). warehouse_staff sees orders (pick / pack); money columns are stripped by the
--     server DTOs for that role.
--   invoices / payments / credit notes: admin, ops, viewer; sales_rep only documents they created.
--   POS sessions: admin, ops, viewer; sales_rep only sessions they opened.
--   b2b accounts: everyone except warehouse_staff.
--   numbering series + idempotency records: admin, ops.
-- ===========================================================================
CREATE POLICY orders_read_scope ON public.orders AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff', 'viewer')
         OR created_by = (SELECT app.current_app_user_id()));
CREATE POLICY order_items_read_scope ON public.order_items AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'warehouse_staff', 'viewer')
         OR EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = order_items.tenant_id AND o.id = order_items.order_id));
CREATE POLICY invoices_read_scope ON public.invoices AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR ((SELECT app.current_role()) = 'sales_rep' AND created_by = (SELECT app.current_app_user_id())));
CREATE POLICY invoice_items_read_scope ON public.invoice_items AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.tenant_id = invoice_items.tenant_id AND i.id = invoice_items.invoice_id));
CREATE POLICY payments_read_scope ON public.payments AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR ((SELECT app.current_role()) = 'sales_rep' AND created_by = (SELECT app.current_app_user_id())));
CREATE POLICY credit_notes_read_scope ON public.credit_notes AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer'));
CREATE POLICY credit_note_items_read_scope ON public.credit_note_items AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer'));
CREATE POLICY pos_sessions_read_scope ON public.pos_sessions AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR ((SELECT app.current_role()) = 'sales_rep'
             AND (status = 'open' OR opened_by = (SELECT app.current_app_user_id()))));
CREATE POLICY b2b_accounts_read_scope ON public.b2b_accounts AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'sales_rep', 'viewer'));
CREATE POLICY invoice_number_series_read_scope ON public.invoice_number_series AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));
CREATE POLICY document_operations_read_scope ON public.document_operations AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));

-- channel_connections: the polling cursor is readable like the other non-secret columns.
GRANT SELECT (orders_cursor, orders_synced_at) ON public.channel_connections TO app_runtime;

-- ===========================================================================
-- Marketplace ingestion by the queue worker (Phase 4 pattern): app.order_apply_sync_result runs as
-- ledger_writer with NO request context (sync_worker login). app.sync_runner_scope() is true only in
-- that exact situation, so these permissive policies never widen a tenant session (which always has a
-- verified context and is then pinned to its own tenant). The definer functions pin p_tenant in every
-- statement; tg_tenant_guard keeps refusing context-less writes from any other login.
-- ===========================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'channel_connections', 'sku_mappings', 'products', 'product_bundle_items', 'warehouses', 'warehouse_bins',
    'warehouse_product_settings', 'stock_balances', 'stock_ledger', 'stock_operations', 'stock_alerts',
    'orders', 'order_items', 'invoices', 'invoice_items', 'credit_notes', 'credit_note_items',
    'document_operations', 'tax_profiles', 'exchange_rates', 'invoice_number_series', 'subscriptions'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO ledger_writer '
      'USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)))',
      tbl || '_ledger_worker', tbl);
  END LOOP;
END $$;
CREATE POLICY tenants_ledger_worker_select ON public.tenants FOR SELECT TO ledger_writer
  USING ((SELECT app.sync_runner_scope(id)));

-- Entity history: 5A entities for operations managers; orders for warehouse staff (unchanged).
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
      'pos_session', 'exchange_rate', 'quotation', 'crm_lead', 'crm_deal', 'crm_contact', 'shipment', 'notification'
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
  tbl text;
BEGIN
  IF has_column_privilege('app_runtime', 'public.products', 'cost_price', 'SELECT') THEN
    RAISE EXCEPTION 'app_runtime must not read products.cost_price directly';
  END IF;
  FOREACH tbl IN ARRAY ARRAY[
    'orders', 'order_items', 'invoices', 'invoice_items', 'credit_notes', 'credit_note_items', 'payments',
    'document_operations', 'invoice_number_series', 'pos_sessions'
  ]
  LOOP
    IF has_table_privilege('app_runtime', 'public.' || tbl, 'INSERT,UPDATE,DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'app_runtime must not write public.% directly', tbl;
    END IF;
  END LOOP;
  IF has_function_privilege('app_runtime', 'app.order_stock_apply(uuid, uuid, text, uuid, text, integer, boolean, public.stock_bucket, jsonb)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.doc_next_number(uuid, text)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.order_apply_sync_result(uuid, uuid, uuid, text, jsonb)', 'EXECUTE')
     OR has_function_privilege('sync_worker', 'app.order_apply_sync_result(uuid, uuid, uuid, text, jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION '5A internals must not be executable by application roles';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_writer' AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'ledger_writer must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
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
  -- Every operational table carries a non-null tenant_id.
  FOR r IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname IN ('order_items', 'pos_registers', 'pos_sessions', 'credit_note_items',
                                                 'document_operations')
      AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND a.attnotnull)
  LOOP
    RAISE EXCEPTION 'public.% must have tenant_id NOT NULL', r.relname;
  END LOOP;
END $$;
