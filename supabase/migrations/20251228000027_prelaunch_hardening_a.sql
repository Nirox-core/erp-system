-- Pre-launch hardening, sprint A: lock ordering, sync worker leases, webhook replay, tracking privacy, document
-- accuracy (seller address, credit notes, cash refunds, PO prepayments) and the /admin sandbox switch.
--
-- Design notes
--  * Lock order used everywhere below: connection -> listing -> SKU mapping -> sync job, order -> invoice -> stock,
--    and POS session before invoice / stock (a checkout holds the session while it posts stock).
--  * Functions are replaced in place: owner, SECURITY mode and grants of the originals are kept. Only new functions
--    and changed signatures set them (section L).
--  * invoices.balance_due never goes below zero. Money owed back to a buyer is amount_paid - amount_refunded
--    + amount_credited - grand_total, and cash handed out is a payment_refunds row on the open register session.

-- ===========================================================================
-- A. Base currency: documents and a currency edit exclude each other
-- ===========================================================================
-- Shared per-tenant lock for every new document, exclusive for the currency edit. The re-check closes the window in
-- which a document read the old currency, waited here for the edit to commit, and would then store the old one.
CREATE FUNCTION app.tg_document_currency_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('tenant_currency:' || NEW.tenant_id::text, 0));
  IF TG_TABLE_NAME <> 'credit_notes' AND NEW.base_currency IS NOT NULL
     AND NEW.base_currency::text IS DISTINCT FROM app.tenant_base_currency(NEW.tenant_id) THEN
    RAISE EXCEPTION 'base currency changed while this document was being created' USING ERRCODE = '40001', DETAIL = 'base_currency_changed';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER orders_06_currency_guard BEFORE INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION app.tg_document_currency_guard();
CREATE TRIGGER invoices_06_currency_guard BEFORE INSERT ON public.invoices FOR EACH ROW EXECUTE FUNCTION app.tg_document_currency_guard();
CREATE TRIGGER quotations_06_currency_guard BEFORE INSERT ON public.quotations FOR EACH ROW EXECUTE FUNCTION app.tg_document_currency_guard();
CREATE TRIGGER credit_notes_06_currency_guard BEFORE INSERT ON public.credit_notes FOR EACH ROW EXECUTE FUNCTION app.tg_document_currency_guard();
CREATE TRIGGER purchase_orders_06_currency_guard BEFORE INSERT ON public.purchase_orders FOR EACH ROW EXECUTE FUNCTION app.tg_document_currency_guard();

CREATE OR REPLACE FUNCTION app.tg_tenants_base_currency_lock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.base_currency IS NOT DISTINCT FROM OLD.base_currency OR OLD.base_currency IS NULL THEN
    RETURN NEW;
  END IF;
  -- Waits for documents being created right now; the checks below then see them.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('tenant_currency:' || OLD.id::text, 0));
  IF EXISTS (SELECT 1 FROM public.orders o WHERE o.tenant_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.invoices i WHERE i.tenant_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.quotations q WHERE q.tenant_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.credit_notes c WHERE c.tenant_id = OLD.id)
     OR EXISTS (SELECT 1 FROM public.purchase_orders p WHERE p.tenant_id = OLD.id) THEN
    RAISE EXCEPTION 'base currency is locked once documents exist' USING ERRCODE = '22023', DETAIL = 'base_currency';
  END IF;
  RETURN NEW;
END;
$$;

-- ===========================================================================
-- B. Tables
-- ===========================================================================
-- Signed webhooks: the event id travels in an unsigned header, so the signed body is a second dedupe key. The topic is
-- unsigned too and must stay out of this key. Two topics with one body (WooCommerce created / updated) count as one
-- event: the first already queues the order fetch, and ingesting the order raises the alert.
ALTER TABLE public.marketplace_webhook_events
  ADD COLUMN body_hash text,
  ADD CONSTRAINT marketplace_webhook_events_body_hash CHECK (body_hash IS NULL OR body_hash ~ '^[0-9a-f]{64}(:[0-9]{1,3})?$');
CREATE UNIQUE INDEX marketplace_webhook_events_body_key
  ON public.marketplace_webhook_events (tenant_id, channel_connection_id, body_hash) WHERE body_hash IS NOT NULL;

ALTER TABLE public.invoices
  ADD COLUMN amount_refunded numeric(14, 4) NOT NULL DEFAULT 0,
  ADD CONSTRAINT invoices_refund_shape CHECK (amount_refunded >= 0 AND amount_refunded <= amount_paid);
ALTER TABLE public.invoices
  ALTER COLUMN balance_due SET EXPRESSION AS (GREATEST(grand_total - amount_credited - (amount_paid - amount_refunded), 0::numeric));

-- Invoices settled by an earlier credit note stayed open with a zero or negative balance. Their orders follow the rule of
-- rpc_credit_note_issue, or a COD shipment would still ask the buyer for the credited part.
WITH settled AS (
  UPDATE public.invoices SET status = 'paid'
  WHERE source = 'erp' AND invoice_type = 'tax_invoice' AND status IN ('issued', 'partially_paid') AND amount_credited > 0 AND balance_due = 0
  RETURNING tenant_id, order_id, grand_total, amount_credited, amount_paid
)
UPDATE public.orders o SET payment_status = CASE WHEN s.amount_credited >= s.grand_total THEN 'refunded' ELSE 'paid' END
FROM settled s
WHERE o.tenant_id = s.tenant_id AND o.id = s.order_id AND s.amount_paid > 0;

-- Cash handed back for a credit note, on the register session whose drawer paid it. Append-only.
CREATE TABLE public.payment_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  credit_note_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  pos_session_id uuid NOT NULL,
  method text NOT NULL DEFAULT 'cash',
  amount numeric(14, 4) NOT NULL,
  currency char(3) NOT NULL,
  created_by uuid REFERENCES public.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_refunds_credit_note_fkey FOREIGN KEY (tenant_id, credit_note_id) REFERENCES public.credit_notes (tenant_id, id),
  CONSTRAINT payment_refunds_invoice_fkey FOREIGN KEY (tenant_id, invoice_id) REFERENCES public.invoices (tenant_id, id),
  CONSTRAINT payment_refunds_session_fkey FOREIGN KEY (tenant_id, pos_session_id) REFERENCES public.pos_sessions (tenant_id, id),
  CONSTRAINT payment_refunds_shape CHECK (amount > 0 AND method = 'cash' AND currency ~ '^[A-Z]{3}$')
);
CREATE UNIQUE INDEX payment_refunds_credit_note_key ON public.payment_refunds (tenant_id, credit_note_id);
CREATE INDEX payment_refunds_session_idx ON public.payment_refunds (tenant_id, pos_session_id);
CREATE INDEX payment_refunds_invoice_idx ON public.payment_refunds (tenant_id, invoice_id);

ALTER TABLE public.payment_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_refunds FORCE ROW LEVEL SECURITY;
CREATE POLICY payment_refunds_tenant_isolation ON public.payment_refunds
  USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));
CREATE POLICY payment_refunds_read_scope ON public.payment_refunds AS RESTRICTIVE FOR SELECT TO app_runtime
  USING ((SELECT app.current_role()) IN ('tenant_admin', 'operations_manager', 'viewer'));
REVOKE ALL ON public.payment_refunds FROM PUBLIC, anon, authenticated, service_role, app_runtime;
GRANT SELECT ON public.payment_refunds TO app_runtime;
GRANT SELECT, INSERT ON public.payment_refunds TO ledger_writer;

-- Replay protection for control-plane operations. No role but the RPC owner can read or write it.
CREATE TABLE public.platform_operations (
  request_key text PRIMARY KEY,
  op_type text NOT NULL,
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  request_hash text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT platform_operations_shape CHECK (
    request_key ~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,99}$' AND op_type ~ '^[a-z_]{3,40}$'
    AND jsonb_typeof(result) = 'object' AND char_length(result::text) <= 2048)
);
CREATE INDEX platform_operations_tenant_idx ON public.platform_operations (tenant_id, created_at DESC);
ALTER TABLE public.platform_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_operations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_operations FROM PUBLIC, anon, authenticated, service_role, app_runtime;

-- ===========================================================================
-- C. Sync worker: short leases, visible dead jobs, credential rotation
-- ===========================================================================
-- At most 5 jobs per lease: a worker runs them one after another, so a big batch would outlive its own lease.
CREATE OR REPLACE FUNCTION app.sync_claim_jobs(p_limit integer, p_lease_seconds integer, p_tenant uuid DEFAULT NULL::uuid, p_sandbox_only boolean DEFAULT false)
RETURNS TABLE(job_id uuid, lease_token uuid, tenant_id uuid, channel_connection_id uuid, channel text, region text, sandbox boolean, job_type text, listing_id uuid, attempts integer, max_attempts integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 5), 1), 5);
  v_lease integer := least(greatest(coalesce(p_lease_seconds, 120), 30), 900);
  v_job public.sync_jobs;
  r record;
BEGIN
  UPDATE public.sync_jobs j
  SET status = 'cancelled', completed_at = pg_catalog.now(), last_error_code = 'superseded',
      lease_token = NULL, leased_until = NULL
  WHERE j.status = 'running' AND j.leased_until < pg_catalog.now()
    AND (p_tenant IS NULL OR j.tenant_id = p_tenant)
    AND j.job_type = 'inventory_push'
    AND EXISTS (
      SELECT 1 FROM public.sync_jobs o
      WHERE o.tenant_id = j.tenant_id AND o.listing_id = j.listing_id AND o.id <> j.id
        AND o.job_type = 'inventory_push'
        AND (o.status = 'queued'
             OR (o.status = 'running' AND o.leased_until < pg_catalog.now()
                 AND (o.created_at, o.id) > (j.created_at, j.id))));

  -- Expired with no attempts left: nobody will report an outcome, so record it here the way sync_job_finish would.
  -- Rows are taken connection -> listing -> job and skipped when busy; the next claim picks them up.
  FOR r IN
    SELECT j.id, j.tenant_id, j.channel_connection_id, j.listing_id FROM public.sync_jobs j
    WHERE j.status = 'running' AND j.leased_until < pg_catalog.now() AND j.attempts >= j.max_attempts
      AND j.shipment_id IS NULL AND j.courier_connection_id IS NULL
      AND (p_tenant IS NULL OR j.tenant_id = p_tenant)
    ORDER BY j.leased_until, j.id
    LIMIT 50
  LOOP
    PERFORM 1 FROM public.channel_connections c
    WHERE c.tenant_id = r.tenant_id AND c.id = r.channel_connection_id FOR NO KEY UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;
    IF r.listing_id IS NOT NULL THEN
      PERFORM 1 FROM public.channel_listings l WHERE l.tenant_id = r.tenant_id AND l.id = r.listing_id FOR UPDATE SKIP LOCKED;
      CONTINUE WHEN NOT FOUND;
    END IF;
    SELECT j.* INTO v_job FROM public.sync_jobs j
    WHERE j.id = r.id AND j.status = 'running' AND j.leased_until < pg_catalog.now() AND j.attempts >= j.max_attempts
    FOR UPDATE SKIP LOCKED;
    CONTINUE WHEN NOT FOUND;

    UPDATE public.sync_jobs j
    SET status = 'dead', completed_at = pg_catalog.now(), last_error_code = 'lease_expired',
        last_error = 'The worker stopped before it reported a result', lease_token = NULL, leased_until = NULL
    WHERE j.id = v_job.id;
    IF v_job.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate') THEN
      UPDATE public.channel_listings l SET status = 'error'
      WHERE l.tenant_id = v_job.tenant_id AND l.id = v_job.listing_id;
    ELSIF v_job.job_type = 'connection_test' THEN
      UPDATE public.channel_connections c
      SET status = 'error', last_error_code = 'lease_expired', last_error_at = pg_catalog.now()
      WHERE c.tenant_id = v_job.tenant_id AND c.id = v_job.channel_connection_id AND c.status <> 'disconnected' AND NOT c.sandbox;
    END IF;
    INSERT INTO public.sync_logs (tenant_id, channel_connection_id, job_id, listing_id, direction, status, event, attempt, error_code, error_message)
    VALUES (v_job.tenant_id, v_job.channel_connection_id, v_job.id, v_job.listing_id,
            CASE WHEN v_job.job_type IN ('order_fetch', 'invoice_fetch', 'credit_note_fetch') THEN 'inbound' ELSE 'outbound' END,
            'dead', v_job.job_type, v_job.attempts, 'lease_expired', 'The worker stopped before it reported a result');
  END LOOP;

  UPDATE public.sync_jobs j
  SET status = 'queued', last_error_code = 'lease_expired', lease_token = NULL, leased_until = NULL, run_after = pg_catalog.now()
  WHERE j.id IN (
    SELECT x.id FROM public.sync_jobs x
    WHERE x.status = 'running' AND x.leased_until < pg_catalog.now() AND x.attempts < x.max_attempts
      AND x.shipment_id IS NULL AND x.courier_connection_id IS NULL
      AND (p_tenant IS NULL OR x.tenant_id = p_tenant)
    FOR UPDATE SKIP LOCKED);

  RETURN QUERY
  WITH picked AS (
    SELECT j.id
    FROM public.sync_jobs j
    JOIN public.channel_connections c ON c.id = j.channel_connection_id AND c.tenant_id = j.tenant_id
    WHERE j.status = 'queued' AND j.run_after <= pg_catalog.now()
      AND j.shipment_id IS NULL
      AND (p_tenant IS NULL OR j.tenant_id = p_tenant)
      AND (NOT coalesce(p_sandbox_only, false) OR c.sandbox)
      -- Two pushes for one listing could finish in the wrong order and leave the older quantity live.
      AND (j.job_type <> 'inventory_push' OR NOT EXISTS (
        SELECT 1 FROM public.sync_jobs busy
        WHERE busy.tenant_id = j.tenant_id AND busy.listing_id = j.listing_id
          AND busy.job_type = 'inventory_push' AND busy.status = 'running'))
    ORDER BY j.run_after
    LIMIT v_limit
    FOR UPDATE OF j SKIP LOCKED
  ), claimed AS (
    UPDATE public.sync_jobs j
    SET status = 'running', attempts = j.attempts + 1, lease_token = gen_random_uuid(),
        leased_until = pg_catalog.now() + pg_catalog.make_interval(secs => v_lease)
    FROM picked
    WHERE j.id = picked.id
    RETURNING j.id, j.lease_token, j.tenant_id, j.channel_connection_id, j.job_type, j.listing_id,
              j.attempts, j.max_attempts
  )
  SELECT cl.id, cl.lease_token, cl.tenant_id, cl.channel_connection_id, c.channel, c.region, c.sandbox,
         cl.job_type, cl.listing_id, cl.attempts, cl.max_attempts
  FROM claimed cl
  JOIN public.channel_connections c ON c.id = cl.channel_connection_id AND c.tenant_id = cl.tenant_id;
END;
$$;

-- New keys make every earlier connection test meaningless: a late "invalid keys" must not mark the new ones broken.
CREATE FUNCTION app.tg_channel_credentials_cancel_tests()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.sync_jobs j
  SET status = 'cancelled', completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL, last_error_code = 'credentials_rotated'
  WHERE j.tenant_id = NEW.tenant_id AND j.channel_connection_id = NEW.id AND j.job_type = 'connection_test'
    AND j.status IN ('queued', 'running');
  RETURN NULL;
END;
$$;
CREATE TRIGGER channel_connections_80_cancel_tests AFTER UPDATE OF credentials_ciphertext ON public.channel_connections
  FOR EACH ROW WHEN (OLD.credentials_ciphertext IS DISTINCT FROM NEW.credentials_ciphertext)
  EXECUTE FUNCTION app.tg_channel_credentials_cancel_tests();

CREATE OR REPLACE FUNCTION app.sync_job_finish(p_job_id uuid, p_lease uuid, p_outcome jsonb)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_job public.sync_jobs;
  v_ok boolean := coalesce((p_outcome->>'ok')::boolean, false);
  v_retryable boolean := coalesce((p_outcome->>'retryable')::boolean, false);
  v_code text := nullif(p_outcome->>'error_code', '');
  v_message text := left(nullif(p_outcome->>'error_message', ''), 500);
  v_external text := nullif(p_outcome->>'external_listing_id', '');
  v_errors jsonb := coalesce(p_outcome->'validation_errors', '[]'::jsonb);
  v_pushed integer := nullif(p_outcome->>'pushed_qty', '')::integer;
  v_duration integer := nullif(p_outcome->>'duration_ms', '')::integer;
  v_http integer := nullif(p_outcome->>'http_status', '')::integer;
  v_log jsonb := coalesce(p_outcome->'log_payload', '{}'::jsonb);
  v_cursor text := nullif(p_outcome->>'next_cursor', '');
  v_summary jsonb := NULL;
  v_status text;
  v_log_status text;
  v_delay numeric;
  v_sandbox boolean;
BEGIN
  -- Connection, then listing, then job: the order of credential rotation, disconnect and SKU mapping deletes.
  PERFORM 1 FROM public.channel_connections c
  WHERE c.id = (SELECT j.channel_connection_id FROM public.sync_jobs j WHERE j.id = p_job_id)
  FOR NO KEY UPDATE;
  PERFORM 1 FROM public.channel_listings l
  WHERE l.id = (SELECT j.listing_id FROM public.sync_jobs j WHERE j.id = p_job_id)
  FOR NO KEY UPDATE;
  v_job := app.sync_lease(p_job_id, p_lease);
  IF jsonb_typeof(p_outcome) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'outcome must be an object' USING ERRCODE = '22023';
  END IF;
  IF v_code IS NOT NULL AND v_code !~ '^[a-z0-9_]{1,60}$' THEN
    v_code := 'adapter_error';
  END IF;
  IF v_external IS NOT NULL AND v_external !~ '^[[:print:]]{1,120}$' THEN
    RAISE EXCEPTION 'invalid external listing id' USING ERRCODE = '22023', DETAIL = 'external_listing_id';
  END IF;
  IF jsonb_typeof(v_errors) <> 'array' OR pg_catalog.jsonb_array_length(v_errors) > 50 THEN
    v_errors := '[]'::jsonb;
  END IF;
  IF jsonb_typeof(v_log) <> 'object' THEN
    v_log := '{}'::jsonb;
  END IF;
  IF v_pushed IS NOT NULL AND v_pushed < 0 THEN
    RAISE EXCEPTION 'pushed quantity cannot be negative' USING ERRCODE = '22023', DETAIL = 'pushed_qty';
  END IF;
  IF v_cursor IS NOT NULL AND (v_cursor !~ '^[[:print:]]+$' OR pg_catalog.char_length(v_cursor) > 500) THEN
    RAISE EXCEPTION 'invalid cursor' USING ERRCODE = '22023', DETAIL = 'next_cursor';
  END IF;
  -- Oversized pages are a contract violation (adapters page at <= 50 orders / 50 documents).
  IF v_ok AND (
       (jsonb_typeof(p_outcome->'orders') = 'array' AND pg_catalog.jsonb_array_length(p_outcome->'orders') > 100)
    OR (jsonb_typeof(p_outcome->'documents') = 'array' AND pg_catalog.jsonb_array_length(p_outcome->'documents') > 100)) THEN
    v_ok := false;
    v_retryable := false;
    v_code := 'payload_too_large';
    v_message := 'adapter returned more than 100 items in one page';
  END IF;
  SELECT c.sandbox INTO v_sandbox FROM public.channel_connections c
  WHERE c.id = v_job.channel_connection_id AND c.tenant_id = v_job.tenant_id;

  IF v_ok THEN
    v_status := 'succeeded';
    v_log_status := CASE WHEN p_outcome->>'skipped' = 'true' THEN 'skipped' ELSE 'success' END;

    IF v_job.job_type IN ('order_fetch', 'fulfillment_update', 'invoice_fetch', 'credit_note_fetch') THEN
      v_summary := app.order_apply_sync_result(v_job.tenant_id, v_job.channel_connection_id, v_job.order_id,
                                               v_job.job_type, p_outcome);
      v_log := v_log || pg_catalog.jsonb_build_object('ingest', v_summary);
    END IF;

    UPDATE public.sync_jobs
    SET status = v_status, completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
        last_error_code = NULL, last_error = NULL,
        result = pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
          'external_listing_id', v_external, 'pushed_qty', v_pushed, 'ingest', v_summary))
    WHERE id = v_job.id;

    IF v_job.job_type = 'connection_test' THEN
      UPDATE public.channel_connections
      SET status = CASE WHEN v_sandbox THEN 'sandbox' ELSE 'connected' END,
          last_sync_at = pg_catalog.now(), last_error_code = NULL, last_error_at = NULL
      WHERE id = v_job.channel_connection_id AND tenant_id = v_job.tenant_id AND status <> 'disconnected';
    ELSIF v_job.job_type = 'order_fetch' THEN
      -- An order that failed to ingest is fetched again (ingest is idempotent). After 5 polls the
      -- cursor moves on; the failed references stay in sync_logs.
      UPDATE public.channel_connections c
      SET last_sync_at = pg_catalog.now(),
          orders_polled_at = pg_catalog.now(),
          orders_synced_at = CASE WHEN x.retry THEN c.orders_synced_at ELSE pg_catalog.now() END,
          orders_cursor = CASE WHEN x.retry THEN c.orders_cursor ELSE coalesce(v_cursor, c.orders_cursor) END,
          orders_failed_polls = CASE WHEN x.retry THEN c.orders_failed_polls + 1 ELSE 0 END
      FROM (SELECT coalesce((v_summary->>'failed')::integer, 0) > 0 AND k.orders_failed_polls < 4 AS retry
            FROM public.channel_connections k
            WHERE k.id = v_job.channel_connection_id AND k.tenant_id = v_job.tenant_id) x
      WHERE c.id = v_job.channel_connection_id AND c.tenant_id = v_job.tenant_id;
    ELSE
      UPDATE public.channel_connections
      SET last_sync_at = pg_catalog.now()
      WHERE id = v_job.channel_connection_id AND tenant_id = v_job.tenant_id;
    END IF;

    IF v_job.job_type IN ('listing_publish', 'listing_update') THEN
      UPDATE public.channel_listings
      SET status = 'live', external_listing_id = coalesce(v_external, external_listing_id),
          validation_errors = '[]'::jsonb, last_published_at = pg_catalog.now()
      WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
      UPDATE public.sku_mappings m
      SET external_listing_id = coalesce(m.external_listing_id, v_external)
      FROM public.channel_listings l
      WHERE l.id = v_job.listing_id AND l.tenant_id = v_job.tenant_id
        AND m.id = l.sku_mapping_id AND m.tenant_id = l.tenant_id AND v_external IS NOT NULL;
      PERFORM app.sync_enqueue_inventory(v_job.tenant_id, v_job.listing_id, v_job.channel_connection_id, 'published');
    ELSIF v_job.job_type = 'listing_deactivate' THEN
      UPDATE public.channel_listings SET status = 'inactive'
      WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
    ELSIF v_job.job_type = 'inventory_push' AND v_pushed IS NOT NULL THEN
      UPDATE public.channel_listings
      SET last_pushed_qty = v_pushed, last_inventory_push_at = pg_catalog.now()
      WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
    END IF;
  ELSE
    v_code := coalesce(v_code, 'adapter_error');
    IF v_retryable AND v_job.job_type = 'inventory_push' AND EXISTS (
         SELECT 1 FROM public.sync_jobs o
         WHERE o.tenant_id = v_job.tenant_id AND o.listing_id = v_job.listing_id
           AND o.job_type = 'inventory_push' AND o.status = 'queued' AND o.id <> v_job.id) THEN
      v_status := 'cancelled';
      v_log_status := 'skipped';
      UPDATE public.sync_jobs
      SET status = 'cancelled', completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
          last_error_code = 'superseded', last_error = v_message
      WHERE id = v_job.id;
    ELSIF v_retryable AND v_job.attempts < v_job.max_attempts THEN
      v_status := 'queued';
      v_log_status := 'retry';
      v_delay := least(30 * power(2, greatest(v_job.attempts - 1, 0)), 21600) * (0.9 + random() * 0.2);
      UPDATE public.sync_jobs
      SET status = 'queued', lease_token = NULL, leased_until = NULL,
          run_after = pg_catalog.now() + pg_catalog.make_interval(secs => v_delay::double precision),
          last_error_code = v_code, last_error = v_message
      WHERE id = v_job.id;
    ELSE
      v_status := CASE WHEN v_retryable THEN 'dead' ELSE 'failed' END;
      v_log_status := CASE WHEN v_retryable THEN 'dead' ELSE 'failed' END;
      UPDATE public.sync_jobs
      SET status = v_status, completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
          last_error_code = v_code, last_error = v_message
      WHERE id = v_job.id;

      IF v_job.job_type = 'connection_test' THEN
        UPDATE public.channel_connections
        SET status = 'error', last_error_code = v_code, last_error_at = pg_catalog.now()
        WHERE id = v_job.channel_connection_id AND tenant_id = v_job.tenant_id
          AND status <> 'disconnected' AND NOT sandbox;
      ELSIF v_job.job_type = 'listing_publish' THEN
        UPDATE public.channel_listings
        SET status = CASE WHEN pg_catalog.jsonb_array_length(v_errors) > 0 THEN 'rejected' ELSE 'error' END,
            validation_errors = v_errors
        WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
      ELSIF v_job.job_type IN ('listing_update', 'listing_deactivate') THEN
        UPDATE public.channel_listings
        SET status = 'error', validation_errors = v_errors
        WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
      END IF;
      IF v_code IN ('credentials_invalid', 'credentials_missing', 'live_not_enabled') THEN
        UPDATE public.channel_connections
        SET last_error_code = v_code, last_error_at = pg_catalog.now()
        WHERE id = v_job.channel_connection_id AND tenant_id = v_job.tenant_id;
      END IF;
    END IF;
  END IF;

  INSERT INTO public.sync_logs (
    tenant_id, channel_connection_id, job_id, listing_id, direction, status, event, attempt,
    duration_ms, http_status, error_code, error_message, payload
  ) VALUES (
    v_job.tenant_id, v_job.channel_connection_id, v_job.id, v_job.listing_id,
    CASE WHEN v_job.job_type IN ('order_fetch', 'invoice_fetch', 'credit_note_fetch') THEN 'inbound' ELSE 'outbound' END,
    v_log_status, v_job.job_type, v_job.attempts, v_duration, v_http, CASE WHEN v_ok THEN NULL ELSE v_code END,
    CASE WHEN v_ok THEN NULL ELSE v_message END,
    pg_catalog.jsonb_strip_nulls(v_log || pg_catalog.jsonb_build_object('validation_errors',
      CASE WHEN pg_catalog.jsonb_array_length(v_errors) > 0 THEN v_errors END))
  );
  RETURN v_status;
END;
$function$;

-- Pending entries survive in the transaction setting; only the verified tenant's own may enqueue pushes. Worker and
-- webhook transactions have no tenant context, so they keep the runner scope that RLS applies to them anyway.
CREATE OR REPLACE FUNCTION app.tg_inventory_push_flush()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_pending text := coalesce(pg_catalog.current_setting('omschannel.inv_push_pending', true), '');
  r record;
BEGIN
  IF v_pending = '' THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.set_config('omschannel.inv_push_pending', '', true);
  FOR r IN
    WITH parsed AS MATERIALIZED (
      SELECT pg_catalog.split_part(x, ':', 1) AS kind,
             pg_catalog.split_part(x, ':', 2)::uuid AS tenant_id,
             nullif(pg_catalog.split_part(x, ':', 3), '')::uuid AS warehouse_id,
             pg_catalog.split_part(x, ':', 4)::uuid AS product_id
      FROM pg_catalog.unnest(pg_catalog.string_to_array(v_pending, ';')) AS x
      WHERE x ~ '^[PB]:[0-9a-f-]{36}:([0-9a-f-]{36})?:[0-9a-f-]{36}$'
    ), e AS (
      SELECT p.* FROM parsed p
      WHERE CASE WHEN app.current_tenant_id() IS NOT NULL THEN p.tenant_id = app.current_tenant_id() ELSE app.sync_runner_scope(p.tenant_id) END
    ), targets AS (
      SELECT e.tenant_id, e.warehouse_id, e.product_id AS listed_product, false AS recipe FROM e WHERE e.kind = 'P'
      UNION
      SELECT e.tenant_id, e.warehouse_id, b.bundle_product_id, false
      FROM e JOIN public.product_bundle_items b ON b.tenant_id = e.tenant_id AND b.component_product_id = e.product_id
      WHERE e.kind = 'P'
      UNION
      SELECT e.tenant_id, NULL::uuid, e.product_id, true FROM e WHERE e.kind = 'B'
    )
    SELECT l.id, l.tenant_id, l.channel_connection_id, bool_and(t.recipe) AS recipe_only
    FROM targets t
    JOIN public.channel_listings l ON l.tenant_id = t.tenant_id AND l.product_id = t.listed_product
    JOIN public.sku_mappings m ON m.id = l.sku_mapping_id AND m.tenant_id = l.tenant_id
    JOIN public.channel_connections c ON c.id = l.channel_connection_id AND c.tenant_id = l.tenant_id
    WHERE l.status = 'live'
      AND c.status IN ('connected', 'sandbox')
      AND c.inventory_sync_enabled AND m.inventory_sync_enabled
      AND (t.warehouse_id IS NULL OR pg_catalog.cardinality(c.stock_warehouse_ids) = 0
           OR t.warehouse_id = ANY (c.stock_warehouse_ids))
    GROUP BY l.id, l.tenant_id, l.channel_connection_id
    ORDER BY l.id
  LOOP
    PERFORM app.sync_enqueue_inventory(r.tenant_id, r.id, r.channel_connection_id,
                                       CASE WHEN r.recipe_only THEN 'recipe_change' ELSE 'stock_change' END);
  END LOOP;
  RETURN NULL;
END;
$function$;

-- ===========================================================================
-- D. Marketplace webhooks: replay with a new event id
-- ===========================================================================

CREATE OR REPLACE FUNCTION app.marketplace_event_ingest(p_connection_id uuid, p_events jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_conn record;
  v_e jsonb;
  v_id uuid;
  v_nid uuid;
  v_new integer := 0;
  v_dup integer := 0;
  v_event text;
  v_ref text;
  v_first text;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_events) IS DISTINCT FROM 'array' OR jsonb_array_length(p_events) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid events' USING ERRCODE = '22023', DETAIL = 'events';
  END IF;
  SELECT c.tenant_id, c.channel, c.sandbox INTO v_conn FROM public.channel_connections c
  WHERE c.id = p_connection_id AND c.status IN ('connected', 'sandbox');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel connection not found' USING ERRCODE = 'OM002', DETAIL = 'connection_id';
  END IF;

  FOR v_e IN SELECT x FROM jsonb_array_elements(p_events) x LOOP
    v_event := nullif(v_e->>'event_type', '');
    v_ref := nullif(v_e->>'external_order_id', '');
    IF (v_e->>'event_id') IS NULL OR (v_e->>'event_id') !~ '^[A-Za-z0-9_.:-]{1,120}$'
       OR coalesce(v_e->>'topic', '') !~ '^[A-Za-z0-9_./ -]{1,80}$'
       OR (v_event IS NOT NULL AND v_event NOT IN ('order.created', 'order.cancelled', 'return.created'))
       OR (v_ref IS NOT NULL AND v_ref !~ '^[A-Za-z0-9._-]{1,80}$')
       OR (v_e->>'body_hash' IS NOT NULL AND v_e->>'body_hash' !~ '^[0-9a-f]{64}(:[0-9]{1,3})?$') THEN
      RAISE EXCEPTION 'invalid event' USING ERRCODE = '22023', DETAIL = 'event';
    END IF;
    INSERT INTO public.marketplace_webhook_events (tenant_id, channel_connection_id, channel, external_event_id, topic, event_type,
                                                   external_order_id, occurred_at, body_hash)
    VALUES (v_conn.tenant_id, p_connection_id, v_conn.channel, v_e->>'event_id', v_e->>'topic', v_event, v_ref,
            CASE WHEN (v_e->>'occurred_at') ~ '^\d{4}-\d{2}-\d{2}T' THEN (v_e->>'occurred_at')::timestamptz END,
            v_e->>'body_hash')
    -- Either key: the event id, or the signed body (the id header is not covered by the signature).
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_id;
    IF v_id IS NULL THEN
      v_dup := v_dup + 1;
      CONTINUE;
    END IF;
    v_new := v_new + 1;
    v_first := coalesce(v_first, v_e->>'event_id');
    IF v_event IS NOT NULL AND v_ref IS NOT NULL THEN
      v_nid := app.notify_emit(v_conn.tenant_id, v_event, NULL, NULL, v_conn.channel, v_ref, NULL,
        CASE v_event
          WHEN 'order.created' THEN 'New ' || app.notify_channel_label(v_conn.channel) || ' order ' || v_ref
          WHEN 'order.cancelled' THEN app.notify_channel_label(v_conn.channel) || ' order ' || v_ref || ' cancelled'
          ELSE 'Return on ' || app.notify_channel_label(v_conn.channel) || ' order ' || v_ref END,
        NULL, '/orders?q=' || v_ref, jsonb_build_object('channel', v_conn.channel, 'via', 'webhook'), '{}'::uuid[]);
      UPDATE public.marketplace_webhook_events w SET notification_id = v_nid WHERE w.tenant_id = v_conn.tenant_id AND w.id = v_id;
    END IF;
  END LOOP;

  IF v_new > 0 THEN
    -- One poll per delivery batch pulls the full order (polling stays the source of truth).
    PERFORM app.sync_enqueue_order_job(v_conn.tenant_id, p_connection_id, NULL, 'order_fetch',
      'wh:' || pg_catalog.left(pg_catalog.md5(p_connection_id::text || ':' || v_first), 32));
    PERFORM app.audit_log_nonsession('webhook', 'webhook.received', 'channel_connection', p_connection_id::text, v_conn.tenant_id,
      'Marketplace order notification received', 'success', '{}'::jsonb, '{}'::jsonb,
      jsonb_build_object('new', v_new, 'duplicate', v_dup, 'channel', v_conn.channel));
  END IF;
  RETURN jsonb_build_object('received', v_new + v_dup, 'new', v_new, 'duplicate', v_dup);
END;
$function$;

-- ===========================================================================
-- E. Bundles without a component snapshot
-- ===========================================================================

CREATE OR REPLACE FUNCTION app.order_stock_apply(p_tenant uuid, p_order uuid, p_mode text, p_op uuid, p_key text, p_leg integer, p_allow_short boolean DEFAULT false, p_bucket stock_bucket DEFAULT 'available'::stock_bucket, p_qty jsonb DEFAULT NULL::jsonb)
 RETURNS TABLE(last_leg integer, short boolean)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_order record;
  v_item record;
  v_comp record;
  v_prod uuid;
  v_leg integer := p_leg;
  v_short boolean := false;
  v_units numeric;
  v_q numeric;
  v_r numeric;
  v_open numeric;
  v_ref text;
  v_reason text;
  v_bundle boolean;
  v_keys integer;
  v_matched integer;
BEGIN
  IF p_mode NOT IN ('reserve', 'release', 'fulfil', 'unfulfil', 'return') THEN
    RAISE EXCEPTION 'invalid stock mode' USING ERRCODE = '22023';
  END IF;
  IF p_qty IS NOT NULL AND (p_mode <> 'return' OR pg_catalog.jsonb_typeof(p_qty) <> 'object') THEN
    RAISE EXCEPTION 'invalid return quantities' USING ERRCODE = '22023', DETAIL = 'quantity';
  END IF;
  SELECT o.id, o.warehouse_id, o.channel, coalesce(o.order_number, o.external_order_id) AS ref
    INTO v_order
  FROM public.orders o WHERE o.tenant_id = p_tenant AND o.id = p_order;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'order not found' USING ERRCODE = 'OM002', DETAIL = 'order_id';
  END IF;
  v_ref := p_order::text;
  v_reason := pg_catalog.left('order ' || coalesce(v_order.ref, p_order::text), 200);

  -- Every key must name a line or a component of THIS order.
  IF p_qty IS NOT NULL THEN
    SELECT count(*) INTO v_keys FROM pg_catalog.jsonb_object_keys(p_qty);
    SELECT count(*) INTO v_matched FROM pg_catalog.jsonb_object_keys(p_qty) k
    WHERE EXISTS (SELECT 1 FROM public.order_items i
                  WHERE i.tenant_id = p_tenant AND i.order_id = p_order AND i.id::text = k)
       OR EXISTS (SELECT 1 FROM public.order_item_components c
                  WHERE c.tenant_id = p_tenant AND c.order_id = p_order AND 'c:' || c.id::text = k);
    IF v_matched <> v_keys THEN
      RAISE EXCEPTION 'order item not found' USING ERRCODE = 'OM002', DETAIL = 'order_item_id';
    END IF;
  END IF;

  IF v_order.warehouse_id IS NULL AND EXISTS (
       SELECT 1 FROM public.order_items i
       CROSS JOIN LATERAL app.order_line_components(p_tenant, i.id) c
       WHERE i.tenant_id = p_tenant AND i.order_id = p_order) THEN
    RAISE EXCEPTION 'order has no fulfilment location' USING ERRCODE = 'OM043', DETAIL = 'warehouse_id';
  END IF;

  -- Lock every balance this order can touch, in product order, before any leg.
  FOR v_prod IN
    SELECT DISTINCT c.product_id
    FROM public.order_items i
    CROSS JOIN LATERAL app.order_line_components(p_tenant, i.id) c
    WHERE i.tenant_id = p_tenant AND i.order_id = p_order
    ORDER BY 1
  LOOP
    PERFORM app.stock_lock_balances(p_tenant, v_prod, ARRAY[v_order.warehouse_id]);
  END LOOP;

  FOR v_item IN
    SELECT i.* FROM public.order_items i
    WHERE i.tenant_id = p_tenant AND i.order_id = p_order
    ORDER BY i.line_no
    FOR UPDATE
  LOOP
    v_bundle := EXISTS (SELECT 1 FROM public.order_item_components c
                        WHERE c.tenant_id = p_tenant AND c.order_item_id = v_item.id);
    v_units := CASE p_mode
      WHEN 'reserve' THEN v_item.quantity - v_item.reserved_qty - v_item.fulfilled_qty
      WHEN 'release' THEN v_item.reserved_qty
      WHEN 'fulfil' THEN v_item.quantity - v_item.fulfilled_qty
      WHEN 'unfulfil' THEN v_item.fulfilled_qty - v_item.returned_qty
      ELSE CASE WHEN p_qty IS NULL THEN v_item.fulfilled_qty - v_item.returned_qty
                ELSE coalesce((p_qty->>v_item.id::text)::numeric, 0) END
    END;

    IF p_mode = 'return' THEN
      IF v_units < 0 OR v_units > v_item.fulfilled_qty - v_item.returned_qty THEN
        RAISE EXCEPTION 'return exceeds shipped quantity' USING ERRCODE = 'OM049', DETAIL = 'quantity';
      END IF;
      FOR v_comp IN
        SELECT c.product_id, c.factor, c.component_id
        FROM app.order_line_components(p_tenant, v_item.id) c ORDER BY c.product_id
      LOOP
        IF v_comp.component_id IS NULL THEN
          v_q := v_units;
          v_open := v_item.fulfilled_qty - v_item.returned_qty;
        ELSE
          SELECT oc.returned_qty INTO v_r FROM public.order_item_components oc WHERE oc.id = v_comp.component_id;
          v_open := pg_catalog.round(v_item.fulfilled_qty * v_comp.factor, 4) - v_r;
          v_q := CASE WHEN p_qty IS NULL THEN v_open
                      ELSE pg_catalog.round(v_units * v_comp.factor, 4)
                           + coalesce((p_qty->>('c:' || v_comp.component_id::text))::numeric, 0) END;
        END IF;
        IF v_q < 0 OR v_q > v_open THEN
          RAISE EXCEPTION 'return exceeds shipped quantity' USING ERRCODE = 'OM049', DETAIL = 'quantity';
        END IF;
        CONTINUE WHEN v_q = 0;
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   p_bucket, v_q, 'return', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        IF v_comp.component_id IS NOT NULL THEN
          UPDATE public.order_item_components oc SET returned_qty = oc.returned_qty + v_q WHERE oc.id = v_comp.component_id;
        END IF;
      END LOOP;
      IF v_bundle THEN
        PERFORM app.order_line_sync_returned(p_tenant, v_item.id);
      ELSIF v_units > 0 THEN
        UPDATE public.order_items i SET returned_qty = i.returned_qty + v_units WHERE i.id = v_item.id;
      END IF;
      CONTINUE;
    END IF;

    CONTINUE WHEN v_units <= 0;

    -- A bundle line without snapshot rows would leave the warehouse with no stock movement at all. A marketplace order
    -- is still imported, flagged short.
    IF p_mode IN ('reserve', 'fulfil') AND NOT v_bundle AND EXISTS (
         SELECT 1 FROM public.products p WHERE p.tenant_id = p_tenant AND p.id = v_item.product_id AND p.is_bundle) THEN
      IF p_allow_short THEN
        v_short := true;
        CONTINUE;
      END IF;
      RAISE EXCEPTION 'bundle line has no components' USING ERRCODE = 'OM022', DETAIL = 'bundle_empty';
    END IF;

    IF p_mode = 'reserve' AND p_allow_short AND EXISTS (
         SELECT 1 FROM app.order_line_components(p_tenant, v_item.id) c
         LEFT JOIN public.stock_balances b
           ON b.tenant_id = p_tenant AND b.warehouse_id = v_order.warehouse_id AND b.product_id = c.product_id
         WHERE coalesce(b.available, 0) < pg_catalog.round(v_units * c.factor, 4)) THEN
      v_short := true;
      CONTINUE;
    END IF;

    FOR v_comp IN
      SELECT c.product_id, c.factor FROM app.order_line_components(p_tenant, v_item.id) c ORDER BY c.product_id
    LOOP
      v_q := pg_catalog.round(v_units * v_comp.factor, 4);
      CONTINUE WHEN v_q <= 0;
      IF p_mode = 'reserve' THEN
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'available', -v_q, 'reservation', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'reserved', v_q, 'reservation', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
      ELSIF p_mode = 'release' THEN
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'reserved', -v_q, 'release', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'available', v_q, 'release', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
      ELSIF p_mode = 'fulfil' THEN
        v_r := least(pg_catalog.round(v_item.reserved_qty * v_comp.factor, 4), v_q);
        IF v_r > 0 THEN
          v_leg := v_leg + 1;
          PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                     'reserved', -v_r, 'sale', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        END IF;
        IF v_q - v_r > 0 THEN
          v_leg := v_leg + 1;
          PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                     'available', -(v_q - v_r), 'sale', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
        END IF;
      ELSE
        v_leg := v_leg + 1;
        PERFORM app.stock_post_leg(p_tenant, p_op, p_key, v_leg, v_order.warehouse_id, v_comp.product_id,
                                   'reserved', v_q, 'sale_reversal', v_reason, NULL, 'order', v_ref, v_order.channel, NULL);
      END IF;
    END LOOP;

    UPDATE public.order_items i SET
      reserved_qty = CASE p_mode
        WHEN 'reserve' THEN i.reserved_qty + v_units
        WHEN 'release' THEN 0
        WHEN 'fulfil' THEN 0
        WHEN 'unfulfil' THEN i.reserved_qty + v_units
        ELSE i.reserved_qty END,
      fulfilled_qty = CASE p_mode
        WHEN 'fulfil' THEN i.fulfilled_qty + v_units
        WHEN 'unfulfil' THEN i.fulfilled_qty - v_units
        ELSE i.fulfilled_qty END
    WHERE i.id = v_item.id;
  END LOOP;

  last_leg := v_leg;
  short := v_short;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION app.order_ingest_one(p_tenant uuid, p_connection uuid, p_channel text, p_warehouse uuid, p_o jsonb)
 RETURNS text
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_ext text := pg_catalog.btrim(p_o->>'external_order_id');
  v_status text := p_o->>'status';
  v_ext_status text := pg_catalog.left(nullif(p_o->>'external_status', ''), 60);
  v_currency text := upper(p_o->>'currency');
  v_existing record;
  v_line jsonb;
  v_lines jsonb := '[]'::jsonb;
  v_n integer := 0;
  v_qty numeric; v_price numeric; v_tax numeric; v_total numeric; v_rate numeric;
  v_prod record;
  v_sub numeric := 0; v_tax_total numeric := 0; v_line_sum numeric := 0;
  v_ship numeric; v_disc numeric; v_grand numeric;
  v_id uuid;
  v_payment text := CASE WHEN p_o->>'payment_type' = 'cod' THEN 'cod' ELSE 'prepaid' END;
  v_customer jsonb := coalesce(p_o->'customer', '{}'::jsonb);
  v_op record;
  v_apply record;
  v_short boolean := false;
  v_key text;
BEGIN
  IF v_ext IS NULL OR v_ext !~ '^[[:print:]]{1,120}$' THEN
    RAISE EXCEPTION 'invalid external order id' USING ERRCODE = '22023', DETAIL = 'external_order_id';
  END IF;
  IF v_status IS NULL OR v_status NOT IN ('pending', 'confirmed', 'packed', 'shipped', 'delivered', 'cancelled', 'return_rto') THEN
    RAISE EXCEPTION 'invalid order status' USING ERRCODE = '22023', DETAIL = 'status';
  END IF;

  SELECT o.* INTO v_existing FROM public.orders o
  WHERE o.tenant_id = p_tenant AND o.channel = p_channel AND o.external_order_id = v_ext
  FOR UPDATE;

  IF NOT FOUND THEN
    IF v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' THEN
      RAISE EXCEPTION 'invalid currency' USING ERRCODE = '22023', DETAIL = 'currency';
    END IF;
    IF jsonb_typeof(p_o->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(p_o->'lines') NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'order lines required' USING ERRCODE = '22023', DETAIL = 'lines';
    END IF;
    FOR v_line IN SELECT * FROM jsonb_array_elements(p_o->'lines') LOOP
      v_n := v_n + 1;
      v_qty := app.json_decimal(v_line->'quantity', 'quantity');
      v_price := app.json_decimal(v_line->'unit_price', 'unit_price');
      v_tax := coalesce(app.json_decimal_opt(v_line->'tax_amount', 'tax_amount'), 0);
      v_total := app.json_decimal(v_line->'line_total', 'line_total');
      v_rate := least(greatest(coalesce(app.json_decimal_opt(v_line->'tax_rate', 'tax_rate'), 0), 0), 100);
      IF v_qty IS NULL OR v_qty <= 0 OR v_price IS NULL OR v_total IS NULL OR v_tax > v_total THEN
        RAISE EXCEPTION 'invalid order line' USING ERRCODE = '22023', DETAIL = 'lines';
      END IF;
      -- Mapped SKU -> catalog product (unmapped lines are kept without stock effect).
      SELECT p.id, p.sku, p.name, p.hsn_sac, p.uom INTO v_prod
      FROM public.sku_mappings m
      JOIN public.products p ON p.id = m.product_id AND p.tenant_id = m.tenant_id AND p.deleted_at IS NULL
      WHERE m.tenant_id = p_tenant AND m.channel_connection_id = p_connection
        AND m.external_sku = v_line->>'external_sku';
      v_lines := v_lines || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
        'line_no', v_n, 'product_id', v_prod.id, 'external_line_id', pg_catalog.left(v_line->>'external_line_id', 120),
        'external_sku', pg_catalog.left(v_line->>'external_sku', 120), 'sku', v_prod.sku,
        'name', pg_catalog.left(coalesce(v_prod.name, nullif(pg_catalog.btrim(v_line->>'name'), ''), v_line->>'external_sku', 'Item'), 300),
        'hsn_sac', CASE WHEN v_prod.hsn_sac ~ '^[0-9]{2,8}$' THEN v_prod.hsn_sac END,
        'uom', CASE WHEN v_prod.uom ~ '^[a-z]{1,10}$' THEN v_prod.uom END,
        'quantity', v_qty, 'unit_price', v_price, 'taxable_value', v_total - v_tax,
        'tax_rate', v_rate, 'tax_amount', v_tax, 'line_total', v_total)));
      v_sub := v_sub + (v_total - v_tax);
      v_tax_total := v_tax_total + v_tax;
      v_line_sum := v_line_sum + v_total;
    END LOOP;
    v_ship := coalesce(app.json_decimal_opt(p_o#>'{totals,shipping_total}', 'shipping_total'), 0);
    v_disc := coalesce(app.json_decimal_opt(p_o#>'{totals,discount_total}', 'discount_total'), 0);
    v_grand := coalesce(app.json_decimal_opt(p_o#>'{totals,grand_total}', 'grand_total'), v_line_sum + v_ship);

    v_id := app.order_insert(p_tenant, jsonb_build_object(
      'channel', p_channel, 'source', 'marketplace', 'external_order_id', v_ext, 'status', v_status,
      'external_status', v_ext_status, 'payment_type', v_payment,
      'payment_status', CASE WHEN v_payment = 'prepaid' THEN 'paid' ELSE 'unpaid' END,
      'warehouse_id', p_warehouse, 'channel_connection_id', p_connection, 'currency', v_currency, 'lenient_fx', true,
      'subtotal', v_sub, 'tax_total', v_tax_total, 'shipping_total', v_ship, 'discount_total', v_disc, 'grand_total', v_grand,
      'customer_name', pg_catalog.left(nullif(pg_catalog.btrim(v_customer->>'name'), ''), 200),
      'shipping_address', CASE WHEN jsonb_typeof(p_o->'shipping_address') = 'object'
                                    AND pg_catalog.char_length((p_o->'shipping_address')::text) <= 1000
                               THEN p_o->'shipping_address' END,
      'placed_at', p_o->>'placed_at', 'sla_due_at', p_o->>'sla_due_at'), v_lines);
    UPDATE public.orders o SET
      shipped_at = CASE WHEN v_status IN ('shipped', 'delivered') THEN pg_catalog.now() END,
      cancelled_at = CASE WHEN v_status = 'cancelled' THEN pg_catalog.now() END
    WHERE o.id = v_id;

    v_key := 'mko:' || pg_catalog.replace(v_id::text, '-', '');
    IF v_status IN ('pending', 'confirmed', 'packed') THEN
      SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_reserve', v_key || ':r', jsonb_build_object('order_id', v_id), NULL, NULL);
      SELECT * INTO v_apply FROM app.order_stock_apply(p_tenant, v_id, 'reserve', v_op.op_id, v_key || ':r', 0, true);
      v_short := v_apply.short;
    ELSIF v_status IN ('shipped', 'delivered') THEN
      BEGIN
        SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_fulfil', v_key || ':f', jsonb_build_object('order_id', v_id), NULL, NULL);
        SELECT * INTO v_apply FROM app.order_stock_apply(p_tenant, v_id, 'fulfil', v_op.op_id, v_key || ':f', 0);
      EXCEPTION WHEN SQLSTATE 'OM001' OR SQLSTATE 'OM022' THEN
        v_short := true;  -- shipped by the marketplace with no stock on record: flag for reconciliation
      END;
    END IF;
    IF v_short THEN
      UPDATE public.orders o SET stock_short = true WHERE o.id = v_id;
    END IF;
    RETURN 'created';
  END IF;

  -- Existing order: forward-only status sync.
  IF v_existing.status = v_status THEN
    UPDATE public.orders o SET external_status = coalesce(v_ext_status, o.external_status)
    WHERE o.id = v_existing.id AND o.external_status IS DISTINCT FROM coalesce(v_ext_status, o.external_status);
    RETURN 'unchanged';
  END IF;
  v_key := 'mko:' || pg_catalog.replace(v_existing.id::text, '-', '');

  IF v_status = 'cancelled' AND v_existing.status IN ('pending', 'confirmed', 'packed') THEN
    SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_release', v_key || ':c', jsonb_build_object('order_id', v_existing.id), 'marketplace cancellation', NULL);
    IF NOT v_op.replayed THEN
      PERFORM app.order_stock_apply(p_tenant, v_existing.id, 'release', v_op.op_id, v_key || ':c', 0);
    END IF;
    UPDATE public.orders o SET status = 'cancelled', cancelled_at = pg_catalog.now(), stock_short = false,
      cancel_reason = 'marketplace cancellation', external_status = coalesce(v_ext_status, o.external_status)
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  ELSIF v_status IN ('confirmed', 'packed') AND v_existing.status IN ('pending', 'confirmed') THEN
    UPDATE public.orders o SET status = v_status, external_status = coalesce(v_ext_status, o.external_status),
      confirmed_at = coalesce(o.confirmed_at, pg_catalog.now()),
      packed_at = CASE WHEN v_status = 'packed' THEN pg_catalog.now() ELSE o.packed_at END
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  ELSIF v_status IN ('shipped', 'delivered') AND v_existing.status IN ('pending', 'confirmed', 'packed') THEN
    BEGIN
      SELECT * INTO v_op FROM app.stock_begin_op(p_tenant, 'order_fulfil', v_key || ':f', jsonb_build_object('order_id', v_existing.id), NULL, NULL);
      IF NOT v_op.replayed THEN
        PERFORM app.order_stock_apply(p_tenant, v_existing.id, 'fulfil', v_op.op_id, v_key || ':f', 0);
      END IF;
      v_short := false;
    EXCEPTION WHEN SQLSTATE 'OM001' OR SQLSTATE 'OM022' THEN
      v_short := true;
    END;
    UPDATE public.orders o SET status = v_status, external_status = coalesce(v_ext_status, o.external_status),
      shipped_at = pg_catalog.now(), delivered_at = CASE WHEN v_status = 'delivered' THEN pg_catalog.now() END,
      stock_short = v_short
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  ELSIF v_status = 'delivered' AND v_existing.status = 'shipped' THEN
    UPDATE public.orders o SET status = 'delivered', delivered_at = pg_catalog.now(),
      external_status = coalesce(v_ext_status, o.external_status)
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  ELSIF v_status = 'return_rto' AND v_existing.status IN ('shipped', 'delivered') THEN
    -- No automatic restock: the warehouse inspects the parcel and records rpc_stock_return
    -- against this order (resellable vs damaged).
    UPDATE public.orders o SET status = 'return_rto', returned_at = pg_catalog.now(),
      external_status = coalesce(v_ext_status, o.external_status)
    WHERE o.id = v_existing.id;
    RETURN 'updated';
  END IF;
  -- Backward / unsupported move (e.g. a cancellation after dispatch): keep ours, record theirs.
  UPDATE public.orders o SET external_status = pg_catalog.left(coalesce(v_ext_status, v_status), 60)
  WHERE o.id = v_existing.id;
  RETURN 'conflict';
END;
$function$;

-- ===========================================================================
-- F. Catalog import: classified SKUs stay as classified
-- ===========================================================================

CREATE OR REPLACE FUNCTION app.rpc_catalog_import(p_rows jsonb, p_commit boolean, p_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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
  v_bundle jsonb;
  v_c jsonb;
  v_csku text;
  v_cqty numeric;
  v_ckeys text[];
  v_comps jsonb;
  v_live integer;
  v_live_prod record;
  v_batch_kind text;
  v_deleted boolean;
  v_pairs text[] := '{}';
  v_new_skus text[] := '{}';
  v_batch_skus jsonb := '{}'::jsonb;   -- lower(sku) -> 'simple' | 'bundle' | 'ambiguous' (valid creates only)
  v_barcodes text[] := '{}';
  v_created jsonb := '{}'::jsonb;
  v_plan jsonb := '[]'::jsonb;
  v_plan2 jsonb := '[]'::jsonb;
  v_out_rows jsonb := '{}'::jsonb;
  v_final jsonb := '[]'::jsonb;
  v_creates integer := 0;
  v_bundle_creates integer := 0;
  v_bundle_updates integer := 0;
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

  -- Hold every existing SKU this file names (rows and recipe components) before it is classified, in id order, so none
  -- can be deleted or change type before the rows are applied. Bundles whose recipe changes are written later.
  IF p_commit THEN
    FOR v_prod IN
      SELECT p.id, bool_or(k.recipe) AS recipe
      FROM (
        SELECT pg_catalog.lower(pg_catalog.btrim(e.value->>'sku')) AS sku, pg_catalog.jsonb_typeof(e.value->'bundle_items') = 'array' AS recipe
        FROM pg_catalog.jsonb_array_elements(p_rows) e
        UNION ALL
        SELECT pg_catalog.lower(pg_catalog.btrim(c.value->>'sku')), false
        FROM pg_catalog.jsonb_array_elements(p_rows) e
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
          CASE WHEN pg_catalog.jsonb_typeof(e.value->'bundle_items') = 'array' THEN e.value->'bundle_items' ELSE '[]'::jsonb END) c
      ) k
      JOIN public.products p ON p.tenant_id = v_tenant AND pg_catalog.lower(p.sku) = k.sku AND p.deleted_at IS NULL
      GROUP BY p.id ORDER BY p.id
    LOOP
      IF v_prod.recipe THEN
        PERFORM 1 FROM public.products p WHERE p.tenant_id = v_tenant AND p.id = v_prod.id FOR UPDATE;
      ELSE
        PERFORM 1 FROM public.products p WHERE p.tenant_id = v_tenant AND p.id = v_prod.id FOR SHARE;
      END IF;
    END LOOP;
  END IF;

  -- Default warehouse for blank warehouse_code: the workspace's first location (onboarding's).
  SELECT w.id, w.code INTO v_default
  FROM public.warehouses w WHERE w.tenant_id = v_tenant
  ORDER BY w.created_at, w.code LIMIT 1;

  -- Remaining SKU room (the products_20_plan_quota trigger re-checks under its lock on insert).
  SELECT app.effective_limit(v_tenant, 'skus', p.max_skus) INTO v_limit
  FROM public.subscriptions s JOIN public.plans p ON p.id = s.plan_id
  WHERE s.tenant_id = v_tenant AND s.status IN ('trialing', 'active', 'past_due')
  ORDER BY s.created_at DESC LIMIT 1;
  SELECT count(*) INTO v_used FROM public.products pr WHERE pr.tenant_id = v_tenant AND pr.deleted_at IS NULL;
  v_room := CASE WHEN v_limit IS NULL THEN NULL ELSE GREATEST(v_limit - v_used, 0) END;

  -- ---------------------------------------------------------------- classify (pass 1: every row)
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
    -- Recipe shape: 1..50 {sku, whole quantity 1..9999}.
    v_bundle := CASE WHEN pg_catalog.jsonb_typeof(v_r->'bundle_items') = 'array' THEN v_r->'bundle_items' END;
    IF v_r ? 'bundle_items' AND pg_catalog.jsonb_typeof(v_r->'bundle_items') NOT IN ('array', 'null') THEN
      RAISE EXCEPTION 'invalid bundle items' USING ERRCODE = '22023', DETAIL = 'bundle_items';
    END IF;
    IF v_bundle IS NOT NULL THEN
      IF pg_catalog.jsonb_array_length(v_bundle) NOT BETWEEN 1 AND 50 THEN
        RAISE EXCEPTION 'invalid bundle items' USING ERRCODE = '22023', DETAIL = 'bundle_items';
      END IF;
      FOR v_c IN SELECT x.value FROM pg_catalog.jsonb_array_elements(v_bundle) x LOOP
        IF pg_catalog.jsonb_typeof(v_c) <> 'object'
           OR pg_catalog.btrim(coalesce(v_c->>'sku', '')) !~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$'
           OR coalesce(v_c->>'quantity', '') !~ '^[0-9]{1,4}$'
           OR (v_c->>'quantity')::integer NOT BETWEEN 1 AND 9999 THEN
          RAISE EXCEPTION 'invalid bundle items' USING ERRCODE = '22023', DETAIL = 'bundle_items';
        END IF;
      END LOOP;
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
    IF v_bundle IS NOT NULL AND v_qty IS NOT NULL THEN
      v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'bundle_not_stockable');
    END IF;

    v_has_meta := coalesce(v_r->>'name', v_r->>'category', v_r->>'barcode', v_r->>'uom', v_r->>'cost_price',
                           v_r->>'mrp', v_r->>'selling_price', v_r->>'tax_code', v_r->>'weight_kg') IS NOT NULL;

    SELECT p.id, p.is_bundle, p.track_inventory INTO v_prod
    FROM public.products p
    WHERE p.tenant_id = v_tenant AND p.sku = v_sku AND p.deleted_at IS NULL;
    v_found := FOUND;

    IF v_found AND v_prod.is_bundle THEN
      -- Existing bundle: recipe update (bundle_items) or nothing; it never holds stock.
      v_pid := v_prod.id;
      IF v_qty IS NOT NULL AND v_bundle IS NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'bundle_not_stockable');
      END IF;
      IF v_has_meta THEN
        v_warnings := v_warnings || '"metadata_ignored"'::jsonb;
      END IF;
      v_action := CASE WHEN v_bundle IS NOT NULL THEN 'bundle_update' ELSE 'noop' END;
      IF v_bundle IS NULL AND v_qty IS NULL THEN
        v_warnings := v_warnings || '"no_stock_qty"'::jsonb;
      END IF;
    ELSIF v_found OR v_sku = ANY (v_new_skus) THEN
      -- Existing SKU (or one created by an earlier row): stock-in only, metadata never overwritten.
      IF v_bundle IS NOT NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'bundle_type_change');
      ELSIF NOT v_found AND v_batch_skus->>pg_catalog.lower(v_sku) = 'bundle' AND v_qty IS NOT NULL THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'stock_qty', 'code', 'bundle_not_stockable');
      END IF;
      IF v_found AND NOT v_prod.track_inventory THEN
        v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'sku', 'code', 'not_stockable');
      END IF;
      IF v_found THEN
        v_pid := v_prod.id;
      END IF;
      IF v_has_meta THEN
        v_warnings := v_warnings || '"metadata_ignored"'::jsonb;
      END IF;
      v_action := CASE WHEN v_qty IS NULL THEN 'noop' ELSE 'stock_in' END;
      -- A recipe on a simple SKU is the user's intent: report the error alone, not "nothing to do".
      IF v_qty IS NULL AND v_bundle IS NULL THEN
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
      v_batch_skus := v_batch_skus || pg_catalog.jsonb_build_object(pg_catalog.lower(v_sku),
        CASE WHEN v_batch_skus ? pg_catalog.lower(v_sku) THEN 'ambiguous'
             WHEN v_bundle IS NOT NULL THEN 'bundle' ELSE 'simple' END);
      IF v_bundle IS NOT NULL THEN
        v_bundle_creates := v_bundle_creates + 1;
      END IF;
      IF v_r->>'barcode' IS NOT NULL THEN
        v_barcodes := v_barcodes || (v_r->>'barcode');
      END IF;
      IF v_qty IS NOT NULL THEN
        v_units := v_units + v_qty;
      END IF;
    ELSIF v_action = 'bundle_update' THEN
      v_bundle_updates := v_bundle_updates + 1;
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
      'product_id', v_pid, 'errors', v_errors, 'warnings', v_warnings,
      'is_bundle', v_bundle IS NOT NULL OR (v_found AND v_prod.is_bundle), 'bundle_items', NULL);
    v_plan := v_plan || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('res', v_res, 'in', v_r, 'wh_id', v_wh_id, 'qty', v_qty, 'bundle', v_bundle));
  END LOOP;

  -- ---------------------------------------------------------------- classify (pass 2: recipes)
  FOR v_e IN SELECT e.value FROM pg_catalog.jsonb_array_elements(v_plan) e LOOP
    v_res := v_e->'res';
    v_bundle := CASE WHEN pg_catalog.jsonb_typeof(v_e->'bundle') = 'array' THEN v_e->'bundle' END;
    IF v_bundle IS NOT NULL THEN
      v_errors := '[]'::jsonb;
      v_ckeys := '{}';
      v_comps := '[]'::jsonb;
      FOR v_c IN SELECT x.value FROM pg_catalog.jsonb_array_elements(v_bundle) x LOOP
        v_csku := pg_catalog.btrim(v_c->>'sku');
        v_cqty := (v_c->>'quantity')::numeric;
        IF pg_catalog.lower(v_csku) = pg_catalog.lower(v_res->>'sku') THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_self', 'sku', v_csku);
          CONTINUE;
        END IF;
        IF pg_catalog.lower(v_csku) = ANY (v_ckeys) THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_duplicate', 'sku', v_csku);
          CONTINUE;
        END IF;
        v_ckeys := v_ckeys || pg_catalog.lower(v_csku);
        SELECT count(*) INTO v_live FROM public.products p
        WHERE p.tenant_id = v_tenant AND pg_catalog.lower(p.sku) = pg_catalog.lower(v_csku) AND p.deleted_at IS NULL;
        v_batch_kind := v_batch_skus->>pg_catalog.lower(v_csku);
        IF (v_live + (CASE WHEN v_batch_kind IS NULL THEN 0 ELSE 1 END)) > 1 OR v_batch_kind = 'ambiguous' THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_ambiguous', 'sku', v_csku);
        ELSIF v_live = 1 THEN
          SELECT p.id, p.sku, p.is_bundle, p.track_inventory INTO v_live_prod FROM public.products p
          WHERE p.tenant_id = v_tenant AND pg_catalog.lower(p.sku) = pg_catalog.lower(v_csku) AND p.deleted_at IS NULL;
          IF v_live_prod.is_bundle THEN
            v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_is_bundle', 'sku', v_csku);
          ELSIF NOT v_live_prod.track_inventory THEN
            v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_not_stockable', 'sku', v_csku);
          ELSE
            v_comps := v_comps || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
              'sku', v_live_prod.sku, 'product_id', v_live_prod.id, 'quantity', v_cqty::integer));
          END IF;
        ELSIF v_batch_kind = 'bundle' THEN
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items', 'code', 'component_is_bundle', 'sku', v_csku);
        ELSIF v_batch_kind = 'simple' THEN
          SELECT s INTO v_csku FROM pg_catalog.unnest(v_new_skus) s WHERE pg_catalog.lower(s) = pg_catalog.lower(v_csku) LIMIT 1;
          v_comps := v_comps || pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object(
            'sku', v_csku, 'product_id', NULL, 'quantity', v_cqty::integer));
        ELSE
          v_deleted := EXISTS (SELECT 1 FROM public.products p
                               WHERE p.tenant_id = v_tenant AND pg_catalog.lower(p.sku) = pg_catalog.lower(v_csku));
          v_errors := v_errors || pg_catalog.jsonb_build_object('field', 'bundle_items',
            'code', CASE WHEN v_deleted THEN 'component_deleted' ELSE 'component_not_found' END, 'sku', v_csku);
        END IF;
      END LOOP;

      IF pg_catalog.jsonb_array_length(v_errors) > 0 THEN
        IF v_res->>'action' = 'create' THEN
          v_creates := v_creates - 1;
          v_bundle_creates := v_bundle_creates - 1;
        ELSIF v_res->>'action' = 'bundle_update' THEN
          v_bundle_updates := v_bundle_updates - 1;
        END IF;
        IF v_res->>'action' <> 'error' THEN
          v_err := v_err + 1;
        END IF;
        v_res := v_res || pg_catalog.jsonb_build_object('action', 'error', 'errors', (v_res->'errors') || v_errors);
      ELSE
        v_res := pg_catalog.jsonb_set(v_res, '{bundle_items}', v_comps);
        -- Same recipe as today: nothing to change.
        IF v_res->>'action' = 'bundle_update' AND NOT EXISTS (
             SELECT 1 FROM (
               SELECT (x->>'product_id')::uuid AS pid, (x->>'quantity')::numeric AS q FROM pg_catalog.jsonb_array_elements(v_comps) x
             ) n FULL JOIN (
               SELECT b.component_product_id AS pid, b.quantity AS q FROM public.product_bundle_items b
               WHERE b.tenant_id = v_tenant AND b.bundle_product_id = (v_res->>'product_id')::uuid
             ) o ON o.pid = n.pid
             WHERE n.pid IS NULL OR o.pid IS NULL OR n.q <> o.q) THEN
          v_bundle_updates := v_bundle_updates - 1;
          v_noop := v_noop + 1;
          v_res := v_res || pg_catalog.jsonb_build_object('action', 'noop',
                                                          'warnings', (v_res->'warnings') || '"bundle_unchanged"'::jsonb);
        END IF;
      END IF;
    END IF;
    v_plan2 := v_plan2 || pg_catalog.jsonb_build_array(v_e || pg_catalog.jsonb_build_object('res', v_res));
  END LOOP;
  v_plan := v_plan2;

  v_summary := pg_catalog.jsonb_build_object(
    'total_rows', pg_catalog.jsonb_array_length(p_rows), 'create', v_creates, 'stock_in', v_stock,
    'noop', v_noop, 'errors', v_err, 'units_in', v_units::numeric(14, 4)::text,
    'bundle_create', v_bundle_creates, 'bundle_update', v_bundle_updates);

  IF NOT p_commit OR v_err > 0 THEN
    SELECT coalesce(pg_catalog.jsonb_agg(e->'res' ORDER BY (e->'res'->>'row')::integer), '[]'::jsonb)
      INTO v_final FROM pg_catalog.jsonb_array_elements(v_plan) e;
    RETURN pg_catalog.jsonb_build_object(
      'status', CASE WHEN p_commit THEN 'rejected' ELSE 'preview' END,
      'batch_id', NULL, 'summary', v_summary, 'rows', v_final);
  END IF;

  -- ---------------------------------------------------------------- apply 1: simple creates
  FOR v_e IN SELECT e.value FROM pg_catalog.jsonb_array_elements(v_plan) e
             WHERE e.value->'res'->>'action' = 'create' AND pg_catalog.jsonb_typeof(e.value->'bundle') IS DISTINCT FROM 'array'
             ORDER BY (e.value->'res'->>'row')::integer LOOP
    v_r := v_e->'in';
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
  END LOOP;

  -- ---------------------------------------------------------------- apply 2: stock-ins, lock order
  FOR v_e IN
    SELECT e.value || pg_catalog.jsonb_build_object('pid', coalesce(e.value->'res'->>'product_id', v_created->>(e.value->'in'->>'sku'))) AS value
    FROM pg_catalog.jsonb_array_elements(v_plan) e
    WHERE e.value->'res'->>'action' IN ('create', 'stock_in') AND nullif(e.value->>'qty', '') IS NOT NULL
    ORDER BY (e.value->>'wh_id')::uuid, coalesce(e.value->'res'->>'product_id', v_created->>(e.value->'in'->>'sku'))::uuid
  LOOP
    PERFORM app.rpc_stock_adjust(
      (v_e->>'wh_id')::uuid, (v_e->>'pid')::uuid, 'available'::public.stock_bucket, (v_e->>'qty')::numeric,
      CASE WHEN v_e->'res'->>'action' = 'create' THEN 'opening' ELSE 'receipt' END,
      coalesce(nullif(pg_catalog.btrim(v_e->'in'->>'reason'), ''), 'CSV import'), NULL,
      p_key || ':r' || (v_e->'res'->>'row'));
  END LOOP;

  -- ---------------------------------------------------------------- apply 3: bundles
  FOR v_e IN SELECT e.value FROM pg_catalog.jsonb_array_elements(v_plan) e
             WHERE e.value->'res'->>'action' IN ('create', 'bundle_update') AND pg_catalog.jsonb_typeof(e.value->'bundle') = 'array'
             ORDER BY (e.value->'res'->>'row')::integer LOOP
    v_r := v_e->'in';
    v_res := v_e->'res';
    IF v_res->>'action' = 'create' THEN
      INSERT INTO public.products (
        tenant_id, sku, name, category, barcode, uom, cost_price, mrp, selling_price, tax_code, weight_kg,
        is_bundle, track_inventory
      ) VALUES (
        v_tenant, v_r->>'sku', pg_catalog.btrim(v_r->>'name'), v_r->>'category', v_r->>'barcode',
        coalesce(v_r->>'uom', 'ea'), (v_r->>'cost_price')::numeric, (v_r->>'mrp')::numeric,
        (v_r->>'selling_price')::numeric, v_r->>'tax_code', (v_r->>'weight_kg')::numeric, true, false
      )
      RETURNING id INTO v_pid;
      v_created := v_created || pg_catalog.jsonb_build_object(v_r->>'sku', v_pid);
    ELSE
      v_pid := (v_res->>'product_id')::uuid;
      PERFORM 1 FROM public.products p WHERE p.tenant_id = v_tenant AND p.id = v_pid AND p.deleted_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'sku';
      END IF;
      DELETE FROM public.product_bundle_items b WHERE b.tenant_id = v_tenant AND b.bundle_product_id = v_pid;
    END IF;
    INSERT INTO public.product_bundle_items (tenant_id, bundle_product_id, component_product_id, quantity)
    SELECT v_tenant, v_pid, coalesce((x->>'product_id')::uuid, (v_created->>(x->>'sku'))::uuid), (x->>'quantity')::numeric
    FROM pg_catalog.jsonb_array_elements(v_res->'bundle_items') x;
  END LOOP;

  -- Results in row order, with the ids of everything created.
  FOR v_e IN SELECT e.value FROM pg_catalog.jsonb_array_elements(v_plan) e ORDER BY (e.value->'res'->>'row')::integer LOOP
    v_res := v_e->'res';
    IF v_res->>'product_id' IS NULL AND v_created ? (v_res->>'sku') THEN
      v_res := pg_catalog.jsonb_set(v_res, '{product_id}', v_created->(v_res->>'sku'));
    END IF;
    IF pg_catalog.jsonb_typeof(v_res->'bundle_items') = 'array' THEN
      SELECT pg_catalog.jsonb_agg(CASE WHEN x->>'product_id' IS NULL
               THEN pg_catalog.jsonb_set(x, '{product_id}', v_created->(x->>'sku')) ELSE x END)
        INTO v_comps FROM pg_catalog.jsonb_array_elements(v_res->'bundle_items') x;
      v_res := pg_catalog.jsonb_set(v_res, '{bundle_items}', v_comps);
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
$function$;

-- ===========================================================================
-- G. Seller snapshot: registered address and support contact
-- ===========================================================================

-- The business profile stores camelCase keys, documents read snake_case. NULL until something besides the country is set.
CREATE FUNCTION app.seller_address(p jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN a - 'country_code' <> '{}'::jsonb THEN a END
  FROM (SELECT jsonb_strip_nulls(jsonb_build_object(
    'line1', nullif(pg_catalog.btrim(p->>'line1'), ''), 'line2', nullif(pg_catalog.btrim(p->>'line2'), ''),
    'city', nullif(pg_catalog.btrim(p->>'city'), ''), 'region', nullif(pg_catalog.btrim(p->>'region'), ''),
    'postal_code', nullif(pg_catalog.btrim(coalesce(p->>'postalCode', p->>'postal_code')), ''),
    'country_code', nullif(pg_catalog.btrim(coalesce(p->>'countryCode', p->>'country_code')), ''))) AS a) x;
$$;

-- Read back from the GST charged: IGST = inter-state, CGST = intra-state. Without GST the buyer country decides, and an
-- untaxed sale inside India counts as intra-state. GSTR-1 sorts invoices by this, so it must not contradict the tax lines.
CREATE FUNCTION app.supply_type(p_regime text, p_breakdown jsonb, p_buyer_country text, p_seller_country text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_regime = 'IN_GST' AND p_breakdown @> '[{"code": "IGST"}]' THEN 'inter_state'
    WHEN p_regime = 'IN_GST' AND p_breakdown @> '[{"code": "CGST"}]' THEN 'intra_state'
    WHEN p_buyer_country IS DISTINCT FROM p_seller_country THEN 'export'
    WHEN p_regime = 'IN_GST' THEN 'intra_state'
    ELSE 'domestic' END;
$$;

CREATE OR REPLACE FUNCTION app.invoice_from_order(p_tenant uuid, p_order uuid, p_type text, p_series text, p_status text, p_due date, p_notes text, p_paid numeric)
 RETURNS TABLE(invoice_id uuid, invoice_number text)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_o record;
  v_t record;
  v_tp record;
  v_acct record;
  v_wh record;
  v_number text;
  v_id uuid;
  v_base text;
  v_rate numeric;
  v_minor integer;
  v_lines jsonb;
  v_supply text;
  v_buyer jsonb;
  v_seller jsonb;
  v_buyer_country text;
BEGIN
  SELECT o.* INTO v_o FROM public.orders o WHERE o.tenant_id = p_tenant AND o.id = p_order;
  SELECT t.name, t.legal_name, t.country_code, t.invoice_footer, t.registered_address, t.support_email, t.support_phone INTO v_t FROM public.tenants t WHERE t.id = p_tenant;
  SELECT tp.* INTO v_tp FROM app.doc_tax_profile(p_tenant, v_o.tax_profile_id) tp;
  SELECT w.name, w.address INTO v_wh FROM public.warehouses w WHERE w.tenant_id = p_tenant AND w.id = v_o.warehouse_id;
  -- Unconditional SELECT INTO: with no account the record is assigned all-NULL fields (safe to read).
  SELECT a.* INTO v_acct FROM public.b2b_accounts a WHERE a.tenant_id = p_tenant AND a.id = v_o.b2b_account_id;

  v_base := app.tenant_base_currency(p_tenant);
  v_rate := CASE WHEN v_o.source = 'quote' AND v_o.exchange_rate IS NOT NULL AND v_o.base_currency = v_base
                 THEN v_o.exchange_rate ELSE app.fx_rate(p_tenant, v_o.currency, v_base) END;
  v_minor := app.currency_minor_units(v_base);
  v_number := app.doc_next_number(p_tenant, p_series);

  v_buyer_country := coalesce(v_acct.country_code, nullif(v_o.billing_address->>'country_code', ''), v_t.country_code);
  v_buyer := jsonb_strip_nulls(jsonb_build_object(
    'name', coalesce(v_acct.legal_name, v_acct.name, v_o.customer_name),
    'tax_id', coalesce(v_acct.tax_id, v_o.customer_tax_id),
    'tax_id_type', v_acct.tax_id_type,
    'email', coalesce(v_acct.email, v_o.customer_email),
    'phone', coalesce(v_acct.phone, v_o.customer_phone),
    'country_code', v_buyer_country,
    'billing_address', CASE WHEN v_o.billing_address <> '{}'::jsonb THEN v_o.billing_address ELSE v_acct.billing_address END,
    'shipping_address', CASE WHEN v_o.shipping_address <> '{}'::jsonb THEN v_o.shipping_address ELSE v_acct.shipping_address END));
  v_seller := jsonb_strip_nulls(jsonb_build_object(
    'name', v_t.name, 'legal_name', v_t.legal_name, 'country_code', v_t.country_code,
    'tax_id', v_tp.config->>'tax_id', 'home_region', v_tp.config->>'home_region', 'eori', v_tp.config->>'eori',
    'address', app.seller_address(v_t.registered_address), 'support_email', v_t.support_email, 'support_phone', v_t.support_phone,
    'ship_from', v_wh.name, 'ship_from_address', v_wh.address, 'footer', v_t.invoice_footer));

  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'taxable_value', i.taxable_value, 'tax_components', i.tax_components) ORDER BY i.line_no), '[]'::jsonb)
    INTO v_lines
  FROM public.order_items i WHERE i.tenant_id = p_tenant AND i.order_id = p_order;

  -- Same precedence as the tax engine's caller: account, shipping, billing, own country. The printed buyer country stays billing.
  v_supply := app.supply_type(v_tp.tax_regime, app.doc_tax_breakdown(v_lines),
    coalesce(v_acct.country_code, nullif(v_o.shipping_address->>'country_code', ''), nullif(v_o.billing_address->>'country_code', ''),
             v_t.country_code), v_t.country_code);

  INSERT INTO public.invoices (
    tenant_id, order_id, invoice_number, invoice_type, status, source, series_key, channel, b2b_account_id,
    buyer, seller, place_of_supply, supply_type, reverse_charge, tax_regime, tax_profile_id, prices_include_tax,
    currency, base_currency, exchange_rate, subtotal, discount_total, tax_total, shipping_total, rounding_adjustment,
    grand_total, base_subtotal, base_tax_total, base_grand_total, amount_paid, tax_breakdown,
    due_date, credit_terms, notes, pos_session_id, created_by, issued_at
  ) VALUES (
    p_tenant, p_order, v_number, p_type, p_status, 'erp', p_series, v_o.channel, v_o.b2b_account_id,
    v_buyer, v_seller, v_o.place_of_supply, v_supply,
    coalesce((v_o.metadata->>'reverse_charge')::boolean, false), v_tp.tax_regime, v_tp.id, v_o.prices_include_tax,
    v_o.currency, v_base, v_rate, v_o.subtotal, v_o.discount_total, v_o.tax_total, v_o.shipping_total, v_o.rounding_adjustment,
    v_o.grand_total,
    pg_catalog.round(v_o.subtotal * v_rate, v_minor), pg_catalog.round(v_o.tax_total * v_rate, v_minor),
    pg_catalog.round(v_o.grand_total * v_rate, v_minor), coalesce(p_paid, 0), app.doc_tax_breakdown(v_lines),
    p_due, v_acct.credit_terms, nullif(pg_catalog.btrim(p_notes), ''), v_o.pos_session_id, app.current_app_user_id(),
    CASE WHEN p_status = 'draft' THEN NULL ELSE pg_catalog.now() END
  )
  RETURNING id INTO v_id;

  INSERT INTO public.invoice_items (
    tenant_id, invoice_id, line_no, order_item_id, product_id, sku, description, hsn_sac, uom, quantity, unit_price,
    discount, taxable_value, tax_rate, tax_amount, tax_components, line_total
  )
  SELECT p_tenant, v_id, i.line_no, i.id, i.product_id, i.sku, i.name, i.hsn_sac, i.uom, i.quantity, i.unit_price,
         i.discount, i.taxable_value, i.tax_rate, i.tax_amount, i.tax_components, i.line_total
  FROM public.order_items i WHERE i.tenant_id = p_tenant AND i.order_id = p_order;

  invoice_id := v_id;
  invoice_number := v_number;
  RETURN NEXT;
END;
$function$;

-- Invoices issued before this migration: billing country alone decided, whatever tax was charged. Countries come from the
-- snapshots on the invoice (an account's country was stored as the buyer country), so later profile edits do not count.
UPDATE public.invoices i SET supply_type = s.supply_type
FROM (
  SELECT x.id, app.supply_type(x.tax_regime, x.tax_breakdown,
           coalesce(CASE WHEN a.country_code IS NOT NULL THEN x.buyer->>'country_code' END, nullif(o.shipping_address->>'country_code', ''),
                    nullif(o.billing_address->>'country_code', ''), x.seller->>'country_code', t.country_code),
           coalesce(x.seller->>'country_code', t.country_code)) AS supply_type
  FROM public.invoices x
  JOIN public.tenants t ON t.id = x.tenant_id
  JOIN public.orders o ON o.tenant_id = x.tenant_id AND o.id = x.order_id
  LEFT JOIN public.b2b_accounts a ON a.tenant_id = x.tenant_id AND a.id = x.b2b_account_id
  WHERE x.source = 'erp' AND x.tax_regime IS NOT NULL
) s
WHERE i.id = s.id AND i.supply_type IS DISTINCT FROM s.supply_type;

CREATE OR REPLACE FUNCTION app.public_quote_get(p_slug text, p_token_hash text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_ref record;
  v_q public.quotations;
  v_t record;
  v_tp record;
  v_seller jsonb;
BEGIN
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'public quote access refused inside a tenant request' USING ERRCODE = '42501';
  END IF;
  SELECT r.tenant_id, r.quotation_id INTO v_ref FROM app.public_quote_resolve(p_slug, p_token_hash) r;
  IF v_ref.quotation_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.set_config('app.public_link_tenant', v_ref.tenant_id::text, true);
  SELECT q.* INTO v_q FROM public.quotations q WHERE q.tenant_id = v_ref.tenant_id AND q.id = v_ref.quotation_id;
  SELECT t.name, t.legal_name, t.country_code, t.quote_footer, t.accent_color, t.logo_path, t.timezone, t.registered_address, t.support_email,
         t.support_phone INTO v_t
  FROM public.tenants t WHERE t.id = v_ref.tenant_id;
  v_seller := jsonb_build_object('name', v_t.name, 'legal_name', v_t.legal_name, 'country_code', v_t.country_code,
                                 'accent_color', v_t.accent_color, 'address', app.seller_address(v_t.registered_address),
                                 'support_email', v_t.support_email, 'support_phone', v_t.support_phone);
  IF v_q.status IN ('sent', 'revision_requested') AND v_q.expires_at <= pg_catalog.now() THEN
    RETURN jsonb_build_object('state', 'expired', 'quote_number', v_q.quote_number, 'expires_at', v_q.expires_at, 'seller', v_seller,
      'server', jsonb_build_object('tenant_id', v_ref.tenant_id, 'logo_path', v_t.logo_path, 'timezone', v_t.timezone, 'images', '[]'::jsonb));
  END IF;
  SELECT tp.config INTO v_tp FROM public.tax_profiles tp WHERE tp.tenant_id = v_ref.tenant_id AND tp.id = v_q.tax_profile_id;
  RETURN jsonb_build_object(
    'state', CASE v_q.status WHEN 'sent' THEN 'open' WHEN 'converted' THEN 'accepted' ELSE v_q.status END,
    'quote_number', v_q.quote_number, 'revision', v_q.revision, 'sent_at', v_q.sent_at, 'expires_at', v_q.expires_at,
    'accepted_at', v_q.accepted_at, 'accepted_by_name', v_q.accepted_by_name, 'buyer_message', v_q.buyer_message,
    'seller', v_seller || jsonb_build_object('tax_id', v_tp.config->>'tax_id', 'footer', v_t.quote_footer),
    'buyer', v_q.buyer, 'billing_address', v_q.billing_address, 'shipping_address', v_q.shipping_address,
    'currency', v_q.currency, 'tax_regime', v_q.tax_regime, 'prices_include_tax', v_q.prices_include_tax,
    'place_of_supply', v_q.place_of_supply, 'reverse_charge', v_q.reverse_charge,
    'buyer_notes', v_q.buyer_notes, 'terms', v_q.terms, 'show_images', v_q.show_images, 'show_mrp', v_q.show_mrp,
    'subtotal', v_q.subtotal::text, 'discount_total', v_q.discount_total::text, 'tax_total', v_q.tax_total::text,
    'rounding_adjustment', v_q.rounding_adjustment::text, 'grand_total', v_q.grand_total::text,
    'tax_breakdown', (SELECT coalesce(jsonb_agg(jsonb_build_object('code', b->>'code', 'rate', b->>'rate',
        'taxable_value', b->>'taxable_value', 'amount', b->>'amount')), '[]'::jsonb)
      FROM jsonb_array_elements(app.doc_tax_breakdown((
        SELECT coalesce(jsonb_agg(jsonb_build_object('taxable_value', i.taxable_value, 'tax_components', i.tax_components)), '[]'::jsonb)
        FROM public.quotation_items i WHERE i.tenant_id = v_q.tenant_id AND i.quotation_id = v_q.id))) b),
    'lines', (SELECT coalesce(jsonb_agg(jsonb_build_object(
        'line_no', i.line_no, 'sku', i.sku, 'description', i.description, 'hsn_sac', i.hsn_sac, 'uom', i.uom,
        'quantity', i.quantity::text, 'mrp', CASE WHEN v_q.show_mrp THEN i.mrp::text END, 'unit_price', i.buyer_unit_price::text,
        'discount', i.discount::text, 'taxable_value', i.taxable_value::text, 'tax_rate', i.tax_rate::text,
        'tax_amount', i.tax_amount::text, 'line_total', i.line_total::text) ORDER BY i.line_no), '[]'::jsonb)
      FROM public.quotation_items i WHERE i.tenant_id = v_q.tenant_id AND i.quotation_id = v_q.id),
    'server', jsonb_build_object('tenant_id', v_ref.tenant_id, 'logo_path', v_t.logo_path, 'timezone', v_t.timezone,
      'images', CASE WHEN v_q.show_images THEN (
        SELECT coalesce(jsonb_agg(jsonb_build_object('line_no', i.line_no, 'path', pi.storage_path) ORDER BY i.line_no), '[]'::jsonb)
        FROM public.quotation_items i
        CROSS JOIN LATERAL (SELECT x.storage_path FROM public.product_images x
                            WHERE x.tenant_id = i.tenant_id AND x.product_id = i.product_id
                            ORDER BY x.sort_order, x.created_at LIMIT 1) pi
        WHERE i.tenant_id = v_q.tenant_id AND i.quotation_id = v_q.id)
        ELSE '[]'::jsonb END));
END;
$function$;

-- ===========================================================================
-- H. Credit notes, cash refunds and POS sessions
-- ===========================================================================

-- Order before invoice, the order invoice issue and credit notes use.
CREATE OR REPLACE FUNCTION app.rpc_payment_record(p_invoice_id uuid, p_method text, p_amount numeric, p_reference text, p_external_payment_id text, p_idempotency_key text)
 RETURNS TABLE(payment_id uuid, receipt_number text, invoice_status text, replayed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('invoice_id', p_invoice_id, 'method', p_method, 'amount', p_amount::text,
                                        'reference', p_reference, 'external', p_external_payment_id);
  v_prior jsonb;
  v_i record;
  v_existing record;
  v_receipt text;
  v_id uuid;
  v_status text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_method IS NULL OR p_method NOT IN ('cash', 'upi', 'card', 'bank_transfer', 'cheque', 'other') THEN
    RAISE EXCEPTION 'invalid payment method' USING ERRCODE = 'OM044', DETAIL = 'method';
  END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount >= 10000000000 THEN
    RAISE EXCEPTION 'invalid amount' USING ERRCODE = '22023', DETAIL = 'amount';
  END IF;
  IF p_reference IS NOT NULL AND p_reference !~ '^[[:print:]]{1,80}$' THEN
    RAISE EXCEPTION 'invalid reference' USING ERRCODE = '22023', DETAIL = 'reference';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'payment_record', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT (v_prior->>'payment_id')::uuid, v_prior->>'receipt_number', v_prior->>'invoice_status', true;
    RETURN;
  END IF;
  IF p_external_payment_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('payment_ext:' || v_tenant::text || ':' || p_external_payment_id, 0));
    SELECT p.id, p.receipt_number, p.invoice_id, p.amount INTO v_existing FROM public.payments p
    WHERE p.tenant_id = v_tenant AND p.external_payment_id = p_external_payment_id;
    IF FOUND THEN
      IF v_existing.invoice_id IS DISTINCT FROM p_invoice_id OR v_existing.amount <> p_amount THEN
        RAISE EXCEPTION 'external payment id reused with different parameters' USING ERRCODE = 'OM003';
      END IF;
      RETURN QUERY SELECT v_existing.id, v_existing.receipt_number,
        (SELECT i.status FROM public.invoices i WHERE i.id = v_existing.invoice_id), true;
      RETURN;
    END IF;
  END IF;

  PERFORM 1 FROM public.orders o
  WHERE o.tenant_id = v_tenant
    AND o.id = (SELECT i.order_id FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id)
  FOR UPDATE;
  SELECT i.* INTO v_i FROM public.invoices i
  WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND i.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  IF v_i.source <> 'erp' OR v_i.invoice_type <> 'tax_invoice' OR v_i.status NOT IN ('issued', 'partially_paid') THEN
    RAISE EXCEPTION 'invoice does not accept payments' USING ERRCODE = 'OM043', DETAIL = 'invoice_state';
  END IF;
  PERFORM app.assert_money(p_amount, v_i.currency, 'amount');
  IF p_amount > v_i.balance_due THEN
    RAISE EXCEPTION 'payment exceeds balance due' USING ERRCODE = 'OM044', DETAIL = 'overpayment';
  END IF;
  v_receipt := app.doc_next_number(v_tenant, 'receipt');
  INSERT INTO public.payments (
    tenant_id, invoice_id, order_id, b2b_account_id, method, amount, currency, receipt_number, source, reference,
    external_payment_id, base_currency, exchange_rate, base_amount, created_by
  ) VALUES (
    v_tenant, v_i.id, v_i.order_id, v_i.b2b_account_id, p_method, p_amount, v_i.currency, v_receipt,
    CASE WHEN p_external_payment_id IS NULL THEN 'manual' ELSE 'webhook' END, nullif(pg_catalog.btrim(p_reference), ''),
    p_external_payment_id, v_i.base_currency, v_i.exchange_rate,
    CASE WHEN v_i.exchange_rate IS NULL THEN NULL
         ELSE pg_catalog.round(p_amount * v_i.exchange_rate, app.currency_minor_units(v_i.base_currency)) END,
    app.current_app_user_id()
  ) RETURNING id INTO v_id;
  v_status := CASE WHEN v_i.balance_due - p_amount = 0 THEN 'paid' ELSE 'partially_paid' END;
  UPDATE public.invoices i SET amount_paid = i.amount_paid + p_amount, status = v_status WHERE i.id = v_i.id;
  IF v_i.order_id IS NOT NULL THEN
    UPDATE public.orders o SET payment_status = v_status WHERE o.tenant_id = v_tenant AND o.id = v_i.order_id;
  END IF;
  PERFORM app.doc_commit(v_tenant, 'payment_record', p_idempotency_key, v_request, jsonb_build_object(
    'payment_id', v_id, 'receipt_number', v_receipt, 'invoice_status', v_status));
  RETURN QUERY SELECT v_id, v_receipt, v_status, false;
END;
$function$;

CREATE OR REPLACE FUNCTION app.rpc_invoice_void(p_invoice_id uuid, p_reason text, p_idempotency_key text)
 RETURNS TABLE(invoice_id uuid, replayed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('invoice_id', p_invoice_id, 'reason', p_reason);
  v_prior jsonb;
  v_i record;
  v_o record;
  v_op record;
  v_apply record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF nullif(pg_catalog.btrim(p_reason), '') IS NULL OR pg_catalog.char_length(p_reason) > 300 THEN
    RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'invoice_void', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT p_invoice_id, true;
    RETURN;
  END IF;
  PERFORM 1 FROM public.orders o
  WHERE o.tenant_id = v_tenant
    AND o.id = (SELECT i.order_id FROM public.invoices i WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id)
  FOR UPDATE;
  SELECT i.* INTO v_i FROM public.invoices i
  WHERE i.tenant_id = v_tenant AND i.id = p_invoice_id AND i.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'invoice not found' USING ERRCODE = 'OM002', DETAIL = 'invoice_id';
  END IF;
  IF v_i.source <> 'erp' OR v_i.status <> 'issued' OR v_i.amount_paid <> 0 OR v_i.amount_credited <> 0 THEN
    RAISE EXCEPTION 'only unpaid, uncredited documents can be voided; issue a credit note' USING ERRCODE = 'OM043',
      DETAIL = 'invoice_state';
  END IF;
  SELECT o.* INTO v_o FROM public.orders o WHERE o.tenant_id = v_tenant AND o.id = v_i.order_id FOR UPDATE;
  IF v_i.invoice_type IN ('tax_invoice', 'delivery_challan') AND v_o.id IS NOT NULL THEN
    IF v_o.status IN ('shipped', 'delivered', 'return_rto') THEN
      RAISE EXCEPTION 'goods already dispatched; issue a credit note' USING ERRCODE = 'OM043', DETAIL = 'order_shipped';
    END IF;
    -- Goods go back only when no other live stock-moving document remains for the order.
    IF NOT EXISTS (SELECT 1 FROM public.invoices x WHERE x.tenant_id = v_tenant AND x.order_id = v_o.id AND x.id <> v_i.id
                   AND x.source = 'erp' AND x.status <> 'void' AND x.invoice_type IN ('tax_invoice', 'delivery_challan')) THEN
      SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'order_unfulfil', p_idempotency_key || ':stk',
        jsonb_build_object('invoice_id', v_i.id), p_reason, NULL);
      SELECT * INTO v_apply FROM app.order_stock_apply(v_tenant, v_o.id, 'unfulfil', v_op.op_id, p_idempotency_key || ':stk', 0);
    END IF;
  END IF;
  UPDATE public.invoices i SET status = 'void', voided_at = pg_catalog.now(), voided_by = app.current_app_user_id(),
    void_reason = pg_catalog.btrim(p_reason)
  WHERE i.id = v_i.id;
  PERFORM app.doc_commit(v_tenant, 'invoice_void', p_idempotency_key, v_request, jsonb_build_object('invoice_id', v_i.id));
  RETURN QUERY SELECT v_i.id, false;
END;
$function$;

DROP FUNCTION app.rpc_credit_note_issue(uuid, jsonb, text, text, text);
-- p_refund_register_id: hand the overpaid part back in cash from that register's open session.
CREATE FUNCTION app.rpc_credit_note_issue(p_invoice_id uuid, p_lines jsonb, p_reason text, p_restock_condition text, p_idempotency_key text, p_refund_register_id uuid DEFAULT NULL::uuid)
 RETURNS TABLE(credit_note_id uuid, credit_number text, amount numeric, refund_amount numeric, replayed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
      v_tax := pg_catalog.round(v_item.tax_amount * v_qty / v_item.quantity, v_minor);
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
$function$;

CREATE OR REPLACE FUNCTION app.rpc_pos_session_close(p_session_id uuid, p_counted_cash numeric, p_notes text, p_idempotency_key text)
 RETURNS TABLE(session_id uuid, expected_cash numeric, counted_cash numeric, variance numeric, replayed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('session_id', p_session_id, 'counted_cash', p_counted_cash::text);
  v_prior jsonb;
  v_s record;
  v_expected numeric;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'sales_rep']);
  IF p_counted_cash IS NULL OR p_counted_cash < 0 OR p_counted_cash >= 10000000000 THEN
    RAISE EXCEPTION 'invalid counted cash' USING ERRCODE = '22023', DETAIL = 'counted_cash';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'pos_session_close', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT p_session_id, (v_prior->>'expected_cash')::numeric, p_counted_cash,
                        p_counted_cash - (v_prior->>'expected_cash')::numeric, true;
    RETURN;
  END IF;
  -- FOR UPDATE waits for in-flight checkouts (they hold FOR SHARE on the session) and cash refunds.
  SELECT s.* INTO v_s FROM public.pos_sessions s WHERE s.tenant_id = v_tenant AND s.id = p_session_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'session not found' USING ERRCODE = 'OM002', DETAIL = 'session_id';
  END IF;
  IF app.current_role() = 'sales_rep' AND v_s.opened_by IS DISTINCT FROM app.current_app_user_id() THEN
    RAISE EXCEPTION 'only the opener or a manager can close this session' USING ERRCODE = '42501';
  END IF;
  IF v_s.status <> 'open' THEN
    RAISE EXCEPTION 'session is closed' USING ERRCODE = 'OM048', DETAIL = 'session_closed';
  END IF;
  PERFORM app.assert_money(p_counted_cash, v_s.currency, 'counted_cash');
  SELECT v_s.opening_float + coalesce(sum(p.amount), 0) INTO v_expected
  FROM public.payments p
  WHERE p.tenant_id = v_tenant AND p.pos_session_id = v_s.id AND p.method = 'cash' AND p.status = 'completed';
  v_expected := v_expected - (SELECT coalesce(sum(x.amount), 0) FROM public.payment_refunds x
                              WHERE x.tenant_id = v_tenant AND x.pos_session_id = v_s.id);
  UPDATE public.pos_sessions s SET status = 'closed', closed_at = pg_catalog.now(), closed_by = app.current_app_user_id(),
    expected_cash = v_expected, counted_cash = p_counted_cash, notes = nullif(pg_catalog.btrim(p_notes), '')
  WHERE s.id = v_s.id;
  PERFORM app.doc_commit(v_tenant, 'pos_session_close', p_idempotency_key, v_request,
                         jsonb_build_object('session_id', v_s.id, 'expected_cash', v_expected));
  RETURN QUERY SELECT v_s.id, v_expected, p_counted_cash, p_counted_cash - v_expected, false;
END;
$function$;

CREATE OR REPLACE FUNCTION app.rpc_pos_checkout(p_sale jsonb, p_idempotency_key text)
 RETURNS TABLE(order_id uuid, invoice_id uuid, invoice_number text, grand_total numeric, change_due numeric, replayed boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_tenant uuid := app.require_tenant();
  v_role text;
  v_prior jsonb;
  v_reg record;
  v_sess record;
  v_tp record;
  v_lines jsonb;
  v_totals jsonb;
  v_currency text;
  v_grand numeric;
  v_pay jsonb;
  v_paid numeric := 0;
  v_change numeric := 0;
  v_cash_lines integer := 0;
  v_amount numeric;
  v_tendered numeric;
  v_method text;
  v_order uuid;
  v_order_no text;
  v_inv record;
  v_op record;
  v_apply record;
  v_receipt text;
  v_customer jsonb := coalesce(p_sale->'customer', '{}'::jsonb);
  v_minor integer;
BEGIN
  v_role := app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'sales_rep']);
  IF p_sale IS NULL OR jsonb_typeof(p_sale) <> 'object' THEN
    RAISE EXCEPTION 'sale payload required' USING ERRCODE = '22023', DETAIL = 'sale';
  END IF;
  v_prior := app.doc_begin(v_tenant, 'pos_checkout', p_idempotency_key, p_sale);
  IF v_prior IS NOT NULL THEN
    RETURN QUERY SELECT (v_prior->>'order_id')::uuid, (v_prior->>'invoice_id')::uuid, v_prior->>'invoice_number',
                        (v_prior->>'grand_total')::numeric, (v_prior->>'change_due')::numeric, true;
    RETURN;
  END IF;

  SELECT r.id, r.warehouse_id, r.is_active INTO v_reg FROM public.pos_registers r
  WHERE r.tenant_id = v_tenant AND r.id = nullif(p_sale->>'register_id', '')::uuid;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'register not found' USING ERRCODE = 'OM002', DETAIL = 'register_id';
  END IF;
  IF NOT v_reg.is_active THEN
    RAISE EXCEPTION 'register is inactive' USING ERRCODE = 'OM048', DETAIL = 'register_inactive';
  END IF;
  -- FOR SHARE: a concurrent close (FOR UPDATE) waits for this sale and counts its cash.
  SELECT s.id, s.currency INTO v_sess FROM public.pos_sessions s
  WHERE s.tenant_id = v_tenant AND s.register_id = v_reg.id AND s.status = 'open'
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'open a register session first' USING ERRCODE = 'OM048', DETAIL = 'session_closed';
  END IF;
  v_currency := v_sess.currency;
  v_minor := app.currency_minor_units(v_currency);

  SELECT tp.* INTO v_tp FROM app.doc_tax_profile(v_tenant, nullif(p_sale->>'tax_profile_id', '')::uuid) tp;
  v_lines := app.doc_validate_lines(v_tenant, p_sale->'lines', v_currency, v_tp.prices_include_tax, v_role = 'sales_rep');
  v_totals := app.doc_check_totals(v_lines, p_sale->'totals', v_currency);
  v_grand := (v_totals->>'grand_total')::numeric;

  -- Split tender: amounts must cover the bill exactly; cash may be over-tendered (change).
  IF jsonb_typeof(p_sale->'payments') IS DISTINCT FROM 'array' OR jsonb_array_length(p_sale->'payments') NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'between 1 and 10 payments required' USING ERRCODE = 'OM044', DETAIL = 'payments_total';
  END IF;
  FOR v_pay IN SELECT * FROM jsonb_array_elements(p_sale->'payments') LOOP
    v_method := v_pay->>'method';
    IF v_method IS NULL OR v_method NOT IN ('cash', 'upi', 'card', 'bank_transfer') THEN
      RAISE EXCEPTION 'invalid payment method' USING ERRCODE = 'OM044', DETAIL = 'method';
    END IF;
    v_amount := app.assert_money(app.json_decimal(v_pay->'amount', 'payments_total'), v_currency, 'payments_total');
    IF v_amount <= 0 THEN
      RAISE EXCEPTION 'payment amount must be positive' USING ERRCODE = 'OM044', DETAIL = 'payments_total';
    END IF;
    IF v_method = 'cash' THEN
      v_cash_lines := v_cash_lines + 1;
      v_tendered := app.assert_money(app.json_decimal(coalesce(v_pay->'tendered', v_pay->'amount'), 'cash_tendered'),
                                     v_currency, 'cash_tendered');
      IF v_tendered < v_amount THEN
        RAISE EXCEPTION 'cash tendered is less than the amount' USING ERRCODE = 'OM044', DETAIL = 'cash_tendered';
      END IF;
      v_change := v_change + (v_tendered - v_amount);
    ELSIF v_pay ? 'tendered' THEN
      RAISE EXCEPTION 'only cash can be over-tendered' USING ERRCODE = 'OM044', DETAIL = 'cash_tendered';
    END IF;
    v_paid := v_paid + v_amount;
  END LOOP;
  IF v_cash_lines > 1 THEN
    RAISE EXCEPTION 'one cash payment per sale' USING ERRCODE = 'OM044', DETAIL = 'method';
  END IF;
  IF v_paid <> v_grand THEN
    RAISE EXCEPTION 'payments do not match the total' USING ERRCODE = 'OM044', DETAIL = 'payments_total';
  END IF;

  v_order_no := app.doc_next_number(v_tenant, 'sales_order');
  v_order := app.order_insert(v_tenant, v_totals || jsonb_build_object(
    'channel', 'offline_pos', 'source', 'pos', 'order_number', v_order_no, 'status', 'delivered',
    'payment_type', 'prepaid', 'payment_status', 'paid', 'warehouse_id', v_reg.warehouse_id,
    'pos_session_id', v_sess.id, 'currency', v_currency, 'tax_profile_id', v_tp.id, 'tax_regime', v_tp.tax_regime,
    'prices_include_tax', v_tp.prices_include_tax, 'place_of_supply', upper(nullif(p_sale->>'place_of_supply', '')),
    'customer_name', v_customer->>'name', 'customer_phone', v_customer->>'phone',
    'customer_email', v_customer->>'email', 'customer_tax_id', v_customer->>'tax_id',
    'notes', p_sale->>'notes'), v_lines);

  SELECT * INTO v_op FROM app.stock_begin_op(v_tenant, 'pos_sale', p_idempotency_key || ':stk',
    jsonb_build_object('order_id', v_order), NULL, NULL);
  SELECT * INTO v_apply FROM app.order_stock_apply(v_tenant, v_order, 'fulfil', v_op.op_id, p_idempotency_key || ':stk', 0);

  SELECT * INTO v_inv FROM app.invoice_from_order(v_tenant, v_order, 'tax_invoice', 'pos', 'paid', NULL, NULL, v_grand);

  FOR v_pay IN SELECT * FROM jsonb_array_elements(p_sale->'payments') LOOP
    v_receipt := app.doc_next_number(v_tenant, 'receipt');
    v_amount := (v_pay#>>'{amount}')::numeric;
    INSERT INTO public.payments (
      tenant_id, invoice_id, order_id, method, amount, currency, receipt_number, source, reference,
      tendered_amount, change_amount, pos_session_id, base_currency, exchange_rate, base_amount, created_by
    )
    SELECT v_tenant, v_inv.invoice_id, v_order, v_pay->>'method', v_amount, v_currency, v_receipt, 'pos',
           nullif(pg_catalog.left(pg_catalog.btrim(v_pay->>'reference'), 80), ''),
           CASE WHEN v_pay->>'method' = 'cash' THEN coalesce((v_pay#>>'{tendered}')::numeric, v_amount) END,
           CASE WHEN v_pay->>'method' = 'cash' THEN coalesce((v_pay#>>'{tendered}')::numeric, v_amount) - v_amount END,
           v_sess.id, i.base_currency, i.exchange_rate,
           pg_catalog.round(v_amount * i.exchange_rate, app.currency_minor_units(i.base_currency)),
           app.current_app_user_id()
    FROM public.invoices i WHERE i.id = v_inv.invoice_id;
  END LOOP;

  PERFORM app.doc_commit(v_tenant, 'pos_checkout', p_idempotency_key, p_sale, jsonb_build_object(
    'order_id', v_order, 'invoice_id', v_inv.invoice_id, 'invoice_number', v_inv.invoice_number,
    'grand_total', v_grand, 'change_due', v_change, 'client_hash', pg_catalog.left(p_sale->>'client_hash', 64)));
  RETURN QUERY SELECT v_order, v_inv.invoice_id, v_inv.invoice_number, v_grand, v_change, false;
END;
$function$;

-- A retried bill gets its stored result before the register, its session or today's prices are looked at. Same cashier only.
CREATE FUNCTION app.rpc_pos_checkout_replay(p_idempotency_key text, p_client_hash text)
RETURNS TABLE(order_id uuid, invoice_id uuid, invoice_number text, grand_total numeric, change_due numeric)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_result jsonb;
BEGIN
  IF app.current_role() IS NULL OR app.current_role() NOT IN ('tenant_admin', 'operations_manager', 'sales_rep') THEN
    RAISE EXCEPTION 'role not permitted' USING ERRCODE = '42501';
  END IF;
  SELECT d.result INTO v_result FROM public.document_operations d
  WHERE d.tenant_id = v_tenant AND d.idempotency_key = p_idempotency_key AND d.op_type = 'pos_checkout'
    AND d.actor_user_id = app.current_app_user_id();
  IF v_result IS NULL THEN
    RETURN;
  END IF;
  IF v_result->>'client_hash' IS DISTINCT FROM p_client_hash AND v_result->>'client_hash' IS NOT NULL THEN
    RAISE EXCEPTION 'idempotency key reused with a different sale' USING ERRCODE = 'OM003';
  END IF;
  RETURN QUERY SELECT (v_result->>'order_id')::uuid, (v_result->>'invoice_id')::uuid, v_result->>'invoice_number',
                      (v_result->>'grand_total')::numeric, (v_result->>'change_due')::numeric;
END;
$$;

-- ===========================================================================
-- I. Purchase orders: no prepayment disappears with a cancelled order
-- ===========================================================================

CREATE OR REPLACE FUNCTION app.rpc_po_transition(p_po_id uuid, p_action text, p_reason text, p_expected_updated_at timestamp with time zone)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_po public.purchase_orders;
  v_new text;
  v_terms integer;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT po.* INTO v_po FROM public.purchase_orders po
  WHERE po.tenant_id = v_tenant AND po.id = p_po_id AND po.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'purchase order not found' USING ERRCODE = 'OM002', DETAIL = 'purchase_order_id';
  END IF;
  PERFORM app.assert_fresh(v_po.updated_at, p_expected_updated_at);
  IF p_action = 'send' AND v_po.status = 'draft' THEN
    v_new := 'sent';
    SELECT s.payment_terms_days INTO v_terms FROM public.suppliers s
    WHERE s.tenant_id = v_tenant AND s.id = v_po.supplier_id AND s.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'supplier not found' USING ERRCODE = 'OM002', DETAIL = 'supplier_id';
    END IF;
    UPDATE public.purchase_orders po SET status = v_new, sent_at = pg_catalog.now(),
      due_date = (pg_catalog.now() AT TIME ZONE 'UTC')::date + v_terms
    WHERE po.tenant_id = v_tenant AND po.id = p_po_id;
  ELSIF p_action = 'cancel' AND v_po.status IN ('draft', 'sent', 'partially_received') THEN
    -- Received goods stay in stock and stay payable; only the open remainder is cancelled.
    v_new := 'cancelled';
    -- What stays payable is the received value; anything paid beyond it would leave the payables list unseen.
    IF v_po.amount_paid > v_po.received_total THEN
      RAISE EXCEPTION 'void the payments before cancelling' USING ERRCODE = 'OM080', DETAIL = 'active_payments';
    END IF;
    IF pg_catalog.char_length(pg_catalog.btrim(coalesce(p_reason, ''))) NOT BETWEEN 3 AND 300 THEN
      RAISE EXCEPTION 'reason required' USING ERRCODE = '22023', DETAIL = 'reason';
    END IF;
    UPDATE public.purchase_orders po SET status = v_new, cancelled_at = pg_catalog.now(), cancel_reason = pg_catalog.btrim(p_reason)
    WHERE po.tenant_id = v_tenant AND po.id = p_po_id;
  ELSIF p_action = 'delete' AND v_po.status IN ('draft', 'cancelled') THEN
    v_new := 'deleted';
    IF EXISTS (SELECT 1 FROM public.purchase_receipts r WHERE r.tenant_id = v_tenant AND r.purchase_order_id = p_po_id)
       OR EXISTS (SELECT 1 FROM public.supplier_payments sp WHERE sp.tenant_id = v_tenant AND sp.purchase_order_id = p_po_id) THEN
      RAISE EXCEPTION 'purchase order has receipts or payments' USING ERRCODE = 'OM080', DETAIL = 'has_history';
    END IF;
    UPDATE public.purchase_orders po SET deleted_at = pg_catalog.now() WHERE po.tenant_id = v_tenant AND po.id = p_po_id;
  ELSIF p_action IN ('send', 'cancel', 'delete') THEN
    RAISE EXCEPTION 'transition not allowed' USING ERRCODE = 'OM080', DETAIL = v_po.status;
  ELSE
    RAISE EXCEPTION 'unknown action' USING ERRCODE = '22023', DETAIL = 'action';
  END IF;
  RETURN jsonb_build_object('purchase_order_id', p_po_id, 'po_number', v_po.po_number, 'old_status', v_po.status, 'status', v_new);
END;
$function$;

-- ===========================================================================
-- J. Shipments and public tracking
-- ===========================================================================

CREATE OR REPLACE FUNCTION app.rpc_shipment_record_event(p_shipment_id uuid, p_status text, p_location text, p_reason_code text, p_idempotency_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_request jsonb := jsonb_build_object('shipment_id', p_shipment_id, 'status', p_status, 'location', p_location, 'reason', p_reason_code);
  v_prior jsonb;
  v_s public.shipments;
  v_result jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager', 'warehouse_staff']);
  IF p_status IS NULL OR p_status NOT IN ('picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'ndr', 'rto_in_transit', 'rto_delivered') THEN
    RAISE EXCEPTION 'invalid status' USING ERRCODE = '22023', DETAIL = 'status';
  END IF;
  -- A returned parcel becomes sellable stock and a refund claim, so a return is confirmed by a manager only.
  IF p_status IN ('rto_in_transit', 'rto_delivered') THEN
    PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  END IF;
  v_prior := app.doc_begin(v_tenant, 'shipment_event', p_idempotency_key, v_request);
  IF v_prior IS NOT NULL THEN
    RETURN v_prior || jsonb_build_object('replayed', true);
  END IF;
  SELECT s.* INTO v_s FROM public.shipments s WHERE s.tenant_id = v_tenant AND s.id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'shipment_id';
  END IF;
  IF NOT v_s.sandbox AND v_s.route <> 'manual' THEN
    RAISE EXCEPTION 'live shipments are updated by the carrier' USING ERRCODE = 'OM061', DETAIL = 'live_shipment';
  END IF;
  -- Closing an open delivery case is the NDR desk's decision (rpc_ndr_action).
  IF p_status = 'delivered' AND EXISTS (
       SELECT 1 FROM public.ndr_cases n WHERE n.tenant_id = v_tenant AND n.shipment_id = v_s.id
         AND n.status IN ('open', 'action_requested', 'action_submitted')) THEN
    PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  END IF;
  IF app.shipment_apply_event(v_tenant, v_s.id, jsonb_build_object('status', p_status, 'event_code', p_status, 'location', p_location,
       'reason_code', p_reason_code, 'dedupe_key', 'user:' || p_idempotency_key),
       CASE WHEN v_s.sandbox THEN 'sandbox' ELSE 'manual' END) <> 'applied' THEN
    RAISE EXCEPTION 'shipment cannot move to that status' USING ERRCODE = 'OM061', DETAIL = v_s.status;
  END IF;
  v_result := jsonb_build_object('shipment_id', v_s.id, 'previous_status', v_s.status, 'status', p_status, 'sandbox', v_s.sandbox);
  PERFORM app.doc_commit(v_tenant, 'shipment_event', p_idempotency_key, v_request, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$function$;

-- Carrier scans name hubs and cities, but some free-text scans carry a house or street. Those are dropped, not trimmed.
CREATE FUNCTION app.public_location(p text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p ~ '[0-9०-९٠-٩@#]' THEN NULL
    WHEN pg_catalog.translate(p, '_-/', '   ') ~* '\m(house|flat|floor|apartments?|apts?|plot|door|building|bldg|villa|block|tower|wing|society|colony|layout|phase|extension|residence|residency|street|road|rd|lane|avenue|ave|marg|gali|gully|chowk|cross|sector|landmark|near|opp|opposite|behind|c o)\M' THEN NULL
    WHEN p ~* '\mst\.?\s*(,|$)' THEN NULL
    ELSE nullif(pg_catalog.left(pg_catalog.btrim(p), 60), '')
  END;
$$;

CREATE OR REPLACE FUNCTION app.public_tracking_get(p_slug text, p_awb text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_ref record;
BEGIN
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'public tracking refused inside a tenant request' USING ERRCODE = '42501';
  END IF;
  SELECT r.tenant_id, r.shipment_id INTO v_ref FROM app.public_tracking_resolve(p_slug, p_awb) r;
  IF v_ref.shipment_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.set_config('app.public_link_tenant', v_ref.tenant_id::text, true);
  RETURN (
    SELECT jsonb_build_object(
      -- A local transporter's name is typed by staff and may name a driver, so it is not published.
      'awb', s.awb, 'carrier', CASE WHEN s.route <> 'manual' THEN s.carrier END, 'status', s.status, 'estimated_delivery_at', s.estimated_delivery_at,
      'delivered_at', s.delivered_at, 'box_count', s.box_count, 'sandbox', s.sandbox,
      'destination', jsonb_build_object(
        'city', CASE WHEN nullif(s.dest_city, '') IS NOT NULL THEN pg_catalog.left(s.dest_city, 2) || '•••' END,
        'region', s.dest_region, 'country', s.dest_country),
      'seller', jsonb_build_object('name', t.name, 'accent_color', t.accent_color, 'support_email', t.support_email, 'support_phone', t.support_phone),
      'events', (SELECT coalesce(jsonb_agg(jsonb_build_object('status', e.status, 'at', e.event_at,
          'location', CASE WHEN e.source <> 'manual' AND e.status IN ('picked_up', 'in_transit', 'rto_in_transit') THEN app.public_location(e.location) END)
          ORDER BY e.event_at, e.seq), '[]'::jsonb)
        FROM (SELECT x.* FROM public.tracking_events x WHERE x.tenant_id = s.tenant_id AND x.shipment_id = s.id AND x.status IS NOT NULL
              ORDER BY x.event_at DESC, x.seq DESC LIMIT 100) e),
      'server', jsonb_build_object('tenant_id', t.id, 'logo_path', t.logo_path, 'timezone', t.timezone))
    FROM public.shipments s JOIN public.tenants t ON t.id = s.tenant_id
    WHERE s.tenant_id = v_ref.tenant_id AND s.id = v_ref.shipment_id);
END;
$function$;

-- Permanently closes a parcel's public page (wrong number on the label, privacy request).
CREATE FUNCTION app.rpc_shipment_tracking_revoke(p_shipment_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_s record;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT s.id, s.awb, s.public_tracking_revoked_at INTO v_s FROM public.shipments s
  WHERE s.tenant_id = v_tenant AND s.id = p_shipment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'shipment not found' USING ERRCODE = 'OM002', DETAIL = 'shipment_id';
  END IF;
  IF v_s.awb IS NULL THEN
    RAISE EXCEPTION 'shipment has no tracking link yet' USING ERRCODE = 'OM061', DETAIL = 'no_tracking_link';
  END IF;
  IF v_s.public_tracking_revoked_at IS NULL THEN
    UPDATE public.shipments s SET public_tracking_revoked_at = pg_catalog.now() WHERE s.tenant_id = v_tenant AND s.id = v_s.id;
  END IF;
  RETURN jsonb_build_object('shipment_id', v_s.id, 'awb', v_s.awb, 'replayed', v_s.public_tracking_revoked_at IS NOT NULL);
END;
$$;

-- A revoked link is not handed to the marketplace either.
CREATE OR REPLACE FUNCTION app.sync_job_tracking_ref(p_job_id uuid, p_lease uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_job public.sync_jobs := app.sync_lease(p_job_id, p_lease);
BEGIN
  RETURN (SELECT jsonb_build_object('tenant_slug', t.slug, 'awb', s.awb)
    FROM public.shipments s JOIN public.tenants t ON t.id = s.tenant_id
    WHERE s.tenant_id = v_job.tenant_id AND s.order_id = v_job.order_id AND s.awb IS NOT NULL AND s.public_tracking_revoked_at IS NULL
      AND s.status NOT IN ('cancelled', 'failed'));
END;
$function$;
GRANT SELECT (public_tracking_revoked_at) ON public.shipments TO sync_runner;

-- ===========================================================================
-- K. Control plane
-- ===========================================================================
-- A lost reply is retried with the same key and gets the first grant back instead of a second one.
DROP FUNCTION app.rpc_admin_ai_credit_grant(uuid, integer, text);
CREATE FUNCTION app.rpc_admin_ai_credit_grant(p_tenant uuid, p_credits integer, p_reason text, p_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reason text;
  v_hash text;
  v_prior record;
  v_old bigint;
  v record;
  v_result jsonb;
BEGIN
  PERFORM app.require_super_admin();
  v_reason := app.require_reason(p_reason);
  IF p_credits IS NULL OR p_credits NOT BETWEEN 1 AND 1000000 THEN
    RAISE EXCEPTION 'invalid credit amount' USING ERRCODE = '22023', DETAIL = 'credits';
  END IF;
  IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,99}$' THEN
    RAISE EXCEPTION 'invalid request key' USING ERRCODE = '22023', DETAIL = 'request_key';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant) THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE = 'OM002', DETAIL = 'tenant_id';
  END IF;
  v_hash := pg_catalog.md5(jsonb_build_object('tenant', p_tenant, 'credits', p_credits, 'reason', v_reason)::text);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('platform_op:' || p_key, 0));
  SELECT o.op_type, o.request_hash, o.result INTO v_prior FROM public.platform_operations o WHERE o.request_key = p_key;
  IF FOUND THEN
    IF v_prior.op_type <> 'ai_credit_grant' OR v_prior.request_hash <> v_hash THEN
      RAISE EXCEPTION 'request key reused with different parameters' USING ERRCODE = 'OM003';
    END IF;
    RETURN v_prior.result || jsonb_build_object('replayed', true);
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
  v_result := jsonb_build_object('tenant_id', p_tenant, 'granted', p_credits, 'bonus', v.bonus, 'used', v.used, 'remaining', v.remaining, 'unlimited', v.monthly_limit IS NULL);
  INSERT INTO public.platform_operations (request_key, op_type, tenant_id, request_hash, result)
  VALUES (p_key, 'ai_credit_grant', p_tenant, v_hash, v_result);
  RETURN v_result || jsonb_build_object('replayed', false);
END;
$$;

-- Sandbox <-> Live for any workspace, the internal one included. Existing sandbox connections stay simulated.
CREATE FUNCTION app.rpc_admin_sandbox_mode_set(p_tenant uuid, p_sandbox boolean, p_reason text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_reason text;
  v_old boolean;
  v_name text;
BEGIN
  PERFORM app.require_super_admin();
  v_reason := app.require_reason(p_reason);
  IF p_sandbox IS NULL THEN
    RAISE EXCEPTION 'sandbox mode required' USING ERRCODE = '22023', DETAIL = 'sandbox_mode';
  END IF;
  SELECT t.sandbox_mode, t.name INTO v_old, v_name FROM public.tenants t WHERE t.id = p_tenant FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace not found' USING ERRCODE = 'OM002', DETAIL = 'tenant_id';
  END IF;
  IF v_old = p_sandbox THEN
    RAISE EXCEPTION 'already in this state' USING ERRCODE = 'OM088', DETAIL = 'unchanged';
  END IF;
  UPDATE public.tenants t SET sandbox_mode = p_sandbox WHERE t.id = p_tenant;
  PERFORM app.platform_audit(p_tenant, 'admin.sandbox_mode_set', 'tenant', p_tenant::text,
    'Workspace switched to ' || CASE WHEN p_sandbox THEN 'Sandbox' ELSE 'Live' END || ' by platform staff',
    jsonb_build_object('sandbox_mode', v_old), jsonb_build_object('sandbox_mode', p_sandbox), jsonb_build_object('reason', v_reason));
  RETURN jsonb_build_object('tenant_id', p_tenant, 'name', v_name, 'sandbox_mode', p_sandbox);
END;
$$;

-- ===========================================================================
-- K2. Order jobs queued while a sync job finishes
-- ===========================================================================
-- Shipping an order locks the order, then its marketplace connection; sync_job_finish locks the connection, then the
-- orders it ingests. KEY SHARE does not conflict with that connection lock, so the two cannot deadlock, and it still
-- waits for (and holds off) a disconnect, which takes FOR UPDATE. Otherwise unchanged from 018 and 020.
CREATE OR REPLACE FUNCTION app.sync_enqueue_order_job(
  p_tenant uuid, p_connection uuid, p_order uuid, p_job_type text, p_key text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_conn record;
  v_id uuid;
BEGIN
  IF p_job_type NOT IN ('order_fetch', 'fulfillment_update', 'invoice_fetch', 'credit_note_fetch') THEN
    RAISE EXCEPTION 'invalid job type' USING ERRCODE = '22023', DETAIL = 'job_type';
  END IF;
  SELECT c.status, c.channel INTO v_conn FROM public.channel_connections c
  WHERE c.tenant_id = p_tenant AND c.id = p_connection
  FOR KEY SHARE;
  IF NOT FOUND OR v_conn.status NOT IN ('connected', 'sandbox') OR v_conn.channel = 'pos' THEN
    RETURN NULL;
  END IF;
  SELECT j.id INTO v_id FROM public.sync_jobs j
  WHERE j.tenant_id = p_tenant AND j.job_type = p_job_type AND j.status IN ('queued', 'running')
    AND ((p_order IS NOT NULL AND j.order_id = p_order)
      OR (p_order IS NULL AND j.order_id IS NULL AND j.channel_connection_id = p_connection));
  IF FOUND THEN
    RETURN v_id;
  END IF;
  INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, order_id, job_type, idempotency_key, request, created_by)
  VALUES (p_tenant, p_connection, p_order, p_job_type, p_key,
          pg_catalog.jsonb_build_object('job_type', p_job_type, 'connection_id', p_connection, 'order_id', p_order),
          app.current_app_user_id())
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT j.id INTO v_id FROM public.sync_jobs j WHERE j.tenant_id = p_tenant AND j.idempotency_key = p_key;
  END IF;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION app.courier_enqueue_job(
  p_tenant uuid, p_courier uuid, p_channel uuid, p_shipment uuid, p_job_type text, p_key text, p_request jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_status text;
  v_id uuid;
  v_existing record;
BEGIN
  IF p_courier IS NOT NULL THEN
    SELECT c.status INTO v_status FROM public.courier_connections c
    WHERE c.tenant_id = p_tenant AND c.id = p_courier FOR SHARE;
  ELSE
    SELECT c.status INTO v_status FROM public.channel_connections c
    WHERE c.tenant_id = p_tenant AND c.id = p_channel FOR KEY SHARE;
  END IF;
  IF v_status IS NULL OR v_status = 'disconnected' OR (p_job_type <> 'courier_test' AND v_status NOT IN ('connected', 'sandbox')) THEN
    RAISE EXCEPTION 'courier is not connected' USING ERRCODE = 'OM060', DETAIL = 'connection_inactive';
  END IF;
  INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, courier_connection_id, shipment_id, job_type,
                                idempotency_key, request, created_by)
  VALUES (p_tenant, p_channel, p_courier, p_shipment, p_job_type, p_key, coalesce(p_request, '{}'::jsonb), app.current_app_user_id())
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    RETURN v_id;
  END IF;
  SELECT j.id, j.job_type, j.shipment_id, j.courier_connection_id INTO v_existing FROM public.sync_jobs j
  WHERE j.tenant_id = p_tenant AND j.idempotency_key = p_key;
  IF FOUND THEN
    IF v_existing.job_type <> p_job_type OR v_existing.shipment_id IS DISTINCT FROM p_shipment
       OR v_existing.courier_connection_id IS DISTINCT FROM p_courier THEN
      RAISE EXCEPTION 'idempotency key reused with different parameters' USING ERRCODE = 'OM003';
    END IF;
    RETURN v_existing.id;
  END IF;
  SELECT j.id INTO v_id FROM public.sync_jobs j
  WHERE j.tenant_id = p_tenant AND j.job_type = p_job_type AND j.status IN ('queued', 'running')
    AND j.shipment_id IS NOT DISTINCT FROM p_shipment AND j.courier_connection_id IS NOT DISTINCT FROM p_courier;
  RETURN v_id;
END;
$$;

-- ===========================================================================
-- L. Ownership and grants of new functions
-- ===========================================================================
GRANT SELECT (registered_address) ON public.tenants TO ledger_writer;

GRANT CREATE ON SCHEMA app TO ledger_writer, sync_runner;
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'rpc_credit_note_issue(uuid, jsonb, text, text, text, uuid)', 'rpc_pos_checkout_replay(text, text)', 'rpc_shipment_tracking_revoke(uuid)',
    'seller_address(jsonb)', 'supply_type(text, jsonb, text, text)', 'public_location(text)', 'tg_channel_credentials_cancel_tests()'] LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION app.' || f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'ALTER FUNCTION app.' || f || ' OWNER TO ' || CASE WHEN f LIKE 'tg\_%' THEN 'sync_runner' ELSE 'ledger_writer' END;
    IF f LIKE 'rpc\_%' THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION app.' || f || ' TO app_runtime';
    END IF;
  END LOOP;
  FOREACH f IN ARRAY ARRAY['rpc_admin_ai_credit_grant(uuid, integer, text, text)', 'rpc_admin_sandbox_mode_set(uuid, boolean, text)'] LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION app.' || f || ' FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker';
    EXECUTE 'GRANT EXECUTE ON FUNCTION app.' || f || ' TO app_login';
  END LOOP;
END $$;
REVOKE CREATE ON SCHEMA app FROM ledger_writer, sync_runner;
REVOKE ALL ON FUNCTION app.tg_document_currency_guard() FROM PUBLIC, anon, authenticated, service_role;

-- ===========================================================================
-- M. Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.proname, pg_get_userbyid(p.proowner) AS owner, p.prosecdef FROM pg_proc p
    WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'sync_enqueue_order_job', 'courier_enqueue_job', 'sync_claim_jobs', 'sync_job_finish', 'tg_inventory_push_flush', 'marketplace_event_ingest', 'tg_channel_credentials_cancel_tests')
  LOOP
    IF r.owner <> 'sync_runner' OR NOT r.prosecdef THEN
      RAISE EXCEPTION 'app.% must stay SECURITY DEFINER owned by sync_runner', r.proname;
    END IF;
  END LOOP;
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, pg_get_userbyid(p.proowner) AS owner,
           has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
    FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.proname IN (
      'rpc_credit_note_issue', 'rpc_pos_session_close', 'rpc_pos_checkout', 'rpc_pos_checkout_replay', 'rpc_payment_record', 'rpc_invoice_void',
      'rpc_shipment_record_event', 'rpc_shipment_tracking_revoke', 'rpc_po_transition')
  LOOP
    IF r.owner <> 'ledger_writer' OR NOT r.runtime OR r.anon THEN
      RAISE EXCEPTION '% has unexpected owner or grants', r.f;
    END IF;
  END LOOP;
  IF has_table_privilege('app_runtime', 'public.payment_refunds', 'INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('app_runtime', 'public.platform_operations', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('ledger_writer', 'public.payment_refunds', 'UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'refund and platform operation rows must not be writable outside their RPCs';
  END IF;
END $$;
