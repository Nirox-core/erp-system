-- Ops Step 4: transport charges as reusable service items, and GST that a manager can change on any line without giving a reason.
--   A. A service with service_tax_mode = 'same_as_goods' takes the highest GST rate of the goods on the document (app.doc_goods_tax).
--      Sales reps may type the price of a service; goods keep their catalog price (OM046).
--      app.rpc_order_transport_set adds, changes or removes one service line of a saved order.
--      app.rpc_transport_default_set keeps the default transport item in tax_profiles.config.defaultTransportProductId.
--      Courier cost that the buyer paid for no longer counts against the goods (v_sku_profitability, ai_detect_anomalies).
--   B. The reason of a tax change is optional, POS takes a tax change from admin / operations, and app.product_tax_code_save writes the
--      chosen code to the item.
-- Rollback: restore the functions patched here from 022, 028, 029, 037 and 040 and v_sku_profitability from 040, put the reason rule of
-- document_tax_notes and the invoice_items key back (notes without a reason need one first), then drop the functions created here.
SET lock_timeout = '5s';

-- Text patch of a deployed function: fails unless the text occurs exactly p_hits times. CREATE OR REPLACE keeps owner and grants.
CREATE FUNCTION app.p41_patch(p_fn regprocedure, p_find text, p_replace text, p_hits integer DEFAULT 1)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  -- A migration applied from a Windows checkout left CRLF in the stored body.
  v_def text := pg_catalog.replace(pg_catalog.pg_get_functiondef(p_fn), E'\r\n', E'\n');
  v_find text := pg_catalog.replace(p_find, E'\r\n', E'\n');
  v_hits integer := (length(v_def) - length(replace(v_def, v_find, ''))) / length(v_find);
BEGIN
  IF v_hits <> p_hits THEN
    RAISE EXCEPTION 'expected % match(es) in %, found %: %', p_hits, p_fn, v_hits, p_find;
  END IF;
  EXECUTE pg_catalog.replace(v_def, v_find, pg_catalog.replace(p_replace, E'\r\n', E'\n'));
END;
$$;
REVOKE ALL ON FUNCTION app.p41_patch(regprocedure, text, text, integer) FROM PUBLIC;

-- ===========================================================================
-- Tables
-- ===========================================================================
-- A reason may be left out; one that is given still says something.
ALTER TABLE public.document_tax_notes
  DROP CONSTRAINT document_tax_notes_reason_shape,
  ADD CONSTRAINT document_tax_notes_reason_shape CHECK (
    reason IS NULL OR (kind = 'override' AND char_length(btrim(reason)) BETWEEN 3 AND 300));
-- "Check tax" is only about lines that fell back to the default rate.
DROP INDEX public.document_tax_notes_tenant_unchecked_idx;
CREATE INDEX document_tax_notes_tenant_unchecked_idx ON public.document_tax_notes (tenant_id, order_id)
  WHERE order_id IS NOT NULL AND reviewed_at IS NULL AND kind = 'fallback';

-- An invoice line is a complete copy. When its order line is removed later (possible only once the invoice is void), it loses the link
-- and nothing else.
ALTER TABLE public.invoice_items
  DROP CONSTRAINT invoice_items_order_item_fkey,
  ADD CONSTRAINT invoice_items_order_item_fkey FOREIGN KEY (tenant_id, order_item_id)
    REFERENCES public.order_items (tenant_id, id) ON DELETE SET NULL (order_item_id);

GRANT DELETE ON public.order_items TO ledger_writer;
GRANT UPDATE (config) ON public.tax_profiles TO ledger_writer;

-- ===========================================================================
-- A. Tax of a service that follows the goods
-- ===========================================================================
-- Highest rate among the lines that are not services: the first such line's code, and every code taxed at that rate (NULL = default
-- rate). No row when a document has only services. A line without a product is a service when its code is a SAC (chapter 99).
CREATE FUNCTION app.doc_goods_tax(p_tenant uuid, p_lines jsonb, p_config jsonb)
RETURNS TABLE(rate numeric, code text, codes text[])
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH g AS (
    SELECT l.n, (l.value->>'tax_rate')::numeric AS rate,
           CASE WHEN app.tax_code_rate(p_config, l.value->>'tax_code') IS NOT NULL THEN l.value->>'tax_code' END AS code
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY l(value, n)
    WHERE NOT CASE WHEN l.value->>'product_id' IS NULL THEN coalesce(l.value->>'hsn_sac', '') LIKE '99%'
                   ELSE app.product_is_service(p_tenant, (l.value->>'product_id')::uuid) END
  )
  SELECT max(t.rate), (pg_catalog.array_agg(t.code ORDER BY t.n))[1], pg_catalog.array_agg(lower(t.code))
  FROM g t WHERE t.rate = (SELECT max(x.rate) FROM g x)
  HAVING count(*) > 0;
$$;

CREATE OR REPLACE FUNCTION app.doc_tax_lines(p_tenant uuid, p_lines jsonb, p_src jsonb, p_regime text, p_config jsonb, p_untaxed boolean, p_allow_override boolean)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_out jsonb := '[]'::jsonb;
  v_uses_codes boolean := p_regime IN ('IN_GST', 'UK_VAT', 'EU_VAT', 'AE_VAT', 'GCC_VAT');
  v_default numeric := nullif(pg_catalog.btrim(p_config->>'default_rate'), '')::numeric;
  v_row record;
  v_goods record;
  v_goods_read boolean := false;
  v_has_goods boolean := false;
  v_own text;
  v_code text;
  v_kind text;
  v_reason text;
  v_note jsonb;
  v_rate numeric;
BEGIN
  -- Services that follow the goods come last: by then the goods' own codes and rates are checked.
  FOR v_row IN
    SELECT l.value AS line, s.value AS src, nullif(pg_catalog.btrim(p.tax_code), '') AS own,
           coalesce(p.item_kind = 'service' AND p.service_tax_mode = 'same_as_goods', false) AS follows
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY l(value, n)
    JOIN jsonb_array_elements(p_src) WITH ORDINALITY s(value, n) ON s.n = l.n
    LEFT JOIN public.products p ON p.tenant_id = p_tenant AND p.id = (l.value->>'product_id')::uuid
    ORDER BY 4, l.n
  LOOP
    v_own := v_row.own;
    v_note := NULL;
    v_rate := (v_row.line->>'tax_rate')::numeric;
    v_code := nullif(pg_catalog.btrim(v_row.src->>'tax_code'), '');
    IF v_code !~ '^[A-Za-z0-9._ -]{1,40}$' THEN
      RAISE EXCEPTION 'invalid tax code' USING ERRCODE = '22023', DETAIL = 'tax_code';
    END IF;
    v_kind := v_row.src#>>'{tax_note,kind}';
    IF v_row.follows AND NOT v_goods_read THEN
      SELECT g.* INTO v_goods FROM app.doc_goods_tax(p_tenant, v_out, p_config) g;
      v_has_goods := FOUND;
      v_goods_read := true;
    END IF;
    IF v_kind = 'override' THEN
      IF NOT p_allow_override THEN
        RAISE EXCEPTION 'tax cannot be changed here' USING ERRCODE = '42501', DETAIL = 'tax_override';
      END IF;
      v_reason := nullif(pg_catalog.btrim(v_row.src#>>'{tax_note,reason}'), '');
      IF pg_catalog.char_length(v_reason) NOT BETWEEN 3 AND 300 THEN
        RAISE EXCEPTION 'reason too short or too long' USING ERRCODE = '22023', DETAIL = 'tax_reason';
      END IF;
      IF v_code IS NULL OR NOT v_uses_codes OR app.tax_code_rate(p_config, v_code) IS NULL THEN
        RAISE EXCEPTION 'tax code has no rate' USING ERRCODE = '22023', DETAIL = 'tax_code';
      END IF;
      IF v_rate <> (CASE WHEN p_untaxed THEN 0 ELSE app.tax_code_rate(p_config, v_code) END) THEN
        RAISE EXCEPTION 'tax rate does not match the tax code' USING ERRCODE = 'OM047', DETAIL = 'tax_rate';
      END IF;
      v_note := jsonb_build_object('kind', 'override', 'reason', v_reason);
    ELSIF v_kind IS NOT NULL AND v_kind <> 'fallback' THEN
      RAISE EXCEPTION 'invalid tax note' USING ERRCODE = '22023', DETAIL = 'tax_note';
    ELSIF v_row.follows AND v_uses_codes AND v_has_goods THEN
      IF v_kind IS NOT NULL OR v_rate <> v_goods.rate THEN
        RAISE EXCEPTION 'this service is taxed like the goods' USING ERRCODE = 'OM047', DETAIL = 'tax_rate';
      END IF;
      IF NOT v_row.src ? 'tax_code' THEN
        v_code := v_goods.code;
      ELSIF NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(v_goods.codes) c WHERE c IS NOT DISTINCT FROM lower(v_code)) THEN
        RAISE EXCEPTION 'tax code does not match the goods' USING ERRCODE = 'OM047', DETAIL = 'tax_code';
      END IF;
      -- Never the service's own code: the rate did not come from it.
      v_own := NULL;
    ELSIF v_kind = 'fallback' THEN
      IF v_own IS NULL OR lower(v_code) IS DISTINCT FROM lower(v_own) OR NOT v_uses_codes OR p_untaxed
         OR app.tax_code_rate(p_config, v_own) IS NOT NULL OR v_rate IS DISTINCT FROM v_default THEN
        RAISE EXCEPTION 'line does not use the default rate' USING ERRCODE = 'OM047', DETAIL = 'tax_rate';
      END IF;
      v_note := jsonb_build_object('kind', 'fallback');
    ELSIF v_row.src ? 'tax_code' THEN
      IF lower(v_code) IS DISTINCT FROM lower(v_own) THEN
        -- The product's code changed while this was priced, or a caller tried to swap it without a note.
        RAISE EXCEPTION 'tax code does not match the product' USING ERRCODE = 'OM047', DETAIL = 'tax_code';
      END IF;
      IF v_uses_codes AND v_rate IS DISTINCT FROM (CASE WHEN p_untaxed THEN 0 WHEN v_own IS NULL THEN v_default ELSE app.tax_code_rate(p_config, v_own) END) THEN
        RAISE EXCEPTION 'tax rate does not match the tax code' USING ERRCODE = 'OM047', DETAIL = 'tax_rate';
      END IF;
    END IF;
    v_out := v_out || jsonb_build_array(v_row.line || jsonb_build_object('tax_code', coalesce(v_code, v_own), 'tax_note', v_note));
  END LOOP;
  RETURN (SELECT coalesce(jsonb_agg(e ORDER BY (e->>'line_no')::integer), '[]'::jsonb) FROM jsonb_array_elements(v_out) e);
END;
$$;

-- The price of a service is agreed per bill, so whoever may sell may type it. Goods keep the catalog price, and nobody but a manager
-- gives a discount.
SELECT app.p41_patch('app.doc_validate_lines(uuid,jsonb,text,boolean,boolean)'::regprocedure,
$f$      IF p_list_price_only AND (v_prod.selling_price IS NULL OR v_price <> v_prod.selling_price OR v_disc <> 0) THEN$f$,
$r$      IF p_list_price_only AND (v_disc <> 0 OR (v_prod.item_kind <> 'service' AND (v_prod.selling_price IS NULL OR v_price <> v_prod.selling_price))) THEN$r$);

-- A service without a recorded cost has no margin to protect.
SELECT app.p41_patch('app.quote_apply_margin(uuid,uuid)'::regprocedure,
$f$           WHEN i.product_id IS NULL THEN false
$f$,
$r$           WHEN i.product_id IS NULL OR (p.item_kind = 'service' AND i.cost_price IS NULL) THEN false
$r$);

-- A typed-in service (SAC, chapter 99) is not in the parcel either.
SELECT app.p41_patch('app.rpc_order_pack_verify(uuid,timestamptz,jsonb,boolean,text)'::regprocedure,
$f$i.order_id = v_o.id AND i.product_id IS NULL;$f$,
$r$i.order_id = v_o.id AND i.product_id IS NULL AND coalesce(i.hsn_sac, '') NOT LIKE '99%';$r$);

-- ===========================================================================
-- B. Tax changes
-- ===========================================================================
SELECT app.p41_patch('app.rpc_pos_checkout(jsonb,text)'::regprocedure,
$f$app.doc_untaxed(v_tenant, p_sale, NULL), false);$f$, $r$app.doc_untaxed(v_tenant, p_sale, NULL), v_role <> 'sales_rep');$r$);
SELECT app.p41_patch('app.quote_tax_override_guard(uuid,text,uuid,jsonb)'::regprocedure, 'd.reason = w.reason', 'd.reason IS NOT DISTINCT FROM w.reason');

-- "Also save this GST on the item". Runs as the caller (row policies apply); no row when the item already has the code.
CREATE FUNCTION app.product_tax_code_save(p_product uuid, p_tax_code text)
RETURNS TABLE(product_id uuid, sku text, old_code text, new_code text)
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_p record;
  v_code text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  -- Shared side of the lock Settings -> Tax rates takes to remove a code (lib/tax/codes.ts).
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('tax_codes:' || v_tenant::text, 0));
  SELECT r.key INTO v_code
  FROM (SELECT t.tax_regime, t.config FROM public.tax_profiles t WHERE t.tenant_id = v_tenant AND t.is_default ORDER BY t.created_at LIMIT 1) tp
  CROSS JOIN LATERAL jsonb_each_text(CASE WHEN jsonb_typeof(tp.config->'rates') = 'object' THEN tp.config->'rates' ELSE '{}'::jsonb END) r
  WHERE tp.tax_regime IN ('IN_GST', 'UK_VAT', 'EU_VAT', 'AE_VAT', 'GCC_VAT') AND lower(pg_catalog.btrim(r.key)) = lower(pg_catalog.btrim(p_tax_code))
  ORDER BY (r.key = p_tax_code) DESC, r.key LIMIT 1;
  IF v_code IS NULL THEN
    RAISE EXCEPTION 'tax code has no rate' USING ERRCODE = '22023', DETAIL = 'tax_code';
  END IF;
  SELECT p.id, p.sku, p.tax_code INTO v_p FROM public.products p
  WHERE p.tenant_id = v_tenant AND p.id = p_product AND p.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
  END IF;
  IF lower(pg_catalog.btrim(v_p.tax_code)) IS NOT DISTINCT FROM lower(v_code) THEN
    RETURN;
  END IF;
  UPDATE public.products p SET tax_code = v_code WHERE p.tenant_id = v_tenant AND p.id = v_p.id;
  RETURN QUERY SELECT v_p.id, v_p.sku::text, coalesce(v_p.tax_code, ''), v_code;
END;
$$;

-- ===========================================================================
-- C. Default transport item
-- ===========================================================================
-- One key of the default tax profile's config; the rates beside it stay as they are. NULL clears it.
CREATE FUNCTION app.rpc_transport_default_set(p_product uuid, p_expected_updated_at timestamptz)
RETURNS TABLE(tax_profile_id uuid, old_product_id text, new_product_id text, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_tp record;
  v_kind text;
  v_updated timestamptz;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT t.id, t.updated_at, t.config->>'defaultTransportProductId' AS old_id INTO v_tp FROM public.tax_profiles t
  WHERE t.tenant_id = v_tenant AND t.is_default ORDER BY t.created_at LIMIT 1 FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tax profile not found' USING ERRCODE = 'OM002', DETAIL = 'tax_profile_id';
  END IF;
  PERFORM app.assert_fresh(v_tp.updated_at, p_expected_updated_at);
  IF p_product IS NOT NULL THEN
    SELECT p.item_kind INTO v_kind FROM public.products p WHERE p.tenant_id = v_tenant AND p.id = p_product AND p.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
    END IF;
    IF v_kind <> 'service' THEN
      RAISE EXCEPTION 'only a service can be the transport item' USING ERRCODE = 'OM024', DETAIL = 'service_required';
    END IF;
  END IF;
  UPDATE public.tax_profiles t
  SET config = CASE WHEN p_product IS NULL THEN t.config - 'defaultTransportProductId'
                    ELSE t.config || jsonb_build_object('defaultTransportProductId', p_product) END
  WHERE t.tenant_id = v_tenant AND t.id = v_tp.id
  RETURNING t.updated_at INTO v_updated;
  RETURN QUERY SELECT v_tp.id, coalesce(v_tp.old_id, ''), coalesce(p_product::text, ''), v_updated;
END;
$$;

-- ===========================================================================
-- D. Transport (or any other service) line of a saved order
-- ===========================================================================
-- p_change: action set|remove, line_no (NULL = new line), product_id, unit_price, tax_mode auto|keep|override, tax_code and reason for an
-- override, and `priced`: the line as the server priced it. Everything in `priced` is checked again here.
CREATE FUNCTION app.rpc_order_transport_set(p_order_id uuid, p_expected_updated_at timestamptz, p_change jsonb, p_idempotency_key text)
RETURNS TABLE(order_id uuid, order_number text, line_no integer, before jsonb, after jsonb, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := (coalesce(p_change, '{}'::jsonb) - 'priced') || jsonb_build_object('order_id', p_order_id);
  v_action text := p_change->>'action';
  v_mode text := coalesce(p_change->>'tax_mode', 'auto');
  v_product uuid := nullif(p_change->>'product_id', '')::uuid;
  v_line_no integer := (p_change->>'line_no')::integer;
  v_priced jsonb := coalesce(p_change->'priced', '{}'::jsonb);
  v_prior jsonb;
  v_o public.orders;
  v_i public.order_items;
  v_p record;
  v_tp record;
  v_goods_rate numeric;
  v_goods_code text;
  v_same_product boolean;
  v_untaxed boolean;
  v_supply text;
  v_src jsonb;
  v_new jsonb;
  v_lines jsonb;
  v_sub numeric;
  v_tax numeric;
  v_disc numeric;
  v_grand numeric;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF v_action IS NULL OR v_action NOT IN ('set', 'remove') OR v_mode NOT IN ('auto', 'keep', 'override') OR (v_action = 'remove' AND v_line_no IS NULL) THEN
    RAISE EXCEPTION 'invalid change' USING ERRCODE = '22023', DETAIL = 'action';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'order_transport', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT p_order_id, v_prior->>'order_number', (v_prior->>'line_no')::integer, NULL::jsonb, NULL::jsonb, true;
    RETURN;
  END IF;
  -- The same row lock invoice issue and courier booking take, so none of them can pass this change.
  SELECT o.* INTO v_o FROM public.orders o
  WHERE o.tenant_id = v_tenant AND o.id = p_order_id AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  PERFORM app.assert_fresh(v_o.updated_at, p_expected_updated_at);
  IF EXISTS (SELECT 1 FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.source = 'erp'
               AND i.status <> 'void' AND i.invoice_type IN ('tax_invoice', 'delivery_challan')) THEN
    RAISE EXCEPTION 'an issued invoice is corrected with a credit note' USING ERRCODE = 'OM043', DETAIL = 'order_invoiced';
  END IF;
  IF v_o.source IN ('marketplace', 'pos') THEN
    RAISE EXCEPTION 'this order is invoiced by its channel' USING ERRCODE = 'OM043', DETAIL = 'channel_invoiced';
  END IF;
  IF EXISTS (SELECT 1 FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.order_id = v_o.id AND s.status NOT IN ('cancelled', 'failed')) THEN
    RAISE EXCEPTION 'this order already has a shipment' USING ERRCODE = 'OM043', DETAIL = 'order_shipped';
  END IF;
  IF v_o.status IN ('cancelled', 'return_rto') THEN
    RAISE EXCEPTION 'order state does not allow this' USING ERRCODE = 'OM043', DETAIL = 'order_closed';
  END IF;
  IF v_line_no IS NOT NULL THEN
    SELECT i.* INTO v_i FROM public.order_items i
    WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.line_no = v_line_no FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'order line not found' USING ERRCODE = 'OM002', DETAIL = 'line_no';
    END IF;
    IF v_i.product_id IS NULL OR NOT app.product_is_service(v_tenant, v_i.product_id) THEN
      RAISE EXCEPTION 'this line is not a service' USING ERRCODE = 'OM043', DETAIL = 'not_a_service';
    END IF;
  END IF;

  IF v_action = 'remove' THEN
    IF NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.id <> v_i.id) THEN
      RAISE EXCEPTION 'an order needs at least one line' USING ERRCODE = 'OM043', DETAIL = 'last_line';
    END IF;
    IF EXISTS (SELECT 1 FROM public.return_request_items r WHERE r.tenant_id = v_tenant AND r.order_item_id = v_i.id)
       OR EXISTS (SELECT 1 FROM public.rto_receipt_items r WHERE r.tenant_id = v_tenant AND r.order_item_id = v_i.id) THEN
      RAISE EXCEPTION 'this line is part of a return' USING ERRCODE = 'OM043', DETAIL = 'order_closed';
    END IF;
    DELETE FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.id = v_i.id;
  ELSE
    v_same_product := v_i.id IS NOT NULL AND v_product IS NOT DISTINCT FROM v_i.product_id;
    SELECT p.id, p.sku, p.name, p.hsn_sac, p.uom, p.item_kind, p.service_tax_mode INTO v_p FROM public.products p
    WHERE p.tenant_id = v_tenant AND p.id = v_product AND (p.deleted_at IS NULL OR v_same_product);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
    END IF;
    IF v_p.item_kind <> 'service' THEN
      RAISE EXCEPTION 'only a service can be added here' USING ERRCODE = 'OM024', DETAIL = 'service_required';
    END IF;
    IF EXISTS (SELECT 1 FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.product_id = v_product AND i.id IS DISTINCT FROM v_i.id) THEN
      RAISE EXCEPTION 'the order already has this service' USING ERRCODE = 'OM043', DETAIL = 'service_exists';
    END IF;
    IF v_mode = 'keep' AND NOT v_same_product THEN
      RAISE EXCEPTION 'there is no tax to keep' USING ERRCODE = '22023', DETAIL = 'tax_mode';
    END IF;
    SELECT tp.* INTO v_tp FROM app.doc_tax_profile(v_tenant, v_o.tax_profile_id) tp;
    IF v_tp.tax_regime IS DISTINCT FROM v_o.tax_regime THEN
      RAISE EXCEPTION 'the tax profile changed since the order' USING ERRCODE = '22023', DETAIL = 'tax_code';
    END IF;
    v_supply := coalesce(v_o.supply_type, v_priced->>'supply_type');
    -- An account that became exempt later does not make an order it was charged tax on exempt.
    v_untaxed := (v_o.tax_total = 0 AND app.doc_untaxed(v_tenant, '{}'::jsonb, v_o.b2b_account_id))
      OR app.doc_untaxed(v_tenant, jsonb_build_object('supply_type', v_supply, 'reverse_charge', v_o.metadata->'reverse_charge'), NULL);
    -- Arithmetic is checked as a custom line, so a saved line keeps its own name and SAC when only the amount changes.
    v_src := jsonb_build_array(jsonb_build_object(
      'description', CASE WHEN v_same_product THEN v_i.name ELSE v_p.name END, 'hsn_sac', CASE WHEN v_same_product THEN v_i.hsn_sac ELSE v_p.hsn_sac END,
      'uom', CASE WHEN v_same_product THEN v_i.uom ELSE v_p.uom END, 'quantity', '1', 'unit_price', p_change->'unit_price', 'discount', '0',
      'taxable_value', v_priced->'taxable_value', 'tax_rate', v_priced->'tax_rate', 'tax_amount', v_priced->'tax_amount',
      'tax_components', v_priced->'tax_components', 'line_total', v_priced->'line_total', 'tax_code', v_priced->'tax_code', 'tax_note', v_priced->'tax_note'));
    v_new := app.doc_validate_lines(v_tenant, v_src, v_o.currency, v_o.prices_include_tax, false)->0 || jsonb_build_object('product_id', v_p.id, 'sku', v_p.sku);
    IF v_mode = 'keep' THEN
      IF (v_new->>'tax_rate')::numeric <> v_i.tax_rate THEN
        RAISE EXCEPTION 'the line keeps its tax rate' USING ERRCODE = 'OM047', DETAIL = 'tax_rate';
      END IF;
      v_new := v_new || jsonb_build_object('tax_code', v_i.tax_code, 'tax_note', NULL);
    ELSE
      IF v_mode = 'auto' AND v_p.service_tax_mode = 'same_as_goods' AND v_tp.tax_regime IN ('IN_GST', 'UK_VAT', 'EU_VAT', 'AE_VAT', 'GCC_VAT') THEN
        -- The goods as they are taxed on this order, whatever their codes cost today.
        SELECT g.rate, g.code INTO v_goods_rate, v_goods_code FROM app.doc_goods_tax(v_tenant, (SELECT coalesce(jsonb_agg(jsonb_build_object('product_id', i.product_id, 'hsn_sac', i.hsn_sac,
            'tax_rate', i.tax_rate, 'tax_code', i.tax_code) ORDER BY i.line_no), '[]'::jsonb)
          FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id), v_tp.config) g;
      END IF;
      IF v_goods_rate IS NOT NULL THEN
        IF (v_new->>'tax_rate')::numeric <> v_goods_rate THEN
          RAISE EXCEPTION 'this service is taxed like the goods' USING ERRCODE = 'OM047', DETAIL = 'tax_rate';
        END IF;
        v_new := v_new || jsonb_build_object('tax_code', v_goods_code, 'tax_note', NULL);
      ELSE
        v_src := jsonb_build_array(v_src->0 || CASE WHEN v_mode = 'override'
          THEN jsonb_build_object('tax_code', p_change->'tax_code', 'tax_note', jsonb_build_object('kind', 'override', 'reason', p_change->'reason'))
          ELSE jsonb_build_object('tax_note', CASE WHEN v_priced#>>'{tax_note,kind}' = 'fallback' THEN '{"kind": "fallback"}'::jsonb END) END);
        v_new := app.doc_tax_lines(v_tenant, jsonb_build_array(v_new), v_src, v_tp.tax_regime, v_tp.config, v_untaxed, true)->0;
      END IF;
    END IF;
    IF v_same_product AND v_i.quantity = 1 AND v_i.discount = 0 AND v_i.unit_price = (v_new->>'unit_price')::numeric
       AND v_i.tax_rate = (v_new->>'tax_rate')::numeric AND lower(v_i.tax_code) IS NOT DISTINCT FROM lower(v_new->>'tax_code') THEN
      RAISE EXCEPTION 'nothing changes' USING ERRCODE = 'OM043', DETAIL = 'service_unchanged';
    END IF;
    IF v_i.id IS NULL THEN
      SELECT coalesce(max(i.line_no), 0) + 1 INTO v_line_no FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id;
      INSERT INTO public.order_items (tenant_id, order_id, line_no, product_id, sku, name, hsn_sac, uom, quantity, unit_price, discount,
        taxable_value, tax_rate, tax_amount, tax_components, line_total, tax_code)
      VALUES (v_tenant, v_o.id, v_line_no, v_p.id, v_p.sku, v_new->>'name', v_new->>'hsn_sac', v_new->>'uom', 1, (v_new->>'unit_price')::numeric, 0,
        (v_new->>'taxable_value')::numeric, (v_new->>'tax_rate')::numeric, (v_new->>'tax_amount')::numeric, v_new->'tax_components', (v_new->>'line_total')::numeric, v_new->>'tax_code');
    ELSE
      UPDATE public.order_items i SET
        product_id = v_p.id, sku = CASE WHEN v_same_product THEN i.sku ELSE v_p.sku END, name = v_new->>'name', hsn_sac = v_new->>'hsn_sac', uom = v_new->>'uom',
        quantity = 1, unit_price = (v_new->>'unit_price')::numeric, discount = 0, taxable_value = (v_new->>'taxable_value')::numeric,
        tax_rate = (v_new->>'tax_rate')::numeric, tax_amount = (v_new->>'tax_amount')::numeric, tax_components = v_new->'tax_components',
        line_total = (v_new->>'line_total')::numeric, tax_code = v_new->>'tax_code'
      WHERE i.tenant_id = v_tenant AND i.id = v_i.id;
    END IF;
    -- One note per decision: changing only the amount repeats nothing.
    IF NOT EXISTS (SELECT 1 FROM public.document_tax_notes d WHERE d.tenant_id = v_tenant AND d.order_id = v_o.id AND d.line_no = v_line_no
                   AND d.kind = v_new#>>'{tax_note,kind}' AND (d.kind = 'fallback' OR (lower(d.tax_code) = lower(v_new->>'tax_code')
                     AND d.rate_used = (v_new->>'tax_rate')::numeric AND d.reason IS NOT DISTINCT FROM v_new#>>'{tax_note,reason}'))) THEN
      PERFORM app.document_tax_notes_add(v_tenant, v_o.id, NULL, jsonb_build_array(v_new || jsonb_build_object('line_no', v_line_no)));
    END IF;
  END IF;

  SELECT sum(i.taxable_value), sum(i.tax_amount), sum(i.discount),
         jsonb_agg(jsonb_build_object('taxable_value', i.taxable_value, 'tax_components', i.tax_components) ORDER BY i.line_no)
    INTO v_sub, v_tax, v_disc, v_lines
  FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id;
  v_grand := v_sub + v_tax + v_o.shipping_total + v_o.rounding_adjustment;
  UPDATE public.orders o SET
    subtotal = v_sub, tax_total = v_tax, discount_total = v_disc, grand_total = v_grand,
    base_grand_total = CASE WHEN v_o.exchange_rate IS NULL THEN NULL
                            ELSE pg_catalog.round(v_grand * v_o.exchange_rate, app.currency_minor_units(v_o.base_currency)) END,
    supply_type = app.doc_supply_type(coalesce(v_supply, v_o.supply_type), v_o.tax_regime, v_lines)
  WHERE o.tenant_id = v_tenant AND o.id = v_o.id;
  PERFORM app.doc_commit(v_tenant, 'order_transport', p_idempotency_key, v_request, jsonb_build_object('order_number', v_o.order_number, 'line_no', v_line_no));
  -- "" where there is no line: the audit redaction stores a nested null as {}.
  RETURN QUERY SELECT v_o.id, v_o.order_number, v_line_no,
    jsonb_build_object('service', coalesce(v_i.name, ''), 'amount', coalesce(v_i.unit_price::text, ''), 'tax_code', coalesce(v_i.tax_code, ''),
      'tax_rate', coalesce(v_i.tax_rate::text, ''), 'tax_amount', coalesce(v_i.tax_amount::text, ''), 'tax_total', v_o.tax_total::text, 'grand_total', v_o.grand_total::text),
    jsonb_build_object('service', coalesce(v_new->>'name', ''), 'amount', coalesce((v_new->>'unit_price')::numeric(14, 4)::text, ''), 'tax_code', coalesce(v_new->>'tax_code', ''),
      'tax_rate', coalesce((v_new->>'tax_rate')::numeric(8, 4)::text, ''), 'tax_amount', coalesce((v_new->>'tax_amount')::numeric(14, 4)::text, ''), 'tax_total', v_tax::text, 'grand_total', v_grand::text),
    false;
END;
$$;

-- ===========================================================================
-- E. Profit: courier cost the buyer paid for
-- ===========================================================================
-- Per order the transport income (net of returns, before tax) covers courier cost first; only the rest is shared out over the goods.
-- The covered part stays on the transport item, so all items together still carry the whole courier bill, once.
CREATE OR REPLACE VIEW public.v_sku_profitability WITH (security_barrier = true) AS
WITH ctx AS (
  SELECT t.id AS tenant_id, coalesce(t.base_currency, 'INR')::text AS currency FROM public.tenants t WHERE t.id = (SELECT app.current_tenant_id())
), lines AS (
  SELECT oi.product_id, oi.order_id, coalesce(tp.is_transport_service, false) AS transport,
    CASE WHEN o.status = 'return_rto' THEN 0 ELSE oi.quantity - oi.returned_qty END AS units,
    CASE WHEN o.status = 'return_rto' OR oi.quantity = 0 THEN 0
         ELSE oi.taxable_value * (oi.quantity - oi.returned_qty) / oi.quantity END
      * CASE WHEN o.currency::text = ctx.currency THEN 1 ELSE o.exchange_rate END AS revenue,
    CASE WHEN sum(oi.taxable_value) OVER w > 0 THEN oi.taxable_value / sum(oi.taxable_value) OVER w ELSE 1.0 / count(*) OVER w END AS share
  FROM ctx
  JOIN public.orders o ON o.tenant_id = ctx.tenant_id
  JOIN public.order_items oi ON oi.tenant_id = o.tenant_id AND oi.order_id = o.id
  LEFT JOIN public.products tp ON tp.tenant_id = oi.tenant_id AND tp.id = oi.product_id
  WHERE o.deleted_at IS NULL AND o.status <> 'cancelled' AND o.placed_at >= now() - interval '30 days'
  WINDOW w AS (PARTITION BY oi.order_id, coalesce(tp.is_transport_service, false))
), freight AS (
  SELECT s.order_id, sum(coalesce(fr.billed_amount, fr.expected_amount, 0) - coalesce(fr.credit_amount, 0)) AS amount
  FROM ctx
  JOIN public.freight_reconciliation fr ON fr.tenant_id = ctx.tenant_id AND fr.status <> 'void' AND (fr.currency IS NULL OR fr.currency::text = ctx.currency)
  JOIN public.shipments s ON s.tenant_id = fr.tenant_id AND s.id = fr.shipment_id
  WHERE s.order_id IS NOT NULL
  GROUP BY s.order_id
), split AS (
  SELECT f.order_id, f.amount,
    CASE WHEN bool_and(l.transport) THEN 0
         WHEN sum(l.revenue) FILTER (WHERE l.transport) > 0 THEN greatest(f.amount - sum(l.revenue) FILTER (WHERE l.transport), 0)
         ELSE f.amount END AS on_goods
  FROM freight f JOIN lines l ON l.order_id = f.order_id
  GROUP BY f.order_id, f.amount
), sales AS (
  SELECT l.product_id, sum(l.units) AS units, sum(l.revenue) AS revenue,
    sum(coalesce(CASE WHEN l.transport THEN f.amount - f.on_goods ELSE f.on_goods END, 0) * l.share) AS freight
  FROM lines l LEFT JOIN split f ON f.order_id = l.order_id
  WHERE l.product_id IS NOT NULL
  GROUP BY l.product_id
), base AS (
  SELECT p.tenant_id, p.id, p.sku, p.name, p.selling_price, p.is_bundle, ctx.currency, k.cost_price AS cost,
    coalesce(s.units, 0) AS units, coalesce(s.revenue, 0) AS revenue, coalesce(s.freight, 0) AS freight
  FROM ctx
  JOIN public.products p ON p.tenant_id = ctx.tenant_id
  LEFT JOIN app.product_costs(NULL) k ON k.product_id = p.id
  LEFT JOIN sales s ON s.product_id = p.id
  WHERE p.deleted_at IS NULL AND p.is_sellable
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

-- The same split in the loss warning.
SELECT app.p41_patch('app.ai_detect_anomalies(uuid,integer)'::regprocedure,
$f$    SELECT oi.product_id, oi.order_id,
$f$,
$r$    SELECT oi.product_id, oi.order_id, coalesce(tp.is_transport_service, false) AS transport,
$r$);
SELECT app.p41_patch('app.ai_detect_anomalies(uuid,integer)'::regprocedure,
$f$    FROM public.orders o JOIN public.order_items oi ON oi.tenant_id = o.tenant_id AND oi.order_id = o.id
    WHERE o.tenant_id = p_tenant AND o.deleted_at IS NULL AND o.status <> 'cancelled' AND o.placed_at >= v_from
    WINDOW w AS (PARTITION BY oi.order_id)$f$,
$r$    FROM public.orders o JOIN public.order_items oi ON oi.tenant_id = o.tenant_id AND oi.order_id = o.id
    LEFT JOIN public.products tp ON tp.tenant_id = oi.tenant_id AND tp.id = oi.product_id
    WHERE o.tenant_id = p_tenant AND o.deleted_at IS NULL AND o.status <> 'cancelled' AND o.placed_at >= v_from
    WINDOW w AS (PARTITION BY oi.order_id, coalesce(tp.is_transport_service, false))$r$);
SELECT app.p41_patch('app.ai_detect_anomalies(uuid,integer)'::regprocedure,
$f$  ), sales AS (
    SELECT l.product_id, sum(l.units) AS units, coalesce(sum(l.revenue), 0) AS revenue, sum(coalesce(f.amount, 0) * l.share) AS freight
    FROM lines l LEFT JOIN freight f ON f.order_id = l.order_id$f$,
$r$  ), split AS (
    SELECT f.order_id, f.amount,
      CASE WHEN bool_and(l.transport) THEN 0
           WHEN sum(l.revenue) FILTER (WHERE l.transport) > 0 THEN greatest(f.amount - sum(l.revenue) FILTER (WHERE l.transport), 0)
           ELSE f.amount END AS on_goods
    FROM freight f JOIN lines l ON l.order_id = f.order_id GROUP BY f.order_id, f.amount
  ), sales AS (
    SELECT l.product_id, sum(l.units) AS units, coalesce(sum(l.revenue), 0) AS revenue,
      sum(coalesce(CASE WHEN l.transport THEN f.amount - f.on_goods ELSE f.on_goods END, 0) * l.share) AS freight
    FROM lines l LEFT JOIN split f ON f.order_id = l.order_id$r$);

DROP FUNCTION app.p41_patch(regprocedure, text, text, integer);

-- ===========================================================================
-- Ownership, grants, assertions
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO ledger_writer;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.proname FROM pg_proc p
    WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN ('doc_goods_tax', 'product_tax_code_save', 'rpc_transport_default_set', 'rpc_order_transport_set')
  LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION ' || r.f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'ALTER FUNCTION ' || r.f || ' OWNER TO ledger_writer';
    IF r.proname <> 'doc_goods_tax' THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION ' || r.f || ' TO app_runtime';
    END IF;
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;

DO $$
BEGIN
  IF has_table_privilege('app_runtime', 'public.order_items', 'DELETE') OR has_any_column_privilege('app_runtime', 'public.order_items', 'UPDATE,INSERT') THEN
    RAISE EXCEPTION 'order lines are changed through the RPCs only';
  END IF;
  IF has_column_privilege('ledger_writer', 'public.tax_profiles', 'tenant_id', 'UPDATE') OR has_column_privilege('ledger_writer', 'public.tax_profiles', 'tax_regime', 'UPDATE') THEN
    RAISE EXCEPTION 'ledger_writer changes nothing but the config of a tax profile';
  END IF;
  IF (SELECT pg_get_userbyid(c.relowner) FROM pg_class c WHERE c.oid = 'public.v_sku_profitability'::regclass) <> 'ai_view_owner' THEN
    RAISE EXCEPTION 'v_sku_profitability changed owner';
  END IF;
  IF (SELECT pg_get_userbyid(p.proowner) FROM pg_proc p WHERE p.oid = 'app.doc_tax_lines(uuid,jsonb,jsonb,text,jsonb,boolean,boolean)'::regprocedure) <> 'ledger_writer' THEN
    RAISE EXCEPTION 'app.doc_tax_lines changed owner';
  END IF;
END $$;

RESET lock_timeout;
