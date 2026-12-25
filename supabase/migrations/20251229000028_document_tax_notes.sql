-- Tax on orders, quotations and POS bills.
--   1. order_items / quotation_items / invoice_items keep the tax code that was used, and orders / quotations keep the tax
--      engine's own supply type, so an invoice (and GSTR-1) no longer guesses it from the tax components.
--   2. document_tax_notes: why a line does not simply use its product's code.
--        fallback  the product's code has no rate, so the default rate was charged
--        override  an admin / operations manager picked another code, with a reason
--      Written only by the document RPCs, after app.doc_begin, so a replay never adds a second note. Append-only: "Mark as
--      checked" may set reviewed_by / reviewed_at once and nothing else.
--   3. app.rpc_order_tax_override changes the tax of one line of an order that has no issued invoice.
-- The browser sends a code, never a rate; the server prices the line and the database checks the rate against tax_profiles.

-- Busy tables are altered below: give up after 5 seconds (nothing is applied) instead of queueing live traffic behind this.
SET lock_timeout = '5s';

-- ===========================================================================
-- A. Tax code per line, supply type per document
-- ===========================================================================
ALTER TABLE public.order_items ADD COLUMN tax_code text
  CONSTRAINT order_items_tax_code_format CHECK (tax_code IS NULL OR tax_code ~ '^[A-Za-z0-9._ -]{1,40}$');
ALTER TABLE public.quotation_items ADD COLUMN tax_code text
  CONSTRAINT quotation_items_tax_code_format CHECK (tax_code IS NULL OR tax_code ~ '^[A-Za-z0-9._ -]{1,40}$');
ALTER TABLE public.invoice_items ADD COLUMN tax_code text
  CONSTRAINT invoice_items_tax_code_format CHECK (tax_code IS NULL OR tax_code ~ '^[A-Za-z0-9._ -]{1,40}$');
-- NULL = written before this migration (or a marketplace import): the invoice still derives it from the tax components.
ALTER TABLE public.orders ADD COLUMN supply_type text
  CONSTRAINT orders_supply_type_check CHECK (supply_type IN ('intra_state', 'inter_state', 'export', 'domestic', 'cross_border'));
ALTER TABLE public.quotations ADD COLUMN supply_type text
  CONSTRAINT quotations_supply_type_check CHECK (supply_type IN ('intra_state', 'inter_state', 'export', 'domestic', 'cross_border'));
GRANT SELECT (tax_code) ON public.quotation_items TO app_runtime;
GRANT SELECT (supply_type) ON public.quotations TO app_runtime;

-- ===========================================================================
-- B. document_tax_notes
-- ===========================================================================
CREATE TABLE public.document_tax_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  order_id uuid,
  quotation_id uuid,
  -- The line: (parent, line_no) is unique on both item tables, so the composite FKs below pin it to that document.
  line_no integer NOT NULL,
  product_id uuid,
  kind text NOT NULL,
  tax_code text NOT NULL,
  rate_used numeric(8, 4) NOT NULL,
  reason text,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  CONSTRAINT document_tax_notes_one_parent CHECK (num_nonnulls(order_id, quotation_id) = 1),
  CONSTRAINT document_tax_notes_kind_check CHECK (kind IN ('fallback', 'override')),
  CONSTRAINT document_tax_notes_tax_code_format CHECK (tax_code ~ '^[A-Za-z0-9._ -]{1,40}$'),
  CONSTRAINT document_tax_notes_rate_range CHECK (rate_used >= 0 AND rate_used <= 100),
  -- An override always says why; a fallback has nothing to say.
  CONSTRAINT document_tax_notes_reason_shape CHECK (
    CASE kind WHEN 'override' THEN reason IS NOT NULL AND char_length(btrim(reason)) BETWEEN 3 AND 300 ELSE reason IS NULL END),
  CONSTRAINT document_tax_notes_review_shape CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
  CONSTRAINT document_tax_notes_order_line_fkey FOREIGN KEY (tenant_id, order_id, line_no)
    REFERENCES public.order_items (tenant_id, order_id, line_no) ON DELETE CASCADE,
  -- Saving a quotation rewrites its lines: their notes go with them and are written again by the same call.
  CONSTRAINT document_tax_notes_quotation_line_fkey FOREIGN KEY (tenant_id, quotation_id, line_no)
    REFERENCES public.quotation_items (tenant_id, quotation_id, line_no) ON DELETE CASCADE,
  CONSTRAINT document_tax_notes_product_fkey FOREIGN KEY (tenant_id, product_id)
    REFERENCES public.products (tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX document_tax_notes_tenant_order_idx ON public.document_tax_notes (tenant_id, order_id, line_no) WHERE order_id IS NOT NULL;
-- The "Check tax" filter on Orders.
CREATE INDEX document_tax_notes_tenant_unchecked_idx ON public.document_tax_notes (tenant_id, order_id)
  WHERE order_id IS NOT NULL AND reviewed_at IS NULL;
CREATE INDEX document_tax_notes_tenant_product_idx ON public.document_tax_notes (tenant_id, product_id) WHERE product_id IS NOT NULL;
-- An order line falls back at most once (when it is created) and a quotation line has at most one note.
CREATE UNIQUE INDEX document_tax_notes_order_fallback_key ON public.document_tax_notes (tenant_id, order_id, line_no)
  WHERE order_id IS NOT NULL AND kind = 'fallback';
CREATE UNIQUE INDEX document_tax_notes_quotation_line_key ON public.document_tax_notes (tenant_id, quotation_id, line_no)
  WHERE quotation_id IS NOT NULL;

-- Everything but the review is fixed at insert, for every role. The reviewer and the time come from the session, not the statement.
CREATE FUNCTION app.tg_document_tax_notes_review()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_user uuid := app.current_app_user_id();
BEGIN
  IF to_jsonb(NEW) - ARRAY['reviewed_by', 'reviewed_at'] IS DISTINCT FROM to_jsonb(OLD) - ARRAY['reviewed_by', 'reviewed_at'] THEN
    RAISE EXCEPTION 'a tax note cannot be changed' USING ERRCODE = '42501', DETAIL = 'tax_note_immutable';
  END IF;
  IF OLD.reviewed_at IS NOT NULL THEN
    RAISE EXCEPTION 'this tax note was already checked' USING ERRCODE = '42501', DETAIL = 'tax_note_checked';
  END IF;
  IF v_user IS NOT NULL THEN
    NEW.reviewed_by := v_user;
    NEW.reviewed_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_document_tax_notes_review() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER document_tax_notes_05_guard BEFORE INSERT OR UPDATE ON public.document_tax_notes
FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard(
  'roles=tenant_admin|operations_manager', 'order_id=orders', 'quotation_id=quotations', 'product_id=products');
CREATE TRIGGER document_tax_notes_10_review BEFORE UPDATE ON public.document_tax_notes
FOR EACH ROW EXECUTE FUNCTION app.tg_document_tax_notes_review();

ALTER TABLE public.document_tax_notes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_tax_notes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.document_tax_notes FROM PUBLIC, anon, authenticated, service_role, app_runtime;
GRANT SELECT ON public.document_tax_notes TO app_runtime;
GRANT UPDATE (reviewed_by, reviewed_at) ON public.document_tax_notes TO app_runtime;
GRANT SELECT, INSERT ON public.document_tax_notes TO ledger_writer;
CREATE POLICY document_tax_notes_tenant_isolation ON public.document_tax_notes
  FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));
-- A sales rep sees the notes of the orders and quotations they can see. Warehouse staff see no money, so no tax either.
CREATE POLICY document_tax_notes_read_scope ON public.document_tax_notes AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer')
         OR ((SELECT app.current_role()) = 'sales_rep' AND (
               EXISTS (SELECT 1 FROM public.orders o
                       WHERE o.tenant_id = document_tax_notes.tenant_id AND o.id = document_tax_notes.order_id)
               OR EXISTS (SELECT 1 FROM public.quotations q
                          WHERE q.tenant_id = document_tax_notes.tenant_id AND q.id = document_tax_notes.quotation_id))));

-- ===========================================================================
-- C. Checks shared by every document RPC (ledger_writer internals)
-- ===========================================================================
-- The rate a tax profile gives a code: exact spelling first, then ignoring capitals and outer spaces (twin of lib/tax/engine.ts).
CREATE FUNCTION app.tax_code_rate(p_config jsonb, p_code text)
RETURNS numeric
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT r.value::numeric
  FROM jsonb_each_text(CASE WHEN jsonb_typeof(p_config->'rates') = 'object' THEN p_config->'rates' ELSE '{}'::jsonb END) r
  WHERE lower(pg_catalog.btrim(r.key)) = lower(pg_catalog.btrim(p_code))
  ORDER BY (r.key = p_code) DESC, r.key
  LIMIT 1;
$$;

-- No tax is charged on this document whatever the codes say: export, reverse charge, or an exempt wholesale buyer.
CREATE FUNCTION app.doc_untaxed(p_tenant uuid, p_doc jsonb, p_account uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT coalesce(p_doc->>'supply_type' = 'export', false)
      OR coalesce((p_doc->>'reverse_charge')::boolean, false)
      OR EXISTS (SELECT 1 FROM public.b2b_accounts a WHERE a.tenant_id = p_tenant AND a.id = p_account AND a.tax_exempt);
$$;

-- The tax engine's supply type, refused when it contradicts the GST components on the lines.
CREATE FUNCTION app.doc_supply_type(p_value text, p_regime text, p_lines jsonb)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_breakdown jsonb;
BEGIN
  IF p_value IS NULL THEN
    RETURN NULL;
  END IF;
  IF p_value NOT IN ('intra_state', 'inter_state', 'export', 'domestic', 'cross_border') THEN
    RAISE EXCEPTION 'invalid supply type' USING ERRCODE = '22023', DETAIL = 'supply_type';
  END IF;
  IF p_regime = 'IN_GST' THEN
    v_breakdown := app.doc_tax_breakdown(p_lines);
    IF (v_breakdown @> '[{"code": "IGST"}]' AND p_value <> 'inter_state')
       OR ((v_breakdown @> '[{"code": "CGST"}]' OR v_breakdown @> '[{"code": "SGST"}]') AND p_value <> 'intra_state') THEN
      RAISE EXCEPTION 'supply type does not match the tax' USING ERRCODE = 'OM047', DETAIL = 'supply_type';
    END IF;
  END IF;
  RETURN p_value;
END;
$$;

-- Adds `tax_code` and `tax_note` to lines already checked by app.doc_validate_lines. A line without a note must carry its
-- product's own code; a fallback must be the default rate for a code without one; an override needs a reason and the
-- configured rate of a configured code.
CREATE FUNCTION app.doc_tax_lines(p_tenant uuid, p_lines jsonb, p_src jsonb, p_regime text, p_config jsonb, p_untaxed boolean, p_allow_override boolean)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_out jsonb := '[]'::jsonb;
  v_uses_codes boolean := p_regime IN ('IN_GST', 'UK_VAT', 'EU_VAT', 'AE_VAT', 'GCC_VAT');
  v_row record;
  v_own text;
  v_code text;
  v_kind text;
  v_reason text;
  v_note jsonb;
  v_rate numeric;
BEGIN
  FOR v_row IN
    SELECT l.value AS line, s.value AS src
    FROM jsonb_array_elements(p_lines) WITH ORDINALITY l(value, n)
    JOIN jsonb_array_elements(p_src) WITH ORDINALITY s(value, n) ON s.n = l.n
    ORDER BY l.n
  LOOP
    v_own := NULL;
    v_note := NULL;
    v_rate := (v_row.line->>'tax_rate')::numeric;
    IF v_row.line->>'product_id' IS NOT NULL THEN
      SELECT nullif(pg_catalog.btrim(p.tax_code), '') INTO v_own
      FROM public.products p WHERE p.tenant_id = p_tenant AND p.id = (v_row.line->>'product_id')::uuid;
    END IF;
    v_code := nullif(pg_catalog.btrim(v_row.src->>'tax_code'), '');
    IF v_code !~ '^[A-Za-z0-9._ -]{1,40}$' THEN
      RAISE EXCEPTION 'invalid tax code' USING ERRCODE = '22023', DETAIL = 'tax_code';
    END IF;
    v_kind := v_row.src#>>'{tax_note,kind}';

    IF v_kind = 'override' THEN
      IF NOT p_allow_override THEN
        RAISE EXCEPTION 'tax cannot be changed here' USING ERRCODE = '42501', DETAIL = 'tax_override';
      END IF;
      v_reason := pg_catalog.btrim(v_row.src#>>'{tax_note,reason}');
      IF v_reason IS NULL OR pg_catalog.char_length(v_reason) NOT BETWEEN 3 AND 300 THEN
        RAISE EXCEPTION 'a tax change needs a reason' USING ERRCODE = '22023', DETAIL = 'tax_reason';
      END IF;
      IF v_code IS NULL OR NOT v_uses_codes OR app.tax_code_rate(p_config, v_code) IS NULL THEN
        RAISE EXCEPTION 'tax code has no rate' USING ERRCODE = '22023', DETAIL = 'tax_code';
      END IF;
      IF v_rate <> (CASE WHEN p_untaxed THEN 0 ELSE app.tax_code_rate(p_config, v_code) END) THEN
        RAISE EXCEPTION 'tax rate does not match the tax code' USING ERRCODE = 'OM047', DETAIL = 'tax_rate';
      END IF;
      v_note := jsonb_build_object('kind', 'override', 'reason', v_reason);
    ELSIF v_kind = 'fallback' THEN
      IF v_own IS NULL OR lower(v_code) IS DISTINCT FROM lower(v_own) OR NOT v_uses_codes OR p_untaxed
         OR app.tax_code_rate(p_config, v_own) IS NOT NULL
         OR v_rate IS DISTINCT FROM nullif(pg_catalog.btrim(p_config->>'default_rate'), '')::numeric THEN
        RAISE EXCEPTION 'line does not use the default rate' USING ERRCODE = 'OM047', DETAIL = 'tax_rate';
      END IF;
      v_note := jsonb_build_object('kind', 'fallback');
    ELSIF v_kind IS NOT NULL THEN
      RAISE EXCEPTION 'invalid tax note' USING ERRCODE = '22023', DETAIL = 'tax_note';
    ELSIF v_row.src ? 'tax_code' AND lower(v_code) IS DISTINCT FROM lower(v_own) THEN
      -- The product's code changed while this was priced, or a caller tried to swap it without a note.
      RAISE EXCEPTION 'tax code does not match the product' USING ERRCODE = 'OM047', DETAIL = 'tax_code';
    END IF;

    v_out := v_out || jsonb_build_array(v_row.line || jsonb_build_object('tax_code', coalesce(v_code, v_own), 'tax_note', v_note));
  END LOOP;
  RETURN v_out;
END;
$$;

-- Writes the notes of a document's lines. Only called behind app.doc_begin, in the transaction that writes the lines.
CREATE FUNCTION app.document_tax_notes_add(p_tenant uuid, p_order uuid, p_quotation uuid, p_lines jsonb)
RETURNS void
LANGUAGE sql
SET search_path = ''
AS $$
  INSERT INTO public.document_tax_notes (tenant_id, order_id, quotation_id, line_no, product_id, kind, tax_code, rate_used, reason, created_by)
  SELECT p_tenant, p_order, p_quotation, (l->>'line_no')::integer, nullif(l->>'product_id', '')::uuid, l#>>'{tax_note,kind}',
         l->>'tax_code', (l->>'tax_rate')::numeric, l#>>'{tax_note,reason}',
         coalesce((l#>>'{tax_note,created_by}')::uuid, app.current_app_user_id())
  FROM jsonb_array_elements(p_lines) l
  WHERE jsonb_typeof(l->'tax_note') = 'object';
$$;

-- A sales rep may keep the overrides a manager already saved on this quotation, never add, change or multiply one.
CREATE FUNCTION app.quote_tax_override_guard(p_tenant uuid, p_role text, p_quote uuid, p_lines jsonb)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
  IF p_role IN ('tenant_admin', 'operations_manager') THEN
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM (SELECT l->>'product_id' AS product_id, lower(l->>'tax_code') AS code, l#>>'{tax_note,reason}' AS reason, count(*) AS n
          FROM jsonb_array_elements(p_lines) l WHERE l#>>'{tax_note,kind}' = 'override' GROUP BY 1, 2, 3) w
    WHERE w.n > (SELECT count(*) FROM public.document_tax_notes d
                 WHERE d.tenant_id = p_tenant AND d.quotation_id = p_quote AND d.kind = 'override'
                   AND d.product_id::text IS NOT DISTINCT FROM w.product_id AND lower(d.tax_code) = w.code AND d.reason = w.reason)) THEN
    RAISE EXCEPTION 'only an admin or operations manager can change tax' USING ERRCODE = '42501', DETAIL = 'tax_override';
  END IF;
END;
$$;

-- Saving a quotation rewrites its notes. One that is kept as it was still names who made it, not who saved last.
CREATE FUNCTION app.quote_tax_note_authors(p_tenant uuid, p_quote uuid, p_lines jsonb)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(
           CASE WHEN d.created_by IS NULL THEN l.value
                ELSE jsonb_set(l.value, '{tax_note,created_by}', to_jsonb(d.created_by)) END ORDER BY l.n), '[]'::jsonb)
  FROM jsonb_array_elements(p_lines) WITH ORDINALITY l(value, n)
  LEFT JOIN LATERAL (
    SELECT x.created_by FROM public.document_tax_notes x
    WHERE x.tenant_id = p_tenant AND x.quotation_id = p_quote AND x.kind = l.value#>>'{tax_note,kind}'
      AND x.product_id::text IS NOT DISTINCT FROM l.value->>'product_id' AND lower(x.tax_code) = lower(l.value->>'tax_code')
      AND x.reason IS NOT DISTINCT FROM l.value#>>'{tax_note,reason}'
    ORDER BY (x.line_no = (l.value->>'line_no')::integer) DESC, x.line_no
    LIMIT 1) d ON true;
$$;

-- ===========================================================================
-- D. Wire them into the released RPCs
-- ===========================================================================
-- Same helper as migration 025: one exact fragment, or the migration fails. CREATE OR REPLACE keeps owner and grants.
CREATE FUNCTION app.p28_patch_function(p_fn regprocedure, p_find text, p_replace text)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_def text := pg_catalog.pg_get_functiondef(p_fn);
  v_hits integer := (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, p_find, ''))) / pg_catalog.length(p_find);
BEGIN
  IF v_hits <> 1 THEN
    RAISE EXCEPTION 'expected one match of "%" in %, found %', p_find, p_fn, v_hits;
  END IF;
  EXECUTE pg_catalog.replace(v_def, p_find, p_replace);
END;
$$;

DO $patch$
DECLARE
  f regprocedure;
BEGIN
  -- Every order (manual, POS, quote, marketplace) is written here; only lines with a `tax_note` get a note.
  f := 'app.order_insert(uuid, jsonb, jsonb)'::regprocedure;
  PERFORM app.p28_patch_function(f, 'tax_profile_id, tax_regime, prices_include_tax, place_of_supply,',
    'tax_profile_id, tax_regime, prices_include_tax, place_of_supply, supply_type,');
  PERFORM app.p28_patch_function(f, $q$nullif(p_h->>'place_of_supply', ''),$q$,
    $q$nullif(p_h->>'place_of_supply', ''), nullif(p_h->>'supply_type', ''),$q$);
  PERFORM app.p28_patch_function(f, 'taxable_value, tax_rate, tax_amount, tax_components, line_total',
    'taxable_value, tax_rate, tax_amount, tax_components, line_total, tax_code');
  PERFORM app.p28_patch_function(f, $q$(l->>'line_total')::numeric$q$, $q$(l->>'line_total')::numeric, nullif(l->>'tax_code', '')$q$);
  PERFORM app.p28_patch_function(f, 'RETURN v_id;', 'PERFORM app.document_tax_notes_add(p_tenant, v_id, NULL, p_lines); RETURN v_id;');

  f := 'app.invoice_from_order(uuid, uuid, text, text, text, date, text, numeric)'::regprocedure;
  PERFORM app.p28_patch_function(f, 'v_buyer, v_seller, v_o.place_of_supply, v_supply,',
    'v_buyer, v_seller, v_o.place_of_supply, coalesce(v_o.supply_type, v_supply),');
  PERFORM app.p28_patch_function(f, 'discount, taxable_value, tax_rate, tax_amount, tax_components, line_total',
    'discount, taxable_value, tax_rate, tax_amount, tax_components, line_total, tax_code');
  PERFORM app.p28_patch_function(f, 'i.tax_components, i.line_total', 'i.tax_components, i.line_total, i.tax_code');

  f := 'app.rpc_order_create(jsonb, text)'::regprocedure;
  PERFORM app.p28_patch_function(f, $q$v_totals := app.doc_check_totals(v_lines, p_order->'totals', v_currency);$q$,
    $q$v_lines := app.doc_tax_lines(v_tenant, v_lines, p_order->'lines', v_tp.tax_regime, v_tp.config, app.doc_untaxed(v_tenant, p_order, v_acct), true);
  v_totals := app.doc_check_totals(v_lines, p_order->'totals', v_currency);$q$);
  PERFORM app.p28_patch_function(f, $q$'place_of_supply', upper(nullif(p_order->>'place_of_supply', '')),$q$,
    $q$'place_of_supply', upper(nullif(p_order->>'place_of_supply', '')), 'supply_type', app.doc_supply_type(p_order->>'supply_type', v_tp.tax_regime, v_lines),$q$);

  -- POS shows tax, nobody changes it there.
  f := 'app.rpc_pos_checkout(jsonb, text)'::regprocedure;
  PERFORM app.p28_patch_function(f, $q$v_totals := app.doc_check_totals(v_lines, p_sale->'totals', v_currency);$q$,
    $q$v_lines := app.doc_tax_lines(v_tenant, v_lines, p_sale->'lines', v_tp.tax_regime, v_tp.config, app.doc_untaxed(v_tenant, p_sale, NULL), false);
  v_totals := app.doc_check_totals(v_lines, p_sale->'totals', v_currency);$q$);
  PERFORM app.p28_patch_function(f, $q$'place_of_supply', upper(nullif(p_sale->>'place_of_supply', '')),$q$,
    $q$'place_of_supply', upper(nullif(p_sale->>'place_of_supply', '')), 'supply_type', app.doc_supply_type(p_sale->>'supply_type', v_tp.tax_regime, v_lines),$q$);

  -- The guard reads the notes saved so far, so it runs before the old lines (and their notes) are replaced.
  f := 'app.rpc_quote_save(jsonb, text)'::regprocedure;
  PERFORM app.p28_patch_function(f, $q$v_totals := app.doc_check_totals(v_lines, p_quote->'totals', v_currency);$q$,
    $q$v_lines := app.doc_tax_lines(v_tenant, v_lines, p_quote->'lines', v_tp.tax_regime, v_tp.config, app.doc_untaxed(v_tenant, p_quote, v_acct), true);
  PERFORM app.quote_tax_override_guard(v_tenant, v_role, v_id, v_lines);
  v_lines := app.quote_tax_note_authors(v_tenant, v_id, v_lines);
  v_totals := app.doc_check_totals(v_lines, p_quote->'totals', v_currency);$q$);
  PERFORM app.p28_patch_function(f, $q$place_of_supply = upper(nullif(p_quote->>'place_of_supply', '')),$q$,
    $q$place_of_supply = upper(nullif(p_quote->>'place_of_supply', '')), supply_type = app.doc_supply_type(p_quote->>'supply_type', v_tp.tax_regime, v_lines),$q$);
  PERFORM app.p28_patch_function(f, 'buyer_unit_price, discount, taxable_value, tax_rate, tax_amount, tax_components, line_total)',
    'buyer_unit_price, discount, taxable_value, tax_rate, tax_amount, tax_components, line_total, tax_code)');
  PERFORM app.p28_patch_function(f, $q$(l->>'line_total')::numeric$q$, $q$(l->>'line_total')::numeric, nullif(l->>'tax_code', '')$q$);
  PERFORM app.p28_patch_function(f, 'PERFORM app.quote_apply_margin(v_tenant, v_id);',
    'PERFORM app.document_tax_notes_add(v_tenant, NULL, v_id, v_lines); PERFORM app.quote_apply_margin(v_tenant, v_id);');

  -- Conversion copies the quoted tax and its notes (with who made them); nothing is priced again.
  f := 'app.rpc_quote_convert(uuid, timestamptz, text, uuid, date, boolean, text, text)'::regprocedure;
  PERFORM app.p28_patch_function(f, $q$'tax_components', i.tax_components, 'line_total', i.line_total)$q$,
    $q$'tax_components', i.tax_components, 'line_total', i.line_total, 'tax_code', i.tax_code,
    'tax_note', (SELECT jsonb_build_object('kind', d.kind, 'reason', d.reason, 'created_by', d.created_by) FROM public.document_tax_notes d
                 WHERE d.tenant_id = i.tenant_id AND d.quotation_id = i.quotation_id AND d.line_no = i.line_no))$q$);
  PERFORM app.p28_patch_function(f, $q$'place_of_supply', v_q.place_of_supply,$q$,
    $q$'place_of_supply', v_q.place_of_supply, 'supply_type', v_q.supply_type,$q$);
END $patch$;
DROP FUNCTION app.p28_patch_function(regprocedure, text, text);

-- ===========================================================================
-- E. Change the tax of one order line
-- ===========================================================================
-- p_line: line_no, tax_code, reason, supply_type and the engine's taxable_value / tax_rate / tax_amount / tax_components /
-- line_total. Quantity, price and discount are read from the stored line; the other lines keep the tax they were sold with.
CREATE FUNCTION app.rpc_order_tax_override(p_order_id uuid, p_expected_updated_at timestamptz, p_line jsonb, p_idempotency_key text)
RETURNS TABLE (order_id uuid, order_number text, before jsonb, after jsonb, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_line_no integer := (p_line->>'line_no')::integer;
  v_request jsonb := jsonb_build_object('order_id', p_order_id, 'line_no', p_line->'line_no', 'tax_code', p_line->'tax_code', 'reason', p_line->'reason');
  v_prior jsonb;
  v_o public.orders;
  v_i public.order_items;
  v_tp record;
  v_src jsonb;
  v_lines jsonb;
  v_new jsonb;
  v_exempt boolean;
  v_supply text;
  v_sub numeric;
  v_tax numeric;
  v_grand numeric;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  v_prior := app.doc_begin(v_tenant, 'order_tax_override', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT p_order_id, v_prior->>'order_number', NULL::jsonb, NULL::jsonb, true;
    RETURN;
  END IF;

  -- The same row lock invoice issue takes: an invoice and a tax change can never pass each other.
  SELECT o.* INTO v_o FROM public.orders o
  WHERE o.tenant_id = v_tenant AND o.id = p_order_id AND o.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  IF p_expected_updated_at IS NULL
     OR pg_catalog.date_trunc('milliseconds', v_o.updated_at) <> pg_catalog.date_trunc('milliseconds', p_expected_updated_at) THEN
    RAISE EXCEPTION 'order changed since it was loaded' USING ERRCODE = 'OM041';
  END IF;
  IF EXISTS (SELECT 1 FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.source = 'erp'
               AND i.status <> 'void' AND i.invoice_type IN ('tax_invoice', 'delivery_challan')) THEN
    RAISE EXCEPTION 'an issued invoice is corrected with a credit note' USING ERRCODE = 'OM043', DETAIL = 'order_invoiced';
  END IF;
  IF v_o.source IN ('marketplace', 'pos') THEN
    RAISE EXCEPTION 'this order is invoiced by its channel' USING ERRCODE = 'OM043', DETAIL = 'channel_invoiced';
  END IF;
  -- The courier was told what to collect when the parcel was booked. Booking takes the same order lock, so neither can slip past.
  IF EXISTS (SELECT 1 FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.order_id = v_o.id AND s.status NOT IN ('cancelled', 'failed')) THEN
    RAISE EXCEPTION 'this order already has a shipment' USING ERRCODE = 'OM043', DETAIL = 'order_shipped';
  END IF;
  IF v_o.status IN ('cancelled', 'return_rto') THEN
    RAISE EXCEPTION 'order state does not allow a tax change' USING ERRCODE = 'OM043', DETAIL = 'order_state';
  END IF;
  SELECT i.* INTO v_i FROM public.order_items i
  WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id AND i.line_no = v_line_no FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order line not found' USING ERRCODE = 'OM002', DETAIL = 'line_no';
  END IF;
  SELECT tp.* INTO v_tp FROM app.doc_tax_profile(v_tenant, v_o.tax_profile_id) tp;
  IF v_tp.tax_regime IS DISTINCT FROM v_o.tax_regime THEN
    RAISE EXCEPTION 'the tax profile changed since the order' USING ERRCODE = '22023', DETAIL = 'tax_code';
  END IF;

  -- Checked as a custom line: its product may have been renamed, repriced or deleted since the sale.
  v_src := jsonb_build_array(jsonb_build_object(
    'description', v_i.name, 'uom', v_i.uom, 'hsn_sac', v_i.hsn_sac, 'quantity', v_i.quantity::text, 'unit_price', v_i.unit_price::text,
    'discount', v_i.discount::text, 'taxable_value', p_line->'taxable_value', 'tax_rate', p_line->'tax_rate', 'tax_amount', p_line->'tax_amount',
    'tax_components', p_line->'tax_components', 'line_total', p_line->'line_total', 'tax_code', p_line->'tax_code',
    'tax_note', jsonb_build_object('kind', 'override', 'reason', p_line->'reason')));
  v_supply := coalesce(v_o.supply_type, p_line->>'supply_type');
  -- An account that became exempt later does not make an order it was charged tax on exempt.
  v_exempt := v_o.tax_total = 0 AND app.doc_untaxed(v_tenant, '{}'::jsonb, v_o.b2b_account_id);
  v_lines := app.doc_tax_lines(v_tenant,
    app.doc_validate_lines(v_tenant, v_src, v_o.currency, v_o.prices_include_tax, false),
    v_src, v_tp.tax_regime, v_tp.config,
    v_exempt OR app.doc_untaxed(v_tenant, jsonb_build_object('supply_type', v_supply, 'reverse_charge', v_o.metadata->'reverse_charge'), NULL), true);
  v_new := v_lines->0;
  IF lower(v_new->>'tax_code') IS NOT DISTINCT FROM lower(v_i.tax_code) AND (v_new->>'tax_rate')::numeric = v_i.tax_rate THEN
    RAISE EXCEPTION 'the line already has this tax' USING ERRCODE = 'OM043', DETAIL = 'tax_unchanged';
  END IF;

  UPDATE public.order_items i SET
    tax_code = v_new->>'tax_code', taxable_value = (v_new->>'taxable_value')::numeric, tax_rate = (v_new->>'tax_rate')::numeric,
    tax_amount = (v_new->>'tax_amount')::numeric, tax_components = v_new->'tax_components', line_total = (v_new->>'line_total')::numeric
  WHERE i.tenant_id = v_tenant AND i.id = v_i.id;

  SELECT sum(i.taxable_value), sum(i.tax_amount),
         jsonb_agg(jsonb_build_object('taxable_value', i.taxable_value, 'tax_components', i.tax_components) ORDER BY i.line_no)
    INTO v_sub, v_tax, v_lines
  FROM public.order_items i WHERE i.tenant_id = v_tenant AND i.order_id = v_o.id;
  v_grand := v_sub + v_tax + v_o.shipping_total + v_o.rounding_adjustment;
  UPDATE public.orders o SET
    subtotal = v_sub, tax_total = v_tax, grand_total = v_grand,
    base_grand_total = CASE WHEN v_o.exchange_rate IS NULL THEN NULL
                            ELSE pg_catalog.round(v_grand * v_o.exchange_rate, app.currency_minor_units(v_o.base_currency)) END,
    supply_type = app.doc_supply_type(v_supply, v_o.tax_regime, v_lines)
  WHERE o.tenant_id = v_tenant AND o.id = v_o.id;

  PERFORM app.document_tax_notes_add(v_tenant, v_o.id, NULL,
    jsonb_build_array(v_new || jsonb_build_object('line_no', v_line_no, 'product_id', v_i.product_id)));
  PERFORM app.doc_commit(v_tenant, 'order_tax_override', p_idempotency_key, v_request, jsonb_build_object('order_number', v_o.order_number));
  RETURN QUERY SELECT v_o.id, v_o.order_number,
    jsonb_build_object('tax_code', coalesce(v_i.tax_code, ''), 'tax_rate', v_i.tax_rate::text, 'tax_total', v_o.tax_total::text, 'grand_total', v_o.grand_total::text),
    jsonb_build_object('tax_code', v_new->>'tax_code', 'tax_rate', v_new->>'tax_rate', 'tax_total', v_tax::text, 'grand_total', v_grand::text),
    false;
END;
$$;

-- ===========================================================================
-- F. Ownership, grants, assertions
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO ledger_writer;
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'tax_code_rate(jsonb, text)', 'doc_untaxed(uuid, jsonb, uuid)', 'doc_supply_type(text, text, jsonb)',
    'doc_tax_lines(uuid, jsonb, jsonb, text, jsonb, boolean, boolean)', 'document_tax_notes_add(uuid, uuid, uuid, jsonb)',
    'quote_tax_override_guard(uuid, text, uuid, jsonb)', 'quote_tax_note_authors(uuid, uuid, jsonb)', 'rpc_order_tax_override(uuid, timestamptz, jsonb, text)'] LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION app.' || f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'ALTER FUNCTION app.' || f || ' OWNER TO ledger_writer';
    IF f LIKE 'rpc\_%' THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION app.' || f || ' TO app_runtime';
    END IF;
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proname LIKE 'rpc\_%' AS rpc,
           has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
    FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'rpc_order_create', 'rpc_pos_checkout', 'rpc_quote_save', 'rpc_quote_convert', 'rpc_order_tax_override', 'order_insert',
      'invoice_from_order', 'doc_tax_lines', 'document_tax_notes_add', 'quote_tax_override_guard', 'quote_tax_note_authors')
  LOOP
    IF r.owner <> 'ledger_writer' OR r.runtime <> r.rpc OR r.prosecdef <> r.rpc OR r.anon THEN
      RAISE EXCEPTION '% has unexpected owner or grants', r.f;
    END IF;
  END LOOP;
  IF has_table_privilege('app_runtime', 'public.document_tax_notes', 'INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('ledger_writer', 'public.document_tax_notes', 'UPDATE,DELETE,TRUNCATE')
     OR has_any_column_privilege('ledger_writer', 'public.document_tax_notes', 'UPDATE')
     OR has_column_privilege('app_runtime', 'public.document_tax_notes', 'reason', 'UPDATE')
     OR has_column_privilege('app_runtime', 'public.document_tax_notes', 'rate_used', 'UPDATE') THEN
    RAISE EXCEPTION 'tax notes must stay append-only outside the review columns';
  END IF;
END $$;

RESET lock_timeout;
