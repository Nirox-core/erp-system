-- Phase 1 security hardening v2 (rls-security-auditor + code-gate-auditor findings)
--
--  H1  Non-privileged LOGIN role `app_login` (RESET ROLE lands on a role with no table rights),
--      signed + one-shot tenant context (set_config forgery -> context reads as NULL -> deny),
--      role derived from tenant_memberships in the DB (never trusted from the app).
--  H2  stock_ledger writable only through app.rpc_stock_ledger_adjust (SECURITY DEFINER owned by
--      non-bypass `ledger_writer`), plus CHECK constraints and idempotency param-mismatch guard.
--  M1  Billing / quota / numbering / membership-escalation tables read-only to tenant sessions.
--  M2  Platform admins live in `platform_admins`, never in tenant_memberships.
--  Q5  users.auth_user_id / email no longer writable from tenant sessions (account takeover chain).
--  M3  Same-tenant composite foreign keys (no cross-tenant references / existence oracle).
--  Q3  CHECK constraints on money, quantity, credit and period columns.
--  Q1  No hardcoded INR / IN defaults.
--  M4  Public quote/tracking token columns + unique indexes + revocation.
--  L4  notifications.dedupe_key NOT NULL; L7 tenant helper evaluated once per query; L8 key versions.
--  M6  Migration-time assertion that every public table has RLS enabled + forced + a policy.

-- ===========================================================================
-- H1: signed, one-shot request context
-- ===========================================================================
CREATE TABLE IF NOT EXISTS app.context_secret (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  secret bytea NOT NULL
);
REVOKE ALL ON app.context_secret FROM PUBLIC;

-- 256 bits from two v4 UUIDs (core gen_random_uuid, CSPRNG-backed); no pgcrypto schema dependency.
INSERT INTO app.context_secret (id, secret)
VALUES (
  true,
  decode(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex')
)
ON CONFLICT (id) DO NOTHING;

-- Internal: never granted to runtime roles (knowing it would allow forging contexts).
CREATE OR REPLACE FUNCTION app.context_sig(p_payload text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT encode(
    pg_catalog.sha256(s.secret || pg_catalog.convert_to(p_payload, 'UTF8') || s.secret),
    'hex'
  )
  FROM app.context_secret s
  WHERE s.id;
$$;
REVOKE ALL ON FUNCTION app.context_sig(text) FROM PUBLIC;

-- Old 2-arg setter trusted the caller's role; replaced by the membership-verified setter below.
DROP FUNCTION IF EXISTS app.set_request_context(uuid, text);

CREATE OR REPLACE FUNCTION app.set_request_context(p_user_id uuid, p_tenant_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text;
  v_payload text;
BEGIN
  IF p_user_id IS NULL OR p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'user and tenant are required' USING ERRCODE = '22023';
  END IF;

  -- One-shot per transaction: injected SQL cannot re-target an established context.
  IF coalesce(current_setting('app.ctx_sig', true), '') <> '' THEN
    RAISE EXCEPTION 'request context already set for this transaction' USING ERRCODE = '42501';
  END IF;

  SELECT tm.role::text INTO v_role
  FROM public.tenant_memberships tm
  JOIN public.users u ON u.id = tm.user_id
  WHERE tm.user_id = p_user_id
    AND tm.tenant_id = p_tenant_id
    AND u.deleted_at IS NULL;

  IF v_role IS NULL THEN
    RAISE EXCEPTION 'no active membership for this tenant' USING ERRCODE = '42501';
  END IF;

  v_payload := p_tenant_id::text || '|' || p_user_id::text || '|' || v_role;

  PERFORM pg_catalog.set_config('app.current_tenant_id', p_tenant_id::text, true);
  PERFORM pg_catalog.set_config('app.current_user_id', p_user_id::text, true);
  PERFORM pg_catalog.set_config('app.current_role', v_role, true);
  PERFORM pg_catalog.set_config('app.ctx_sig', app.context_sig(v_payload), true);

  RETURN v_role;
END;
$$;

-- Returns the payload only when its signature verifies; otherwise NULL (fail closed).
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
  v_s text := coalesce(current_setting('app.ctx_sig', true), '');
BEGIN
  IF v_t = '' OR v_u = '' OR v_r = '' OR v_s = '' THEN
    RETURN;
  END IF;
  IF v_s IS DISTINCT FROM app.context_sig(v_t || '|' || v_u || '|' || v_r) THEN
    RETURN;
  END IF;
  tenant_id := v_t::uuid;
  user_id := v_u::uuid;
  role := v_r;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION app.verified_context() FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.current_tenant_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT vc.tenant_id FROM app.verified_context() vc;
$$;

CREATE OR REPLACE FUNCTION app.current_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT vc.role FROM app.verified_context() vc;
$$;

CREATE OR REPLACE FUNCTION app.current_app_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT vc.user_id FROM app.verified_context() vc;
$$;

-- L7: inlinable SQL wrapper; the scalar sub-select becomes an InitPlan evaluated once per query.
CREATE OR REPLACE FUNCTION app.tenant_matches(row_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT row_tenant_id IS NOT NULL
    AND row_tenant_id = (SELECT app.current_tenant_id());
$$;

REVOKE ALL ON FUNCTION app.current_tenant_id(), app.current_role(), app.current_app_user_id()
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.current_tenant_id(), app.current_role(), app.current_app_user_id()
  TO app_runtime, ai_readonly, ai_view_owner;
GRANT EXECUTE ON FUNCTION app.tenant_matches(uuid) TO app_runtime, ai_readonly, ai_view_owner;

-- Non-privileged LOGIN role for the Next.js server pool (password set out-of-band, see supabase/README.md).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_login') THEN
    CREATE ROLE app_login LOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$;

GRANT app_runtime TO app_login;
GRANT ai_readonly TO app_login;
GRANT USAGE ON SCHEMA app TO app_login;
REVOKE ALL ON FUNCTION app.set_request_context(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.set_request_context(uuid, uuid) TO app_login, service_role;

-- Re-point policies that called the helper directly so it is evaluated once per query.
DROP POLICY IF EXISTS tenants_tenant_scope ON public.tenants;
CREATE POLICY tenants_select_own ON public.tenants
  FOR SELECT USING (id = (SELECT app.current_tenant_id()));
CREATE POLICY tenants_update_own ON public.tenants
  FOR UPDATE
  USING (id = (SELECT app.current_tenant_id()))
  WITH CHECK (id = (SELECT app.current_tenant_id()));

DROP POLICY IF EXISTS users_select_same_tenant ON public.users;
DROP POLICY IF EXISTS users_update_same_tenant ON public.users;
CREATE POLICY users_select_same_tenant ON public.users
  FOR SELECT USING (
    id IN (SELECT tm.user_id FROM public.tenant_memberships tm
           WHERE tm.tenant_id = (SELECT app.current_tenant_id()))
  );
-- Only the signed-in user may edit their own profile row.
CREATE POLICY users_update_self ON public.users
  FOR UPDATE
  USING (id = (SELECT app.current_app_user_id()))
  WITH CHECK (id = (SELECT app.current_app_user_id()));

-- Analytics views: same definitions, helper evaluated once per query.
CREATE OR REPLACE VIEW public.v_sku_profitability AS
SELECT
  p.tenant_id,
  p.id AS product_id,
  p.sku,
  p.name,
  p.cost_price,
  p.selling_price,
  CASE
    WHEN p.selling_price IS NOT NULL AND p.cost_price IS NOT NULL AND p.selling_price > 0
    THEN ((p.selling_price - p.cost_price) / p.selling_price) * 100
    ELSE NULL
  END AS margin_pct
FROM public.products p
WHERE p.deleted_at IS NULL
  AND p.tenant_id = (SELECT app.current_tenant_id());

CREATE OR REPLACE VIEW public.v_channel_rto_metrics AS
SELECT
  o.tenant_id,
  o.channel,
  count(*) FILTER (WHERE o.status = 'rto') AS rto_count,
  count(*) AS order_count,
  CASE
    WHEN count(*) > 0
    THEN (count(*) FILTER (WHERE o.status = 'rto')::numeric / count(*)::numeric) * 100
    ELSE 0
  END AS rto_rate_pct
FROM public.orders o
WHERE o.deleted_at IS NULL
  AND o.tenant_id = (SELECT app.current_tenant_id())
GROUP BY o.tenant_id, o.channel;

CREATE OR REPLACE VIEW public.v_inventory_velocity AS
SELECT
  sl.tenant_id,
  sl.product_id,
  p.sku,
  sum(abs(sl.quantity_delta)) FILTER (WHERE sl.quantity_delta < 0) AS units_out_30d_hint,
  max(sl.created_at) AS last_movement_at
FROM public.stock_ledger sl
JOIN public.products p ON p.id = sl.product_id AND p.tenant_id = sl.tenant_id
WHERE sl.tenant_id = (SELECT app.current_tenant_id())
  AND sl.created_at >= (now() - interval '30 days')
GROUP BY sl.tenant_id, sl.product_id, p.sku;

CREATE OR REPLACE VIEW public.v_b2b_receivables_aging AS
SELECT
  i.tenant_id,
  i.id AS invoice_id,
  i.invoice_number,
  i.grand_total,
  i.status,
  i.created_at,
  (now()::date - i.created_at::date) AS age_days
FROM public.invoices i
WHERE i.deleted_at IS NULL
  AND i.status IN ('open', 'partially_paid', 'overdue')
  AND i.tenant_id = (SELECT app.current_tenant_id());

CREATE OR REPLACE VIEW public.v_freight_variances AS
SELECT
  fr.tenant_id,
  fr.shipment_id,
  fr.billed_amount,
  fr.expected_amount,
  fr.variance,
  fr.status
FROM public.freight_reconciliation fr
WHERE fr.tenant_id = (SELECT app.current_tenant_id());

CREATE OR REPLACE VIEW public.v_crm_quote_funnel AS
SELECT
  q.tenant_id,
  q.status,
  count(*) AS quote_count,
  sum(q.grand_total) AS pipeline_value
FROM public.quotations q
WHERE q.deleted_at IS NULL
  AND q.tenant_id = (SELECT app.current_tenant_id())
GROUP BY q.tenant_id, q.status;

-- ===========================================================================
-- M1 / M2 / Q5: narrow app_runtime write surface
-- ===========================================================================
-- Billing, quota, credit and numbering state: platform / billing-webhook / RPC paths only.
REVOKE INSERT, UPDATE, DELETE ON
  public.subscriptions, public.usage_counters, public.feature_flags,
  public.ai_credit_balances, public.invoice_number_series
FROM app_runtime;

-- Tenants: only branding fields are tenant-editable (slug / sandbox_mode / country are platform-managed).
REVOKE UPDATE ON public.tenants FROM app_runtime;
GRANT UPDATE (name, accent_color, logo_url, invoice_footer, quote_footer) ON public.tenants TO app_runtime;

-- Users: identity columns (auth_user_id, email) sync from Supabase Auth via the platform path only.
REVOKE INSERT, UPDATE ON public.users FROM app_runtime;
GRANT UPDATE (full_name) ON public.users TO app_runtime;

-- Platform admins are never a tenant membership role.
ALTER TABLE public.tenant_memberships
  ADD CONSTRAINT tenant_memberships_no_platform_role CHECK (role <> 'super_admin');

CREATE TABLE public.platform_admins (
  user_id uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE RESTRICT,
  granted_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_admins FORCE ROW LEVEL SECURITY;
-- Deny-all policy for every non-bypass role; only the definer helper below reads it.
CREATE POLICY platform_admins_deny_all ON public.platform_admins FOR ALL USING (false) WITH CHECK (false);
REVOKE ALL ON public.platform_admins FROM PUBLIC, anon, authenticated, app_runtime, ai_readonly;

CREATE OR REPLACE FUNCTION app.is_platform_admin(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.platform_admins pa
    JOIN public.users u ON u.id = pa.user_id
    WHERE pa.user_id = p_user_id AND u.deleted_at IS NULL
  );
$$;
REVOKE ALL ON FUNCTION app.is_platform_admin(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_platform_admin(uuid) TO app_login, service_role;

-- ===========================================================================
-- H2: stock_ledger only via the atomic RPC
-- ===========================================================================
REVOKE INSERT ON public.stock_ledger FROM app_runtime;

ALTER TABLE public.stock_ledger
  ALTER COLUMN idempotency_key SET NOT NULL,
  ADD CONSTRAINT stock_ledger_delta_nonzero CHECK (quantity_delta <> 0),
  ADD CONSTRAINT stock_ledger_balance_nonneg CHECK (balance_after >= 0),
  ADD CONSTRAINT stock_ledger_idempotency_nonempty CHECK (idempotency_key <> '');

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_writer') THEN
    CREATE ROLE ledger_writer NOLOGIN NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

GRANT ledger_writer TO postgres;
GRANT USAGE ON SCHEMA public, app TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.current_tenant_id(), app.tenant_matches(uuid), app.require_tenant()
  TO ledger_writer;
GRANT SELECT ON public.warehouses TO ledger_writer;
GRANT SELECT, UPDATE (updated_at) ON public.products TO ledger_writer;  -- UPDATE needed for FOR UPDATE
GRANT SELECT, INSERT ON public.stock_ledger TO ledger_writer;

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
  v_id uuid;
  v_balance numeric;
  v_existing record;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key = '' THEN
    RAISE EXCEPTION 'idempotency key required' USING ERRCODE = '22023';
  END IF;
  IF p_quantity_delta IS NULL OR p_quantity_delta = 0 THEN
    RAISE EXCEPTION 'quantity delta must be non-zero' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.warehouses
  WHERE id = p_warehouse_id AND tenant_id = v_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002';
  END IF;

  -- Serialise all mutations for this product before the idempotency check (no race on same key).
  PERFORM 1 FROM public.products
  WHERE id = p_product_id AND tenant_id = v_tenant AND deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002';
  END IF;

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

  SELECT coalesce(sum(quantity_delta), 0) INTO v_balance
  FROM public.stock_ledger
  WHERE tenant_id = v_tenant
    AND warehouse_id = p_warehouse_id
    AND product_id = p_product_id
    AND bucket = p_bucket;

  v_balance := v_balance + p_quantity_delta;
  IF v_balance < 0 THEN
    RAISE EXCEPTION 'insufficient stock in bucket %', p_bucket USING ERRCODE = 'OM001';
  END IF;

  INSERT INTO public.stock_ledger (
    tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after,
    reference_type, reference_id, idempotency_key
  ) VALUES (
    v_tenant, p_warehouse_id, p_product_id, p_bucket, p_quantity_delta, v_balance,
    p_reference_type, p_reference_id, p_idempotency_key
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

GRANT CREATE ON SCHEMA app TO ledger_writer;
ALTER FUNCTION app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)
  OWNER TO ledger_writer;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;
REVOKE ALL ON FUNCTION app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)
  TO app_runtime;

-- ===========================================================================
-- M3: same-tenant composite foreign keys
-- ===========================================================================
DO $$
DECLARE
  r record;
  v_action text;
BEGIN
  -- 1) Every tenant-scoped parent referenced by a tenant-scoped child gets UNIQUE (tenant_id, id).
  FOR r IN
    SELECT DISTINCT pc.relname AS parent
    FROM pg_constraint c
    JOIN pg_class cc ON cc.oid = c.conrelid
    JOIN pg_class pc ON pc.oid = c.confrelid
    JOIN pg_namespace n ON n.oid = cc.relnamespace
    WHERE c.contype = 'f'
      AND n.nspname = 'public'
      AND array_length(c.conkey, 1) = 1
      AND pc.relnamespace = n.oid
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = cc.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = pc.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      AND (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = cc.oid AND a.attnum = c.conkey[1]) <> 'tenant_id'
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conname = r.parent || '_tenant_id_id_key'
        AND conrelid = format('public.%I', r.parent)::regclass
    ) THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I UNIQUE (tenant_id, id)',
                     r.parent, r.parent || '_tenant_id_id_key');
    END IF;
  END LOOP;

  -- 2) Replace single-column child FKs with (tenant_id, col) -> parent (tenant_id, id).
  FOR r IN
    SELECT c.conname, cc.relname AS child, pc.relname AS parent, c.confdeltype,
           (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = cc.oid AND a.attnum = c.conkey[1]) AS col
    FROM pg_constraint c
    JOIN pg_class cc ON cc.oid = c.conrelid
    JOIN pg_class pc ON pc.oid = c.confrelid
    JOIN pg_namespace n ON n.oid = cc.relnamespace
    WHERE c.contype = 'f'
      AND n.nspname = 'public'
      AND array_length(c.conkey, 1) = 1
      AND pc.relnamespace = n.oid
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = cc.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = pc.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
      AND (SELECT a.attname FROM pg_attribute a WHERE a.attrelid = cc.oid AND a.attnum = c.conkey[1]) <> 'tenant_id'
  LOOP
    v_action := CASE r.confdeltype
      WHEN 'c' THEN 'ON DELETE CASCADE'
      WHEN 'r' THEN 'ON DELETE RESTRICT'
      WHEN 'n' THEN format('ON DELETE SET NULL (%I)', r.col)  -- PG15+: never null tenant_id
      WHEN 'a' THEN 'ON DELETE NO ACTION'
      ELSE NULL
    END;
    IF v_action IS NULL THEN
      RAISE EXCEPTION 'unsupported FK delete action % on %.%', r.confdeltype, r.child, r.conname;
    END IF;

    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', r.child, r.conname);
    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I FOREIGN KEY (tenant_id, %I) REFERENCES public.%I (tenant_id, id) %s',
      r.child, r.conname, r.col, r.parent, v_action
    );
  END LOOP;
END $$;

-- ===========================================================================
-- Q3: value CHECK constraints (money is NUMERIC(14,4); margin_pct / variance may be negative)
-- ===========================================================================
ALTER TABLE public.products
  ADD CONSTRAINT products_prices_nonneg CHECK (
    coalesce(cost_price, 0) >= 0 AND coalesce(mrp, 0) >= 0 AND coalesce(selling_price, 0) >= 0),
  ADD CONSTRAINT products_dims_nonneg CHECK (
    coalesce(weight_kg, 0) >= 0 AND coalesce(length_cm, 0) >= 0
    AND coalesce(width_cm, 0) >= 0 AND coalesce(height_cm, 0) >= 0),
  ADD CONSTRAINT products_reorder_nonneg CHECK (coalesce(reorder_point, 0) >= 0),
  ADD CONSTRAINT products_not_own_variant CHECK (variant_of IS NULL OR variant_of <> id);

ALTER TABLE public.b2b_accounts
  ADD CONSTRAINT b2b_accounts_credit_nonneg CHECK (
    coalesce(credit_limit, 0) >= 0 AND coalesce(credit_terms_days, 0) >= 0);

ALTER TABLE public.orders
  ADD CONSTRAINT orders_totals_nonneg CHECK (subtotal >= 0 AND tax_total >= 0 AND grand_total >= 0);

ALTER TABLE public.purchase_orders
  ADD CONSTRAINT purchase_orders_total_nonneg CHECK (total >= 0);

ALTER TABLE public.invoice_number_series
  ADD CONSTRAINT invoice_number_series_next_positive CHECK (next_number >= 1);

ALTER TABLE public.invoices
  ADD CONSTRAINT invoices_totals_nonneg CHECK (subtotal >= 0 AND tax_total >= 0 AND grand_total >= 0);

ALTER TABLE public.invoice_items
  ADD CONSTRAINT invoice_items_qty_positive CHECK (quantity > 0),
  ADD CONSTRAINT invoice_items_amounts_nonneg CHECK (unit_price >= 0 AND tax_amount >= 0 AND line_total >= 0);

ALTER TABLE public.credit_notes
  ADD CONSTRAINT credit_notes_amount_positive CHECK (amount > 0);

ALTER TABLE public.payments
  ADD CONSTRAINT payments_amount_positive CHECK (amount > 0);

ALTER TABLE public.crm_deals
  ADD CONSTRAINT crm_deals_amount_nonneg CHECK (coalesce(amount, 0) >= 0);

ALTER TABLE public.price_list_items
  ADD CONSTRAINT price_list_items_min_qty_positive CHECK (min_qty > 0),
  ADD CONSTRAINT price_list_items_price_nonneg CHECK (unit_price >= 0);

ALTER TABLE public.quotations
  ADD CONSTRAINT quotations_revision_positive CHECK (revision >= 1),
  ADD CONSTRAINT quotations_totals_nonneg CHECK (subtotal >= 0 AND tax_total >= 0 AND grand_total >= 0);

ALTER TABLE public.quotation_items
  ADD CONSTRAINT quotation_items_qty_positive CHECK (quantity > 0),
  ADD CONSTRAINT quotation_items_amounts_nonneg CHECK (
    buyer_unit_price >= 0 AND coalesce(cost_price, 0) >= 0 AND tax_amount >= 0 AND line_total >= 0);

ALTER TABLE public.quotation_revisions
  ADD CONSTRAINT quotation_revisions_forward CHECK (from_revision >= 1 AND to_revision > from_revision);

ALTER TABLE public.exchange_rates
  ADD CONSTRAINT exchange_rates_rate_positive CHECK (rate > 0);

ALTER TABLE public.usage_counters
  ADD CONSTRAINT usage_counters_values_nonneg CHECK (used_value >= 0 AND coalesce(limit_value, 0) >= 0),
  ADD CONSTRAINT usage_counters_period_order CHECK (period_end > period_start);

ALTER TABLE public.ai_credit_balances
  ADD CONSTRAINT ai_credit_balances_nonneg CHECK (credits_remaining >= 0),
  ADD CONSTRAINT ai_credit_balances_period_order CHECK (period_end > period_start);

ALTER TABLE public.ai_usage_logs
  ADD CONSTRAINT ai_usage_logs_credits_nonneg CHECK (credits_used >= 0);

ALTER TABLE public.shipment_boxes
  ADD CONSTRAINT shipment_boxes_number_positive CHECK (box_number >= 1),
  ADD CONSTRAINT shipment_boxes_weight_nonneg CHECK (coalesce(weight_kg, 0) >= 0);

ALTER TABLE public.freight_reconciliation
  ADD CONSTRAINT freight_reconciliation_amounts_nonneg CHECK (billed_amount >= 0 AND expected_amount >= 0);

ALTER TABLE public.plans
  ADD CONSTRAINT plans_limits_nonneg CHECK (
    coalesce(max_skus, 0) >= 0 AND coalesce(max_monthly_orders, 0) >= 0
    AND coalesce(max_warehouses, 0) >= 0 AND coalesce(max_channels, 0) >= 0
    AND coalesce(max_pos_registers, 0) >= 0 AND coalesce(max_staff_seats, 0) >= 0
    AND coalesce(ai_credits_monthly, 0) >= 0 AND coalesce(whatsapp_credits_monthly, 0) >= 0);

COMMENT ON TABLE public.plans IS
  'Global plan catalog. NULL max_* / *_credits_monthly = unlimited (Founder/Internal); 0 = feature not included.';

-- ===========================================================================
-- Q1: no hardcoded India defaults — callers must supply currency / country / region explicitly
-- ===========================================================================
ALTER TABLE public.tenants ALTER COLUMN country_code DROP DEFAULT;
ALTER TABLE public.channel_connections ALTER COLUMN region DROP DEFAULT;
ALTER TABLE public.orders ALTER COLUMN currency DROP DEFAULT;
ALTER TABLE public.suppliers ALTER COLUMN currency DROP DEFAULT;
ALTER TABLE public.purchase_orders ALTER COLUMN currency DROP DEFAULT;
ALTER TABLE public.invoices ALTER COLUMN currency DROP DEFAULT;
ALTER TABLE public.payments ALTER COLUMN currency DROP DEFAULT;
ALTER TABLE public.crm_deals ALTER COLUMN currency DROP DEFAULT;
ALTER TABLE public.price_lists ALTER COLUMN currency DROP DEFAULT;
ALTER TABLE public.quotations ALTER COLUMN currency DROP DEFAULT;

-- ===========================================================================
-- M4 / L4 / L8: public tokens, alert dedupe, credential key rotation
-- ===========================================================================
ALTER TABLE public.quotations ADD COLUMN public_token_revoked_at timestamptz;
CREATE UNIQUE INDEX quotations_public_token_hash_key
  ON public.quotations (public_token_hash) WHERE public_token_hash IS NOT NULL;

ALTER TABLE public.shipments
  ADD COLUMN public_tracking_token_hash text,
  ADD COLUMN public_tracking_revoked_at timestamptz;
CREATE UNIQUE INDEX shipments_public_tracking_token_hash_key
  ON public.shipments (public_tracking_token_hash) WHERE public_tracking_token_hash IS NOT NULL;

ALTER TABLE public.notifications ALTER COLUMN dedupe_key SET NOT NULL;
COMMENT ON COLUMN public.notifications.dedupe_key IS
  'Required. Convention: <event_type>:<external_order_id|entity_id> — dedupes (tenant_id, event_type, external_order_id).';

ALTER TABLE public.channel_connections ADD COLUMN credentials_key_version smallint;
ALTER TABLE public.courier_connections ADD COLUMN credentials_key_version smallint;

-- ===========================================================================
-- Grants for tables created in this migration + M6 coverage assertion
-- ===========================================================================
REVOKE ALL ON public.platform_admins FROM app_runtime;  -- default privileges from 011 would grant DML

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
           EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid) AS has_policy
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF NOT (r.relrowsecurity AND r.relforcerowsecurity AND r.has_policy) THEN
      RAISE EXCEPTION 'RLS coverage gap on public.% (enabled=%, forced=%, policy=%)',
        r.relname, r.relrowsecurity, r.relforcerowsecurity, r.has_policy;
    END IF;
  END LOOP;
END $$;
