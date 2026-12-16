-- Tenant #1 (Founder/Internal) + Sandbox baseline — loaded after migrations on db reset

INSERT INTO public.plans (
  id, code, name, is_internal,
  max_skus, max_monthly_orders, max_warehouses, max_channels, max_pos_registers, max_staff_seats,
  ai_credits_monthly, whatsapp_credits_monthly
) VALUES
  (
  'a0000000-0000-4000-8000-000000000001',
  'founder_internal',
  'Founder/Internal',
  true,
  NULL, NULL, NULL, NULL, NULL, NULL,
  NULL, NULL
  ),
  (
  'a0000000-0000-4000-8000-000000000002',
  'starter',
  'Starter',
  false,
  500, 1000, 2, 3, 1, 3,
  100, 0
  ),
  (
  'a0000000-0000-4000-8000-000000000003',
  'growth',
  'Growth',
  false,
  5000, 10000, 5, 10, 5, 15,
  500, 100
  )
ON CONFLICT (code) DO NOTHING;

-- Tenant #1 production dogfood tenant (ap-south-1 target)
INSERT INTO public.tenants (
  id, slug, name, country_code, accent_color, sandbox_mode
) VALUES (
  'b0000000-0000-4000-8000-000000000001',
  'founder',
  'Tenant #1 — Founder',
  'IN',
  '#0f172a',
  false
) ON CONFLICT (slug) DO NOTHING;

-- Sandbox tenant for full-stack simulator
INSERT INTO public.tenants (
  id, slug, name, country_code, accent_color, sandbox_mode
) VALUES (
  'b0000000-0000-4000-8000-000000000002',
  'sandbox-demo',
  'Sandbox Demo Merchant',
  'IN',
  '#2563eb',
  true
) ON CONFLICT (slug) DO NOTHING;

INSERT INTO public.subscriptions (tenant_id, plan_id, status, billing_provider)
SELECT * FROM (VALUES
  (
    'b0000000-0000-4000-8000-000000000001'::uuid,
    'a0000000-0000-4000-8000-000000000001'::uuid,
    'active',
    'internal'
  ),
  (
    'b0000000-0000-4000-8000-000000000002'::uuid,
    'a0000000-0000-4000-8000-000000000002'::uuid,
    'active',
    'sandbox'
  )
) AS v(tenant_id, plan_id, status, billing_provider)
WHERE NOT EXISTS (
  SELECT 1 FROM public.subscriptions s WHERE s.tenant_id = v.tenant_id AND s.status = 'active'
);

INSERT INTO public.feature_flags (tenant_id, flag_key, enabled, payload)
VALUES
  ('b0000000-0000-4000-8000-000000000001', 'sandbox_simulator', true, '{"full_stack": true}'),
  ('b0000000-0000-4000-8000-000000000002', 'sandbox_simulator', true, '{"full_stack": true}'),
  ('b0000000-0000-4000-8000-000000000002', 'marketplace_mock', true, '{}')
ON CONFLICT (tenant_id, flag_key) DO NOTHING;

INSERT INTO public.tax_profiles (tenant_id, name, country_code, tax_regime, is_default, config)
SELECT * FROM (VALUES
  (
    'b0000000-0000-4000-8000-000000000001'::uuid,
    'India GST Default',
    'IN',
    'IN_GST',
    true,
    '{"default_gst_type": "igst"}'::jsonb
  ),
  (
    'b0000000-0000-4000-8000-000000000002'::uuid,
    'Sandbox GST',
    'IN',
    'IN_GST',
    true,
    '{}'::jsonb
  )
) AS v(tenant_id, name, country_code, tax_regime, is_default, config)
WHERE NOT EXISTS (
  SELECT 1 FROM public.tax_profiles tp
  WHERE tp.tenant_id = v.tenant_id AND tp.name = v.name
);

INSERT INTO public.warehouses (tenant_id, code, name, is_retail_store)
VALUES
  ('b0000000-0000-4000-8000-000000000001', 'WH-MUM-01', 'Mumbai Primary', false),
  ('b0000000-0000-4000-8000-000000000002', 'SANDBOX-01', 'Sandbox Warehouse', true)
ON CONFLICT (tenant_id, code) DO NOTHING;

INSERT INTO public.ai_credit_balances (tenant_id, credits_remaining, period_start, period_end)
VALUES
  (
    'b0000000-0000-4000-8000-000000000001',
    1000000,
    date_trunc('month', now()),
    date_trunc('month', now()) + interval '1 month'
  ),
  (
    'b0000000-0000-4000-8000-000000000002',
    500,
    date_trunc('month', now()),
    date_trunc('month', now()) + interval '1 month'
  )
ON CONFLICT (tenant_id, period_start) DO NOTHING;

-- Sandbox catalog, opening stock, mock channel, and one draft quote (no live adapters)
INSERT INTO public.products (
  tenant_id, sku, name, barcode, selling_price, cost_price, mrp, hsn_sac
)
SELECT
  'b0000000-0000-4000-8000-000000000002'::uuid,
  v.sku,
  v.name,
  v.barcode,
  v.selling_price,
  v.cost_price,
  v.mrp,
  v.hsn
FROM (VALUES
  ('SBX-TEE-001', 'Sandbox Cotton Tee', '8900000000011', 799.0000, 320.0000, 999.0000, '6109'),
  ('SBX-MUG-001', 'Sandbox Ceramic Mug', '8900000000012', 349.0000, 140.0000, 449.0000, '6912')
) AS v(sku, name, barcode, selling_price, cost_price, mrp, hsn)
WHERE NOT EXISTS (
  SELECT 1 FROM public.products p
  WHERE p.tenant_id = 'b0000000-0000-4000-8000-000000000002'::uuid
    AND p.sku = v.sku
);

INSERT INTO public.stock_ledger (
  tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, reference_type, idempotency_key
)
SELECT
  w.tenant_id,
  w.id,
  p.id,
  'available'::public.stock_bucket,
  25,
  25,
  'seed_opening',
  'seed-open-' || p.sku
FROM public.warehouses w
JOIN public.products p ON p.tenant_id = w.tenant_id
WHERE w.tenant_id = 'b0000000-0000-4000-8000-000000000002'::uuid
  AND w.code = 'SANDBOX-01'
  AND NOT EXISTS (
    SELECT 1 FROM public.stock_ledger sl
    WHERE sl.tenant_id = w.tenant_id
      AND sl.idempotency_key = 'seed-open-' || p.sku
  );

INSERT INTO public.channel_connections (tenant_id, channel, region, sandbox, status)
SELECT
  'b0000000-0000-4000-8000-000000000002'::uuid,
  'shopify',
  'IN',
  true,
  'sandbox'
WHERE NOT EXISTS (
  SELECT 1 FROM public.channel_connections c
  WHERE c.tenant_id = 'b0000000-0000-4000-8000-000000000002'::uuid
    AND c.channel = 'shopify'
    AND c.sandbox = true
);

INSERT INTO public.price_lists (tenant_id, name, currency, is_default)
SELECT
  'b0000000-0000-4000-8000-000000000002'::uuid,
  'Sandbox Retail',
  'INR',
  true
WHERE NOT EXISTS (
  SELECT 1 FROM public.price_lists pl
  WHERE pl.tenant_id = 'b0000000-0000-4000-8000-000000000002'::uuid
    AND pl.name = 'Sandbox Retail'
);