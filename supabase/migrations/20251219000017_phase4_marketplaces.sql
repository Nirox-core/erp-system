-- Phase 4 (Part 1): marketplace connections, SKU mappings, listings, DB-backed sync queue.
--
--  M1  channel_connections: channel family + region pack validation, encrypted credential blob
--      (AES-256-GCM, encrypted in the Node server; the DB only stores bytes + key version +
--      masked preview), buffer stock / max listing cap, stock source warehouses.
--      Writes: tenant_admin / operations_manager only (restrictive RLS + column grants + BEFORE
--      trigger re-checking the role under FOR SHARE OF tm via app.require_role_locked).
--      The ciphertext column is not readable by app_runtime at all; the sync worker reads it
--      through app.sync_job_credentials(), which only answers for a job it currently leases.
--  M2  sku_mappings / channel_listings: composite tenant FKs + BEFORE guards that reject
--      foreign-tenant references before the role lock or any other lock.
--  M3  sync_jobs: outbox queue (idempotency key per tenant, coalesced inventory pushes, one
--      in-flight listing operation per listing, leases, exponential backoff, retry limit).
--      Tenant sessions enqueue only through app.rpc_sync_enqueue / app.rpc_sync_retry.
--  M4  sync_logs: append-only, payload redacted with the audit-log key rules.
--  M5  Stock hook: an AFTER trigger on stock_balances enqueues inventory pushes for live
--      listings (product or bundle containing it) in the same transaction as the ledger leg.
--  M6  Legacy app.rpc_stock_ledger_adjust is no longer executable by tenant sessions.
--
--  Roles: sync_runner (NOLOGIN, owns the definer functions), sync_worker (LOGIN, connection of
--  the queue worker; EXECUTE on the worker functions only, no table privileges).
--
--  Error codes: OM002 not found (DETAIL names the reference), OM003 idempotency key reused,
--  OM030 connection cannot sync (DETAIL connection_inactive | not_syncable),
--  OM031 listing state conflict (DETAIL listing_busy | listing_state | listing_active),
--  OM032 connection must be disconnected first, OM033 job not retryable, OM034 lease lost.

-- ===========================================================================
-- M6: retire the legacy Phase 1 ledger RPC (new code uses app.rpc_stock_*)
-- ===========================================================================
REVOKE ALL ON FUNCTION app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)
  FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, ledger_writer;
COMMENT ON FUNCTION app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text) IS
  'DEPRECATED (Phase 4): not executable by any application role. Use app.rpc_stock_adjust.';

-- ===========================================================================
-- Roles
-- ===========================================================================
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sync_runner') THEN
    CREATE ROLE sync_runner NOLOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sync_worker') THEN
    CREATE ROLE sync_worker LOGIN NOINHERIT NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sync_runner'
             AND (rolsuper OR rolbypassrls OR rolcanlogin OR rolcreaterole OR rolcreatedb)) THEN
    RAISE EXCEPTION 'sync_runner must be NOLOGIN NOSUPERUSER NOBYPASSRLS';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sync_worker'
             AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)) THEN
    RAISE EXCEPTION 'sync_worker must be NOSUPERUSER NOBYPASSRLS';
  END IF;
END $$;

GRANT sync_runner TO postgres;
GRANT USAGE ON SCHEMA public, app TO sync_runner;
GRANT USAGE ON SCHEMA app TO sync_worker;
GRANT EXECUTE ON FUNCTION
  app.current_tenant_id(), app.current_role(), app.current_app_user_id(), app.tenant_matches(uuid),
  app.require_tenant(), app.require_role_locked(text[]), app.redact_audit_json(jsonb), app.audit_key_is_sensitive(text)
TO sync_runner;

-- Row scope for sync_runner: inside a tenant request it sees only that tenant; with no request
-- context it sees every tenant only when the session login is the queue worker.
CREATE OR REPLACE FUNCTION app.sync_runner_scope(p_tenant uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT p_tenant IS NOT NULL AND (
    p_tenant = (SELECT app.current_tenant_id())
    OR ((SELECT app.current_tenant_id()) IS NULL
        AND pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER'))
  );
$$;
REVOKE ALL ON FUNCTION app.sync_runner_scope(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sync_runner_scope(uuid) TO sync_runner;

-- ===========================================================================
-- M1: channel catalog (mirrors adapters/marketplace/registry.ts)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.channel_region_valid(p_channel text, p_region text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE p_channel
    WHEN 'amazon' THEN p_region IN ('IN', 'US', 'UK', 'EU', 'AE')
    WHEN 'flipkart' THEN p_region = 'IN'
    WHEN 'meesho' THEN p_region = 'IN'
    WHEN 'ebay' THEN p_region IN ('US', 'UK', 'EU', 'GLOBAL')
    WHEN 'walmart' THEN p_region = 'US'
    WHEN 'noon' THEN p_region = 'AE'
    WHEN 'shopify' THEN p_region IN ('IN', 'US', 'UK', 'EU', 'AE', 'GLOBAL')
    WHEN 'woocommerce' THEN p_region IN ('IN', 'US', 'UK', 'EU', 'AE', 'GLOBAL')
    WHEN 'sandbox_simulator' THEN p_region IN ('IN', 'US', 'UK', 'EU', 'AE', 'GLOBAL')
    WHEN 'pos' THEN p_region IN ('IN', 'US', 'UK', 'EU', 'AE', 'GLOBAL')
    ELSE false
  END;
$$;
REVOKE ALL ON FUNCTION app.channel_region_valid(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.channel_region_valid(text, text) TO app_runtime, sync_runner, tenant_provisioner;

-- ===========================================================================
-- M1: channel_connections
-- ===========================================================================
ALTER TABLE public.channel_connections
  ADD COLUMN display_name text,
  ADD COLUMN external_account_ref text,
  ADD COLUMN credentials_preview jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN credentials_updated_at timestamptz,
  ADD COLUMN buffer_stock integer NOT NULL DEFAULT 0,
  ADD COLUMN max_listing_qty integer,
  ADD COLUMN inventory_sync_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN stock_warehouse_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN last_error_code text,
  ADD COLUMN last_error_at timestamptz,
  ADD COLUMN created_by uuid;

-- (tenant_id, id) key and composite child FKs already exist (migration 012).
ALTER TABLE public.channel_connections
  ADD CONSTRAINT channel_connections_region_check CHECK (region IN ('IN', 'US', 'UK', 'EU', 'AE', 'GLOBAL')),
  ADD CONSTRAINT channel_connections_channel_region_check CHECK (app.channel_region_valid(channel, region)),
  ADD CONSTRAINT channel_connections_status_check CHECK (
    status IN ('pending', 'connected', 'sandbox', 'error', 'disconnected')),
  ADD CONSTRAINT channel_connections_sandbox_status CHECK (
    (status <> 'sandbox' OR sandbox) AND (status <> 'connected' OR NOT sandbox)),
  ADD CONSTRAINT channel_connections_simulator_sandbox CHECK (channel <> 'sandbox_simulator' OR sandbox),
  ADD CONSTRAINT channel_connections_cipher_pair CHECK (
    (credentials_ciphertext IS NULL) = (credentials_key_version IS NULL)),
  ADD CONSTRAINT channel_connections_sandbox_no_secrets CHECK (NOT sandbox OR credentials_ciphertext IS NULL),
  ADD CONSTRAINT channel_connections_cipher_size CHECK (
    credentials_ciphertext IS NULL OR octet_length(credentials_ciphertext) BETWEEN 32 AND 16384),
  ADD CONSTRAINT channel_connections_key_version_check CHECK (
    credentials_key_version IS NULL OR credentials_key_version BETWEEN 1 AND 32767),
  ADD CONSTRAINT channel_connections_preview_shape CHECK (
    jsonb_typeof(credentials_preview) = 'object' AND char_length(credentials_preview::text) <= 1024),
  ADD CONSTRAINT channel_connections_display_name_check CHECK (
    display_name IS NULL OR display_name ~ '^[[:print:]]{1,80}$'),
  ADD CONSTRAINT channel_connections_account_ref_check CHECK (
    external_account_ref IS NULL OR external_account_ref ~ '^[[:print:]]{1,200}$'),
  ADD CONSTRAINT channel_connections_buffer_check CHECK (buffer_stock BETWEEN 0 AND 1000000),
  ADD CONSTRAINT channel_connections_max_qty_check CHECK (
    max_listing_qty IS NULL OR max_listing_qty BETWEEN 1 AND 1000000),
  ADD CONSTRAINT channel_connections_wh_count CHECK (cardinality(stock_warehouse_ids) <= 50),
  ADD CONSTRAINT channel_connections_error_code_check CHECK (
    last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,60}$');

CREATE OR REPLACE FUNCTION app.tg_channel_connections_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid;
BEGIN
  IF current_user = 'app_runtime' THEN
    v_tenant := app.current_tenant_id();
    -- Foreign tenant ids are rejected before the role lock and before the quota trigger's
    -- advisory lock, so they cannot contend or probe another tenant.
    IF TG_OP <> 'DELETE' AND NEW.tenant_id IS DISTINCT FROM v_tenant THEN
      RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
    END IF;
    PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);

    IF TG_OP = 'INSERT' THEN
      NEW.status := CASE WHEN NEW.sandbox THEN 'sandbox' ELSE 'pending' END;
      NEW.created_by := app.current_app_user_id();
      NEW.last_sync_at := NULL;
      NEW.last_error_code := NULL;
      NEW.last_error_at := NULL;
    ELSIF TG_OP = 'UPDATE' THEN
      -- Tenants may park a connection (pending / disconnected) or re-arm a sandbox; only the
      -- worker can mark a live connection connected / error.
      IF NEW.status IS DISTINCT FROM OLD.status
         AND NOT (NEW.status IN ('pending', 'disconnected') OR (NEW.sandbox AND NEW.status = 'sandbox')) THEN
        RAISE EXCEPTION 'status transition not allowed' USING ERRCODE = '42501';
      END IF;
      IF NEW.status = 'pending' AND NEW.sandbox THEN
        NEW.status := 'sandbox';
      END IF;
    ELSE
      IF OLD.status <> 'disconnected' THEN
        RAISE EXCEPTION 'disconnect the channel before removing it' USING ERRCODE = 'OM032';
      END IF;
      RETURN OLD;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.unnest(NEW.stock_warehouse_ids) AS w(id)
    WHERE NOT EXISTS (SELECT 1 FROM public.warehouses x WHERE x.id = w.id AND x.tenant_id = NEW.tenant_id)
  ) THEN
    RAISE EXCEPTION 'warehouse not found' USING ERRCODE = 'OM002', DETAIL = 'stock_warehouse_ids';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_channel_connections_guard() FROM PUBLIC;

-- Name sorts before channel_connections_plan_quota: the guard fires first.
CREATE TRIGGER channel_connections_05_guard
BEFORE INSERT OR UPDATE OR DELETE ON public.channel_connections
FOR EACH ROW EXECUTE FUNCTION app.tg_channel_connections_guard();

-- ===========================================================================
-- M2: sku_mappings
-- ===========================================================================
ALTER TABLE public.sku_mappings
  ADD COLUMN buffer_stock integer,
  ADD COLUMN max_listing_qty integer,
  ADD COLUMN inventory_sync_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN created_by uuid;

ALTER TABLE public.sku_mappings
  ADD CONSTRAINT sku_mappings_tenant_id_id_key UNIQUE (tenant_id, id),
  ADD CONSTRAINT sku_mappings_one_per_product UNIQUE (tenant_id, channel_connection_id, product_id),
  ADD CONSTRAINT sku_mappings_external_sku_check CHECK (
    external_sku ~ '^[[:print:]]{1,100}$' AND external_sku = btrim(external_sku)),
  ADD CONSTRAINT sku_mappings_external_listing_check CHECK (
    external_listing_id IS NULL OR external_listing_id ~ '^[[:print:]]{1,120}$'),
  ADD CONSTRAINT sku_mappings_buffer_check CHECK (buffer_stock IS NULL OR buffer_stock BETWEEN 0 AND 1000000),
  ADD CONSTRAINT sku_mappings_max_qty_check CHECK (
    max_listing_qty IS NULL OR max_listing_qty BETWEEN 1 AND 1000000);

CREATE INDEX sku_mappings_tenant_connection_idx ON public.sku_mappings (tenant_id, channel_connection_id);

-- ===========================================================================
-- M2: channel_listings
-- ===========================================================================
CREATE TABLE public.channel_listings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  channel_connection_id uuid NOT NULL,
  sku_mapping_id uuid NOT NULL,
  product_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  title text,
  selling_price numeric(14, 4),
  mrp numeric(14, 4),
  currency text,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  external_listing_id text,
  validation_errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_pushed_qty integer,
  last_published_at timestamptz,
  last_inventory_push_at timestamptz,
  status_changed_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT channel_listings_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT channel_listings_one_per_mapping UNIQUE (tenant_id, sku_mapping_id),
  CONSTRAINT channel_listings_connection_fkey
    FOREIGN KEY (tenant_id, channel_connection_id) REFERENCES public.channel_connections (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT channel_listings_mapping_fkey
    FOREIGN KEY (tenant_id, sku_mapping_id) REFERENCES public.sku_mappings (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT channel_listings_product_fkey
    FOREIGN KEY (tenant_id, product_id) REFERENCES public.products (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT channel_listings_status_check CHECK (
    status IN ('draft', 'queued', 'live', 'rejected', 'deactivating', 'inactive', 'error')),
  CONSTRAINT channel_listings_title_check CHECK (title IS NULL OR char_length(btrim(title)) BETWEEN 1 AND 200),
  CONSTRAINT channel_listings_price_nonneg CHECK (
    (selling_price IS NULL OR selling_price >= 0) AND (mrp IS NULL OR mrp >= 0)),
  CONSTRAINT channel_listings_price_le_mrp CHECK (mrp IS NULL OR selling_price IS NULL OR selling_price <= mrp),
  CONSTRAINT channel_listings_currency_check CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  CONSTRAINT channel_listings_attributes_shape CHECK (
    jsonb_typeof(attributes) = 'object' AND char_length(attributes::text) <= 16384),
  CONSTRAINT channel_listings_errors_shape CHECK (
    jsonb_typeof(validation_errors) = 'array' AND char_length(validation_errors::text) <= 16384),
  CONSTRAINT channel_listings_external_check CHECK (
    external_listing_id IS NULL OR external_listing_id ~ '^[[:print:]]{1,120}$'),
  CONSTRAINT channel_listings_pushed_nonneg CHECK (last_pushed_qty IS NULL OR last_pushed_qty >= 0)
);
CREATE INDEX channel_listings_tenant_conn_status_idx ON public.channel_listings (tenant_id, channel_connection_id, status);
CREATE INDEX channel_listings_tenant_product_idx ON public.channel_listings (tenant_id, product_id);
CREATE TRIGGER channel_listings_updated_at
BEFORE UPDATE ON public.channel_listings
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ===========================================================================
-- M2: guards (foreign references rejected before the role lock / any other lock)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.tg_sku_mappings_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF current_user <> 'app_runtime' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
      RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
    END IF;
    -- Invisible under RLS when it belongs to another tenant: same answer as "does not exist".
    IF NOT EXISTS (SELECT 1 FROM public.channel_connections c
                   WHERE c.id = NEW.channel_connection_id AND c.tenant_id = NEW.tenant_id) THEN
      RAISE EXCEPTION 'channel connection not found' USING ERRCODE = 'OM002', DETAIL = 'channel_connection_id';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.products p
                   WHERE p.id = NEW.product_id AND p.tenant_id = NEW.tenant_id AND p.deleted_at IS NULL) THEN
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
    END IF;
  END IF;

  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);

  IF TG_OP = 'INSERT' THEN
    NEW.created_by := app.current_app_user_id();
  ELSIF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM public.channel_listings l
               WHERE l.tenant_id = OLD.tenant_id AND l.sku_mapping_id = OLD.id
                 AND l.status IN ('queued', 'live', 'deactivating')) THEN
      RAISE EXCEPTION 'deactivate the listing before removing the mapping' USING ERRCODE = 'OM031', DETAIL = 'listing_active';
    END IF;
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_sku_mappings_guard() FROM PUBLIC;
CREATE TRIGGER sku_mappings_05_guard
BEFORE INSERT OR UPDATE OR DELETE ON public.sku_mappings
FOR EACH ROW EXECUTE FUNCTION app.tg_sku_mappings_guard();

CREATE OR REPLACE FUNCTION app.tg_channel_listings_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_map record;
  v_runtime boolean := current_user = 'app_runtime';
BEGIN
  IF v_runtime AND TG_OP <> 'DELETE' AND NEW.tenant_id IS DISTINCT FROM app.current_tenant_id() THEN
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;

  IF TG_OP <> 'DELETE' THEN
    -- Product and connection always come from the mapping, never from the caller.
    SELECT m.product_id, m.channel_connection_id INTO v_map
    FROM public.sku_mappings m
    WHERE m.id = NEW.sku_mapping_id AND m.tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'sku mapping not found' USING ERRCODE = 'OM002', DETAIL = 'sku_mapping_id';
    END IF;
    NEW.product_id := v_map.product_id;
    NEW.channel_connection_id := v_map.channel_connection_id;
  END IF;

  IF v_runtime THEN
    PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
    IF TG_OP = 'INSERT' THEN
      NEW.status := 'draft';
      NEW.external_listing_id := NULL;
      NEW.validation_errors := '[]'::jsonb;
      NEW.last_pushed_qty := NULL;
      NEW.last_published_at := NULL;
      NEW.last_inventory_push_at := NULL;
      NEW.created_by := app.current_app_user_id();
    ELSIF TG_OP = 'UPDATE' THEN
      IF OLD.status IN ('queued', 'deactivating') THEN
        RAISE EXCEPTION 'listing has a pending marketplace operation' USING ERRCODE = 'OM031', DETAIL = 'listing_busy';
      END IF;
    ELSE
      IF OLD.status IN ('queued', 'live', 'deactivating') THEN
        RAISE EXCEPTION 'deactivate the listing before deleting it' USING ERRCODE = 'OM031', DETAIL = 'listing_active';
      END IF;
      RETURN OLD;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.status_changed_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_channel_listings_guard() FROM PUBLIC;
CREATE TRIGGER channel_listings_05_guard
BEFORE INSERT OR UPDATE OR DELETE ON public.channel_listings
FOR EACH ROW EXECUTE FUNCTION app.tg_channel_listings_guard();

-- ===========================================================================
-- M3: sync_jobs (outbox queue)
-- ===========================================================================
CREATE TABLE public.sync_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  channel_connection_id uuid NOT NULL,
  listing_id uuid,
  job_type text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  idempotency_key text NOT NULL,
  request jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 6,
  run_after timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  leased_until timestamptz,
  last_error_code text,
  last_error text,
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT sync_jobs_idempotency_key UNIQUE (tenant_id, idempotency_key),
  CONSTRAINT sync_jobs_connection_fkey
    FOREIGN KEY (tenant_id, channel_connection_id) REFERENCES public.channel_connections (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT sync_jobs_listing_fkey
    FOREIGN KEY (tenant_id, listing_id) REFERENCES public.channel_listings (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT sync_jobs_type_check CHECK (job_type IN (
    'connection_test', 'listing_publish', 'listing_update', 'listing_deactivate', 'inventory_push')),
  CONSTRAINT sync_jobs_listing_required CHECK ((job_type = 'connection_test') = (listing_id IS NULL)),
  CONSTRAINT sync_jobs_status_check CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'dead', 'cancelled')),
  CONSTRAINT sync_jobs_key_format CHECK (idempotency_key ~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$'),
  CONSTRAINT sync_jobs_attempts_check CHECK (attempts >= 0 AND max_attempts BETWEEN 1 AND 20),
  CONSTRAINT sync_jobs_lease_pair CHECK ((status = 'running') = (lease_token IS NOT NULL AND leased_until IS NOT NULL)),
  CONSTRAINT sync_jobs_error_code_check CHECK (last_error_code IS NULL OR last_error_code ~ '^[a-z0-9_]{1,60}$'),
  CONSTRAINT sync_jobs_error_len CHECK (last_error IS NULL OR char_length(last_error) <= 500),
  CONSTRAINT sync_jobs_request_shape CHECK (jsonb_typeof(request) = 'object' AND char_length(request::text) <= 4096),
  CONSTRAINT sync_jobs_result_shape CHECK (jsonb_typeof(result) = 'object' AND char_length(result::text) <= 8192)
);
CREATE INDEX sync_jobs_tenant_status_idx ON public.sync_jobs (tenant_id, status, run_after);
CREATE INDEX sync_jobs_tenant_listing_idx ON public.sync_jobs (tenant_id, listing_id, created_at DESC);
CREATE INDEX sync_jobs_tenant_conn_idx ON public.sync_jobs (tenant_id, channel_connection_id, created_at DESC);
-- Worker-only (cross-tenant) access paths: due queue and expired leases.
CREATE INDEX sync_jobs_due_idx ON public.sync_jobs (run_after) WHERE status = 'queued';
CREATE INDEX sync_jobs_lease_idx ON public.sync_jobs (leased_until) WHERE status = 'running';
-- At most one queued inventory push per listing (later stock changes coalesce into it; the
-- quantity is computed when the job runs).
CREATE UNIQUE INDEX sync_jobs_inventory_coalesce_key ON public.sync_jobs (tenant_id, listing_id)
  WHERE job_type = 'inventory_push' AND status = 'queued';
-- At most one in-flight publish / update / deactivate per listing.
CREATE UNIQUE INDEX sync_jobs_listing_inflight_key ON public.sync_jobs (tenant_id, listing_id)
  WHERE job_type IN ('listing_publish', 'listing_update', 'listing_deactivate') AND status IN ('queued', 'running');
CREATE TRIGGER sync_jobs_updated_at
BEFORE UPDATE ON public.sync_jobs
FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ===========================================================================
-- M4: sync_logs (append-only, redacted)
-- ===========================================================================
ALTER TABLE public.sync_logs DROP CONSTRAINT IF EXISTS sync_logs_channel_connection_id_fkey;
ALTER TABLE public.sync_logs
  ADD COLUMN job_id uuid,
  ADD COLUMN listing_id uuid,
  ADD COLUMN event text NOT NULL DEFAULT 'legacy',
  ADD COLUMN attempt integer,
  ADD COLUMN duration_ms integer,
  ADD COLUMN http_status integer,
  ADD COLUMN error_code text;
ALTER TABLE public.sync_logs
  ADD CONSTRAINT sync_logs_direction_check CHECK (direction IN ('outbound', 'inbound')),
  ADD CONSTRAINT sync_logs_status_check CHECK (status IN ('success', 'retry', 'failed', 'dead', 'skipped')),
  ADD CONSTRAINT sync_logs_event_check CHECK (event ~ '^[a-z0-9_.]{1,60}$'),
  ADD CONSTRAINT sync_logs_error_code_check CHECK (error_code IS NULL OR error_code ~ '^[a-z0-9_]{1,60}$'),
  ADD CONSTRAINT sync_logs_error_len CHECK (error_message IS NULL OR char_length(error_message) <= 500),
  ADD CONSTRAINT sync_logs_payload_shape CHECK (jsonb_typeof(payload) = 'object' AND char_length(payload::text) <= 8192),
  ADD CONSTRAINT sync_logs_numbers_check CHECK (
    (attempt IS NULL OR attempt >= 0) AND (duration_ms IS NULL OR duration_ms >= 0)
    AND (http_status IS NULL OR http_status BETWEEN 100 AND 599));
CREATE INDEX sync_logs_tenant_conn_created_idx ON public.sync_logs (tenant_id, channel_connection_id, created_at DESC);
CREATE INDEX sync_logs_tenant_job_idx ON public.sync_logs (tenant_id, job_id);

CREATE OR REPLACE FUNCTION app.tg_sync_logs_stamp()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.created_at := pg_catalog.now();
  NEW.payload := app.redact_audit_json(coalesce(NEW.payload, '{}'::jsonb));
  IF NEW.error_message ~* '(password|passwd|token|secret|api[_-]?key|private[_-]?key|authorization|bearer|cookie|jwt)' THEN
    NEW.error_message := '[redacted]';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_sync_logs_stamp() FROM PUBLIC;
CREATE TRIGGER sync_logs_stamp BEFORE INSERT ON public.sync_logs
FOR EACH ROW EXECUTE FUNCTION app.tg_sync_logs_stamp();

CREATE OR REPLACE FUNCTION app.tg_sync_logs_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'sync_logs rows are immutable' USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION app.tg_sync_logs_immutable() FROM PUBLIC;
CREATE TRIGGER sync_logs_immutable BEFORE UPDATE OR DELETE ON public.sync_logs
FOR EACH ROW EXECUTE FUNCTION app.tg_sync_logs_immutable();
CREATE TRIGGER sync_logs_no_truncate BEFORE TRUNCATE ON public.sync_logs
FOR EACH STATEMENT EXECUTE FUNCTION app.tg_sync_logs_immutable();

-- ===========================================================================
-- M3: queue internals (owned by sync_runner)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.sync_enqueue_inventory(p_tenant uuid, p_listing uuid, p_connection uuid, p_reason text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, listing_id, job_type, idempotency_key, request, created_by)
  VALUES (p_tenant, p_connection, p_listing, 'inventory_push',
          'inv:' || pg_catalog.replace(gen_random_uuid()::text, '-', ''),
          pg_catalog.jsonb_build_object('reason', p_reason), app.current_app_user_id())
  ON CONFLICT (tenant_id, listing_id) WHERE job_type = 'inventory_push' AND status = 'queued' DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT j.id INTO v_id FROM public.sync_jobs j
    WHERE j.tenant_id = p_tenant AND j.listing_id = p_listing
      AND j.job_type = 'inventory_push' AND j.status = 'queued';
  END IF;
  RETURN v_id;
END;
$$;

-- M5: stock hook. Runs inside the ledger transaction (same statement as the snapshot update).
CREATE OR REPLACE FUNCTION app.tg_stock_balances_enqueue_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  r record;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.available = NEW.available THEN
    RETURN NULL;
  END IF;
  FOR r IN
    SELECT l.id, l.channel_connection_id
    FROM public.channel_listings l
    JOIN public.sku_mappings m ON m.id = l.sku_mapping_id AND m.tenant_id = l.tenant_id
    JOIN public.channel_connections c ON c.id = l.channel_connection_id AND c.tenant_id = l.tenant_id
    WHERE l.tenant_id = NEW.tenant_id
      AND l.status = 'live'
      AND c.status IN ('connected', 'sandbox')
      AND c.inventory_sync_enabled AND m.inventory_sync_enabled
      AND (cardinality(c.stock_warehouse_ids) = 0 OR NEW.warehouse_id = ANY (c.stock_warehouse_ids))
      AND (l.product_id = NEW.product_id
           OR l.product_id IN (SELECT b.bundle_product_id FROM public.product_bundle_items b
                               WHERE b.tenant_id = NEW.tenant_id AND b.component_product_id = NEW.product_id))
  LOOP
    PERFORM app.sync_enqueue_inventory(NEW.tenant_id, r.id, r.channel_connection_id, 'stock_change');
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_stock_balances_enqueue_push() FROM PUBLIC;
CREATE TRIGGER stock_balances_enqueue_push
AFTER INSERT OR UPDATE OF available ON public.stock_balances
FOR EACH ROW EXECUTE FUNCTION app.tg_stock_balances_enqueue_push();

-- Lease check shared by the worker functions.
CREATE OR REPLACE FUNCTION app.sync_lease(p_job uuid, p_lease uuid)
RETURNS public.sync_jobs
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_job public.sync_jobs;
BEGIN
  SELECT * INTO v_job FROM public.sync_jobs j WHERE j.id = p_job FOR UPDATE;
  IF NOT FOUND OR v_job.status <> 'running' OR v_job.lease_token IS DISTINCT FROM p_lease
     OR v_job.leased_until <= pg_catalog.now() THEN
    RAISE EXCEPTION 'job lease lost' USING ERRCODE = 'OM034';
  END IF;
  RETURN v_job;
END;
$$;

-- ===========================================================================
-- M3: tenant RPCs (callable by app_runtime inside withTenant)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.rpc_sync_enqueue(
  p_job_type text, p_connection_id uuid, p_listing_id uuid, p_idempotency_key text
)
RETURNS TABLE (job_id uuid, replayed boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_conn record;
  v_listing record;
  v_existing record;
  v_id uuid;
  v_request jsonb;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  IF p_job_type IS NULL OR p_job_type NOT IN (
    'connection_test', 'listing_publish', 'listing_update', 'listing_deactivate', 'inventory_push') THEN
    RAISE EXCEPTION 'invalid job type' USING ERRCODE = '22023', DETAIL = 'job_type';
  END IF;
  IF p_idempotency_key IS NULL OR p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9:_-]{7,119}$' THEN
    RAISE EXCEPTION 'invalid idempotency key' USING ERRCODE = '22023', DETAIL = 'idempotency_key';
  END IF;
  IF (p_job_type = 'connection_test') <> (p_listing_id IS NULL) THEN
    RAISE EXCEPTION 'listing required for this job type' USING ERRCODE = '22023', DETAIL = 'listing_id';
  END IF;
  v_request := pg_catalog.jsonb_build_object(
    'job_type', p_job_type, 'connection_id', p_connection_id, 'listing_id', p_listing_id);

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('sync_job:' || v_tenant::text || ':' || p_idempotency_key, 0));
  SELECT j.id, j.request INTO v_existing
  FROM public.sync_jobs j WHERE j.tenant_id = v_tenant AND j.idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing.request IS DISTINCT FROM v_request THEN
      RAISE EXCEPTION 'idempotency key reused with different parameters' USING ERRCODE = 'OM003';
    END IF;
    job_id := v_existing.id;
    replayed := true;
    RETURN NEXT;
    RETURN;
  END IF;

  -- FOR SHARE serialises with rpc_channel_disconnect (FOR UPDATE).
  SELECT c.id, c.channel, c.status INTO v_conn
  FROM public.channel_connections c
  WHERE c.id = p_connection_id AND c.tenant_id = v_tenant
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel connection not found' USING ERRCODE = 'OM002', DETAIL = 'channel_connection_id';
  END IF;
  IF v_conn.channel = 'pos' THEN
    RAISE EXCEPTION 'channel does not sync' USING ERRCODE = 'OM030', DETAIL = 'not_syncable';
  END IF;
  IF p_job_type = 'connection_test' THEN
    IF v_conn.status = 'disconnected' THEN
      RAISE EXCEPTION 'channel is disconnected' USING ERRCODE = 'OM030', DETAIL = 'connection_inactive';
    END IF;
  ELSIF v_conn.status NOT IN ('connected', 'sandbox') THEN
    RAISE EXCEPTION 'channel is not connected' USING ERRCODE = 'OM030', DETAIL = 'connection_inactive';
  END IF;

  IF p_job_type <> 'connection_test' THEN
    SELECT l.id, l.status, p.deleted_at INTO v_listing
    FROM public.channel_listings l
    JOIN public.products p ON p.id = l.product_id AND p.tenant_id = l.tenant_id
    WHERE l.id = p_listing_id AND l.tenant_id = v_tenant AND l.channel_connection_id = p_connection_id
    FOR UPDATE OF l;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'listing not found' USING ERRCODE = 'OM002', DETAIL = 'listing_id';
    END IF;
    IF v_listing.deleted_at IS NOT NULL AND p_job_type <> 'listing_deactivate' THEN
      RAISE EXCEPTION 'product not found' USING ERRCODE = 'OM002', DETAIL = 'product_id';
    END IF;

    IF p_job_type = 'inventory_push' THEN
      IF v_listing.status <> 'live' THEN
        RAISE EXCEPTION 'listing is not live' USING ERRCODE = 'OM031', DETAIL = 'listing_state';
      END IF;
      job_id := app.sync_enqueue_inventory(v_tenant, p_listing_id, p_connection_id, 'manual');
      replayed := false;
      RETURN NEXT;
      RETURN;
    END IF;

    IF EXISTS (SELECT 1 FROM public.sync_jobs j
               WHERE j.tenant_id = v_tenant AND j.listing_id = p_listing_id
                 AND j.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate')
                 AND j.status IN ('queued', 'running')) THEN
      RAISE EXCEPTION 'listing has a pending marketplace operation' USING ERRCODE = 'OM031', DETAIL = 'listing_busy';
    END IF;
    IF (p_job_type = 'listing_publish' AND v_listing.status NOT IN ('draft', 'rejected', 'error', 'inactive'))
       OR (p_job_type = 'listing_update' AND v_listing.status <> 'live')
       OR (p_job_type = 'listing_deactivate' AND v_listing.status NOT IN ('live', 'error')) THEN
      RAISE EXCEPTION 'listing state does not allow this operation' USING ERRCODE = 'OM031', DETAIL = 'listing_state';
    END IF;

    UPDATE public.channel_listings l
    SET status = CASE p_job_type
                   WHEN 'listing_publish' THEN 'queued'
                   WHEN 'listing_deactivate' THEN 'deactivating'
                   ELSE l.status END
    WHERE l.id = p_listing_id AND l.tenant_id = v_tenant;
  END IF;

  INSERT INTO public.sync_jobs (tenant_id, channel_connection_id, listing_id, job_type, idempotency_key, request, created_by)
  VALUES (v_tenant, p_connection_id, p_listing_id, p_job_type, p_idempotency_key, v_request, app.current_app_user_id())
  RETURNING id INTO v_id;
  job_id := v_id;
  replayed := false;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_sync_retry(p_job_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_job record;
  v_conn_status text;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT j.* INTO v_job FROM public.sync_jobs j WHERE j.id = p_job_id AND j.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'job not found' USING ERRCODE = 'OM002', DETAIL = 'job_id';
  END IF;
  IF v_job.status NOT IN ('failed', 'dead') THEN
    RAISE EXCEPTION 'only failed jobs can be retried' USING ERRCODE = 'OM033';
  END IF;
  SELECT c.status INTO v_conn_status FROM public.channel_connections c
  WHERE c.id = v_job.channel_connection_id AND c.tenant_id = v_tenant FOR SHARE;
  IF v_conn_status IS NULL OR v_conn_status = 'disconnected'
     OR (v_job.job_type <> 'connection_test' AND v_conn_status NOT IN ('connected', 'sandbox')) THEN
    RAISE EXCEPTION 'channel is not connected' USING ERRCODE = 'OM030', DETAIL = 'connection_inactive';
  END IF;

  IF v_job.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate') THEN
    IF EXISTS (SELECT 1 FROM public.sync_jobs j
               WHERE j.tenant_id = v_tenant AND j.listing_id = v_job.listing_id AND j.id <> v_job.id
                 AND j.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate')
                 AND j.status IN ('queued', 'running')) THEN
      RAISE EXCEPTION 'listing has a pending marketplace operation' USING ERRCODE = 'OM031', DETAIL = 'listing_busy';
    END IF;
    -- Same state rules as rpc_sync_enqueue, plus: a newer job for the listing supersedes this one
    -- (otherwise retrying an old failed publish could re-create a live listing).
    IF EXISTS (SELECT 1 FROM public.sync_jobs j
               WHERE j.tenant_id = v_tenant AND j.listing_id = v_job.listing_id AND j.id <> v_job.id
                 AND j.job_type IN ('listing_publish', 'listing_update', 'listing_deactivate')
                 AND (j.created_at, j.id) > (v_job.created_at, v_job.id)) THEN
      RAISE EXCEPTION 'a newer operation exists for this listing' USING ERRCODE = 'OM031', DETAIL = 'listing_state';
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM public.channel_listings l
         WHERE l.id = v_job.listing_id AND l.tenant_id = v_tenant
           AND ((v_job.job_type = 'listing_publish' AND l.status IN ('draft', 'rejected', 'error', 'inactive'))
             OR (v_job.job_type = 'listing_update' AND l.status IN ('live', 'error'))
             OR (v_job.job_type = 'listing_deactivate' AND l.status IN ('live', 'error')))) THEN
      RAISE EXCEPTION 'listing state does not allow this operation' USING ERRCODE = 'OM031', DETAIL = 'listing_state';
    END IF;
    UPDATE public.channel_listings l
    SET status = CASE v_job.job_type
                   WHEN 'listing_publish' THEN 'queued'
                   WHEN 'listing_deactivate' THEN 'deactivating'
                   ELSE l.status END
    WHERE l.id = v_job.listing_id AND l.tenant_id = v_tenant;
  ELSIF v_job.job_type = 'inventory_push' THEN
    -- A newer queued push already covers this listing: nothing to revive.
    IF EXISTS (SELECT 1 FROM public.sync_jobs j
               WHERE j.tenant_id = v_tenant AND j.listing_id = v_job.listing_id
                 AND j.job_type = 'inventory_push' AND j.status = 'queued') THEN
      RAISE EXCEPTION 'a newer inventory push is already queued' USING ERRCODE = 'OM033';
    END IF;
  END IF;

  UPDATE public.sync_jobs
  SET status = 'queued', attempts = 0, run_after = pg_catalog.now(), completed_at = NULL,
      lease_token = NULL, leased_until = NULL
  WHERE id = v_job.id;
  RETURN v_job.id;
END;
$$;

CREATE OR REPLACE FUNCTION app.rpc_channel_disconnect(p_connection_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_tenant uuid := app.require_tenant();
  v_status text;
  v_cancelled integer;
BEGIN
  PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  SELECT c.status INTO v_status FROM public.channel_connections c
  WHERE c.id = p_connection_id AND c.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'channel connection not found' USING ERRCODE = 'OM002', DETAIL = 'channel_connection_id';
  END IF;
  IF v_status = 'disconnected' THEN
    RETURN 0;
  END IF;

  UPDATE public.sync_jobs
  SET status = 'cancelled', completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
      last_error_code = 'connection_disconnected'
  WHERE tenant_id = v_tenant AND channel_connection_id = p_connection_id AND status IN ('queued', 'running');
  GET DIAGNOSTICS v_cancelled = ROW_COUNT;

  UPDATE public.channel_listings
  SET status = CASE status WHEN 'queued' THEN 'draft' WHEN 'deactivating' THEN 'live' ELSE status END
  WHERE tenant_id = v_tenant AND channel_connection_id = p_connection_id AND status IN ('queued', 'deactivating');

  -- Secrets are wiped on disconnect; reconnecting requires new credentials.
  UPDATE public.channel_connections
  SET status = 'disconnected', credentials_ciphertext = NULL, credentials_key_version = NULL,
      credentials_preview = '{}'::jsonb, credentials_updated_at = pg_catalog.now()
  WHERE id = p_connection_id AND tenant_id = v_tenant;
  RETURN v_cancelled;
END;
$$;

-- ===========================================================================
-- M3: worker functions (EXECUTE: sync_worker only)
-- ===========================================================================
CREATE OR REPLACE FUNCTION app.sync_claim_jobs(
  p_limit integer, p_lease_seconds integer, p_tenant uuid DEFAULT NULL, p_sandbox_only boolean DEFAULT false
)
RETURNS TABLE (
  job_id uuid, lease_token uuid, tenant_id uuid, channel_connection_id uuid, channel text, region text,
  sandbox boolean, job_type text, listing_id uuid, attempts integer, max_attempts integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 10), 1), 50);
  v_lease integer := least(greatest(coalesce(p_lease_seconds, 120), 30), 900);
BEGIN
  -- Expired leases: the attempt already counted; requeue or give up.
  -- An expired inventory push is superseded (not requeued) when a newer push already covers the
  -- listing: a queued sibling, or a newer expired sibling. The unique coalescing index allows one
  -- queued push per listing, so requeueing it would raise 23505 and block every claim.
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

  UPDATE public.sync_jobs j
  SET status = CASE WHEN j.attempts >= j.max_attempts THEN 'dead' ELSE 'queued' END,
      completed_at = CASE WHEN j.attempts >= j.max_attempts THEN pg_catalog.now() END,
      last_error_code = 'lease_expired', lease_token = NULL, leased_until = NULL,
      run_after = pg_catalog.now()
  WHERE j.status = 'running' AND j.leased_until < pg_catalog.now()
    AND (p_tenant IS NULL OR j.tenant_id = p_tenant);

  RETURN QUERY
  WITH picked AS (
    SELECT j.id
    FROM public.sync_jobs j
    JOIN public.channel_connections c ON c.id = j.channel_connection_id AND c.tenant_id = j.tenant_id
    WHERE j.status = 'queued' AND j.run_after <= pg_catalog.now()
      AND (p_tenant IS NULL OR j.tenant_id = p_tenant)
      AND (NOT coalesce(p_sandbox_only, false) OR c.sandbox)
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

-- Everything an adapter needs, minus secrets and cost: numerics as text (no JS float).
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
  v_product_id uuid;
  v_is_bundle boolean;
  v_tracked boolean;
BEGIN
  SELECT c.id, c.channel, c.region, c.sandbox, c.status, c.external_account_ref, c.buffer_stock,
         c.max_listing_qty, c.stock_warehouse_ids, (c.credentials_ciphertext IS NOT NULL) AS has_credentials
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
        SELECT pg_catalog.jsonb_build_object('kind', 'bundle', 'components', coalesce(pg_catalog.jsonb_agg(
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

  v_out := pg_catalog.jsonb_build_object(
    'job', pg_catalog.jsonb_build_object('id', v_job.id, 'tenant_id', v_job.tenant_id, 'job_type', v_job.job_type,
                                         'attempts', v_job.attempts, 'max_attempts', v_job.max_attempts,
                                         'idempotency_key', v_job.idempotency_key),
    'connection', pg_catalog.jsonb_build_object('id', v_conn.id, 'channel', v_conn.channel, 'region', v_conn.region,
                                                'sandbox', v_conn.sandbox, 'status', v_conn.status,
                                                'external_account_ref', v_conn.external_account_ref,
                                                'has_credentials', v_conn.has_credentials),
    'listing', v_listing,
    'stock', v_stock);
  RETURN v_out;
END;
$$;

-- Controlled credential read: only for a live connection of a job the caller currently leases.
CREATE OR REPLACE FUNCTION app.sync_job_credentials(p_job_id uuid, p_lease uuid)
RETURNS TABLE (ciphertext bytea, key_version smallint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.sync_jobs := app.sync_lease(p_job_id, p_lease);
BEGIN
  RETURN QUERY
  SELECT c.credentials_ciphertext, c.credentials_key_version
  FROM public.channel_connections c
  WHERE c.id = v_job.channel_connection_id AND c.tenant_id = v_job.tenant_id
    AND NOT c.sandbox AND c.status <> 'disconnected' AND c.credentials_ciphertext IS NOT NULL;
END;
$$;

CREATE OR REPLACE FUNCTION app.sync_job_finish(p_job_id uuid, p_lease uuid, p_outcome jsonb)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job public.sync_jobs := app.sync_lease(p_job_id, p_lease);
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
  v_status text;
  v_log_status text;
  v_delay numeric;
  v_sandbox boolean;
BEGIN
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
  SELECT c.sandbox INTO v_sandbox FROM public.channel_connections c
  WHERE c.id = v_job.channel_connection_id AND c.tenant_id = v_job.tenant_id;

  IF v_ok THEN
    v_status := 'succeeded';
    v_log_status := CASE WHEN p_outcome->>'skipped' = 'true' THEN 'skipped' ELSE 'success' END;
    UPDATE public.sync_jobs
    SET status = v_status, completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
        last_error_code = NULL, last_error = NULL,
        result = pg_catalog.jsonb_strip_nulls(pg_catalog.jsonb_build_object(
          'external_listing_id', v_external, 'pushed_qty', v_pushed))
    WHERE id = v_job.id;

    IF v_job.job_type = 'connection_test' THEN
      UPDATE public.channel_connections
      SET status = CASE WHEN v_sandbox THEN 'sandbox' ELSE 'connected' END,
          last_sync_at = pg_catalog.now(), last_error_code = NULL, last_error_at = NULL
      WHERE id = v_job.channel_connection_id AND tenant_id = v_job.tenant_id AND status <> 'disconnected';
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
      -- A newly live listing gets its first stock push.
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
      -- A newer queued push recomputes the quantity: this one is superseded, not requeued.
      v_status := 'cancelled';
      v_log_status := 'skipped';
      UPDATE public.sync_jobs
      SET status = 'cancelled', completed_at = pg_catalog.now(), lease_token = NULL, leased_until = NULL,
          last_error_code = 'superseded', last_error = v_message
      WHERE id = v_job.id;
    ELSIF v_retryable AND v_job.attempts < v_job.max_attempts THEN
      v_status := 'queued';
      v_log_status := 'retry';
      -- Exponential backoff: 30s, 60s, 120s ... capped at 6h, +/-10% jitter.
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
    v_job.tenant_id, v_job.channel_connection_id, v_job.id, v_job.listing_id, 'outbound', v_log_status,
    v_job.job_type, v_job.attempts, v_duration, v_http, CASE WHEN v_ok THEN NULL ELSE v_code END,
    CASE WHEN v_ok THEN NULL ELSE v_message END,
    pg_catalog.jsonb_strip_nulls(v_log || pg_catalog.jsonb_build_object('validation_errors',
      CASE WHEN pg_catalog.jsonb_array_length(v_errors) > 0 THEN v_errors END))
  );
  RETURN v_status;
END;
$$;

-- ===========================================================================
-- Ownership + execute grants
-- ===========================================================================
GRANT CREATE ON SCHEMA app TO sync_runner;
ALTER FUNCTION app.sync_enqueue_inventory(uuid, uuid, uuid, text) OWNER TO sync_runner;
ALTER FUNCTION app.tg_stock_balances_enqueue_push() OWNER TO sync_runner;
ALTER FUNCTION app.sync_lease(uuid, uuid) OWNER TO sync_runner;
ALTER FUNCTION app.rpc_sync_enqueue(text, uuid, uuid, text) OWNER TO sync_runner;
ALTER FUNCTION app.rpc_sync_retry(uuid) OWNER TO sync_runner;
ALTER FUNCTION app.rpc_channel_disconnect(uuid) OWNER TO sync_runner;
ALTER FUNCTION app.sync_claim_jobs(integer, integer, uuid, boolean) OWNER TO sync_runner;
ALTER FUNCTION app.sync_job_context(uuid, uuid) OWNER TO sync_runner;
ALTER FUNCTION app.sync_job_credentials(uuid, uuid) OWNER TO sync_runner;
ALTER FUNCTION app.sync_job_finish(uuid, uuid, jsonb) OWNER TO sync_runner;
REVOKE CREATE ON SCHEMA app FROM sync_runner;

REVOKE ALL ON FUNCTION
  app.sync_enqueue_inventory(uuid, uuid, uuid, text),
  app.tg_stock_balances_enqueue_push(),
  app.sync_lease(uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login, sync_worker;

REVOKE ALL ON FUNCTION
  app.rpc_sync_enqueue(text, uuid, uuid, text),
  app.rpc_sync_retry(uuid),
  app.rpc_channel_disconnect(uuid)
FROM PUBLIC, anon, authenticated, service_role, app_login, sync_worker;
GRANT EXECUTE ON FUNCTION
  app.rpc_sync_enqueue(text, uuid, uuid, text),
  app.rpc_sync_retry(uuid),
  app.rpc_channel_disconnect(uuid)
TO app_runtime;

REVOKE ALL ON FUNCTION
  app.sync_claim_jobs(integer, integer, uuid, boolean),
  app.sync_job_context(uuid, uuid),
  app.sync_job_credentials(uuid, uuid),
  app.sync_job_finish(uuid, uuid, jsonb)
FROM PUBLIC, anon, authenticated, service_role, app_runtime, app_login;
GRANT EXECUTE ON FUNCTION
  app.sync_claim_jobs(integer, integer, uuid, boolean),
  app.sync_job_context(uuid, uuid),
  app.sync_job_credentials(uuid, uuid),
  app.sync_job_finish(uuid, uuid, jsonb)
TO sync_worker;

-- sync_runner table rights (NOLOGIN; reachable only through the definer functions above).
GRANT SELECT ON public.channel_connections TO sync_runner;
GRANT UPDATE (status, last_sync_at, last_error_code, last_error_at, credentials_ciphertext,
  credentials_key_version, credentials_preview, credentials_updated_at, updated_at)
  ON public.channel_connections TO sync_runner;
GRANT SELECT, UPDATE (external_listing_id, updated_at) ON public.sku_mappings TO sync_runner;
GRANT SELECT, UPDATE (status, external_listing_id, validation_errors, last_pushed_qty, last_published_at,
  last_inventory_push_at, status_changed_at, updated_at) ON public.channel_listings TO sync_runner;
GRANT SELECT, INSERT, UPDATE ON public.sync_jobs TO sync_runner;
GRANT SELECT, INSERT ON public.sync_logs TO sync_runner;
GRANT SELECT ON public.products, public.stock_balances, public.product_bundle_items, public.warehouses TO sync_runner;

-- ===========================================================================
-- RLS + app_runtime privileges
-- ===========================================================================
ALTER TABLE public.channel_listings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_listings FORCE ROW LEVEL SECURITY;
CREATE POLICY channel_listings_tenant_isolation ON public.channel_listings
  FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));
ALTER TABLE public.sync_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sync_jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY sync_jobs_tenant_isolation ON public.sync_jobs
  FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));

-- sync_runner: own tenant inside a request, every tenant only for the worker login.
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'channel_connections', 'sku_mappings', 'channel_listings', 'sync_jobs', 'sync_logs',
    'products', 'stock_balances', 'product_bundle_items', 'warehouses'
  ]
  LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO sync_runner '
      'USING (app.sync_runner_scope(tenant_id)) WITH CHECK (app.sync_runner_scope(tenant_id))',
      tbl || '_sync_runner', tbl);
  END LOOP;
END $$;

-- channel_connections: ciphertext is write-only for tenant sessions.
REVOKE ALL ON public.channel_connections FROM PUBLIC, anon, authenticated, app_runtime;
GRANT SELECT (id, tenant_id, channel, region, sandbox, status, last_sync_at, created_at, updated_at,
  credentials_key_version, display_name, external_account_ref, credentials_preview, credentials_updated_at,
  buffer_stock, max_listing_qty, inventory_sync_enabled, stock_warehouse_ids, last_error_code, last_error_at,
  created_by)
  ON public.channel_connections TO app_runtime;
GRANT INSERT (id, tenant_id, channel, region, sandbox, display_name, external_account_ref,
  credentials_ciphertext, credentials_key_version, credentials_preview, credentials_updated_at,
  buffer_stock, max_listing_qty, inventory_sync_enabled, stock_warehouse_ids)
  ON public.channel_connections TO app_runtime;
GRANT UPDATE (status, display_name, external_account_ref, credentials_ciphertext, credentials_key_version,
  credentials_preview, credentials_updated_at, buffer_stock, max_listing_qty, inventory_sync_enabled,
  stock_warehouse_ids)
  ON public.channel_connections TO app_runtime;
GRANT DELETE ON public.channel_connections TO app_runtime;

REVOKE ALL ON public.sku_mappings FROM PUBLIC, anon, authenticated, app_runtime;
GRANT SELECT ON public.sku_mappings TO app_runtime;
GRANT INSERT (id, tenant_id, product_id, channel_connection_id, external_sku, external_listing_id,
  buffer_stock, max_listing_qty, inventory_sync_enabled)
  ON public.sku_mappings TO app_runtime;
GRANT UPDATE (external_sku, external_listing_id, buffer_stock, max_listing_qty, inventory_sync_enabled)
  ON public.sku_mappings TO app_runtime;
GRANT DELETE ON public.sku_mappings TO app_runtime;

REVOKE ALL ON public.channel_listings FROM PUBLIC, anon, authenticated, app_runtime;
GRANT SELECT ON public.channel_listings TO app_runtime;
GRANT INSERT (id, tenant_id, sku_mapping_id, channel_connection_id, product_id, title, selling_price, mrp,
  currency, attributes)
  ON public.channel_listings TO app_runtime;
GRANT UPDATE (title, selling_price, mrp, currency, attributes) ON public.channel_listings TO app_runtime;
GRANT DELETE ON public.channel_listings TO app_runtime;

REVOKE ALL ON public.sync_jobs FROM PUBLIC, anon, authenticated, app_runtime;
GRANT SELECT ON public.sync_jobs TO app_runtime;
REVOKE ALL ON public.sync_logs FROM PUBLIC, anon, authenticated, app_runtime;
GRANT SELECT ON public.sync_logs TO app_runtime;

-- Writes: tenant_admin / operations_manager (restrictive, on top of tenant isolation).
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['channel_connections', 'sku_mappings', 'channel_listings']
  LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO app_runtime '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
      tbl || '_write_roles_insert', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager'')) '
      'WITH CHECK ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
      tbl || '_write_roles_update', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR DELETE TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
      tbl || '_write_roles_delete', tbl);
  END LOOP;
END $$;

-- Queue internals and sync logs: tenant_admin / operations_manager only. Other roles read
-- listing status from channel_listings.
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['sync_jobs', 'sync_logs']
  LOOP
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO app_runtime '
      'USING ((SELECT app.current_role()) IN (''tenant_admin'', ''operations_manager''))',
      tbl || '_read_roles', tbl);
  END LOOP;
END $$;

-- Entity history: listing / mapping / queue timelines for operations managers (actions are
-- still filtered by entity_history_action_visible, which hides credential rows).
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
      'channel_listing', 'sync_job', 'order', 'invoice', 'credit_note', 'quotation', 'crm_lead', 'crm_deal',
      'crm_contact', 'shipment', 'notification'
    )
    WHEN 'warehouse_staff' THEN p_entity_type IN (
      'product', 'order', 'shipment', 'stock_ledger', 'stock_transfer', 'warehouse')
    WHEN 'sales_rep' THEN p_entity_type IN ('quotation', 'crm_lead', 'crm_deal', 'crm_contact')
    ELSE false
  END;
$$;

-- ===========================================================================
-- Assertions
-- ===========================================================================
DO $$
DECLARE
  r record;
BEGIN
  IF has_column_privilege('app_runtime', 'public.channel_connections', 'credentials_ciphertext', 'SELECT') THEN
    RAISE EXCEPTION 'app_runtime must not read credentials_ciphertext';
  END IF;
  IF has_table_privilege('app_runtime', 'public.sync_jobs', 'INSERT,UPDATE,DELETE')
     OR has_table_privilege('app_runtime', 'public.sync_logs', 'INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'app_runtime must not write sync_jobs / sync_logs directly';
  END IF;
  IF has_column_privilege('app_runtime', 'public.channel_listings', 'status', 'UPDATE')
     OR has_column_privilege('app_runtime', 'public.channel_listings', 'external_listing_id', 'UPDATE') THEN
    RAISE EXCEPTION 'app_runtime must not set listing status / marketplace ids';
  END IF;
  IF has_function_privilege('app_runtime', 'app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)', 'EXECUTE')
     OR has_function_privilege('app_login', 'app.rpc_stock_ledger_adjust(uuid, uuid, public.stock_bucket, numeric, text, text, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'legacy rpc_stock_ledger_adjust must not be executable by application roles';
  END IF;
  IF has_function_privilege('app_runtime', 'app.sync_job_credentials(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('app_login', 'app.sync_job_credentials(uuid, uuid)', 'EXECUTE')
     OR has_function_privilege('app_runtime', 'app.sync_claim_jobs(integer, integer, uuid, boolean)', 'EXECUTE') THEN
    RAISE EXCEPTION 'worker functions must be executable by sync_worker only';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('sync_runner', 'sync_worker')
             AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'sync roles must be NOSUPERUSER NOBYPASSRLS';
  END IF;
  IF has_table_privilege('sync_worker', 'public.channel_connections', 'SELECT')
     OR has_table_privilege('sync_worker', 'public.sync_jobs', 'SELECT,INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'sync_worker must not have direct table privileges';
  END IF;
  FOR r IN
    SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
           EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid) AS has_policy
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    IF NOT (r.relrowsecurity AND r.relforcerowsecurity AND r.has_policy) THEN
      RAISE EXCEPTION 'RLS coverage gap on public.%', r.relname;
    END IF;
  END LOOP;
END $$;
