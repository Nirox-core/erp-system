-- Ops Step 5: favourites (saved searches) of the lists.
--   Private to their owner; managers may share one with the workspace. What a search may hold is checked by lib/search for the reader's
--   role, both when it is saved and each time it is read, so a shared favourite never opens a field its reader may not see.
-- Rollback: drop the three indexes at the end; DROP TABLE public.saved_searches; DROP FUNCTION app.tg_saved_searches_rules(), app.tg_saved_searches_scope();
SET lock_timeout = '5s';

CREATE TABLE public.saved_searches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants (id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  list_key text NOT NULL,
  name text NOT NULL,
  search_json jsonb NOT NULL,
  is_shared boolean NOT NULL DEFAULT false,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT saved_searches_list_key_known CHECK (list_key IN (
    'orders', 'catalog_items', 'catalog_products', 'inventory', 'ledger', 'quotations', 'invoices', 'purchase_orders', 'suppliers', 'shipments',
    'crm', 'reconciliation')),
  CONSTRAINT saved_searches_name_length CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 80),
  CONSTRAINT saved_searches_search_shape CHECK (jsonb_typeof(search_json) = 'object' AND octet_length(search_json::text) <= 32768)
);
CREATE INDEX saved_searches_tenant_list_owner_idx ON public.saved_searches (tenant_id, list_key, owner_user_id);
CREATE UNIQUE INDEX saved_searches_one_default_key ON public.saved_searches (tenant_id, owner_user_id, list_key) WHERE is_default;
-- A second click on Save must not leave two favourites with one name.
CREATE UNIQUE INDEX saved_searches_name_key ON public.saved_searches (tenant_id, owner_user_id, list_key, lower(name));

-- Runs as the caller: who may write what.
CREATE FUNCTION app.tg_saved_searches_rules()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id OR NEW.list_key IS DISTINCT FROM OLD.list_key) THEN
    RAISE EXCEPTION 'the owner and list of a favourite cannot change' USING ERRCODE = '42501';
  END IF;
  IF current_user <> 'app_runtime' THEN
    RETURN NEW;
  END IF;
  IF NEW.owner_user_id IS DISTINCT FROM app.current_app_user_id() THEN
    RAISE EXCEPTION 'favourites belong to the person who saves them' USING ERRCODE = '42501';
  END IF;
  -- Someone who is no longer a manager may still stop sharing, or start their own list with it.
  IF NEW.is_shared AND (TG_OP = 'INSERT' OR NOT OLD.is_shared OR NEW.name IS DISTINCT FROM OLD.name OR NEW.search_json IS DISTINCT FROM OLD.search_json) THEN
    PERFORM app.require_role_locked(ARRAY['tenant_admin', 'operations_manager']);
  END IF;
  RETURN NEW;
END;
$$;

-- Runs as the owner of the table: counts and clears rows of one person and list, whatever the policies say about each row.
CREATE FUNCTION app.tg_saved_searches_scope()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NOT (NEW.is_default AND NOT OLD.is_default) THEN
    RETURN NEW;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('saved_searches:' || NEW.tenant_id || ':' || NEW.owner_user_id || ':' || NEW.list_key, 0));
  IF TG_OP = 'INSERT' AND (SELECT count(*) FROM public.saved_searches s
                           WHERE s.tenant_id = NEW.tenant_id AND s.owner_user_id = NEW.owner_user_id AND s.list_key = NEW.list_key) >= 50 THEN
    RAISE EXCEPTION 'at most 50 favourites per list' USING ERRCODE = 'OM099', DETAIL = 'saved_searches';
  END IF;
  IF NEW.is_default THEN
    UPDATE public.saved_searches s SET is_default = false
    WHERE s.tenant_id = NEW.tenant_id AND s.owner_user_id = NEW.owner_user_id AND s.list_key = NEW.list_key AND s.is_default AND s.id <> NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION app.tg_saved_searches_rules(), app.tg_saved_searches_scope() FROM PUBLIC;

CREATE TRIGGER saved_searches_05_guard BEFORE INSERT OR UPDATE ON public.saved_searches FOR EACH ROW EXECUTE FUNCTION app.tg_tenant_guard();
CREATE TRIGGER saved_searches_10_rules BEFORE INSERT OR UPDATE ON public.saved_searches FOR EACH ROW EXECUTE FUNCTION app.tg_saved_searches_rules();
CREATE TRIGGER saved_searches_20_scope BEFORE INSERT OR UPDATE ON public.saved_searches FOR EACH ROW EXECUTE FUNCTION app.tg_saved_searches_scope();
CREATE TRIGGER saved_searches_updated_at BEFORE UPDATE ON public.saved_searches FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.saved_searches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.saved_searches FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.saved_searches FROM PUBLIC, anon, authenticated, service_role, app_runtime;
GRANT SELECT, DELETE ON public.saved_searches TO app_runtime;
GRANT INSERT (tenant_id, owner_user_id, list_key, name, search_json, is_shared, is_default) ON public.saved_searches TO app_runtime;
GRANT UPDATE (name, search_json, is_shared, is_default) ON public.saved_searches TO app_runtime;

CREATE POLICY saved_searches_tenant_isolation ON public.saved_searches FOR ALL USING (app.tenant_matches(tenant_id)) WITH CHECK (app.tenant_matches(tenant_id));
CREATE POLICY saved_searches_read_scope ON public.saved_searches AS RESTRICTIVE FOR SELECT TO app_runtime
  USING (is_shared OR owner_user_id = (SELECT app.current_app_user_id()));
CREATE POLICY saved_searches_insert_scope ON public.saved_searches AS RESTRICTIVE FOR INSERT TO app_runtime
  WITH CHECK (owner_user_id = (SELECT app.current_app_user_id())
              AND (NOT is_shared OR (SELECT app.current_role()) IN ('tenant_admin', 'operations_manager')));
CREATE POLICY saved_searches_update_scope ON public.saved_searches AS RESTRICTIVE FOR UPDATE TO app_runtime
  USING (owner_user_id = (SELECT app.current_app_user_id())) WITH CHECK (owner_user_id = (SELECT app.current_app_user_id()));
CREATE POLICY saved_searches_delete_scope ON public.saved_searches AS RESTRICTIVE FOR DELETE TO app_runtime
  USING (owner_user_id = (SELECT app.current_app_user_id()) OR (is_shared AND (SELECT app.current_role()) = 'tenant_admin'));

-- Indexes for the order each list opens in. EXPLAIN on 60,000 rows per table read and sorted the whole table for the first page, because the
-- existing indexes hold created_at or issued_at while the lists sort by the columns below.
-- Filters and groupings need none: an index for them changed nothing, and neither did one on stock_ledger (tenant_id, seq).
CREATE INDEX orders_tenant_order_date_idx ON public.orders (tenant_id, (coalesce(placed_at, created_at)) DESC, id) WHERE deleted_at IS NULL;
CREATE INDEX invoices_tenant_issued_date_idx ON public.invoices (tenant_id, (coalesce(issued_at, created_at)) DESC, id) WHERE deleted_at IS NULL;
CREATE INDEX shipments_tenant_created_idx ON public.shipments (tenant_id, created_at DESC, id);
