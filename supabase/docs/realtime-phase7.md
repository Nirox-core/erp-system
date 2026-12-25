# Alerts in the browser (Phase 7, changed in Stage 1)

- A visible tab asks `GET /api/notifications/poll` once a minute: one short `withSessionTenant()` read, filtered by RLS and by role.
- There is no SSE stream and no Supabase Realtime subscription: an open stream keeps a serverless function running and billed.
- Never publish `public.notifications` to browsers directly; clients must not bypass `app.current_tenant_id` RLS.
