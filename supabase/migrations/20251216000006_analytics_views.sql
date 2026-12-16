-- Allowlisted analytics views (tenant filter via app.current_tenant_id session setting)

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
  AND p.tenant_id = app.current_tenant_id();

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
  AND o.tenant_id = app.current_tenant_id()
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
WHERE sl.tenant_id = app.current_tenant_id()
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
  AND i.tenant_id = app.current_tenant_id();

CREATE OR REPLACE VIEW public.v_freight_variances AS
SELECT
  fr.tenant_id,
  fr.shipment_id,
  fr.billed_amount,
  fr.expected_amount,
  fr.variance,
  fr.status
FROM public.freight_reconciliation fr
WHERE fr.tenant_id = app.current_tenant_id();

CREATE OR REPLACE VIEW public.v_crm_quote_funnel AS
SELECT
  q.tenant_id,
  q.status,
  count(*) AS quote_count,
  sum(q.grand_total) AS pipeline_value
FROM public.quotations q
WHERE q.deleted_at IS NULL
  AND q.tenant_id = app.current_tenant_id()
GROUP BY q.tenant_id, q.status;