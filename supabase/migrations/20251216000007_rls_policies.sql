-- RLS: transaction-scoped app.current_tenant_id (set server-side only)

CREATE OR REPLACE FUNCTION app.tenant_matches(row_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $$
  SELECT row_tenant_id IS NOT NULL
    AND row_tenant_id = app.current_tenant_id();
$$;

ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
CREATE POLICY plans_read_all ON public.plans FOR SELECT USING (true);

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenants_tenant_scope ON public.tenants
  FOR ALL
  USING (id = app.current_tenant_id())
  WITH CHECK (id = app.current_tenant_id());

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
CREATE POLICY users_same_tenant ON public.users
  FOR ALL
  USING (
    id IN (
      SELECT tm.user_id
      FROM public.tenant_memberships tm
      WHERE tm.tenant_id = app.current_tenant_id()
    )
    OR auth.uid() = auth_user_id
  );

-- Tenant-scoped operational tables
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'tenant_memberships', 'subscriptions', 'usage_counters', 'tax_profiles', 'exchange_rates',
    'feature_flags', 'audit_logs', 'warehouses', 'products', 'stock_ledger', 'channel_connections',
    'sku_mappings', 'sync_logs', 'b2b_accounts', 'orders', 'suppliers', 'purchase_orders',
    'invoice_number_series', 'invoices', 'invoice_items', 'credit_notes', 'payments',
    'crm_leads', 'crm_contacts', 'crm_deals', 'crm_activities', 'price_lists', 'price_list_items',
    'quotations', 'quotation_items', 'quotation_revisions', 'courier_connections', 'shipping_rules',
    'shipments', 'shipment_boxes', 'tracking_events', 'ndr_cases', 'pickup_manifests',
    'freight_reconciliation', 'notification_rules', 'user_notification_preferences', 'notifications',
    'notification_delivery_logs', 'ai_conversations', 'ai_messages', 'ai_insights_digests',
    'ai_forecast_runs', 'ai_credit_balances', 'ai_usage_logs'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY %I_tenant_isolation ON public.%I FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id))',
      tbl, tbl
    );
  END LOOP;
END $$;

-- Analytics views: grant handled in ai role migration; views inherit tenant filter in definition