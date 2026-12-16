# Realtime (Phase 7)

- Publish `public.notifications` (and optional `notification_delivery_logs`) for Supabase Realtime.
- Fan-out through server-mediated SSE/WebSocket handlers; clients must not bypass `app.current_tenant_id` RLS.