-- Phase 1 RLS / privilege smoke tests. Run with `supabase test db` (pgTAP).
-- Every assertion lives in a DO block that RAISEs on failure, so the single pgTAP `ok` only
-- passes when all of them hold. Everything runs in one transaction and is rolled back.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(1);

-- ---------------------------------------------------------------------------
-- Fixtures (as migration owner)
-- ---------------------------------------------------------------------------
INSERT INTO public.tenants (id, slug, name, country_code) VALUES
  ('10000000-0000-4000-8000-00000000000a', 'rls-test-a', 'RLS Test A', 'IN'),
  ('10000000-0000-4000-8000-00000000000b', 'rls-test-b', 'RLS Test B', 'GB');

INSERT INTO public.users (id, email) VALUES
  ('20000000-0000-4000-8000-00000000000a', 'a@rls.test'),
  ('20000000-0000-4000-8000-00000000000b', 'b@rls.test'),
  ('20000000-0000-4000-8000-00000000000c', 'rep@rls.test');

INSERT INTO public.tenant_memberships (tenant_id, user_id, role) VALUES
  ('10000000-0000-4000-8000-00000000000a', '20000000-0000-4000-8000-00000000000a', 'tenant_admin'),
  ('10000000-0000-4000-8000-00000000000b', '20000000-0000-4000-8000-00000000000b', 'tenant_admin'),
  ('10000000-0000-4000-8000-00000000000a', '20000000-0000-4000-8000-00000000000c', 'sales_rep');

INSERT INTO public.warehouses (id, tenant_id, code, name) VALUES
  ('30000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-00000000000a', 'WA', 'WH A'),
  ('30000000-0000-4000-8000-00000000000b', '10000000-0000-4000-8000-00000000000b', 'WB', 'WH B');

INSERT INTO public.products (id, tenant_id, sku, name, cost_price, selling_price) VALUES
  ('40000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-00000000000a', 'SKU-A', 'A', 10, 20),
  ('40000000-0000-4000-8000-00000000000b', '10000000-0000-4000-8000-00000000000b', 'SKU-B', 'B', 10, 20);

INSERT INTO public.subscriptions (tenant_id, plan_id, status)
SELECT '10000000-0000-4000-8000-00000000000a', id, 'active' FROM public.plans LIMIT 1;

-- Lets the test session become the server login role (rolled back at the end).
GRANT app_login TO postgres;

-- ---------------------------------------------------------------------------
-- Sales Rep session (savepoint so the one-shot claim is released afterwards)
-- ---------------------------------------------------------------------------
SAVEPOINT sales_rep_ctx;
DO $$ BEGIN
  PERFORM app.set_request_context('20000000-0000-4000-8000-00000000000c', '10000000-0000-4000-8000-00000000000a');
END $$;
SET LOCAL ROLE app_runtime;
DO $$
BEGIN
  IF app.current_role() IS DISTINCT FROM 'sales_rep' THEN
    RAISE EXCEPTION 'FAIL: expected sales_rep context, got %', app.current_role();
  END IF;

  -- Self-promotion via memberships.
  BEGIN
    UPDATE public.tenant_memberships SET role = 'tenant_admin'
    WHERE user_id = '20000000-0000-4000-8000-00000000000c';
    RAISE EXCEPTION 'FAIL: sales_rep could rewrite own membership role';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Forged membership insert (cross-tenant user enumeration).
  BEGIN
    INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
    VALUES ('10000000-0000-4000-8000-00000000000a', '20000000-0000-4000-8000-00000000000b', 'viewer');
    RAISE EXCEPTION 'FAIL: tenant session could insert memberships';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- No stock ledger edits for Sales Rep.
  BEGIN
    PERFORM app.rpc_stock_ledger_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                        'available', 1, 'rep-k1');
    RAISE EXCEPTION 'FAIL: sales_rep could adjust stock';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK TO SAVEPOINT sales_rep_ctx;

-- ---------------------------------------------------------------------------
-- Context: membership-verified, signed, one-shot
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_role text;
BEGIN
  -- Non-member cannot obtain a context.
  BEGIN
    PERFORM app.set_request_context('20000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-00000000000b');
    RAISE EXCEPTION 'FAIL: context set for non-member tenant';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  v_role := app.set_request_context('20000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-00000000000a');
  IF v_role <> 'tenant_admin' THEN
    RAISE EXCEPTION 'FAIL: role must be derived from membership, got %', v_role;
  END IF;

  -- One-shot.
  BEGIN
    PERFORM app.set_request_context('20000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-00000000000a');
    RAISE EXCEPTION 'FAIL: context could be set twice';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Forged GUC -> helper fails closed.
  PERFORM set_config('app.current_tenant_id', '10000000-0000-4000-8000-00000000000b', true);
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: forged tenant GUC accepted';
  END IF;
  PERFORM set_config('app.current_tenant_id', '10000000-0000-4000-8000-00000000000a', true);
  PERFORM set_config('app.current_role', 'super_admin', true);
  IF app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: forged role GUC accepted';
  END IF;
  PERFORM set_config('app.current_role', 'tenant_admin', true);
  IF app.current_tenant_id() IS DISTINCT FROM '10000000-0000-4000-8000-00000000000a'::uuid THEN
    RAISE EXCEPTION 'FAIL: valid context not restored';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- Tenant A session as app_runtime
-- ---------------------------------------------------------------------------
SET LOCAL ROLE app_runtime;

DO $$
DECLARE
  n bigint;
  v_id uuid;
  v_id2 uuid;
BEGIN
  SELECT count(*) INTO n FROM public.products;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 visible product, got %', n; END IF;

  SELECT count(*) INTO n FROM public.products WHERE tenant_id = '10000000-0000-4000-8000-00000000000b';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: tenant B product visible'; END IF;

  SELECT count(*) INTO n FROM public.tenants;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected only own tenant row, got %', n; END IF;

  -- Cross-tenant write via tenant_id tampering.
  BEGIN
    INSERT INTO public.products (tenant_id, sku, name)
    VALUES ('10000000-0000-4000-8000-00000000000b', 'EVIL', 'evil');
    RAISE EXCEPTION 'FAIL: cross-tenant insert allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Cross-tenant reference via composite FK.
  INSERT INTO public.price_lists (id, tenant_id, name, currency)
  VALUES ('50000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-00000000000a', 'PL', 'INR');
  BEGIN
    INSERT INTO public.price_list_items (tenant_id, price_list_id, product_id, unit_price)
    VALUES ('10000000-0000-4000-8000-00000000000a', '50000000-0000-4000-8000-00000000000a',
            '40000000-0000-4000-8000-00000000000b', 1);
    RAISE EXCEPTION 'FAIL: cross-tenant FK reference allowed';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;

  -- Negative price rejected.
  BEGIN
    UPDATE public.products SET selling_price = -1 WHERE id = '40000000-0000-4000-8000-00000000000a';
    RAISE EXCEPTION 'FAIL: negative price allowed';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Ledger: direct writes denied.
  BEGIN
    INSERT INTO public.stock_ledger (tenant_id, warehouse_id, product_id, quantity_delta, balance_after, idempotency_key)
    VALUES ('10000000-0000-4000-8000-00000000000a', '30000000-0000-4000-8000-00000000000a',
            '40000000-0000-4000-8000-00000000000a', 100, 100, 'direct');
    RAISE EXCEPTION 'FAIL: direct stock_ledger insert allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Ledger: RPC path.
  v_id := app.rpc_stock_ledger_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                      'available', 10, 'k1');
  v_id2 := app.rpc_stock_ledger_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                       'available', 10, 'k1');
  IF v_id IS DISTINCT FROM v_id2 THEN RAISE EXCEPTION 'FAIL: idempotent replay returned a new row'; END IF;

  BEGIN
    PERFORM app.rpc_stock_ledger_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                        'available', 5, 'k1');
    RAISE EXCEPTION 'FAIL: idempotency key reuse with different params allowed';
  EXCEPTION WHEN SQLSTATE 'OM003' THEN NULL;
  END;

  BEGIN
    PERFORM app.rpc_stock_ledger_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                        'available', -11, 'k2');
    RAISE EXCEPTION 'FAIL: negative stock allowed';
  EXCEPTION WHEN SQLSTATE 'OM001' THEN NULL;
  END;

  BEGIN
    PERFORM app.rpc_stock_ledger_adjust('30000000-0000-4000-8000-00000000000b', '40000000-0000-4000-8000-00000000000b',
                                        'available', 1, 'k3');
    RAISE EXCEPTION 'FAIL: RPC wrote to another tenant';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;

  BEGIN
    UPDATE public.stock_ledger SET quantity_delta = 999 WHERE id = v_id;
    RAISE EXCEPTION 'FAIL: stock_ledger update allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Billing / quota self-escalation denied.
  BEGIN
    UPDATE public.subscriptions SET status = 'active';
    RAISE EXCEPTION 'FAIL: subscriptions writable by tenant session';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Every adjustment leaves exactly one immutable audit row (replay does not duplicate).
  SELECT count(*) INTO n FROM public.audit_logs
  WHERE action = 'stock.adjust' AND entity_id = v_id::text
    AND actor_user_id = '20000000-0000-4000-8000-00000000000a';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 stock.adjust audit row, got %', n; END IF;

  -- Audit actor cannot be forged.
  BEGIN
    INSERT INTO public.audit_logs (tenant_id, actor_user_id, action, entity_type)
    VALUES ('10000000-0000-4000-8000-00000000000a', '20000000-0000-4000-8000-00000000000c', 'forged', 'x');
    RAISE EXCEPTION 'FAIL: audit actor forgery allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Audit timestamp is DB-stamped, not caller-supplied.
  INSERT INTO public.audit_logs (tenant_id, actor_user_id, action, entity_type, created_at)
  VALUES ('10000000-0000-4000-8000-00000000000a', '20000000-0000-4000-8000-00000000000a', 'stamp', 'x',
          '2000-01-01');
  SELECT count(*) INTO n FROM public.audit_logs WHERE action = 'stamp' AND created_at < '2001-01-01';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: audit created_at back-dated'; END IF;

  -- Memberships are read-only even for tenant_admin (Phase 2 RPC manages them).
  BEGIN
    UPDATE public.tenant_memberships SET role = 'viewer'
    WHERE user_id = '20000000-0000-4000-8000-00000000000c';
    RAISE EXCEPTION 'FAIL: tenant_memberships writable by tenant session';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    PERFORM 1 FROM public.platform_admins;
    RAISE EXCEPTION 'FAIL: platform_admins readable by tenant session';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Identity columns not writable (account takeover chain).
  BEGIN
    UPDATE public.users SET auth_user_id = gen_random_uuid() WHERE id = '20000000-0000-4000-8000-00000000000c';
    RAISE EXCEPTION 'FAIL: users.auth_user_id writable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Only own profile editable; other members' rows silently unaffected.
  UPDATE public.users SET full_name = 'x' WHERE id = '20000000-0000-4000-8000-00000000000c';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: edited another user''s profile'; END IF;

  -- Context secrets unreachable.
  BEGIN
    PERFORM 1 FROM app.context_secret;
    RAISE EXCEPTION 'FAIL: context secret readable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.context_sig('x');
    RAISE EXCEPTION 'FAIL: context_sig executable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM app.set_request_context('20000000-0000-4000-8000-00000000000b', '10000000-0000-4000-8000-00000000000b');
    RAISE EXCEPTION 'FAIL: runtime can re-target context';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- set_config forgery from runtime fails closed.
  PERFORM set_config('app.current_tenant_id', '10000000-0000-4000-8000-00000000000b', true);
  SELECT count(*) INTO n FROM public.products;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: forged context exposed % rows', n; END IF;
  PERFORM set_config('app.current_tenant_id', '10000000-0000-4000-8000-00000000000a', true);
END $$;

-- ---------------------------------------------------------------------------
-- RESET ROLE from runtime lands on app_login (no table privileges)
-- ---------------------------------------------------------------------------
RESET ROLE;
SET LOCAL ROLE app_login;
DO $$
DECLARE
  v_sig text := current_setting('app.ctx_sig', true);
BEGIN
  BEGIN
    PERFORM 1 FROM public.products;
    RAISE EXCEPTION 'FAIL: app_login can read tables directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Injected SQL: clear the one-shot marker and re-target another tenant.
  PERFORM set_config('app.ctx_sig', '', true);
  BEGIN
    PERFORM app.set_request_context('20000000-0000-4000-8000-00000000000b', '10000000-0000-4000-8000-00000000000b');
    RAISE EXCEPTION 'FAIL: context re-targeted after clearing ctx_sig';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM set_config('app.ctx_sig', v_sig, true);

  -- Server pool cannot assume the AI role (separate ai_login pool).
  IF pg_has_role('app_login', 'ai_readonly', 'MEMBER') THEN
    RAISE EXCEPTION 'FAIL: app_login can assume ai_readonly';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- AI read-only role: six views only, tenant-scoped
-- ---------------------------------------------------------------------------
RESET ROLE;
SET LOCAL ROLE ai_readonly;
DO $$
DECLARE
  n bigint;
BEGIN
  BEGIN
    PERFORM 1 FROM public.products;
    RAISE EXCEPTION 'FAIL: ai_readonly can read products';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM public.orders;
    RAISE EXCEPTION 'FAIL: ai_readonly can read orders';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  SELECT count(*) INTO n FROM public.v_sku_profitability;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: v_sku_profitability should show 1 row, got %', n; END IF;
  PERFORM 1 FROM public.v_channel_rto_metrics;
  PERFORM 1 FROM public.v_inventory_velocity;
  PERFORM 1 FROM public.v_b2b_receivables_aging;
  PERFORM 1 FROM public.v_freight_variances;
  PERFORM 1 FROM public.v_crm_quote_funnel;
END $$;

RESET ROLE;
SELECT ok(true, 'all Phase 1 RLS / privilege assertions passed');
SELECT * FROM finish();
ROLLBACK;
