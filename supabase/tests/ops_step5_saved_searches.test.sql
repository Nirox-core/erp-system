-- Ops Step 5A (migration 042): favourites. Same convention as the other suites: each DO block RAISEs 'FAIL: ...'; one pgTAP `ok` per section.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(9);

INSERT INTO public.tenants (id, slug, name, country_code, base_currency) VALUES
  ('15500000-0000-4000-8000-00000000000a', 'ops5-test-a', 'O5 Test A', 'IN', 'INR'), ('15500000-0000-4000-8000-00000000000b', 'ops5-test-b', 'O5 Test B', 'IN', 'INR');
-- 1 admin, 2 operations, 3 warehouse, 4 sales, 5 viewer, 6 admin of the other workspace, 7 a second admin
INSERT INTO public.users (id, email) SELECT ('25500000-0000-4000-8000-00000000000' || n)::uuid, 'u' || n || '@o5.test' FROM generate_series(1, 7) n;
INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
SELECT ('15500000-0000-4000-8000-00000000000' || t)::uuid, ('25500000-0000-4000-8000-00000000000' || n)::uuid, r::public.tenant_membership_role
FROM (VALUES (1, 'a', 'tenant_admin'), (2, 'a', 'operations_manager'), (3, 'a', 'warehouse_staff'), (4, 'a', 'sales_rep'), (5, 'a', 'viewer'), (6, 'b', 'tenant_admin'), (7, 'a', 'tenant_admin')) v(n, t, r);

GRANT app_login TO postgres;
CREATE FUNCTION public.o5_as(p_user integer) RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  DELETE FROM app.context_claims WHERE xid = pg_current_xact_id();
  PERFORM app.set_request_context(('25500000-0000-4000-8000-00000000000' || p_user)::uuid,
    CASE p_user WHEN 6 THEN '15500000-0000-4000-8000-00000000000b' ELSE '15500000-0000-4000-8000-00000000000a' END::uuid);
END $$;
CREATE FUNCTION public.o5_is(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % (wanted %, got %)', p_what, p_want, p_got; END IF;
END $$;
CREATE FUNCTION public.o5_fails(p_sql text, p_state text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_state text; v_msg text;
BEGIN
  BEGIN
    EXECUTE p_sql;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_msg = MESSAGE_TEXT;
  END;
  IF v_state IS DISTINCT FROM p_state THEN RAISE EXCEPTION 'FAIL: % (wanted %, got % %)', p_what, p_state, v_state, v_msg; END IF;
END $$;
-- Saves one as the current user.
CREATE FUNCTION public.o5_save(p_name text, p_shared boolean DEFAULT false, p_default boolean DEFAULT false, p_list text DEFAULT 'orders', p_json jsonb DEFAULT '{"filters": {}}') RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.saved_searches (tenant_id, owner_user_id, list_key, name, search_json, is_shared, is_default)
  VALUES (app.current_tenant_id(), app.current_app_user_id(), p_list, p_name, p_json, p_shared, p_default) RETURNING id $$;
CREATE FUNCTION public.o5_seen() RETURNS text LANGUAGE sql AS $$ SELECT coalesce(string_agg(name, ',' ORDER BY name), '-') FROM public.saved_searches $$;
-- Rows changed by a statement.
CREATE FUNCTION public.o5_hits(p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE n integer; BEGIN EXECUTE p_sql; GET DIAGNOSTICS n = ROW_COUNT; RETURN n::text; END $$;

DO $$
DECLARE
  v_role text;
BEGIN
  PERFORM public.o5_is((SELECT relrowsecurity::text || relforcerowsecurity FROM pg_class WHERE oid = 'public.saved_searches'::regclass), 'truetrue', 'RLS on and forced');
  PERFORM public.o5_is((SELECT count(*)::text FROM pg_trigger WHERE tgrelid = 'public.saved_searches'::regclass AND tgfoid = 'app.tg_tenant_guard'::regproc), '1', 'tenant guard');
  PERFORM public.o5_is((SELECT string_agg(a.attname, ',' ORDER BY k.n) FROM pg_index i, unnest(i.indkey) WITH ORDINALITY k(att, n), pg_attribute a
    WHERE i.indexrelid = 'public.saved_searches_tenant_list_owner_idx'::regclass AND a.attrelid = i.indrelid AND a.attnum = k.att), 'tenant_id,list_key,owner_user_id', 'index');
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    PERFORM public.o5_is(has_table_privilege(v_role, 'public.saved_searches', 'select,insert,update,delete')::text, 'false', v_role || ' has no access');
  END LOOP;
  PERFORM public.o5_is((SELECT string_agg(column_name, ',' ORDER BY column_name) FROM information_schema.column_privileges
    WHERE table_name = 'saved_searches' AND grantee = 'app_runtime' AND privilege_type = 'UPDATE'), 'is_default,is_shared,name,search_json', 'columns the app may change');
  PERFORM public.o5_is(has_function_privilege('app_runtime', 'app.tg_saved_searches_scope()', 'execute')::text, 'false', 'the definer function cannot be called');
  PERFORM public.o5_is((SELECT string_agg(array_to_string(proconfig, ','), '|') FROM pg_proc WHERE proname LIKE 'tg_saved_searches%'), 'search_path=""|search_path=""', 'search_path');
END $$;
SELECT ok(true, 'forced RLS, tenant guard, tenant-first index and least grants');

SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v_private uuid; v_shared uuid; v_other uuid;
BEGIN
  PERFORM public.o5_as(2);
  v_private := public.o5_save('ops private');
  v_shared := public.o5_save('ops shared', true);
  PERFORM public.o5_is(public.o5_seen(), 'ops private,ops shared', 'own rows');
  PERFORM public.o5_as(6);
  v_other := public.o5_save('b shared', true);
  PERFORM public.o5_is(public.o5_seen(), 'b shared', 'another workspace sees neither');
  PERFORM public.o5_is(public.o5_hits(format('DELETE FROM public.saved_searches WHERE id = %L', v_shared)), '0', 'nor deletes');
  PERFORM public.o5_is(public.o5_hits(format('UPDATE public.saved_searches SET name = ''x'' WHERE id = %L', v_shared)), '0', 'nor changes');
  PERFORM public.o5_fails($q$INSERT INTO public.saved_searches (tenant_id, owner_user_id, list_key, name, search_json) VALUES ('15500000-0000-4000-8000-00000000000a', app.current_app_user_id(), 'orders', 'x', '{}')$q$, '42501', 'nor saves into it');
  PERFORM set_config('o5.private', v_private::text, true), set_config('o5.shared', v_shared::text, true);
END $$;
RESET ROLE;
SELECT ok(true, 'workspaces are apart');
SET LOCAL ROLE app_runtime;

DO $$
DECLARE
  n integer;
BEGIN
  FOREACH n IN ARRAY ARRAY[1, 3, 4, 5] LOOP
    PERFORM public.o5_as(n);
    PERFORM public.o5_is(public.o5_seen(), 'ops shared', 'user ' || n || ' sees the shared one only');
    PERFORM public.o5_is(public.o5_hits(format('UPDATE public.saved_searches SET name = ''x'' WHERE id IN (%L, %L)', current_setting('o5.private'), current_setting('o5.shared'))), '0', 'user ' || n || ' changes neither');
    PERFORM public.o5_is(public.o5_hits(format('UPDATE public.saved_searches SET is_default = true WHERE id = %L', current_setting('o5.shared'))), '0', 'nor its default');
    PERFORM public.o5_is(public.o5_hits(format('DELETE FROM public.saved_searches WHERE id = %L', current_setting('o5.private'))), '0', 'user ' || n || ' does not delete the private one');
  END LOOP;
END $$;
RESET ROLE;
SELECT ok(true, 'private stays private, shared is read by colleagues and changed by its owner only');
SET LOCAL ROLE app_runtime;

DO $$
DECLARE
  n integer; v uuid;
BEGIN
  FOREACH n IN ARRAY ARRAY[3, 4, 5] LOOP
    PERFORM public.o5_as(n);
    PERFORM public.o5_fails('SELECT public.o5_save(''s'', true)', '42501', 'user ' || n || ' cannot save shared');
    v := public.o5_save('mine');
    PERFORM public.o5_fails(format('UPDATE public.saved_searches SET is_shared = true WHERE id = %L', v), '42501', 'user ' || n || ' cannot share later');
    PERFORM public.o5_fails($q$INSERT INTO public.saved_searches (tenant_id, owner_user_id, list_key, name, search_json) VALUES (app.current_tenant_id(), '25500000-0000-4000-8000-000000000001', 'orders', 'x', '{}')$q$, '42501', 'nor save for someone else');
    PERFORM public.o5_fails(format('UPDATE public.saved_searches SET owner_user_id = %L WHERE id = %L', '25500000-0000-4000-8000-000000000001', v), '42501', 'nor give it away');
  END LOOP;
  PERFORM public.o5_as(1);
  v := public.o5_save('admin shared', true);
  PERFORM public.o5_is(public.o5_hits(format('UPDATE public.saved_searches SET is_shared = false WHERE id = %L', v)) || public.o5_hits(format('UPDATE public.saved_searches SET is_shared = true WHERE id = %L', v)), '11', 'an admin shares and stops');
END $$;
RESET ROLE;
SELECT ok(true, 'only admin and operations share');

-- No longer a manager: may stop sharing and choose a start, not change what colleagues see.
UPDATE public.tenant_memberships SET role = 'viewer' WHERE user_id = '25500000-0000-4000-8000-000000000002';
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  v text := current_setting('o5.shared');
BEGIN
  PERFORM public.o5_as(2);
  PERFORM public.o5_fails(format('UPDATE public.saved_searches SET search_json = ''{"q": "x"}'' WHERE id = %L', v), '42501', 'content');
  PERFORM public.o5_fails(format('UPDATE public.saved_searches SET name = ''new'' WHERE id = %L', v), '42501', 'name');
  PERFORM public.o5_is(public.o5_hits(format('UPDATE public.saved_searches SET is_default = true WHERE id = %L', v)), '1', 'start');
  PERFORM public.o5_is(public.o5_hits(format('UPDATE public.saved_searches SET is_shared = false WHERE id = %L', v)), '1', 'stop');
  PERFORM public.o5_fails(format('UPDATE public.saved_searches SET is_shared = true WHERE id = %L', v), '42501', 'share again');
END $$;
RESET ROLE;
UPDATE public.tenant_memberships SET role = 'operations_manager' WHERE user_id = '25500000-0000-4000-8000-000000000002';
SELECT ok(true, 'a former manager can only take a shared one back');
SET LOCAL ROLE app_runtime;

DO $$
DECLARE
  n integer; v uuid;
BEGIN
  PERFORM public.o5_as(1);
  v := public.o5_save('to delete', true);
  FOREACH n IN ARRAY ARRAY[2, 3, 4, 5] LOOP
    PERFORM public.o5_as(n);
    PERFORM public.o5_is(public.o5_hits(format('DELETE FROM public.saved_searches WHERE id = %L', v)), '0', 'user ' || n || ' does not delete a colleague''s');
  END LOOP;
  PERFORM public.o5_as(7);
  PERFORM public.o5_is(public.o5_hits(format('DELETE FROM public.saved_searches WHERE id = %L', v)), '1', 'another admin does');
  PERFORM public.o5_as(4);
  PERFORM public.o5_is(public.o5_hits('DELETE FROM public.saved_searches WHERE name = ''mine'''), '1', 'everyone deletes their own');
END $$;
RESET ROLE;
SELECT ok(true, 'admins delete shared ones, owners their own');
SET LOCAL ROLE app_runtime;

DO $$
BEGIN
  PERFORM public.o5_as(5);
  PERFORM public.o5_save('n' || i, false, false, 'invoices') FROM generate_series(1, 50) i;
  PERFORM public.o5_fails('SELECT public.o5_save(''n51'', false, false, ''invoices'')', 'OM099', 'the 51st');
  PERFORM public.o5_save('other list', false, false, 'ledger');
  PERFORM public.o5_as(1);
  PERFORM public.o5_save('n51', false, false, 'invoices');
  PERFORM public.o5_as(5);
  DELETE FROM public.saved_searches WHERE name = 'n1';
  PERFORM public.o5_save('n51', false, false, 'invoices');
  PERFORM public.o5_fails('SELECT public.o5_save(''N51'', false, false, ''ledger''), public.o5_save(''n51'', false, false, ''ledger'')', '23505', 'one name once, capitals aside');
END $$;
RESET ROLE;
SELECT ok(true, '50 per person and list');
SET LOCAL ROLE app_runtime;

DO $$
DECLARE
  a uuid;
BEGIN
  PERFORM public.o5_as(1);
  a := public.o5_save('a', false, true, 'crm');
  PERFORM public.o5_save('keep', false, true, 'suppliers');
  PERFORM public.o5_save('b', false, true, 'crm');
  PERFORM public.o5_is((SELECT string_agg(name, ',' ORDER BY name) FROM public.saved_searches WHERE is_default AND owner_user_id = app.current_app_user_id()), 'b,keep', 'a new default replaces the old one of its list');
  UPDATE public.saved_searches SET is_default = true WHERE id = a;
  UPDATE public.saved_searches SET is_default = true WHERE id = a;
  PERFORM public.o5_is((SELECT string_agg(name, ',' ORDER BY name) FROM public.saved_searches WHERE is_default AND owner_user_id = app.current_app_user_id()), 'a,keep', 'and back, twice');
  PERFORM public.o5_as(7);
  PERFORM public.o5_save('c', false, true, 'crm');
  PERFORM public.o5_as(1);
  PERFORM public.o5_is((SELECT string_agg(name, ',' ORDER BY name) FROM public.saved_searches WHERE is_default AND list_key = 'crm'), 'a', 'a colleague''s default is their own');
END $$;
RESET ROLE;
SELECT ok(true, 'one default per person and list');
SET LOCAL ROLE app_runtime;

DO $$
BEGIN
  PERFORM public.o5_as(1);
  PERFORM public.o5_fails('SELECT public.o5_save(''x'', false, false, ''users'')', '23514', 'unknown list');
  PERFORM public.o5_fails('SELECT public.o5_save('' x'')', '23514', 'untrimmed name');
  PERFORM public.o5_fails('SELECT public.o5_save('''')', '23514', 'empty name');
  PERFORM public.o5_fails('SELECT public.o5_save(repeat(''x'', 81))', '23514', 'long name');
  PERFORM public.o5_fails('SELECT public.o5_save(''x'', false, false, ''orders'', ''[]'')', '23514', 'not an object');
  PERFORM public.o5_fails('SELECT public.o5_save(''x'', false, false, ''orders'', jsonb_build_object(''q'', repeat(''x'', 40000)))', '23514', 'too large');
END $$;
RESET ROLE;
SELECT ok(true, 'bad rows are refused');

SELECT * FROM finish();
ROLLBACK;
