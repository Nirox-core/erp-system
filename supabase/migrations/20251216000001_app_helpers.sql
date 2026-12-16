-- Phase 1: app session helpers for transaction-scoped RLS (Mumbai ap-south-1 production target)
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE SCHEMA IF NOT EXISTS app;

CREATE OR REPLACE FUNCTION app.current_tenant_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION app.current_role()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_role', true), '');
$$;

CREATE OR REPLACE FUNCTION app.set_request_context(p_tenant_id uuid, p_role text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app
AS $$
BEGIN
  PERFORM set_config('app.current_tenant_id', p_tenant_id::text, true);
  IF p_role IS NOT NULL THEN
    PERFORM set_config('app.current_role', p_role, true);
  ELSE
    PERFORM set_config('app.current_role', '', true);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION app.set_request_context(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.set_request_context(uuid, text) TO postgres, service_role;

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

COMMENT ON SCHEMA app IS 'Transaction-scoped tenant context for RLS; set via app.set_request_context from server-only Drizzle pool.';