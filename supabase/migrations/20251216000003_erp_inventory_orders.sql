-- ERP / Inventory / Orders / Invoicing

CREATE TYPE public.stock_bucket AS ENUM ('available', 'reserved', 'damaged', 'in_transit');

CREATE TABLE public.warehouses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  code text NOT NULL,
  name text NOT NULL,
  is_retail_store boolean NOT NULL DEFAULT false,
  address jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

CREATE INDEX warehouses_tenant_id_idx ON public.warehouses (tenant_id, code);

CREATE TRIGGER warehouses_updated_at
BEFORE UPDATE ON public.warehouses
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  sku text NOT NULL,
  name text NOT NULL,
  barcode text,
  variant_of uuid REFERENCES public.products (id),
  is_bundle boolean NOT NULL DEFAULT false,
  uom text NOT NULL DEFAULT 'ea',
  cost_price numeric(14, 4),
  mrp numeric(14, 4),
  selling_price numeric(14, 4),
  weight_kg numeric(12, 4),
  length_cm numeric(12, 4),
  width_cm numeric(12, 4),
  height_cm numeric(12, 4),
  hsn_sac text,
  tax_code text,
  reorder_point integer DEFAULT 0,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, sku)
);

CREATE INDEX products_tenant_sku_idx ON public.products (tenant_id, sku);
CREATE INDEX products_tenant_deleted_idx ON public.products (tenant_id) WHERE deleted_at IS NULL;

CREATE TRIGGER products_updated_at
BEFORE UPDATE ON public.products
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.stock_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL REFERENCES public.warehouses (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.products (id) ON DELETE CASCADE,
  bucket public.stock_bucket NOT NULL DEFAULT 'available',
  quantity_delta numeric(14, 4) NOT NULL,
  balance_after numeric(14, 4) NOT NULL,
  reference_type text,
  reference_id text,
  idempotency_key text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX stock_ledger_tenant_product_idx ON public.stock_ledger (tenant_id, product_id, created_at DESC);
CREATE INDEX stock_ledger_tenant_wh_idx ON public.stock_ledger (tenant_id, warehouse_id, created_at DESC);

CREATE TABLE public.channel_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  channel text NOT NULL,
  region text NOT NULL DEFAULT 'IN',
  credentials_ciphertext bytea,
  sandbox boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'disconnected',
  last_sync_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel, region, sandbox)
);

CREATE INDEX channel_connections_tenant_idx ON public.channel_connections (tenant_id, channel);

CREATE TRIGGER channel_connections_updated_at
BEFORE UPDATE ON public.channel_connections
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.sku_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.products (id) ON DELETE CASCADE,
  channel_connection_id uuid NOT NULL REFERENCES public.channel_connections (id) ON DELETE CASCADE,
  external_sku text NOT NULL,
  external_listing_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel_connection_id, external_sku)
);

CREATE INDEX sku_mappings_tenant_product_idx ON public.sku_mappings (tenant_id, product_id);

CREATE TRIGGER sku_mappings_updated_at
BEFORE UPDATE ON public.sku_mappings
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.sync_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  channel_connection_id uuid REFERENCES public.channel_connections (id) ON DELETE SET NULL,
  direction text NOT NULL,
  status text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX sync_logs_tenant_created_idx ON public.sync_logs (tenant_id, created_at DESC);

CREATE TABLE public.b2b_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  name text NOT NULL,
  tax_id text,
  credit_limit numeric(14, 4),
  credit_terms_days integer,
  billing_address jsonb NOT NULL DEFAULT '{}',
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX b2b_accounts_tenant_name_idx ON public.b2b_accounts (tenant_id, name);

CREATE TRIGGER b2b_accounts_updated_at
BEFORE UPDATE ON public.b2b_accounts
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  channel text NOT NULL,
  external_order_id text,
  status text NOT NULL DEFAULT 'pending',
  payment_status text,
  warehouse_id uuid REFERENCES public.warehouses (id),
  b2b_account_id uuid REFERENCES public.b2b_accounts (id),
  currency char(3) NOT NULL DEFAULT 'INR',
  subtotal numeric(14, 4) NOT NULL DEFAULT 0,
  tax_total numeric(14, 4) NOT NULL DEFAULT 0,
  grand_total numeric(14, 4) NOT NULL DEFAULT 0,
  sla_due_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}',
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, channel, external_order_id)
);

CREATE INDEX orders_tenant_status_idx ON public.orders (tenant_id, status, created_at DESC);

CREATE TRIGGER orders_updated_at
BEFORE UPDATE ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.suppliers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  name text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'INR',
  contact jsonb NOT NULL DEFAULT '{}',
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX suppliers_tenant_name_idx ON public.suppliers (tenant_id, name);

CREATE TRIGGER suppliers_updated_at
BEFORE UPDATE ON public.suppliers
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  supplier_id uuid NOT NULL REFERENCES public.suppliers (id),
  po_number text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  currency char(3) NOT NULL DEFAULT 'INR',
  total numeric(14, 4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, po_number)
);

CREATE INDEX purchase_orders_tenant_status_idx ON public.purchase_orders (tenant_id, status);

CREATE TRIGGER purchase_orders_updated_at
BEFORE UPDATE ON public.purchase_orders
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.invoice_number_series (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  prefix text NOT NULL,
  next_number bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, prefix)
);

CREATE INDEX invoice_number_series_tenant_prefix_idx ON public.invoice_number_series (tenant_id, prefix);

CREATE TRIGGER invoice_number_series_updated_at
BEFORE UPDATE ON public.invoice_number_series
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  order_id uuid REFERENCES public.orders (id),
  invoice_number text NOT NULL,
  invoice_type text NOT NULL DEFAULT 'tax_invoice',
  status text NOT NULL DEFAULT 'draft',
  currency char(3) NOT NULL DEFAULT 'INR',
  subtotal numeric(14, 4) NOT NULL DEFAULT 0,
  tax_total numeric(14, 4) NOT NULL DEFAULT 0,
  grand_total numeric(14, 4) NOT NULL DEFAULT 0,
  pdf_storage_path text,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, invoice_number)
);

CREATE INDEX invoices_tenant_number_idx ON public.invoices (tenant_id, invoice_number);

CREATE TRIGGER invoices_updated_at
BEFORE UPDATE ON public.invoices
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES public.invoices (id) ON DELETE CASCADE,
  product_id uuid REFERENCES public.products (id),
  description text NOT NULL,
  quantity numeric(14, 4) NOT NULL,
  unit_price numeric(14, 4) NOT NULL,
  tax_amount numeric(14, 4) NOT NULL DEFAULT 0,
  line_total numeric(14, 4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX invoice_items_tenant_invoice_idx ON public.invoice_items (tenant_id, invoice_id);

CREATE TABLE public.credit_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  invoice_id uuid REFERENCES public.invoices (id),
  credit_number text NOT NULL,
  amount numeric(14, 4) NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, credit_number)
);

CREATE INDEX credit_notes_tenant_idx ON public.credit_notes (tenant_id, created_at DESC);

CREATE TABLE public.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  invoice_id uuid REFERENCES public.invoices (id),
  order_id uuid REFERENCES public.orders (id),
  method text NOT NULL,
  amount numeric(14, 4) NOT NULL,
  currency char(3) NOT NULL DEFAULT 'INR',
  external_payment_id text,
  idempotency_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX payments_tenant_invoice_idx ON public.payments (tenant_id, invoice_id);