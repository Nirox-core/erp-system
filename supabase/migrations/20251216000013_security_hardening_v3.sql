-- Phase 1 security hardening v3 (code-gate-auditor + rls-security-auditor findings)
--
--  F3  tenant_memberships no longer writable from tenant sessions (role self-escalation /
--      cross-tenant user enumeration via forged membership inserts). Membership management
--      moves to a tenant_admin-checked RPC in Phase 2.
--  F4  app.rpc_stock_ledger_adjust: role check (no Sales Rep / Viewer stock edits) + immutable
--      audit_logs row per adjustment (AGENTS.md §3.3, §3.6).
--  F5  Request context bound to the top-level transaction id: signature cannot be replayed in a
--      later transaction, and a durable per-transaction claim makes the setter truly one-shot
--      (clearing app.ctx_sig and re-calling the setter from injected SQL no longer works).
--  F6  audit_logs: actor must be the verified session user; created_at stamped by the DB.
--  R1  AI Copilot gets its own LOGIN role (ai_login); app_login can no longer SET ROLE ai_readonly,
--      and ai_login cannot reach app_runtime.
--  R7  Storage buckets forced private even if they pre-existed as public.

-- ===========================================================================
-- F5: transaction-bound, one-shot request context
-- ===========================================================================
CREATE UNLOGGED TABLE app.context_claims (
  xid xid8 PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
REVOKE ALL ON app.context_claims FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.set_request_context(p_user_id uuid, p_tenant_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role text;
  v_xid xid8;
  v_payload text;
BEGIN
  IF p_user_id IS NULL OR p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'user and tenant are required' USING ERRCODE = '22023';
  END IF;

  -- Top-level transaction id (same value inside savepoints / plpgsql exception blocks).
  v_xid := pg_catalog.pg_current_xact_id();

  -- One-shot per transaction, enforced by a row tenant roles cannot touch (a GUC can be cleared).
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

  SELECT tm.role::text INTO v_role
  FROM public.tenant_memberships tm
  JOIN public.users u ON u.id = tm.user_id
  WHERE tm.user_id = p_user_id
    AND tm.tenant_id = p_tenant_id
    AND u.deleted_at IS NULL;

  IF v_role IS NULL THEN
    RAISE EXCEPTION 'no active membership for this tenant' USING ERRCODE = '42501';
  END IF;

  v_payload := v_xid::text || '|' || p_tenant_id::text || '|' || p_user_id::text || '|' || v_role;

  PERFORM pg_catalog.set_config('app.current_tenant_id', p_tenant_id::text, true);
  PERFORM pg_catalog.set_config('app.current_user_id', p_user_id::text, true);
  PERFORM pg_catalog.set_config('app.current_role', v_role, true);
  PERFORM pg_catalog.set_config('app.ctx_sig', app.context_sig(v_payload), true);

  RETURN v_role;
END;
$$;
REVOKE ALL ON FUNCTION app.set_request_context(uuid, uuid) FROM PUBLIC;

-- Signature verifies only inside the transaction that created it (fail closed otherwise).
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
  v_xid xid8 := pg_catalog.pg_current_xact_id_if_assigned();
BEGIN
  IF v_t = '' OR v_u = '' OR v_r = '' OR v_s = '' OR v_xid IS NULL THEN
    RETURN;
  END IF;
  IF v_s IS DISTINCT FROM app.context_sig(v_xid::text || '|' || v_t || '|' || v_u || '|' || v_r) THEN
    RETURN;
  END IF;
  tenant_id := v_t::uuid;
  user_id := v_u::uuid;
  role := v_r;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION app.verified_context() FROM PUBLIC;

-- ===========================================================================
-- R1: dedicated AI login role (Phase 9 Copilot pool)
-- ===========================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_login') THEN
    CREATE ROLE ai_login LOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$;
REVOKE ai_readonly FROM app_login;
GRANT ai_readonly TO ai_login;
GRANT USAGE ON SCHEMA app TO ai_login;
GRANT EXECUTE ON FUNCTION app.set_request_context(uuid, uuid) TO app_login, ai_login, service_role;
ALTER ROLE ai_login SET statement_timeout = '5s';

-- ===========================================================================
-- F3: memberships are read-only to tenant sessions
-- ===========================================================================
REVOKE INSERT, UPDATE, DELETE ON public.tenant_memberships FROM app_runtime;
DROP POLICY IF EXISTS tenant_memberships_tenant_isolation ON public.tenant_memberships;
CREATE POLICY tenant_memberships_select ON public.tenant_memberships
  FOR SELECT USING (app.tenant_matches(tenant_id));

-- ===========================================================================
-- F6: audit_logs actor = verified session user; DB-stamped created_at
-- ===========================================================================
DROP POLICY IF EXISTS audit_logs_insert ON public.audit_logs;
CREATE POLICY audit_logs_insert ON public.audit_logs
  FOR INSERT WITH CHECK (
    app.tenant_matches(tenant_id)
    AND actor_user_id IS NOT NULL
    AND actor_user_id = (SELECT app.current_app_user_id())
  );

CREATE OR REPLACE FUNCTION app.audit_logs_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER audit_logs_stamp
BEFORE INSERT ON public.audit_logs
FOR EACH ROW EXECUTE FUNCTION app.audit_logs_stamp();

-- ===========================================================================
-- F4: stock ledger RPC — role check + audit trail
-- ===========================================================================
GRANT EXECUTE ON FUNCTION app.current_role(), app.current_app_user_id() TO ledger_writer;
GRANT INSERT ON public.audit_logs TO ledger_writer;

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
  v_role text := app.current_role();
  v_actor uuid := app.current_app_user_id();
  v_id uuid;
  v_balance numeric;
  v_existing record;
BEGIN
  IF v_role IS NULL OR v_role NOT IN ('tenant_admin', 'operations_manager', 'warehouse_staff') THEN
    RAISE EXCEPTION 'role not permitted to adjust stock' USING ERRCODE = '42501';
  END IF;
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

-- CREATE OR REPLACE keeps owner (ledger_writer) and ACL; re-assert to be explicit.
REVOKE ALL ON FUNCTION app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)
  TO app_runtime;

-- ===========================================================================
-- R7: buckets private even if they already existed
-- ===========================================================================
UPDATE storage.buckets SET public = false
WHERE id IN ('product-images', 'marketplace-invoices', 'quotation-pdfs', 'shipping-labels');

-- ===========================================================================
-- Assertions
-- ===========================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('app_login', 'ai_login', 'app_runtime',
             'ai_readonly', 'ledger_writer', 'ai_view_owner') AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'runtime roles must not be SUPERUSER or BYPASSRLS';
  END IF;
  IF pg_has_role('app_login', 'ai_readonly', 'MEMBER') THEN
    RAISE EXCEPTION 'app_login must not be able to assume ai_readonly';
  END IF;
  IF pg_has_role('ai_login', 'app_runtime', 'MEMBER') THEN
    RAISE EXCEPTION 'ai_login must not be able to assume app_runtime';
  END IF;
  IF has_table_privilege('app_runtime', 'public.tenant_memberships', 'INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'app_runtime must not write tenant_memberships';
  END IF;
END $$;
