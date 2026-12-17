# Phase 7 — Real-Time Alerts & NotificationAdapter

## Goal
Ingest order/ops events (marketplaces, CRM/quotes, sandbox), deduplicate alerts, and deliver via `NotificationAdapter` with SSE/WS, push, email, Slack/Telegram, and metered WhatsApp/SMS.

## Scope & Dependencies
- Follow Master Prompt Module G; **Phase 7 only**.
- **Depends on:** Phases 2 (notification shell), 4–6 (events), 5B (quote accept/revision events).
- Wire Amazon SQS/EventBridge `ORDER_CHANGE`, Flipkart webhooks + polling fallback.

## Deliverables
- **Ingestion:** Signed webhooks, idempotency `(tenant_id, event_type, external_order_id)`; sandbox event emitter
- **`NotificationAdapter`:** Built-in (SSE/WS toast + chime, PWA push, email, Slack, Telegram) vs metered WhatsApp Cloud / SMS (Twilio/MSG91)
- **Config:** `notification_rules`, `user_notification_preferences`, `notifications`, `notification_delivery_logs`
- **Routing:** Role-based, Quiet Hours, Surge Batching; deep links to orders/quotes/NDR
- **UI:** Notification Center toggles chime; unread state; quote acceptance and overdue CRM follow-up templates

## Security & UI Guardrails
- Verify webhook signatures; never trust client for tenant on ingest—map from connection id / queue envelope.
- Metered channels respect `usage_counters` / plan entitlements server-side.
- No secrets in client; push keys server-only.

## Verification & Exit Criteria
- [ ] Duplicate webhook does not duplicate toast/notification row
- [ ] Quiet Hours defers non-critical alerts
- [ ] Quote accept triggers alert with deep link
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Webhook/cron alert side effects that change tenant state audit via `SECURITY DEFINER`; delivery volume stays in `notification_delivery_logs`
- [ ] **rls-security-auditor** (webhooks, dedup, preferences RLS)
- [ ] **erp-ui-reviewer** (Notification Center, toasts)