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
INSERT INTO public.crm_leads (id, tenant_id, title, assigned_user_id) VALUES
  ('50000000-0000-4000-8000-00000000000c', '10000000-0000-4000-8000-00000000000a', 'Mine', '20000000-0000-4000-8000-00000000000c'),
  ('50000000-0000-4000-8000-00000000000a', '10000000-0000-4000-8000-00000000000a', 'Theirs', '20000000-0000-4000-8000-00000000000a');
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

  IF NOT app.entity_history_assigned('crm_lead', '50000000-0000-4000-8000-00000000000c') THEN
    RAISE EXCEPTION 'FAIL: sales_rep cannot see an assigned lead history';
  END IF;
  IF app.entity_history_assigned('crm_lead', '50000000-0000-4000-8000-00000000000a') THEN
    RAISE EXCEPTION 'FAIL: sales_rep can see an unassigned lead history';
  END IF;

  -- No stock ledger edits for Sales Rep.
  BEGIN
    PERFORM app.rpc_stock_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                 'available', 1, 'receipt', NULL, NULL, 'rep-key-0001');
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
  v_secret text;
  v_name text;
  v_key text;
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
  EXCEPTION WHEN foreign_key_violation OR SQLSTATE 'OM002' THEN NULL;  -- 019 guard refuses before the FK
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

  -- Ledger: RPC path (Phase 3 rpc_stock_adjust; the legacy Phase 1 RPC is retired).
  SELECT operation_id INTO v_id FROM app.rpc_stock_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                                          'available', 10, 'receipt', NULL, NULL, 'smoke-key-0001');
  SELECT operation_id INTO v_id2 FROM app.rpc_stock_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                                           'available', 10, 'receipt', NULL, NULL, 'smoke-key-0001');
  IF v_id IS DISTINCT FROM v_id2 THEN RAISE EXCEPTION 'FAIL: idempotent replay returned a new row'; END IF;

  BEGIN
    PERFORM app.rpc_stock_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                 'available', 5, 'receipt', NULL, NULL, 'smoke-key-0001');
    RAISE EXCEPTION 'FAIL: idempotency key reuse with different params allowed';
  EXCEPTION WHEN SQLSTATE 'OM003' THEN NULL;
  END;

  BEGIN
    PERFORM app.rpc_stock_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                 'available', -11, 'adjustment', 'smoke', NULL, 'smoke-key-0002');
    RAISE EXCEPTION 'FAIL: negative stock allowed';
  EXCEPTION WHEN SQLSTATE 'OM001' THEN NULL;
  END;

  BEGIN
    PERFORM app.rpc_stock_adjust('30000000-0000-4000-8000-00000000000b', '40000000-0000-4000-8000-00000000000b',
                                 'available', 1, 'receipt', NULL, NULL, 'smoke-key-0003');
    RAISE EXCEPTION 'FAIL: RPC wrote to another tenant';
  EXCEPTION WHEN SQLSTATE 'OM002' THEN NULL;
  END;

  -- Legacy Phase 1 RPC: EXECUTE revoked from tenant sessions (Phase 4).
  BEGIN
    PERFORM app.rpc_stock_ledger_adjust('30000000-0000-4000-8000-00000000000a', '40000000-0000-4000-8000-00000000000a',
                                        'available', 1, 'smoke-legacy-1');
    RAISE EXCEPTION 'FAIL: legacy rpc_stock_ledger_adjust still executable';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    UPDATE public.stock_ledger SET quantity_delta = 999 WHERE movement_group_id = v_id;
    RAISE EXCEPTION 'FAIL: stock_ledger update allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Billing / quota self-escalation denied.
  BEGIN
    UPDATE public.subscriptions SET status = 'active';
    RAISE EXCEPTION 'FAIL: subscriptions writable by tenant session';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- A replayed adjustment does not write a second ledger leg.
  SELECT count(*) INTO n FROM public.stock_ledger WHERE movement_group_id = v_id;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: expected 1 ledger leg for the operation, got %', n; END IF;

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

  -- app_runtime cannot mutate audit_logs.
  BEGIN
    UPDATE public.audit_logs SET action = 'tampered' WHERE action = 'stamp';
    RAISE EXCEPTION 'FAIL: app_runtime updated audit_logs';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.audit_logs WHERE action = 'stamp';
    RAISE EXCEPTION 'FAIL: app_runtime deleted audit_logs';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Secret keys are stripped before storage.
  INSERT INTO public.audit_logs (
    tenant_id, actor_user_id, action, entity_type, old_values, metadata
  ) VALUES (
    '10000000-0000-4000-8000-00000000000a',
    '20000000-0000-4000-8000-00000000000a',
    'settings.updated', 'tenant',
    '{"password":"hunter2","name":"A"}'::jsonb,
    '{"apiKey":"sk_live","note":"ok"}'::jsonb
  );
  SELECT old_values->>'password', old_values->>'name', metadata->>'apiKey'
    INTO v_secret, v_name, v_key
  FROM public.audit_logs
  WHERE action = 'settings.updated';
  IF v_secret IS DISTINCT FROM '[redacted]' OR v_name IS DISTINCT FROM 'A' OR v_key IS DISTINCT FROM '[redacted]' THEN
    RAISE EXCEPTION 'FAIL: audit secrets not redacted (% / %)', v_secret, v_key;
  END IF;

  -- Extended secret keys (nested), and postal-code / shipping keys kept.
  INSERT INTO public.audit_logs (
    tenant_id, actor_user_id, action, entity_type, new_values, summary
  ) VALUES (
    '10000000-0000-4000-8000-00000000000a',
    '20000000-0000-4000-8000-00000000000a',
    'catalog.product_updated', 'redaction_probe',
    '{"conn":{"private_key":"k","passwd":"p","otp":"1","user_pin":"2","access_token":"a",
      "refresh_token":"r","client_secret":"c","webhook_secret":"w"},
      "pin_code":"682001","shipping_mode":"air"}'::jsonb,
    'Updated shipping address'
  );
  SELECT new_values::text, summary INTO v_secret, v_name
  FROM public.audit_logs WHERE entity_type = 'redaction_probe';
  IF v_secret ~ '"(k|p|1|2|a|r|c|w)"' OR v_secret !~ '682001' OR v_secret !~ '"air"' THEN
    RAISE EXCEPTION 'FAIL: extended redaction wrong: %', v_secret;
  END IF;
  IF v_name IS DISTINCT FROM 'Updated shipping address' THEN
    RAISE EXCEPTION 'FAIL: summary over-redacted: %', v_name;
  END IF;
  INSERT INTO public.audit_logs (
    tenant_id, actor_user_id, action, entity_type, summary
  ) VALUES (
    '10000000-0000-4000-8000-00000000000a',
    '20000000-0000-4000-8000-00000000000a',
    'catalog.product_updated', 'redaction_probe_otp', 'Sent OTP 482910 to buyer'
  );
  SELECT summary INTO v_name FROM public.audit_logs WHERE entity_type = 'redaction_probe_otp';
  IF v_name IS DISTINCT FROM '[redacted]' THEN
    RAISE EXCEPTION 'FAIL: OTP summary not redacted: %', v_name;
  END IF;

  BEGIN
    PERFORM app.audit_log_nonsession(
      'webhook', 'alert.received', 'notification', NULL,
      '10000000-0000-4000-8000-00000000000a', 'nope', 'success',
      '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, NULL
    );
    RAISE EXCEPTION 'FAIL: app_runtime can write non-session audit rows';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  IF app.can_read_settings_audit_log(app.current_role()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL: tenant_admin should read the settings audit log';
  END IF;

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
  IF pg_has_role('app_login', 'audit_writer', 'MEMBER') THEN
    RAISE EXCEPTION 'FAIL: app_login can assume audit_writer';
  END IF;
  BEGIN
    PERFORM app.audit_log_nonsession(
      'webhook', 'webhook.received', 'notification', NULL,
      '10000000-0000-4000-8000-00000000000b', 'forged', 'success',
      '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, NULL
    );
    RAISE EXCEPTION 'FAIL: app_login can write non-session audit rows';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- ---------------------------------------------------------------------------
-- Cross-tenant audit reads and role gate
-- ---------------------------------------------------------------------------
RESET ROLE;
DO $$
DECLARE
  v_token text;
  v_sig text;
BEGIN
  v_sig := current_setting('app.ctx_sig', true);
  PERFORM set_config('app.ctx_sig', '', true);
  PERFORM app.audit_log_nonsession(
    'webhook', 'webhook.received', 'notification', NULL,
    '10000000-0000-4000-8000-00000000000b', 'other tenant', 'success',
    '{"token":"sek"}'::jsonb, '{}'::jsonb, '{}'::jsonb, NULL
  );
  PERFORM set_config('app.ctx_sig', v_sig, true);
  IF app.can_read_settings_audit_log('sales_rep') THEN
    RAISE EXCEPTION 'FAIL: sales_rep can read settings audit log';
  END IF;
  IF app.can_read_settings_audit_log('viewer') THEN
    RAISE EXCEPTION 'FAIL: viewer can read settings audit log';
  END IF;
  IF NOT app.can_read_settings_audit_log('operations_manager') THEN
    RAISE EXCEPTION 'FAIL: operations_manager should read operational audit log';
  END IF;
  IF app.settings_audit_action_visible('operations_manager', 'billing.plan_changed') THEN
    RAISE EXCEPTION 'FAIL: operations_manager can see billing audit actions';
  END IF;
  IF app.settings_audit_action_visible('operations_manager', 'marketplace.credential_updated') THEN
    RAISE EXCEPTION 'FAIL: operations_manager can see credential audit actions';
  END IF;
  IF NOT app.settings_audit_action_visible('operations_manager', 'order.updated') THEN
    RAISE EXCEPTION 'FAIL: operations_manager cannot see order audit actions';
  END IF;

  -- Entity timelines apply the same action filter.
  IF app.entity_history_action_visible('operations_manager', 'marketplace.credential_updated') THEN
    RAISE EXCEPTION 'FAIL: operations_manager sees credential actions on a connection timeline';
  END IF;
  IF app.entity_history_action_visible('operations_manager', 'billing.plan_changed') THEN
    RAISE EXCEPTION 'FAIL: operations_manager sees billing actions on an entity timeline';
  END IF;
  IF app.entity_history_action_visible('sales_rep', 'member.role_changed') THEN
    RAISE EXCEPTION 'FAIL: sales_rep sees member actions on an entity timeline';
  END IF;
  IF app.entity_history_action_visible('warehouse_staff', 'courier.credential_updated') THEN
    RAISE EXCEPTION 'FAIL: warehouse_staff sees courier credential actions';
  END IF;
  IF app.entity_history_action_visible('viewer', 'order.updated') THEN
    RAISE EXCEPTION 'FAIL: viewer sees entity timelines';
  END IF;
  IF NOT app.entity_history_action_visible('warehouse_staff', 'shipment.updated')
     OR NOT app.entity_history_action_visible('sales_rep', 'crm.lead_updated')
     OR NOT app.entity_history_action_visible('tenant_admin', 'marketplace.credential_updated') THEN
    RAISE EXCEPTION 'FAIL: entity timeline hides an allowed action';
  END IF;

  -- Secret key matcher: whole-segment otp/pin, no false positives on shipping/mapping/postal code.
  IF NOT (app.audit_key_is_sensitive('private_key') AND app.audit_key_is_sensitive('privateKey')
      AND app.audit_key_is_sensitive('passwd') AND app.audit_key_is_sensitive('otp')
      AND app.audit_key_is_sensitive('pin') AND app.audit_key_is_sensitive('upi_mpin')
      AND app.audit_key_is_sensitive('otpCode') AND app.audit_key_is_sensitive('userPin')
      AND app.audit_key_is_sensitive('access_token') AND app.audit_key_is_sensitive('refresh_token')
      AND app.audit_key_is_sensitive('client_secret') AND app.audit_key_is_sensitive('webhook_secret')) THEN
    RAISE EXCEPTION 'FAIL: a secret key name is not redacted';
  END IF;
  IF app.audit_key_is_sensitive('shipping_address') OR app.audit_key_is_sensitive('sku_mapping')
     OR app.audit_key_is_sensitive('pin_code') OR app.audit_key_is_sensitive('pinCode')
     OR app.audit_key_is_sensitive('pincode') OR app.audit_key_is_sensitive('spinner')
     OR app.audit_key_is_sensitive('footprint') THEN
    RAISE EXCEPTION 'FAIL: a non-secret key name is redacted';
  END IF;

  -- audit_writer stays non-privileged; nonsession helper is locked down.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_writer'
             AND (rolbypassrls OR rolsuper OR rolinherit)) THEN
    RAISE EXCEPTION 'FAIL: audit_writer has BYPASSRLS/SUPERUSER/INHERIT';
  END IF;
  IF has_function_privilege('public', 'app.audit_log_nonsession(text, text, text, text, uuid, text, text, jsonb, jsonb, jsonb, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL: PUBLIC can execute audit_log_nonsession';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'app' AND p.proname = 'audit_log_nonsession'
      AND p.prosecdef AND p.proconfig @> ARRAY['search_path=""']
  ) THEN
    RAISE EXCEPTION 'FAIL: audit_log_nonsession must be SECURITY DEFINER with empty search_path';
  END IF;
  SELECT old_values->>'token' INTO v_token FROM public.audit_logs WHERE action = 'webhook.received';
  -- nonsession helper stores redacted values via the insert trigger
  IF v_token IS DISTINCT FROM '[redacted]' THEN
    RAISE EXCEPTION 'FAIL: non-session audit kept a token, got %', v_token;
  END IF;
END $$;
SET LOCAL ROLE app_runtime;
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.audit_logs WHERE action = 'webhook.received';
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL: cross-tenant audit read returned % rows', n; END IF;
  SELECT count(*) INTO n FROM public.audit_logs WHERE action = 'settings.updated';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL: own audit row hidden, got %', n; END IF;
END $$;
RESET ROLE;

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
