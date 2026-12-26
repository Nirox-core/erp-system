-- Migrations 033 and 034: shared attempt limits, alert dedupe, security.alert, security events, retention.
-- Same style as the other suites: DO blocks raise on failure, everything is rolled back.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;
SELECT plan(10);

GRANT app_login, app_runtime, audit_writer, sync_worker, service_role, anon, authenticated TO postgres;

CREATE FUNCTION pg_temp.try(p_role text, p_sql text) RETURNS text LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('SET LOCAL ROLE %I', p_role);
  EXECUTE p_sql;
  RAISE EXCEPTION 'undo' USING ERRCODE = 'T0000';
EXCEPTION
  WHEN SQLSTATE 'T0000' THEN RETURN 'ok';
  WHEN OTHERS THEN RETURN SQLSTATE;
END $$;
CREATE FUNCTION pg_temp.expect(p_got text, p_want text, p_what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_got IS DISTINCT FROM p_want THEN RAISE EXCEPTION 'FAIL: % gave "%", expected "%"', p_what, p_got, p_want; END IF;
END $$;
CREATE FUNCTION pg_temp.h(p text) RETURNS text LANGUAGE sql AS $$ SELECT encode(sha256(convert_to(p, 'UTF8')), 'hex') $$;

-- A workspace with an owner and an operations manager
INSERT INTO auth.users (id, email, email_confirmed_at, aud, role)
SELECT ('f2000000-0000-4000-8000-00000000000' || n)::uuid, 'u' || n || '@s1d.test', now(), 'authenticated', 'authenticated' FROM generate_series(1, 2) n;
INSERT INTO public.tenants (id, slug, name, country_code) VALUES ('f1000000-0000-4000-8000-000000000001', 's1d', 'S1D', 'IN');
INSERT INTO public.tenant_memberships (tenant_id, user_id, role)
SELECT 'f1000000-0000-4000-8000-000000000001', u.id, (CASE u.email WHEN 'u1@s1d.test' THEN 'tenant_admin' ELSE 'operations_manager' END)::public.tenant_membership_role
FROM public.users u WHERE u.email IN ('u1@s1d.test', 'u2@s1d.test');

-- ---------------------------------------------------------------- limits
DO $$
DECLARE r record;
BEGIN
  FOR i IN 1..10 LOOP
    SELECT * INTO r FROM app.auth_rate_limit_take('sign_in', pg_temp.h('c1'), pg_temp.h('a1'));
    IF NOT r.allowed OR r.remaining <> 10 - i OR r.hit_limit_now THEN RAISE EXCEPTION 'FAIL: attempt % gave %', i, r; END IF;
  END LOOP;
  SELECT * INTO r FROM app.auth_rate_limit_take('sign_in', pg_temp.h('c1'), pg_temp.h('a1'));
  IF r.allowed OR NOT r.hit_limit_now OR r.limited_by <> 'account' OR r.remaining <> 0 OR r.retry_after_seconds NOT BETWEEN 890 AND 900 THEN RAISE EXCEPTION 'FAIL: attempt 11 gave %', r; END IF;
  SELECT * INTO r FROM app.auth_rate_limit_take('sign_in', pg_temp.h('other client'), pg_temp.h('a1'));
  IF r.allowed OR r.hit_limit_now THEN RAISE EXCEPTION 'FAIL: another client got around the account limit or alerted again: %', r; END IF;
  -- Refused attempts are not counted, on neither key.
  IF (SELECT cardinality(hits) FROM app.auth_rate_limits WHERE scope = 'sign_in' AND key_hash = pg_temp.h('c1')) <> 10
     OR (SELECT cardinality(hits) FROM app.auth_rate_limits WHERE scope = 'sign_in' AND key_hash = pg_temp.h('other client')) <> 0 THEN RAISE EXCEPTION 'FAIL: a refused attempt was counted'; END IF;
  -- The window slides: with the four oldest gone there is room for four, not for ten.
  UPDATE app.auth_rate_limits SET hits = ARRAY(SELECT CASE WHEN o <= 4 THEN x - interval '16 minutes' ELSE x END FROM unnest(hits) WITH ORDINALITY u(x, o)) WHERE key_hash = pg_temp.h('a1');
  SELECT * INTO r FROM app.auth_rate_limit_take('sign_in', pg_temp.h('c1'), pg_temp.h('a1'));
  IF NOT r.allowed OR r.remaining <> 3 THEN RAISE EXCEPTION 'FAIL: sliding window gave %', r; END IF;
END $$;
SELECT ok(true, 'ten sign-ins per account in a sliding window; the limit is announced once and refusals are not counted');

DO $$
DECLARE r record;
BEGIN
  FOR i IN 1..30 LOOP
    SELECT * INTO r FROM app.auth_rate_limit_take('sign_in', pg_temp.h('spray'), pg_temp.h('victim' || i));
    IF NOT r.allowed THEN RAISE EXCEPTION 'FAIL: client refused at %', i; END IF;
  END LOOP;
  SELECT * INTO r FROM app.auth_rate_limit_take('sign_in', pg_temp.h('spray'), pg_temp.h('victim31'));
  IF r.allowed OR r.limited_by <> 'client' THEN RAISE EXCEPTION 'FAIL: many accounts from one client: %', r; END IF;
  IF EXISTS (SELECT 1 FROM app.auth_rate_limits WHERE key_hash = pg_temp.h('victim31')) THEN RAISE EXCEPTION 'FAIL: a refused client stored a row for the address'; END IF;
  -- A correct password clears the account and gives the client that one attempt back.
  PERFORM app.auth_rate_limit_release('sign_in', pg_temp.h('spray'), pg_temp.h('victim30'));
  SELECT * INTO r FROM app.auth_rate_limit_take('sign_in', pg_temp.h('spray'), pg_temp.h('victim32'));
  IF NOT r.allowed THEN RAISE EXCEPTION 'FAIL: the attempt was not given back'; END IF;
  IF EXISTS (SELECT 1 FROM app.auth_rate_limits WHERE key_hash = pg_temp.h('victim30')) THEN RAISE EXCEPTION 'FAIL: account count kept'; END IF;
  FOR i IN 1..3 LOOP PERFORM app.auth_rate_limit_take('password_reset', pg_temp.h('c2'), pg_temp.h('a2')); END LOOP;
  IF (SELECT allowed FROM app.auth_rate_limit_take('password_reset', pg_temp.h('c2'), pg_temp.h('a2'))) THEN RAISE EXCEPTION 'FAIL: fourth reset link allowed'; END IF;
  FOR i IN 1..3 LOOP PERFORM app.auth_rate_limit_take('resend_confirmation', pg_temp.h('c2'), pg_temp.h('a2')); END LOOP;
  IF (SELECT allowed FROM app.auth_rate_limit_take('resend_confirmation', pg_temp.h('c2'), pg_temp.h('a2'))) THEN RAISE EXCEPTION 'FAIL: fourth confirmation email allowed'; END IF;
  FOR i IN 1..10 LOOP PERFORM app.auth_rate_limit_take('reset_confirm', pg_temp.h('c2')); END LOOP;
  IF (SELECT allowed FROM app.auth_rate_limit_take('reset_confirm', pg_temp.h('c2'))) THEN RAISE EXCEPTION 'FAIL: eleventh Continue allowed'; END IF;
  -- Only hashes can be stored, and a caller cannot leave a key out.
  PERFORM pg_temp.expect(pg_temp.try('app_login', $q$SELECT app.auth_rate_limit_take('sign_in', repeat('a', 64), 'person@example.test')$q$), '23514', 'raw address');
  PERFORM pg_temp.expect(pg_temp.try('app_login', $q$SELECT app.auth_rate_limit_take('sign_in', repeat('a', 64), NULL)$q$), '22023', 'no account key');
  PERFORM pg_temp.expect(pg_temp.try('app_login', $q$SELECT app.auth_rate_limit_take('other', repeat('a', 64), repeat('b', 64))$q$), '22023', 'unknown scope');
END $$;
SELECT ok(true, 'limits per client, for reset links and for Continue; success gives an attempt back; only hashes are stored');

-- ---------------------------------------------------------------- one email per problem
DO $$
DECLARE r record; v_sent integer := 0;
BEGIN
  DELETE FROM app.ops_alert_dedupe;
  SELECT * INTO r FROM app.ops_alert_admit('job_failed', pg_temp.h('j'));
  IF NOT r.send THEN RAISE EXCEPTION 'FAIL: first alert held back'; END IF;
  FOR i IN 1..2 LOOP
    SELECT * INTO r FROM app.ops_alert_admit('job_failed', pg_temp.h('j'));
    IF r.send THEN RAISE EXCEPTION 'FAIL: repeat sent'; END IF;
  END LOOP;
  UPDATE app.ops_alert_dedupe SET sent_at = now() - interval '29 minutes' WHERE fingerprint = pg_temp.h('j');
  IF (SELECT send FROM app.ops_alert_admit('job_failed', pg_temp.h('j'))) THEN RAISE EXCEPTION 'FAIL: sent after 29 minutes'; END IF;
  UPDATE app.ops_alert_dedupe SET sent_at = now() - interval '31 minutes' WHERE fingerprint = pg_temp.h('j');
  SELECT * INTO r FROM app.ops_alert_admit('job_failed', pg_temp.h('j'));
  IF NOT r.send OR r.suppressed_before <> 3 THEN RAISE EXCEPTION 'FAIL: after 31 minutes: %', r; END IF;
  FOR i IN 1..60 LOOP
    IF (SELECT send FROM app.ops_alert_admit('app_error', pg_temp.h('e' || i))) THEN v_sent := v_sent + 1; END IF;
  END LOOP;
  -- Two emails went out above.
  IF v_sent <> 28 THEN RAISE EXCEPTION 'FAIL: % different problems were sent in a day', v_sent; END IF;
  IF NOT (SELECT send FROM app.ops_alert_admit('security_change', pg_temp.h('s'))) THEN RAISE EXCEPTION 'FAIL: the operator limit held back a security alert'; END IF;
  -- Problems that last: each repeat is an email too. Ten for one problem, thirty for all.
  DELETE FROM app.ops_alert_dedupe;
  FOR p IN 1..4 LOOP
    v_sent := 0;
    FOR i IN 1..20 LOOP
      UPDATE app.ops_alert_dedupe SET sent_at = now() - interval '31 minutes';
      IF (SELECT send FROM app.ops_alert_admit('app_error', pg_temp.h('lasting' || p))) THEN v_sent := v_sent + 1; END IF;
    END LOOP;
    IF v_sent <> (CASE WHEN p <= 3 THEN 10 ELSE 0 END) THEN RAISE EXCEPTION 'FAIL: problem % was sent % times in a day', p, v_sent; END IF;
  END LOOP;
  UPDATE app.ops_alert_dedupe SET sent_at = now() - interval '25 hours', sent_log = ARRAY(SELECT t - interval '25 hours' FROM unnest(sent_log) t);
  IF NOT (SELECT send FROM app.ops_alert_admit('app_error', pg_temp.h('lasting1'))) THEN RAISE EXCEPTION 'FAIL: still held back a day later'; END IF;
END $$;
SELECT ok(true, 'one email per problem in 30 minutes, 30 operator emails a day, security alerts apart');

DO $$
BEGIN
  PERFORM pg_temp.expect(app.security_event_details(NULL, NULL, '{"reason":"invalid_credentials"}')->>'reason', 'invalid_credentials', 'reason code');
  PERFORM pg_temp.expect(app.security_event_details(NULL, NULL, '{"reason":"Suspected fraud, checked by phone"}')->>'reason', NULL, 'free text of an operator');
  PERFORM pg_temp.expect(app.security_event_user_ref('{"user_id":"nonsense"}', NULL, '{}')::text, NULL, 'broken reference');
  PERFORM pg_temp.expect(pg_temp.try('app_runtime', $q$SELECT app.security_event_user_ref(NULL, NULL, NULL)$q$), '42501', 'internal helper');
END $$;
SELECT ok(true, 'events show reason codes, never the free text of an operator');

-- ---------------------------------------------------------------- alerts
DO $$
DECLARE v_id uuid; v_unknown uuid; v jsonb; n record; v_owner uuid := (SELECT id FROM public.users WHERE email = 'u1@s1d.test');
BEGIN
  SET LOCAL ROLE audit_writer;
  v_id := app.sign_in_event('U2@s1d.test ', 'auth.sign_in_rate_limited', 'Too many sign-in attempts', 'denied', '{"step":"sign_in"}');
  PERFORM app.sign_in_event('u2@s1d.test', 'auth.sign_in_rate_limited', 'Too many sign-in attempts', 'denied', '{}');
  v_unknown := app.sign_in_event('nobody@s1d.test', 'auth.sign_in_rate_limited', 'Too many sign-in attempts', 'denied', '{}');
  RESET ROLE;
  IF (SELECT tenant_id FROM public.audit_logs WHERE id = v_unknown) IS NOT NULL THEN RAISE EXCEPTION 'FAIL: unknown address in a workspace'; END IF;
  SELECT * INTO STRICT n FROM public.notifications WHERE tenant_id = 'f1000000-0000-4000-8000-000000000001' AND event_type = 'security.alert';
  PERFORM pg_temp.expect(n.audience_roles::text, '{tenant_admin}', 'audience');
  PERFORM pg_temp.expect(n.severity, 'warning', 'severity');
  PERFORM pg_temp.expect(n.deep_link, '/settings/security-events?category=sign_in', 'link');
  PERFORM pg_temp.expect(app.notify_list_link('security.alert', NULL), '/settings/security-events', 'list link');
  IF n.body NOT LIKE 'Account u***@s1d.test.%' OR to_jsonb(n)::text LIKE '%u2@s1d%' THEN RAISE EXCEPTION 'FAIL: address not masked: %', n.body; END IF;
  -- Owner and the person concerned, once.
  SET LOCAL ROLE app_login;
  v := app.security_alert_claim(v_id);
  PERFORM pg_temp.expect(v->>'recipients', '["u1@s1d.test", "u2@s1d.test"]', 'recipients');
  PERFORM pg_temp.expect(app.security_alert_claim(v_id)::text, NULL, 'second claim');
  PERFORM pg_temp.expect(app.security_alert_claim(v_unknown)::text, NULL, 'unknown address');
  PERFORM pg_temp.expect(app.security_alert_claim(gen_random_uuid())::text, NULL, 'invented id');
  RESET ROLE;
  IF coalesce(current_setting('app.public_link_tenant', true), '') <> '' THEN RAISE EXCEPTION 'FAIL: the pinned workspace leaked'; END IF;
END $$;
SELECT ok(true, 'a sign-in limit alerts owners once, masked, and emails only owners and the account itself');

DO $$
DECLARE a text; v_id uuid; v_n integer;
BEGIN
  DELETE FROM public.notifications WHERE tenant_id = 'f1000000-0000-4000-8000-000000000001';
  -- Every action the function calls an alert must also fire the trigger, and nothing else may.
  FOREACH a IN ARRAY ARRAY['member.role_changed', 'member.removed', 'marketplace.credential_updated', 'marketplace.webhook_secret_rotated',
                           'courier.credential_updated', 'alert.channel_saved', 'alert.channel_credential_updated', 'alert.channel_removed'] LOOP
    INSERT INTO public.audit_logs (id, tenant_id, actor_type, action, entity_type, entity_id, status, old_values, new_values)
    VALUES (gen_random_uuid(), 'f1000000-0000-4000-8000-000000000001', 'system', a, 'thing', a, 'success', '{"role":"viewer","api_key":"sk-live-123"}', '{"role":"sales_rep"}') RETURNING id INTO v_id;
    IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE event_type = 'security.alert' AND payload->>'audit_id' = v_id::text) THEN RAISE EXCEPTION 'FAIL: % did not alert', a; END IF;
    PERFORM pg_temp.expect((SELECT deep_link FROM public.notifications WHERE payload->>'audit_id' = v_id::text),
      '/settings/security-events?category=' || app.security_event_category(a), a || ' link');
    IF app.security_alert_claim(v_id) IS NULL THEN RAISE EXCEPTION 'FAIL: % has no email', a; END IF;
  END LOOP;
  INSERT INTO public.audit_logs (tenant_id, actor_type, action, entity_type, status)
  SELECT 'f1000000-0000-4000-8000-000000000001', 'system', x, 'thing', s FROM (VALUES ('member.role_changed', 'denied'), ('auth.login_failed', 'failed'), ('settings.updated', 'success')) t(x, s);
  -- Without the surge summary, which has no audit row of its own.
  SELECT count(*) INTO v_n FROM public.notifications WHERE tenant_id = 'f1000000-0000-4000-8000-000000000001' AND payload ? 'audit_id';
  IF v_n <> 8 THEN RAISE EXCEPTION 'FAIL: % alerts, expected 8', v_n; END IF;
  IF EXISTS (SELECT 1 FROM public.notifications n WHERE n.tenant_id = 'f1000000-0000-4000-8000-000000000001' AND to_jsonb(n)::text ~ 'sk-live') THEN RAISE EXCEPTION 'FAIL: a key is in an alert'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.notifications WHERE body = 'From viewer to sales_rep') THEN RAISE EXCEPTION 'FAIL: roles missing'; END IF;
END $$;
SELECT ok(true, 'role and key changes alert the owners, without the keys');

-- ---------------------------------------------------------------- events
DO $$
DECLARE v_all text[] := app.security_event_actions(); a text;
BEGIN
  FOREACH a IN ARRAY v_all LOOP
    IF app.security_event_category(a) IS NULL THEN RAISE EXCEPTION 'FAIL: % has no category', a; END IF;
  END LOOP;
  IF (SELECT sum(cardinality(app.security_event_actions(c))) FROM unnest(ARRAY['sign_in', 'two_step', 'password', 'team', 'keys', 'support', 'documents']) c) <> cardinality(v_all) THEN RAISE EXCEPTION 'FAIL: categories do not add up'; END IF;
  PERFORM pg_temp.expect(app.security_event_details('{"role":"viewer"}', '{"role":"sales_rep"}', '{"email_sha256":"abc","step":"code","suppressed_repeats":4}')::text,
    '{"step": "code", "new_role": "sales_rep", "old_role": "viewer", "suppressed_repeats": 4}', 'details');
  PERFORM pg_temp.expect(app.security_event_weight('{"suppressed_repeats":4}')::text, '5', 'weight');
  PERFORM pg_temp.expect(pg_temp.try('app_login', $q$SELECT app.rpc_admin_security_events(NULL, NULL, false, NULL, NULL, NULL, 25, 0)$q$), '42501', 'platform events without a super admin');
END $$;
SELECT ok(true, 'every security event has one category; platform events need a super admin');

-- ---------------------------------------------------------------- retention
-- sync_logs stamps its own time; the test needs old rows.
ALTER TABLE public.sync_logs DISABLE TRIGGER sync_logs_stamp;
CREATE TEMP TABLE kept AS
SELECT (SELECT count(*) FROM public.audit_logs) a, (SELECT count(*) FROM public.stock_ledger) s, (SELECT count(*) FROM public.invoices) i,
       (SELECT count(*) FROM public.credit_notes) c, (SELECT count(*) FROM public.payments) p, (SELECT count(*) FROM public.orders) o;
DO $$
DECLARE v_t uuid := 'f1000000-0000-4000-8000-000000000001'; v jsonb; k record;
BEGIN
  INSERT INTO public.sync_logs (tenant_id, direction, event, status, created_at)
  SELECT v_t, 'outbound', 'retention.test', s, now() - make_interval(days => d) FROM (VALUES (89, 'dead'), (91, 'success'), (400, 'dead')) x(d, s);
  INSERT INTO public.notification_delivery_logs (tenant_id, channel, status, created_at) SELECT v_t, 'email', 'dead', now() - make_interval(days => d) FROM unnest(ARRAY[89, 91]) d;
  INSERT INTO public.catalog_import_batches (tenant_id, idempotency_key, request_hash, row_count, created_count, stocked_count, result, created_at)
  SELECT v_t, 'retention-' || d, repeat('a', 64), 1, 1, 0, '{}', now() - make_interval(days => d) FROM unnest(ARRAY[89, 91]) d;
  INSERT INTO app.auth_rate_limits (scope, key_hash, updated_at) VALUES ('sign_in', pg_temp.h('old'), now() - interval '2 hours'), ('sign_in', pg_temp.h('new'), now());
  INSERT INTO app.ops_alert_dedupe (kind, fingerprint, sent_at) VALUES ('app_error', pg_temp.h('old'), now() - interval '25 hours');
  INSERT INTO app.context_claims (xid, created_at) VALUES ('1'::xid8, now() - interval '25 hours'), ('2'::xid8, now() - interval '23 hours');
  -- Statutory rows far older than any limit.
  INSERT INTO public.audit_logs (tenant_id, actor_type, action, entity_type) VALUES (v_t, 'system', 'settings.updated', 'thing');
  UPDATE kept SET a = a + 1;

  v := jobs.run_retention_cleanup();
  IF (v->>'sync_logs')::int < 2 OR (v->>'notification_delivery_logs')::int < 1 OR (v->>'catalog_import_batches')::int < 1 OR (v->>'auth_rate_limits')::int < 1 OR (v->>'ops_alert_dedupe')::int < 1 OR (v->>'context_claims')::int < 1 THEN RAISE EXCEPTION 'FAIL: cleanup removed %', v; END IF;
  IF (SELECT count(*) FROM public.sync_logs WHERE tenant_id = v_t AND event = 'retention.test') <> 1
     OR (SELECT count(*) FROM public.notification_delivery_logs WHERE tenant_id = v_t) <> 1 OR (SELECT count(*) FROM public.catalog_import_batches WHERE tenant_id = v_t) <> 1 THEN RAISE EXCEPTION 'FAIL: wrong logs removed'; END IF;
  IF EXISTS (SELECT 1 FROM public.sync_logs WHERE created_at < now() - interval '90 days') THEN RAISE EXCEPTION 'FAIL: old sync logs left'; END IF;
  IF NOT EXISTS (SELECT 1 FROM app.auth_rate_limits WHERE key_hash = pg_temp.h('new')) OR EXISTS (SELECT 1 FROM app.auth_rate_limits WHERE key_hash = pg_temp.h('old')) THEN RAISE EXCEPTION 'FAIL: wrong limits removed'; END IF;
  IF NOT EXISTS (SELECT 1 FROM app.context_claims WHERE xid = '2'::xid8) OR EXISTS (SELECT 1 FROM app.context_claims WHERE xid = '1'::xid8) THEN RAISE EXCEPTION 'FAIL: wrong context claims removed'; END IF;
  SELECT * INTO k FROM kept;
  IF (k.a, k.s, k.i, k.c, k.p, k.o) IS DISTINCT FROM ((SELECT count(*) FROM public.audit_logs), (SELECT count(*) FROM public.stock_ledger), (SELECT count(*) FROM public.invoices),
      (SELECT count(*) FROM public.credit_notes), (SELECT count(*) FROM public.payments), (SELECT count(*) FROM public.orders)) THEN RAISE EXCEPTION 'FAIL: statutory rows changed'; END IF;
END $$;
SELECT ok(true, 'cleanup removes expired temporary rows and nothing statutory');

DO $$
DECLARE t text; r text;
BEGIN
  -- The cleanup role itself cannot touch a statutory table, so a future mistake in the function cannot either.
  FOREACH t IN ARRAY ARRAY['audit_logs', 'stock_ledger', 'invoices', 'credit_notes', 'payments', 'orders', 'order_items', 'invoice_items'] LOOP
    PERFORM pg_temp.expect(pg_temp.try('retention_worker', format('DELETE FROM public.%I', t)), '42501', 'delete ' || t);
    PERFORM pg_temp.expect(pg_temp.try('retention_worker', format('UPDATE public.%I SET tenant_id = tenant_id', t)), '42501', 'update ' || t);
  END LOOP;
  -- And of the temporary tables only expired rows: young ones are not visible to it.
  SET LOCAL ROLE retention_worker;
  DELETE FROM public.sync_logs;
  IF FOUND THEN RAISE EXCEPTION 'FAIL: a young sync log was deleted'; END IF;
  RESET ROLE;
  -- Everyone else still meets an append-only table.
  BEGIN
    DELETE FROM public.sync_logs WHERE event = 'retention.test';
    RAISE EXCEPTION 'FAIL: postgres deleted a sync log';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM pg_temp.expect(pg_temp.try('postgres', 'TRUNCATE public.sync_logs'), '42501', 'truncate sync_logs');
  PERFORM pg_temp.expect(pg_temp.try('postgres', $q$UPDATE public.notification_delivery_logs SET status = 'sent'$q$), '42501', 'update delivery logs');
  FOREACH r IN ARRAY ARRAY['app_login', 'app_runtime', 'anon', 'authenticated', 'service_role', 'audit_writer', 'sync_worker'] LOOP
    PERFORM pg_temp.expect(pg_temp.try(r, 'SELECT jobs.run_retention_cleanup()'), '42501', r || ' cleanup');
    PERFORM pg_temp.expect(pg_temp.try(r, 'SELECT 1 FROM app.auth_rate_limits'), '42501', r || ' reads limits');
    PERFORM pg_temp.expect(pg_temp.try(r, 'DELETE FROM app.auth_rate_limits'), '42501', r || ' clears limits');
    PERFORM pg_temp.expect(pg_temp.try(r, 'SELECT 1 FROM app.ops_alert_dedupe'), '42501', r || ' reads dedupe');
    IF r <> 'app_login' THEN
      PERFORM pg_temp.expect(pg_temp.try(r, $q$SELECT app.auth_rate_limit_take('sign_in', repeat('a', 64), repeat('b', 64))$q$), '42501', r || ' takes');
      PERFORM pg_temp.expect(pg_temp.try(r, $q$SELECT app.ops_alert_admit('app_error', repeat('a', 64))$q$), '42501', r || ' admits');
      PERFORM pg_temp.expect(pg_temp.try(r, $q$SELECT app.security_alert_claim(gen_random_uuid())$q$), '42501', r || ' claims');
    END IF;
    IF r <> 'audit_writer' THEN
      PERFORM pg_temp.expect(pg_temp.try(r, $q$SELECT app.sign_in_event('a@b.c', 'auth.login_failed', 'x', 'failed', '{}')$q$), '42501', r || ' writes sign-in events');
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'oms-retention-cleanup' AND active AND username = 'postgres') THEN RAISE EXCEPTION 'FAIL: cleanup is not scheduled'; END IF;
END $$;
SELECT ok(true, 'statutory tables are out of reach; app roles get 42501');

-- ---------------------------------------------------------------- rules
DO $$
BEGIN
  IF app.notify_event_roles('security.alert') <> ARRAY['tenant_admin'] OR NOT app.notify_event_valid('security.alert') THEN RAISE EXCEPTION 'FAIL: event roles'; END IF;
  -- Without a workspace context the role is not an owner either: refused before anything is stored.
  PERFORM pg_temp.expect(pg_temp.try('app_runtime', $q$INSERT INTO public.notification_rules (tenant_id, event_type) VALUES ('f1000000-0000-4000-8000-000000000001', 'security.alert')$q$), '42501', 'rule by a non-owner');
END $$;
SELECT ok(true, 'only owners hear about security alerts and can change their rule');

SELECT * FROM finish();
ROLLBACK;
