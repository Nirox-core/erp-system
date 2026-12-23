-- Phase 9 Part 1: read-only analytics role, role-scoped views, Copilot storage, AI credit metering, anomaly
-- digests, demand forecast inputs and human-in-the-loop draft purchase orders.
--
-- Design notes
--  * The six v_* views stay owned by ai_view_owner (NOBYPASSRLS) with an explicit tenant filter and
--    security_barrier. security_invoker = true would need SELECT on products / orders / ... for ai_readonly,
--    which is exactly what must be refused with 42501. Base-table RLS (FORCE) still applies to the owner.
--  * app.ai_role_views() is the single role -> view matrix. It is enforced inside every view for ai_readonly, by
--    app.ai_assert_views() before a query, and by RLS on stored answers (a demoted user loses old results).
--  * Amounts are NUMERIC and leave SQL as text. All AI table writes go through ledger_writer RPCs.

-- ===========================================================================
-- A. Role -> view matrix
-- ===========================================================================
CREATE FUNCTION app.ai_role_views(p_role text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_role IN ('tenant_admin', 'operations_manager') THEN ARRAY[
      'v_sku_profitability', 'v_channel_rto_metrics', 'v_inventory_velocity', 'v_b2b_receivables_aging', 'v_freight_variances', 'v_crm_quote_funnel']
    WHEN p_role = 'sales_rep' THEN ARRAY['v_b2b_receivables_aging', 'v_crm_quote_funnel']
    WHEN p_role IN ('warehouse_staff', 'viewer') THEN ARRAY['v_channel_rto_metrics', 'v_inventory_velocity']
    ELSE ARRAY[]::text[]
  END;
$$;

-- Inside a view current_user is still the querying role, so this narrows the AI role only; ERP screens that
-- read a view as app_runtime keep their own permission checks.
CREATE FUNCTION app.ai_view_visible(p_view text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT current_user <> 'ai_readonly' OR p_view = ANY (app.ai_role_views(app.current_role()));
$$;

CREATE FUNCTION app.ai_assert_views(p_views text[])
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_allowed text[] := app.ai_role_views(app.current_role());
  v_bad text;
BEGIN
  IF app.current_tenant_id() IS NULL OR p_views IS NULL OR cardinality(p_views) = 0 THEN
    RAISE EXCEPTION 'no analytics view selected' USING ERRCODE = 'OM094', DETAIL = 'none';
  END IF;
  SELECT v INTO v_bad FROM unnest(p_views) v WHERE v IS NULL OR NOT (v = ANY (v_allowed)) ORDER BY v NULLS FIRST LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'this role cannot query that analytics view' USING ERRCODE = 'OM094', DETAIL = pg_catalog.left(coalesce(v_bad, 'none'), 80);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION app.ai_role_views(text), app.ai_view_visible(text), app.ai_assert_views(text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.ai_role_views(text), app.ai_view_visible(text)
  TO ai_readonly, ai_view_owner, app_runtime, ledger_writer, service_role;
GRANT EXECUTE ON FUNCTION app.ai_assert_views(text[]) TO ai_readonly, app_runtime;

-- ===========================================================================
-- B. Curated views (columns are only appended)
-- ===========================================================================
GRANT SELECT (id, tenant_id, order_id, product_id, quantity, returned_qty, taxable_value) ON public.order_items TO ai_view_owner;
GRANT SELECT (tenant_id, bundle_product_id, component_product_id, quantity) ON public.product_bundle_items TO ai_view_owner;
GRANT SELECT (tenant_id, product_id, available, reserved, last_movement_at) ON public.stock_balances TO ai_view_owner;
GRANT SELECT (id, tenant_id, name) ON public.b2b_accounts TO ai_view_owner;
GRANT SELECT (id, base_currency) ON public.tenants TO ai_view_owner;
GRANT SELECT (id, carrier, provider) ON public.shipments TO ai_view_owner;

-- Combos hold no stock and usually no cost of their own: cost falls back to the sum of their components' weighted
-- average cost (unknown when any component is uncosted), as in the catalog. Revenue is net of tax, discount and
-- returned units, in the base currency. Freight is what the courier billed (else quoted), less credits, shared
-- over the order's lines by value; returned orders keep their freight, which is where margin leaks.
CREATE OR REPLACE VIEW public.v_sku_profitability WITH (security_barrier = true) AS
WITH ctx AS (
  SELECT t.id AS tenant_id, coalesce(t.base_currency, 'INR')::text AS currency FROM public.tenants t WHERE t.id = (SELECT app.current_tenant_id())
), lines AS (
  SELECT oi.product_id, oi.order_id,
    CASE WHEN o.status = 'return_rto' THEN 0 ELSE oi.quantity - oi.returned_qty END AS units,
    CASE WHEN o.status = 'return_rto' OR oi.quantity = 0 THEN 0
         ELSE oi.taxable_value * (oi.quantity - oi.returned_qty) / oi.quantity END
      * CASE WHEN o.currency::text = ctx.currency THEN 1 ELSE o.exchange_rate END AS revenue,
    CASE WHEN sum(oi.taxable_value) OVER w > 0 THEN oi.taxable_value / sum(oi.taxable_value) OVER w ELSE 1.0 / count(*) OVER w END AS share
  FROM ctx
  JOIN public.orders o ON o.tenant_id = ctx.tenant_id
  JOIN public.order_items oi ON oi.tenant_id = o.tenant_id AND oi.order_id = o.id
  WHERE o.deleted_at IS NULL AND o.status <> 'cancelled' AND o.placed_at >= now() - interval '30 days'
  WINDOW w AS (PARTITION BY oi.order_id)
), freight AS (
  SELECT s.order_id, sum(coalesce(fr.billed_amount, fr.expected_amount, 0) - coalesce(fr.credit_amount, 0)) AS amount
  FROM ctx
  JOIN public.freight_reconciliation fr ON fr.tenant_id = ctx.tenant_id AND fr.status <> 'void' AND (fr.currency IS NULL OR fr.currency::text = ctx.currency)
  JOIN public.shipments s ON s.tenant_id = fr.tenant_id AND s.id = fr.shipment_id
  WHERE s.order_id IS NOT NULL
  GROUP BY s.order_id
), sales AS (
  SELECT l.product_id, sum(l.units) AS units, sum(l.revenue) AS revenue, sum(coalesce(f.amount, 0) * l.share) AS freight
  FROM lines l LEFT JOIN freight f ON f.order_id = l.order_id
  WHERE l.product_id IS NOT NULL
  GROUP BY l.product_id
), combo AS (
  SELECT b.bundle_product_id, CASE WHEN count(*) = count(c.cost_price) THEN sum(c.cost_price * b.quantity) END AS cost
  FROM ctx
  JOIN public.product_bundle_items b ON b.tenant_id = ctx.tenant_id
  JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id
  GROUP BY b.bundle_product_id
), base AS (
  SELECT p.tenant_id, p.id, p.sku, p.name, p.selling_price, p.is_bundle, ctx.currency,
    coalesce(p.cost_price, CASE WHEN p.is_bundle THEN combo.cost END) AS cost,
    coalesce(s.units, 0) AS units, coalesce(s.revenue, 0) AS revenue, coalesce(s.freight, 0) AS freight
  FROM ctx
  JOIN public.products p ON p.tenant_id = ctx.tenant_id
  LEFT JOIN combo ON combo.bundle_product_id = p.id
  LEFT JOIN sales s ON s.product_id = p.id
  WHERE p.deleted_at IS NULL
)
SELECT b.tenant_id, b.id AS product_id, b.sku, b.name, b.cost::numeric(14, 4) AS cost_price, b.selling_price,
  CASE WHEN b.selling_price > 0 AND b.cost IS NOT NULL THEN (b.selling_price - b.cost) / b.selling_price * 100 END AS margin_pct,
  b.is_bundle, b.currency,
  round(b.units, 4) AS units_sold_30d,
  round(b.revenue, 4) AS revenue_30d,
  round(b.cost * b.units, 4) AS cogs_30d,
  round(b.freight, 4) AS freight_30d,
  round(b.revenue - b.cost * b.units - b.freight, 4) AS net_profit_30d,
  CASE WHEN b.revenue > 0 AND b.cost IS NOT NULL THEN round((b.revenue - b.cost * b.units - b.freight) / b.revenue * 100, 2) END AS net_margin_pct_30d
FROM base b
WHERE (SELECT app.current_role()) IN ('tenant_admin', 'operations_manager') AND (SELECT app.ai_view_visible('v_sku_profitability'));

CREATE OR REPLACE VIEW public.v_channel_rto_metrics WITH (security_barrier = true) AS
SELECT o.tenant_id, o.channel,
  count(*) FILTER (WHERE x.is_rto) AS rto_count,
  count(*) AS order_count,
  CASE WHEN count(*) > 0 THEN count(*) FILTER (WHERE x.is_rto)::numeric / count(*)::numeric * 100 ELSE 0 END AS rto_rate_pct,
  count(*) FILTER (WHERE o.status = 'delivered') AS delivered_count,
  count(*) FILTER (WHERE o.status = 'cancelled') AS cancelled_count
FROM public.orders o
CROSS JOIN LATERAL (
  SELECT o.status = 'return_rto' OR EXISTS (
    SELECT 1 FROM public.shipments s
    WHERE s.tenant_id = o.tenant_id AND s.order_id = o.id AND s.status IN ('rto_in_transit', 'rto_delivered', 'rto_received')) AS is_rto
) x
WHERE o.deleted_at IS NULL AND o.tenant_id = (SELECT app.current_tenant_id()) AND (SELECT app.ai_view_visible('v_channel_rto_metrics'))
GROUP BY o.tenant_id, o.channel;

-- Every stock-holding SKU, moving or not (idle stock is the interesting part). The ledger moves components, never
-- combos, so units sold already include demand that arrived through combos. Quantities only, no cost.
CREATE OR REPLACE VIEW public.v_inventory_velocity WITH (security_barrier = true) AS
WITH moves AS (
  SELECT sl.product_id,
    sum(abs(sl.quantity_delta)) FILTER (WHERE sl.quantity_delta < 0 AND sl.created_at >= now() - interval '30 days') AS units_out,
    max(sl.created_at) AS last_at,
    coalesce(-sum(sl.quantity_delta) FILTER (WHERE sl.movement_type = 'sale' AND sl.created_at >= now() - interval '30 days'), 0) AS sold_30,
    coalesce(-sum(sl.quantity_delta) FILTER (WHERE sl.movement_type = 'sale'), 0) AS sold_90,
    coalesce(sum(sl.quantity_delta) FILTER (WHERE sl.movement_type = 'purchase_receipt' AND sl.created_at >= now() - interval '30 days'), 0) AS bought_30
  FROM public.stock_ledger sl
  WHERE sl.tenant_id = (SELECT app.current_tenant_id()) AND sl.created_at >= now() - interval '90 days'
  GROUP BY sl.product_id
), held AS (
  SELECT b.product_id, sum(b.available) AS available, sum(b.reserved) AS reserved, max(b.last_movement_at) AS last_at
  FROM public.stock_balances b WHERE b.tenant_id = (SELECT app.current_tenant_id()) GROUP BY b.product_id
)
SELECT p.tenant_id, p.id AS product_id, p.sku,
  m.units_out AS units_out_30d_hint,
  greatest(m.last_at, h.last_at) AS last_movement_at,
  coalesce(m.sold_30, 0) AS units_sold_30d,
  coalesce(m.bought_30, 0) AS units_purchased_30d,
  p.name,
  coalesce(m.sold_90, 0) AS units_sold_90d,
  coalesce(h.available, 0) AS available_qty,
  coalesce(h.reserved, 0) AS reserved_qty,
  round(coalesce(m.sold_30, 0) / 30, 4) AS avg_daily_units_30d,
  CASE WHEN m.sold_30 > 0 THEN round(greatest(coalesce(h.available, 0), 0) * 30 / m.sold_30, 1) END AS days_of_cover
FROM public.products p
LEFT JOIN moves m ON m.product_id = p.id
LEFT JOIN held h ON h.product_id = p.id
WHERE p.tenant_id = (SELECT app.current_tenant_id()) AND p.deleted_at IS NULL AND NOT p.is_bundle AND p.track_inventory
  AND (SELECT app.ai_view_visible('v_inventory_velocity'));

-- Sales reps see the invoices they created, the same rule as invoices_read_scope.
CREATE OR REPLACE VIEW public.v_b2b_receivables_aging WITH (security_barrier = true) AS
SELECT i.tenant_id, i.id AS invoice_id, i.invoice_number, i.grand_total, i.status, i.created_at,
  now()::date - i.created_at::date AS age_days,
  i.b2b_account_id, i.currency, i.balance_due, i.due_date, greatest(now()::date - i.due_date, 0) AS days_overdue,
  a.name AS account_name,
  CASE WHEN i.due_date IS NULL OR now()::date <= i.due_date THEN 'current' WHEN now()::date - i.due_date <= 30 THEN '1-30'
       WHEN now()::date - i.due_date <= 60 THEN '31-60' WHEN now()::date - i.due_date <= 90 THEN '61-90' ELSE '90+' END AS aging_bucket
FROM public.invoices i
LEFT JOIN public.b2b_accounts a ON a.tenant_id = i.tenant_id AND a.id = i.b2b_account_id
WHERE i.deleted_at IS NULL AND i.b2b_account_id IS NOT NULL AND i.invoice_type = 'tax_invoice'
  AND i.status IN ('issued', 'partially_paid') AND i.balance_due > 0
  AND i.tenant_id = (SELECT app.current_tenant_id())
  AND ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager')
       OR ((SELECT app.current_role()) = 'sales_rep' AND i.created_by = (SELECT app.current_app_user_id())))
  AND (SELECT app.ai_view_visible('v_b2b_receivables_aging'));

CREATE OR REPLACE VIEW public.v_freight_variances WITH (security_barrier = true) AS
SELECT fr.tenant_id, fr.shipment_id, fr.billed_amount, fr.expected_amount, fr.variance, fr.status, fr.currency, fr.quoted_weight_kg,
  fr.billed_weight_kg, fr.cod_expected_amount, fr.cod_remitted_amount, fr.weight_variance_kg, fr.cod_remittance_status, fr.cod_remitted_at,
  fr.billed_at, fr.resolution, fr.credit_amount,
  coalesce(s.carrier, s.provider) AS carrier,
  CASE WHEN fr.expected_amount > 0 THEN round(fr.variance / fr.expected_amount * 100, 2) END AS variance_pct
FROM public.freight_reconciliation fr
LEFT JOIN public.shipments s ON s.tenant_id = fr.tenant_id AND s.id = fr.shipment_id
WHERE fr.tenant_id = (SELECT app.current_tenant_id()) AND fr.status <> 'void'
  AND (SELECT app.current_role()) IN ('tenant_admin', 'operations_manager') AND (SELECT app.ai_view_visible('v_freight_variances'));

CREATE OR REPLACE VIEW public.v_crm_quote_funnel WITH (security_barrier = true) AS
SELECT q.tenant_id, q.status, count(*) AS quote_count,
  sum(coalesce(q.base_grand_total, q.grand_total)) AS pipeline_value,
  count(*) FILTER (WHERE q.status = 'sent' AND q.expires_at <= now()) AS expired_count,
  count(*) FILTER (WHERE q.status = 'sent' AND q.expires_at > now() AND q.expires_at <= now() + interval '7 days') AS expiring_7d_count,
  coalesce(sum(coalesce(q.base_grand_total, q.grand_total))
    FILTER (WHERE q.status = 'sent' AND q.expires_at > now() AND q.expires_at <= now() + interval '7 days'), 0) AS expiring_7d_value
FROM public.quotations q
WHERE q.deleted_at IS NULL AND q.tenant_id = (SELECT app.current_tenant_id())
  AND (SELECT app.current_role()) IS DISTINCT FROM 'warehouse_staff'
  AND ((SELECT app.current_role()) IS DISTINCT FROM 'sales_rep' OR q.assigned_user_id = (SELECT app.current_app_user_id())
       OR q.created_by = (SELECT app.current_app_user_id()))
  AND (SELECT app.ai_view_visible('v_crm_quote_funnel'))
GROUP BY q.tenant_id, q.status;

-- ===========================================================================
-- C. ai_readonly: USAGE on public + SELECT on the six views, nothing else
-- ===========================================================================
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ai_readonly, ai_login;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ai_readonly, ai_login;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM ai_readonly, ai_login;
REVOKE CREATE ON SCHEMA public FROM ai_readonly, ai_login;
GRANT USAGE ON SCHEMA public TO ai_readonly;
GRANT SELECT ON public.v_sku_profitability, public.v_channel_rto_metrics, public.v_inventory_velocity,
  public.v_b2b_receivables_aging, public.v_freight_variances, public.v_crm_quote_funnel TO ai_readonly;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.v_sku_profitability, public.v_channel_rto_metrics, public.v_inventory_velocity,
  public.v_b2b_receivables_aging, public.v_freight_variances, public.v_crm_quote_funnel FROM app_runtime;

-- The login starts read only; lib/ai/readonly-db.ts opens one read-write transaction to store the verified
-- context, switches to ai_readonly, and makes the transaction read only before any model-written SQL runs.
ALTER ROLE ai_login SET default_transaction_read_only = on;
ALTER ROLE ai_login SET statement_timeout = '5s';
ALTER ROLE ai_login SET lock_timeout = '2s';
-- Support sessions (audited, time-boxed) use the same assistant as the workspace they are helping.
GRANT EXECUTE ON FUNCTION app.set_impersonation_context_jwt(text, uuid, text) TO ai_login;

-- ===========================================================================
-- D. AI tables
-- ===========================================================================
ALTER TABLE public.ai_conversations
  ADD COLUMN last_message_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN message_count integer NOT NULL DEFAULT 0,
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT ai_conversations_shape CHECK (char_length(coalesce(title, '')) <= 200 AND message_count BETWEEN 0 AND 400);
CREATE INDEX ai_conversations_tenant_user_idx ON public.ai_conversations (tenant_id, user_id, last_message_at DESC) WHERE deleted_at IS NULL;

ALTER TABLE public.ai_messages
  ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY,
  ADD COLUMN title text,
  ADD COLUMN sql_text text,
  ADD COLUMN views text[] NOT NULL DEFAULT '{}',
  ADD COLUMN result jsonb,
  ADD COLUMN chart jsonb,
  ADD COLUMN provider text,
  ADD COLUMN model text,
  ADD COLUMN sandbox boolean NOT NULL DEFAULT false,
  ADD COLUMN usage_log_id uuid,
  ADD COLUMN request_key text,
  ADD CONSTRAINT ai_messages_shape CHECK (
    role IN ('user', 'assistant') AND char_length(content) BETWEEN 1 AND 8000 AND char_length(coalesce(title, '')) <= 200
    AND char_length(coalesce(sql_text, '')) <= 8000 AND octet_length(coalesce(result, '{}')::text) <= 600000
    AND octet_length(coalesce(chart, '{}')::text) <= 4000
    AND views <@ ARRAY['v_sku_profitability', 'v_channel_rto_metrics', 'v_inventory_velocity', 'v_b2b_receivables_aging', 'v_freight_variances', 'v_crm_quote_funnel']
    AND (result IS NULL OR (role = 'assistant' AND cardinality(views) > 0)));
CREATE INDEX ai_messages_tenant_conversation_seq_idx ON public.ai_messages (tenant_id, conversation_id, seq);
CREATE INDEX ai_messages_tenant_request_idx ON public.ai_messages (tenant_id, request_key) WHERE request_key IS NOT NULL;

ALTER TABLE public.ai_insights_digests
  ADD COLUMN kind text NOT NULL DEFAULT 'daily',
  ADD COLUMN narrative text,
  ADD COLUMN source text NOT NULL DEFAULT 'deterministic',
  ADD COLUMN findings_count integer NOT NULL DEFAULT 0,
  ADD COLUMN provider text,
  ADD COLUMN model text,
  ADD COLUMN sandbox boolean NOT NULL DEFAULT false,
  ADD COLUMN generated_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  ADD COLUMN notification_id uuid,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  DROP CONSTRAINT ai_insights_digests_tenant_id_digest_date_key,
  ADD CONSTRAINT ai_insights_digests_period_key UNIQUE (tenant_id, kind, digest_date),
  ADD CONSTRAINT ai_insights_digests_shape CHECK (
    kind IN ('daily', 'weekly') AND source IN ('deterministic', 'ai') AND char_length(coalesce(narrative, '')) <= 4000
    AND octet_length(summary::text) <= 200000 AND findings_count >= 0);

ALTER TABLE public.ai_forecast_runs
  ADD COLUMN horizon_days integer NOT NULL DEFAULT 30,
  ADD COLUMN params jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN sku_count integer NOT NULL DEFAULT 0,
  ADD COLUMN narrative text,
  ADD COLUMN provider text,
  ADD COLUMN model text,
  ADD COLUMN sandbox boolean NOT NULL DEFAULT false,
  ADD COLUMN created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  ADD COLUMN draft_po_ids uuid[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT ai_forecast_runs_shape CHECK (
    status IN ('completed', 'failed') AND horizon_days BETWEEN 7 AND 180 AND char_length(coalesce(narrative, '')) <= 4000
    AND octet_length(result::text) <= 1000000);
CREATE INDEX ai_forecast_runs_tenant_created_idx ON public.ai_forecast_runs (tenant_id, created_at DESC);

-- credits_remaining NULL = unlimited plan. credits_used mirrors the month's ai_usage_logs; bonus_credits are one-off
-- grants by platform staff for this month only.
ALTER TABLE public.ai_credit_balances
  ALTER COLUMN credits_remaining DROP NOT NULL,
  ADD COLUMN credits_used bigint NOT NULL DEFAULT 0,
  ADD COLUMN bonus_credits bigint NOT NULL DEFAULT 0,
  ADD CONSTRAINT ai_credit_balances_counts CHECK (credits_used >= 0 AND bonus_credits >= 0);

ALTER TABLE public.ai_usage_logs
  ADD COLUMN user_id uuid REFERENCES public.users (id) ON DELETE SET NULL,
  ADD COLUMN status text NOT NULL DEFAULT 'settled',
  ADD COLUMN credits_reserved integer NOT NULL DEFAULT 0,
  ADD COLUMN provider text,
  ADD COLUMN model text,
  ADD COLUMN sandbox boolean NOT NULL DEFAULT false,
  ADD COLUMN input_tokens integer,
  ADD COLUMN output_tokens integer,
  ADD COLUMN error_code text,
  ADD COLUMN request_key text,
  ADD COLUMN settled_at timestamptz,
  ADD CONSTRAINT ai_usage_logs_shape CHECK (
    status IN ('reserved', 'settled', 'refunded') AND credits_reserved >= 0 AND (status <> 'refunded' OR credits_used = 0)
    AND feature ~ '^[a-z_]{3,40}$' AND coalesce(error_code, 'x') ~ '^[a-z0-9_]{1,60}$'
    AND coalesce(input_tokens, 0) >= 0 AND coalesce(output_tokens, 0) >= 0);
CREATE UNIQUE INDEX ai_usage_logs_request_key ON public.ai_usage_logs (tenant_id, user_id, request_key)
  WHERE request_key IS NOT NULL AND status <> 'refunded';
CREATE INDEX ai_usage_logs_tenant_reserved_idx ON public.ai_usage_logs (tenant_id, created_at) WHERE status = 'reserved';

CREATE TRIGGER ai_conversations_05_guard BEFORE INSERT OR UPDATE ON public.ai_conversations
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();
CREATE TRIGGER ai_messages_05_guard BEFORE INSERT OR UPDATE ON public.ai_messages
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('conversation_id=ai_conversations', 'usage_log_id=ai_usage_logs');
CREATE TRIGGER ai_insights_digests_05_guard BEFORE INSERT OR UPDATE ON public.ai_insights_digests
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('notification_id=notifications');
CREATE TRIGGER ai_forecast_runs_05_guard BEFORE INSERT OR UPDATE ON public.ai_forecast_runs
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();
CREATE TRIGGER ai_credit_balances_05_guard BEFORE INSERT OR UPDATE ON public.ai_credit_balances
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();
CREATE TRIGGER ai_usage_logs_05_guard BEFORE INSERT OR UPDATE ON public.ai_usage_logs
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();

-- Reads narrow by role and owner; writes only through the RPCs below.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.ai_conversations, public.ai_messages, public.ai_insights_digests,
  public.ai_forecast_runs, public.ai_credit_balances, public.ai_usage_logs FROM app_runtime;
GRANT SELECT, INSERT, UPDATE ON public.ai_conversations, public.ai_messages, public.ai_insights_digests,
  public.ai_forecast_runs, public.ai_credit_balances, public.ai_usage_logs TO ledger_writer;

CREATE POLICY ai_conversations_own ON public.ai_conversations AS RESTRICTIVE FOR SELECT TO app_runtime
  USING (user_id = (SELECT app.current_app_user_id()) AND deleted_at IS NULL);
-- A stored answer is readable only while the owner's role may still query every view behind it.
CREATE POLICY ai_messages_own ON public.ai_messages AS RESTRICTIVE FOR SELECT TO app_runtime
  USING (views <@ (SELECT app.ai_role_views(app.current_role()))
         AND EXISTS (SELECT 1 FROM public.ai_conversations c WHERE c.tenant_id = ai_messages.tenant_id AND c.id = ai_messages.conversation_id));
CREATE POLICY ai_insights_digests_managers ON public.ai_insights_digests AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));
CREATE POLICY ai_forecast_runs_managers ON public.ai_forecast_runs AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));
CREATE POLICY ai_usage_logs_scope ON public.ai_usage_logs AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager') OR user_id = (SELECT app.current_app_user_id()));
-- Scheduled digests: ledger_writer without a tenant context, reachable only from the sync_worker login.
CREATE POLICY ai_insights_digests_ledger_worker ON public.ai_insights_digests FOR ALL TO ledger_writer
  USING ((SELECT app.sync_runner_scope(tenant_id))) WITH CHECK ((SELECT app.sync_runner_scope(tenant_id)));

-- ===========================================================================
-- E. Credit metering: reserve -> provider call -> settle or refund
-- ===========================================================================
CREATE FUNCTION app.ai_credit_state(p_tenant uuid)
RETURNS TABLE (period_start timestamptz, period_end timestamptz, plan_limit bigint, monthly_limit bigint, bonus bigint, used bigint, remaining bigint)
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_sub record;
BEGIN
  SELECT s.status, s.trial_ends_at, p.ai_credits_monthly INTO v_sub
  FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
  WHERE s.tenant_id = p_tenant AND s.status IN ('trialing', 'active', 'past_due') ORDER BY s.created_at DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no active subscription for this workspace' USING ERRCODE = 'OM010';
  END IF;
  IF v_sub.status = 'trialing' AND v_sub.trial_ends_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'trial has ended' USING ERRCODE = 'OM012';
  END IF;
  period_start := pg_catalog.date_trunc('month', pg_catalog.now(), 'UTC');
  period_end := pg_catalog.date_trunc('month', pg_catalog.now(), 'UTC') + interval '1 month';
  plan_limit := v_sub.ai_credits_monthly;
  monthly_limit := app.effective_limit(p_tenant, 'ai_credits', v_sub.ai_credits_monthly);
  SELECT coalesce(max(b.bonus_credits), 0) INTO bonus FROM public.ai_credit_balances b
  WHERE b.tenant_id = p_tenant AND b.period_start = ai_credit_state.period_start;
  -- The log is the source of truth, so /admin, plan checks and this balance cannot drift apart.
  SELECT coalesce(sum(l.credits_used), 0) INTO used FROM public.ai_usage_logs l
  WHERE l.tenant_id = p_tenant AND l.created_at >= ai_credit_state.period_start;
  remaining := CASE WHEN monthly_limit IS NOT NULL THEN greatest(monthly_limit + bonus - used, 0) END;
  RETURN NEXT;
END;
$$;

-- Caller holds the tenant's 'ai_credits' advisory lock.
CREATE FUNCTION app.ai_credit_sync(p_tenant uuid)
RETURNS bigint
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v record;
BEGIN
  SELECT s.* INTO v FROM app.ai_credit_state(p_tenant) s;
  INSERT INTO public.ai_credit_balances AS b (tenant_id, period_start, period_end, credits_used, credits_remaining)
  VALUES (p_tenant, v.period_start, v.period_end, v.used, v.remaining)
  ON CONFLICT (tenant_id, period_start) DO UPDATE
    SET credits_used = EXCLUDED.credits_used, credits_remaining = EXCLUDED.credits_remaining, updated_at = pg_catalog.now();
  RETURN v.remaining;
END;
$$;

CREATE FUNCTION app.rpc_ai_credit_reserve(p_feature text, p_credits integer, p_key text, p_metadata jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_remaining bigint;
  v_id uuid;
BEGIN
  PERFORM app.require_role_locked(CASE p_feature
    WHEN 'copilot' THEN ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff', 'sales_rep', 'viewer']
    WHEN 'digest' THEN ARRAY['tenant_admin', 'operations_manager']
    WHEN 'forecast' THEN ARRAY['tenant_admin', 'operations_manager']
    WHEN 'listing_optimizer' THEN ARRAY['tenant_admin', 'operations_manager']
    WHEN 'bill_ocr' THEN ARRAY['tenant_admin', 'operations_manager']
    ELSE ARRAY[]::text[] END);
  IF p_credits IS NULL OR p_credits NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid credit amount' USING ERRCODE = '22023', DETAIL = 'credits';
  END IF;
  IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,99}$' THEN
    RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023', DETAIL = 'idempotency_key';
  END IF;
  IF pg_catalog.octet_length(coalesce(p_metadata, '{}'::jsonb)::text) > 2000 THEN
    RAISE EXCEPTION 'metadata too large' USING ERRCODE = '22023', DETAIL = 'metadata';
  END IF;
  IF NOT app.feature_enabled('ai') THEN
    RAISE EXCEPTION 'AI features are turned off for this workspace' USING ERRCODE = 'OM054', DETAIL = 'ai';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ai_credits:' || v_tenant::text, 0));
  -- A crashed request never settles: give its credits back after 15 minutes.
  UPDATE public.ai_usage_logs l SET status = 'refunded', credits_used = 0, error_code = 'abandoned', settled_at = pg_catalog.now()
  WHERE l.tenant_id = v_tenant AND l.status = 'reserved' AND l.created_at < pg_catalog.now() - interval '15 minutes';
  IF EXISTS (SELECT 1 FROM public.ai_usage_logs l WHERE l.tenant_id = v_tenant AND l.user_id = app.current_app_user_id()
             AND l.request_key = p_key AND l.status <> 'refunded') THEN
    RAISE EXCEPTION 'this request is already running or done' USING ERRCODE = 'OM003';
  END IF;
  -- Failed calls are refunded but still cost provider money: stop a user who keeps producing them.
  IF (SELECT count(*) FROM public.ai_usage_logs l WHERE l.tenant_id = v_tenant AND l.user_id = app.current_app_user_id()
      AND l.status = 'refunded' AND l.created_at > pg_catalog.now() - interval '1 hour') >= 30 THEN
    RAISE EXCEPTION 'too many failed AI requests, try again later' USING ERRCODE = 'OM093', DETAIL = 'too_many_failures';
  END IF;
  SELECT s.remaining INTO v_remaining FROM app.ai_credit_state(v_tenant) s;
  IF v_remaining IS NOT NULL AND v_remaining < p_credits THEN
    RAISE EXCEPTION 'AI credits used up for this month' USING ERRCODE = 'OM090', DETAIL = 'ai_credits';
  END IF;
  INSERT INTO public.ai_usage_logs (tenant_id, user_id, feature, credits_used, credits_reserved, status, request_key, metadata)
  VALUES (v_tenant, app.current_app_user_id(), p_feature, p_credits, p_credits, 'reserved', p_key, coalesce(p_metadata, '{}'::jsonb))
  RETURNING id INTO v_id;
  v_remaining := app.ai_credit_sync(v_tenant);
  RETURN jsonb_build_object('usage_id', v_id, 'credits', p_credits, 'remaining', v_remaining, 'unlimited', v_remaining IS NULL);
END;
$$;

-- Closes the caller's own reservation once. p: {ok, provider, model, sandbox, input_tokens, output_tokens, error_code}
CREATE FUNCTION app.rpc_ai_credit_settle(p_usage_id uuid, p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_ok boolean := coalesce((p->>'ok')::boolean, false);
  v_log record;
  v_remaining bigint;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ai_credits:' || v_tenant::text, 0));
  SELECT l.id, l.status, l.credits_reserved INTO v_log FROM public.ai_usage_logs l
  WHERE l.tenant_id = v_tenant AND l.id = p_usage_id AND l.user_id = app.current_app_user_id() FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'usage record not found' USING ERRCODE = 'OM002', DETAIL = 'usage_id';
  END IF;
  IF v_log.status = 'reserved' THEN
    UPDATE public.ai_usage_logs l SET
      status = CASE WHEN v_ok THEN 'settled' ELSE 'refunded' END,
      credits_used = CASE WHEN v_ok THEN l.credits_reserved ELSE 0 END,
      provider = pg_catalog.left(p->>'provider', 40), model = pg_catalog.left(p->>'model', 120),
      sandbox = coalesce((p->>'sandbox')::boolean, false),
      input_tokens = (p->>'input_tokens')::integer, output_tokens = (p->>'output_tokens')::integer,
      error_code = CASE WHEN v_ok THEN NULL ELSE coalesce(p->>'error_code', 'failed') END, settled_at = pg_catalog.now()
    WHERE l.tenant_id = v_tenant AND l.id = p_usage_id;
    v_log.status := CASE WHEN v_ok THEN 'settled' ELSE 'refunded' END;
  END IF;
  v_remaining := app.ai_credit_sync(v_tenant);
  RETURN jsonb_build_object('status', v_log.status, 'remaining', v_remaining, 'unlimited', v_remaining IS NULL);
END;
$$;

CREATE FUNCTION app.rpc_ai_credit_status()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v record;
BEGIN
  SELECT s.* INTO v FROM app.ai_credit_state(app.require_tenant()) s;
  RETURN jsonb_build_object('period_start', v.period_start, 'period_end', v.period_end, 'plan_limit', v.plan_limit, 'monthly_limit', v.monthly_limit,
    'bonus', v.bonus, 'used', v.used, 'remaining', v.remaining, 'unlimited', v.monthly_limit IS NULL);
END;
$$;

CREATE FUNCTION app.rpc_ai_usage_overview(p_days integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_from timestamptz;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_days IS NULL OR p_days NOT BETWEEN 1 AND 90 THEN
    RAISE EXCEPTION 'invalid range' USING ERRCODE = '22023', DETAIL = 'days';
  END IF;
  v_from := pg_catalog.date_trunc('day', pg_catalog.now(), 'UTC') - pg_catalog.make_interval(days => p_days - 1);
  RETURN jsonb_build_object(
    'balance', app.rpc_ai_credit_status(),
    'days', p_days,
    'by_feature', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.credits DESC, x.feature), '[]'::jsonb) FROM (
      SELECT l.feature, count(*) AS requests, sum(l.credits_used) AS credits, count(*) FILTER (WHERE l.status = 'refunded') AS refunded
      FROM public.ai_usage_logs l WHERE l.tenant_id = v_tenant AND l.created_at >= v_from GROUP BY l.feature) x),
    'by_day', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.day), '[]'::jsonb) FROM (
      SELECT (l.created_at AT TIME ZONE 'UTC')::date AS day, count(*) AS requests, sum(l.credits_used) AS credits
      FROM public.ai_usage_logs l WHERE l.tenant_id = v_tenant AND l.created_at >= v_from GROUP BY 1) x),
    'recent', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.created_at DESC), '[]'::jsonb) FROM (
      SELECT l.id, l.feature, l.status, l.credits_used, l.provider, l.model, l.sandbox, l.error_code, l.created_at, coalesce(u.full_name, u.email) AS user_name
      FROM public.ai_usage_logs l LEFT JOIN public.users u ON u.id = l.user_id
      WHERE l.tenant_id = v_tenant ORDER BY l.created_at DESC, l.id LIMIT 50) x));
END;
$$;

-- ===========================================================================
-- F. Copilot conversations (question and answer are stored together, once)
-- ===========================================================================
CREATE FUNCTION app.rpc_ai_message_save(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_user uuid := app.current_app_user_id();
  v_conv uuid := (p->>'conversation_id')::uuid;
  v_key text := p->>'request_key';
  v_views text[] := ARRAY(SELECT jsonb_array_elements_text(coalesce(p->'views', '[]'::jsonb)));
  v_count integer;
  v_id uuid;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff', 'sales_rep', 'viewer']);
  IF cardinality(v_views) > 0 THEN
    IF NOT (v_views <@ app.ai_role_views(app.current_role())) THEN
      RAISE EXCEPTION 'this role cannot store that analytics view' USING ERRCODE = 'OM094', DETAIL = 'views';
    END IF;
  END IF;
  IF v_conv IS NULL THEN
    INSERT INTO public.ai_conversations (tenant_id, user_id, title) VALUES (v_tenant, v_user, pg_catalog.left(p->>'question', 120)) RETURNING id INTO v_conv;
  ELSE
    SELECT c.message_count INTO v_count FROM public.ai_conversations c
    WHERE c.tenant_id = v_tenant AND c.id = v_conv AND c.user_id = v_user AND c.deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'conversation not found' USING ERRCODE = 'OM002', DETAIL = 'conversation_id';
    END IF;
    IF v_count >= 200 THEN
      RAISE EXCEPTION 'conversation is full; start a new one' USING ERRCODE = '22023', DETAIL = 'conversation_id';
    END IF;
  END IF;
  INSERT INTO public.ai_messages (tenant_id, conversation_id, role, content, request_key) VALUES (v_tenant, v_conv, 'user', p->>'question', v_key);
  INSERT INTO public.ai_messages (tenant_id, conversation_id, role, content, title, sql_text, views, result, chart, provider, model, sandbox, usage_log_id, request_key)
  VALUES (v_tenant, v_conv, 'assistant', p->>'answer', p->>'title', p->>'sql', v_views, nullif(p->'result', 'null'::jsonb), nullif(p->'chart', 'null'::jsonb),
          p->>'provider', p->>'model', coalesce((p->>'sandbox')::boolean, false), (p->>'usage_id')::uuid, v_key)
  RETURNING id INTO v_id;
  UPDATE public.ai_conversations c SET message_count = c.message_count + 2, last_message_at = pg_catalog.now()
  WHERE c.tenant_id = v_tenant AND c.id = v_conv;
  RETURN jsonb_build_object('conversation_id', v_conv, 'message_id', v_id);
END;
$$;

CREATE FUNCTION app.rpc_ai_conversation_delete(p_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.ai_conversations c SET deleted_at = pg_catalog.now()
  WHERE c.tenant_id = app.require_tenant() AND c.id = p_id AND c.user_id = app.current_app_user_id() AND c.deleted_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'conversation not found' USING ERRCODE = 'OM002', DETAIL = 'conversation_id';
  END IF;
END;
$$;

-- ===========================================================================
-- G. Anomaly digests
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.notify_event_valid(p_event text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_event IN ('order.created', 'order.cancelled', 'order.sla_warning', 'return.created', 'inventory.low_stock',
                     'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed',
                     'crm.followup_due', 'ndr.action_needed', 'risk.dead_stock', 'risk.single_supplier',
                     'risk.overdue_receivable', 'risk.weight_discrepancy', 'risk.sync_failures', 'ai.digest_ready');
$$;

CREATE OR REPLACE FUNCTION app.notify_event_roles(p_event text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_event IN ('order.created', 'order.cancelled', 'order.sla_warning')
      THEN ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff', 'viewer']
    WHEN p_event IN ('return.created', 'inventory.low_stock')
      THEN ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']
    WHEN p_event IN ('ndr.action_needed', 'sync.failed', 'quote.accepted', 'quote.revision_requested', 'quote.margin_approval_needed',
                     'risk.dead_stock', 'risk.single_supplier', 'risk.overdue_receivable', 'risk.weight_discrepancy', 'risk.sync_failures',
                     'ai.digest_ready')
      THEN ARRAY['tenant_admin', 'operations_manager']
    ELSE ARRAY[]::text[]
  END;
$$;

CREATE OR REPLACE FUNCTION app.notify_event_severity(p_event text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_event IN ('order.cancelled', 'ndr.action_needed') THEN 'critical'
    WHEN p_event IN ('order.created', 'quote.accepted', 'ai.digest_ready') THEN 'info'
    ELSE 'warning'
  END;
$$;

CREATE OR REPLACE FUNCTION app.notify_list_link(p_event text, p_channel text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_event
    WHEN 'order.created' THEN CASE WHEN p_channel ~ '^[a-z0-9_]{1,40}$' THEN '/orders?channel=' || p_channel ELSE '/orders' END
    WHEN 'order.cancelled' THEN '/orders?status=cancelled'
    WHEN 'order.sla_warning' THEN '/orders?sla=due_soon'
    WHEN 'return.created' THEN '/orders?status=return_rto'
    WHEN 'inventory.low_stock' THEN '/inventory?lowStockOnly=1'
    WHEN 'sync.failed' THEN '/integrations/sync'
    WHEN 'quote.accepted' THEN '/quotations?status=accepted'
    WHEN 'quote.revision_requested' THEN '/quotations?status=revision_requested'
    WHEN 'quote.margin_approval_needed' THEN '/quotations?status=pending_margin_approval'
    WHEN 'crm.followup_due' THEN '/crm'
    WHEN 'ndr.action_needed' THEN '/logistics/ndr'
    WHEN 'risk.dead_stock' THEN '/inventory'
    WHEN 'risk.single_supplier' THEN '/procurement/suppliers'
    WHEN 'risk.overdue_receivable' THEN '/b2b'
    WHEN 'risk.weight_discrepancy' THEN '/reconciliation/freight'
    WHEN 'risk.sync_failures' THEN '/integrations/sync'
    WHEN 'ai.digest_ready' THEN '/ai/digests'
  END;
$$;

-- Deterministic detector: no model involved, every number comes from here. It reads the base tables behind the
-- six views (same formulas; pgTAP compares them) because a scheduled run has no user context for the views.
-- p_days is the quote-expiry look-ahead: 3 (daily) or 7 (weekly).
CREATE FUNCTION app.ai_detect_anomalies(p_tenant uuid, p_days integer)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_base text := pg_catalog.btrim(app.tenant_base_currency(p_tenant));
  v_from timestamptz := pg_catalog.now() - interval '30 days';
  v_today date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
  v_dead_days integer := 60;
  v_grace integer := 0;
  v_weight_pct integer := 10;
  v_weight_min integer := 3;
  v_out jsonb := '[]'::jsonb;
  v_f jsonb;
BEGIN
  SELECT s.dead_stock_days, s.overdue_grace_days, s.weight_variance_pct, s.weight_min_shipments
    INTO v_dead_days, v_grace, v_weight_pct, v_weight_min FROM public.risk_settings s WHERE s.tenant_id = p_tenant;
  v_dead_days := coalesce(v_dead_days, 60);
  v_grace := coalesce(v_grace, 0);
  v_weight_pct := coalesce(v_weight_pct, 10);
  v_weight_min := coalesce(v_weight_min, 3);

  -- 1. SKUs that lost money after cost and freight in 30 days.
  WITH lines AS (
    SELECT oi.product_id, oi.order_id,
      CASE WHEN o.status = 'return_rto' THEN 0 ELSE oi.quantity - oi.returned_qty END AS units,
      CASE WHEN o.status = 'return_rto' OR oi.quantity = 0 THEN 0 ELSE oi.taxable_value * (oi.quantity - oi.returned_qty) / oi.quantity END
        * CASE WHEN o.currency::text = v_base THEN 1 ELSE o.exchange_rate END AS revenue,
      CASE WHEN sum(oi.taxable_value) OVER w > 0 THEN oi.taxable_value / sum(oi.taxable_value) OVER w ELSE 1.0 / count(*) OVER w END AS share
    FROM public.orders o JOIN public.order_items oi ON oi.tenant_id = o.tenant_id AND oi.order_id = o.id
    WHERE o.tenant_id = p_tenant AND o.deleted_at IS NULL AND o.status <> 'cancelled' AND o.placed_at >= v_from
    WINDOW w AS (PARTITION BY oi.order_id)
  ), freight AS (
    SELECT s.order_id, sum(coalesce(fr.billed_amount, fr.expected_amount, 0) - coalesce(fr.credit_amount, 0)) AS amount
    FROM public.freight_reconciliation fr JOIN public.shipments s ON s.tenant_id = fr.tenant_id AND s.id = fr.shipment_id
    WHERE fr.tenant_id = p_tenant AND fr.status <> 'void' AND (fr.currency IS NULL OR fr.currency::text = v_base) AND s.order_id IS NOT NULL
    GROUP BY s.order_id
  ), sales AS (
    SELECT l.product_id, sum(l.units) AS units, coalesce(sum(l.revenue), 0) AS revenue, sum(coalesce(f.amount, 0) * l.share) AS freight
    FROM lines l LEFT JOIN freight f ON f.order_id = l.order_id WHERE l.product_id IS NOT NULL GROUP BY l.product_id
  ), scored AS (
    SELECT p.id, p.sku, p.name, s.units, s.revenue, s.freight, s.revenue - s.freight
      - s.units * coalesce(p.cost_price, CASE WHEN p.is_bundle THEN (
          SELECT CASE WHEN count(*) = count(c.cost_price) THEN sum(c.cost_price * b.quantity) END
          FROM public.product_bundle_items b JOIN public.products c ON c.tenant_id = b.tenant_id AND c.id = b.component_product_id
          WHERE b.tenant_id = p_tenant AND b.bundle_product_id = p.id) END) AS net
    FROM sales s JOIN public.products p ON p.tenant_id = p_tenant AND p.id = s.product_id AND p.deleted_at IS NULL
  ), bad AS (SELECT x.* FROM scored x WHERE x.net < 0)
  SELECT jsonb_build_object('type', 'negative_margin', 'severity', 'critical', 'count', count(*), 'link', '/catalog',
      'total', pg_catalog.round(sum(b.net), 2)::text, 'currency', v_base,
      'items', (SELECT jsonb_agg(jsonb_build_object('label', t.sku, 'name', t.name, 'units', pg_catalog.trim_scale(t.units)::text, 'revenue', pg_catalog.round(t.revenue, 2)::text,
                  'freight', pg_catalog.round(t.freight, 2)::text, 'value', pg_catalog.round(t.net, 2)::text, 'link', '/catalog?productId=' || t.id) ORDER BY t.net, t.sku)
                FROM (SELECT * FROM bad ORDER BY net, sku LIMIT 10) t))
    INTO v_f FROM bad b HAVING count(*) > 0;
  IF FOUND THEN v_out := v_out || v_f; END IF;

  -- 2. Courier + pincode pairs returning far more than the rest of the workspace.
  WITH s AS (
    SELECT coalesce(s.carrier, s.provider) AS carrier, s.dest_postal_code AS pin, s.status IN ('rto_in_transit', 'rto_delivered', 'rto_received') AS rto
    FROM public.shipments s
    WHERE s.tenant_id = p_tenant AND s.created_at >= v_from AND s.dest_postal_code IS NOT NULL AND s.status NOT IN ('pending', 'cancelled', 'failed')
  ), g AS (
    SELECT s.carrier, s.pin, count(*) AS n, count(*) FILTER (WHERE s.rto) AS r FROM s GROUP BY 1, 2
  ), t AS (SELECT coalesce(sum(g.n), 0) AS n, coalesce(sum(g.r), 0) AS r FROM g
  ), bad AS (
    SELECT g.*, pg_catalog.round(g.r * 100.0 / g.n, 1) AS pct FROM g, t
    WHERE g.n >= 5 AND g.r >= 3 AND g.r * 100.0 / g.n >= greatest(20, CASE WHEN t.n > g.n THEN 2 * (t.r - g.r) * 100.0 / (t.n - g.n) ELSE 0 END)
  )
  SELECT jsonb_build_object('type', 'rto_spike', 'severity', 'warning', 'count', count(*), 'link', '/logistics/ndr',
      'items', (SELECT jsonb_agg(jsonb_build_object('label', x.carrier || ' ' || x.pin, 'carrier', x.carrier, 'postal_code', x.pin, 'shipments', x.n, 'rto', x.r,
                  'value', x.pct::text, 'link', '/logistics/ndr') ORDER BY x.pct DESC, x.pin) FROM (SELECT * FROM bad ORDER BY pct DESC, pin LIMIT 10) x))
    INTO v_f FROM bad HAVING count(*) > 0;
  IF FOUND THEN v_out := v_out || v_f; END IF;

  -- 3. Couriers billing above the booked weight.
  WITH bad AS (
    SELECT coalesce(s.carrier, s.provider) AS carrier, count(*) AS n, sum(fr.weight_variance_kg) AS kg, sum(greatest(coalesce(fr.variance, 0), 0)) AS extra, fr.currency::text AS cur
    FROM public.freight_reconciliation fr JOIN public.shipments s ON s.tenant_id = fr.tenant_id AND s.id = fr.shipment_id
    WHERE fr.tenant_id = p_tenant AND fr.status IN ('open', 'disputed') AND fr.billed_at >= v_from
      AND fr.weight_variance_kg > fr.quoted_weight_kg * v_weight_pct / 100
    GROUP BY 1, 5 HAVING count(*) >= v_weight_min
  )
  SELECT jsonb_build_object('type', 'weight_surge', 'severity', 'warning', 'count', sum(b.n), 'link', '/reconciliation/freight',
      'items', (SELECT jsonb_agg(jsonb_build_object('label', x.carrier, 'shipments', x.n, 'excess_kg', pg_catalog.trim_scale(x.kg)::text, 'value', pg_catalog.round(x.extra, 2)::text,
                  'currency', x.cur, 'link', '/reconciliation/freight') ORDER BY x.extra DESC, x.carrier) FROM (SELECT * FROM bad ORDER BY extra DESC, carrier LIMIT 10) x))
    INTO v_f FROM bad b HAVING count(*) > 0;
  IF FOUND THEN v_out := v_out || v_f; END IF;

  -- 4. Stock on hand, older than the window, with no sale (directly or inside a combo) in it.
  WITH bad AS (
    SELECT p.id, p.sku, p.name, sum(b.available + b.reserved) AS qty, sum(b.available + b.reserved) * p.cost_price AS val
    FROM public.stock_balances b JOIN public.products p ON p.tenant_id = b.tenant_id AND p.id = b.product_id AND p.deleted_at IS NULL
    WHERE b.tenant_id = p_tenant AND b.available + b.reserved > 0
      AND EXISTS (SELECT 1 FROM public.stock_ledger l WHERE l.tenant_id = p_tenant AND l.product_id = b.product_id
                  AND l.created_at < pg_catalog.now() - pg_catalog.make_interval(days => v_dead_days))
      AND NOT EXISTS (SELECT 1 FROM public.stock_ledger l WHERE l.tenant_id = p_tenant AND l.product_id = b.product_id AND l.movement_type = 'sale'
                      AND l.created_at >= pg_catalog.now() - pg_catalog.make_interval(days => v_dead_days))
    GROUP BY p.id, p.sku, p.name, p.cost_price
  )
  SELECT jsonb_build_object('type', 'dead_stock', 'severity', 'warning', 'count', count(*), 'link', '/procurement', 'days', v_dead_days,
      'total', pg_catalog.round(sum(b.val), 2)::text, 'currency', v_base,
      'items', (SELECT jsonb_agg(jsonb_build_object('label', x.sku, 'name', x.name, 'units', pg_catalog.trim_scale(x.qty)::text, 'value', pg_catalog.round(x.val, 2)::text,
                  'link', '/catalog?productId=' || x.id) ORDER BY x.val DESC NULLS LAST, x.sku) FROM (SELECT * FROM bad ORDER BY val DESC NULLS LAST, sku LIMIT 10) x))
    INTO v_f FROM bad b HAVING count(*) > 0;
  IF FOUND THEN v_out := v_out || v_f; END IF;

  -- 5. Overdue B2B balances. Currencies are listed separately, never added together.
  WITH bad AS (
    SELECT a.id, a.name, i.currency::text AS cur, count(*) AS n, sum(i.balance_due) AS due, max(v_today - i.due_date) AS days
    FROM public.invoices i JOIN public.b2b_accounts a ON a.tenant_id = i.tenant_id AND a.id = i.b2b_account_id
    WHERE i.tenant_id = p_tenant AND i.deleted_at IS NULL AND i.invoice_type = 'tax_invoice' AND i.status IN ('issued', 'partially_paid')
      AND i.balance_due > 0 AND i.due_date < v_today - v_grace
    GROUP BY a.id, a.name, i.currency
  )
  SELECT jsonb_build_object('type', 'overdue_b2b', 'severity', CASE WHEN max(b.days) > 30 THEN 'critical' ELSE 'warning' END, 'count', sum(b.n), 'link', '/b2b',
      'total', (sum(b.due) FILTER (WHERE b.cur = v_base))::numeric(20, 2)::text, 'currency', v_base,
      'items', (SELECT jsonb_agg(jsonb_build_object('label', x.name, 'invoices', x.n, 'days_overdue', x.days, 'value', pg_catalog.round(x.due, 2)::text, 'currency', x.cur,
                  'link', '/crm?account=' || x.id) ORDER BY x.days DESC, x.name, x.cur) FROM (SELECT * FROM bad ORDER BY days DESC, name, cur LIMIT 10) x))
    INTO v_f FROM bad b HAVING count(*) > 0;
  IF FOUND THEN v_out := v_out || v_f; END IF;

  -- 6. Quotes about to expire that are worth at least the average open quote.
  WITH open AS (
    SELECT q.id, q.quote_number, q.expires_at, coalesce(q.base_grand_total, q.grand_total) AS val,
           avg(coalesce(q.base_grand_total, q.grand_total)) OVER () AS mean
    FROM public.quotations q WHERE q.tenant_id = p_tenant AND q.deleted_at IS NULL AND q.status = 'sent' AND q.expires_at > pg_catalog.now()
  ), bad AS (SELECT o.* FROM open o WHERE o.expires_at <= pg_catalog.now() + pg_catalog.make_interval(days => p_days) AND o.val >= o.mean)
  SELECT jsonb_build_object('type', 'expiring_quotes', 'severity', 'info', 'count', count(*), 'link', '/quotations?status=sent', 'days', p_days,
      'total', pg_catalog.round(sum(b.val), 2)::text, 'currency', v_base,
      'items', (SELECT jsonb_agg(jsonb_build_object('label', x.quote_number, 'expires_at', x.expires_at, 'value', pg_catalog.round(x.val, 2)::text,
                  'link', '/quotations?quotationId=' || x.id) ORDER BY x.val DESC, x.quote_number) FROM (SELECT * FROM bad ORDER BY val DESC, quote_number LIMIT 10) x))
    INTO v_f FROM bad b HAVING count(*) > 0;
  IF FOUND THEN v_out := v_out || v_f; END IF;

  RETURN jsonb_build_object('window_days', 30, 'currency', v_base, 'findings', v_out);
END;
$$;

-- Weekly digests are filed under the Monday of the ISO week.
CREATE FUNCTION app.ai_digest_build(p_tenant uuid, p_kind text, p_refresh boolean, p_notify boolean)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_today date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
  v_date date;
  v_row public.ai_insights_digests;
  v_summary jsonb;
  v_n integer;
  v_note uuid;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('daily', 'weekly') THEN
    RAISE EXCEPTION 'invalid digest kind' USING ERRCODE = '22023', DETAIL = 'kind';
  END IF;
  v_date := CASE p_kind WHEN 'weekly' THEN pg_catalog.date_trunc('week', v_today::timestamp)::date ELSE v_today END;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ai_digest:' || p_tenant::text || ':' || p_kind, 0));
  SELECT d.* INTO v_row FROM public.ai_insights_digests d WHERE d.tenant_id = p_tenant AND d.kind = p_kind AND d.digest_date = v_date;
  IF FOUND AND NOT coalesce(p_refresh, false) THEN
    RETURN jsonb_build_object('digest_id', v_row.id, 'cached', true, 'findings', v_row.findings_count);
  END IF;
  v_summary := app.ai_detect_anomalies(p_tenant, CASE p_kind WHEN 'weekly' THEN 7 ELSE 3 END);
  v_n := jsonb_array_length(v_summary->'findings');
  INSERT INTO public.ai_insights_digests AS d (tenant_id, kind, digest_date, summary, findings_count, generated_by)
  VALUES (p_tenant, p_kind, v_date, v_summary, v_n, app.current_app_user_id())
  ON CONFLICT (tenant_id, kind, digest_date) DO UPDATE
    SET summary = EXCLUDED.summary, findings_count = EXCLUDED.findings_count, generated_by = EXCLUDED.generated_by, source = 'deterministic',
        narrative = NULL, provider = NULL, model = NULL, sandbox = false, updated_at = pg_catalog.now()
  RETURNING d.* INTO v_row;
  IF coalesce(p_notify, false) AND v_n > 0 THEN
    v_note := app.notify_emit(p_tenant, 'ai.digest_ready', NULL, NULL, NULL, NULL, 'ai.digest:' || p_kind || ':' || v_date::text,
      CASE p_kind WHEN 'weekly' THEN 'Weekly' ELSE 'Daily' END || ' business digest: ' || v_n || CASE WHEN v_n = 1 THEN ' issue' ELSE ' issues' END || ' to review',
      NULL, CASE p_kind WHEN 'weekly' THEN '/ai/digests?kind=weekly' ELSE '/ai/digests' END, jsonb_build_object('kind', p_kind, 'digest_id', v_row.id, 'findings', v_n), '{}'::uuid[]);
    IF v_note IS NOT NULL THEN
      UPDATE public.ai_insights_digests d SET notification_id = v_note WHERE d.tenant_id = p_tenant AND d.id = v_row.id;
    END IF;
  END IF;
  RETURN jsonb_build_object('digest_id', v_row.id, 'cached', false, 'findings', v_n);
END;
$$;

CREATE FUNCTION app.rpc_ai_digest_build(p_kind text, p_refresh boolean, p_notify boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  RETURN app.ai_digest_build(app.require_tenant(), p_kind, p_refresh, p_notify);
END;
$$;

-- The model only adds prose; the findings it describes are never replaced. p_expected guards a concurrent rebuild.
CREATE FUNCTION app.rpc_ai_digest_narrate(p_id uuid, p_expected timestamptz, p jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  UPDATE public.ai_insights_digests d SET narrative = p->>'narrative', source = 'ai', provider = p->>'provider', model = p->>'model',
    sandbox = coalesce((p->>'sandbox')::boolean, false), updated_at = pg_catalog.now()
  WHERE d.tenant_id = app.require_tenant() AND d.id = p_id AND pg_catalog.date_trunc('milliseconds', d.updated_at) = pg_catalog.date_trunc('milliseconds', p_expected);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'digest changed meanwhile' USING ERRCODE = 'OM041', DETAIL = 'digest';
  END IF;
END;
$$;

CREATE POLICY audit_logs_ai_digest_insert ON public.audit_logs FOR INSERT TO audit_writer
  WITH CHECK (actor_type = 'system' AND actor_user_id IS NULL AND impersonator_id IS NULL AND status = 'success' AND action = 'ai.digest_scheduled');
CREATE FUNCTION app.audit_ai_digest(p_tenant uuid, p_digest uuid, p_findings integer)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.audit_logs (tenant_id, actor_user_id, actor_type, action, entity_type, entity_id, summary, status, metadata)
  VALUES (p_tenant, NULL, 'system', 'ai.digest_scheduled', 'ai_digest', p_digest::text, 'Scheduled daily digest built', 'success',
          jsonb_build_object('findings', p_findings));
$$;

-- Cron: one deterministic daily digest per live workspace. No model call, no credits.
CREATE FUNCTION app.ai_digest_due(p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_t record;
  v_r jsonb;
  v_built integer := 0;
  v_failed integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid limit' USING ERRCODE = '22023', DETAIL = 'limit';
  END IF;
  FOR v_t IN
    SELECT t.id FROM public.tenants t LEFT JOIN public.risk_settings s ON s.tenant_id = t.id
    WHERE t.suspended_at IS NULL AND coalesce(s.enabled, true)
      AND NOT EXISTS (SELECT 1 FROM public.ai_insights_digests d WHERE d.tenant_id = t.id AND d.kind = 'daily'
                      AND d.digest_date = (pg_catalog.now() AT TIME ZONE 'UTC')::date)
    ORDER BY t.id LIMIT p_limit
  LOOP
    BEGIN
      v_r := app.ai_digest_build(v_t.id, 'daily', false, true);
      IF (v_r->>'findings')::integer > 0 THEN
        PERFORM app.audit_ai_digest(v_t.id, (v_r->>'digest_id')::uuid, (v_r->>'findings')::integer);
      END IF;
      v_built := v_built + 1;
    EXCEPTION WHEN OTHERS THEN
      -- Counted and logged; an empty row stops one bad workspace from blocking the queue all day.
      RAISE WARNING 'digest failed for tenant %: %', v_t.id, SQLSTATE;
      v_failed := v_failed + 1;
      INSERT INTO public.ai_insights_digests (tenant_id, kind, digest_date, summary)
      VALUES (v_t.id, 'daily', (pg_catalog.now() AT TIME ZONE 'UTC')::date, jsonb_build_object('findings', '[]'::jsonb, 'error', SQLSTATE))
      ON CONFLICT (tenant_id, kind, digest_date) DO NOTHING;
    END;
  END LOOP;
  RETURN jsonb_build_object('built', v_built, 'failed', v_failed);
END;
$$;

-- ===========================================================================
-- H. Demand forecast: exact inputs from SQL, arithmetic in lib/ai/forecast-core.ts, draft PO on request
-- ===========================================================================
CREATE FUNCTION app.rpc_ai_forecast_inputs(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_h integer := (p->>'horizon_days')::integer;
  v_ids uuid[] := CASE WHEN jsonb_typeof(p->'product_ids') = 'array' THEN ARRAY(SELECT x::uuid FROM jsonb_array_elements_text(p->'product_ids') x) END;
  v_limit integer := least(greatest(coalesce((p->>'limit')::integer, 200), 1), 300);
  v_now timestamptz := pg_catalog.now();
  v_items jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF v_h IS NULL OR v_h NOT BETWEEN 7 AND 180 THEN
    RAISE EXCEPTION 'invalid horizon' USING ERRCODE = '22023', DETAIL = 'horizon_days';
  END IF;
  IF cardinality(v_ids) > 300 THEN
    RAISE EXCEPTION 'too many products' USING ERRCODE = '22023', DETAIL = 'product_ids';
  END IF;
  -- The ledger moves components, so 'sold' includes units that left inside combos; combo_30d shows how many.
  WITH sold AS (
    SELECT l.product_id,
      greatest(-sum(l.quantity_delta) FILTER (WHERE l.created_at >= v_now - interval '30 days'), 0) AS d30,
      greatest(-sum(l.quantity_delta) FILTER (WHERE l.created_at >= v_now - interval '90 days'), 0) AS d90,
      greatest(-sum(l.quantity_delta) FILTER (WHERE l.created_at >= v_now - interval '365 days' AND l.created_at < v_now - interval '365 days' + pg_catalog.make_interval(days => v_h)), 0) AS ly_next,
      greatest(-sum(l.quantity_delta) FILTER (WHERE l.created_at < v_now - interval '365 days'), 0) AS ly_prev
    FROM public.stock_ledger l
    WHERE l.tenant_id = v_tenant AND l.movement_type IN ('sale', 'sale_reversal') AND (v_ids IS NULL OR l.product_id = ANY (v_ids))
      AND l.created_at >= v_now - interval '365 days' - pg_catalog.make_interval(days => v_h)
    GROUP BY l.product_id
  ), combo AS (
    SELECT c.component_product_id AS product_id, sum(c.total_component_qty - c.returned_qty) AS qty
    FROM public.order_item_components c JOIN public.orders o ON o.tenant_id = c.tenant_id AND o.id = c.order_id
    WHERE c.tenant_id = v_tenant AND o.deleted_at IS NULL AND o.status NOT IN ('cancelled', 'return_rto') AND o.placed_at >= v_now - interval '30 days'
    GROUP BY 1
  ), held AS (
    SELECT b.product_id, sum(b.available) AS available, sum(b.reserved) AS reserved FROM public.stock_balances b WHERE b.tenant_id = v_tenant GROUP BY 1
  ), po AS (
    SELECT i.product_id,
      sum(greatest(i.quantity_ordered - i.quantity_received, 0)) FILTER (WHERE o.status IN ('sent', 'partially_received')) AS incoming,
      sum(i.quantity_ordered) FILTER (WHERE o.status = 'draft') AS draft
    FROM public.purchase_order_items i JOIN public.purchase_orders o ON o.tenant_id = i.tenant_id AND o.id = i.purchase_order_id AND o.deleted_at IS NULL
    WHERE i.tenant_id = v_tenant AND o.status IN ('draft', 'sent', 'partially_received') GROUP BY 1
  ), picked AS (
    SELECT p2.id, p2.sku, p2.name, p2.cost_price, p2.reorder_point, s.d30, s.d90, s.ly_next, s.ly_prev
    FROM public.products p2 LEFT JOIN sold s ON s.product_id = p2.id
    WHERE p2.tenant_id = v_tenant AND p2.deleted_at IS NULL AND NOT p2.is_bundle AND p2.track_inventory
      AND CASE WHEN v_ids IS NULL THEN coalesce(s.d90, 0) > 0 ELSE p2.id = ANY (v_ids) END
    ORDER BY s.d30 DESC NULLS LAST, p2.sku LIMIT v_limit
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'product_id', k.id, 'sku', k.sku, 'name', k.name,
      'sold_30d', coalesce(k.d30, 0)::numeric(18, 4)::text, 'sold_90d', coalesce(k.d90, 0)::numeric(18, 4)::text, 'combo_30d', coalesce(c.qty, 0)::numeric(18, 4)::text,
      'last_year_next', coalesce(k.ly_next, 0)::numeric(18, 4)::text, 'last_year_prev', coalesce(k.ly_prev, 0)::numeric(18, 4)::text,
      'available', coalesce(h.available, 0)::numeric(18, 4)::text, 'reserved', coalesce(h.reserved, 0)::numeric(18, 4)::text,
      'incoming', coalesce(po.incoming, 0)::numeric(18, 4)::text, 'in_draft', coalesce(po.draft, 0)::numeric(18, 4)::text, 'reorder_point', coalesce(k.reorder_point, 0),
      'cost_price', k.cost_price::text, 'supplier_id', sup.id, 'supplier_name', sup.name, 'supplier_sku', sup.supplier_sku,
      'supplier_currency', pg_catalog.btrim(sup.currency::text), 'supplier_price', sup.default_price::text, 'lead_time_days', sup.lead
    ) ORDER BY k.d30 DESC NULLS LAST, k.sku), '[]'::jsonb) INTO v_items
  FROM picked k
  LEFT JOIN combo c ON c.product_id = k.id LEFT JOIN held h ON h.product_id = k.id LEFT JOIN po ON po.product_id = k.id
  LEFT JOIN LATERAL (
    SELECT s.id, s.name, s.currency, sp.supplier_sku, sp.default_price, coalesce(sp.lead_time_days, s.lead_time_days) AS lead
    FROM public.supplier_products sp JOIN public.suppliers s ON s.tenant_id = sp.tenant_id AND s.id = sp.supplier_id AND s.deleted_at IS NULL
    WHERE sp.tenant_id = v_tenant AND sp.product_id = k.id ORDER BY sp.is_preferred DESC, sp.default_price NULLS LAST, s.id LIMIT 1
  ) sup ON true;
  RETURN jsonb_build_object('as_of', v_now, 'base_currency', pg_catalog.btrim(app.tenant_base_currency(v_tenant)), 'horizon_days', v_h, 'items', v_items);
END;
$$;

CREATE FUNCTION app.rpc_ai_forecast_save(p jsonb)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_n integer := CASE WHEN jsonb_typeof(p->'result'->'items') = 'array' THEN jsonb_array_length(p->'result'->'items') END;
  v_id uuid;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF v_n IS NULL OR v_n > 300 OR v_n <> (
    SELECT count(DISTINCT pr.id) FROM jsonb_array_elements(p->'result'->'items') e
    JOIN public.products pr ON pr.tenant_id = v_tenant AND pr.id = (e->>'product_id')::uuid AND NOT pr.is_bundle) THEN
    RAISE EXCEPTION 'invalid forecast items' USING ERRCODE = '22023', DETAIL = 'items';
  END IF;
  INSERT INTO public.ai_forecast_runs (tenant_id, status, result, horizon_days, params, sku_count, narrative, provider, model, sandbox, created_by)
  VALUES (v_tenant, 'completed', p->'result', (p->>'horizon_days')::integer, coalesce(p->'params', '{}'::jsonb), v_n, p->>'narrative', p->>'provider', p->>'model',
          coalesce((p->>'sandbox')::boolean, false), app.current_app_user_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

-- Always a draft: nothing is sent to a supplier. Only SKUs from the run, all PO rules from app.rpc_po_save
-- (combos refused with OM022, idempotent by key).
CREATE FUNCTION app.rpc_ai_forecast_draft_po(p_run_id uuid, p jsonb, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_run record;
  v_res jsonb;
  v_status text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT r.id, r.result INTO v_run FROM public.ai_forecast_runs r WHERE r.tenant_id = v_tenant AND r.id = p_run_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'forecast not found' USING ERRCODE = 'OM002', DETAIL = 'forecast_run_id';
  END IF;
  IF jsonb_typeof(p->'lines') IS DISTINCT FROM 'array' OR EXISTS (
    SELECT 1 FROM jsonb_array_elements(p->'lines') l
    WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_run.result->'items') i WHERE i->>'product_id' = l->>'product_id')) THEN
    RAISE EXCEPTION 'a line is not part of this forecast' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  v_res := app.rpc_po_save(p, NULL, NULL, p_key);
  SELECT po.status INTO v_status FROM public.purchase_orders po WHERE po.tenant_id = v_tenant AND po.id = (v_res->>'purchase_order_id')::uuid;
  IF NOT coalesce((v_res->>'replayed')::boolean, false) THEN
    IF v_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'forecast orders must stay drafts' USING ERRCODE = 'OM080', DETAIL = coalesce(v_status, 'missing');
    END IF;
    UPDATE public.ai_forecast_runs r SET draft_po_ids = r.draft_po_ids || (v_res->>'purchase_order_id')::uuid
    WHERE r.tenant_id = v_tenant AND r.id = p_run_id;
  END IF;
  RETURN v_res || jsonb_build_object('status', v_status);
END;
$$;

-- ===========================================================================
-- I. /admin: credit grant and usage telemetry
-- ===========================================================================
-- One-off credits for the current month, on top of the plan limit or override.
CREATE FUNCTION app.rpc_admin_ai_credit_grant(p_tenant uuid, p_credits integer, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reason text;
  v_old bigint;
  v record;
BEGIN
  PERFORM app.require_super_admin();
  v_reason := app.require_reason(p_reason);
  IF p_credits IS NULL OR p_credits NOT BETWEEN 1 AND 1000000 THEN
    RAISE EXCEPTION 'invalid credit amount' USING ERRCODE = '22023', DETAIL = 'credits';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant) THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE = 'OM002', DETAIL = 'tenant_id';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ai_credits:' || p_tenant::text, 0));
  SELECT s.* INTO v FROM app.ai_credit_state(p_tenant) s;
  v_old := v.bonus;
  INSERT INTO public.ai_credit_balances AS b (tenant_id, period_start, period_end, credits_used, credits_remaining, bonus_credits)
  VALUES (p_tenant, v.period_start, v.period_end, v.used, v.remaining, p_credits)
  ON CONFLICT (tenant_id, period_start) DO UPDATE SET bonus_credits = b.bonus_credits + EXCLUDED.bonus_credits;
  PERFORM app.ai_credit_sync(p_tenant);
  SELECT s.* INTO v FROM app.ai_credit_state(p_tenant) s;
  PERFORM app.platform_audit(p_tenant, 'admin.ai_credits_granted', 'tenant', p_tenant::text, 'Granted ' || p_credits || ' AI credits for this month',
    jsonb_build_object('bonus_credits', v_old), jsonb_build_object('bonus_credits', v.bonus), jsonb_build_object('reason', v_reason, 'credits', p_credits));
  RETURN jsonb_build_object('tenant_id', p_tenant, 'granted', p_credits, 'bonus', v.bonus, 'used', v.used, 'remaining', v.remaining, 'unlimited', v.monthly_limit IS NULL);
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_admin_usage(p_limit integer, p_offset integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_from timestamptz := pg_catalog.date_trunc('month', pg_catalog.now(), 'UTC');
  v_out jsonb;
BEGIN
  PERFORM app.require_super_admin(false);
  WITH sent AS (
    SELECT d.tenant_id, count(*) FILTER (WHERE d.channel = 'whatsapp') AS whatsapp, count(*) FILTER (WHERE d.channel = 'sms') AS sms,
           count(*) FILTER (WHERE d.sandbox) AS simulated, count(*) AS messages
    FROM public.notification_delivery_logs d WHERE d.created_at >= v_from AND d.status IN ('sent', 'sent_sandbox') GROUP BY d.tenant_id
  ), ai AS (
    SELECT a.tenant_id, sum(a.credits_used) AS credits, count(*) AS requests, count(*) FILTER (WHERE a.status = 'refunded') AS refunded,
           count(*) FILTER (WHERE a.sandbox) AS simulated, coalesce(sum(a.input_tokens), 0) + coalesce(sum(a.output_tokens), 0) AS tokens
    FROM public.ai_usage_logs a WHERE a.created_at >= v_from GROUP BY a.tenant_id
  ), rows AS (
    SELECT t.id, t.name, coalesce(u.used_value, 0) AS metered_used, u.limit_value AS metered_limit, coalesce(s.whatsapp, 0) AS whatsapp,
           coalesce(s.sms, 0) AS sms, coalesce(s.simulated, 0) AS simulated, coalesce(s.messages, 0) AS messages, coalesce(ai.credits, 0) AS ai_credits,
           coalesce(ai.requests, 0) AS ai_requests, coalesce(ai.refunded, 0) AS ai_refunded, coalesce(ai.simulated, 0) AS ai_simulated,
           coalesce(ai.tokens, 0) AS ai_tokens, coalesce(b.bonus_credits, 0) AS ai_bonus
    FROM public.tenants t
    LEFT JOIN public.usage_counters u ON u.tenant_id = t.id AND u.metric_key = 'metered_messages' AND u.period_start = v_from
    LEFT JOIN public.ai_credit_balances b ON b.tenant_id = t.id AND b.period_start = v_from
    LEFT JOIN sent s ON s.tenant_id = t.id LEFT JOIN ai ON ai.tenant_id = t.id
  ), page AS (
    SELECT r.* FROM rows r ORDER BY r.metered_used DESC, r.ai_credits DESC, r.messages DESC, r.name, r.id
    LIMIT least(greatest(coalesce(p_limit, 25), 1), 100) OFFSET greatest(coalesce(p_offset, 0), 0)
  )
  SELECT jsonb_build_object('period_start', v_from,
    'totals', (SELECT jsonb_build_object('metered_used', coalesce(sum(r.metered_used), 0), 'whatsapp', coalesce(sum(r.whatsapp), 0), 'sms', coalesce(sum(r.sms), 0),
                 'simulated', coalesce(sum(r.simulated), 0), 'messages', coalesce(sum(r.messages), 0), 'ai_credits', coalesce(sum(r.ai_credits), 0),
                 'ai_requests', coalesce(sum(r.ai_requests), 0), 'ai_refunded', coalesce(sum(r.ai_refunded), 0), 'ai_simulated', coalesce(sum(r.ai_simulated), 0),
                 'ai_tokens', coalesce(sum(r.ai_tokens), 0), 'ai_bonus', coalesce(sum(r.ai_bonus), 0)) FROM rows r),
    'total_rows', (SELECT count(*) FROM rows),
    'rows', (SELECT coalesce(jsonb_agg(to_jsonb(p) || jsonb_build_object('ai_limit', (SELECT u.effective_limit FROM app.tenant_plan_usage(p.id) u WHERE u.metric_key = 'ai_credits'))
                                       ORDER BY p.metered_used DESC, p.ai_credits DESC, p.messages DESC, p.name, p.id), '[]'::jsonb) FROM page p)) INTO v_out;
  RETURN v_out;
END;
$$;

-- ===========================================================================
-- J. Action-log visibility
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.settings_audit_action_visible(p_role text, p_action text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_role = 'tenant_admin' THEN true
    WHEN p_role = 'operations_manager' THEN
      p_action ~ '^(catalog|stock|location|marketplace|order|pos|invoice|crm|quote|courier|shipment|alert|export|supplier|purchase_order|settlement|freight|risk|ai)\.'
      AND p_action !~* 'credential'
    ELSE false
  END;
$$;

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
      'pos_session', 'exchange_rate', 'quotation', 'crm_lead', 'crm_deal', 'crm_contact', 'price_list', 'shipment', 'notification',
      'courier_connection', 'shipping_rule', 'ndr_case', 'pickup_manifest', 'notification_rule', 'notification_channel',
      'notification_settings', 'supplier', 'purchase_order', 'supplier_payment', 'marketplace_settlement', 'freight_reconciliation', 'risk_settings',
      'ai_digest', 'ai_forecast_run'
    )
    WHEN 'warehouse_staff' THEN p_entity_type IN (
      'product', 'order', 'shipment', 'stock_ledger', 'stock_transfer', 'warehouse', 'pickup_manifest')
    WHEN 'sales_rep' THEN p_entity_type IN ('quotation', 'crm_lead', 'crm_deal', 'crm_contact')
    ELSE false
  END;
$$;

-- ===========================================================================
-- K. Ownership and grants
-- ===========================================================================
GRANT EXECUTE ON FUNCTION app.feature_enabled(text) TO ledger_writer;
GRANT SELECT (tenant_id, flag_key, enabled) ON public.feature_flags TO ledger_writer;
GRANT SELECT (flag_key, enabled) ON public.platform_feature_flags TO ledger_writer;
GRANT SELECT (id, full_name, email) ON public.users TO ledger_writer;

GRANT CREATE ON SCHEMA app TO ledger_writer, audit_writer;
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'ai_credit_state(uuid)', 'ai_credit_sync(uuid)', 'rpc_ai_credit_reserve(text, integer, text, jsonb)', 'rpc_ai_credit_settle(uuid, jsonb)',
    'rpc_ai_credit_status()', 'rpc_ai_usage_overview(integer)', 'rpc_ai_message_save(jsonb)', 'rpc_ai_conversation_delete(uuid)',
    'ai_detect_anomalies(uuid, integer)', 'ai_digest_build(uuid, text, boolean, boolean)', 'rpc_ai_digest_build(text, boolean, boolean)',
    'rpc_ai_digest_narrate(uuid, timestamptz, jsonb)', 'ai_digest_due(integer)', 'rpc_ai_forecast_inputs(jsonb)', 'rpc_ai_forecast_save(jsonb)',
    'rpc_ai_forecast_draft_po(uuid, jsonb, text)'] LOOP
    EXECUTE 'ALTER FUNCTION app.' || f || ' OWNER TO ledger_writer';
    EXECUTE 'REVOKE ALL ON FUNCTION app.' || f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    IF f LIKE 'rpc\_%' THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION app.' || f || ' TO app_runtime';
    END IF;
  END LOOP;
END $$;
ALTER FUNCTION app.audit_ai_digest(uuid, uuid, integer) OWNER TO audit_writer;
-- The PUBLIC insert policy on audit_logs calls app.tenant_matches(), and Postgres may evaluate it before the policy above.
GRANT EXECUTE ON FUNCTION app.current_tenant_id() TO audit_writer;
REVOKE CREATE ON SCHEMA app FROM ledger_writer, audit_writer;
REVOKE ALL ON FUNCTION app.audit_ai_digest(uuid, uuid, integer) FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker;
GRANT EXECUTE ON FUNCTION app.audit_ai_digest(uuid, uuid, integer) TO ledger_writer;
GRANT EXECUTE ON FUNCTION app.ai_digest_due(integer) TO sync_worker;
GRANT EXECUTE ON FUNCTION app.ai_credit_state(uuid), app.ai_credit_sync(uuid) TO postgres;
REVOKE ALL ON FUNCTION app.rpc_admin_ai_credit_grant(uuid, integer, text) FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker;
GRANT EXECUTE ON FUNCTION app.rpc_admin_ai_credit_grant(uuid, integer, text) TO app_login;

-- ===========================================================================
-- L. Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
  v_views text[] := app.ai_role_views('tenant_admin');
BEGIN
  FOR r IN
    SELECT n.nspname, c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname IN ('public', 'app', 'auth', 'storage', 'vault')
      AND NOT (n.nspname = 'public' AND c.relname = ANY (v_views))
      AND (has_table_privilege('ai_readonly', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') OR has_any_column_privilege('ai_readonly', c.oid, 'SELECT,INSERT,UPDATE'))
  LOOP
    RAISE EXCEPTION 'ai_readonly can reach %.%', r.nspname, r.relname;
  END LOOP;
  FOR r IN SELECT c.oid, c.relname, c.reloptions, pg_get_userbyid(c.relowner) AS owner FROM pg_class c
           WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY (v_views) LOOP
    IF r.owner <> 'ai_view_owner' OR NOT ('security_barrier=true' = ANY (r.reloptions)) OR pg_get_viewdef(r.oid) !~ 'app\.current_tenant_id\(\)' THEN
      RAISE EXCEPTION 'view % is not tenant-filtered as expected', r.relname;
    END IF;
    IF has_table_privilege('ai_readonly', r.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') OR has_table_privilege('app_runtime', r.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'view % is writable', r.relname;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure::text AS f FROM pg_proc p
           WHERE p.pronamespace IN ('app'::regnamespace, 'public'::regnamespace) AND has_function_privilege('ai_readonly', p.oid, 'EXECUTE')
             AND p.prorettype <> 'trigger'::regtype
             AND p.proname NOT IN ('current_tenant_id', 'current_app_user_id', 'current_role', 'tenant_matches', 'ai_role_views', 'ai_view_visible', 'ai_assert_views') LOOP
    RAISE EXCEPTION 'ai_readonly can execute %', r.f;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('ai_readonly', 'ai_login', 'ai_view_owner') AND (rolbypassrls OR rolsuper)) THEN
    RAISE EXCEPTION 'AI roles must not bypass RLS';
  END IF;
  -- The ERP pool can never become the AI role (and the reverse); see supabase/README.md for the local single-pool switch.
  IF pg_has_role('app_login', 'ai_readonly', 'MEMBER') OR pg_has_role('ai_login', 'app_runtime', 'MEMBER') THEN
    RAISE EXCEPTION 'AI and ERP roles must stay separate';
  END IF;
  FOR r IN SELECT unnest(ARRAY['ai_conversations', 'ai_messages', 'ai_insights_digests', 'ai_forecast_runs', 'ai_credit_balances', 'ai_usage_logs']) AS t LOOP
    IF has_table_privilege('app_runtime', 'public.' || r.t, 'INSERT,UPDATE,DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'app_runtime must not write public.% directly', r.t;
    END IF;
    IF NOT (SELECT c.relrowsecurity AND c.relforcerowsecurity FROM pg_class c WHERE c.oid = ('public.' || r.t)::regclass) THEN
      RAISE EXCEPTION 'RLS coverage gap on public.%', r.t;
    END IF;
  END LOOP;
END $$;
