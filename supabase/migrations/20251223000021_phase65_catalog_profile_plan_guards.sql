-- Phase 6.5 Part 1: catalog category normalization, bulk catalog / stock-in CSV import,
-- editable business & tax profile, and self-service plan downgrade block.
-- Released migrations 013-020 are not edited; everything here is additive or CREATE OR REPLACE.

-- ===========================================================================
-- A. Canonical product category (mirrors lib/catalog/category.ts normalizeCategory)
-- ===========================================================================
-- Trim, collapse whitespace runs to one space, Title Case: a character is upper-cased when the
-- previous one is not a letter / digit / apostrophe, lower-cased otherwise ("men's wear" ->
-- "Men's Wear", "t-shirts" -> "T-Shirts"). Empty -> NULL.
CREATE OR REPLACE FUNCTION app.normalize_category(p_input text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
SET search_path = ''
AS $$
DECLARE
  v text;
  v_out text := '';
  v_prev text := ' ';
  c text;
  i integer;
BEGIN
  IF p_input IS NULL THEN
    RETURN NULL;
  END IF;
  v := pg_catalog.btrim(pg_catalog.regexp_replace(p_input, '\s+', ' ', 'g'));
  IF v = '' THEN
    RETURN NULL;
  END IF;
  FOR i IN 1 .. pg_catalog.char_length(v) LOOP
    c := pg_catalog.substr(v, i, 1);
    IF v_prev ~ '[[:alnum:]''’]' THEN
      v_out := v_out || pg_catalog.lower(c);
    ELSE
      v_out := v_out || pg_catalog.upper(c);
    END IF;
    v_prev := c;
  END LOOP;
  RETURN v_out;
END;
$$;
REVOKE ALL ON FUNCTION app.normalize_category(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION app.normalize_category(text) TO app_runtime, ledger_writer, tenant_provisioner, sync_runner;

CREATE OR REPLACE FUNCTION app.tg_products_normalize_category()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.category := app.normalize_category(NEW.category);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_products_normalize_category() FROM PUBLIC;

-- 05 sorts before products_10_validate / products_20_plan_quota.
CREATE TRIGGER products_05_normalize_category
BEFORE INSERT OR UPDATE OF category ON public.products
FOR EACH ROW EXECUTE FUNCTION app.tg_products_normalize_category();

-- Backfill (migration owner: the validate trigger lets the bypass role touch deleted rows too).
UPDATE public.products
SET category = app.normalize_category(category)
WHERE category IS NOT NULL AND category IS DISTINCT FROM app.normalize_category(category);

-- Distinct-category lookups for the Creatable Category Combobox.
CREATE INDEX IF NOT EXISTS products_tenant_category_live_idx
  ON public.products (tenant_id, category) WHERE deleted_at IS NULL AND category IS NOT NULL;

-- ===========================================================================
-- B. Plan tiers + downgrade block (OM019)
-- ===========================================================================
ALTER TABLE public.plans ADD COLUMN tier_rank smallint;
-- Existing catalog order is the tier order (starter 1 < growth 2 < scale 3; founder 0 is internal).
UPDATE public.plans SET tier_rank = display_order;
ALTER TABLE public.plans
  ALTER COLUMN tier_rank SET DEFAULT 0,
  ALTER COLUMN tier_rank SET NOT NULL,
  ADD CONSTRAINT plans_tier_rank_nonneg CHECK (tier_rank >= 0);
COMMENT ON COLUMN public.plans.tier_rank IS
  'Self-service tier order. A tenant session may move to an equal or higher rank only (OM019 otherwise).';

-- Same contract as Phase 2 (signature, owner, grants). Check order: role, provider shape, target
-- plan, current subscription, same plan, downgrade (OM019, before the live-billing check so a
-- live workspace learns the real reason), then sandbox-only (OM018), then usage fit (OM017).
CREATE OR REPLACE FUNCTION app.rpc_change_plan(p_plan_code text, p_provider text, p_external_ref text)
RETURNS TABLE (old_plan text, new_plan text, old_status text, new_status text, provider text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant_admin();
  v_target record;
  v_sub record;
  v_count bigint;
BEGIN
  IF p_provider IS NULL OR p_provider NOT IN ('razorpay', 'stripe', 'sandbox') THEN
    RAISE EXCEPTION 'unsupported billing provider' USING ERRCODE = '22023';
  END IF;

  -- Same lock as the quota trigger: a downgrade cannot interleave with a concurrent insert.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('plan_quota:' || v_tenant::text, 0));

  SELECT p.* INTO v_target FROM public.plans p WHERE p.code = p_plan_code;
  IF NOT FOUND OR v_target.is_internal THEN
    RAISE EXCEPTION 'plan not available' USING ERRCODE = '42501';
  END IF;

  SELECT s.id, s.status, p.code AS plan_code, p.is_internal, p.tier_rank INTO v_sub
  FROM public.subscriptions s
  JOIN public.plans p ON p.id = s.plan_id
  WHERE s.tenant_id = v_tenant AND s.status IN ('trialing', 'active', 'past_due')
  ORDER BY s.created_at DESC
  LIMIT 1
  FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'no active subscription' USING ERRCODE = 'OM010';
  END IF;
  IF v_sub.is_internal THEN
    RAISE EXCEPTION 'founder plan is platform-managed' USING ERRCODE = '42501';
  END IF;
  IF v_sub.plan_code = p_plan_code AND v_sub.status = 'active' THEN
    RAISE EXCEPTION 'already on this plan' USING ERRCODE = 'OM016';
  END IF;
  IF v_target.tier_rank < v_sub.tier_rank THEN
    RAISE EXCEPTION 'self-service downgrades are not allowed' USING ERRCODE = 'OM019', DETAIL = 'plan_downgrade_blocked';
  END IF;

  -- A tenant session can only record a simulated (sandbox) subscription, and only for a
  -- Sandbox Mode workspace. Live Razorpay/Stripe activation must come from a signature-verified
  -- billing webhook (system path), never from a tenant-supplied provider string.
  IF p_provider <> 'sandbox' OR NOT EXISTS (
    SELECT 1 FROM public.tenants t WHERE t.id = v_tenant AND t.sandbox_mode
  ) THEN
    RAISE EXCEPTION 'live billing is not configured for this workspace' USING ERRCODE = 'OM018';
  END IF;
  IF p_external_ref IS NULL OR p_external_ref !~ '^[A-Za-z0-9_.:-]{1,120}$' THEN
    RAISE EXCEPTION 'invalid billing reference' USING ERRCODE = '22023';
  END IF;

  -- Usage fit (still needed for equal-rank lateral moves with smaller limits).
  SELECT count(*) INTO v_count FROM public.warehouses w WHERE w.tenant_id = v_tenant;
  IF v_target.max_warehouses IS NOT NULL AND v_count > v_target.max_warehouses THEN
    RAISE EXCEPTION 'plan does not fit current usage' USING ERRCODE = 'OM017', DETAIL = 'warehouses';
  END IF;
  SELECT count(*) INTO v_count FROM public.channel_connections c WHERE c.tenant_id = v_tenant;
  IF v_target.max_channels IS NOT NULL AND v_count > v_target.max_channels THEN
    RAISE EXCEPTION 'plan does not fit current usage' USING ERRCODE = 'OM017', DETAIL = 'channels';
  END IF;
  SELECT
    (SELECT count(*) FROM public.tenant_memberships tm WHERE tm.tenant_id = v_tenant)
    + (SELECT count(*) FROM public.tenant_invitations i
       WHERE i.tenant_id = v_tenant AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         AND i.expires_at > pg_catalog.now())
  INTO v_count;
  IF v_target.max_staff_seats IS NOT NULL AND v_count > v_target.max_staff_seats THEN
    RAISE EXCEPTION 'plan does not fit current usage' USING ERRCODE = 'OM017', DETAIL = 'seats';
  END IF;
  SELECT count(*) INTO v_count FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.deleted_at IS NULL;
  IF v_target.max_skus IS NOT NULL AND v_count > v_target.max_skus THEN
    RAISE EXCEPTION 'plan does not fit current usage' USING ERRCODE = 'OM017', DETAIL = 'skus';
  END IF;

  UPDATE public.subscriptions SET
    plan_id = v_target.id,
    status = 'active',
    billing_provider = p_provider,
    external_subscription_id = p_external_ref,
    current_period_start = pg_catalog.now(),
    current_period_end = pg_catalog.now() + interval '1 month',
    trial_ends_at = NULL
  WHERE id = v_sub.id;

  UPDATE public.usage_counters SET limit_value = v_target.max_monthly_orders
  WHERE tenant_id = v_tenant AND metric_key = 'monthly_orders'
    AND period_start = pg_catalog.date_trunc('month', pg_catalog.now());

  old_plan := v_sub.plan_code;
  new_plan := v_target.code;
  old_status := v_sub.status;
  new_status := 'active';
  provider := p_provider;
  RETURN NEXT;
END;
$$;
-- CREATE OR REPLACE keeps the tenant_provisioner owner and the Phase 2 grants; restate the revoke.
REVOKE ALL ON FUNCTION app.rpc_change_plan(text, text, text) FROM PUBLIC, anon, authenticated, service_role;

-- ===========================================================================
-- C. Editable business profile
-- ===========================================================================
ALTER TABLE public.tenants
  ADD COLUMN registered_address jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.tenants
  ADD CONSTRAINT tenants_registered_address_shape CHECK (
    jsonb_typeof(registered_address) = 'object' AND pg_column_size(registered_address) <= 2048);
-- Existing rows predate these rules: NOT VALID checks every new write without failing the deploy
-- on a legacy row (VALIDATE after checking production data).
ALTER TABLE public.tenants
  ADD CONSTRAINT tenants_legal_name_length CHECK (legal_name IS NULL OR char_length(legal_name) BETWEEN 1 AND 200) NOT VALID,
  ADD CONSTRAINT tenants_timezone_format CHECK (timezone IS NULL OR timezone ~ '^[A-Za-z]+(/[A-Za-z0-9_+-]+){0,2}$') NOT VALID;

-- tenants_update_own (RLS) already limits updates to tenant_admin sessions of the own tenant.
GRANT UPDATE (legal_name, timezone, weight_unit, dimension_unit, base_currency, registered_address)
  ON public.tenants TO app_runtime;

-- Accounting integrity: the base currency is fixed once any order / invoice / quotation /
-- credit note exists (all of them carry amounts converted against it).
CREATE OR REPLACE FUNCTION app.tg_tenants_base_currency_lock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.base_currency IS DISTINCT FROM OLD.base_currency AND OLD.base_currency IS NOT NULL AND (
       EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = OLD.id)
    OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.tenant_id = OLD.id)
    OR EXISTS (SELECT 1 FROM public.quotations q WHERE q.tenant_id = OLD.id)
    OR EXISTS (SELECT 1 FROM public.credit_notes c WHERE c.tenant_id = OLD.id)
  ) THEN
    RAISE EXCEPTION 'base currency is locked once documents exist' USING ERRCODE = '22023', DETAIL = 'base_currency';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_tenants_base_currency_lock() FROM PUBLIC;

CREATE TRIGGER tenants_10_base_currency_lock
BEFORE UPDATE OF base_currency ON public.tenants
FOR EACH ROW EXECUTE FUNCTION app.tg_tenants_base_currency_lock();

-- ===========================================================================
-- D. Bulk catalog / stock-in CSV import
-- ===========================================================================
-- One immutable row per committed batch: replay record for the batch idempotency key.
CREATE TABLE public.catalog_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  row_count integer NOT NULL,
  created_count integer NOT NULL,
  stocked_count integer NOT NULL,
  result jsonb NOT NULL,
  created_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT catalog_import_batches_key_unique UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT catalog_import_batches_key_format CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,99}$'),
  CONSTRAINT catalog_import_batches_hash_format CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT catalog_import_batches_counts CHECK (
    row_count BETWEEN 1 AND 500 AND created_count BETWEEN 0 AND row_count AND stocked_count BETWEEN 0 AND row_count),
  CONSTRAINT catalog_import_batches_result_shape CHECK (
    jsonb_typeof(result) = 'object' AND pg_column_size(result) <= 524288)
);
CREATE INDEX catalog_import_batches_tenant_created_idx ON public.catalog_import_batches (tenant_id, created_at DESC);

CREATE TRIGGER catalog_import_batches_stamp_created_by
BEFORE INSERT ON public.catalog_import_batches
FOR EACH ROW EXECUTE FUNCTION app.tg_stamp_created_by();

ALTER TABLE public.catalog_import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.catalog_import_batches FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.catalog_import_batches FROM PUBLIC, anon, authenticated, app_runtime;
-- Append-only for tenant sessions (no UPDATE / DELETE grant).
GRANT SELECT, INSERT ON public.catalog_import_batches TO app_runtime;
CREATE POLICY catalog_import_batches_tenant_isolation ON public.catalog_import_batches
  FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));
CREATE POLICY catalog_import_batches_read_scope ON public.catalog_import_batches AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));
CREATE POLICY catalog_import_batches_write_roles_insert ON public.catalog_import_batches AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager'));

-- Classify (and, with p_commit, apply) a validated import batch. Runs as the caller (app_runtime):
-- products are inserted under RLS + products_05/10/20 triggers (category normalization, SKU quota
-- OM011), stock goes through app.rpc_stock_adjust (ledger_writer: locks, ledger leg, inventory_push
-- enqueue). All rows commit or none: a commit with any row error writes nothing ("rejected").
-- p_rows: [{row, sku, name, category, barcode, uom, cost_price, mrp, selling_price, tax_code,
--           weight_kg, warehouse_code, stock_qty, reason}] (shape already checked by Zod).
CREATE OR REPLACE FUNCTION app.rpc_catalog_import(p_rows jsonb, p_commit boolean, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_hash text;
  v_existing record;
  v_default record;
  v_limit integer;
  v_used bigint;
  v_room bigint;
  v_r jsonb;
  v_e jsonb;
  v_res jsonb;
  v_row integer;
  v_rows integer[] := '{}';
  v_sku text;
  v_qty numeric;
  v_wh_code text;
  v_wh_id uuid;
  v_prod record;
  v_found boolean;
  v_pid uuid;
  v_action text;
  v_errors jsonb;
  v_warnings jsonb;
  v_has_meta boolean;
  v_pairs text[] := '{}';
  v_new_skus text[] := '{}';
  v_barcodes text[] := '{}';
  v_created jsonb := '{}'::jsonb;
  v_plan jsonb := '[]'::jsonb;
  v_final jsonb := '[]'::jsonb;
  v_creates integer := 0;
  v_stock integer := 0;
  v_noop integer := 0;
  v_err integer := 0;
  v_units numeric := 0;
  v_summary jsonb;
  v_batch uuid;
  v_out jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_rows IS NULL OR pg_catalog.jsonb_typeof(p_rows) <> 'array'
     OR pg_catalog.jsonb_array_length(p_rows) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'invalid import rows' USING ERRCODE = '22023', DETAIL = 'rows';
  END IF;
  v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_rows::text, 'UTF8')), 'hex');

  IF p_commit THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,99}$' THEN
      RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023', DETAIL = 'idempotency_key';
    END IF;
    -- A double-clicked commit waits here for the first one, then replays its stored result.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('catalog_import:' || v_tenant::text || ':' || p_key, 0));
    SELECT b.id, b.request_hash, b.result INTO v_existing
    FROM public.catalog_import_batches b
    WHERE b.tenant_id = v_tenant AND b.idempotency_key = p_key;
    IF FOUND THEN
      IF v_existing.request_hash <> v_hash THEN
        RAISE EXCEPTION 'idempotency key reused with different rows' USING ERRCODE = 'OM003';
      END IF;
      RETURN v_existing.result || pg_catalog.jsonb_build_object('status', 'replayed', 'batch_id', v_existing.id);
    END IF;
  END IF;

  -- Default warehouse for blank warehouse_code: the workspace's first location (onboarding's).
  SELECT w.id, w.code INTO v_default
  FROM public.warehouses w WHERE w.tenant_id = v_tenant
  ORDER BY w.created_at, w.code LIMIT 1;

  -- Remaining SKU room (the products_20_plan_quota trigger re-checks under its lock on insert).
  SELECT p.max_skus INTO v_limit
  FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
  WHERE s.tenant_id = v_tenant AND s.status IN ('trialing', 'active', 'past_due')
  ORDER BY s.created_at DESC LIMIT 1;
  SELECT count(*) INTO v_used FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.deleted_at IS NULL;
  v_room := CASE WHEN v_limit IS NULL THEN NULL ELSE GREATEST(v_limit - v_used, 0) END;

  -- ---------------------------------------------------------------- classify
  FOR v_r IN
    SELECT e.value FROM pg_catalog.jsonb_array_elements(p_rows) e
    ORDER BY (e.value->>'row')::integer
  LOOP
    v_row := (v_r->>'row')::integer;
    IF v_row IS NULL OR v_row < 1 OR v_row > 100000 OR v_row = ANY (v_rows) THEN
      RAISE EXCEPTION 'invalid row number' USING ERRCODE = '22023', DETAIL = 'row';
    END IF;
    v_rows := v_rows || v_row;
    v_sku := v_r->>'sku';
    IF v_sku IS NULL OR v_sku !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$' THEN
      RAISE EXCEPTION 'invalid sku' USING ERRCODE = '22023', DETAIL = 'sku';
    END IF;
    v_qty := nullif(v_r->>'stock_qty', '')::numeric;
    -- Same bounds as app.stock_check_qty (owner-only); app.rpc_stock_adjust re-checks on apply.
    IF v_qty IS NOT NULL AND (v_qty <= 0 OR v_qty <> pg_catalog.round(v_qty, 4) OR v_qty >= 10000000000) THEN
      RAISE EXCEPTION 'invalid quantity' USING ERRCODE = '22023', DETAIL = 'stock_qty';
    END IF;
    v_errors := '[]'::jsonb;
    v_warnings := '[]'::jsonb;
    v_pid := NULL;

    -- Warehouse (resolved for every row so blank and explicit default codes are one pair).
    v_wh_code := nullif(pg_catalog.upper(pg_catalog.btrim(v_r->>'warehouse_code')), '');
    IF v_wh_code IS NULL THEN
      v_wh_id := v_default.id;
      v_wh_code := v_default.code;
    ELSE
      SELECT w.id INTO v_wh_id FROM public.warehouses w WHERE w.tenant_id = v_tenant AND w.code = v_wh_code;
      IF NOT FOUND THEN
        v_wh_id := NULL;
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'warehouse_code', 'code', 'unknown_warehouse');
      END IF;
    END IF;
    IF v_qty IS NOT NULL AND v_wh_id IS NULL AND v_r->>'warehouse_code' IS NULL THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'warehouse_code', 'code', 'no_warehouse');
    END IF;
    IF (v_sku || '|' || coalesce(v_wh_id::text, v_wh_code, '')) = ANY (v_pairs) THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'sku', 'code', 'duplicate_row');
    ELSE
      v_pairs := v_pairs || (v_sku || '|' || coalesce(v_wh_id::text, v_wh_code, ''));
    END IF;

    v_has_meta := coalesce(v_r->>'name', v_r->>'category', v_r->>'barcode', v_r->>'uom', v_r->>'cost_price',
                           v_r->>'mrp', v_r->>'selling_price', v_r->>'tax_code', v_r->>'weight_kg') IS NOT NULL;

    SELECT p.id, p.is_bundle, p.track_inventory INTO v_prod
    FROM public.products p
    WHERE p.tenant_id = v_tenant AND p.sku = v_sku AND p.deleted_at IS NULL;
    v_found := FOUND;

    IF v_found OR v_sku = ANY (v_new_skus) THEN
      -- Existing SKU (or one created by an earlier row): stock-in only, metadata never overwritten.
      IF v_found AND (v_prod.is_bundle OR NOT v_prod.track_inventory) THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'sku', 'code', 'not_stockable');
      END IF;
      IF v_found THEN
        v_pid := v_prod.id;
      END IF;
      IF v_has_meta THEN
        v_warnings := v_warnings || '"metadata_ignored"'::jsonb;
      END IF;
      v_action := CASE WHEN v_qty IS NULL THEN 'noop' ELSE 'stock_in' END;
      IF v_qty IS NULL THEN
        v_warnings := v_warnings || '"no_stock_qty"'::jsonb;
      END IF;
    ELSIF EXISTS (SELECT 1 FROM public.products p WHERE p.tenant_id = v_tenant AND p.sku = v_sku) THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'sku', 'code', 'sku_deleted');
      v_action := 'error';
    ELSE
      v_action := 'create';
      IF nullif(pg_catalog.btrim(v_r->>'name'), '') IS NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'name', 'code', 'name_required');
      END IF;
      IF v_r->>'selling_price' IS NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'selling_price', 'code', 'selling_price_required');
      END IF;
      IF v_r->>'barcode' IS NOT NULL THEN
        IF v_r->>'barcode' = ANY (v_barcodes) THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'barcode', 'code', 'duplicate_barcode');
        ELSIF EXISTS (SELECT 1 FROM public.products p
                      WHERE p.tenant_id = v_tenant AND p.barcode = v_r->>'barcode' AND p.deleted_at IS NULL) THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'barcode', 'code', 'barcode_taken');
        END IF;
      END IF;
      -- Quota last, so only otherwise-valid creates consume the remaining room.
      IF pg_catalog.jsonb_array_length(v_errors) = 0 AND v_room IS NOT NULL AND v_creates >= v_room THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'sku', 'code', 'quota_exceeded');
      END IF;
    END IF;

    IF pg_catalog.jsonb_array_length(v_errors) > 0 THEN
      v_action := 'error';
      v_err := v_err + 1;
    ELSIF v_action = 'create' THEN
      v_creates := v_creates + 1;
      v_new_skus := v_new_skus || v_sku;
      IF v_r->>'barcode' IS NOT NULL THEN
        v_barcodes := v_barcodes || (v_r->>'barcode');
      END IF;
      IF v_qty IS NOT NULL THEN
        v_units := v_units + v_qty;
      END IF;
    ELSIF v_action = 'stock_in' THEN
      v_stock := v_stock + 1;
      v_units := v_units + v_qty;
    ELSE
      v_noop := v_noop + 1;
    END IF;

    v_res := pg_catalog.jsonb_build_object(
      'row', v_row, 'sku', v_sku, 'action', v_action,
      'warehouse_code', CASE WHEN v_qty IS NOT NULL THEN v_wh_code END,
      'stock_qty', CASE WHEN v_qty IS NOT NULL THEN v_qty::numeric(14, 4)::text END,
      'product_id', v_pid, 'errors', v_errors, 'warnings', v_warnings);
    v_plan := v_plan || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('res', v_res, 'in', v_r, 'wh_id', v_wh_id, 'qty', v_qty));
  END LOOP;

  v_summary := pg_catalog.jsonb_build_object(
    'total_rows', pg_catalog.jsonb_array_length(p_rows), 'create', v_creates, 'stock_in', v_stock,
    'noop', v_noop, 'errors', v_err, 'units_in', v_units::numeric(14, 4)::text);

  IF NOT p_commit OR v_err > 0 THEN
    SELECT coalesce(pg_catalog.jsonb_agg(e->'res' ORDER BY (e->'res'->>'row')::integer), '[]'::jsonb)
      INTO v_final FROM pg_catalog.jsonb_array_elements(v_plan) e;
    RETURN pg_catalog.jsonb_build_object(
      'status', CASE WHEN p_commit THEN 'rejected' ELSE 'preview' END,
      'batch_id', NULL, 'summary', v_summary, 'rows', v_final);
  END IF;

  -- ---------------------------------------------------------------- apply
  FOR v_e IN SELECT e.value FROM pg_catalog.jsonb_array_elements(v_plan) e LOOP
    v_res := v_e->'res';
    v_r := v_e->'in';
    v_action := v_res->>'action';
    v_qty := nullif(v_e->>'qty', '')::numeric;
    v_pid := nullif(v_res->>'product_id', '')::uuid;
    IF v_action = 'create' THEN
      INSERT INTO public.products (
        tenant_id, sku, name, category, barcode, uom, cost_price, mrp, selling_price, tax_code, weight_kg,
        is_bundle, track_inventory
      ) VALUES (
        v_tenant, v_r->>'sku', pg_catalog.btrim(v_r->>'name'), v_r->>'category', v_r->>'barcode',
        coalesce(v_r->>'uom', 'ea'), (v_r->>'cost_price')::numeric, (v_r->>'mrp')::numeric,
        (v_r->>'selling_price')::numeric, v_r->>'tax_code', (v_r->>'weight_kg')::numeric, false, true
      )
      RETURNING id INTO v_pid;
      v_created := v_created || pg_catalog.jsonb_build_object(v_r->>'sku', v_pid);
      v_res := pg_catalog.jsonb_set(v_res, '{product_id}', pg_catalog.to_jsonb(v_pid));
    ELSIF v_action = 'stock_in' AND v_pid IS NULL THEN
      v_pid := (v_created->>(v_r->>'sku'))::uuid;
      v_res := pg_catalog.jsonb_set(v_res, '{product_id}', pg_catalog.to_jsonb(v_pid));
    END IF;
    IF v_action IN ('create', 'stock_in') AND v_qty IS NOT NULL THEN
      PERFORM app.rpc_stock_adjust(
        (v_e->>'wh_id')::uuid, v_pid, 'available'::public.stock_bucket, v_qty,
        CASE WHEN v_action = 'create' THEN 'opening' ELSE 'receipt' END,
        coalesce(nullif(pg_catalog.btrim(v_r->>'reason'), ''), 'CSV import'), NULL,
        p_key || ':r' || (v_res->>'row'));
    END IF;
    v_final := v_final || pg_catalog.jsonb_build_array(v_res);
  END LOOP;

  v_out := pg_catalog.jsonb_build_object('summary', v_summary, 'rows', v_final);
  INSERT INTO public.catalog_import_batches (
    tenant_id, idempotency_key, request_hash, row_count, created_count, stocked_count, result
  ) VALUES (
    v_tenant, p_key, v_hash, pg_catalog.jsonb_array_length(p_rows), v_creates,
    (SELECT count(*)::integer FROM pg_catalog.jsonb_array_elements(v_final) f
     WHERE f->>'stock_qty' IS NOT NULL AND f->>'action' IN ('create', 'stock_in')),
    v_out
  )
  RETURNING id INTO v_batch;
  RETURN v_out || pg_catalog.jsonb_build_object('status', 'committed', 'batch_id', v_batch);
END;
$$;
REVOKE ALL ON FUNCTION app.rpc_catalog_import(jsonb, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION app.rpc_catalog_import(jsonb, boolean, text) TO app_runtime;
