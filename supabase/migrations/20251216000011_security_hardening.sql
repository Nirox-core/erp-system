-- Phase 1 security hardening (RLS audit fixes)
--  C1  Non-bypass runtime role + FORCE RLS so policies actually apply to the server pool
--  C2  (TS) lib/db/index.ts runs every query inside withTenant(): SET LOCAL context + SET LOCAL ROLE app_runtime
--  C3  Atomic RPCs move to non-exposed schema `app`, derive tenant from session context, SECURITY INVOKER
--  C4  ai_readonly can no longer call app.set_request_context; server login can SET ROLE ai_readonly
--  H1  Analytics views owned by a non-bypass role (base-table RLS applies) and hidden from anon/authenticated
--  H2  Revoke Supabase default anon/authenticated grants (server-only data access architecture)
--  H5  audit_logs NULL-tenant rows no longer readable/writable from tenant sessions
--  M2  Ledger/audit immutability: block TRUNCATE, revoke UPDATE/DELETE/TRUNCATE, RESTRICT FKs

-- ---------------------------------------------------------------------------
-- H2: no direct PostgREST access for browser roles
-- ---------------------------------------------------------------------------
REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;
REVOKE ALL ON SCHEMA app FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- C1: app_runtime — the only role tenant-scoped server queries run as
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    CREATE ROLE app_runtime NOLOGIN NOBYPASSRLS NOINHERIT;
  END IF;
END $$;

GRANT app_runtime TO postgres;

GRANT USAGE ON SCHEMA public, app TO app_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_runtime;

-- Context is set by the login role BEFORE `SET LOCAL ROLE app_runtime`; runtime code cannot re-target tenants via this helper.
REVOKE ALL ON FUNCTION app.set_request_context(uuid, text) FROM PUBLIC, app_runtime;
GRANT EXECUTE ON FUNCTION app.current_tenant_id() TO app_runtime;
GRANT EXECUTE ON FUNCTION app.current_role() TO app_runtime;
GRANT EXECUTE ON FUNCTION app.tenant_matches(uuid) TO app_runtime;

-- Global/reference tables: read-only for runtime
REVOKE INSERT, UPDATE, DELETE ON public.plans FROM app_runtime;
REVOKE INSERT, DELETE ON public.tenants FROM app_runtime;

-- Soft-delete only: no hard deletes on core soft-delete tables
REVOKE DELETE ON public.products, public.orders, public.invoices, public.b2b_accounts, public.suppliers,
  public.users, public.crm_leads, public.crm_deals, public.quotations FROM app_runtime;

-- FORCE RLS everywhere (owner without BYPASSRLS is also subject to policies)
DO $$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
END $$;

-- users: server sessions have no Supabase JWT, so drop the auth.uid() branch; no DELETE policy (soft delete only)
DROP POLICY IF EXISTS users_same_tenant ON public.users;

CREATE POLICY users_select_same_tenant ON public.users
  FOR SELECT
  USING (
    id IN (
      SELECT tm.user_id FROM public.tenant_memberships tm
      WHERE tm.tenant_id = app.current_tenant_id()
    )
  );

CREATE POLICY users_update_same_tenant ON public.users
  FOR UPDATE
  USING (
    id IN (
      SELECT tm.user_id FROM public.tenant_memberships tm
      WHERE tm.tenant_id = app.current_tenant_id()
    )
  )
  WITH CHECK (
    id IN (
      SELECT tm.user_id FROM public.tenant_memberships tm
      WHERE tm.tenant_id = app.current_tenant_id()
    )
  );

-- ---------------------------------------------------------------------------
-- H5 + M2: append-only stock_ledger / audit_logs
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS audit_logs_insert ON public.audit_logs;
DROP POLICY IF EXISTS audit_logs_select ON public.audit_logs;

-- Platform-level (NULL tenant) rows are written/read only by the service/platform path, never tenant sessions.
CREATE POLICY audit_logs_insert ON public.audit_logs
  FOR INSERT WITH CHECK (app.tenant_matches(tenant_id));
CREATE POLICY audit_logs_select ON public.audit_logs
  FOR SELECT USING (app.tenant_matches(tenant_id));

REVOKE UPDATE, DELETE, TRUNCATE ON public.stock_ledger, public.audit_logs
  FROM PUBLIC, anon, authenticated, service_role, app_runtime;

CREATE TRIGGER stock_ledger_no_truncate
BEFORE TRUNCATE ON public.stock_ledger
FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_stock_ledger_update_delete();

CREATE TRIGGER audit_logs_no_truncate
BEFORE TRUNCATE ON public.audit_logs
FOR EACH STATEMENT EXECUTE FUNCTION public.prevent_audit_logs_mutation();

-- ON DELETE SET NULL/CASCADE would mutate immutable rows; make the intent explicit.
ALTER TABLE public.audit_logs
  DROP CONSTRAINT IF EXISTS audit_logs_tenant_id_fkey,
  DROP CONSTRAINT IF EXISTS audit_logs_actor_user_id_fkey;
ALTER TABLE public.audit_logs
  ADD CONSTRAINT audit_logs_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES public.tenants (id) ON DELETE RESTRICT,
  ADD CONSTRAINT audit_logs_actor_user_id_fkey
    FOREIGN KEY (actor_user_id) REFERENCES public.users (id) ON DELETE RESTRICT;

ALTER TABLE public.stock_ledger
  DROP CONSTRAINT IF EXISTS stock_ledger_warehouse_id_fkey,
  DROP CONSTRAINT IF EXISTS stock_ledger_product_id_fkey;
ALTER TABLE public.stock_ledger
  ADD CONSTRAINT stock_ledger_warehouse_id_fkey
    FOREIGN KEY (warehouse_id) REFERENCES public.warehouses (id) ON DELETE RESTRICT,
  ADD CONSTRAINT stock_ledger_product_id_fkey
    FOREIGN KEY (product_id) REFERENCES public.products (id) ON DELETE RESTRICT;

-- ---------------------------------------------------------------------------
-- C3: atomic RPCs — not exposed via PostgREST, tenant from session context, RLS applies
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.rpc_stock_ledger_adjust(uuid, uuid, uuid, public.stock_bucket, numeric, text, text, text);
DROP FUNCTION IF EXISTS public.rpc_pos_checkout_stub(uuid, text);
DROP FUNCTION IF EXISTS public.rpc_quote_convert_stub(uuid, uuid, text);

CREATE OR REPLACE FUNCTION app.require_tenant()
RETURNS uuid
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.current_tenant_id();
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'no tenant context' USING ERRCODE = '42501';
  END IF;
  RETURN v_tenant;
END;
$$;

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
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_id uuid;
  v_balance numeric;
BEGIN
  IF p_idempotency_key IS NULL OR p_idempotency_key = '' THEN
    RAISE EXCEPTION 'idempotency key required';
  END IF;
  IF p_quantity_delta = 0 THEN
    RAISE EXCEPTION 'quantity delta must be non-zero';
  END IF;

  PERFORM 1 FROM public.warehouses
  WHERE id = p_warehouse_id AND tenant_id = v_tenant;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'warehouse not in tenant';
  END IF;

  -- Serialise all mutations for this product before the idempotency check (no race on same key)
  PERFORM 1 FROM public.products
  WHERE id = p_product_id AND tenant_id = v_tenant AND deleted_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not in tenant';
  END IF;

  SELECT id INTO v_id FROM public.stock_ledger
  WHERE tenant_id = v_tenant AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN v_id;
  END IF;

  SELECT coalesce(sum(quantity_delta), 0) INTO v_balance
  FROM public.stock_ledger
  WHERE tenant_id = v_tenant
    AND warehouse_id = p_warehouse_id
    AND product_id = p_product_id
    AND bucket = p_bucket;

  v_balance := v_balance + p_quantity_delta;
  IF v_balance < 0 THEN
    RAISE EXCEPTION 'insufficient stock in bucket %', p_bucket;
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

CREATE OR REPLACE FUNCTION app.rpc_pos_checkout_stub(p_idempotency_key text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  PERFORM app.require_tenant();
  RAISE EXCEPTION 'rpc_pos_checkout_stub: implement in Phase 5A (idempotency %)', p_idempotency_key;
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_quote_convert_stub(p_quotation_id uuid, p_idempotency_key text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  PERFORM app.require_tenant();
  RAISE EXCEPTION 'rpc_quote_convert_stub: implement in Phase 5B (quote %, key %)', p_quotation_id, p_idempotency_key;
END;
$$;

REVOKE ALL ON FUNCTION app.require_tenant() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.rpc_pos_checkout_stub(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.rpc_quote_convert_stub(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.require_tenant() TO app_runtime;
GRANT EXECUTE ON FUNCTION app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION app.rpc_pos_checkout_stub(text) TO app_runtime;
GRANT EXECUTE ON FUNCTION app.rpc_quote_convert_stub(uuid, text) TO app_runtime;

-- ---------------------------------------------------------------------------
-- C4: AI read-only role cannot re-target tenant context
-- ---------------------------------------------------------------------------
REVOKE EXECUTE ON FUNCTION app.set_request_context(uuid, text) FROM ai_readonly;
GRANT ai_readonly TO postgres;
-- Server AI path (Phase 8) must: set context as login role -> SET LOCAL ROLE ai_readonly
-- -> SET LOCAL statement_timeout = '5s' -> run AST-validated query whose relations are limited to the
-- six v_* views and whose functions come from an allowlist (reject set_config, current_setting, pg_*, app.*).

-- ---------------------------------------------------------------------------
-- H1: analytics views owned by non-bypass role so base-table RLS also applies
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_view_owner') THEN
    CREATE ROLE ai_view_owner NOLOGIN NOBYPASSRLS NOINHERIT;
  END IF;
END $$;

GRANT ai_view_owner TO postgres;
GRANT USAGE ON SCHEMA public, app TO ai_view_owner;
GRANT EXECUTE ON FUNCTION app.current_tenant_id(), app.tenant_matches(uuid) TO ai_view_owner;
GRANT SELECT ON public.products, public.orders, public.stock_ledger, public.invoices,
  public.freight_reconciliation, public.quotations TO ai_view_owner;
GRANT CREATE ON SCHEMA public TO ai_view_owner;

ALTER VIEW public.v_sku_profitability      OWNER TO ai_view_owner;
ALTER VIEW public.v_channel_rto_metrics    OWNER TO ai_view_owner;
ALTER VIEW public.v_inventory_velocity     OWNER TO ai_view_owner;
ALTER VIEW public.v_b2b_receivables_aging  OWNER TO ai_view_owner;
ALTER VIEW public.v_freight_variances      OWNER TO ai_view_owner;
ALTER VIEW public.v_crm_quote_funnel       OWNER TO ai_view_owner;

REVOKE CREATE ON SCHEMA public FROM ai_view_owner;

REVOKE ALL ON public.v_sku_profitability, public.v_channel_rto_metrics, public.v_inventory_velocity,
  public.v_b2b_receivables_aging, public.v_freight_variances, public.v_crm_quote_funnel
  FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.v_sku_profitability, public.v_channel_rto_metrics, public.v_inventory_velocity,
  public.v_b2b_receivables_aging, public.v_freight_variances, public.v_crm_quote_funnel
  TO ai_readonly, app_runtime;
