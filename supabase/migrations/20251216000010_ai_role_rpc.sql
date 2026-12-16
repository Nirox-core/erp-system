-- Dedicated AI read-only role + atomic RPC stubs (server / Drizzle only)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_readonly') THEN
    CREATE ROLE ai_readonly NOLOGIN NOINHERIT;
  END IF;
END $$;

REVOKE ALL ON SCHEMA public FROM ai_readonly;
GRANT USAGE ON SCHEMA public TO ai_readonly;
GRANT USAGE ON SCHEMA app TO ai_readonly;
GRANT EXECUTE ON FUNCTION app.set_request_context(uuid, text) TO ai_readonly;
GRANT EXECUTE ON FUNCTION app.current_tenant_id() TO ai_readonly;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ai_readonly;

GRANT SELECT ON public.v_sku_profitability TO ai_readonly;
GRANT SELECT ON public.v_channel_rto_metrics TO ai_readonly;
GRANT SELECT ON public.v_inventory_velocity TO ai_readonly;
GRANT SELECT ON public.v_b2b_receivables_aging TO ai_readonly;
GRANT SELECT ON public.v_freight_variances TO ai_readonly;
GRANT SELECT ON public.v_crm_quote_funnel TO ai_readonly;

-- Atomic stock ledger mutation stub (Phase 3+ implementation)
CREATE OR REPLACE FUNCTION public.rpc_stock_ledger_adjust(
  p_tenant_id uuid,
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
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_balance numeric;
BEGIN
  PERFORM app.set_request_context(p_tenant_id);

  IF p_idempotency_key IS NOT NULL THEN
    SELECT id INTO v_id FROM public.stock_ledger
    WHERE tenant_id = p_tenant_id AND idempotency_key = p_idempotency_key;
    IF FOUND THEN
      RETURN v_id;
    END IF;
  END IF;

  PERFORM id FROM public.products
  WHERE id = p_product_id AND tenant_id = p_tenant_id
  FOR UPDATE;

  SELECT coalesce(sum(quantity_delta), 0) INTO v_balance
  FROM public.stock_ledger
  WHERE tenant_id = p_tenant_id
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
    p_tenant_id, p_warehouse_id, p_product_id, p_bucket, p_quantity_delta, v_balance,
    p_reference_type, p_reference_id, p_idempotency_key
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_stock_ledger_adjust FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_stock_ledger_adjust TO service_role, postgres;

CREATE OR REPLACE FUNCTION public.rpc_pos_checkout_stub(p_tenant_id uuid, p_idempotency_key text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM app.set_request_context(p_tenant_id);
  RAISE EXCEPTION 'rpc_pos_checkout_stub: implement in Phase 5A (idempotency %)', p_idempotency_key;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_pos_checkout_stub FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_pos_checkout_stub TO service_role, postgres;

CREATE OR REPLACE FUNCTION public.rpc_quote_convert_stub(
  p_tenant_id uuid,
  p_quotation_id uuid,
  p_idempotency_key text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM app.set_request_context(p_tenant_id);
  RAISE EXCEPTION 'rpc_quote_convert_stub: implement in Phase 5B (quote %, key %)', p_quotation_id, p_idempotency_key;
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_quote_convert_stub FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rpc_quote_convert_stub TO service_role, postgres;