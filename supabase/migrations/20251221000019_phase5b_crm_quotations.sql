-- Phase 5B: CRM ownership + sales_rep RLS, price lists, quotations (revisions, margin approval,
-- public links), idempotent quote conversion. 001-018 are released and never edited.
--
-- Trust model
--   * Tenant sessions (app_runtime) read quotations through column grants: cost_price, margin_pct,
--     cost_total and public_token_hash have no SELECT grant. They never write quotation tables:
--     every write goes through ledger_writer definer RPCs that re-check the role (FOR SHARE OF tm).
--   * Public links (/quote/[slug]/[token]) run on the audit_writer login with no tenant context.
--     It may execute exactly two functions (public_quote_get / public_quote_respond). They resolve
--     the SHA-256 token hash, pin ONE tenant for the transaction (app.public_link_tenant) and see
--     only that tenant's rows through app.sync_runner_scope().
--   * Minimum margin is evaluated in the database. Sales reps get ok / below_floor, never a cost.

-- ===========================================================================
-- Scope helpers
-- ===========================================================================

-- Definer-only row scope for context-less sessions. New branch: a public-link transaction on the
-- audit_writer login is limited to the single tenant its token resolved to. The setting alone gives
-- nothing: audit_writer has no table grants, and tenant logins are not members of audit_writer.
CREATE OR REPLACE FUNCTION app.sync_runner_scope(p_tenant uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT p_tenant IS NOT NULL AND (
    p_tenant = (SELECT app.current_tenant_id())
    OR ((SELECT app.current_tenant_id()) IS NULL
        AND (pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER')
             OR (pg_catalog.pg_has_role(session_user, 'audit_writer', 'MEMBER')
                 AND p_tenant::text = nullif(pg_catalog.current_setting('app.public_link_tenant', true), ''))))
  );
$$;

-- 018 guard, unchanged except the context-less branch: it now asks the shared scope helper, so a
-- public-link transaction may write rows of its pinned tenant and nothing else.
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
    -- Only the queue worker (marketplace ingestion) and a pinned public link write without a context.
    IF NOT app.sync_runner_scope(NEW.tenant_id) THEN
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

-- Feature flag (absent = enabled). feature_flags is read-only for tenant sessions.
CREATE FUNCTION app.feature_enabled(p_flag text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT coalesce((SELECT f.enabled FROM public.feature_flags f
                   WHERE f.tenant_id = (SELECT app.current_tenant_id()) AND f.flag_key = p_flag), true);
$$;

CREATE FUNCTION app.tg_feature_gate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user = 'app_runtime' AND NOT app.feature_enabled(TG_ARGV[0]) THEN
    RAISE EXCEPTION 'feature not included in this plan' USING ERRCODE = 'OM054', DETAIL = TG_ARGV[0];
  END IF;
  RETURN NEW;
END;
$$;

-- Assignees must be members of the caller's own workspace.
CREATE FUNCTION app.is_workspace_member(p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tenant_memberships tm
    JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
    WHERE tm.tenant_id = app.current_tenant_id() AND tm.user_id = p_user);
$$;

-- ===========================================================================
-- Price lists
-- ===========================================================================
ALTER TABLE public.price_lists
  ADD COLUMN description text,
  ADD COLUMN is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN created_by uuid REFERENCES public.users (id),
  ADD CONSTRAINT price_lists_name_length CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  ADD CONSTRAINT price_lists_description_length CHECK (description IS NULL OR char_length(description) <= 500),
  ADD CONSTRAINT price_lists_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT price_lists_default_active CHECK (is_active OR NOT is_default);
CREATE UNIQUE INDEX price_lists_one_default_key ON public.price_lists (tenant_id, currency) WHERE is_default;
CREATE INDEX price_list_items_tenant_product_idx ON public.price_list_items (tenant_id, product_id, price_list_id, min_qty DESC);

ALTER TABLE public.b2b_accounts
  ADD COLUMN price_list_id uuid,
  ADD COLUMN assigned_user_id uuid REFERENCES public.users (id),
  ADD CONSTRAINT b2b_accounts_price_list_id_fkey FOREIGN KEY (tenant_id, price_list_id)
    REFERENCES public.price_lists (tenant_id, id);
CREATE INDEX b2b_accounts_tenant_price_list_idx ON public.b2b_accounts (tenant_id, price_list_id) WHERE price_list_id IS NOT NULL;
CREATE INDEX b2b_accounts_tenant_assigned_idx ON public.b2b_accounts (tenant_id, assigned_user_id) WHERE assigned_user_id IS NOT NULL;

-- ===========================================================================
-- CRM tables
-- ===========================================================================
ALTER TABLE public.crm_leads
  ADD COLUMN company_name text,
  ADD COLUMN notes text,
  ADD COLUMN b2b_account_id uuid,
  ADD COLUMN price_list_id uuid,
  ADD COLUMN created_by uuid REFERENCES public.users (id),
  ADD CONSTRAINT crm_leads_b2b_account_id_fkey FOREIGN KEY (tenant_id, b2b_account_id) REFERENCES public.b2b_accounts (tenant_id, id),
  ADD CONSTRAINT crm_leads_price_list_id_fkey FOREIGN KEY (tenant_id, price_list_id) REFERENCES public.price_lists (tenant_id, id),
  ADD CONSTRAINT crm_leads_status_check CHECK (status IN ('new', 'contacted', 'qualified', 'unqualified', 'converted', 'lost')),
  ADD CONSTRAINT crm_leads_text_lengths CHECK (
    char_length(btrim(title)) BETWEEN 1 AND 200 AND char_length(coalesce(company_name, '')) <= 200
    AND char_length(coalesce(source, '')) <= 80 AND char_length(coalesce(notes, '')) <= 4000);
CREATE INDEX crm_leads_tenant_assigned_idx ON public.crm_leads (tenant_id, assigned_user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX crm_leads_tenant_b2b_idx ON public.crm_leads (tenant_id, b2b_account_id) WHERE b2b_account_id IS NOT NULL;

ALTER TABLE public.crm_contacts
  ADD COLUMN b2b_account_id uuid,
  ADD COLUMN job_title text,
  ADD COLUMN is_primary boolean NOT NULL DEFAULT false,
  ADD COLUMN created_by uuid REFERENCES public.users (id),
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT crm_contacts_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT crm_contacts_b2b_account_id_fkey FOREIGN KEY (tenant_id, b2b_account_id) REFERENCES public.b2b_accounts (tenant_id, id),
  ADD CONSTRAINT crm_contacts_text_shape CHECK (
    char_length(btrim(full_name)) BETWEEN 1 AND 200 AND char_length(coalesce(job_title, '')) <= 120
    AND (email IS NULL OR email ~ '^[^@\s]{1,64}@[^@\s]{1,190}$')
    AND (phone IS NULL OR phone ~ '^[0-9+() -]{3,24}$'));
CREATE INDEX crm_contacts_tenant_b2b_idx ON public.crm_contacts (tenant_id, b2b_account_id) WHERE b2b_account_id IS NOT NULL;

ALTER TABLE public.crm_deals
  ADD COLUMN b2b_account_id uuid,
  ADD COLUMN expected_close_date date,
  ADD COLUMN notes text,
  ADD COLUMN lost_reason text,
  ADD COLUMN closed_at timestamptz,
  ADD COLUMN created_by uuid REFERENCES public.users (id),
  ADD CONSTRAINT crm_deals_b2b_account_id_fkey FOREIGN KEY (tenant_id, b2b_account_id) REFERENCES public.b2b_accounts (tenant_id, id),
  ADD CONSTRAINT crm_deals_stage_check CHECK (stage IN ('qualification', 'proposal', 'negotiation', 'won', 'lost')),
  ADD CONSTRAINT crm_deals_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  ADD CONSTRAINT crm_deals_text_lengths CHECK (
    char_length(btrim(name)) BETWEEN 1 AND 200 AND char_length(coalesce(notes, '')) <= 4000
    AND char_length(coalesce(lost_reason, '')) <= 300);
CREATE INDEX crm_deals_tenant_assigned_idx ON public.crm_deals (tenant_id, assigned_user_id, stage) WHERE deleted_at IS NULL;
CREATE INDEX crm_deals_tenant_lead_idx ON public.crm_deals (tenant_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX crm_deals_tenant_b2b_idx ON public.crm_deals (tenant_id, b2b_account_id) WHERE b2b_account_id IS NOT NULL;

ALTER TABLE public.crm_activities
  ADD COLUMN b2b_account_id uuid,
  ADD COLUMN quotation_id uuid,
  ADD COLUMN subject text,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT crm_activities_b2b_account_id_fkey FOREIGN KEY (tenant_id, b2b_account_id) REFERENCES public.b2b_accounts (tenant_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT crm_activities_quotation_id_fkey FOREIGN KEY (tenant_id, quotation_id) REFERENCES public.quotations (tenant_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT crm_activities_type_check CHECK (activity_type IN ('call', 'email', 'meeting', 'whatsapp', 'note', 'task')),
  ADD CONSTRAINT crm_activities_text_lengths CHECK (char_length(coalesce(subject, '')) <= 200 AND char_length(coalesce(notes, '')) <= 4000);
CREATE INDEX crm_activities_tenant_lead_idx ON public.crm_activities (tenant_id, lead_id, created_at DESC) WHERE lead_id IS NOT NULL;
CREATE INDEX crm_activities_tenant_deal_idx ON public.crm_activities (tenant_id, deal_id, created_at DESC) WHERE deal_id IS NOT NULL;
CREATE INDEX crm_activities_tenant_b2b_idx ON public.crm_activities (tenant_id, b2b_account_id, created_at DESC) WHERE b2b_account_id IS NOT NULL;
CREATE INDEX crm_activities_tenant_quote_idx ON public.crm_activities (tenant_id, quotation_id, created_at DESC) WHERE quotation_id IS NOT NULL;
CREATE INDEX crm_activities_tenant_open_idx ON public.crm_activities (tenant_id, due_at) WHERE completed_at IS NULL AND due_at IS NOT NULL;
CREATE TRIGGER crm_activities_updated_at BEFORE UPDATE ON public.crm_activities
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ===========================================================================
-- Quotation settings (min_margin_pct is hidden from everyone but admin / ops)
-- ===========================================================================
CREATE TABLE public.quote_settings (
  tenant_id uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
  min_margin_pct numeric(8, 4) NOT NULL DEFAULT 10,
  validity_days integer NOT NULL DEFAULT 15,
  reserve_on_accept boolean NOT NULL DEFAULT false,
  default_terms text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quote_settings_margin_range CHECK (min_margin_pct BETWEEN 0 AND 95),
  CONSTRAINT quote_settings_validity_range CHECK (validity_days BETWEEN 1 AND 365),
  CONSTRAINT quote_settings_terms_length CHECK (default_terms IS NULL OR char_length(default_terms) <= 4000)
);
CREATE TRIGGER quote_settings_updated_at BEFORE UPDATE ON public.quote_settings
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ===========================================================================
-- Quotations: one row per quote (current revision); quotation_revisions keeps every superseded one
-- ===========================================================================
ALTER TABLE public.quotations
  ADD COLUMN lead_id uuid,
  ADD COLUMN contact_id uuid,
  ADD COLUMN b2b_account_id uuid,
  ADD COLUMN price_list_id uuid,
  ADD COLUMN warehouse_id uuid,
  ADD COLUMN assigned_user_id uuid REFERENCES public.users (id),
  ADD COLUMN created_by uuid REFERENCES public.users (id),
  ADD COLUMN buyer jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN billing_address jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN shipping_address jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN terms text,
  ADD COLUMN tax_profile_id uuid,
  ADD COLUMN tax_regime text,
  ADD COLUMN prices_include_tax boolean NOT NULL DEFAULT false,
  ADD COLUMN place_of_supply text,
  ADD COLUMN reverse_charge boolean NOT NULL DEFAULT false,
  ADD COLUMN discount_total numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN rounding_adjustment numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN base_currency char(3),
  ADD COLUMN exchange_rate numeric(20, 10),
  ADD COLUMN base_grand_total numeric(14, 4),
  ADD COLUMN show_images boolean NOT NULL DEFAULT false,
  ADD COLUMN show_mrp boolean NOT NULL DEFAULT true,
  ADD COLUMN cost_total numeric(14, 4),
  ADD COLUMN margin_pct numeric(8, 4),
  ADD COLUMN margin_status text NOT NULL DEFAULT 'ok',
  ADD COLUMN margin_decision text NOT NULL DEFAULT 'none',
  ADD COLUMN margin_decided_by uuid REFERENCES public.users (id),
  ADD COLUMN margin_decided_at timestamptz,
  ADD COLUMN margin_decision_note text,
  ADD COLUMN requires_margin_approval boolean GENERATED ALWAYS AS (margin_status = 'below_floor' AND margin_decision <> 'approved') STORED,
  ADD COLUMN has_public_link boolean GENERATED ALWAYS AS (public_token_hash IS NOT NULL AND public_token_revoked_at IS NULL) STORED,
  ADD COLUMN sent_at timestamptz,
  ADD COLUMN accepted_at timestamptz,
  ADD COLUMN accepted_by_name text,
  ADD COLUMN accepted_via text,
  ADD COLUMN revision_requested_at timestamptz,
  ADD COLUMN buyer_message text,
  ADD COLUMN reserve_on_accept boolean NOT NULL DEFAULT false,
  ADD COLUMN reservation_state text NOT NULL DEFAULT 'none',
  ADD COLUMN converted_kind text,
  ADD COLUMN converted_invoice_id uuid,
  ADD COLUMN converted_at timestamptz,
  ADD CONSTRAINT quotations_lead_id_fkey FOREIGN KEY (tenant_id, lead_id) REFERENCES public.crm_leads (tenant_id, id),
  ADD CONSTRAINT quotations_contact_id_fkey FOREIGN KEY (tenant_id, contact_id) REFERENCES public.crm_contacts (tenant_id, id),
  ADD CONSTRAINT quotations_b2b_account_id_fkey FOREIGN KEY (tenant_id, b2b_account_id) REFERENCES public.b2b_accounts (tenant_id, id),
  ADD CONSTRAINT quotations_price_list_id_fkey FOREIGN KEY (tenant_id, price_list_id) REFERENCES public.price_lists (tenant_id, id),
  ADD CONSTRAINT quotations_warehouse_id_fkey FOREIGN KEY (tenant_id, warehouse_id) REFERENCES public.warehouses (tenant_id, id),
  ADD CONSTRAINT quotations_tax_profile_id_fkey FOREIGN KEY (tenant_id, tax_profile_id) REFERENCES public.tax_profiles (tenant_id, id),
  ADD CONSTRAINT quotations_converted_invoice_id_fkey FOREIGN KEY (tenant_id, converted_invoice_id) REFERENCES public.invoices (tenant_id, id),
  ADD CONSTRAINT quotations_status_check CHECK (status IN (
    'draft', 'pending_margin_approval', 'approved', 'sent', 'revision_requested', 'accepted', 'converted', 'cancelled')),
  ADD CONSTRAINT quotations_margin_status_check CHECK (margin_status IN ('ok', 'below_floor')),
  ADD CONSTRAINT quotations_margin_decision_check CHECK (margin_decision IN ('none', 'pending', 'approved', 'rejected')),
  ADD CONSTRAINT quotations_accepted_via_check CHECK (accepted_via IS NULL OR accepted_via IN ('public', 'sandbox', 'staff')),
  ADD CONSTRAINT quotations_reservation_check CHECK (reservation_state IN ('none', 'reserved', 'short', 'released', 'consumed')),
  ADD CONSTRAINT quotations_converted_kind_check CHECK (
    converted_kind IS NULL OR converted_kind IN ('sales_order', 'proforma', 'delivery_challan', 'tax_invoice')),
  ADD CONSTRAINT quotations_conversion_shape CHECK (
    (status = 'converted') = (converted_order_id IS NOT NULL) AND (converted_order_id IS NULL) = (converted_kind IS NULL)),
  ADD CONSTRAINT quotations_token_hash_format CHECK (public_token_hash IS NULL OR public_token_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT quotations_number_format CHECK (quote_number ~ '^[A-Za-z0-9/_-]{1,40}$'),
  ADD CONSTRAINT quotations_currency_format CHECK (currency ~ '^[A-Z]{3}$' AND (base_currency IS NULL OR base_currency ~ '^[A-Z]{3}$')),
  ADD CONSTRAINT quotations_fx_shape CHECK (
    (exchange_rate IS NULL OR exchange_rate > 0) AND (exchange_rate IS NULL) = (base_grand_total IS NULL)),
  ADD CONSTRAINT quotations_grand_total_math CHECK (grand_total = subtotal + tax_total + rounding_adjustment),
  ADD CONSTRAINT quotations_extra_amounts CHECK (discount_total >= 0 AND abs(rounding_adjustment) < 1),
  ADD CONSTRAINT quotations_json_shape CHECK (
    jsonb_typeof(buyer) = 'object' AND char_length(buyer::text) <= 1500
    AND jsonb_typeof(billing_address) = 'object' AND char_length(billing_address::text) <= 1000
    AND jsonb_typeof(shipping_address) = 'object' AND char_length(shipping_address::text) <= 1000),
  ADD CONSTRAINT quotations_text_lengths CHECK (
    char_length(coalesce(terms, '')) <= 4000 AND char_length(coalesce(buyer_notes, '')) <= 2000
    AND char_length(coalesce(internal_notes, '')) <= 4000 AND char_length(coalesce(buyer_message, '')) <= 2000
    AND char_length(coalesce(accepted_by_name, '')) <= 120 AND char_length(coalesce(margin_decision_note, '')) <= 500);
CREATE UNIQUE INDEX quotations_tenant_number_key ON public.quotations (tenant_id, quote_number);
CREATE INDEX quotations_tenant_created_live_idx ON public.quotations (tenant_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX quotations_tenant_assigned_idx ON public.quotations (tenant_id, assigned_user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX quotations_tenant_deal_idx ON public.quotations (tenant_id, deal_id) WHERE deal_id IS NOT NULL;
CREATE INDEX quotations_tenant_lead_idx ON public.quotations (tenant_id, lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX quotations_tenant_b2b_idx ON public.quotations (tenant_id, b2b_account_id) WHERE b2b_account_id IS NOT NULL;
CREATE INDEX quotations_tenant_expiry_idx ON public.quotations (tenant_id, expires_at) WHERE status = 'sent' AND deleted_at IS NULL;

ALTER TABLE public.quotation_items
  ADD COLUMN line_no integer NOT NULL DEFAULT 1,
  ADD COLUMN sku text,
  ADD COLUMN hsn_sac text,
  ADD COLUMN uom text NOT NULL DEFAULT 'ea',
  ADD COLUMN mrp numeric(14, 4),
  ADD COLUMN list_unit_price numeric(14, 4),
  ADD COLUMN price_source text NOT NULL DEFAULT 'override',
  ADD COLUMN discount numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN taxable_value numeric(14, 4) NOT NULL DEFAULT 0,
  ADD COLUMN tax_rate numeric(7, 4) NOT NULL DEFAULT 0,
  ADD COLUMN tax_components jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT quotation_items_line_unique UNIQUE (tenant_id, quotation_id, line_no),
  ADD CONSTRAINT quotation_items_price_source_check CHECK (price_source IN ('price_list', 'catalog', 'override')),
  ADD CONSTRAINT quotation_items_extra_nonneg CHECK (
    discount >= 0 AND taxable_value >= 0 AND tax_rate BETWEEN 0 AND 100 AND coalesce(mrp, 0) >= 0 AND coalesce(list_unit_price, 0) >= 0),
  ADD CONSTRAINT quotation_items_total_math CHECK (line_total = taxable_value + tax_amount),
  ADD CONSTRAINT quotation_items_components_shape CHECK (jsonb_typeof(tax_components) = 'array');
CREATE INDEX quotation_items_tenant_product_idx ON public.quotation_items (tenant_id, product_id) WHERE product_id IS NOT NULL;

-- Superseded revisions: append-only, buyer-safe snapshot (no cost / margin / internal notes).
ALTER TABLE public.quotation_revisions
  ADD COLUMN snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN created_by uuid REFERENCES public.users (id),
  ADD CONSTRAINT quotation_revisions_step CHECK (to_revision = from_revision + 1),
  ADD CONSTRAINT quotation_revisions_once UNIQUE (tenant_id, quotation_id, to_revision),
  ADD CONSTRAINT quotation_revisions_summary_length CHECK (change_summary IS NULL OR char_length(change_summary) <= 500),
  ADD CONSTRAINT quotation_revisions_no_internal CHECK (
    jsonb_typeof(snapshot) = 'object'
    AND NOT jsonb_path_exists(snapshot, '$.**.cost_price') AND NOT jsonb_path_exists(snapshot, '$.**.margin_pct')
    AND NOT jsonb_path_exists(snapshot, '$.**.internal_notes'));
CREATE FUNCTION app.tg_quotation_revisions_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'quotation revisions are append-only' USING ERRCODE = '42501';
END;
$$;
CREATE TRIGGER quotation_revisions_immutable BEFORE UPDATE OR DELETE ON public.quotation_revisions
  FOR EACH ROW EXECUTE FUNCTION app.tg_quotation_revisions_immutable();
CREATE TRIGGER quotation_revisions_no_truncate BEFORE TRUNCATE ON public.quotation_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION app.tg_quotation_revisions_immutable();

-- Quote reservations live in the immutable ledger (reference_type = 'quotation'); no second store.
ALTER TABLE public.stock_operations DROP CONSTRAINT stock_operations_type_check;
ALTER TABLE public.stock_operations
  ADD CONSTRAINT stock_operations_type_check CHECK (op_type IN (
    'adjustment', 'bucket_move', 'transfer_dispatch', 'transfer_receive', 'transfer_cancel', 'return',
    'order_reserve', 'order_release', 'order_fulfil', 'order_return', 'order_unfulfil', 'pos_sale',
    'credit_note_return', 'quote_reserve', 'quote_release'));
CREATE INDEX stock_ledger_tenant_quote_idx ON public.stock_ledger (tenant_id, reference_id) WHERE reference_type = 'quotation';

-- ===========================================================================
-- Guards: foreign-tenant references and roles are refused before any other trigger / lock
-- ===========================================================================
CREATE FUNCTION app.tg_crm_rules()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_new jsonb := to_jsonb(NEW);
  v_old jsonb := CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) ELSE '{}'::jsonb END;
BEGIN
  IF current_user <> 'app_runtime' THEN
    RETURN NEW;  -- RPCs check references themselves; seeds / migrations run as the owner
  END IF;
  IF (v_old->>'deleted_at') IS NOT NULL THEN
    RAISE EXCEPTION 'record not found' USING ERRCODE = 'OM002', DETAIL = 'id';
  END IF;
  IF (v_new->>'assigned_user_id') IS NOT NULL
     AND (v_new->>'assigned_user_id') IS DISTINCT FROM (v_old->>'assigned_user_id')
     AND NOT app.is_workspace_member((v_new->>'assigned_user_id')::uuid) THEN
    RAISE EXCEPTION 'assignee not found' USING ERRCODE = 'OM002', DETAIL = 'assigned_user_id';
  END IF;
  IF (v_new->>'lead_id') IS NOT NULL AND (v_new->>'lead_id') IS DISTINCT FROM (v_old->>'lead_id')
     AND NOT EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = NEW.tenant_id
                     AND l.id = (v_new->>'lead_id')::uuid AND l.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'lead not found' USING ERRCODE = 'OM002', DETAIL = 'lead_id';
  END IF;
  IF (v_new->>'deal_id') IS NOT NULL AND (v_new->>'deal_id') IS DISTINCT FROM (v_old->>'deal_id')
     AND NOT EXISTS (SELECT 1 FROM public.crm_deals d WHERE d.tenant_id = NEW.tenant_id
                     AND d.id = (v_new->>'deal_id')::uuid AND d.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'deal not found' USING ERRCODE = 'OM002', DETAIL = 'deal_id';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION app.tg_crm_deal_stage()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.stage NOT IN ('won', 'lost') THEN
    NEW.closed_at := NULL;
  ELSIF TG_OP = 'INSERT' OR OLD.stage IS DISTINCT FROM NEW.stage OR OLD.closed_at IS NULL THEN
    NEW.closed_at := pg_catalog.now();
  ELSE
    NEW.closed_at := OLD.closed_at;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER price_lists_05_guard BEFORE INSERT OR UPDATE ON public.price_lists
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager');
CREATE TRIGGER price_lists_06_stamp BEFORE INSERT ON public.price_lists
  FOR EACH ROW EXECUTE FUNCTION app.tg_stamp_created_by();
CREATE TRIGGER price_lists_07_feature BEFORE INSERT OR UPDATE ON public.price_lists
  FOR EACH ROW EXECUTE FUNCTION app.tg_feature_gate('price_lists');
CREATE TRIGGER price_list_items_05_guard BEFORE INSERT OR UPDATE ON public.price_list_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager',
    'price_list_id=price_lists', 'product_id=products');
CREATE TRIGGER price_list_items_07_feature BEFORE INSERT OR UPDATE ON public.price_list_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_feature_gate('price_lists');
CREATE TRIGGER b2b_accounts_07_refs BEFORE INSERT OR UPDATE ON public.b2b_accounts
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('price_list_id=price_lists');
CREATE TRIGGER b2b_accounts_08_crm BEFORE INSERT OR UPDATE ON public.b2b_accounts
  FOR EACH ROW EXECUTE FUNCTION app.tg_crm_rules();
CREATE TRIGGER quote_settings_05_guard BEFORE INSERT OR UPDATE ON public.quote_settings
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin');

CREATE TRIGGER crm_leads_05_guard BEFORE INSERT OR UPDATE ON public.crm_leads
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager|sales_rep',
    'b2b_account_id=b2b_accounts', 'price_list_id=price_lists');
CREATE TRIGGER crm_contacts_05_guard BEFORE INSERT OR UPDATE ON public.crm_contacts
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager|sales_rep',
    'lead_id=crm_leads', 'b2b_account_id=b2b_accounts');
CREATE TRIGGER crm_deals_05_guard BEFORE INSERT OR UPDATE ON public.crm_deals
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager|sales_rep',
    'lead_id=crm_leads', 'b2b_account_id=b2b_accounts');
CREATE TRIGGER crm_activities_05_guard BEFORE INSERT OR UPDATE ON public.crm_activities
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('roles=tenant_admin|operations_manager|sales_rep',
    'lead_id=crm_leads', 'deal_id=crm_deals', 'b2b_account_id=b2b_accounts', 'quotation_id=quotations');
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['crm_leads', 'crm_contacts', 'crm_deals', 'crm_activities'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION app.tg_stamp_created_by()',
                   tbl || '_06_stamp', tbl);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION app.tg_crm_rules()',
                   tbl || '_08_rules', tbl);
  END LOOP;
END $$;
CREATE TRIGGER crm_deals_10_stage BEFORE INSERT OR UPDATE ON public.crm_deals
  FOR EACH ROW EXECUTE FUNCTION app.tg_crm_deal_stage();

CREATE TRIGGER quotations_05_guard BEFORE INSERT OR UPDATE ON public.quotations
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard(
    'deal_id=crm_deals', 'lead_id=crm_leads', 'contact_id=crm_contacts', 'b2b_account_id=b2b_accounts',
    'price_list_id=price_lists', 'warehouse_id=warehouses', 'tax_profile_id=tax_profiles',
    'converted_order_id=orders', 'converted_invoice_id=invoices');
CREATE TRIGGER quotation_items_05_guard BEFORE INSERT OR UPDATE ON public.quotation_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('quotation_id=quotations', 'product_id=products');
CREATE TRIGGER quotation_revisions_05_guard BEFORE INSERT ON public.quotation_revisions
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('quotation_id=quotations');

-- ===========================================================================
-- Numbering: quotation series (QT-000001)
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
  END;
$$;

-- 018 function; the prefix-conflict list now includes the quotation series.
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
                                  'credit_note', 'receipt', 'quotation']) AS k(series_key)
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
-- Locked FX: a converted quote keeps its own rate on the order and every document of that order
-- ===========================================================================
-- 018 function; header key locked_exchange_rate (set only by rpc_quote_convert) wins over today's rate.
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

-- 018 function; documents of a converted quote reuse the order's locked rate.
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
  v_rate := CASE WHEN v_o.source = 'quote' AND v_o.exchange_rate IS NOT NULL AND v_o.base_currency = v_base
                 THEN v_o.exchange_rate ELSE app.fx_rate(p_tenant, v_o.currency, v_base) END;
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
-- Quotation internals (owned by ledger_writer; not executable by tenant sessions)
-- ===========================================================================

-- Quote scope of a sales rep: own / assigned quotes, or quotes linked to an assigned deal, lead or
-- B2B account. Same rule as quotations_read_scope below and app.entity_history_assigned().
CREATE FUNCTION app.quote_in_rep_scope(p_tenant uuid, p_quote uuid, p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.quotations q
    WHERE q.tenant_id = p_tenant AND q.id = p_quote AND p_user IS NOT NULL AND (
      q.assigned_user_id = p_user OR q.created_by = p_user
      OR EXISTS (SELECT 1 FROM public.crm_deals d WHERE d.tenant_id = q.tenant_id AND d.id = q.deal_id
                 AND d.assigned_user_id = p_user AND d.deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = q.tenant_id AND l.id = q.lead_id
                 AND l.assigned_user_id = p_user AND l.deleted_at IS NULL)
      OR EXISTS (SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = q.tenant_id AND a.id = q.b2b_account_id
                 AND a.assigned_user_id = p_user AND a.deleted_at IS NULL)));
$$;

-- Locks a live quote the caller may act on. Out-of-scope quotes look exactly like missing ones.
CREATE FUNCTION app.quote_lock(p_tenant uuid, p_quote uuid, p_role text, p_expected timestamptz)
RETURNS public.quotations
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_q public.quotations;
BEGIN
  SELECT q.* INTO v_q FROM public.quotations q
  WHERE q.tenant_id = p_tenant AND q.id = p_quote AND q.deleted_at IS NULL
    AND (p_role IN ('tenant_admin', 'operations_manager')
         OR app.quote_in_rep_scope(p_tenant, p_quote, app.current_app_user_id()))
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'quotation not found' USING ERRCODE = 'OM002', DETAIL = 'quotation_id';
  END IF;
  IF p_expected IS NULL
     OR pg_catalog.date_trunc('milliseconds', v_q.updated_at) <> pg_catalog.date_trunc('milliseconds', p_expected) THEN
    RAISE EXCEPTION 'quotation changed since it was loaded' USING ERRCODE = 'OM041';
  END IF;
  RETURN v_q;
END;
$$;

-- Margin on net revenue (after discounts, before tax) in base currency at the quote's locked rate.
-- A product line is below the floor when its margin is under the workspace minimum, or when its cost
-- is unknown and it is sold under the catalog price (nothing to judge the concession against).
-- Non-catalog lines (freight, services) carry no cost and are left out.
CREATE FUNCTION app.quote_apply_margin(p_tenant uuid, p_quote uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_rate numeric;
  v_floor numeric;
  v_rev numeric;
  v_cost numeric;
  v_below boolean;
  v_status text;
BEGIN
  SELECT coalesce(q.exchange_rate, 1) INTO v_rate FROM public.quotations q WHERE q.tenant_id = p_tenant AND q.id = p_quote;
  v_floor := coalesce((SELECT s.min_margin_pct FROM public.quote_settings s WHERE s.tenant_id = p_tenant), 10);

  UPDATE public.quotation_items i SET
    cost_price = c.cost,
    margin_pct = CASE WHEN c.cost IS NULL OR i.taxable_value = 0 THEN NULL
      ELSE greatest(pg_catalog.round((i.taxable_value * v_rate - c.cost * i.quantity) / (i.taxable_value * v_rate) * 100, 4), -9999) END
  FROM (
    SELECT x.id, coalesce(p.cost_price, CASE WHEN p.is_bundle THEN (
             SELECT CASE WHEN count(*) = count(cp.cost_price) THEN sum(cp.cost_price * b.quantity) END
             FROM public.product_bundle_items b
             JOIN public.products cp ON cp.tenant_id = b.tenant_id AND cp.id = b.component_product_id
             WHERE b.tenant_id = p_tenant AND b.bundle_product_id = p.id) END) AS cost
    FROM public.quotation_items x
    LEFT JOIN public.products p ON p.tenant_id = x.tenant_id AND p.id = x.product_id
    WHERE x.tenant_id = p_tenant AND x.quotation_id = p_quote
  ) c
  WHERE i.tenant_id = p_tenant AND i.id = c.id;

  SELECT sum(i.taxable_value * v_rate) FILTER (WHERE i.cost_price IS NOT NULL),
         sum(i.cost_price * i.quantity),
         coalesce(bool_or(CASE
           WHEN i.product_id IS NULL THEN false
           WHEN i.cost_price IS NULL THEN
             p.selling_price IS NULL
             OR i.taxable_value * v_rate * (CASE WHEN q.prices_include_tax THEN 1 + i.tax_rate / 100 ELSE 1 END)
                < p.selling_price * i.quantity - 0.01
           WHEN i.taxable_value = 0 THEN i.cost_price > 0
           ELSE i.margin_pct < v_floor END), false)
    INTO v_rev, v_cost, v_below
  FROM public.quotation_items i
  JOIN public.quotations q ON q.tenant_id = i.tenant_id AND q.id = i.quotation_id
  LEFT JOIN public.products p ON p.tenant_id = i.tenant_id AND p.id = i.product_id
  WHERE i.tenant_id = p_tenant AND i.quotation_id = p_quote;

  v_status := CASE WHEN v_below THEN 'below_floor' ELSE 'ok' END;
  UPDATE public.quotations q SET
    cost_total = pg_catalog.round(v_cost, 4),
    margin_pct = CASE WHEN coalesce(v_rev, 0) > 0 THEN greatest(pg_catalog.round((v_rev - v_cost) / v_rev * 100, 4), -9999) END,
    margin_status = v_status
  WHERE q.tenant_id = p_tenant AND q.id = p_quote;
  RETURN v_status;
END;
$$;

-- Buyer-safe copy of the current revision (allowlisted columns only).
CREATE FUNCTION app.quote_snapshot(p_tenant uuid, p_quote uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'quote_number', q.quote_number, 'revision', q.revision, 'status', q.status, 'currency', q.currency,
    'base_currency', q.base_currency, 'exchange_rate', q.exchange_rate, 'expires_at', q.expires_at, 'sent_at', q.sent_at,
    'buyer', q.buyer, 'billing_address', q.billing_address, 'shipping_address', q.shipping_address,
    'place_of_supply', q.place_of_supply, 'buyer_notes', q.buyer_notes, 'terms', q.terms, 'buyer_message', q.buyer_message,
    'subtotal', q.subtotal, 'discount_total', q.discount_total, 'tax_total', q.tax_total,
    'rounding_adjustment', q.rounding_adjustment, 'grand_total', q.grand_total,
    'lines', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'line_no', i.line_no, 'product_id', i.product_id, 'sku', i.sku, 'description', i.description, 'hsn_sac', i.hsn_sac,
        'uom', i.uom, 'quantity', i.quantity, 'mrp', i.mrp, 'unit_price', i.buyer_unit_price, 'discount', i.discount,
        'taxable_value', i.taxable_value, 'tax_rate', i.tax_rate, 'tax_amount', i.tax_amount, 'line_total', i.line_total)
        ORDER BY i.line_no), '[]'::jsonb)
      FROM public.quotation_items i WHERE i.tenant_id = q.tenant_id AND i.quotation_id = q.id))
  FROM public.quotations q WHERE q.tenant_id = p_tenant AND q.id = p_quote;
$$;

-- Forward-only deal progress driven by the quote (a lost deal reopens only when the buyer accepts).
CREATE FUNCTION app.quote_advance_deal(p_tenant uuid, p_deal uuid, p_stage text)
RETURNS void
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  UPDATE public.crm_deals d SET stage = p_stage
  WHERE d.tenant_id = p_tenant AND d.id = p_deal AND d.deleted_at IS NULL AND d.stage <> p_stage
    AND CASE p_stage
      WHEN 'proposal' THEN d.stage = 'qualification'
      WHEN 'negotiation' THEN d.stage IN ('qualification', 'proposal')
      ELSE true END;
$$;

-- Soft reservation (available -> reserved) for every stock-holding component. All or nothing: when
-- anything is short the quote is marked 'short' and no stock moves.
CREATE FUNCTION app.quote_reserve(p_tenant uuid, p_quote uuid, p_key text)
RETURNS text
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_q record;
  v_c record;
  v_op record;
  v_leg integer := 0;
  v_state text := 'reserved';
BEGIN
  SELECT q.warehouse_id, q.quote_number INTO v_q FROM public.quotations q WHERE q.tenant_id = p_tenant AND q.id = p_quote;
  IF v_q.warehouse_id IS NULL OR EXISTS (
       SELECT 1 FROM public.quotation_items i
       CROSS JOIN LATERAL app.order_item_components(p_tenant, i.product_id) c
       JOIN public.products p ON p.tenant_id = p_tenant AND p.id = c.product_id
       WHERE i.tenant_id = p_tenant AND i.quotation_id = p_quote AND p.deleted_at IS NOT NULL) THEN
    v_state := 'short';
  ELSE
    -- Lock every balance in product order first, then decide.
    FOR v_c IN
      SELECT c.product_id, sum(pg_catalog.round(i.quantity * c.factor, 4)) AS qty
      FROM public.quotation_items i CROSS JOIN LATERAL app.order_item_components(p_tenant, i.product_id) c
      WHERE i.tenant_id = p_tenant AND i.quotation_id = p_quote GROUP BY 1 ORDER BY 1
    LOOP
      PERFORM app.stock_lock_balances(p_tenant, v_c.product_id, ARRAY[v_q.warehouse_id]);
      IF coalesce((SELECT b.available FROM public.stock_balances b WHERE b.tenant_id = p_tenant
                   AND b.warehouse_id = v_q.warehouse_id AND b.product_id = v_c.product_id), 0) < v_c.qty THEN
        v_state := 'short';
      END IF;
    END LOOP;
  END IF;
  IF v_state = 'reserved' THEN
    SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'quote_reserve', p_key, jsonb_build_object('quotation_id', p_quote), NULL, NULL);
    FOR v_c IN
      SELECT c.product_id, sum(pg_catalog.round(i.quantity * c.factor, 4)) AS qty
      FROM public.quotation_items i CROSS JOIN LATERAL app.order_item_components(p_tenant, i.product_id) c
      WHERE i.tenant_id = p_tenant AND i.quotation_id = p_quote
      GROUP BY 1 HAVING sum(pg_catalog.round(i.quantity * c.factor, 4)) > 0 ORDER BY 1
    LOOP
      PERFORM app.stock_post_leg(p_tenant, v_op.op_id, p_key, v_leg + 1, v_q.warehouse_id, v_c.product_id, 'available', -v_c.qty,
                                 'reservation', 'quote ' || v_q.quote_number, NULL, 'quotation', p_quote::text, NULL, NULL);
      PERFORM app.stock_post_leg(p_tenant, v_op.op_id, p_key, v_leg + 2, v_q.warehouse_id, v_c.product_id, 'reserved', v_c.qty,
                                 'reservation', 'quote ' || v_q.quote_number, NULL, 'quotation', p_quote::text, NULL, NULL);
      v_leg := v_leg + 2;
    END LOOP;
    IF v_leg = 0 THEN
      v_state := 'none';  -- services only: nothing to hold
    END IF;
  END IF;
  UPDATE public.quotations q SET reservation_state = v_state WHERE q.tenant_id = p_tenant AND q.id = p_quote;
  RETURN v_state;
END;
$$;

-- Releases exactly what the ledger says this quote still holds.
CREATE FUNCTION app.quote_release(p_tenant uuid, p_quote uuid, p_key text, p_state text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_h record;
  v_op record;
  v_leg integer := 0;
BEGIN
  FOR v_h IN
    SELECT l.warehouse_id, l.product_id, sum(l.quantity_delta) AS qty
    FROM public.stock_ledger l
    WHERE l.tenant_id = p_tenant AND l.reference_type = 'quotation' AND l.reference_id = p_quote::text AND l.bucket = 'reserved'
    GROUP BY 1, 2 HAVING sum(l.quantity_delta) > 0 ORDER BY 2, 1
  LOOP
    IF v_leg = 0 THEN
      SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'quote_release', p_key, jsonb_build_object('quotation_id', p_quote), NULL, NULL);
    END IF;
    PERFORM app.stock_lock_balances(p_tenant, v_h.product_id, ARRAY[v_h.warehouse_id]);
    PERFORM app.stock_post_leg(p_tenant, v_op.op_id, p_key, v_leg + 1, v_h.warehouse_id, v_h.product_id, 'reserved', -v_h.qty,
                               'release', 'quote released', NULL, 'quotation', p_quote::text, NULL, NULL);
    PERFORM app.stock_post_leg(p_tenant, v_op.op_id, p_key, v_leg + 2, v_h.warehouse_id, v_h.product_id, 'available', v_h.qty,
                               'release', 'quote released', NULL, 'quotation', p_quote::text, NULL, NULL);
    v_leg := v_leg + 2;
  END LOOP;
  IF v_leg > 0 THEN
    UPDATE public.quotations q SET reservation_state = p_state WHERE q.tenant_id = p_tenant AND q.id = p_quote;
  END IF;
  RETURN v_leg > 0;
END;
$$;

-- One implementation of "buyer accepts" / "buyer requests changes" for the public link, the sandbox
-- simulator and staff-recorded acceptance. The caller has locked the quote row.
CREATE FUNCTION app.quote_apply_response(p_tenant uuid, p_quote uuid, p_action text, p_name text, p_message text, p_via text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_q public.quotations;
  v_name text := nullif(pg_catalog.btrim(p_name), '');
  v_message text := nullif(pg_catalog.btrim(p_message), '');
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('accept', 'request_changes') THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023', DETAIL = 'action';
  END IF;
  IF pg_catalog.char_length(coalesce(v_name, '')) > 120 OR (p_via <> 'staff' AND v_name IS NULL) THEN
    RAISE EXCEPTION 'name required' USING ERRCODE = '22023', DETAIL = 'name';
  END IF;
  IF pg_catalog.char_length(coalesce(v_message, '')) > 2000 OR (p_action = 'request_changes' AND v_message IS NULL) THEN
    RAISE EXCEPTION 'message required' USING ERRCODE = '22023', DETAIL = 'message';
  END IF;
  SELECT q.* INTO v_q FROM public.quotations q WHERE q.tenant_id = p_tenant AND q.id = p_quote;

  -- Repeats (double click, refresh, replayed request) are answered without writing anything.
  IF (p_action = 'accept' AND v_q.status IN ('accepted', 'converted'))
     OR (p_action = 'request_changes' AND v_q.status = 'revision_requested') THEN
    RETURN false;
  END IF;
  IF v_q.status NOT IN ('sent', 'revision_requested') THEN
    RAISE EXCEPTION 'quotation is not open for a response' USING ERRCODE = 'OM050', DETAIL = v_q.status;
  END IF;
  IF v_q.expires_at IS NOT NULL AND v_q.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'quotation expired' USING ERRCODE = 'OM053', DETAIL = 'expired';
  END IF;

  IF p_action = 'accept' THEN
    UPDATE public.quotations q SET status = 'accepted', accepted_at = pg_catalog.now(), accepted_by_name = v_name,
      accepted_via = p_via, buyer_message = coalesce(v_message, q.buyer_message)
    WHERE q.tenant_id = p_tenant AND q.id = p_quote;
    PERFORM app.quote_advance_deal(p_tenant, v_q.deal_id, 'won');
    -- A sales_rep has read-only stock: their own recorded acceptance never moves it.
    IF v_q.reserve_on_accept AND coalesce(app.current_role(), '') <> 'sales_rep' THEN
      PERFORM app.quote_reserve(p_tenant, p_quote, 'qr:' || pg_catalog.replace(p_quote::text, '-', '') || ':v' || v_q.revision::text);
    END IF;
  ELSE
    UPDATE public.quotations q SET status = 'revision_requested', revision_requested_at = pg_catalog.now(), buyer_message = v_message
    WHERE q.tenant_id = p_tenant AND q.id = p_quote;
    PERFORM app.quote_advance_deal(p_tenant, v_q.deal_id, 'negotiation');
  END IF;

  IF p_via <> 'staff' THEN
    -- Workspace-visible feed: no amounts, no buyer text.
    INSERT INTO public.notifications (tenant_id, event_type, external_order_id, title, body, deep_link, dedupe_key)
    VALUES (p_tenant, CASE p_action WHEN 'accept' THEN 'quote.accepted' ELSE 'quote.revision_requested' END, v_q.quote_number,
      CASE p_action WHEN 'accept' THEN 'Quote ' || v_q.quote_number || ' accepted'
                    ELSE 'Changes requested on quote ' || v_q.quote_number END,
      'Revision ' || v_q.revision::text, '/quotations?quotationId=' || p_quote::text,
      'quote.' || p_action || ':' || p_quote::text || ':v' || v_q.revision::text)
    ON CONFLICT (tenant_id, dedupe_key) DO NOTHING;
  END IF;
  RETURN true;
END;
$$;

-- ===========================================================================
-- Staff RPCs (app_runtime inside withTenant; role re-checked under lock)
-- ===========================================================================

-- Create, edit a draft, or open the next revision of a quote the buyer has already seen.
-- Never touches stock on create. Lines / totals are TaxEngine output and are re-verified here.
CREATE FUNCTION app.rpc_quote_save(p_quote jsonb, p_idempotency_key text)
RETURNS TABLE (quotation_id uuid, quote_number text, revision integer, status text, margin_status text,
               requires_margin_approval boolean, updated_at timestamptz, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
  v_user uuid := app.current_app_user_id();
  v_prior jsonb;
  v_id uuid;
  v_q public.quotations;
  v_tp record;
  v_deal_lead uuid;
  v_deal_acct uuid;
  v_set record;
  v_lines jsonb;
  v_totals jsonb;
  v_currency text;
  v_base text;
  v_rate numeric;
  v_deal_id uuid; v_lead_id uuid; v_acct uuid; v_contact uuid; v_assigned uuid; v_wh uuid; v_list uuid;
  v_expires timestamptz;
  v_revise boolean := false;
  v_reserve boolean;
BEGIN
  v_role := app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'sales_rep']);
  IF p_quote IS NULL OR jsonb_typeof(p_quote) <> 'object' THEN
    RAISE EXCEPTION 'quote payload required' USING ERRCODE = '22023', DETAIL = 'quote';
  END IF;
  v_id := nullif(p_quote->>'quotation_id', '')::uuid;
  v_prior := app.doc_begin(v_tenant, 'quote_save', p_idempotency_key, p_quote);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT q.id, q.quote_number, q.revision, q.status, q.margin_status, q.requires_margin_approval, q.updated_at, true
    FROM public.quotations q WHERE q.tenant_id = v_tenant AND q.id = (v_prior->>'quotation_id')::uuid
      AND (v_role <> 'sales_rep' OR app.quote_in_rep_scope(v_tenant, q.id, v_user));
    RETURN;
  END IF;

  IF v_id IS NOT NULL THEN
    v_q := app.quote_lock(v_tenant, v_id, v_role, (p_quote->>'expected_updated_at')::timestamptz);
    IF v_q.status IN ('sent', 'revision_requested', 'accepted') THEN
      IF NOT coalesce((p_quote->>'revise')::boolean, false) THEN
        RAISE EXCEPTION 'open a new revision to change a sent quote' USING ERRCODE = 'OM050', DETAIL = 'revision_required';
      END IF;
      IF v_role = 'sales_rep' AND v_q.reservation_state = 'reserved' THEN
        RAISE EXCEPTION 'a manager must release the held stock first' USING ERRCODE = '42501';
      END IF;
      v_revise := true;
    ELSIF v_q.status NOT IN ('draft', 'pending_margin_approval', 'approved') THEN
      RAISE EXCEPTION 'quotation can no longer be edited' USING ERRCODE = 'OM050', DETAIL = v_q.status;
    END IF;
  END IF;

  -- Linked records: same tenant, live, and (sales_rep) assigned to the caller unless already linked.
  v_deal_id := nullif(p_quote->>'deal_id', '')::uuid;
  v_lead_id := nullif(p_quote->>'lead_id', '')::uuid;
  v_acct := nullif(p_quote->>'b2b_account_id', '')::uuid;
  v_contact := nullif(p_quote->>'contact_id', '')::uuid;
  v_wh := nullif(p_quote->>'warehouse_id', '')::uuid;
  v_list := nullif(p_quote->>'price_list_id', '')::uuid;
  IF v_deal_id IS NOT NULL THEN
    SELECT d.lead_id, d.b2b_account_id INTO v_deal_lead, v_deal_acct FROM public.crm_deals d
    WHERE d.tenant_id = v_tenant AND d.id = v_deal_id AND d.deleted_at IS NULL
      AND (v_role <> 'sales_rep' OR d.assigned_user_id = v_user OR v_deal_id IS NOT DISTINCT FROM v_q.deal_id);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'deal not found' USING ERRCODE = 'OM002', DETAIL = 'deal_id';
    END IF;
    -- The deal decides its own lead / account; a mismatching payload cannot cross-link customers.
    v_lead_id := coalesce(v_deal_lead, v_lead_id);
    IF v_deal_acct IS NOT NULL AND v_deal_acct IS DISTINCT FROM v_acct THEN
      RAISE EXCEPTION 'quote and deal name different customers' USING ERRCODE = '22023', DETAIL = 'b2b_account_id';
    END IF;
  END IF;
  IF v_lead_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = v_tenant AND l.id = v_lead_id AND l.deleted_at IS NULL
         AND (v_role <> 'sales_rep' OR l.assigned_user_id = v_user
              OR v_lead_id IS NOT DISTINCT FROM v_deal_lead
              OR v_lead_id IS NOT DISTINCT FROM v_q.lead_id)) THEN
    RAISE EXCEPTION 'lead not found' USING ERRCODE = 'OM002', DETAIL = 'lead_id';
  END IF;
  IF v_acct IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = v_tenant AND a.id = v_acct AND a.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'b2b account not found' USING ERRCODE = 'OM002', DETAIL = 'b2b_account_id';
  END IF;
  IF v_contact IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM public.crm_contacts c WHERE c.tenant_id = v_tenant AND c.id = v_contact AND c.deleted_at IS NULL
         AND ((c.lead_id IS NOT NULL AND c.lead_id = v_lead_id) OR (c.b2b_account_id IS NOT NULL AND c.b2b_account_id = v_acct))) THEN
    RAISE EXCEPTION 'contact not found' USING ERRCODE = 'OM002', DETAIL = 'contact_id';
  END IF;
  IF v_wh IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = v_wh) THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'warehouse_id';
  END IF;
  IF v_list IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.price_lists p WHERE p.tenant_id = v_tenant AND p.id = v_list) THEN
    RAISE EXCEPTION 'price list not found' USING ERRCODE = 'OM002', DETAIL = 'price_list_id';
  END IF;
  v_assigned := coalesce(nullif(p_quote->>'assigned_user_id', '')::uuid, v_q.assigned_user_id, v_user);
  IF v_role = 'sales_rep' THEN
    v_assigned := coalesce(v_q.assigned_user_id, v_user);  -- reps cannot hand quotes to someone else
  ELSIF v_assigned IS DISTINCT FROM v_q.assigned_user_id AND NOT app.is_workspace_member(v_assigned) THEN
    RAISE EXCEPTION 'assignee not found' USING ERRCODE = 'OM002', DETAIL = 'assigned_user_id';
  END IF;

  SELECT s.validity_days, s.reserve_on_accept, s.default_terms INTO v_set FROM public.quote_settings s WHERE s.tenant_id = v_tenant;
  v_expires := coalesce(nullif(p_quote->>'expires_at', '')::timestamptz,
                        pg_catalog.now() + pg_catalog.make_interval(days => coalesce(v_set.validity_days, 15)));
  IF v_expires <= pg_catalog.now() OR v_expires > pg_catalog.now() + interval '366 days' THEN
    RAISE EXCEPTION 'expiry out of range' USING ERRCODE = '22023', DETAIL = 'expires_at';
  END IF;
  -- An explicit request to hold stock needs a location; the workspace default applies only when one is set.
  IF coalesce((p_quote->>'reserve_on_accept')::boolean, false) AND v_wh IS NULL THEN
    RAISE EXCEPTION 'a location is needed to hold stock' USING ERRCODE = '22023', DETAIL = 'warehouse_id';
  END IF;
  v_reserve := v_wh IS NOT NULL AND coalesce((p_quote->>'reserve_on_accept')::boolean, v_set.reserve_on_accept, false);

  v_base := app.tenant_base_currency(v_tenant);
  v_currency := upper(coalesce(nullif(p_quote->>'currency', ''), v_base));
  SELECT tp.* INTO v_tp FROM app.doc_tax_profile(v_tenant, nullif(p_quote->>'tax_profile_id', '')::uuid) tp;
  v_lines := app.doc_validate_lines(v_tenant, p_quote->'lines', v_currency, v_tp.prices_include_tax, false);
  v_totals := app.doc_check_totals(v_lines, p_quote->'totals', v_currency);
  v_rate := app.fx_rate(v_tenant, v_currency, v_base);

  IF v_id IS NULL THEN
    INSERT INTO public.quotations (tenant_id, quote_number, currency, created_by)
    VALUES (v_tenant, app.doc_next_number(v_tenant, 'quotation'), v_currency, v_user)
    RETURNING id INTO v_id;
  ELSIF v_revise THEN
    INSERT INTO public.quotation_revisions (tenant_id, quotation_id, from_revision, to_revision, change_summary, snapshot, created_by)
    VALUES (v_tenant, v_id, v_q.revision, v_q.revision + 1, nullif(pg_catalog.btrim(p_quote->>'change_summary'), ''),
            app.quote_snapshot(v_tenant, v_id), v_user);
    PERFORM app.quote_release(v_tenant, v_id,
      'qx:' || pg_catalog.replace(v_id::text, '-', '') || ':v' || v_q.revision::text, 'released');
  END IF;

  -- Any edit clears the previous margin decision and, for a revision, the old public link.
  UPDATE public.quotations q SET
    revision = CASE WHEN v_revise THEN q.revision + 1 ELSE q.revision END,
    status = 'draft', deal_id = v_deal_id, lead_id = v_lead_id, b2b_account_id = v_acct, contact_id = v_contact,
    assigned_user_id = v_assigned, price_list_id = v_list, warehouse_id = v_wh,
    currency = v_currency, base_currency = v_base, exchange_rate = v_rate,
    tax_profile_id = v_tp.id, tax_regime = v_tp.tax_regime, prices_include_tax = v_tp.prices_include_tax,
    place_of_supply = upper(nullif(p_quote->>'place_of_supply', '')),
    reverse_charge = coalesce((p_quote->>'reverse_charge')::boolean, false),
    buyer = jsonb_strip_nulls(coalesce(p_quote->'buyer', '{}'::jsonb)),
    billing_address = coalesce(p_quote->'billing_address', '{}'::jsonb),
    shipping_address = coalesce(p_quote->'shipping_address', '{}'::jsonb),
    buyer_notes = nullif(pg_catalog.btrim(p_quote->>'buyer_notes'), ''),
    internal_notes = nullif(pg_catalog.btrim(p_quote->>'internal_notes'), ''),
    terms = coalesce(nullif(pg_catalog.btrim(p_quote->>'terms'), ''), CASE WHEN v_q.id IS NULL THEN v_set.default_terms END),
    expires_at = v_expires, reserve_on_accept = v_reserve,
    show_images = coalesce((p_quote->>'show_images')::boolean, false), show_mrp = coalesce((p_quote->>'show_mrp')::boolean, true),
    subtotal = (v_totals->>'subtotal')::numeric, discount_total = (v_totals->>'discount_total')::numeric,
    tax_total = (v_totals->>'tax_total')::numeric, rounding_adjustment = (v_totals->>'rounding_adjustment')::numeric,
    grand_total = (v_totals->>'grand_total')::numeric,
    base_grand_total = pg_catalog.round((v_totals->>'grand_total')::numeric * v_rate, app.currency_minor_units(v_base)),
    margin_decision = 'none', margin_decided_by = NULL, margin_decided_at = NULL, margin_decision_note = NULL,
    public_token_revoked_at = CASE WHEN v_revise AND q.public_token_hash IS NOT NULL THEN pg_catalog.now() ELSE q.public_token_revoked_at END,
    public_token_hash = CASE WHEN v_revise THEN NULL ELSE q.public_token_hash END,
    sent_at = CASE WHEN v_revise THEN NULL ELSE q.sent_at END,
    accepted_at = NULL, accepted_by_name = NULL, accepted_via = NULL, revision_requested_at = NULL,
    buyer_message = CASE WHEN v_revise THEN NULL ELSE q.buyer_message END
  WHERE q.tenant_id = v_tenant AND q.id = v_id;

  DELETE FROM public.quotation_items i WHERE i.tenant_id = v_tenant AND i.quotation_id = v_id;
  INSERT INTO public.quotation_items (
    tenant_id, quotation_id, line_no, product_id, sku, description, hsn_sac, uom, quantity, mrp, list_unit_price, price_source,
    buyer_unit_price, discount, taxable_value, tax_rate, tax_amount, tax_components, line_total)
  SELECT v_tenant, v_id, (l->>'line_no')::integer, nullif(l->>'product_id', '')::uuid, l->>'sku', l->>'name', l->>'hsn_sac', l->>'uom',
         (l->>'quantity')::numeric, app.json_decimal_opt(s.src->'mrp', 'mrp'), app.json_decimal_opt(s.src->'list_unit_price', 'list_unit_price'),
         coalesce(nullif(s.src->>'price_source', ''), 'override'), (l->>'unit_price')::numeric, (l->>'discount')::numeric,
         (l->>'taxable_value')::numeric, (l->>'tax_rate')::numeric, (l->>'tax_amount')::numeric, l->'tax_components',
         (l->>'line_total')::numeric
  FROM jsonb_array_elements(v_lines) l
  JOIN jsonb_array_elements(p_quote->'lines') WITH ORDINALITY AS s(src, n) ON s.n = (l->>'line_no')::integer;

  PERFORM app.quote_apply_margin(v_tenant, v_id);
  PERFORM app.doc_commit(v_tenant, 'quote_save', p_idempotency_key, p_quote, jsonb_build_object('quotation_id', v_id));
  RETURN QUERY SELECT q.id, q.quote_number, q.revision, q.status, q.margin_status, q.requires_margin_approval, q.updated_at, false
  FROM public.quotations q WHERE q.tenant_id = v_tenant AND q.id = v_id;
END;
$$;

-- Small state changes: submit_margin | accept (recorded by staff) | cancel | release_stock | revoke_link | delete.
CREATE FUNCTION app.rpc_quote_transition(p_quotation_id uuid, p_expected_updated_at timestamptz, p_action text, p_note text)
RETURNS TABLE (quotation_id uuid, quote_number text, from_status text, status text, reservation_state text, updated_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
  v_q public.quotations;
  v_rel text;
BEGIN
  v_role := app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'sales_rep']);
  IF p_action IS NULL OR p_action NOT IN ('submit_margin', 'accept', 'cancel', 'release_stock', 'revoke_link', 'delete') THEN
    RAISE EXCEPTION 'invalid action' USING ERRCODE = '22023', DETAIL = 'action';
  END IF;
  v_q := app.quote_lock(v_tenant, p_quotation_id, v_role, p_expected_updated_at);
  v_rel := 'qx:' || pg_catalog.replace(v_q.id::text, '-', '') || ':v' || v_q.revision::text;

  IF v_role = 'sales_rep' AND (p_action = 'release_stock'
       OR (p_action IN ('cancel', 'delete') AND v_q.reservation_state = 'reserved')) THEN
    RAISE EXCEPTION 'only a manager can release held stock' USING ERRCODE = '42501';
  END IF;

  IF p_action = 'submit_margin' THEN
    IF v_q.status <> 'draft' THEN
      RAISE EXCEPTION 'only a draft can be submitted' USING ERRCODE = 'OM050', DETAIL = v_q.status;
    END IF;
    IF app.quote_apply_margin(v_tenant, v_q.id) = 'ok' THEN
      RAISE EXCEPTION 'no approval needed' USING ERRCODE = 'OM050', DETAIL = 'approval_not_needed';
    END IF;
    UPDATE public.quotations q SET status = 'pending_margin_approval', margin_decision = 'pending',
      margin_decided_by = NULL, margin_decided_at = NULL, margin_decision_note = NULL
    WHERE q.tenant_id = v_tenant AND q.id = v_q.id;
  ELSIF p_action = 'accept' THEN
    IF NOT app.quote_apply_response(v_tenant, v_q.id, 'accept', p_note, NULL, 'staff') THEN
      RAISE EXCEPTION 'already accepted' USING ERRCODE = 'OM050', DETAIL = v_q.status;
    END IF;
  ELSIF p_action = 'release_stock' THEN
    IF NOT app.quote_release(v_tenant, v_q.id, v_rel, 'released') THEN
      RAISE EXCEPTION 'nothing is held' USING ERRCODE = 'OM050', DETAIL = 'nothing_reserved';
    END IF;
  ELSIF p_action = 'revoke_link' THEN
    IF NOT v_q.has_public_link THEN
      RAISE EXCEPTION 'no active link' USING ERRCODE = 'OM050', DETAIL = 'no_link';
    END IF;
    UPDATE public.quotations q SET public_token_revoked_at = pg_catalog.now() WHERE q.tenant_id = v_tenant AND q.id = v_q.id;
  ELSE
    IF v_q.status = 'converted' OR (p_action = 'cancel' AND v_q.status = 'cancelled') THEN
      RAISE EXCEPTION 'quotation is closed' USING ERRCODE = 'OM050', DETAIL = v_q.status;
    END IF;
    PERFORM app.quote_release(v_tenant, v_q.id, v_rel, 'released');
    UPDATE public.quotations q SET
      status = 'cancelled',
      public_token_revoked_at = CASE WHEN q.public_token_hash IS NOT NULL THEN coalesce(q.public_token_revoked_at, pg_catalog.now()) END,
      deleted_at = CASE WHEN p_action = 'delete' THEN pg_catalog.now() END
    WHERE q.tenant_id = v_tenant AND q.id = v_q.id;
  END IF;
  RETURN QUERY SELECT q.id, q.quote_number, v_q.status, q.status, q.reservation_state, q.updated_at
  FROM public.quotations q WHERE q.tenant_id = v_tenant AND q.id = v_q.id;
END;
$$;

-- Manager decision on a below-floor quote. sales_rep is refused by the role lock (no self-approval).
CREATE FUNCTION app.rpc_quote_margin_decide(p_quotation_id uuid, p_expected_updated_at timestamptz, p_approve boolean, p_note text)
RETURNS TABLE (quotation_id uuid, quote_number text, revision integer, status text, margin_pct numeric, updated_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
  v_q public.quotations;
BEGIN
  v_role := app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_approve IS NULL THEN
    RAISE EXCEPTION 'decision required' USING ERRCODE = '22023', DETAIL = 'decision';
  END IF;
  IF NOT p_approve AND nullif(pg_catalog.btrim(p_note), '') IS NULL THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'note';
  END IF;
  v_q := app.quote_lock(v_tenant, p_quotation_id, v_role, p_expected_updated_at);
  IF v_q.status <> 'pending_margin_approval' THEN
    RAISE EXCEPTION 'not waiting for approval' USING ERRCODE = 'OM050', DETAIL = v_q.status;
  END IF;
  PERFORM app.quote_apply_margin(v_tenant, v_q.id);
  UPDATE public.quotations q SET
    status = CASE WHEN p_approve THEN 'approved' ELSE 'draft' END,
    margin_decision = CASE WHEN p_approve THEN 'approved' ELSE 'rejected' END,
    margin_decided_by = app.current_app_user_id(), margin_decided_at = pg_catalog.now(),
    margin_decision_note = pg_catalog.left(nullif(pg_catalog.btrim(p_note), ''), 500)
  WHERE q.tenant_id = v_tenant AND q.id = v_q.id;
  RETURN QUERY SELECT q.id, q.quote_number, q.revision, q.status, q.margin_pct, q.updated_at
  FROM public.quotations q WHERE q.tenant_id = v_tenant AND q.id = v_q.id;
END;
$$;

-- Send (or re-issue the link of) a quote. Only the SHA-256 hash of the link secret reaches the database.
CREATE FUNCTION app.rpc_quote_send(p_quotation_id uuid, p_expected_updated_at timestamptz, p_token_hash text, p_expires_at timestamptz)
RETURNS TABLE (quotation_id uuid, quote_number text, revision integer, tenant_slug text, from_status text, status text,
               expires_at timestamptz, updated_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
  v_q public.quotations;
  v_expires timestamptz;
BEGIN
  v_role := app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'sales_rep']);
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid link hash' USING ERRCODE = '22023', DETAIL = 'link';
  END IF;
  v_q := app.quote_lock(v_tenant, p_quotation_id, v_role, p_expected_updated_at);
  IF v_q.status NOT IN ('draft', 'approved', 'sent', 'revision_requested', 'accepted') THEN
    RAISE EXCEPTION 'quotation cannot be sent' USING ERRCODE = 'OM050', DETAIL = v_q.status;
  END IF;
  IF v_q.status IN ('draft', 'approved')
     OR (v_q.status <> 'accepted' AND (v_q.expires_at <= pg_catalog.now() OR p_expires_at > v_q.expires_at)) THEN
    -- Costs or the floor may have changed since the last save: judge the quote as of now.
    IF app.quote_apply_margin(v_tenant, v_q.id) = 'below_floor' AND v_q.margin_decision <> 'approved' THEN
      RAISE EXCEPTION 'margin approval required' USING ERRCODE = 'OM052', DETAIL = 'margin_approval';
    END IF;
  END IF;
  v_expires := coalesce(p_expires_at, v_q.expires_at);
  IF v_expires IS NULL OR v_expires <= pg_catalog.now() OR v_expires > pg_catalog.now() + interval '366 days' THEN
    RAISE EXCEPTION 'expiry out of range' USING ERRCODE = '22023', DETAIL = 'expires_at';
  END IF;
  UPDATE public.quotations q SET
    status = CASE WHEN q.status IN ('draft', 'approved') THEN 'sent' ELSE q.status END,
    sent_at = CASE WHEN q.status IN ('draft', 'approved') THEN pg_catalog.now() ELSE q.sent_at END,
    expires_at = v_expires, public_token_hash = p_token_hash, public_token_revoked_at = NULL
  WHERE q.tenant_id = v_tenant AND q.id = v_q.id;
  IF v_q.status IN ('draft', 'approved') THEN
    PERFORM app.quote_advance_deal(v_tenant, v_q.deal_id, 'proposal');
  END IF;
  RETURN QUERY SELECT q.id, q.quote_number, q.revision, t.slug, v_q.status, q.status, q.expires_at, q.updated_at
  FROM public.quotations q JOIN public.tenants t ON t.id = q.tenant_id
  WHERE q.tenant_id = v_tenant AND q.id = v_q.id;
END;
$$;

-- Accepted quote -> Sales Order / Proforma / Delivery Challan / Tax Invoice, once, in one transaction.
-- Prices, discounts, tax, currency and the locked FX rate are copied from the quote, never re-priced.
CREATE FUNCTION app.rpc_quote_convert(
  p_quotation_id uuid, p_expected_updated_at timestamptz, p_target text, p_warehouse_id uuid, p_due_date date,
  p_override_credit boolean, p_notes text, p_idempotency_key text
)
RETURNS TABLE (quotation_id uuid, quote_number text, order_id uuid, order_number text, invoice_id uuid, invoice_number text,
               credit_overridden boolean, replayed boolean)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
  v_request jsonb := jsonb_build_object('quotation_id', p_quotation_id, 'target', p_target, 'warehouse_id', p_warehouse_id,
    'due', p_due_date, 'override', coalesce(p_override_credit, false), 'notes', p_notes);
  v_prior jsonb;
  v_state record;
  v_q public.quotations;
  v_acct record;
  v_wh uuid;
  v_key text := 'qc:' || pg_catalog.replace(p_quotation_id::text, '-', '');
  v_lines jsonb;
  v_number text;
  v_order uuid;
  v_hold boolean;
  v_op record;
  v_invoice uuid;
  v_invoice_no text;
  v_overridden boolean := false;
BEGIN
  v_role := app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_target IS NULL OR p_target NOT IN ('sales_order', 'proforma', 'delivery_challan', 'tax_invoice') THEN
    RAISE EXCEPTION 'invalid conversion target' USING ERRCODE = '22023', DETAIL = 'target';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'quote_convert', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT p_quotation_id, v_prior->>'quote_number', (v_prior->>'order_id')::uuid, v_prior->>'order_number',
      (v_prior->>'invoice_id')::uuid, v_prior->>'invoice_number', coalesce((v_prior->>'credit_overridden')::boolean, false), true;
    RETURN;
  END IF;
  -- Serialise on the quote first: the loser of a double click sees "already converted", not "stale".
  SELECT q.status, q.converted_kind INTO v_state FROM public.quotations q
  WHERE q.tenant_id = v_tenant AND q.id = p_quotation_id AND q.deleted_at IS NULL FOR UPDATE;
  IF v_state.status = 'converted' THEN
    RAISE EXCEPTION 'quotation already converted' USING ERRCODE = 'OM051', DETAIL = v_state.converted_kind;
  END IF;
  v_q := app.quote_lock(v_tenant, p_quotation_id, v_role, p_expected_updated_at);
  IF v_q.status <> 'accepted' THEN
    RAISE EXCEPTION 'only an accepted quote can be converted' USING ERRCODE = 'OM050', DETAIL = v_q.status;
  END IF;
  IF v_q.base_currency IS DISTINCT FROM app.tenant_base_currency(v_tenant) THEN
    RAISE EXCEPTION 'base currency changed since the quote was priced' USING ERRCODE = 'OM045', DETAIL = 'base_currency';
  END IF;
  v_wh := coalesce(p_warehouse_id, v_q.warehouse_id);
  IF v_wh IS NULL THEN
    RAISE EXCEPTION 'fulfilment location required' USING ERRCODE = '22023', DETAIL = 'warehouse_id';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.id = v_wh) THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'warehouse_id';
  END IF;
  SELECT a.id, a.credit_terms INTO v_acct FROM public.b2b_accounts a
  WHERE a.tenant_id = v_tenant AND a.id = v_q.b2b_account_id AND a.deleted_at IS NULL FOR SHARE;
  IF v_q.b2b_account_id IS NOT NULL AND v_acct.id IS NULL THEN
    RAISE EXCEPTION 'b2b account not found' USING ERRCODE = 'OM002', DETAIL = 'b2b_account_id';
  END IF;

  SELECT jsonb_agg(jsonb_build_object(
    'line_no', i.line_no, 'product_id', i.product_id, 'sku', i.sku, 'name', i.description, 'hsn_sac', i.hsn_sac, 'uom', i.uom,
    'quantity', i.quantity, 'unit_price', i.buyer_unit_price, 'discount', i.discount, 'taxable_value', i.taxable_value,
    'tax_rate', i.tax_rate, 'tax_amount', i.tax_amount, 'tax_components', i.tax_components, 'line_total', i.line_total)
    ORDER BY i.line_no) INTO v_lines
  FROM public.quotation_items i WHERE i.tenant_id = v_tenant AND i.quotation_id = v_q.id;
  IF v_lines IS NULL THEN
    RAISE EXCEPTION 'quotation has no lines' USING ERRCODE = 'OM050', DETAIL = 'no_lines';
  END IF;

  IF EXISTS (SELECT 1 FROM public.quotation_items i JOIN public.products p ON p.tenant_id = i.tenant_id AND p.id = i.product_id
             WHERE i.tenant_id = v_tenant AND i.quotation_id = v_q.id AND p.deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'a quoted product was deleted' USING ERRCODE = 'OM002', DETAIL = 'product_id';
  END IF;

  -- Same lock order as order create and invoice issue (B2B credit, number series, stock), so a
  -- conversion cannot deadlock with them.
  IF p_target IN ('tax_invoice', 'delivery_challan') AND v_q.b2b_account_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('b2b_credit:' || v_q.b2b_account_id::text, 0));
  END IF;
  INSERT INTO public.invoice_number_series AS s (tenant_id, series_key, prefix, next_number)
  SELECT v_tenant, k.series_key, app.document_series_default_prefix(k.series_key), 1
  FROM (VALUES (1, 'sales_order'), (2, CASE p_target
          WHEN 'proforma' THEN 'proforma' WHEN 'delivery_challan' THEN 'delivery_challan'
          WHEN 'tax_invoice' THEN CASE WHEN v_q.b2b_account_id IS NOT NULL THEN 'b2b' ELSE 'tax_invoice' END END)) k(ord, series_key)
  WHERE k.series_key IS NOT NULL ORDER BY k.ord
  ON CONFLICT (tenant_id, series_key) DO UPDATE SET next_number = s.next_number;

  -- The quote's own hold goes back first, then the order takes the stock: same transaction, same
  -- balance locks, so nobody can slip in between and the ledger stays append-only.
  v_hold := app.quote_release(v_tenant, v_q.id, v_key || ':rel', 'consumed');
  v_number := app.doc_next_number(v_tenant, 'sales_order');
  v_order := app.order_insert(v_tenant, jsonb_build_object(
    'channel', CASE WHEN v_q.b2b_account_id IS NOT NULL THEN 'b2b_wholesale' ELSE 'crm_direct' END,
    'source', 'quote', 'order_number', v_number,
    'status', CASE WHEN p_target = 'proforma' AND NOT v_hold THEN 'pending' ELSE 'confirmed' END,
    'payment_type', CASE WHEN coalesce(v_acct.credit_terms, 'due_on_receipt') <> 'due_on_receipt' THEN 'credit' ELSE 'prepaid' END,
    'warehouse_id', v_wh, 'b2b_account_id', v_q.b2b_account_id, 'currency', v_q.currency, 'locked_exchange_rate', v_q.exchange_rate,
    'subtotal', v_q.subtotal, 'discount_total', v_q.discount_total, 'tax_total', v_q.tax_total,
    'rounding_adjustment', v_q.rounding_adjustment, 'grand_total', v_q.grand_total,
    'tax_profile_id', v_q.tax_profile_id, 'tax_regime', v_q.tax_regime, 'prices_include_tax', v_q.prices_include_tax,
    'place_of_supply', v_q.place_of_supply, 'customer_name', v_q.buyer->>'name', 'customer_phone', v_q.buyer->>'phone',
    'customer_email', v_q.buyer->>'email', 'customer_tax_id', v_q.buyer->>'tax_id',
    'billing_address', v_q.billing_address, 'shipping_address', v_q.shipping_address, 'notes', v_q.buyer_notes,
    'metadata', jsonb_build_object('quotation_id', v_q.id, 'quote_number', v_q.quote_number, 'quote_revision', v_q.revision,
                                   'reverse_charge', v_q.reverse_charge)), v_lines);

  IF p_target = 'sales_order' OR (p_target = 'proforma' AND v_hold) THEN
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'order_reserve', v_key || ':stk', jsonb_build_object('order_id', v_order), NULL, NULL);
    PERFORM app.order_stock_apply(v_tenant, v_order, 'reserve', v_op.op_id, v_key || ':stk', 0);
  END IF;
  IF p_target <> 'sales_order' THEN
    -- Same path as 5A: series, credit limit / hold, snapshots, and the sale movement for goods documents.
    SELECT r.invoice_id, r.invoice_number, r.credit_overridden INTO v_invoice, v_invoice_no, v_overridden
    FROM app.rpc_invoice_issue(v_order, p_target, p_due_date, p_override_credit, p_notes, v_key || ':inv') r;
  END IF;

  UPDATE public.quotations q SET status = 'converted', converted_order_id = v_order, converted_invoice_id = v_invoice,
    converted_kind = p_target, converted_at = pg_catalog.now(), conversion_idempotency_key = p_idempotency_key
  WHERE q.tenant_id = v_tenant AND q.id = v_q.id;
  PERFORM app.quote_advance_deal(v_tenant, v_q.deal_id, 'won');

  PERFORM app.doc_commit(v_tenant, 'quote_convert', p_idempotency_key, v_request, jsonb_build_object(
    'quote_number', v_q.quote_number, 'order_id', v_order, 'order_number', v_number, 'invoice_id', v_invoice,
    'invoice_number', v_invoice_no, 'credit_overridden', v_overridden));
  RETURN QUERY SELECT v_q.id, v_q.quote_number, v_order, v_number, v_invoice, v_invoice_no, coalesce(v_overridden, false), false;
END;
$$;

-- Sandbox Simulator: a mock buyer response. Only in workspaces running in sandbox mode.
CREATE FUNCTION app.rpc_quote_sandbox_respond(p_quotation_id uuid, p_action text, p_message text)
RETURNS TABLE (quotation_id uuid, quote_number text, revision integer, status text, applied boolean, updated_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
  v_applied boolean;
BEGIN
  v_role := app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'sales_rep']);
  IF NOT coalesce((SELECT t.sandbox_mode FROM public.tenants t WHERE t.id = v_tenant), false) THEN
    RAISE EXCEPTION 'sandbox mode only' USING ERRCODE = 'OM050', DETAIL = 'not_sandbox';
  END IF;
  PERFORM 1 FROM public.quotations q WHERE q.tenant_id = v_tenant AND q.id = p_quotation_id AND q.deleted_at IS NULL
    AND (v_role <> 'sales_rep' OR app.quote_in_rep_scope(v_tenant, p_quotation_id, app.current_app_user_id())) FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'quotation not found' USING ERRCODE = 'OM002', DETAIL = 'quotation_id';
  END IF;
  v_applied := app.quote_apply_response(v_tenant, p_quotation_id, p_action, 'Sandbox Buyer',
    coalesce(p_message, CASE WHEN p_action = 'request_changes' THEN 'Sandbox: please revise the pricing.' END), 'sandbox');
  RETURN QUERY SELECT q.id, q.quote_number, q.revision, q.status, v_applied, q.updated_at
  FROM public.quotations q WHERE q.tenant_id = v_tenant AND q.id = p_quotation_id;
END;
$$;

-- Internal cost / margin: rows only for admin and operations managers, empty for every other role.
-- item_id IS NULL is the quote-level row.
CREATE FUNCTION app.quote_margins(p_quotation_ids uuid[])
RETURNS TABLE (quotation_id uuid, item_id uuid, cost_price numeric, margin_pct numeric)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT i.quotation_id, i.id, i.cost_price, i.margin_pct FROM public.quotation_items i
  WHERE i.tenant_id = app.current_tenant_id() AND i.quotation_id = ANY (p_quotation_ids)
    AND app.current_role() IN ('tenant_admin', 'operations_manager')
  UNION ALL
  SELECT q.id, NULL::uuid, q.cost_total, q.margin_pct FROM public.quotations q
  WHERE q.tenant_id = app.current_tenant_id() AND q.id = ANY (p_quotation_ids)
    AND app.current_role() IN ('tenant_admin', 'operations_manager');
$$;

CREATE FUNCTION app.quote_min_margin()
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE WHEN app.current_role() IN ('tenant_admin', 'operations_manager') THEN
    coalesce((SELECT s.min_margin_pct FROM public.quote_settings s WHERE s.tenant_id = app.current_tenant_id()), 10) END;
$$;

-- ===========================================================================
-- Public quote link (audit_writer login, no tenant context)
-- ===========================================================================

-- Token hash + slug -> one quote. Owner-run lookup returning ids only; callable by ledger_writer only.
CREATE FUNCTION app.public_quote_resolve(p_slug text, p_token_hash text)
RETURNS TABLE (tenant_id uuid, quotation_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT q.tenant_id, q.id
  FROM public.quotations q JOIN public.tenants t ON t.id = q.tenant_id
  WHERE p_token_hash ~ '^[0-9a-f]{64}$' AND q.public_token_hash = p_token_hash AND t.slug = p_slug
    AND q.public_token_revoked_at IS NULL AND q.deleted_at IS NULL
    AND q.status IN ('sent', 'revision_requested', 'accepted', 'converted');
$$;

-- Buyer-safe read. Unknown, revoked and superseded links all return NULL. An expired, unanswered
-- quote returns only its number and state. Output is an explicit allowlist: no cost, margin, floor,
-- internal notes, reservation, owner, or record ids. "server" is for signing images and is removed
-- by the DTO mapper before anything leaves the server.
CREATE FUNCTION app.public_quote_get(p_slug text, p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ref record;
  v_q public.quotations;
  v_t record;
  v_tp record;
  v_seller jsonb;
BEGIN
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'public quote access refused inside a tenant request' USING ERRCODE = '42501';
  END IF;
  SELECT r.tenant_id, r.quotation_id INTO v_ref FROM app.public_quote_resolve(p_slug, p_token_hash) r;
  IF v_ref.quotation_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.set_config('app.public_link_tenant', v_ref.tenant_id::text, true);
  SELECT q.* INTO v_q FROM public.quotations q WHERE q.tenant_id = v_ref.tenant_id AND q.id = v_ref.quotation_id;
  SELECT t.name, t.legal_name, t.country_code, t.quote_footer, t.accent_color, t.logo_path, t.timezone INTO v_t
  FROM public.tenants t WHERE t.id = v_ref.tenant_id;
  v_seller := jsonb_build_object('name', v_t.name, 'legal_name', v_t.legal_name, 'country_code', v_t.country_code,
                                 'accent_color', v_t.accent_color);
  IF v_q.status IN ('sent', 'revision_requested') AND v_q.expires_at <= pg_catalog.now() THEN
    RETURN jsonb_build_object('state', 'expired', 'quote_number', v_q.quote_number, 'expires_at', v_q.expires_at, 'seller', v_seller,
      'server', jsonb_build_object('tenant_id', v_ref.tenant_id, 'logo_path', v_t.logo_path, 'timezone', v_t.timezone, 'images', '[]'::jsonb));
  END IF;
  SELECT tp.config INTO v_tp FROM public.tax_profiles tp WHERE tp.tenant_id = v_ref.tenant_id AND tp.id = v_q.tax_profile_id;
  RETURN jsonb_build_object(
    'state', CASE v_q.status WHEN 'sent' THEN 'open' WHEN 'converted' THEN 'accepted' ELSE v_q.status END,
    'quote_number', v_q.quote_number, 'revision', v_q.revision, 'sent_at', v_q.sent_at, 'expires_at', v_q.expires_at,
    'accepted_at', v_q.accepted_at, 'accepted_by_name', v_q.accepted_by_name, 'buyer_message', v_q.buyer_message,
    'seller', v_seller || jsonb_build_object('tax_id', v_tp.config->>'tax_id', 'footer', v_t.quote_footer),
    'buyer', v_q.buyer, 'billing_address', v_q.billing_address, 'shipping_address', v_q.shipping_address,
    'currency', v_q.currency, 'tax_regime', v_q.tax_regime, 'prices_include_tax', v_q.prices_include_tax,
    'place_of_supply', v_q.place_of_supply, 'reverse_charge', v_q.reverse_charge,
    'buyer_notes', v_q.buyer_notes, 'terms', v_q.terms, 'show_images', v_q.show_images, 'show_mrp', v_q.show_mrp,
    'subtotal', v_q.subtotal::text, 'discount_total', v_q.discount_total::text, 'tax_total', v_q.tax_total::text,
    'rounding_adjustment', v_q.rounding_adjustment::text, 'grand_total', v_q.grand_total::text,
    'tax_breakdown', (SELECT coalesce(jsonb_agg(jsonb_build_object('code', b->>'code', 'rate', b->>'rate',
        'taxable_value', b->>'taxable_value', 'amount', b->>'amount')), '[]'::jsonb)
      FROM jsonb_array_elements(app.doc_tax_breakdown((
        SELECT coalesce(jsonb_agg(jsonb_build_object('taxable_value', i.taxable_value, 'tax_components', i.tax_components)), '[]'::jsonb)
        FROM public.quotation_items i WHERE i.tenant_id = v_q.tenant_id AND i.quotation_id = v_q.id))) b),
    'lines', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'line_no', i.line_no, 'sku', i.sku, 'description', i.description, 'hsn_sac', i.hsn_sac, 'uom', i.uom,
        'quantity', i.quantity::text, 'mrp', CASE WHEN v_q.show_mrp THEN i.mrp::text END, 'unit_price', i.buyer_unit_price::text,
        'discount', i.discount::text, 'taxable_value', i.taxable_value::text, 'tax_rate', i.tax_rate::text,
        'tax_amount', i.tax_amount::text, 'line_total', i.line_total::text) ORDER BY i.line_no), '[]'::jsonb)
      FROM public.quotation_items i WHERE i.tenant_id = v_q.tenant_id AND i.quotation_id = v_q.id),
    'server', jsonb_build_object('tenant_id', v_ref.tenant_id, 'logo_path', v_t.logo_path, 'timezone', v_t.timezone,
      'images', CASE WHEN v_q.show_images THEN (
        SELECT coalesce(jsonb_agg(jsonb_build_object('line_no', i.line_no, 'path', pi.storage_path) ORDER BY i.line_no), '[]'::jsonb)
        FROM public.quotation_items i
        CROSS JOIN LATERAL (SELECT x.storage_path FROM public.product_images x
                            WHERE x.tenant_id = i.tenant_id AND x.product_id = i.product_id
                            ORDER BY x.sort_order, x.created_at LIMIT 1) pi
        WHERE i.tenant_id = v_q.tenant_id AND i.quotation_id = v_q.id)
        ELSE '[]'::jsonb END));
END;
$$;

-- Buyer response. Quote status, deal stage, optional stock hold, notification and the public_link
-- audit row commit together. A repeat returns applied = false and writes nothing, so the number of
-- audit rows per quote revision is bounded whatever the traffic.
CREATE FUNCTION app.public_quote_respond(p_slug text, p_token_hash text, p_action text, p_name text, p_message text, p_metadata jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_ref record;
  v_q public.quotations;
  v_before text;
BEGIN
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'public quote access refused inside a tenant request' USING ERRCODE = '42501';
  END IF;
  SELECT r.tenant_id, r.quotation_id INTO v_ref FROM app.public_quote_resolve(p_slug, p_token_hash) r;
  IF v_ref.quotation_id IS NULL THEN
    RAISE EXCEPTION 'quotation link is not valid' USING ERRCODE = 'OM053', DETAIL = 'unavailable';
  END IF;
  PERFORM pg_catalog.set_config('app.public_link_tenant', v_ref.tenant_id::text, true);
  -- The token is re-checked under the row lock: a concurrent revoke / revision wins.
  SELECT q.* INTO v_q FROM public.quotations q
  WHERE q.tenant_id = v_ref.tenant_id AND q.id = v_ref.quotation_id AND q.public_token_hash = p_token_hash
    AND q.public_token_revoked_at IS NULL AND q.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'quotation link is not valid' USING ERRCODE = 'OM053', DETAIL = 'unavailable';
  END IF;
  v_before := v_q.status;
  IF NOT app.quote_apply_response(v_ref.tenant_id, v_ref.quotation_id, p_action, p_name, p_message, 'public') THEN
    RETURN jsonb_build_object('applied', false, 'quote_number', v_q.quote_number,
      'state', CASE v_q.status WHEN 'converted' THEN 'accepted' ELSE v_q.status END);
  END IF;
  SELECT q.* INTO v_q FROM public.quotations q WHERE q.tenant_id = v_ref.tenant_id AND q.id = v_ref.quotation_id;
  PERFORM app.audit_log_nonsession('public_link',
    CASE p_action WHEN 'accept' THEN 'quote.accepted' ELSE 'quote.revision_requested' END,
    'quotation', v_q.id::text, v_ref.tenant_id,
    CASE p_action WHEN 'accept' THEN 'Quote ' || v_q.quote_number || ' accepted by the buyer'
                  ELSE 'Buyer requested changes on quote ' || v_q.quote_number END,
    'success', jsonb_build_object('status', v_before), jsonb_build_object('status', v_q.status, 'revision', v_q.revision),
    CASE WHEN jsonb_typeof(p_metadata) = 'object' AND pg_catalog.char_length(p_metadata::text) <= 2000 THEN p_metadata ELSE '{}'::jsonb END,
    NULL);
  RETURN jsonb_build_object('applied', true, 'quote_number', v_q.quote_number, 'state', v_q.status);
END;
$$;

-- 014/015 function; the action allowlist gains quote.revision_requested.
CREATE OR REPLACE FUNCTION app.audit_log_nonsession(
  p_actor_type text,
  p_action text,
  p_entity_type text,
  p_entity_id text,
  p_tenant_id uuid,
  p_summary text,
  p_status text,
  p_old_values jsonb,
  p_new_values jsonb,
  p_metadata jsonb,
  p_actor_user_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_actor_type NOT IN ('system', 'webhook', 'public_link') THEN
    RAISE EXCEPTION 'actor type not allowed for non-session audit' USING ERRCODE = '42501';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('success', 'denied', 'failed') THEN
    RAISE EXCEPTION 'invalid audit status' USING ERRCODE = '22023';
  END IF;
  IF p_action NOT IN (
    'auth.login_failed', 'auth.login', 'auth.logout', 'auth.access_denied',
    'quote.accepted', 'quote.revision_requested', 'quote.converted', 'webhook.received'
  ) THEN
    RAISE EXCEPTION 'action not allowed for non-session audit' USING ERRCODE = '42501';
  END IF;
  IF p_actor_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'non-session audit cannot set an actor' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM app.verified_context()) THEN
    RAISE EXCEPTION 'non-session audit refused inside a tenant request' USING ERRCODE = '42501';
  END IF;

  v_id := pg_catalog.gen_random_uuid();
  INSERT INTO public.audit_logs (
    id, tenant_id, actor_user_id, actor_type, action, entity_type, entity_id,
    summary, status, old_values, new_values, metadata
  ) VALUES (
    v_id, p_tenant_id, NULL, p_actor_type, p_action, p_entity_type, p_entity_id,
    p_summary, p_status,
    coalesce(p_old_values, '{}'::jsonb),
    coalesce(p_new_values, '{}'::jsonb),
    coalesce(p_metadata, '{}'::jsonb)
  );
  RETURN v_id;
END;
$$;

DROP POLICY audit_logs_writer_insert ON public.audit_logs;
CREATE POLICY audit_logs_writer_insert ON public.audit_logs
  FOR INSERT TO audit_writer
  WITH CHECK (
    actor_type IN ('system', 'webhook', 'public_link')
    AND actor_user_id IS NULL
    AND impersonator_id IS NULL
    AND status IN ('success', 'denied', 'failed')
    AND action IN (
      'auth.login_failed', 'auth.login', 'auth.logout', 'auth.access_denied',
      'quote.accepted', 'quote.revision_requested', 'quote.converted', 'webhook.received'
    )
  );

DROP FUNCTION app.rpc_quote_convert_stub(uuid, text);

-- ===========================================================================
-- Entity history: reps also see quotes linked straight to an assigned lead / B2B account, and their own
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.entity_history_assigned(p_entity_type text, p_entity_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN app.current_role() IS DISTINCT FROM 'sales_rep' THEN true
    WHEN p_entity_type = 'crm_lead' THEN EXISTS (
      SELECT 1 FROM public.crm_leads l
      WHERE l.tenant_id = app.current_tenant_id() AND l.id::text = p_entity_id
        AND l.assigned_user_id = app.current_app_user_id() AND l.deleted_at IS NULL)
    WHEN p_entity_type = 'crm_deal' THEN EXISTS (
      SELECT 1 FROM public.crm_deals d
      WHERE d.tenant_id = app.current_tenant_id() AND d.id::text = p_entity_id
        AND d.assigned_user_id = app.current_app_user_id() AND d.deleted_at IS NULL)
    WHEN p_entity_type = 'crm_contact' THEN EXISTS (
      SELECT 1 FROM public.crm_contacts c
      LEFT JOIN public.crm_leads l ON l.tenant_id = c.tenant_id AND l.id = c.lead_id AND l.deleted_at IS NULL
      LEFT JOIN public.b2b_accounts a ON a.tenant_id = c.tenant_id AND a.id = c.b2b_account_id AND a.deleted_at IS NULL
      WHERE c.tenant_id = app.current_tenant_id() AND c.id::text = p_entity_id AND c.deleted_at IS NULL
        AND (l.assigned_user_id = app.current_app_user_id() OR a.assigned_user_id = app.current_app_user_id()))
    WHEN p_entity_type = 'quotation' THEN EXISTS (
      SELECT 1 FROM public.quotations q
      WHERE q.tenant_id = app.current_tenant_id() AND q.id::text = p_entity_id AND q.deleted_at IS NULL
        AND app.quote_in_rep_scope(q.tenant_id, q.id, app.current_app_user_id()))
    ELSE false
  END;
$$;

-- 018 function; operations managers also see price list history.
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
      'pos_session', 'exchange_rate', 'quotation', 'crm_lead', 'crm_deal', 'crm_contact', 'price_list', 'shipment', 'notification'
    )
    WHEN 'warehouse_staff' THEN p_entity_type IN (
      'product', 'order', 'shipment', 'stock_ledger', 'stock_transfer', 'warehouse')
    WHEN 'sales_rep' THEN p_entity_type IN ('quotation', 'crm_lead', 'crm_deal', 'crm_contact')
    ELSE false
  END;
$$;

-- ===========================================================================
-- Funnel view: base-currency value, expired quotes, and sales reps limited to their own quotes
-- (the view runs as ai_view_owner, so app_runtime's restrictive policies do not reach it).
-- ===========================================================================
CREATE OR REPLACE VIEW public.v_crm_quote_funnel AS
SELECT
  q.tenant_id,
  q.status,
  count(*) AS quote_count,
  sum(coalesce(q.base_grand_total, q.grand_total)) AS pipeline_value,
  count(*) FILTER (WHERE q.status = 'sent' AND q.expires_at <= now()) AS expired_count
FROM public.quotations q
WHERE q.deleted_at IS NULL
  AND q.tenant_id = (SELECT app.current_tenant_id())
  AND (SELECT app.current_role()) IS DISTINCT FROM 'warehouse_staff'
  AND ((SELECT app.current_role()) IS DISTINCT FROM 'sales_rep'
       OR q.assigned_user_id = (SELECT app.current_app_user_id())
       OR q.created_by = (SELECT app.current_app_user_id()))
GROUP BY q.tenant_id, q.status;
REVOKE ALL ON public.v_crm_quote_funnel FROM app_runtime;
GRANT SELECT ON public.v_crm_quote_funnel TO app_runtime, ai_readonly;

-- ===========================================================================
-- Ownership + EXECUTE
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO ledger_writer;
ALTER FUNCTION app.quote_lock(uuid, uuid, text, timestamptz) OWNER TO ledger_writer;
ALTER FUNCTION app.quote_apply_margin(uuid, uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.quote_snapshot(uuid, uuid) OWNER TO ledger_writer;
ALTER FUNCTION app.quote_advance_deal(uuid, uuid, text) OWNER TO ledger_writer;
ALTER FUNCTION app.quote_reserve(uuid, uuid, text) OWNER TO ledger_writer;
ALTER FUNCTION app.quote_release(uuid, uuid, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.quote_apply_response(uuid, uuid, text, text, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_quote_save(jsonb, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_quote_transition(uuid, timestamptz, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_quote_margin_decide(uuid, timestamptz, boolean, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_quote_send(uuid, timestamptz, text, timestamptz) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_quote_convert(uuid, timestamptz, text, uuid, date, boolean, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.rpc_quote_sandbox_respond(uuid, text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.quote_margins(uuid[]) OWNER TO ledger_writer;
ALTER FUNCTION app.quote_min_margin() OWNER TO ledger_writer;
ALTER FUNCTION app.public_quote_get(text, text) OWNER TO ledger_writer;
ALTER FUNCTION app.public_quote_respond(text, text, text, text, text, jsonb) OWNER TO ledger_writer;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;

REVOKE ALL ON FUNCTION
  app.quote_in_rep_scope(uuid, uuid, uuid), app.quote_lock(uuid, uuid, text, timestamptz), app.quote_apply_margin(uuid, uuid),
  app.quote_snapshot(uuid, uuid), app.quote_advance_deal(uuid, uuid, text), app.quote_reserve(uuid, uuid, text),
  app.quote_release(uuid, uuid, text, text), app.quote_apply_response(uuid, uuid, text, text, text, text),
  app.public_quote_resolve(text, text), app.public_quote_get(text, text),
  app.public_quote_respond(text, text, text, text, text, jsonb),
  app.feature_enabled(text), app.is_workspace_member(uuid), app.quote_margins(uuid[]), app.quote_min_margin(),
  app.rpc_quote_save(jsonb, text), app.rpc_quote_transition(uuid, timestamptz, text, text),
  app.rpc_quote_margin_decide(uuid, timestamptz, boolean, text), app.rpc_quote_send(uuid, timestamptz, text, timestamptz),
  app.rpc_quote_convert(uuid, timestamptz, text, uuid, date, boolean, text, text),
  app.rpc_quote_sandbox_respond(uuid, text, text),
  app.tg_feature_gate(), app.tg_crm_rules(), app.tg_crm_deal_stage(), app.tg_quotation_revisions_immutable()
FROM PUBLIC, anon, authenticated, service_role, app_login, app_runtime, sync_worker, audit_writer;
GRANT EXECUTE ON FUNCTION
  app.feature_enabled(text), app.is_workspace_member(uuid), app.quote_margins(uuid[]), app.quote_min_margin(),
  app.rpc_quote_save(jsonb, text), app.rpc_quote_transition(uuid, timestamptz, text, text),
  app.rpc_quote_margin_decide(uuid, timestamptz, boolean, text), app.rpc_quote_send(uuid, timestamptz, text, timestamptz),
  app.rpc_quote_convert(uuid, timestamptz, text, uuid, date, boolean, text, text),
  app.rpc_quote_sandbox_respond(uuid, text, text),
  -- Read-only, SECURITY INVOKER: the pricing helper converts catalog prices with the same rate table.
  app.fx_rate(uuid, text, text)
TO app_runtime;
GRANT EXECUTE ON FUNCTION app.quote_in_rep_scope(uuid, uuid, uuid), app.is_workspace_member(uuid),
  app.public_quote_resolve(text, text) TO ledger_writer;
-- The audit function refuses to run inside a tenant request, so this grant only serves public links.
GRANT EXECUTE ON FUNCTION app.audit_log_nonsession(text, text, text, text, uuid, text, text, jsonb, jsonb, jsonb, uuid) TO ledger_writer;
-- The whole public surface.
GRANT EXECUTE ON FUNCTION app.public_quote_get(text, text), app.public_quote_respond(text, text, text, text, text, jsonb) TO audit_writer;

-- ===========================================================================
-- Table privileges
-- ===========================================================================
GRANT SELECT, INSERT, UPDATE ON public.quotations TO ledger_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.quotation_items TO ledger_writer;
GRANT SELECT, INSERT ON public.quotation_revisions TO ledger_writer;
GRANT SELECT, UPDATE (stage, closed_at, updated_at) ON public.crm_deals TO ledger_writer;
GRANT SELECT ON public.crm_leads, public.crm_contacts, public.price_lists, public.quote_settings, public.product_images TO ledger_writer;
GRANT SELECT, INSERT ON public.notifications TO ledger_writer;
GRANT SELECT (slug, quote_footer, accent_color, logo_path, timezone, sandbox_mode) ON public.tenants TO ledger_writer;

ALTER TABLE public.quote_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quote_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY quote_settings_tenant_isolation ON public.quote_settings FOR ALL
  USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['crm_leads', 'crm_contacts', 'crm_deals', 'crm_activities', 'price_lists', 'price_list_items',
                             'quotations', 'quotation_items', 'quotation_revisions', 'quote_settings'] LOOP
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated, app_runtime', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
  -- Public-link transactions (pinned to one tenant by app.sync_runner_scope).
  FOREACH tbl IN ARRAY ARRAY['crm_deals', 'quotations', 'quotation_items', 'notifications', 'product_images'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO ledger_writer '
      'USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)))',
      tbl || '_ledger_public_link', tbl);
  END LOOP;
END $$;

-- CRM master data: plain tables written by server actions (guards + restrictive policies below).
GRANT SELECT ON public.crm_leads, public.crm_contacts, public.crm_deals, public.crm_activities, public.price_lists,
  public.price_list_items TO app_runtime;
GRANT INSERT (id, tenant_id, title, status, source, assigned_user_id, company_name, notes, b2b_account_id, price_list_id)
  ON public.crm_leads TO app_runtime;
GRANT UPDATE (title, status, source, assigned_user_id, company_name, notes, b2b_account_id, price_list_id, deleted_at)
  ON public.crm_leads TO app_runtime;
GRANT INSERT (id, tenant_id, lead_id, b2b_account_id, email, phone, full_name, job_title, is_primary) ON public.crm_contacts TO app_runtime;
GRANT UPDATE (lead_id, b2b_account_id, email, phone, full_name, job_title, is_primary, deleted_at) ON public.crm_contacts TO app_runtime;
GRANT INSERT (id, tenant_id, lead_id, b2b_account_id, name, stage, amount, currency, assigned_user_id, expected_close_date, notes, lost_reason)
  ON public.crm_deals TO app_runtime;
GRANT UPDATE (lead_id, b2b_account_id, name, stage, amount, currency, assigned_user_id, expected_close_date, notes, lost_reason, deleted_at)
  ON public.crm_deals TO app_runtime;
GRANT INSERT (id, tenant_id, deal_id, lead_id, b2b_account_id, quotation_id, activity_type, subject, notes, due_at, completed_at)
  ON public.crm_activities TO app_runtime;
GRANT UPDATE (subject, notes, due_at, completed_at) ON public.crm_activities TO app_runtime;
GRANT INSERT (id, tenant_id, name, currency, is_default, description, is_active) ON public.price_lists TO app_runtime;
GRANT UPDATE (name, is_default, description, is_active) ON public.price_lists TO app_runtime;
GRANT INSERT (tenant_id, price_list_id, product_id, min_qty, unit_price), DELETE ON public.price_list_items TO app_runtime;
GRANT INSERT (price_list_id, assigned_user_id), UPDATE (price_list_id, assigned_user_id) ON public.b2b_accounts TO app_runtime;

-- Quotations: read-only, and never the cost / margin figures or the link hash.
GRANT SELECT (id, tenant_id, quote_number, revision, deal_id, lead_id, contact_id, b2b_account_id, price_list_id, warehouse_id,
  assigned_user_id, created_by, status, currency, expires_at, buyer, billing_address, shipping_address, buyer_notes, internal_notes,
  terms, tax_profile_id, tax_regime, prices_include_tax, place_of_supply, reverse_charge, subtotal, discount_total, tax_total,
  rounding_adjustment, grand_total, base_currency, exchange_rate, base_grand_total, show_images, show_mrp, margin_status,
  margin_decision, margin_decided_by, margin_decided_at, margin_decision_note, requires_margin_approval, has_public_link, sent_at,
  accepted_at, accepted_by_name, accepted_via, revision_requested_at, buyer_message, reserve_on_accept, reservation_state,
  converted_kind, converted_order_id, converted_invoice_id, converted_at, deleted_at, created_at, updated_at)
  ON public.quotations TO app_runtime;
GRANT SELECT (id, tenant_id, quotation_id, line_no, product_id, sku, description, hsn_sac, uom, quantity, mrp, list_unit_price,
  price_source, buyer_unit_price, discount, taxable_value, tax_rate, tax_amount, tax_components, line_total, created_at)
  ON public.quotation_items TO app_runtime;
GRANT SELECT ON public.quotation_revisions TO app_runtime;
-- quote_settings.min_margin_pct is write-only here; admin / ops read it through app.quote_min_margin().
GRANT SELECT (tenant_id, validity_days, reserve_on_accept, default_terms, created_at, updated_at) ON public.quote_settings TO app_runtime;
GRANT INSERT (tenant_id, min_margin_pct, validity_days, reserve_on_accept, default_terms),
  UPDATE (min_margin_pct, validity_days, reserve_on_accept, default_terms) ON public.quote_settings TO app_runtime;

-- ===========================================================================
-- sales_rep RLS (restrictive, on top of tenant isolation). warehouse_staff: no CRM at all.
-- viewer: read only. Sub-selects run under the caller's own policies.
-- ===========================================================================
CREATE POLICY crm_leads_read_scope ON public.crm_leads AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR ((SELECT app.current_role()) = 'sales_rep' AND assigned_user_id = (SELECT app.current_app_user_id())));
CREATE POLICY crm_deals_read_scope ON public.crm_deals AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR ((SELECT app.current_role()) = 'sales_rep' AND assigned_user_id = (SELECT app.current_app_user_id())));
CREATE POLICY crm_contacts_read_scope ON public.crm_contacts AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR ((SELECT app.current_role()) = 'sales_rep' AND (
           EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = crm_contacts.tenant_id AND l.id = crm_contacts.lead_id AND l.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = crm_contacts.tenant_id AND a.id = crm_contacts.b2b_account_id
                      AND a.assigned_user_id = (SELECT app.current_app_user_id()) AND a.deleted_at IS NULL))));
CREATE POLICY quotations_read_scope ON public.quotations AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR ((SELECT app.current_role()) = 'sales_rep' AND (
           assigned_user_id = (SELECT app.current_app_user_id())
           OR created_by = (SELECT app.current_app_user_id())
           OR EXISTS (SELECT 1 FROM public.crm_deals d WHERE d.tenant_id = quotations.tenant_id AND d.id = quotations.deal_id AND d.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = quotations.tenant_id AND l.id = quotations.lead_id AND l.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = quotations.tenant_id AND a.id = quotations.b2b_account_id
                      AND a.assigned_user_id = (SELECT app.current_app_user_id()) AND a.deleted_at IS NULL))));
CREATE POLICY quotation_items_read_scope ON public.quotation_items AS RESTRICTIVE FOR SELECT TO app_runtime
  USING (EXISTS (SELECT 1 FROM public.quotations q WHERE q.tenant_id = quotation_items.tenant_id AND q.id = quotation_items.quotation_id));
CREATE POLICY quotation_revisions_read_scope ON public.quotation_revisions AS RESTRICTIVE FOR SELECT TO app_runtime
  USING (EXISTS (SELECT 1 FROM public.quotations q WHERE q.tenant_id = quotation_revisions.tenant_id AND q.id = quotation_revisions.quotation_id));
CREATE POLICY crm_activities_read_scope ON public.crm_activities AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR ((SELECT app.current_role()) = 'sales_rep' AND (
           EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = crm_activities.tenant_id AND l.id = crm_activities.lead_id AND l.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM public.crm_deals d WHERE d.tenant_id = crm_activities.tenant_id AND d.id = crm_activities.deal_id AND d.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM public.quotations q WHERE q.tenant_id = crm_activities.tenant_id AND q.id = crm_activities.quotation_id AND q.deleted_at IS NULL)
           OR EXISTS (SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = crm_activities.tenant_id AND a.id = crm_activities.b2b_account_id
                      AND a.assigned_user_id = (SELECT app.current_app_user_id()) AND a.deleted_at IS NULL)
           OR (lead_id IS NULL AND deal_id IS NULL AND quotation_id IS NULL AND b2b_account_id IS NULL
               AND created_by = (SELECT app.current_app_user_id())))));

-- Writes: the row must be assigned to the rep before and after, so a rep cannot take or give away records.
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['crm_leads', 'crm_deals'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO app_runtime WITH CHECK ('
      '(SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'') OR ((SELECT app.current_role()) = ''sales_rep'' '
      'AND assigned_user_id = (SELECT app.current_app_user_id())))', tbl || '_write_scope_insert', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO app_runtime USING ('
      '(SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'') OR ((SELECT app.current_role()) = ''sales_rep'' '
      'AND assigned_user_id = (SELECT app.current_app_user_id()))) WITH CHECK ('
      '(SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'') OR ((SELECT app.current_role()) = ''sales_rep'' '
      'AND assigned_user_id = (SELECT app.current_app_user_id())))', tbl || '_write_scope_update', tbl);
  END LOOP;
END $$;
-- The SELECT policy already limits which contacts / activities a rep can reach in an UPDATE.
CREATE POLICY crm_contacts_write_scope_insert ON public.crm_contacts AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager')
    OR ((SELECT app.current_role()) = 'sales_rep' AND (lead_id IS NOT NULL OR b2b_account_id IS NOT NULL)
        AND (lead_id IS NULL OR EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = crm_contacts.tenant_id AND l.id = crm_contacts.lead_id))
        AND (b2b_account_id IS NULL
          OR EXISTS (SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = crm_contacts.tenant_id
             AND a.id = crm_contacts.b2b_account_id AND a.assigned_user_id = (SELECT app.current_app_user_id()))
          OR EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = crm_contacts.tenant_id
             AND l.id = crm_contacts.lead_id AND l.b2b_account_id = crm_contacts.b2b_account_id))));
CREATE POLICY crm_contacts_write_scope_update ON public.crm_contacts AS RESTRICTIVE FOR UPDATE TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'sales_rep'))
  WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager')
    OR ((SELECT app.current_role()) = 'sales_rep' AND (lead_id IS NOT NULL OR b2b_account_id IS NOT NULL)
        AND (lead_id IS NULL OR EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = crm_contacts.tenant_id AND l.id = crm_contacts.lead_id))
        AND (b2b_account_id IS NULL
          OR EXISTS (SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = crm_contacts.tenant_id
             AND a.id = crm_contacts.b2b_account_id AND a.assigned_user_id = (SELECT app.current_app_user_id()))
          OR EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = crm_contacts.tenant_id
             AND l.id = crm_contacts.lead_id AND l.b2b_account_id = crm_contacts.b2b_account_id))));
CREATE POLICY crm_activities_write_scope_insert ON public.crm_activities AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager')
    OR ((SELECT app.current_role()) = 'sales_rep' AND (b2b_account_id IS NULL
          OR EXISTS (SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = crm_activities.tenant_id
             AND a.id = crm_activities.b2b_account_id AND a.assigned_user_id = (SELECT app.current_app_user_id()))
          OR EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = crm_activities.tenant_id
             AND l.id = crm_activities.lead_id AND l.b2b_account_id = crm_activities.b2b_account_id)
          OR EXISTS (SELECT 1 FROM public.crm_deals d WHERE d.tenant_id = crm_activities.tenant_id
             AND d.id = crm_activities.deal_id AND d.b2b_account_id = crm_activities.b2b_account_id))));
CREATE POLICY crm_activities_write_scope_update ON public.crm_activities AS RESTRICTIVE FOR UPDATE TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'sales_rep'))
  WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager')
    OR ((SELECT app.current_role()) = 'sales_rep' AND (b2b_account_id IS NULL
          OR EXISTS (SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = crm_activities.tenant_id
             AND a.id = crm_activities.b2b_account_id AND a.assigned_user_id = (SELECT app.current_app_user_id()))
          OR EXISTS (SELECT 1 FROM public.crm_leads l WHERE l.tenant_id = crm_activities.tenant_id
             AND l.id = crm_activities.lead_id AND l.b2b_account_id = crm_activities.b2b_account_id)
          OR EXISTS (SELECT 1 FROM public.crm_deals d WHERE d.tenant_id = crm_activities.tenant_id
             AND d.id = crm_activities.deal_id AND d.b2b_account_id = crm_activities.b2b_account_id))));

-- Price lists: admin / ops write; every role that can quote or review reads. Warehouse staff do not.
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['price_lists', 'price_list_items'] LOOP
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'', ''sales_rep'', ''viewer''))', tbl || '_read_scope', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO app_runtime '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))', tbl || '_write_roles_insert', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'')) '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))', tbl || '_write_roles_update', tbl);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR DELETE TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))', tbl || '_write_roles_delete', tbl);
  END LOOP;
END $$;
CREATE POLICY quote_settings_read_scope ON public.quote_settings AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'sales_rep', 'viewer'));
CREATE POLICY quote_settings_admin_insert ON public.quote_settings AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK ((SELECT app.current_role()) = 'tenant_admin');
CREATE POLICY quote_settings_admin_update ON public.quote_settings AS RESTRICTIVE FOR UPDATE TO app_runtime
  USING ((SELECT app.current_role()) = 'tenant_admin') WITH CHECK ((SELECT app.current_role()) = 'tenant_admin');

-- ===========================================================================
-- Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
  tbl text;
BEGIN
  IF has_column_privilege('app_runtime', 'public.quotation_items', 'cost_price', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.quotation_items', 'margin_pct', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.quotations', 'margin_pct', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.quotations', 'cost_total', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.quotations', 'public_token_hash', 'SELECT')
     OR has_column_privilege('app_runtime', 'public.quote_settings', 'min_margin_pct', 'SELECT') THEN
    RAISE EXCEPTION 'app_runtime must not read quote cost, margin, floor or link hash directly';
  END IF;
  FOREACH tbl IN ARRAY ARRAY['quotations', 'quotation_items', 'quotation_revisions'] LOOP
    IF has_table_privilege('app_runtime', 'public.' || tbl, 'INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_any_column_privilege('app_runtime', 'public.' || tbl, 'INSERT,UPDATE') THEN
      RAISE EXCEPTION 'app_runtime must not write public.% directly', tbl;
    END IF;
  END LOOP;
  -- audit_writer (the public-link login) executes these two functions and nothing else of 5B.
  FOR r IN
    SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'app' AND (p.proname LIKE 'rpc\_%' OR p.proname LIKE '%quote%')
      AND p.proname NOT IN ('public_quote_get', 'public_quote_respond')
      AND has_function_privilege('audit_writer', p.oid, 'EXECUTE')
  LOOP
    RAISE EXCEPTION 'audit_writer must not execute app.%', r.proname;
  END LOOP;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['quotations', 'quotation_items', 'crm_leads', 'crm_deals', 'tenants', 'products', 'notifications']) t
             WHERE has_any_column_privilege('audit_writer', 'public.' || t, 'SELECT,INSERT,UPDATE')) THEN
    RAISE EXCEPTION 'audit_writer must not hold table privileges on business tables';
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
END $$;
