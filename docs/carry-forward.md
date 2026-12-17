# Carry-Forward Backlog

> **Agent lifecycle rules**
> - **Phase start:** Read this file and treat any item tagged for the current phase (or earlier) as in-scope.
> - **Phase complete:** Delete each line that you actually implemented and verified with passing checks. Never delete an unfinished item.
> - **New deferrals:** Append every new non-blocking follow-up, `KNOWN BOUNDARY`, or "later phase" item as a single line under the right heading before declaring a phase complete.

## Before / During Phase 3 (Catalog & Inventory)
- [Due: Phase 3] [From: Phase 1 audit] Maintain a stock balance snapshot table/row instead of summing `stock_ledger` on every read.

## Before / During Phase 4 (Marketplaces & Cross-Listing)
- [Due: Phase 4] [From: Phase 2 audit] Add role restrictions on `channel_connections` writes.
- [Due: Phase 4] [From: Phase 1 audit] Read stored marketplace credentials through a controlled DB function instead of direct table access.

## Before / During Phase 5B (CRM & Quotations)
- [Due: Phase 5B] [From: Phase 1 audit] Look up public `/quote/[tenant-slug]/[token]` links by token through buyer-safe functions (never expose `cost_price` or `margin_pct`).
- [Due: Phase 5B] [From: Phase 1 audit] Add role-aware RLS for `sales_rep` on CRM records.
- [Due: Phase 5B] [From: Action Log review] Verify `entity_history_assigned` includes quotes linked directly to a lead or B2B account without a deal row yet.

## Before / During Phase 6 (Logistics & Couriers)
- [Due: Phase 6] [From: Phase 1 audit] Read stored courier credentials through a controlled DB function instead of direct table access.
- [Due: Phase 6] [From: Phase 1 audit] Look up public `/track/[tenant-slug]/[awb]` links by token/AWB through buyer-safe functions.

## Before / During Phase 7 (Live Alerts)
- [Due: Phase 7] [From: Phase 2 audit] Upgrade shared workspace notification read state to per-user read receipts.

## Before / During Phase 8 (Procurement, Reconciliation & `/admin`)
- [Due: Phase 8] [From: Action Log audit] Enable `impersonated_admin` audit-log writes once `/admin` audited impersonation ships.

## Before Public Launch / Multi-Instance Deploy
- [Due: Launch] [From: Phase 2 audit] Add a scheduled job to expire trials while exempting Tenant #1 (`Founder/Internal`).
- [Due: Launch] [From: Phase 2 audit] Move anonymous audit-log rate limiting from per-instance memory to edge/shared storage.
- [Due: Launch] [From: Action Log review] Add throttling/retention rules so invalid-login and webhook audit writes cannot exhaust storage on free/small database tiers.
- [Due: Launch] [From: Phase 1 audit] Add scheduled retention cleanup for `app.context_claims` so read-only traffic does not grow the table unboundedly.
- [Due: Launch] [From: Phase 2 audit] Add `loading.tsx` skeletons for settings pages.
- [Due: Launch] [From: Phase 2 audit] Add a contrast check for custom tenant accent colors.
- [Due: Launch] [From: Phase 2 audit] Verify hosted Supabase Auth has email confirmations ON (plus custom SMTP for production) and `BILLING_MODE` unset or `live`.
- [Due: Launch] [From: Phase 2 audit] Verify PostgreSQL-side ES256 JWT signature verification if moving past the Node `getClaims` + live `auth.sessions` binding boundary.
- [Due: Launch] [From: Phase 2 audit] Tighten remaining local auth settings in `supabase/config.jsonc`.
