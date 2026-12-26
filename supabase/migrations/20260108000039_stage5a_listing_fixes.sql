-- Stage 5A: a listing the marketplace refused never shows as live, and a listing edit never touches stock by surprise.
--   A. channel_listings.last_error_code / last_error_message; a live listing can carry neither an error nor issues.
--   B. sync_job_finish: "ok" with a rejection inside is a rejection; update rejections are `rejected`; an edit pushes stock only
--      when stock sync is on. sync_claim_jobs records why a dead job failed. Disconnecting no longer turns a failed listing live.
--   C. channel_listings.on_channel: is the item up at the marketplace, whatever the last answer was? A refused edit is sent again as
--      an update (never as a second create, which would overwrite the marketplace stock), and cannot be deleted while it is up.
--   D. sync_job_context gives publish jobs the sellable stock, so a new listing starts with the real quantity.
-- Rollback: restore the functions patched here from 025, 027, 017, 018 and 036, and app.tg_channel_listings_guard / app.tg_sku_mappings_guard from 017, then drop the three columns, the
-- live_is_clean constraint, app.listing_failed_status and app.listing_error_code.
SET lock_timeout = '5s';

-- Text patch of a deployed function: fails unless the text occurs exactly p_hits times. CREATE OR REPLACE keeps owner and grants.
CREATE FUNCTION app.p39_patch(p_fn regprocedure, p_find text, p_replace text, p_hits integer DEFAULT 1)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  -- A migration applied from a Windows checkout left CRLF in the stored body.
  v_def text := pg_catalog.replace(pg_catalog.pg_get_functiondef(p_fn), E'\r\n', E'\n');
  v_find text := pg_catalog.replace(p_find, E'\r\n', E'\n');
  v_hits integer := (pg_catalog.length(v_def) - pg_catalog.length(pg_catalog.replace(v_def, v_find, ''))) / pg_catalog.length(v_find);
BEGIN
  IF v_hits <> p_hits THEN
    RAISE EXCEPTION 'expected % match(es) in %, found %: %', p_hits, p_fn, v_hits, p_find;
  END IF;
  EXECUTE pg_catalog.replace(v_def, v_find, p_replace);
END;
$$;

-- ===========================================================================
-- A. Why a listing needs attention
-- ===========================================================================
ALTER TABLE public.channel_listings
  ADD COLUMN last_error_code text,
  ADD COLUMN last_error_message text,
  ADD COLUMN on_channel boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT channel_listings_error_code_check CHECK (last_error_code IS NULL OR last_error_code ~ '^[\x20-\x7e]{1,60}$'),
  ADD CONSTRAINT channel_listings_error_message_check CHECK (last_error_message IS NULL OR char_length(last_error_message) <= 500);
COMMENT ON COLUMN public.channel_listings.last_error_code IS 'Marketplace code of the last refused or failed publish / update / deactivate; the job error code when the marketplace gave none.';
COMMENT ON COLUMN public.channel_listings.on_channel IS 'The item is up at the marketplace: set when a listing goes live, cleared when it is taken down, kept through refusals.';
-- app_runtime reads the whole table and has column grants for writes, so it cannot set these.
GRANT UPDATE (last_error_code, last_error_message) ON public.channel_listings TO sync_runner;

-- rejected = the marketplace refused the listing; error = it could not be sent or nobody answered.
CREATE FUNCTION app.listing_failed_status(p_code text, p_errors jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN p_code IN ('validation_failed', 'listing_rejected') OR pg_catalog.jsonb_array_length(coalesce(p_errors, '[]'::jsonb)) > 0
    THEN 'rejected' ELSE 'error' END;
$$;
CREATE FUNCTION app.listing_error_code(p_code text, p_errors jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN p_errors->0->>'code' ~ '^[\x21-\x7e][\x20-\x7e]{0,59}$' THEN p_errors->0->>'code' ELSE p_code END;
$$;
REVOKE ALL ON FUNCTION app.listing_failed_status(text, jsonb), app.listing_error_code(text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker;
GRANT EXECUTE ON FUNCTION app.listing_failed_status(text, jsonb), app.listing_error_code(text, jsonb) TO sync_runner;

-- Existing rows: the last accepted operation says whether the item is up; without job history, a past publish does.
UPDATE public.channel_listings l
SET on_channel = true
WHERE l.status IN ('live', 'deactivating')
   OR (l.status IN ('rejected', 'error', 'queued') AND coalesce(
         (SELECT s.job_type <> 'listing_deactivate' FROM public.sync_jobs s
          WHERE s.tenant_id = l.tenant_id AND s.listing_id = l.id AND s.status = 'succeeded'
            AND s.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate')
          ORDER BY s.created_at DESC, s.id DESC LIMIT 1),
         l.last_published_at IS NOT NULL));

-- Existing rows: the last finished operation decides. A live listing whose last operation failed is one this migration is about.
UPDATE public.channel_listings l
SET status = CASE WHEN l.status IN ('queued', 'deactivating') THEN l.status WHEN j.job_type = 'listing_deactivate' THEN 'error' ELSE app.listing_failed_status(j.last_error_code, l.validation_errors) END,
    last_error_code = app.listing_error_code(coalesce(j.last_error_code, 'adapter_error'), l.validation_errors),
    last_error_message = j.last_error
FROM (
  SELECT DISTINCT ON (s.tenant_id, s.listing_id) s.tenant_id, s.listing_id, s.job_type, s.status, s.last_error_code, s.last_error
  FROM public.sync_jobs s
  WHERE s.listing_id IS NOT NULL AND s.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate')
    AND s.status IN ('succeeded', 'failed', 'dead')
  ORDER BY s.tenant_id, s.listing_id, s.created_at DESC, s.id DESC
) j
WHERE j.tenant_id = l.tenant_id AND j.listing_id = l.id AND j.status IN ('failed', 'dead') AND l.status IN ('live', 'rejected', 'error', 'queued', 'deactivating');
UPDATE public.channel_listings l
SET status = 'rejected', last_error_code = app.listing_error_code('listing_rejected', l.validation_errors),
    last_error_message = left(l.validation_errors->0->>'message', 500)
WHERE l.status = 'live' AND l.last_error_code IS NULL AND l.validation_errors <> '[]'::jsonb;

ALTER TABLE public.channel_listings ADD CONSTRAINT channel_listings_live_is_clean
  CHECK (status <> 'live' OR (last_error_code IS NULL AND last_error_message IS NULL AND validation_errors = '[]'::jsonb));

-- ===========================================================================
-- B. Status after a job
-- ===========================================================================
SELECT app.p39_patch('app.sync_job_finish(uuid, uuid, jsonb)'::regprocedure,
$f$  SELECT c.sandbox INTO v_sandbox FROM public.channel_connections c
$f$,
$r$  -- The call went through, but the marketplace refused the listing or did not make it live.
  IF v_ok AND v_job.job_type IN ('listing_publish', 'listing_update')
     AND (coalesce(p_outcome->>'listing_status', 'live') <> 'live' OR pg_catalog.jsonb_array_length(v_errors) > 0) THEN
    v_ok := false;
    v_retryable := false;
    v_code := coalesce(v_code, 'listing_rejected');
  END IF;
  IF NOT v_ok THEN
    v_message := coalesce(v_message, left(nullif(v_errors->0->>'message', ''), 500));
  END IF;
  SELECT c.sandbox INTO v_sandbox FROM public.channel_connections c
$r$);
SELECT app.p39_patch('app.sync_job_finish(uuid, uuid, jsonb)'::regprocedure,
$f$          validation_errors = '[]'::jsonb, last_published_at = pg_catalog.now()$f$,
$r$          validation_errors = '[]'::jsonb, last_error_code = NULL, last_error_message = NULL, last_published_at = pg_catalog.now()$r$);
-- With stock sync off the merchant keeps the marketplace quantity by hand: an edit must not replace it.
SELECT app.p39_patch('app.sync_job_finish(uuid, uuid, jsonb)'::regprocedure,
$f$      PERFORM app.sync_enqueue_inventory(v_job.tenant_id, v_job.listing_id, v_job.channel_connection_id, 'published');$f$,
$r$      IF v_job.job_type = 'listing_publish' OR EXISTS (
           SELECT 1 FROM public.channel_listings l
           JOIN public.sku_mappings m ON m.id = l.sku_mapping_id AND m.tenant_id = l.tenant_id
           JOIN public.channel_connections c ON c.id = l.channel_connection_id AND c.tenant_id = l.tenant_id
           WHERE l.id = v_job.listing_id AND l.tenant_id = v_job.tenant_id AND m.inventory_sync_enabled AND c.inventory_sync_enabled) THEN
        PERFORM app.sync_enqueue_inventory(v_job.tenant_id, v_job.listing_id, v_job.channel_connection_id, 'published');
      END IF;$r$);
SELECT app.p39_patch('app.sync_job_finish(uuid, uuid, jsonb)'::regprocedure,
$f$      UPDATE public.channel_listings SET status = 'inactive'$f$,
$r$      UPDATE public.channel_listings
      SET status = 'inactive', validation_errors = '[]'::jsonb, last_error_code = NULL, last_error_message = NULL$r$);
SELECT app.p39_patch('app.sync_job_finish(uuid, uuid, jsonb)'::regprocedure,
$f$      ELSIF v_job.job_type = 'listing_publish' THEN
        UPDATE public.channel_listings
        SET status = CASE WHEN pg_catalog.jsonb_array_length(v_errors) > 0 THEN 'rejected' ELSE 'error' END,
            validation_errors = v_errors
        WHERE id = v_job.listing_id AND tenant_id = v_job.tenant_id;
      ELSIF v_job.job_type IN ('listing_update', 'listing_deactivate') THEN
        UPDATE public.channel_listings
        SET status = 'error', validation_errors = v_errors
        WHERE$f$,
$r$      ELSIF v_job.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate') THEN
        UPDATE public.channel_listings
        SET status = CASE WHEN v_job.job_type = 'listing_deactivate' THEN 'error' ELSE app.listing_failed_status(v_code, v_errors) END,
            validation_errors = v_errors, last_error_code = app.listing_error_code(v_code, v_errors), last_error_message = v_message
        WHERE$r$);

SELECT app.p39_patch('app.sync_claim_jobs(integer, integer, uuid, boolean)'::regprocedure,
$f$      UPDATE public.channel_listings l SET status = 'error'
$f$,
$r$      UPDATE public.channel_listings l
      SET status = 'error', validation_errors = '[]'::jsonb, last_error_code = 'lease_expired',
          last_error_message = 'The worker stopped before it reported a result'
$r$);

-- A cancelled operation leaves the listing as it was before: failed when an error is still open.
SELECT app.p39_patch('app.rpc_channel_disconnect(uuid)'::regprocedure,
$f$  SET status = CASE status WHEN 'queued' THEN 'draft' WHEN 'deactivating' THEN 'live' ELSE status END$f$,
$r$  SET status = CASE WHEN last_error_code IS NOT NULL OR validation_errors <> '[]'::jsonb
                      THEN app.listing_failed_status(last_error_code, validation_errors)
                    WHEN status = 'queued' THEN 'draft' ELSE 'live' END$r$);

-- ===========================================================================
-- C. Fix and send again
-- ===========================================================================
SELECT app.p39_patch('app.rpc_sync_enqueue(text, uuid, uuid, text)'::regprocedure,
$f$    SELECT l.id, l.status, p.deleted_at INTO v_listing$f$,
$r$    SELECT l.id, l.status, p.deleted_at, l.on_channel INTO v_listing$r$);
SELECT app.p39_patch('app.rpc_sync_enqueue(text, uuid, uuid, text)'::regprocedure,
$f$    IF (p_job_type = 'listing_publish' AND v_listing.status NOT IN ('draft', 'rejected', 'error', 'inactive'))
       OR (p_job_type = 'listing_update' AND v_listing.status <> 'live')
       OR (p_job_type = 'listing_deactivate' AND v_listing.status NOT IN ('live', 'error')) THEN$f$,
$r$    IF (p_job_type = 'listing_publish' AND (v_listing.on_channel OR v_listing.status NOT IN ('draft', 'rejected', 'error', 'inactive')))
       OR (p_job_type = 'listing_update' AND NOT (v_listing.status = 'live' OR (v_listing.status IN ('rejected', 'error') AND v_listing.on_channel)))
       OR (p_job_type = 'listing_deactivate' AND NOT (v_listing.status IN ('live', 'error') OR (v_listing.status = 'rejected' AND v_listing.on_channel))) THEN$r$);
SELECT app.p39_patch('app.sync_retry_apply(uuid, uuid)'::regprocedure,
$f$(v_job.job_type = 'listing_update' AND l.status IN ('live', 'error'))$f$,
$r$(v_job.job_type = 'listing_update' AND l.status IN ('live', 'error', 'rejected'))$r$);
SELECT app.p39_patch('app.sync_retry_apply(uuid, uuid)'::regprocedure,
$f$(v_job.job_type = 'listing_publish' AND l.status IN$f$,
$r$(v_job.job_type = 'listing_publish' AND NOT l.on_channel AND l.status IN$r$);
-- A refused edit leaves the listing on the marketplace, so deleting the product must still take it down.
SELECT app.p39_patch('app.tg_products_deactivate_listings()'::regprocedure,
$f$      AND l.status IN ('live', 'error') AND$f$,
$r$      AND (l.status IN ('live', 'error') OR (l.status = 'rejected' AND l.on_channel)) AND$r$);

SELECT app.p39_patch('app.tg_channel_listings_guard()'::regprocedure,
$f$      IF OLD.status IN ('queued', 'live', 'deactivating') THEN$f$,
$r$      IF OLD.on_channel OR OLD.status IN ('queued', 'live', 'deactivating') THEN$r$);
SELECT app.p39_patch('app.tg_channel_listings_guard()'::regprocedure,
$f$  IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN$f$,
$r$  IF NEW.status IN ('live', 'inactive') THEN
    NEW.on_channel := NEW.status = 'live';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN$r$);
-- Removing the mapping removes the listing with it (a cascade, which skips the listing's own guard).
SELECT app.p39_patch('app.tg_sku_mappings_guard()'::regprocedure,
$f$                 AND l.status IN ('queued', 'live', 'deactivating')) THEN$f$,
$r$                 AND (l.on_channel OR l.status IN ('queued', 'live', 'deactivating'))) THEN$r$);

-- ===========================================================================
-- D. Real stock for a new listing
-- ===========================================================================
SELECT app.p39_patch('app.sync_job_context(uuid, uuid)'::regprocedure,
$f$    IF v_job.job_type = 'inventory_push' THEN$f$,
$r$    IF v_job.job_type IN ('inventory_push', 'listing_publish') THEN$r$);

DROP FUNCTION app.p39_patch(regprocedure, text, text, integer);

-- ===========================================================================
-- Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = 'public.channel_listings'::regclass AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'channel_listings must keep forced RLS';
  END IF;
  IF has_column_privilege('app_runtime', 'public.channel_listings', 'last_error_code', 'INSERT,UPDATE')
     OR has_column_privilege('app_runtime', 'public.channel_listings', 'on_channel', 'INSERT,UPDATE')
     OR has_column_privilege('app_runtime', 'public.channel_listings', 'last_error_message', 'INSERT,UPDATE')
     OR has_column_privilege('app_runtime', 'public.channel_listings', 'status', 'INSERT,UPDATE')
     OR has_any_column_privilege('anon', 'public.channel_listings', 'SELECT') OR has_any_column_privilege('authenticated', 'public.channel_listings', 'SELECT') THEN
    RAISE EXCEPTION 'listing status and errors are written by the sync functions only';
  END IF;
  FOR r IN
    SELECT p.oid::regprocedure::text AS f, p.proname, p.prosecdef, pg_get_userbyid(p.proowner) AS owner,
           has_function_privilege('app_runtime', p.oid, 'EXECUTE') AS runtime, has_function_privilege('sync_worker', p.oid, 'EXECUTE') AS worker
    FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace
      AND p.proname IN ('sync_job_finish', 'sync_claim_jobs', 'sync_job_context', 'rpc_sync_enqueue', 'rpc_channel_disconnect')
  LOOP
    IF r.owner <> 'sync_runner' OR NOT r.prosecdef OR r.runtime <> (r.proname LIKE 'rpc\_%') OR r.worker <> (r.proname LIKE 'sync\_%') THEN
      RAISE EXCEPTION '% has unexpected owner or grants', r.f;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND has_function_privilege('app_runtime', p.oid, 'EXECUTE')
               AND p.proname IN ('sync_retry_apply', 'listing_failed_status', 'listing_error_code'))
     OR EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'app'::regnamespace AND p.prosecdef
               AND p.proname IN ('tg_channel_listings_guard', 'tg_sku_mappings_guard')) THEN
    RAISE EXCEPTION 'unexpected grant or definer rights on a listing helper';
  END IF;
END $$;

RESET lock_timeout;
