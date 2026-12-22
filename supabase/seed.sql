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
    '{"tax_id": "27AABCF1234A1ZE", "home_region": "27", "prices_include_tax": true, "default_rate": "18"}'::jsonb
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
-- ===========================================================================
-- Phase 2: plan pricing, white-label/locale fields, Tenant #1 executive-dashboard dataset.
-- Dates are relative to now() so the dashboard always shows a current 90-day window.
-- ===========================================================================
INSERT INTO public.plans (
  id, code, name, is_internal,
  max_skus, max_monthly_orders, max_warehouses, max_channels, max_pos_registers, max_staff_seats,
  ai_credits_monthly, whatsapp_credits_monthly
) VALUES (
  'a0000000-0000-4000-8000-000000000004', 'scale', 'Scale', false,
  50000, 100000, 20, 30, 20, 50, 3000, 1000
) ON CONFLICT (code) DO NOTHING;

UPDATE public.plans SET display_order = v.ord, tier_rank = v.ord, prices_minor = v.prices
FROM (VALUES
  ('founder_internal', 0, '{}'::jsonb),
  ('starter', 1, '{"INR": 149900, "USD": 2900, "GBP": 2300, "EUR": 2700, "AED": 10900}'::jsonb),
  ('growth',  2, '{"INR": 499900, "USD": 9900, "GBP": 7900, "EUR": 8900, "AED": 36900}'::jsonb),
  ('scale',   3, '{"INR": 1499900, "USD": 29900, "GBP": 23900, "EUR": 26900, "AED": 109900}'::jsonb)
) AS v(code, ord, prices)
WHERE public.plans.code = v.code;

UPDATE public.tenants SET
  legal_name = 'Founder Retail Private Limited',
  base_currency = 'INR',
  timezone = 'Asia/Kolkata',
  weight_unit = 'kg',
  dimension_unit = 'cm',
  invoice_footer = 'Thank you for shopping with us. Goods once sold are subject to our returns policy.',
  quote_footer = 'Quotation valid for 15 days from the date of issue.',
  onboarding_completed_at = coalesce(onboarding_completed_at, now())
WHERE id = 'b0000000-0000-4000-8000-000000000001';

UPDATE public.tenants SET
  base_currency = 'INR', timezone = 'Asia/Kolkata', weight_unit = 'kg', dimension_unit = 'cm',
  onboarding_completed_at = coalesce(onboarding_completed_at, now())
WHERE id = 'b0000000-0000-4000-8000-000000000002';

UPDATE public.subscriptions SET current_period_start = date_trunc('month', now()),
  current_period_end = date_trunc('month', now()) + interval '1 month'
WHERE tenant_id IN ('b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002')
  AND current_period_start IS NULL;

INSERT INTO public.warehouses (tenant_id, code, name, is_retail_store, address)
VALUES
  ('b0000000-0000-4000-8000-000000000001', 'STORE-BLR-01', 'Bengaluru Flagship Store', true,
   '{"city": "Bengaluru", "region": "KA"}'),
  ('b0000000-0000-4000-8000-000000000001', 'WH-DEL-01', 'Delhi NCR Fulfilment', false,
   '{"city": "Gurugram", "region": "HR"}')
ON CONFLICT (tenant_id, code) DO NOTHING;

-- Tenant #1 catalog (INR, NUMERIC(14,4))
INSERT INTO public.products (tenant_id, sku, name, barcode, cost_price, selling_price, mrp, hsn_sac, reorder_point)
SELECT 'b0000000-0000-4000-8000-000000000001'::uuid, v.sku, v.name, v.barcode, v.cost, v.price, v.mrp, v.hsn, v.reorder
FROM (VALUES
  ('FND-TEE-BLK-M', 'Organic Cotton Tee — Black / M', '8901000000011', 310.0000, 799.0000, 999.0000, '6109', 40),
  ('FND-TEE-WHT-L', 'Organic Cotton Tee — White / L', '8901000000012', 310.0000, 799.0000, 999.0000, '6109', 40),
  ('FND-HOOD-GRY-L', 'Fleece Hoodie — Grey / L', '8901000000013', 820.0000, 1899.0000, 2499.0000, '6110', 25),
  ('FND-JOG-NVY-M', 'Everyday Joggers — Navy / M', '8901000000014', 540.0000, 1299.0000, 1599.0000, '6103', 30),
  ('FND-CAP-OLV', 'Washed Twill Cap — Olive', '8901000000015', 150.0000, 499.0000, 599.0000, '6505', 20),
  ('FND-MUG-350', 'Stoneware Mug 350 ml', '8901000000016', 140.0000, 449.0000, 549.0000, '6912', 30),
  ('FND-BTL-750', 'Insulated Bottle 750 ml', '8901000000017', 390.0000, 999.0000, 1299.0000, '7323', 25),
  ('FND-TOTE-NAT', 'Canvas Tote — Natural', '8901000000018', 120.0000, 399.0000, 499.0000, '4202', 30),
  ('FND-NB-A5', 'Dot-grid Notebook A5', '8901000000019', 95.0000, 299.0000, 349.0000, '4820', 50),
  ('FND-SOCK-3P', 'Crew Socks — 3 Pack', '8901000000020', 180.0000, 549.0000, 699.0000, '6115', 35),
  ('FND-BKP-20L', 'Commuter Backpack 20 L', '8901000000021', 1250.0000, 2999.0000, 3699.0000, '4202', 15),
  ('FND-CNDL-SND', 'Soy Candle — Sandalwood', '8901000000022', 210.0000, 649.0000, 799.0000, '3406', 20)
) AS v(sku, name, barcode, cost, price, mrp, hsn, reorder)
WHERE NOT EXISTS (
  SELECT 1 FROM public.products p
  WHERE p.tenant_id = 'b0000000-0000-4000-8000-000000000001'::uuid AND p.sku = v.sku
);

-- Opening stock (three SKUs deliberately below reorder point for the low-stock KPI)
INSERT INTO public.stock_ledger (
  tenant_id, warehouse_id, product_id, bucket, quantity_delta, balance_after, reference_type, idempotency_key
)
SELECT w.tenant_id, w.id, p.id, 'available'::public.stock_bucket, q.qty, q.qty, 'seed_opening',
       'seed-open-' || w.code || '-' || p.sku
FROM public.warehouses w
JOIN public.products p ON p.tenant_id = w.tenant_id
JOIN (VALUES
  ('FND-TEE-BLK-M', 180), ('FND-TEE-WHT-L', 140), ('FND-HOOD-GRY-L', 18), ('FND-JOG-NVY-M', 95),
  ('FND-CAP-OLV', 60), ('FND-MUG-350', 22), ('FND-BTL-750', 75), ('FND-TOTE-NAT', 120),
  ('FND-NB-A5', 260), ('FND-SOCK-3P', 150), ('FND-BKP-20L', 9), ('FND-CNDL-SND', 48)
) AS q(sku, qty) ON q.sku = p.sku
WHERE w.tenant_id = 'b0000000-0000-4000-8000-000000000001'::uuid
  AND w.code = 'WH-MUM-01'
  AND NOT EXISTS (
    SELECT 1 FROM public.stock_ledger sl
    WHERE sl.tenant_id = w.tenant_id AND sl.idempotency_key = 'seed-open-' || w.code || '-' || p.sku
  );

-- Live channels (status variety drives the Channel Sync Status pill)
INSERT INTO public.channel_connections (tenant_id, channel, region, sandbox, status, last_sync_at)
SELECT 'b0000000-0000-4000-8000-000000000001'::uuid, v.channel, v.region, false, v.status, now() - v.ago
FROM (VALUES
  ('amazon', 'IN', 'connected', interval '4 minutes'),
  ('flipkart', 'IN', 'connected', interval '11 minutes'),
  ('shopify', 'GLOBAL', 'error', interval '3 hours'),
  ('pos', 'IN', 'connected', interval '1 minute')
) AS v(channel, region, status, ago)
WHERE NOT EXISTS (
  SELECT 1 FROM public.channel_connections c
  WHERE c.tenant_id = 'b0000000-0000-4000-8000-000000000001'::uuid
    AND c.channel = v.channel AND c.region = v.region AND c.sandbox = false
);

-- ~220 orders over ~82 days. Deterministic per index so re-seeding is idempotent.
WITH base AS (
  SELECT
    g,
    abs(hashtext('fnd-order-' || g)) AS h,
    CASE
      WHEN g % 20 < 7 THEN 'amazon'
      WHEN g % 20 < 12 THEN 'flipkart'
      WHEN g % 20 < 15 THEN 'shopify'
      WHEN g % 20 < 18 THEN 'offline_pos'
      ELSE 'b2b_wholesale'
    END AS channel
  FROM generate_series(1, 220) AS g
),
priced AS (
  SELECT
    b.*,
    round(
      (CASE WHEN b.channel = 'b2b_wholesale' THEN 18000 + (b.h % 42000) ELSE 399 + (b.h % 4200) END)::numeric,
      4
    ) AS grand_total,
    CASE
      WHEN b.channel IN ('amazon', 'flipkart') AND b.h % 25 = 0 THEN 'return_rto'
      WHEN b.g <= 6 THEN 'pending'
      WHEN b.g <= 14 THEN 'shipped'
      WHEN b.h % 41 = 0 THEN 'cancelled'
      ELSE 'delivered'
    END AS status
  FROM base b
)
INSERT INTO public.orders (
  tenant_id, channel, source, external_order_id, status, payment_type, payment_status, warehouse_id, currency,
  subtotal, tax_total, grand_total, placed_at, created_at, updated_at
)
SELECT
  'b0000000-0000-4000-8000-000000000001'::uuid,
  p.channel,
  CASE p.channel WHEN 'offline_pos' THEN 'pos' WHEN 'b2b_wholesale' THEN 'b2b' ELSE 'marketplace' END,
  upper(left(p.channel, 3)) || '-' || lpad(p.g::text, 6, '0'),
  p.status,
  CASE WHEN p.channel = 'b2b_wholesale' THEN 'credit' ELSE 'prepaid' END,
  CASE WHEN p.status IN ('cancelled', 'return_rto') THEN 'refunded' WHEN p.channel = 'b2b_wholesale' THEN 'unpaid' ELSE 'paid' END,
  (SELECT w.id FROM public.warehouses w
   WHERE w.tenant_id = 'b0000000-0000-4000-8000-000000000001'::uuid
     AND w.code = CASE WHEN p.channel = 'offline_pos' THEN 'STORE-BLR-01' ELSE 'WH-MUM-01' END),
  'INR',
  round(p.grand_total / 1.18, 4),
  p.grand_total - round(p.grand_total / 1.18, 4),
  p.grand_total,
  now() - (p.g * interval '9 hours') - ((p.h % 300) * interval '1 minute'),
  now() - (p.g * interval '9 hours') - ((p.h % 300) * interval '1 minute'),
  now() - (p.g * interval '9 hours')
FROM priced p
ON CONFLICT (tenant_id, channel, external_order_id) DO NOTHING;

INSERT INTO public.usage_counters (tenant_id, metric_key, period_start, period_end, used_value, limit_value)
SELECT t.id, 'monthly_orders', date_trunc('month', now()), date_trunc('month', now()) + interval '1 month',
  (SELECT count(*) FROM public.orders o
   WHERE o.tenant_id = t.id AND o.deleted_at IS NULL AND o.created_at >= date_trunc('month', now())),
  pl.max_monthly_orders
FROM public.tenants t
JOIN public.subscriptions s ON s.tenant_id = t.id AND s.status = 'active'
JOIN public.plans pl ON pl.id = s.plan_id
WHERE t.id IN ('b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002')
ON CONFLICT (tenant_id, metric_key, period_start) DO NOTHING;

INSERT INTO public.notifications (tenant_id, event_type, external_order_id, title, body, deep_link, dedupe_key, created_at)
VALUES
  ('b0000000-0000-4000-8000-000000000001', 'order.created', 'AMA-000001', 'New Amazon order AMA-000001',
   'Ready to pack at Mumbai Primary.', '/dashboard', 'order.created:AMA-000001', now() - interval '9 hours'),
  ('b0000000-0000-4000-8000-000000000001', 'inventory.low_stock', NULL, 'Low stock: FND-BKP-20L',
   '9 units left at Mumbai Primary (reorder point 15).', '/dashboard', 'inventory.low_stock:FND-BKP-20L', now() - interval '2 hours'),
  ('b0000000-0000-4000-8000-000000000001', 'sync.failed', NULL, 'Shopify sync failing',
   'Last successful sync 3 hours ago. Reconnect the channel.', '/dashboard', 'sync.failed:shopify', now() - interval '3 hours')
ON CONFLICT (tenant_id, dedupe_key) DO NOTHING;
