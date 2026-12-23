-- Phase 7 audit fixes. Replaces two trigger functions from 023; signatures, grants and triggers
-- are unchanged.
--   * dedupe_key: an external order id containing a space aborted the order write.
--   * surge batching: critical and member-targeted alerts are no longer collapsed into a summary,
--     and a summary stops absorbing events once somebody has read it.
--   * channel / push removal no longer fails against the append-only delivery log.
--   * the scheduled scan no longer re-picks rows whose tenant turned in-app off (they filled the
--     global batch and starved every other tenant).

CREATE OR REPLACE FUNCTION app.tg_notifications_normalize()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF NOT NEW.is_batch AND NEW.event_type IN ('order.created', 'order.cancelled', 'return.created')
     AND NEW.external_order_id IS NOT NULL AND NEW.source_channel IS NOT NULL THEN
    -- Order ids may contain spaces ([[:print:]]); the key must be [[:graph:]] and at most 200 chars.
    NEW.dedupe_key := NEW.event_type || ':' || NEW.source_channel || ':'
      || pg_catalog.replace(pg_catalog.replace(NEW.external_order_id, '%', '%25'), ' ', '%20');
    IF pg_catalog.char_length(NEW.dedupe_key) > 200 OR NEW.dedupe_key !~ '^[!-~]+$' THEN
      NEW.dedupe_key := NEW.event_type || ':' || NEW.source_channel || ':md5:' || pg_catalog.md5(NEW.external_order_id);
    END IF;
  END IF;
  -- Audience can only narrow the event's default roles.
  IF cardinality(NEW.audience_roles) = 0 AND cardinality(NEW.audience_user_ids) = 0 THEN
    NEW.audience_roles := app.notify_event_roles(NEW.event_type);
  ELSE
    NEW.audience_roles := ARRAY(SELECT r FROM unnest(NEW.audience_roles) r WHERE r = ANY (app.notify_event_roles(NEW.event_type)) ORDER BY r);
  END IF;
  IF cardinality(NEW.audience_roles) = 0 AND cardinality(NEW.audience_user_ids) = 0 THEN
    -- Nobody named: managers see it rather than nobody.
    NEW.audience_roles := ARRAY['operations_manager', 'tenant_admin'];
  END IF;
  NEW.severity := coalesce(NEW.severity, app.notify_event_severity(NEW.event_type));
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION app.tg_notifications_fanout()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_set public.notification_settings;
  v_tz text;
  v_threshold integer;
  v_window integer;
  v_n integer;
  v_batch uuid;
  v_batch_count integer;
  v_totals jsonb;
  v_channels text[];
  v_rule record;
  v_cfg record;
  v_quiet timestamptz;
  v_run timestamptz;
  v_reason text;
  v_ch text;
  v_u record;
  v_s record;
BEGIN
  IF NOT app.sync_runner_scope(NEW.tenant_id) THEN
    IF app.current_tenant_id() IS NULL AND app.notify_privileged_session() THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'cannot write rows for another workspace' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_set FROM public.notification_settings s WHERE s.tenant_id = NEW.tenant_id;
  v_threshold := coalesce(v_set.surge_threshold, 5);
  v_window := coalesce(v_set.surge_window_seconds, 300);

  -- Surge batching: the event that pushes a type over the threshold inside the window opens a
  -- summary row; every member's still-queued external sends are cancelled; later events of the
  -- window join it. The summary itself is sent once, when its window closes.
  -- The lock is try-only: alerts run inside business transactions (POS checkout, stock moves,
  -- order ingestion) and must never block or deadlock them. A transaction that cannot take the
  -- lock right now skips batching for this one alert (it is delivered individually); only the
  -- holder can open or join a summary, so a summary is never created twice.
  IF NOT NEW.is_batch AND coalesce(v_set.surge_enabled, true)
     -- Never batch critical alerts (they must not wait for the window) or alerts aimed at a named
     -- member (the summary row carries roles only, so the assignee would lose delivery).
     AND NEW.severity <> 'critical'
     AND NEW.event_type NOT IN ('crm.followup_due', 'quote.accepted', 'quote.revision_requested')
     -- A named member outside the audience roles (e.g. the order's creator) is not covered by the
     -- summary, so their alert is delivered individually.
     AND NOT EXISTS (SELECT 1 FROM public.tenant_memberships tm WHERE tm.tenant_id = NEW.tenant_id
                     AND tm.user_id = ANY (NEW.audience_user_ids) AND NOT (tm.role::text = ANY (NEW.audience_roles)))
     AND pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('notify_surge:' || NEW.tenant_id::text || ':' || NEW.event_type, 0)) THEN
    SELECT n.id INTO v_batch FROM public.notifications n
    WHERE n.tenant_id = NEW.tenant_id AND n.event_type = NEW.event_type AND n.is_batch AND n.batch_window_end > pg_catalog.now()
    ORDER BY n.created_at DESC LIMIT 1 FOR UPDATE;
    IF v_batch IS NULL THEN
      SELECT count(*) INTO v_n FROM public.notifications n
      WHERE n.tenant_id = NEW.tenant_id AND n.event_type = NEW.event_type AND NOT n.is_batch AND n.batch_of IS NULL AND n.severity <> 'critical'
        AND n.created_at > pg_catalog.now() - pg_catalog.make_interval(secs => v_window);
      IF v_n > v_threshold THEN
        INSERT INTO public.notifications (tenant_id, event_type, title, body, deep_link, dedupe_key, severity, audience_roles,
                                          payload, is_batch, batch_count, batch_window_end, source_channel)
        VALUES (NEW.tenant_id, NEW.event_type, 'Alert burst', NULL, app.notify_list_link(NEW.event_type, NEW.source_channel),
                'batch:' || NEW.event_type || ':' || pg_catalog.replace(NEW.id::text, '-', ''),
                NEW.severity, NEW.audience_roles, '{}'::jsonb, true, 1,
                pg_catalog.now() + pg_catalog.make_interval(secs => v_window), NEW.source_channel)
        RETURNING id INTO v_batch;
        UPDATE public.notifications n SET batch_of = v_batch
        WHERE n.tenant_id = NEW.tenant_id AND n.event_type = NEW.event_type AND NOT n.is_batch AND n.batch_of IS NULL AND n.severity <> 'critical'
          AND n.created_at > pg_catalog.now() - pg_catalog.make_interval(secs => v_window);
        UPDATE public.notification_outbox o SET status = 'skipped', last_error_code = 'batched', completed_at = pg_catalog.now()
        WHERE o.tenant_id = NEW.tenant_id AND o.status = 'queued'
          AND o.notification_id IN (SELECT n.id FROM public.notifications n WHERE n.tenant_id = NEW.tenant_id AND n.batch_of = v_batch)
          -- Keep sends the summary will not repeat: named members outside its audience roles.
          AND (o.recipient_user_id IS NULL OR EXISTS (SELECT 1 FROM public.tenant_memberships tm
               WHERE tm.tenant_id = o.tenant_id AND tm.user_id = o.recipient_user_id AND tm.role::text = ANY (NEW.audience_roles)));
      END IF;
    ELSE
      UPDATE public.notifications n SET batch_of = v_batch WHERE n.tenant_id = NEW.tenant_id AND n.id = NEW.id;
    END IF;

    IF v_batch IS NOT NULL THEN
      -- Combined total per currency (NUMERIC, never float), distinct channels, member count.
      SELECT coalesce(jsonb_object_agg(t.cur, t.total::text), '{}'::jsonb) INTO v_totals
      FROM (
        SELECT n.payload->>'currency' AS cur, sum((n.payload->>'amount')::numeric) AS total
        FROM public.notifications n
        WHERE n.tenant_id = NEW.tenant_id AND n.batch_of = v_batch
          AND n.payload->>'currency' ~ '^[A-Z]{3}$' AND n.payload->>'amount' ~ '^-?[0-9]{1,14}(\.[0-9]{1,4})?$'
        GROUP BY 1
      ) t;
      v_channels := ARRAY(SELECT DISTINCT n2.source_channel FROM public.notifications n2
                          WHERE n2.tenant_id = NEW.tenant_id AND n2.batch_of = v_batch AND n2.source_channel IS NOT NULL ORDER BY 1);
      SELECT count(*)::integer INTO v_batch_count FROM public.notifications n WHERE n.tenant_id = NEW.tenant_id AND n.batch_of = v_batch;
      UPDATE public.notifications n SET
        batch_count = v_batch_count,
        seq = pg_catalog.nextval('public.notifications_seq_counter'),
        title = CASE n.event_type
          WHEN 'order.created' THEN v_batch_count || ' new orders in the last ' || (v_window / 60) || ' minutes'
          WHEN 'order.cancelled' THEN v_batch_count || ' orders cancelled in the last ' || (v_window / 60) || ' minutes'
          WHEN 'inventory.low_stock' THEN v_batch_count || ' SKUs went low on stock'
          WHEN 'sync.failed' THEN v_batch_count || ' sync jobs failed'
          ELSE v_batch_count || ' alerts in the last ' || (v_window / 60) || ' minutes' END,
        deep_link = app.notify_list_link(n.event_type, CASE WHEN cardinality(v_channels) = 1 THEN v_channels[1] END),
        payload = jsonb_build_object('count', v_batch_count, 'totals', v_totals, 'channels', to_jsonb(v_channels),
                                     'window_seconds', v_window)
      WHERE n.tenant_id = NEW.tenant_id AND n.id = v_batch;
      RETURN NULL;
    END IF;
  END IF;

  -- External delivery: only channels a manager enabled for this event, and only configured ones.
  SELECT r.channels, r.bypass_quiet_hours INTO v_rule FROM public.notification_rules r
  WHERE r.tenant_id = NEW.tenant_id AND r.event_type = NEW.event_type AND r.enabled;
  IF NOT FOUND OR cardinality(v_rule.channels) = 0 THEN
    RETURN NULL;
  END IF;
  v_run := pg_catalog.now();
  IF NEW.is_batch THEN
    v_run := NEW.batch_window_end;
    v_reason := 'surge_window';
  END IF;
  IF coalesce(v_set.quiet_hours_enabled, false) AND NOT v_rule.bypass_quiet_hours
     AND NOT (NEW.severity = 'critical' AND v_set.quiet_allow_critical) THEN
    SELECT t.timezone INTO v_tz FROM public.tenants t WHERE t.id = NEW.tenant_id;
    v_quiet := app.notify_quiet_end(v_run, v_tz, v_set.quiet_start, v_set.quiet_end);
    IF v_quiet IS NOT NULL THEN
      v_run := v_quiet;
      v_reason := 'quiet_hours';
    END IF;
  END IF;

  FOREACH v_ch IN ARRAY v_rule.channels LOOP
    SELECT c.id INTO v_cfg FROM public.notification_channel_configs c
    WHERE c.tenant_id = NEW.tenant_id AND c.channel = v_ch AND c.status = 'active';
    CONTINUE WHEN NOT FOUND;
    IF v_ch IN ('slack', 'telegram') THEN
      INSERT INTO public.notification_outbox (tenant_id, notification_id, channel, channel_config_id, metered, run_after,
                                              deferred_reason, idempotency_key)
      VALUES (NEW.tenant_id, NEW.id, v_ch, v_cfg.id, false, v_run, v_reason,
              'nt:' || pg_catalog.replace(NEW.id::text, '-', '') || ':' || v_ch)
      ON CONFLICT (tenant_id, idempotency_key) DO NOTHING;
      CONTINUE;
    END IF;
    -- Per-user channels: the same audience predicate as the RLS read policy.
    FOR v_u IN
      SELECT tm.user_id FROM public.tenant_memberships tm
      JOIN public.users u ON u.id = tm.user_id AND u.deleted_at IS NULL
      LEFT JOIN public.user_notification_preferences p ON p.tenant_id = tm.tenant_id AND p.user_id = tm.user_id
      WHERE tm.tenant_id = NEW.tenant_id
        AND (tm.role::text = ANY (NEW.audience_roles) OR tm.user_id = ANY (NEW.audience_user_ids))
        AND NOT coalesce((p.muted_channels -> NEW.event_type) ? v_ch, false)
        AND (v_ch NOT IN ('sms', 'whatsapp') OR p.phone_e164 IS NOT NULL)
      ORDER BY tm.created_at, tm.user_id
      LIMIT 50
    LOOP
      IF v_ch = 'web_push' THEN
        FOR v_s IN SELECT s.id FROM public.push_subscriptions s
                   WHERE s.tenant_id = NEW.tenant_id AND s.user_id = v_u.user_id ORDER BY s.created_at DESC LIMIT 5 LOOP
          INSERT INTO public.notification_outbox (tenant_id, notification_id, channel, channel_config_id, recipient_user_id,
                                                  push_subscription_id, metered, run_after, deferred_reason, idempotency_key)
          VALUES (NEW.tenant_id, NEW.id, v_ch, v_cfg.id, v_u.user_id, v_s.id, false, v_run, v_reason,
                  'nt:' || pg_catalog.replace(NEW.id::text, '-', '') || ':wp:' || pg_catalog.replace(v_s.id::text, '-', ''))
          ON CONFLICT (tenant_id, idempotency_key) DO NOTHING;
        END LOOP;
      ELSE
        INSERT INTO public.notification_outbox (tenant_id, notification_id, channel, channel_config_id, recipient_user_id,
                                                metered, run_after, deferred_reason, idempotency_key)
        VALUES (NEW.tenant_id, NEW.id, v_ch, v_cfg.id, v_u.user_id, app.notify_channel_metered(v_ch), v_run, v_reason,
                'nt:' || pg_catalog.replace(NEW.id::text, '-', '') || ':' || v_ch || ':' || pg_catalog.replace(v_u.user_id::text, '-', ''))
        ON CONFLICT (tenant_id, idempotency_key) DO NOTHING;
      END IF;
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;

-- Delivery history is append-only, so it must not be cascade-deleted with its outbox row: removing
-- a channel or push device (or a 410 "subscription gone") failed with 42501. outbox_id is kept as
-- a historical reference.
ALTER TABLE public.notification_delivery_logs DROP CONSTRAINT notification_delivery_logs_outbox_fkey;

-- Once anyone has read a surge summary, close its window: later events must show as unread again
-- (they are individual until the threshold opens a new summary), not hide behind a read row.
CREATE FUNCTION app.tg_notification_reads_close_batch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- SKIP LOCKED so this close never waits on a summary held by a business transaction. NO KEY:
  -- a concurrent reader's receipt FK lock must not make both readers skip the close.
  UPDATE public.notifications n SET batch_window_end = pg_catalog.now()
  WHERE n.tenant_id = NEW.tenant_id AND n.id IN (
    SELECT s.id FROM public.notifications s
    WHERE s.tenant_id = NEW.tenant_id AND s.id = NEW.notification_id AND s.is_batch AND s.batch_window_end > pg_catalog.now()
    FOR NO KEY UPDATE SKIP LOCKED);
  RETURN NULL;
END;
$$;
-- Same owner as the fan-out trigger that maintains the summary row (tenant-scoped under RLS).
GRANT UPDATE (batch_window_end) ON public.notifications TO ledger_writer;
GRANT CREATE ON SCHEMA app TO ledger_writer;
ALTER FUNCTION app.tg_notification_reads_close_batch() OWNER TO ledger_writer;
REVOKE CREATE ON SCHEMA app FROM ledger_writer;
REVOKE ALL ON FUNCTION app.tg_notification_reads_close_batch() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER notification_reads_50_close_batch AFTER INSERT ON public.notification_reads
  FOR EACH ROW EXECUTE FUNCTION app.tg_notification_reads_close_batch();

-- Same signature, owner and grants as 023.
CREATE OR REPLACE FUNCTION app.notify_scan_due(p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_r record;
  v_sla integer := 0;
  v_crm integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(session_user, 'sync_worker', 'MEMBER') OR app.current_tenant_id() IS NOT NULL THEN
    RAISE EXCEPTION 'not allowed' USING ERRCODE = '42501';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'invalid scan limit' USING ERRCODE = '22023', DETAIL = 'limit';
  END IF;
  FOR v_r IN
    SELECT o.tenant_id, o.id, o.channel, o.external_order_id, o.order_number, o.sla_due_at, o.created_by
    FROM public.orders o
    WHERE o.status IN ('pending', 'confirmed', 'packed') AND o.deleted_at IS NULL AND o.source <> 'pos'
      AND o.sla_due_at IS NOT NULL AND o.sla_due_at <= pg_catalog.now() + interval '2 hours'
      AND o.sla_due_at > pg_catalog.now() - interval '24 hours'
      -- notify_emit writes nothing when in-app is off, so such rows must not occupy the batch.
      AND NOT EXISTS (SELECT 1 FROM public.notification_rules r WHERE r.tenant_id = o.tenant_id
                      AND r.event_type = 'order.sla_warning' AND NOT r.in_app)
      AND NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.tenant_id = o.tenant_id
                      AND n.dedupe_key = 'order.sla_warning:' || o.id::text || ':' || floor(extract(epoch FROM o.sla_due_at))::bigint)
    ORDER BY o.sla_due_at
    LIMIT p_limit
  LOOP
    PERFORM app.notify_emit(v_r.tenant_id, 'order.sla_warning', 'order', v_r.id, NULL, v_r.external_order_id,
      'order.sla_warning:' || v_r.id::text || ':' || floor(extract(epoch FROM v_r.sla_due_at))::bigint,
      app.notify_channel_label(v_r.channel) || ' order ' || coalesce(v_r.external_order_id, v_r.order_number, v_r.id::text)
        || CASE WHEN v_r.sla_due_at < pg_catalog.now() THEN ' missed its ship-by time' ELSE ' must ship soon' END,
      NULL, '/orders?orderId=' || v_r.id::text,
      jsonb_build_object('channel', v_r.channel, 'sla_due_at', v_r.sla_due_at),
      CASE WHEN v_r.created_by IS NOT NULL THEN ARRAY[v_r.created_by] ELSE '{}'::uuid[] END,
      CASE WHEN v_r.sla_due_at < pg_catalog.now() THEN 'critical' ELSE 'warning' END);
    v_sla := v_sla + 1;
  END LOOP;

  FOR v_r IN
    SELECT a.tenant_id, a.id, a.subject, a.due_at, a.lead_id, a.deal_id, a.b2b_account_id,
           coalesce(d.assigned_user_id, l.assigned_user_id, a.created_by) AS owner
    FROM public.crm_activities a
    LEFT JOIN public.crm_deals d ON d.tenant_id = a.tenant_id AND d.id = a.deal_id AND d.deleted_at IS NULL
    LEFT JOIN public.crm_leads l ON l.tenant_id = a.tenant_id AND l.id = a.lead_id AND l.deleted_at IS NULL
    WHERE a.completed_at IS NULL AND a.due_at IS NOT NULL
      AND a.due_at <= pg_catalog.now() AND a.due_at > pg_catalog.now() - interval '3 days'
      -- notify_emit writes nothing when in-app is off, so such rows must not occupy the batch.
      AND NOT EXISTS (SELECT 1 FROM public.notification_rules r WHERE r.tenant_id = a.tenant_id
                      AND r.event_type = 'crm.followup_due' AND NOT r.in_app)
      AND NOT EXISTS (SELECT 1 FROM public.notifications n WHERE n.tenant_id = a.tenant_id
                      AND n.dedupe_key = 'crm.followup_due:' || a.id::text || ':' || floor(extract(epoch FROM a.due_at))::bigint)
    ORDER BY a.due_at
    LIMIT p_limit
  LOOP
    PERFORM app.notify_emit(v_r.tenant_id, 'crm.followup_due', 'crm_activity', v_r.id, NULL, NULL,
      'crm.followup_due:' || v_r.id::text || ':' || floor(extract(epoch FROM v_r.due_at))::bigint,
      'Follow-up overdue' || coalesce(': ' || pg_catalog.left(v_r.subject, 120), ''), NULL,
      CASE WHEN v_r.deal_id IS NOT NULL THEN '/crm/deals?deal=' || v_r.deal_id::text
           WHEN v_r.lead_id IS NOT NULL THEN '/crm?lead=' || v_r.lead_id::text
           WHEN v_r.b2b_account_id IS NOT NULL THEN '/crm?account=' || v_r.b2b_account_id::text
           ELSE '/crm' END,
      jsonb_build_object('due_at', v_r.due_at),
      CASE WHEN v_r.owner IS NOT NULL THEN ARRAY[v_r.owner] ELSE '{}'::uuid[] END);
    v_crm := v_crm + 1;
  END LOOP;
  RETURN jsonb_build_object('sla_warnings', v_sla, 'followups', v_crm);
END;
$$;
