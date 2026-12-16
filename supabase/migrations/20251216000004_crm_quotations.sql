-- CRM / Price Lists / Quotations

CREATE TABLE public.crm_leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'new',
  source text,
  assigned_user_id uuid REFERENCES public.users (id),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX crm_leads_tenant_status_idx ON public.crm_leads (tenant_id, status);

CREATE TRIGGER crm_leads_updated_at
BEFORE UPDATE ON public.crm_leads
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.crm_contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  lead_id uuid REFERENCES public.crm_leads (id) ON DELETE SET NULL,
  email text,
  phone text,
  full_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX crm_contacts_tenant_lead_idx ON public.crm_contacts (tenant_id, lead_id);

CREATE TRIGGER crm_contacts_updated_at
BEFORE UPDATE ON public.crm_contacts
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.crm_deals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  lead_id uuid REFERENCES public.crm_leads (id),
  name text NOT NULL,
  stage text NOT NULL DEFAULT 'qualification',
  amount numeric(14, 4),
  currency char(3) NOT NULL DEFAULT 'INR',
  assigned_user_id uuid REFERENCES public.users (id),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX crm_deals_tenant_stage_idx ON public.crm_deals (tenant_id, stage);

CREATE TRIGGER crm_deals_updated_at
BEFORE UPDATE ON public.crm_deals
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.crm_activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  deal_id uuid REFERENCES public.crm_deals (id) ON DELETE CASCADE,
  lead_id uuid REFERENCES public.crm_leads (id) ON DELETE CASCADE,
  activity_type text NOT NULL,
  notes text,
  due_at timestamptz,
  completed_at timestamptz,
  created_by uuid REFERENCES public.users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX crm_activities_tenant_due_idx ON public.crm_activities (tenant_id, due_at);

CREATE TABLE public.price_lists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  name text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'INR',
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name)
);

CREATE INDEX price_lists_tenant_idx ON public.price_lists (tenant_id, name);

CREATE TRIGGER price_lists_updated_at
BEFORE UPDATE ON public.price_lists
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.price_list_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  price_list_id uuid NOT NULL REFERENCES public.price_lists (id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES public.products (id) ON DELETE CASCADE,
  min_qty numeric(14, 4) NOT NULL DEFAULT 1,
  unit_price numeric(14, 4) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, price_list_id, product_id, min_qty)
);

CREATE INDEX price_list_items_tenant_list_idx ON public.price_list_items (tenant_id, price_list_id);

CREATE TABLE public.quotations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  quote_number text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  deal_id uuid REFERENCES public.crm_deals (id),
  status text NOT NULL DEFAULT 'draft',
  currency char(3) NOT NULL DEFAULT 'INR',
  expires_at timestamptz,
  public_token_hash text,
  buyer_notes text,
  internal_notes text,
  subtotal numeric(14, 4) NOT NULL DEFAULT 0,
  tax_total numeric(14, 4) NOT NULL DEFAULT 0,
  grand_total numeric(14, 4) NOT NULL DEFAULT 0,
  converted_order_id uuid REFERENCES public.orders (id),
  conversion_idempotency_key text,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, quote_number, revision),
  UNIQUE (tenant_id, conversion_idempotency_key)
);

CREATE INDEX quotations_tenant_status_idx ON public.quotations (tenant_id, status);

CREATE TRIGGER quotations_updated_at
BEFORE UPDATE ON public.quotations
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE public.quotation_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  quotation_id uuid NOT NULL REFERENCES public.quotations (id) ON DELETE CASCADE,
  product_id uuid REFERENCES public.products (id),
  description text NOT NULL,
  quantity numeric(14, 4) NOT NULL,
  buyer_unit_price numeric(14, 4) NOT NULL,
  cost_price numeric(14, 4),
  margin_pct numeric(8, 4),
  tax_amount numeric(14, 4) NOT NULL DEFAULT 0,
  line_total numeric(14, 4) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX quotation_items_tenant_quote_idx ON public.quotation_items (tenant_id, quotation_id);

CREATE TABLE public.quotation_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  quotation_id uuid NOT NULL REFERENCES public.quotations (id) ON DELETE CASCADE,
  from_revision integer NOT NULL,
  to_revision integer NOT NULL,
  change_summary text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX quotation_revisions_tenant_quote_idx ON public.quotation_revisions (tenant_id, quotation_id);