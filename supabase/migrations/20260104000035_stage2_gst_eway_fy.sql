-- Stage 2, Step 1: GST filing completeness, e-way bill details, Indian financial-year prefixes.
--   A. Tax category per line (taxable / nil-rated / exempt / non-GST) for GSTR-1 table 8.
--   B. Series prefix and running number per ERP document for GSTR-1 table 13.
--   C. Marketplace invoices and credit notes keep verified line-level GST.
--   D. E-way bill transport details on invoices and delivery challans.
--   E. Financial year of each document series, with prefixes that take effect on 1 April.
--   F. Credit notes keep central and state tax equal.
-- CREATE OR REPLACE keeps the owner and the rights each existing function already has.
SET lock_timeout = '5s';

-- ===========================================================================
-- A. Tax category
-- ===========================================================================
ALTER TABLE public.invoice_items
  ADD COLUMN tax_category text,
  ADD CONSTRAINT invoice_items_tax_category_check CHECK (tax_category IS NULL OR tax_category = 'taxable'
    OR (tax_category IN ('nil_rated', 'exempt', 'non_gst') AND tax_rate = 0 AND tax_amount = 0));
COMMENT ON COLUMN public.invoice_items.tax_category IS
  'IN_GST documents only. Zero-rated exports and reverse charge stay taxable: they are not GSTR-1 table 8 supplies.';

-- The one rule for a line nobody classified. A 0% code may say what it is in tax_profiles.config.rate_categories
-- ({"MILK": "exempt"}); without that a 0% line is nil-rated, and exempt when the buyer account is tax-exempt.
CREATE FUNCTION app.gst_tax_category(p_rate numeric, p_supply text, p_reverse boolean, p_config jsonb, p_code text, p_exempt_account boolean)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_rate > 0 OR p_supply = 'export' OR coalesce(p_reverse, false) THEN 'taxable'
    ELSE coalesce(
      (SELECT c.value FROM jsonb_each_text(CASE WHEN jsonb_typeof(p_config->'rate_categories') = 'object' THEN p_config->'rate_categories' ELSE '{}'::jsonb END) c
       WHERE lower(pg_catalog.btrim(c.key)) = lower(pg_catalog.btrim(p_code)) AND c.value IN ('nil_rated', 'exempt', 'non_gst')
       ORDER BY (c.key = p_code) DESC, c.key LIMIT 1),
      CASE WHEN coalesce(p_exempt_account, false) THEN 'exempt' ELSE 'nil_rated' END) END;
$$;

CREATE FUNCTION app.tg_invoice_item_tax_category()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.tax_category IS NULL THEN
    SELECT app.gst_tax_category(NEW.tax_rate, i.supply_type, i.reverse_charge, tp.config, NEW.tax_code, a.tax_exempt) INTO NEW.tax_category
    FROM public.invoices i
    LEFT JOIN public.tax_profiles tp ON tp.tenant_id = i.tenant_id AND tp.id = i.tax_profile_id
    LEFT JOIN public.b2b_accounts a ON a.tenant_id = i.tenant_id AND a.id = i.b2b_account_id
    WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.invoice_id AND i.tax_regime = 'IN_GST';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invoice_items_10_tax_category BEFORE INSERT ON public.invoice_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_invoice_item_tax_category();

UPDATE public.invoice_items ii
SET tax_category = app.gst_tax_category(ii.tax_rate, i.supply_type, i.reverse_charge, tp.config, ii.tax_code, a.tax_exempt)
FROM public.invoices i
LEFT JOIN public.tax_profiles tp ON tp.tenant_id = i.tenant_id AND tp.id = i.tax_profile_id
LEFT JOIN public.b2b_accounts a ON a.tenant_id = i.tenant_id AND a.id = i.b2b_account_id
WHERE i.tenant_id = ii.tenant_id AND i.id = ii.invoice_id AND i.tax_regime = 'IN_GST';

-- ===========================================================================
-- B. Series prefix + running number (GSTR-1 table 13)
-- ===========================================================================
ALTER TABLE public.invoices
  ADD COLUMN series_prefix text,
  ADD COLUMN series_number bigint,
  ADD CONSTRAINT invoices_series_stamp CHECK ((series_prefix IS NULL) = (series_number IS NULL) AND (series_prefix IS NULL OR source = 'erp'));
ALTER TABLE public.credit_notes
  ADD COLUMN series_prefix text,
  ADD COLUMN series_number bigint,
  ADD CONSTRAINT credit_notes_series_stamp CHECK ((series_prefix IS NULL) = (series_number IS NULL) AND (series_prefix IS NULL OR source = 'erp'));

-- "INV/26-27/000012" -> prefix and 12. A prefix may end in digits, so the series' own prefix is tried first.
CREATE FUNCTION app.doc_split_number(p_number text, p_prefix text)
RETURNS TABLE (prefix text, n bigint)
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT x.p, pg_catalog.substr(p_number, pg_catalog.char_length(x.p) + 1)::bigint
  FROM (SELECT CASE WHEN pg_catalog.starts_with(p_number, p_prefix)
                      AND pg_catalog.substr(p_number, pg_catalog.char_length(p_prefix) + 1) ~ '^[0-9]{1,18}$' THEN p_prefix
                    ELSE pg_catalog.regexp_replace(p_number, '[0-9]{1,18}$', '') END AS p) x
  WHERE pg_catalog.substr(p_number, pg_catalog.char_length(x.p) + 1) ~ '^[0-9]{1,18}$';
$$;

-- doc_next_number has just updated the series row in this transaction, so its prefix is the one in the number.
CREATE FUNCTION app.tg_document_series_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_new jsonb := to_jsonb(NEW);
  v_key text := CASE WHEN TG_TABLE_NAME = 'credit_notes' THEN 'credit_note' ELSE v_new->>'series_key' END;
BEGIN
  IF NEW.source = 'erp' AND NEW.series_prefix IS NULL THEN
    SELECT d.prefix, d.n INTO NEW.series_prefix, NEW.series_number
    FROM app.doc_split_number(coalesce(v_new->>'invoice_number', v_new->>'credit_number'),
           (SELECT s.prefix FROM public.invoice_number_series s WHERE s.tenant_id = NEW.tenant_id AND s.series_key = v_key)) d;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER invoices_10_series_stamp BEFORE INSERT ON public.invoices FOR EACH ROW EXECUTE FUNCTION app.tg_document_series_stamp();
CREATE TRIGGER credit_notes_10_series_stamp BEFORE INSERT ON public.credit_notes FOR EACH ROW EXECUTE FUNCTION app.tg_document_series_stamp();

-- The history must not look edited: updated_at stays.
ALTER TABLE public.invoices DISABLE TRIGGER invoices_updated_at;
ALTER TABLE public.credit_notes DISABLE TRIGGER credit_notes_updated_at;
UPDATE public.invoices i SET series_prefix = d.prefix, series_number = d.n
FROM public.invoices x
LEFT JOIN public.invoice_number_series s ON s.tenant_id = x.tenant_id AND s.series_key = x.series_key
CROSS JOIN LATERAL app.doc_split_number(x.invoice_number, s.prefix) d
WHERE x.id = i.id AND i.source = 'erp';
UPDATE public.credit_notes c SET series_prefix = d.prefix, series_number = d.n
FROM public.credit_notes x
LEFT JOIN public.invoice_number_series s ON s.tenant_id = x.tenant_id AND s.series_key = 'credit_note'
CROSS JOIN LATERAL app.doc_split_number(x.credit_number, s.prefix) d
WHERE x.id = c.id AND c.source = 'erp';
ALTER TABLE public.invoices ENABLE TRIGGER invoices_updated_at;
ALTER TABLE public.credit_notes ENABLE TRIGGER credit_notes_updated_at;

-- ===========================================================================
-- C. Marketplace line-level tax
-- ===========================================================================
-- none = the channel sent no lines; verified = every line adds up; rejected = lines were sent but do not add up (the
-- document and its PDF are kept, the lines are not, and it stays out of GSTR-1). NULL on ERP documents.
ALTER TABLE public.invoices
  ADD COLUMN tax_lines_status text,
  ADD COLUMN tax_lines_error text,
  ADD CONSTRAINT invoices_tax_lines_check CHECK (
    (tax_lines_status IS NULL OR (source = 'marketplace' AND tax_lines_status IN ('none', 'verified', 'rejected')))
    AND (tax_lines_error IS NULL OR (tax_lines_status = 'rejected' AND pg_catalog.char_length(tax_lines_error) <= 60)));
ALTER TABLE public.credit_notes
  ADD COLUMN tax_lines_status text,
  ADD COLUMN tax_lines_error text,
  ADD COLUMN tax_regime text,
  ADD COLUMN supply_type text,
  ADD COLUMN place_of_supply text,
  ADD COLUMN buyer_name text,
  ADD COLUMN buyer_tax_id text,
  ADD CONSTRAINT credit_notes_tax_lines_check CHECK (
    (tax_lines_status IS NULL OR (source = 'marketplace' AND tax_lines_status IN ('none', 'verified', 'rejected')))
    AND (tax_lines_error IS NULL OR (tax_lines_status = 'rejected' AND pg_catalog.char_length(tax_lines_error) <= 60))),
  ADD CONSTRAINT credit_notes_own_tax_check CHECK (
    (supply_type IS NULL OR supply_type IN ('intra_state', 'inter_state', 'export'))
    AND (place_of_supply IS NULL OR place_of_supply ~ '^[0-9]{2}$')
    AND (tax_regime IS NULL OR tax_regime = 'IN_GST')
    AND pg_catalog.char_length(coalesce(buyer_name, '')) <= 200 AND pg_catalog.char_length(coalesce(buyer_tax_id, '')) <= 40);
COMMENT ON COLUMN public.credit_notes.supply_type IS
  'Own tax details of marketplace notes, whose invoice may be unknown. ERP notes leave these empty and follow their invoice.';
UPDATE public.invoices SET tax_lines_status = 'none' WHERE source = 'marketplace';
UPDATE public.credit_notes SET tax_lines_status = 'none' WHERE source = 'marketplace';

-- A marketplace note can arrive before its invoice, or against one without lines: it then describes its lines itself.
ALTER TABLE public.credit_note_items
  ALTER COLUMN invoice_item_id DROP NOT NULL,
  ADD COLUMN line_no integer,
  ADD COLUMN description text,
  ADD COLUMN sku text,
  ADD COLUMN hsn_sac text,
  ADD COLUMN uom text,
  ADD COLUMN tax_rate numeric(7, 4),
  ADD COLUMN tax_category text,
  ADD CONSTRAINT credit_note_items_own_line CHECK (invoice_item_id IS NOT NULL
    OR (description IS NOT NULL AND uom IS NOT NULL AND tax_rate IS NOT NULL AND tax_category IS NOT NULL)),
  ADD CONSTRAINT credit_note_items_text_check CHECK (
    (description IS NULL OR pg_catalog.char_length(description) BETWEEN 1 AND 300) AND (sku IS NULL OR pg_catalog.char_length(sku) <= 120)
    AND (hsn_sac IS NULL OR hsn_sac ~ '^[0-9]{2,8}$') AND (uom IS NULL OR uom ~ '^[a-z]{1,10}$')
    AND (tax_rate IS NULL OR tax_rate BETWEEN 0 AND 100)),
  ADD CONSTRAINT credit_note_items_tax_category_check CHECK (tax_category IS NULL OR tax_category = 'taxable'
    OR (tax_category IN ('nil_rated', 'exempt', 'non_gst') AND tax_rate = 0 AND tax_amount = 0));

CREATE TRIGGER invoices_05_guard BEFORE INSERT OR UPDATE ON public.invoices FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('order_id=orders');
CREATE TRIGGER invoice_items_05_guard BEFORE INSERT OR UPDATE ON public.invoice_items FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('invoice_id=invoices');
CREATE TRIGGER credit_notes_05_guard BEFORE INSERT OR UPDATE ON public.credit_notes FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('invoice_id=invoices');
CREATE TRIGGER credit_note_items_05_guard BEFORE INSERT OR UPDATE ON public.credit_note_items
  FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard('credit_note_id=credit_notes', 'invoice_item_id=invoice_items');

-- Checks the tax block and lines of one marketplace document and returns them in the shape of invoice_items.
-- Anything that does not add up raises 22023 / OM047 with the reason in DETAIL.
CREATE FUNCTION app.marketplace_tax_lines(p_tax jsonb, p_lines jsonb, p_currency text)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_supply text := p_tax->>'supply_type';
  v_pos text := nullif(pg_catalog.btrim(p_tax->>'place_of_supply'), '');
  v_gstin text := nullif(upper(pg_catalog.btrim(p_tax->>'buyer_gstin')), '');
  v_seller_gstin text := nullif(upper(pg_catalog.btrim(p_tax->>'seller_gstin')), '');
  v_seller_state text;
  v_unit numeric := pg_catalog.power(10::numeric, -app.currency_minor_units(p_currency));
  v_line jsonb;
  v_out jsonb := '[]'::jsonb;
  v_no integer := 0;
  v_qty numeric; v_price numeric; v_disc numeric; v_taxable numeric; v_rate numeric; v_total numeric;
  v_cgst numeric; v_sgst numeric; v_igst numeric; v_tax numeric;
  v_category text; v_hsn text; v_name text; v_uom text;
  v_sub numeric := 0; v_tax_total numeric := 0;
  v_gstin_re constant text := '^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]Z[0-9A-Z]$';
BEGIN
  IF jsonb_typeof(p_tax) IS DISTINCT FROM 'object' OR p_tax->>'regime' IS DISTINCT FROM 'IN_GST' THEN
    RAISE EXCEPTION 'unsupported tax regime' USING ERRCODE = '22023', DETAIL = 'tax_regime';
  END IF;
  IF v_supply IS NULL OR v_supply NOT IN ('intra_state', 'inter_state', 'export') THEN
    RAISE EXCEPTION 'invalid supply type' USING ERRCODE = '22023', DETAIL = 'supply_type';
  END IF;
  IF (v_supply = 'export' AND v_pos IS NOT NULL AND v_pos <> '96')
     OR (v_supply <> 'export' AND coalesce(v_pos, '') !~ '^(0[1-9]|1[0-9]|2[0-46-9]|3[0-8]|97)$') THEN
    RAISE EXCEPTION 'invalid place of supply' USING ERRCODE = '22023', DETAIL = 'place_of_supply';
  END IF;
  IF v_gstin !~ v_gstin_re THEN
    RAISE EXCEPTION 'invalid buyer GSTIN' USING ERRCODE = '22023', DETAIL = 'buyer_gstin';
  END IF;
  IF v_seller_gstin !~ v_gstin_re THEN
    RAISE EXCEPTION 'invalid seller GSTIN' USING ERRCODE = '22023', DETAIL = 'seller_gstin';
  END IF;
  v_seller_state := coalesce(pg_catalog.left(v_seller_gstin, 2), nullif(p_tax->>'seller_state', ''));
  -- Same state = CGST + SGST, another state = IGST: a document that says otherwise is not verified.
  IF v_supply <> 'export' AND v_seller_state IS NOT NULL AND (v_seller_state = v_pos) IS DISTINCT FROM (v_supply = 'intra_state') THEN
    RAISE EXCEPTION 'supply type does not match the states' USING ERRCODE = '22023', DETAIL = 'supply_type';
  END IF;
  IF jsonb_typeof(p_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'between 1 and 200 lines required' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    v_no := v_no + 1;
    v_qty := app.json_decimal(v_line->'quantity', 'quantity');
    v_price := app.json_decimal(v_line->'unit_price', 'unit_price');
    v_disc := coalesce(app.json_decimal_opt(v_line->'discount', 'discount'), 0);
    v_taxable := app.assert_money(app.json_decimal(v_line->'taxable_value', 'taxable_value'), p_currency, 'taxable_value');
    v_rate := app.json_decimal(v_line->'tax_rate', 'tax_rate');
    v_cgst := app.assert_money(coalesce(app.json_decimal_opt(v_line->'cgst_amount', 'cgst_amount'), 0), p_currency, 'cgst_amount');
    v_sgst := app.assert_money(coalesce(app.json_decimal_opt(v_line->'sgst_amount', 'sgst_amount'), 0), p_currency, 'sgst_amount');
    v_igst := app.assert_money(coalesce(app.json_decimal_opt(v_line->'igst_amount', 'igst_amount'), 0), p_currency, 'igst_amount');
    v_total := app.assert_money(app.json_decimal(v_line->'line_total', 'line_total'), p_currency, 'line_total');
    v_tax := v_cgst + v_sgst + v_igst;
    v_hsn := nullif(pg_catalog.btrim(v_line->>'hsn_sac'), '');
    v_name := pg_catalog.left(coalesce(nullif(pg_catalog.btrim(v_line->>'description'), ''), nullif(v_line->>'external_sku', ''), 'Item ' || v_no), 300);
    v_uom := coalesce(nullif(lower(v_line->>'uom'), ''), 'ea');
    v_category := coalesce(nullif(v_line->>'tax_category', ''), CASE WHEN v_rate > 0 OR v_supply = 'export' THEN 'taxable' ELSE 'nil_rated' END);
    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'quantity must be positive' USING ERRCODE = '22023', DETAIL = 'quantity';
    END IF;
    IF v_rate > 100 OR v_rate <> pg_catalog.round(v_rate, 3) THEN
      RAISE EXCEPTION 'tax rate out of range' USING ERRCODE = '22023', DETAIL = 'tax_rate';
    END IF;
    IF v_hsn !~ '^[0-9]{2,8}$' THEN
      RAISE EXCEPTION 'invalid hsn/sac' USING ERRCODE = '22023', DETAIL = 'hsn_sac';
    END IF;
    IF v_uom !~ '^[a-z]{1,10}$' THEN
      RAISE EXCEPTION 'invalid uom' USING ERRCODE = '22023', DETAIL = 'uom';
    END IF;
    IF v_category NOT IN ('taxable', 'nil_rated', 'exempt', 'non_gst') OR (v_category <> 'taxable' AND v_rate <> 0)
       OR (v_category = 'taxable' AND v_rate = 0 AND v_supply <> 'export') OR (v_category <> 'taxable' AND v_supply = 'export') THEN
      RAISE EXCEPTION 'tax category does not match the rate' USING ERRCODE = '22023', DETAIL = 'tax_category';
    END IF;
    IF (v_supply = 'intra_state' AND (v_igst <> 0 OR v_cgst <> v_sgst)) OR (v_supply <> 'intra_state' AND (v_cgst <> 0 OR v_sgst <> 0)) THEN
      RAISE EXCEPTION 'tax split does not match the supply type' USING ERRCODE = 'OM047', DETAIL = 'tax_split';
    END IF;
    -- Channels round per unit or per line; an export may be zero-rated under a bond.
    IF NOT (v_supply = 'export' AND v_tax = 0)
       AND pg_catalog.abs(v_tax - v_taxable * v_rate / 100) > v_unit * (2 + pg_catalog.ceil(v_qty)) THEN
      RAISE EXCEPTION 'tax does not match the rate' USING ERRCODE = 'OM047', DETAIL = 'tax_amount';
    END IF;
    IF v_total <> v_taxable + v_tax THEN
      RAISE EXCEPTION 'line total mismatch' USING ERRCODE = 'OM047', DETAIL = 'line_total';
    END IF;
    v_sub := v_sub + v_taxable;
    v_tax_total := v_tax_total + v_tax;
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'line_no', v_no, 'external_line_id', nullif(v_line->>'external_line_id', ''), 'sku', pg_catalog.left(nullif(v_line->>'external_sku', ''), 120),
      'description', v_name, 'hsn_sac', v_hsn, 'uom', v_uom, 'quantity', v_qty, 'unit_price', v_price, 'discount', v_disc,
      'taxable_value', v_taxable, 'tax_rate', v_rate, 'tax_amount', v_tax, 'line_total', v_total, 'tax_category', v_category,
      'tax_components', CASE WHEN v_tax = 0 THEN '[]'::jsonb
        WHEN v_supply = 'intra_state' THEN jsonb_build_array(
          jsonb_build_object('code', 'CGST', 'rate', pg_catalog.trim_scale(v_rate / 2), 'amount', v_cgst),
          jsonb_build_object('code', 'SGST', 'rate', pg_catalog.trim_scale(v_rate / 2), 'amount', v_sgst))
        ELSE jsonb_build_array(jsonb_build_object('code', 'IGST', 'rate', v_rate, 'amount', v_igst)) END));
  END LOOP;

  RETURN jsonb_build_object('supply_type', v_supply, 'place_of_supply', CASE WHEN v_supply <> 'export' THEN v_pos END,
    'buyer', jsonb_strip_nulls(jsonb_build_object('name', pg_catalog.left(nullif(pg_catalog.btrim(p_tax->>'buyer_name'), ''), 200), 'tax_id', v_gstin)),
    'seller', jsonb_strip_nulls(jsonb_build_object('tax_id', v_seller_gstin, 'home_region', v_seller_state)),
    'lines', v_out, 'subtotal', v_sub, 'tax_total', v_tax_total);
END;
$$;

-- 018 function. Changed: verified line-level tax (p_d.tax, p_d.lines) is stored with the document; a header-only document
-- fetched earlier gets its lines on the next fetch when the totals agree.
CREATE OR REPLACE FUNCTION app.marketplace_document_ingest(p_tenant uuid, p_connection uuid, p_channel text, p_order uuid, p_d jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_kind text := p_d->>'kind';
  v_ext text := pg_catalog.btrim(p_d->>'external_id');
  v_number text := pg_catalog.btrim(coalesce(p_d->>'number', p_d->>'external_id'));
  v_currency text := upper(p_d->>'currency');
  v_path text := nullif(p_d->>'storage_path', '');
  v_sub numeric; v_tax numeric; v_grand numeric;
  v_order uuid := p_order;
  v_invoice uuid;
  v_base text := app.tenant_base_currency(p_tenant);
  v_rate numeric;
  v_minor integer := app.currency_minor_units(app.tenant_base_currency(p_tenant));
  v_issued timestamptz;
  v_inserted boolean;
  v_norm jsonb;
  v_status text := 'none';
  v_error text;
  v_doc record;
  v_line jsonb;
  v_ref record;
BEGIN
  IF v_kind IS NULL OR v_kind NOT IN ('invoice', 'credit_note') THEN
    RAISE EXCEPTION 'invalid document kind' USING ERRCODE = '22023', DETAIL = 'kind';
  END IF;
  IF v_ext IS NULL OR v_ext !~ '^[[:print:]]{1,120}$' OR v_number !~ '^[[:print:]]{1,60}$' THEN
    RAISE EXCEPTION 'invalid document id' USING ERRCODE = '22023', DETAIL = 'external_id';
  END IF;
  -- The storage path is produced by the worker as <tenant>/<connection>/<kind>/<file>.pdf.
  IF v_path IS NOT NULL AND (v_path NOT LIKE p_tenant::text || '/' || p_connection::text || '/%'
                             OR v_path ~ '\.\.' OR v_path !~ '\.pdf$' OR pg_catalog.char_length(v_path) > 300) THEN
    RAISE EXCEPTION 'invalid storage path' USING ERRCODE = '22023', DETAIL = 'storage_path';
  END IF;
  v_sub := app.json_decimal_opt(p_d->'subtotal', 'subtotal');
  v_tax := app.json_decimal_opt(p_d->'tax_total', 'tax_total');
  v_grand := app.json_decimal_opt(p_d->'grand_total', 'grand_total');
  v_issued := coalesce(nullif(p_d->>'issued_at', '')::timestamptz, pg_catalog.now());
  IF v_order IS NULL AND nullif(p_d->>'external_order_id', '') IS NOT NULL THEN
    SELECT o.id INTO v_order FROM public.orders o
    WHERE o.tenant_id = p_tenant AND o.channel = p_channel AND o.external_order_id = p_d->>'external_order_id';
  END IF;
  IF v_kind = 'credit_note' THEN
    SELECT i.id INTO v_invoice FROM public.invoices i
    WHERE i.tenant_id = p_tenant AND i.source = 'marketplace' AND i.channel_connection_id = p_connection
      AND i.external_invoice_id = p_d->>'invoice_external_id';
  END IF;

  -- Lines that do not add up never block the document itself: it is kept without them and marked, so GSTR-1 leaves it out.
  IF jsonb_typeof(p_d->'lines') = 'array' AND jsonb_array_length(p_d->'lines') > 0 THEN
    BEGIN
      v_norm := app.marketplace_tax_lines(p_d->'tax', p_d->'lines', v_currency);
      IF coalesce(v_sub, (v_norm->>'subtotal')::numeric) <> (v_norm->>'subtotal')::numeric
         OR coalesce(v_tax, (v_norm->>'tax_total')::numeric) <> (v_norm->>'tax_total')::numeric
         OR pg_catalog.abs(coalesce(v_grand, (v_norm->>'subtotal')::numeric + (v_norm->>'tax_total')::numeric)
                           - (v_norm->>'subtotal')::numeric - (v_norm->>'tax_total')::numeric) >= 1 THEN
        RAISE EXCEPTION 'lines do not add up to the document' USING ERRCODE = 'OM047', DETAIL = 'document_total';
      END IF;
      IF v_invoice IS NOT NULL AND EXISTS (
           SELECT 1 FROM public.invoices i WHERE i.tenant_id = p_tenant AND i.id = v_invoice AND i.tax_lines_status = 'verified'
             AND (i.supply_type IS DISTINCT FROM v_norm->>'supply_type' OR i.place_of_supply IS DISTINCT FROM v_norm->>'place_of_supply'
                  OR i.currency::text IS DISTINCT FROM v_currency OR i.subtotal < (v_norm->>'subtotal')::numeric)) THEN
        RAISE EXCEPTION 'credit note does not match its invoice' USING ERRCODE = 'OM047', DETAIL = 'against_invoice';
      END IF;
      v_status := 'verified';
      v_sub := (v_norm->>'subtotal')::numeric;
      v_tax := (v_norm->>'tax_total')::numeric;
      v_grand := coalesce(v_grand, v_sub + v_tax);
    EXCEPTION WHEN SQLSTATE '22023' OR SQLSTATE 'OM047' THEN
      GET STACKED DIAGNOSTICS v_error = PG_EXCEPTION_DETAIL;
      v_status := 'rejected';
      v_norm := NULL;
    END;
  END IF;

  -- Channels that send a PDF but no amounts (sandbox, PDF-only feeds): copy them from the linked
  -- order (invoice) or marketplace invoice (credit note = full credit).
  IF v_sub IS NULL AND v_tax IS NULL AND v_grand IS NULL THEN
    IF v_kind = 'invoice' AND v_order IS NOT NULL THEN
      SELECT o.subtotal, o.tax_total, o.grand_total, coalesce(v_currency, o.currency::text)
        INTO v_sub, v_tax, v_grand, v_currency
      FROM public.orders o WHERE o.tenant_id = p_tenant AND o.id = v_order;
    ELSIF v_kind = 'credit_note' AND v_invoice IS NOT NULL THEN
      SELECT i.subtotal, i.tax_total, i.grand_total, coalesce(v_currency, i.currency::text)
        INTO v_sub, v_tax, v_grand, v_currency
      FROM public.invoices i WHERE i.tenant_id = p_tenant AND i.id = v_invoice;
    END IF;
  END IF;
  v_sub := coalesce(v_sub, 0);
  v_tax := coalesce(v_tax, 0);
  v_grand := coalesce(v_grand, v_sub + v_tax);
  IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'invalid currency' USING ERRCODE = '22023', DETAIL = 'currency';
  END IF;
  BEGIN
    v_rate := app.fx_rate(p_tenant, v_currency, v_base);
  EXCEPTION WHEN SQLSTATE 'OM045' THEN
    v_rate := NULL;
  END;

  IF v_kind = 'invoice' THEN
    INSERT INTO public.invoices (
      tenant_id, order_id, invoice_number, invoice_type, status, source, channel, channel_connection_id,
      external_invoice_id, currency, base_currency, exchange_rate, subtotal, tax_total, grand_total,
      base_subtotal, base_tax_total, base_grand_total, pdf_storage_path, issued_at, tax_lines_status
    ) VALUES (
      p_tenant, v_order, v_number, 'tax_invoice', 'issued', 'marketplace', p_channel, p_connection,
      v_ext, v_currency, v_base, v_rate, v_sub, v_tax, v_grand,
      CASE WHEN v_rate IS NOT NULL THEN pg_catalog.round(v_sub * v_rate, v_minor) END,
      CASE WHEN v_rate IS NOT NULL THEN pg_catalog.round(v_tax * v_rate, v_minor) END,
      CASE WHEN v_rate IS NOT NULL THEN pg_catalog.round(v_grand * v_rate, v_minor) END,
      v_path, v_issued, 'none'
    )
    ON CONFLICT (tenant_id, channel_connection_id, external_invoice_id) WHERE source = 'marketplace'
    DO UPDATE SET pdf_storage_path = coalesce(EXCLUDED.pdf_storage_path, public.invoices.pdf_storage_path),
                  order_id = coalesce(public.invoices.order_id, EXCLUDED.order_id)
    RETURNING id, order_id, tax_lines_status, subtotal, tax_total, currency::text AS currency, (xmax = 0) AS inserted INTO v_doc;
  ELSE
    INSERT INTO public.credit_notes (
      tenant_id, invoice_id, order_id, credit_number, amount, reason, status, source, channel_connection_id, external_id,
      currency, subtotal, tax_total, base_currency, exchange_rate, base_amount, pdf_storage_path, issued_at, tax_lines_status
    ) VALUES (
      p_tenant, v_invoice, v_order, v_number, v_grand, pg_catalog.left(nullif(p_d->>'reason', ''), 300), 'issued',
      'marketplace', p_connection, v_ext, v_currency, v_sub, v_tax, v_base, v_rate,
      CASE WHEN v_rate IS NOT NULL THEN pg_catalog.round(v_grand * v_rate, v_minor) END, v_path, v_issued, 'none'
    )
    ON CONFLICT (tenant_id, channel_connection_id, external_id) WHERE source = 'marketplace'
    DO UPDATE SET pdf_storage_path = coalesce(EXCLUDED.pdf_storage_path, public.credit_notes.pdf_storage_path),
                  invoice_id = coalesce(public.credit_notes.invoice_id, EXCLUDED.invoice_id)
    RETURNING id, order_id, tax_lines_status, subtotal, tax_total, currency::text AS currency, (xmax = 0) AS inserted INTO v_doc;
  END IF;
  v_inserted := v_doc.inserted;

  -- The row is locked by the upsert. Verified lines are never replaced.
  IF v_status = 'none' OR v_doc.tax_lines_status = 'verified' THEN
    RETURN v_inserted;
  END IF;
  IF v_status = 'verified' AND (v_doc.subtotal <> v_sub OR v_doc.tax_total <> v_tax OR v_doc.currency <> v_currency) THEN
    v_status := 'rejected';
    v_error := 'stored_total';
  END IF;
  IF v_status = 'rejected' THEN
    v_error := pg_catalog.left(coalesce(nullif(v_error, ''), 'lines'), 60);
    IF v_kind = 'invoice' THEN
      UPDATE public.invoices i SET tax_lines_status = 'rejected', tax_lines_error = v_error WHERE i.tenant_id = p_tenant AND i.id = v_doc.id;
    ELSE
      UPDATE public.credit_notes c SET tax_lines_status = 'rejected', tax_lines_error = v_error WHERE c.tenant_id = p_tenant AND c.id = v_doc.id;
    END IF;
    RETURN v_inserted;
  END IF;

  IF v_kind = 'invoice' THEN
    UPDATE public.invoices i SET tax_lines_status = 'verified', tax_lines_error = NULL, tax_regime = 'IN_GST',
      supply_type = v_norm->>'supply_type', place_of_supply = v_norm->>'place_of_supply', buyer = v_norm->'buyer', seller = v_norm->'seller',
      prices_include_tax = true, tax_breakdown = app.doc_tax_breakdown(v_norm->'lines')
    WHERE i.tenant_id = p_tenant AND i.id = v_doc.id;
    INSERT INTO public.invoice_items (
      tenant_id, invoice_id, line_no, order_item_id, product_id, sku, description, hsn_sac, uom, quantity, unit_price,
      discount, taxable_value, tax_rate, tax_amount, tax_components, line_total, tax_category
    )
    SELECT p_tenant, v_doc.id, (l->>'line_no')::integer, oi.id, oi.product_id, l->>'sku', l->>'description', l->>'hsn_sac', l->>'uom',
           (l->>'quantity')::numeric, (l->>'unit_price')::numeric, (l->>'discount')::numeric, (l->>'taxable_value')::numeric,
           (l->>'tax_rate')::numeric, (l->>'tax_amount')::numeric, l->'tax_components', (l->>'line_total')::numeric, l->>'tax_category'
    FROM jsonb_array_elements(v_norm->'lines') l
    LEFT JOIN LATERAL (SELECT o.id, o.product_id FROM public.order_items o
                       WHERE o.tenant_id = p_tenant AND o.order_id = v_doc.order_id AND o.external_line_id = l->>'external_line_id'
                       ORDER BY o.line_no LIMIT 1) oi ON true;
  ELSE
    UPDATE public.credit_notes c SET tax_lines_status = 'verified', tax_lines_error = NULL, tax_regime = 'IN_GST',
      supply_type = v_norm->>'supply_type', place_of_supply = v_norm->>'place_of_supply', buyer_name = v_norm#>>'{buyer,name}',
      buyer_tax_id = v_norm#>>'{buyer,tax_id}', tax_breakdown = app.doc_tax_breakdown(v_norm->'lines')
    WHERE c.tenant_id = p_tenant AND c.id = v_doc.id;
    FOR v_line IN SELECT * FROM jsonb_array_elements(v_norm->'lines') LOOP
      -- The invoice line it reverses, when known; each invoice line at most once per note.
      SELECT ii.id INTO v_ref FROM public.invoice_items ii
      JOIN public.order_items o ON o.tenant_id = ii.tenant_id AND o.id = ii.order_item_id
      WHERE ii.tenant_id = p_tenant AND ii.invoice_id = v_invoice AND o.external_line_id = v_line->>'external_line_id'
        AND NOT EXISTS (SELECT 1 FROM public.credit_note_items x
                        WHERE x.tenant_id = p_tenant AND x.credit_note_id = v_doc.id AND x.invoice_item_id = ii.id)
      ORDER BY ii.line_no LIMIT 1;
      INSERT INTO public.credit_note_items (tenant_id, credit_note_id, invoice_item_id, line_no, description, sku, hsn_sac, uom, quantity,
        taxable_value, tax_rate, tax_amount, line_total, tax_components, tax_category)
      VALUES (p_tenant, v_doc.id, v_ref.id, (v_line->>'line_no')::integer, v_line->>'description', v_line->>'sku', v_line->>'hsn_sac', v_line->>'uom',
        (v_line->>'quantity')::numeric, (v_line->>'taxable_value')::numeric, (v_line->>'tax_rate')::numeric, (v_line->>'tax_amount')::numeric,
        (v_line->>'line_total')::numeric, v_line->'tax_components', v_line->>'tax_category');
    END LOOP;
  END IF;
  RETURN v_inserted;
END;
$$;

-- What the sandbox channel printed on one mock order, so its simulated invoice matches it. Sandbox connections only:
-- for a live connection this returns NULL and the worker still never sees order money.
CREATE FUNCTION app.sandbox_order_tax(p_tenant uuid, p_order uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'external_order_id', o.external_order_id, 'currency', o.currency::text, 'ship_region', o.shipping_address->>'region',
    'seller_state', (SELECT tp.config->>'home_region' FROM public.tax_profiles tp
                     WHERE tp.tenant_id = o.tenant_id AND tp.is_default AND tp.tax_regime = 'IN_GST' ORDER BY tp.created_at LIMIT 1),
    'lines', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                'external_line_id', i.external_line_id, 'external_sku', i.external_sku, 'name', i.name, 'hsn_sac', i.hsn_sac, 'uom', i.uom,
                'quantity', i.quantity::text, 'unit_price', i.unit_price::text, 'tax_rate', i.tax_rate::text, 'line_total', i.line_total::text)
                ORDER BY i.line_no), '[]'::jsonb)
              FROM public.order_items i WHERE i.tenant_id = o.tenant_id AND i.order_id = o.id))
  FROM public.orders o
  JOIN public.channel_connections c ON c.tenant_id = o.tenant_id AND c.id = o.channel_connection_id AND c.sandbox
  WHERE o.tenant_id = p_tenant AND o.id = p_order;
$$;

-- 022 function. Changed: 'sandbox_tax' for the simulated invoice of a sandbox order.
CREATE OR REPLACE FUNCTION app.sync_job_context(p_job_id uuid, p_lease uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.sync_jobs := app.sync_lease(p_job_id, p_lease);
  v_conn record;
  v_out jsonb;
  v_listing jsonb := NULL;
  v_stock jsonb := NULL;
  v_order jsonb := NULL;
  v_hints jsonb := NULL;
  v_product_id uuid;
  v_is_bundle boolean;
  v_tracked boolean;
BEGIN
  SELECT c.id, c.channel, c.region, c.sandbox, c.status, c.external_account_ref, c.buffer_stock,
         c.max_listing_qty, c.stock_warehouse_ids, (c.credentials_ciphertext IS NOT NULL) AS has_credentials,
         c.orders_cursor, c.orders_synced_at
    INTO v_conn
  FROM public.channel_connections c
  WHERE c.id = v_job.channel_connection_id AND c.tenant_id = v_job.tenant_id;

  IF v_job.listing_id IS NOT NULL THEN
    SELECT pg_catalog.jsonb_build_object(
      'id', l.id, 'status', l.status, 'title', l.title,
      'selling_price', l.selling_price::text, 'mrp', l.mrp::text, 'currency', l.currency,
      'attributes', l.attributes, 'external_listing_id', coalesce(l.external_listing_id, m.external_listing_id),
      'external_sku', m.external_sku,
      'buffer_stock', coalesce(m.buffer_stock, v_conn.buffer_stock),
      'max_listing_qty', coalesce(m.max_listing_qty, v_conn.max_listing_qty),
      'product', pg_catalog.jsonb_build_object(
        'id', p.id, 'sku', p.sku, 'name', p.name, 'description', p.description, 'brand', p.brand,
        'category', p.category, 'barcode', p.barcode, 'barcode_type', p.barcode_type, 'hsn_sac', p.hsn_sac,
        'tax_code', p.tax_code, 'uom', p.uom, 'mrp', p.mrp::text, 'selling_price', p.selling_price::text,
        'weight_kg', p.weight_kg::text, 'length_cm', p.length_cm::text, 'width_cm', p.width_cm::text,
        'height_cm', p.height_cm::text, 'is_bundle', p.is_bundle, 'track_inventory', p.track_inventory,
        'deleted', p.deleted_at IS NOT NULL)),
      p.id, p.is_bundle, p.track_inventory
      INTO v_listing, v_product_id, v_is_bundle, v_tracked
    FROM public.channel_listings l
    JOIN public.sku_mappings m ON m.id = l.sku_mapping_id AND m.tenant_id = l.tenant_id
    JOIN public.products p ON p.id = l.product_id AND p.tenant_id = l.tenant_id
    WHERE l.id = v_job.listing_id AND l.tenant_id = v_job.tenant_id;

    IF v_job.job_type = 'inventory_push' THEN
      IF v_is_bundle THEN
        SELECT pg_catalog.jsonb_build_object('kind', 'bundle',
                 'buildable', app.bundle_available_qty(v_job.tenant_id, v_product_id, v_conn.stock_warehouse_ids)::text,
                 'components', coalesce(pg_catalog.jsonb_agg(
                 pg_catalog.jsonb_build_object('per_bundle', b.quantity::text, 'available', coalesce(s.avail, 0)::text,
                                               'tracked', cp.track_inventory)), '[]'::jsonb))
          INTO v_stock
        FROM public.product_bundle_items b
        JOIN public.products cp ON cp.id = b.component_product_id AND cp.tenant_id = b.tenant_id
        LEFT JOIN LATERAL (
          SELECT sum(sb.available) AS avail FROM public.stock_balances sb
          WHERE sb.tenant_id = b.tenant_id AND sb.product_id = b.component_product_id
            AND (cardinality(v_conn.stock_warehouse_ids) = 0 OR sb.warehouse_id = ANY (v_conn.stock_warehouse_ids))
        ) s ON true
        WHERE b.tenant_id = v_job.tenant_id AND b.bundle_product_id = v_product_id;
      ELSE
        SELECT pg_catalog.jsonb_build_object('kind', CASE WHEN v_tracked THEN 'simple' ELSE 'untracked' END,
                 'available', coalesce(sum(sb.available), 0)::text)
          INTO v_stock
        FROM public.stock_balances sb
        WHERE sb.tenant_id = v_job.tenant_id AND sb.product_id = v_product_id
          AND (cardinality(v_conn.stock_warehouse_ids) = 0 OR sb.warehouse_id = ANY (v_conn.stock_warehouse_ids));
      END IF;
    END IF;
  END IF;

  IF v_job.order_id IS NOT NULL THEN
    SELECT pg_catalog.jsonb_build_object(
      'id', o.id, 'external_order_id', o.external_order_id, 'status', o.status, 'external_status', o.external_status,
      'carrier', o.carrier, 'tracking_number', o.tracking_number, 'shipped_at', o.shipped_at,
      'items', coalesce((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
                 'external_line_id', i.external_line_id, 'external_sku', i.external_sku, 'quantity', i.quantity::text)
                 ORDER BY i.line_no)
               FROM public.order_items i WHERE i.tenant_id = o.tenant_id AND i.order_id = o.id), '[]'::jsonb))
      INTO v_order
    FROM public.orders o WHERE o.tenant_id = v_job.tenant_id AND o.id = v_job.order_id;
  END IF;

  -- Sandbox simulator only: a few mapped SKUs (catalog list price) so mock orders hit real stock.
  IF v_conn.sandbox AND v_job.job_type = 'order_fetch' THEN
    SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('external_sku', x.external_sku, 'price', x.price)
                                         ORDER BY x.external_sku), '[]'::jsonb)
      INTO v_hints
    FROM (
      SELECT m.external_sku, coalesce(p.selling_price, p.mrp, 100)::text AS price
      FROM public.sku_mappings m
      JOIN public.products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id AND p.deleted_at IS NULL
      WHERE m.tenant_id = v_job.tenant_id AND m.channel_connection_id = v_conn.id
      ORDER BY m.external_sku
      LIMIT 10
    ) x;
  END IF;

  v_out := pg_catalog.jsonb_build_object(
    'sandbox_skus', v_hints,
    'job', pg_catalog.jsonb_build_object('id', v_job.id, 'tenant_id', v_job.tenant_id, 'job_type', v_job.job_type,
                                         'attempts', v_job.attempts, 'max_attempts', v_job.max_attempts,
                                         'idempotency_key', v_job.idempotency_key),
    'connection', pg_catalog.jsonb_build_object('id', v_conn.id, 'channel', v_conn.channel, 'region', v_conn.region,
                                                'sandbox', v_conn.sandbox, 'status', v_conn.status,
                                                'external_account_ref', v_conn.external_account_ref,
                                                'has_credentials', v_conn.has_credentials,
                                                'orders_cursor', v_conn.orders_cursor,
                                                'orders_synced_at', v_conn.orders_synced_at),
    'listing', v_listing,
    'stock', v_stock,
    'order', v_order,
    'sandbox_tax', CASE WHEN v_conn.sandbox AND v_job.job_type IN ('invoice_fetch', 'credit_note_fetch') AND v_job.order_id IS NOT NULL
                        THEN app.sandbox_order_tax(v_job.tenant_id, v_job.order_id) END);
  RETURN v_out;
END;
$$;

-- ===========================================================================
-- D. E-way bill transport details
-- ===========================================================================
-- invoices.eway_bill_no exists since 018. Shipments keep their own carrier fields: one e-way bill belongs to one invoice.
ALTER TABLE public.invoices
  ADD COLUMN transport_mode text,
  ADD COLUMN distance_km integer,
  ADD COLUMN vehicle_number text,
  ADD COLUMN vehicle_type text,
  ADD COLUMN transporter_id text,
  ADD COLUMN transporter_name text,
  ADD COLUMN transporter_doc_no text,
  ADD COLUMN transporter_doc_date date,
  ADD COLUMN eway_bill_generated_at timestamptz,
  ADD CONSTRAINT invoices_eway_transport_check CHECK (
    (transport_mode IS NULL OR transport_mode IN ('road', 'rail', 'air', 'ship'))
    AND (distance_km IS NULL OR distance_km BETWEEN 1 AND 4000)
    AND (vehicle_number IS NULL OR vehicle_number ~ '^[A-Z0-9]{7,15}$')
    AND (vehicle_type IS NULL OR vehicle_type IN ('regular', 'over_dimensional'))
    AND (transporter_id IS NULL OR transporter_id ~ '^[0-9]{2}[A-Z0-9]{13}$')
    AND (transporter_name IS NULL OR pg_catalog.char_length(transporter_name) BETWEEN 1 AND 100)
    AND (transporter_doc_no IS NULL OR transporter_doc_no ~ '^[A-Za-z0-9/-]{1,15}$')),
  ADD CONSTRAINT invoices_eway_generated_check CHECK (eway_bill_generated_at IS NULL OR eway_bill_no IS NOT NULL);

CREATE FUNCTION app.eway_details_json(p_i public.invoices)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object('transport_mode', p_i.transport_mode, 'distance_km', p_i.distance_km, 'vehicle_number', p_i.vehicle_number,
    'vehicle_type', p_i.vehicle_type, 'transporter_id', p_i.transporter_id, 'transporter_name', p_i.transporter_name,
    'transporter_doc_no', p_i.transporter_doc_no, 'transporter_doc_date', p_i.transporter_doc_date, 'eway_bill_no', p_i.eway_bill_no,
    'eway_bill_generated_at', p_i.eway_bill_generated_at);
$$;

CREATE FUNCTION app.require_india_tenant(p_tenant uuid)
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant AND t.country_code = 'IN') THEN
    RAISE EXCEPTION 'only for workspaces in India' USING ERRCODE = 'OM098', DETAIL = 'country';
  END IF;
END;
$$;

-- Replaces every transport field of one live ERP invoice or challan (an absent key clears it). Returns no amounts:
-- warehouse_staff may call it and may not read invoices.
CREATE FUNCTION app.rpc_eway_bill_details_set(p_invoice_id uuid, p_details jsonb)
RETURNS TABLE (invoice_number text, before jsonb, after jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_old public.invoices;
  v_new public.invoices;
  v_no text := nullif(p_details->>'eway_bill_no', '');
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  PERFORM app.require_india_tenant(v_tenant);
  IF jsonb_typeof(p_details) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'details required' USING ERRCODE = '22023', DETAIL = 'details';
  END IF;
  SELECT i.* INTO v_old FROM public.invoices i
  WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND i.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  IF v_old.source <> 'erp' OR v_old.invoice_type NOT IN ('tax_invoice', 'delivery_challan') OR v_old.status IN ('draft', 'void') THEN
    RAISE EXCEPTION 'e-way bills need a live invoice or challan' USING ERRCODE = 'OM043', DETAIL = 'invoice_state';
  END IF;
  UPDATE public.invoices i SET
    transport_mode = nullif(p_details->>'transport_mode', ''),
    distance_km = nullif(p_details->>'distance_km', '')::integer,
    vehicle_number = nullif(p_details->>'vehicle_number', ''),
    vehicle_type = nullif(p_details->>'vehicle_type', ''),
    transporter_id = nullif(p_details->>'transporter_id', ''),
    transporter_name = nullif(pg_catalog.btrim(p_details->>'transporter_name'), ''),
    transporter_doc_no = nullif(p_details->>'transporter_doc_no', ''),
    transporter_doc_date = nullif(p_details->>'transporter_doc_date', '')::date,
    eway_bill_no = v_no,
    -- A new number starts a new date; saving the same number again keeps the first one.
    eway_bill_generated_at = CASE WHEN v_no IS NULL THEN NULL
      WHEN nullif(p_details->>'eway_bill_generated_at', '') IS NOT NULL THEN (p_details->>'eway_bill_generated_at')::timestamptz
      WHEN v_no IS NOT DISTINCT FROM v_old.eway_bill_no THEN coalesce(v_old.eway_bill_generated_at, pg_catalog.now())
      ELSE pg_catalog.now() END
  WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id
  RETURNING i.* INTO v_new;
  invoice_number := v_new.invoice_number;
  before := app.eway_details_json(v_old);
  after := app.eway_details_json(v_new);
  RETURN NEXT;
END;
$$;

-- The live invoices / challans of one order for whoever dispatches it: transport fields and whether an e-way bill is
-- needed (more than 50,000 INR), never the amount. `need` is ewayBillNeed() in lib/tax/eway-bill.ts: required,
-- not_required, unknown (foreign currency without a locked INR rate) or export (above the limit, not prepared here).
CREATE FUNCTION app.rpc_order_eway_bills(p_order_id uuid)
RETURNS TABLE (invoice_id uuid, invoice_number text, invoice_type text, need text, details jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
BEGIN
  IF coalesce(app.current_role(), '') NOT IN ('tenant_admin', 'operations_manager', 'warehouse_staff') THEN
    RAISE EXCEPTION 'not permitted' USING ERRCODE = '42501';
  END IF;
  PERFORM app.require_india_tenant(v_tenant);
  RETURN QUERY
  SELECT i.id, i.invoice_number, i.invoice_type,
         CASE WHEN i.tax_regime IS DISTINCT FROM 'IN_GST' OR v.inr <= 50000 THEN 'not_required'
              WHEN i.supply_type = 'export' THEN 'export'
              WHEN v.inr IS NULL THEN 'unknown'
              ELSE 'required' END,
         app.eway_details_json(i)
  FROM public.invoices i
  CROSS JOIN LATERAL (SELECT CASE WHEN i.currency = 'INR' THEN i.grand_total
    WHEN i.base_currency = 'INR' THEN pg_catalog.round(i.grand_total * i.exchange_rate, 2) END AS inr) v
  WHERE i.tenant_id = v_tenant AND i.order_id = p_order_id AND i.deleted_at IS NULL AND i.source = 'erp'
    AND i.invoice_type IN ('tax_invoice', 'delivery_challan') AND i.status NOT IN ('draft', 'void')
  ORDER BY i.created_at;
END;
$$;

-- ===========================================================================
-- E. Financial year of each series
-- ===========================================================================
-- fiscal_year_label: the last year somebody confirmed or changed the prefix for. NULL = never: the year the series was
-- first used counts. pending_prefix replaces prefix with the first number taken at or after pending_prefix_from.
ALTER TABLE public.invoice_number_series
  ADD COLUMN fiscal_year_label text,
  ADD COLUMN fy_confirmed_at timestamptz,
  ADD COLUMN fy_confirmed_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  ADD COLUMN pending_prefix text,
  ADD COLUMN pending_prefix_from timestamptz,
  ADD CONSTRAINT invoice_number_series_fy_format CHECK (fiscal_year_label IS NULL OR fiscal_year_label ~ '^FY [0-9]{4}-[0-9]{2}$'),
  ADD CONSTRAINT invoice_number_series_pending_shape CHECK ((pending_prefix IS NULL) = (pending_prefix_from IS NULL)
    AND (pending_prefix IS NULL OR pending_prefix ~ '^[A-Za-z0-9/_-]{1,16}$'));
CREATE UNIQUE INDEX invoice_number_series_pending_key ON public.invoice_number_series (tenant_id, pending_prefix) WHERE pending_prefix IS NOT NULL;

-- Year in which the Indian financial year containing p_at starts (1 April to 31 March, in the workspace's time zone).
CREATE FUNCTION app.indian_fy_start(p_at timestamptz, p_tz text)
RETURNS integer
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT (EXTRACT(year FROM (p_at AT TIME ZONE coalesce(p_tz, 'Asia/Kolkata')) - interval '3 months'))::integer;
$$;
CREATE FUNCTION app.indian_fy_label(p_start integer)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT 'FY ' || p_start || '-' || pg_catalog.lpad(((p_start + 1) % 100)::text, 2, '0');
$$;

-- 018 function. Changed: a prefix confirmed ahead of 1 April takes effect with the first number of the new year.
CREATE OR REPLACE FUNCTION app.doc_next_number(p_tenant uuid, p_series text)
RETURNS text
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_prefix text := app.document_series_default_prefix(p_series);
  v_row record;
BEGIN
  IF v_prefix IS NULL THEN
    RAISE EXCEPTION 'unknown document series' USING ERRCODE = '22023', DETAIL = 'series_key';
  END IF;
  INSERT INTO public.invoice_number_series (tenant_id, series_key, prefix, next_number)
  VALUES (p_tenant, p_series, v_prefix, 1)
  ON CONFLICT (tenant_id, series_key) DO NOTHING;
  UPDATE public.invoice_number_series s
  SET next_number = s.next_number + 1,
      prefix = CASE WHEN s.pending_prefix_from <= pg_catalog.now() THEN s.pending_prefix ELSE s.prefix END,
      pending_prefix = CASE WHEN s.pending_prefix_from <= pg_catalog.now() THEN NULL ELSE s.pending_prefix END,
      pending_prefix_from = CASE WHEN s.pending_prefix_from <= pg_catalog.now() THEN NULL ELSE s.pending_prefix_from END
  WHERE s.tenant_id = p_tenant AND s.series_key = p_series
  RETURNING s.prefix, s.next_number - 1 AS n, s.padding INTO v_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'document series not visible' USING ERRCODE = '42501';
  END IF;
  RETURN v_row.prefix || pg_catalog.lpad(v_row.n::text, greatest(v_row.padding, pg_catalog.length(v_row.n::text)), '0');
END;
$$;

-- Another series that has, or will have, this prefix. Series never used yet count with their default.
CREATE FUNCTION app.document_series_prefix_taken(p_tenant uuid, p_series text, p_prefix text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM unnest(ARRAY['sales_order', 'tax_invoice', 'b2b', 'pos', 'proforma', 'delivery_challan',
                               'credit_note', 'receipt', 'quotation', 'manifest', 'purchase_order']) AS k(series_key)
    LEFT JOIN public.invoice_number_series s ON s.tenant_id = p_tenant AND s.series_key = k.series_key
    WHERE k.series_key <> p_series
      AND p_prefix IN (coalesce(s.prefix, app.document_series_default_prefix(k.series_key)), s.pending_prefix));
$$;

-- 019 function. Changed: prefixes waiting for 1 April count as used, a prefix set by hand replaces one that is already due,
-- and setting a prefix confirms the series for the current financial year. old_prefix is the one in use now, so a due one
-- counts: the caller refuses a form that was opened before it.
CREATE OR REPLACE FUNCTION app.rpc_document_series_set(p_series_key text, p_prefix text, p_padding integer)
RETURNS TABLE(old_prefix text, old_padding integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_old record;
  v_fy text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin']);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('document_series:' || v_tenant, 0));
  IF app.document_series_default_prefix(p_series_key) IS NULL THEN
    RAISE EXCEPTION 'unknown document series' USING ERRCODE = '22023', DETAIL = 'series_key';
  END IF;
  IF p_prefix IS NULL OR p_prefix !~ '^[A-Za-z0-9/_-]{1,16}$' THEN
    RAISE EXCEPTION 'invalid prefix' USING ERRCODE = '22023', DETAIL = 'prefix';
  END IF;
  IF p_padding IS NULL OR p_padding NOT BETWEEN 1 AND 12 THEN
    RAISE EXCEPTION 'invalid padding' USING ERRCODE = '22023', DETAIL = 'padding';
  END IF;
  INSERT INTO public.invoice_number_series (tenant_id, series_key, prefix, next_number)
  VALUES (v_tenant, p_series_key, app.document_series_default_prefix(p_series_key), 1)
  ON CONFLICT (tenant_id, series_key) DO NOTHING;
  SELECT CASE WHEN s.pending_prefix_from <= pg_catalog.now() THEN s.pending_prefix ELSE s.prefix END AS prefix, s.padding
  INTO v_old FROM public.invoice_number_series s
  WHERE s.tenant_id = v_tenant AND s.series_key = p_series_key FOR UPDATE;
  IF app.document_series_prefix_taken(v_tenant, p_series_key, p_prefix) THEN
    RAISE EXCEPTION 'another series already uses this prefix' USING ERRCODE = '23505';
  END IF;
  SELECT app.indian_fy_label(app.indian_fy_start(pg_catalog.now(), t.timezone)) INTO v_fy
  FROM public.tenants t WHERE t.id = v_tenant AND t.country_code = 'IN';
  UPDATE public.invoice_number_series s SET prefix = p_prefix, padding = p_padding,
    fiscal_year_label = greatest(s.fiscal_year_label, v_fy),
    fy_confirmed_at = CASE WHEN v_fy IS NULL THEN s.fy_confirmed_at ELSE pg_catalog.now() END,
    fy_confirmed_by = CASE WHEN v_fy IS NULL THEN s.fy_confirmed_by ELSE app.current_app_user_id() END,
    pending_prefix = CASE WHEN s.pending_prefix_from <= pg_catalog.now() THEN NULL ELSE s.pending_prefix END,
    pending_prefix_from = CASE WHEN s.pending_prefix_from <= pg_catalog.now() THEN NULL ELSE s.pending_prefix_from END
  WHERE s.tenant_id = v_tenant AND s.series_key = p_series_key;
  old_prefix := v_old.prefix;
  old_padding := v_old.padding;
  RETURN NEXT;
END;
$$;

-- Confirms prefixes for one financial year: p_series = [{"series_key", "prefix"}], used series only. For the running year a
-- changed prefix applies at once; for the coming year (from 15 March) it waits for 1 April, so March documents keep theirs.
-- A series already confirmed for that year or a later one is refused: a tab opened earlier must not undo it, and only a
-- tenant_admin changes a prefix outside the yearly confirmation (rpc_document_series_set).
CREATE FUNCTION app.rpc_fy_prefixes_confirm(p_fiscal_year text, p_series jsonb)
RETURNS TABLE (series_key text, old_prefix text, new_prefix text, effective_from timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_tz text;
  v_start integer;
  v_from timestamptz;
  v_item jsonb;
  v_s public.invoice_number_series;
  v_prefix text;
  v_seen text[] := ARRAY[]::text[];
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  PERFORM app.require_india_tenant(v_tenant);
  SELECT coalesce(t.timezone, 'Asia/Kolkata') INTO v_tz FROM public.tenants t WHERE t.id = v_tenant;
  v_start := app.indian_fy_start(pg_catalog.now(), v_tz);
  IF p_fiscal_year IS DISTINCT FROM app.indian_fy_label(v_start) THEN
    IF p_fiscal_year IS DISTINCT FROM app.indian_fy_label(v_start + 1)
       OR (pg_catalog.now() AT TIME ZONE v_tz)::date < pg_catalog.make_date(v_start + 1, 3, 15) THEN
      RAISE EXCEPTION 'not the current financial year' USING ERRCODE = '22023', DETAIL = 'fiscal_year';
    END IF;
    v_from := pg_catalog.make_date(v_start + 1, 4, 1)::timestamp AT TIME ZONE v_tz;
  END IF;
  IF jsonb_typeof(p_series) IS DISTINCT FROM 'array' OR jsonb_array_length(p_series) NOT BETWEEN 1 AND 11 THEN
    RAISE EXCEPTION 'series required' USING ERRCODE = '22023', DETAIL = 'series';
  END IF;
  -- One prefix change per workspace at a time. Only the listed rows are locked: a checkout or a quote conversion holds
  -- 'sales_order' while it takes one of these, so locking every row could deadlock with it.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('document_series:' || v_tenant, 0));
  PERFORM 1 FROM public.invoice_number_series s
  WHERE s.tenant_id = v_tenant AND s.series_key IN (SELECT e->>'series_key' FROM jsonb_array_elements(p_series) e)
  ORDER BY s.series_key FOR UPDATE;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_series) LOOP
    v_prefix := v_item->>'prefix';
    SELECT s.* INTO v_s FROM public.invoice_number_series s WHERE s.tenant_id = v_tenant AND s.series_key = v_item->>'series_key';
    IF NOT FOUND OR v_s.series_key = ANY (v_seen) THEN
      RAISE EXCEPTION 'unknown document series' USING ERRCODE = '22023', DETAIL = 'series_key';
    END IF;
    v_seen := v_seen || v_s.series_key;
    IF coalesce(v_s.fiscal_year_label, app.indian_fy_label(app.indian_fy_start(v_s.created_at, v_tz))) >= p_fiscal_year THEN
      RAISE EXCEPTION 'already confirmed for this year' USING ERRCODE = '22023', DETAIL = 'series_key';
    END IF;
    IF v_prefix IS NULL OR v_prefix !~ '^[A-Za-z0-9/_-]{1,16}$' THEN
      RAISE EXCEPTION 'invalid prefix' USING ERRCODE = '22023', DETAIL = 'prefix';
    END IF;
    -- CGST rule 46(b): at most 16 characters. An unchanged prefix is only confirmed, so it is not refused here.
    IF v_prefix <> v_s.prefix
       AND pg_catalog.char_length(v_prefix) + greatest(v_s.padding, pg_catalog.char_length(v_s.next_number::text)) > 16 THEN
      RAISE EXCEPTION 'document numbers may have 16 characters' USING ERRCODE = '22023', DETAIL = 'prefix_too_long';
    END IF;
    IF app.document_series_prefix_taken(v_tenant, v_s.series_key, v_prefix) THEN
      RAISE EXCEPTION 'another series already uses this prefix' USING ERRCODE = '23505';
    END IF;
    UPDATE public.invoice_number_series s SET
      prefix = CASE WHEN v_from IS NULL THEN v_prefix ELSE s.prefix END,
      pending_prefix = CASE WHEN v_from IS NOT NULL AND v_prefix <> s.prefix THEN v_prefix END,
      pending_prefix_from = CASE WHEN v_from IS NOT NULL AND v_prefix <> s.prefix THEN v_from END,
      fiscal_year_label = p_fiscal_year, fy_confirmed_at = pg_catalog.now(), fy_confirmed_by = app.current_app_user_id()
    WHERE s.id = v_s.id;
    series_key := v_s.series_key;
    old_prefix := v_s.prefix;
    new_prefix := v_prefix;
    effective_from := v_from;
    RETURN NEXT;
  END LOOP;
END;
$$;

-- ===========================================================================
-- F. Credit notes: equal central and state tax
-- ===========================================================================
-- 027 function. Changed: the tax of a partly credited CGST + SGST line, and it never exceeds what is left to credit.
CREATE OR REPLACE FUNCTION app.rpc_credit_note_issue(p_invoice_id uuid, p_lines jsonb, p_reason text, p_restock_condition text, p_idempotency_key text, p_refund_register_id uuid DEFAULT NULL::uuid)
RETURNS TABLE(credit_note_id uuid, credit_number text, amount numeric, refund_amount numeric, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('invoice_id', p_invoice_id, 'lines', p_lines, 'reason', p_reason,
                                        'restock', p_restock_condition)
    || CASE WHEN p_refund_register_id IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('refund_register_id', p_refund_register_id) END;
  v_prior jsonb;
  v_i record;
  v_item record;
  v_line jsonb;
  v_qty numeric;
  v_minor integer;
  v_taxable numeric; v_tax numeric;
  v_prev_taxable numeric; v_prev_tax numeric;
  v_comps jsonb;
  v_note uuid;
  v_number text;
  v_sub numeric := 0; v_tax_total numeric := 0;
  v_restock jsonb := '{}'::jsonb;
  v_cn_lines jsonb := '[]'::jsonb;
  v_items jsonb := '[]'::jsonb;
  v_op record;
  v_apply record;
  v_seen uuid[] := ARRAY[]::uuid[];
  v_sess record;
  v_credited numeric; v_net_paid numeric; v_refund numeric := 0; v_drawer numeric; v_settled boolean;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF nullif(pg_catalog.btrim(p_reason), '') IS NULL OR pg_catalog.char_length(p_reason) > 300 THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  IF p_restock_condition IS NOT NULL AND p_restock_condition NOT IN ('resellable', 'damaged') THEN
    RAISE EXCEPTION 'invalid restock condition' USING ERRCODE = '22023', DETAIL = 'condition';
  END IF;
  -- The order row is locked before the invoice (same order as invoice issue): its status decides whether goods can be
  -- restocked, and its payment status is written below.
  PERFORM 1 FROM public.orders o
  WHERE o.tenant_id = v_tenant
    AND o.id = (SELECT i.order_id FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id)
  FOR UPDATE;
  IF p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'lines required' USING ERRCODE = '22023', DETAIL = 'lines';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'credit_note_issue', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT (v_prior->>'credit_note_id')::uuid, v_prior->>'credit_number', (v_prior->>'amount')::numeric,
                        coalesce((v_prior->>'refund_amount')::numeric, 0), true;
    RETURN;
  END IF;
  IF p_restock_condition IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.invoices i JOIN public.orders o ON o.tenant_id = i.tenant_id AND o.id = i.order_id
       WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND o.status NOT IN ('shipped', 'delivered', 'return_rto')) THEN
    RAISE EXCEPTION 'goods have not been dispatched; issue the credit note without restock' USING ERRCODE = 'OM043', DETAIL = 'order_state';
  END IF;

  -- Session before invoice and stock: a checkout holds it while it posts stock. FOR UPDATE keeps two refunds from
  -- both counting the same cash.
  IF p_refund_register_id IS NOT NULL THEN
    SELECT s.id, s.currency, s.opening_float INTO v_sess FROM public.pos_sessions s
    WHERE s.tenant_id = v_tenant AND s.register_id = p_refund_register_id AND s.status = 'open' FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'open a register session first' USING ERRCODE = 'OM048', DETAIL = 'session_closed';
    END IF;
  END IF;

  SELECT i.* INTO v_i FROM public.invoices i
  WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND i.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  IF v_i.source <> 'erp' OR v_i.invoice_type <> 'tax_invoice' OR v_i.status NOT IN ('issued', 'partially_paid', 'paid') THEN
    RAISE EXCEPTION 'credit notes need a live tax invoice' USING ERRCODE = 'OM043', DETAIL = 'invoice_state';
  END IF;
  v_minor := app.currency_minor_units(v_i.currency);
  v_number := app.doc_next_number(v_tenant, 'credit_note');

  FOR v_line IN SELECT * FROM jsonb_array_elements(p_lines) LOOP
    SELECT ii.* INTO v_item FROM public.invoice_items ii
    WHERE ii.tenant_id = v_tenant AND ii.invoice_id = v_i.id AND ii.id = nullif(v_line->>'invoice_item_id', '')::uuid
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'invoice line not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_item_id';
    END IF;
    IF v_item.id = ANY (v_seen) THEN
      RAISE EXCEPTION 'duplicate line' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    v_seen := v_seen || v_item.id;
    v_qty := app.json_decimal(v_line->'quantity', 'quantity');
    IF v_qty <= 0 OR v_qty > v_item.quantity - v_item.credited_qty THEN
      RAISE EXCEPTION 'credit exceeds invoiced quantity' USING ERRCODE = '22023', DETAIL = 'quantity';
    END IF;
    SELECT coalesce(sum(c.taxable_value), 0), coalesce(sum(c.tax_amount), 0) INTO v_prev_taxable, v_prev_tax
    FROM public.credit_note_items c JOIN public.credit_notes n ON n.id = c.credit_note_id AND n.tenant_id = c.tenant_id
    WHERE c.tenant_id = v_tenant AND c.invoice_item_id = v_item.id AND n.status = 'issued';
    IF v_qty = v_item.quantity - v_item.credited_qty THEN
      v_taxable := v_item.taxable_value - v_prev_taxable;
      v_tax := v_item.tax_amount - v_prev_tax;
    ELSE
      -- Round the gross share once, then the tax: taxable is the remainder, so a tax-inclusive
      -- line never credits more than the price of the units returned.
      -- CGST and SGST are equal by law, so an odd minor unit of tax goes to the taxable value.
      v_tax := CASE WHEN v_item.tax_components @> '[{"code": "CGST"}, {"code": "SGST"}]'
                    THEN 2 * pg_catalog.round(v_item.tax_amount * v_qty / v_item.quantity / 2, v_minor)
                    ELSE pg_catalog.round(v_item.tax_amount * v_qty / v_item.quantity, v_minor) END;
      v_tax := least(v_tax, v_item.tax_amount - v_prev_tax);
      v_taxable := pg_catalog.round((v_item.taxable_value + v_item.tax_amount) * v_qty / v_item.quantity, v_minor) - v_tax;
    END IF;
    -- Components follow the line proportionally; the last one absorbs the rounding remainder.
    SELECT coalesce(jsonb_agg(jsonb_build_object('code', x.code, 'rate', x.rate,
             'amount', CASE WHEN x.rn = x.cnt THEN v_tax - coalesce(x.before_sum, 0) ELSE x.amt END) ORDER BY x.rn), '[]'::jsonb)
      INTO v_comps
    FROM (
      SELECT c->>'code' AS code, (c->>'rate')::numeric AS rate,
             CASE WHEN v_item.tax_amount = 0 THEN 0
                  ELSE pg_catalog.round((c->>'amount')::numeric * v_tax / v_item.tax_amount, v_minor) END AS amt,
             sum(CASE WHEN v_item.tax_amount = 0 THEN 0
                      ELSE pg_catalog.round((c->>'amount')::numeric * v_tax / v_item.tax_amount, v_minor) END)
               OVER (ORDER BY ord ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before_sum,
             ord AS rn, count(*) OVER () AS cnt
      FROM jsonb_array_elements(v_item.tax_components) WITH ORDINALITY AS t(c, ord)
    ) x;

    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'invoice_item_id', v_item.id, 'quantity', v_qty, 'taxable_value', v_taxable, 'tax_amount', v_tax,
      'tax_components', v_comps));
    UPDATE public.invoice_items ii SET credited_qty = ii.credited_qty + v_qty WHERE ii.id = v_item.id;
    v_sub := v_sub + v_taxable;
    v_tax_total := v_tax_total + v_tax;
    v_cn_lines := v_cn_lines || jsonb_build_array(jsonb_build_object('taxable_value', v_taxable, 'tax_components', v_comps));
    IF p_restock_condition IS NOT NULL AND v_item.order_item_id IS NOT NULL THEN
      v_restock := v_restock || jsonb_build_object(v_item.order_item_id::text, v_qty);
    END IF;
  END LOOP;

  IF v_sub + v_tax_total <= 0 THEN
    RAISE EXCEPTION 'credit amount must be positive' USING ERRCODE = 'OM047', DETAIL = 'amount';
  END IF;
  IF v_i.amount_credited + v_sub + v_tax_total > v_i.grand_total THEN
    RAISE EXCEPTION 'credit exceeds invoice total' USING ERRCODE = 'OM047', DETAIL = 'amount';
  END IF;
  -- Header is written once the lines are known (amount > 0 is a table invariant).
  INSERT INTO public.credit_notes (
    tenant_id, invoice_id, order_id, credit_number, amount, reason, status, source, currency, subtotal, tax_total,
    base_currency, exchange_rate, base_amount, tax_breakdown, restocked, restock_condition, created_by
  ) VALUES (
    v_tenant, v_i.id, v_i.order_id, v_number, v_sub + v_tax_total, pg_catalog.btrim(p_reason), 'issued', 'erp',
    v_i.currency, v_sub, v_tax_total, v_i.base_currency, v_i.exchange_rate,
    CASE WHEN v_i.exchange_rate IS NULL THEN NULL
         ELSE pg_catalog.round((v_sub + v_tax_total) * v_i.exchange_rate, app.currency_minor_units(v_i.base_currency)) END,
    app.doc_tax_breakdown(v_cn_lines), p_restock_condition IS NOT NULL, p_restock_condition, app.current_app_user_id()
  ) RETURNING id INTO v_note;
  INSERT INTO public.credit_note_items (tenant_id, credit_note_id, invoice_item_id, quantity, taxable_value, tax_amount,
                                        line_total, tax_components)
  SELECT v_tenant, v_note, (x->>'invoice_item_id')::uuid, (x->>'quantity')::numeric, (x->>'taxable_value')::numeric,
         (x->>'tax_amount')::numeric, (x->>'taxable_value')::numeric + (x->>'tax_amount')::numeric, x->'tax_components'
  FROM jsonb_array_elements(v_items) x;

  v_credited := v_i.amount_credited + v_sub + v_tax_total;
  v_net_paid := v_i.amount_paid - v_i.amount_refunded;
  IF p_refund_register_id IS NOT NULL THEN
    IF v_sess.currency <> v_i.currency THEN
      RAISE EXCEPTION 'register currency differs from the invoice' USING ERRCODE = 'OM048', DETAIL = 'session_currency';
    END IF;
    -- Only money this note frees up: an earlier note may have been refunded outside the register.
    v_refund := least(v_net_paid + v_credited - v_i.grand_total, v_sub + v_tax_total);
    IF v_refund <= 0 THEN
      RAISE EXCEPTION 'the buyer has not overpaid' USING ERRCODE = 'OM044', DETAIL = 'nothing_to_refund';
    END IF;
    SELECT v_sess.opening_float
      + coalesce((SELECT sum(p.amount) FROM public.payments p
                  WHERE p.tenant_id = v_tenant AND p.pos_session_id = v_sess.id AND p.method = 'cash' AND p.status = 'completed'), 0)
      - coalesce((SELECT sum(x.amount) FROM public.payment_refunds x WHERE x.tenant_id = v_tenant AND x.pos_session_id = v_sess.id), 0)
      INTO v_drawer;
    IF v_refund > v_drawer THEN
      RAISE EXCEPTION 'not enough cash in the register' USING ERRCODE = 'OM048', DETAIL = 'insufficient_cash';
    END IF;
    INSERT INTO public.payment_refunds (tenant_id, credit_note_id, invoice_id, pos_session_id, amount, currency, created_by)
    VALUES (v_tenant, v_note, v_i.id, v_sess.id, v_refund, v_i.currency, app.current_app_user_id());
  END IF;
  v_settled := v_i.grand_total - v_credited - (v_net_paid - v_refund) <= 0;
  UPDATE public.invoices i SET
    amount_credited = v_credited,
    amount_refunded = i.amount_refunded + v_refund,
    status = CASE WHEN v_settled THEN 'paid' WHEN v_net_paid > 0 THEN 'partially_paid' ELSE i.status END
  WHERE i.id = v_i.id;
  -- An order nobody paid stays unpaid, however much of it is credited.
  IF v_i.amount_paid > 0 THEN
    UPDATE public.orders o SET payment_status = CASE
      WHEN v_credited >= v_i.grand_total THEN 'refunded' WHEN v_settled THEN 'paid' ELSE 'partially_paid' END
    WHERE o.tenant_id = v_tenant AND o.id = v_i.order_id;
  END IF;

  IF p_restock_condition IS NOT NULL AND v_restock <> '{}'::jsonb THEN
    SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'credit_note_return', p_idempotency_key || ':stk',
      jsonb_build_object('credit_note_id', v_note), p_reason, NULL);
    SELECT * INTO v_apply FROM app.order_stock_apply(v_tenant, v_i.order_id, 'return', v_op.op_id, p_idempotency_key || ':stk', 0,
      false, CASE WHEN p_restock_condition = 'damaged' THEN 'damaged'::public.stock_bucket ELSE 'available'::public.stock_bucket END,
      v_restock);
  END IF;

  PERFORM app.doc_commit(v_tenant, 'credit_note_issue', p_idempotency_key, v_request, jsonb_build_object(
    'credit_note_id', v_note, 'credit_number', v_number, 'amount', v_sub + v_tax_total, 'refund_amount', v_refund));
  RETURN QUERY SELECT v_note, v_number, v_sub + v_tax_total, v_refund, false;
END;
$$;

-- ===========================================================================
-- Ownership, grants, assertions
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO ledger_writer;
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'gst_tax_category(numeric, text, boolean, jsonb, text, boolean)', 'tg_invoice_item_tax_category()', 'doc_split_number(text, text)',
    'tg_document_series_stamp()', 'marketplace_tax_lines(jsonb, jsonb, text)', 'sandbox_order_tax(uuid, uuid)', 'eway_details_json(public.invoices)',
    'require_india_tenant(uuid)', 'rpc_eway_bill_details_set(uuid, jsonb)', 'rpc_order_eway_bills(uuid)', 'indian_fy_start(timestamptz, text)',
    'indian_fy_label(integer)', 'document_series_prefix_taken(uuid, text, text)', 'rpc_fy_prefixes_confirm(text, jsonb)'] LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION app.' || f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'ALTER FUNCTION app.' || f || ' OWNER TO ledger_writer';
    IF f LIKE 'rpc\_%' THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION app.' || f || ' TO app_runtime';
    END IF;
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;
GRANT EXECUTE ON FUNCTION app.sandbox_order_tax(uuid, uuid) TO sync_runner;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proname,
           p.proname LIKE 'rpc\_%' AS rpc, has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime,
           has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE') AS browser
    FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'gst_tax_category', 'tg_invoice_item_tax_category', 'doc_split_number', 'tg_document_series_stamp', 'marketplace_tax_lines',
      'marketplace_document_ingest', 'sandbox_order_tax', 'eway_details_json', 'require_india_tenant', 'rpc_eway_bill_details_set',
      'rpc_order_eway_bills', 'indian_fy_start', 'indian_fy_label', 'doc_next_number', 'document_series_prefix_taken',
      'rpc_document_series_set', 'rpc_fy_prefixes_confirm', 'rpc_credit_note_issue')
  LOOP
    IF r.owner <> 'ledger_writer' OR r.runtime <> r.rpc OR r.browser OR r.prosecdef <> (r.rpc OR r.proname = 'sandbox_order_tax') THEN
      RAISE EXCEPTION '% has unexpected owner or grants', r.f;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = 'app.sync_job_context(uuid, uuid)'::regprocedure
                 AND p.prosecdef AND pg_get_userbyid(p.proowner) = 'sync_runner') THEN
    RAISE EXCEPTION 'sync_job_context changed owner';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c WHERE c.oid IN ('public.invoices'::regclass, 'public.invoice_items'::regclass, 'public.credit_notes'::regclass,
               'public.credit_note_items'::regclass, 'public.invoice_number_series'::regclass)
             AND (NOT c.relrowsecurity OR NOT c.relforcerowsecurity
                  OR has_table_privilege('app_runtime', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE')
                  OR has_any_column_privilege('app_runtime', c.oid, 'INSERT,UPDATE'))) THEN
    RAISE EXCEPTION 'invoice tables must keep forced RLS and stay read-only for the app role';
  END IF;
END $$;

RESET lock_timeout;
