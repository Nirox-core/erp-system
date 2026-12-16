-- Immutable stock_ledger and audit_logs; stock_ledger insert-only via policy

CREATE OR REPLACE FUNCTION public.prevent_stock_ledger_update_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'stock_ledger rows are immutable; use compensating ledger entries';
END;
$$;

CREATE TRIGGER stock_ledger_immutable
BEFORE UPDATE OR DELETE ON public.stock_ledger
FOR EACH ROW EXECUTE FUNCTION public.prevent_stock_ledger_update_delete();

CREATE POLICY stock_ledger_insert_only ON public.stock_ledger
  FOR INSERT
  WITH CHECK (app.tenant_matches(tenant_id));

CREATE POLICY stock_ledger_select ON public.stock_ledger
  FOR SELECT
  USING (app.tenant_matches(tenant_id));

-- Drop the generic FOR ALL policy on stock_ledger from DO block (insert+select replaced)
DROP POLICY IF EXISTS stock_ledger_tenant_isolation ON public.stock_ledger;

CREATE OR REPLACE FUNCTION public.prevent_audit_logs_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs are append-only';
END;
$$;

CREATE TRIGGER audit_logs_immutable
BEFORE UPDATE OR DELETE ON public.audit_logs
FOR EACH ROW EXECUTE FUNCTION public.prevent_audit_logs_mutation();

DROP POLICY IF EXISTS audit_logs_tenant_isolation ON public.audit_logs;

CREATE POLICY audit_logs_insert ON public.audit_logs
  FOR INSERT
  WITH CHECK (tenant_id IS NULL OR app.tenant_matches(tenant_id));

CREATE POLICY audit_logs_select ON public.audit_logs
  FOR SELECT
  USING (tenant_id IS NULL OR app.tenant_matches(tenant_id));