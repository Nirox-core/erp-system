# Carry-Forward Backlog

> **Agent lifecycle rules**
> - **Phase start:** Read this file and treat any item tagged for the current phase (or earlier) as in-scope.
> - **Phase complete:** Delete each line that you actually implemented and verified with passing checks. Never delete an unfinished item.
> - **New deferrals:** Append every new non-blocking follow-up, `KNOWN BOUNDARY`, or "later phase" item as a single line under the right heading before declaring a phase complete.

## Before / During Phase 4 (Marketplaces & Cross-Listing)
- [Due: Phase 4] [From: Phase 3 Part 3 audit] Retire legacy `app.rpc_stock_ledger_adjust` (kept for Phase 1 smoke tests; new code uses `app.rpc_stock_*`) once `rls_smoke.test.sql` moves to the new RPCs; until then it still lets `warehouse_staff` write `reserved`/`in_transit` with no reason or operation row, so REVOKE EXECUTE from `app_runtime` as part of the move.
- [Due: Phase 4] [From: Phase 2 audit] Add role restrictions on `channel_connections` writes.
- [Due: Phase 4] [From: Phase 1 audit] Read stored marketplace credentials through a controlled DB function instead of direct table access.

- [Due: Phase 4 Part 2] [From: Phase 4 Part 1] Add `/integrations` to the auth middleware protected prefixes and sync-status pill labels for `meesho`/`ebay`/`walmart`/`noon`.
- [Due: Phase 4 Part 3] [From: Phase 4 Part 1] Add a server-action/worker integration test (sandbox connect → publish → claim → finish → inventory push) to `test:integration`.

## Before / During Phase 5A (Orders, POS & Invoicing)
- [Due: Phase 5A] [From: Phase 3 Part 1] Add reservation / sale / release movement types (extend `stock_ledger_movement_type_check`) and order RPCs on top of `app.stock_post_leg`; the `reserved` bucket is intentionally not manually adjustable in Phase 3.

- [Due: Phase 5A] [From: Phase 3] Move `cost_price` behind a `product_costs` table (or cost-free view) with a role RLS policy and add a test failing on `p.*` selects of `products`, so new quote/order queries cannot leak cost to `sales_rep`/`viewer`/`warehouse_staff`.
- [Due: Phase 5A] [From: Phase 3] Validate returns (`rpc_stock_return`) against shipped order quantity and add a "lost in transit" path to transfer receive (`good + damaged` must currently equal quantity).
- [Due: Phase 5A] [From: Phase 3] Make `expectedUpdatedAt` required (not optional) on product update/delete so non-UI callers cannot silently overwrite.
- [Due: Phase 5A] [From: Phase 3] Replace the 100-row bundle component picker with server-side SKU search; show soft-deleted SKUs (labelled) in ledger/transfer views; hide member emails from `warehouse_staff` in ledger `actor_name`.
- [Due: Phase 5A] [From: Phase 3] Align the dashboard low-stock widget (`lib/dashboard/queries.ts`) with `stock_alerts` / per-warehouse reorder overrides.
- [Due: Phase 5A] [From: Phase 3] Converge `addLocationAction` (settings) and `createWarehouseAction` (catalog) into one role-locked action.

- [Due: Phase 5A] [From: Phase 4 Part 1] Queue `listing_deactivate` for live channel listings when a product is soft-deleted or archived.
- [Due: Phase 5A] [From: Phase 4 Part 1] Implement `fetchOrders` / `updateFulfillment` / `fetchInvoices` / `fetchCreditNotes` job types (contract exists; no job types yet).

## Before / During Phase 5B (CRM & Quotations)
- [Due: Phase 5B] [From: Phase 1 audit] Look up public `/quote/[tenant-slug]/[token]` links by token through buyer-safe functions (never expose `cost_price` or `margin_pct`).
- [Due: Phase 5B] [From: Phase 1 audit] Add role-aware RLS for `sales_rep` on CRM records.
- [Due: Phase 5B] [From: Action Log review] Verify `entity_history_assigned` includes quotes linked directly to a lead or B2B account without a deal row yet.

## Before / During Phase 6 (Logistics & Couriers)
- [Due: Phase 6] [From: Phase 1 audit] Read stored courier credentials through a controlled DB function instead of direct table access.
- [Due: Phase 6] [From: Phase 1 audit] Look up public `/track/[tenant-slug]/[awb]` links by token/AWB through buyer-safe functions.

## Before / During Phase 7 (Live Alerts)
- [Due: Phase 7] [From: Phase 2 audit] Upgrade shared workspace notification read state to per-user read receipts.
- [Due: Phase 7] [From: Phase 3 Part 1] Deliver low-stock / out-of-stock alerts from `public.stock_alerts` (one open row per warehouse + SKU; dedupe on alert id) through `NotificationAdapter`.

## Before / During Phase 8 (Procurement, Reconciliation & `/admin`)
- [Due: Phase 8] [From: Action Log audit] Enable `impersonated_admin` audit-log writes once `/admin` audited impersonation ships.

## Before Public Launch / Multi-Instance Deploy
- [Due: Launch] [From: Phase 2 audit] Add a scheduled job to expire trials while exempting Tenant #1 (`Founder/Internal`).
- [Due: Launch] [From: Phase 2 audit] Move anonymous audit-log rate limiting from per-instance memory to edge/shared storage.
- [Due: Launch] [From: Action Log review] Add throttling/retention rules so invalid-login and webhook audit writes cannot exhaust storage on free/small database tiers.
- [Due: Launch] [From: Phase 1 audit] Add scheduled retention cleanup for `app.context_claims` so read-only traffic does not grow the table unboundedly.
- [Due: Launch] [From: Phase 3 Part 1] Add a scheduled sweep for unreferenced `product-images` objects (post-commit Storage removal failures are logged, not retried).
- [Due: Launch] [From: Phase 2 audit] Add `loading.tsx` skeletons for settings pages.
- [Due: Launch] [From: Phase 2 audit] Add a contrast check for custom tenant accent colors.
- [Due: Launch] [From: Phase 2 audit] Verify hosted Supabase Auth has email confirmations ON (plus custom SMTP for production) and `BILLING_MODE` unset or `live`.
- [Due: Launch] [From: Phase 2 audit] Verify PostgreSQL-side ES256 JWT signature verification if moving past the Node `getClaims` + live `auth.sessions` binding boundary.
- [Due: Launch] [From: Phase 2 audit] Tighten remaining local auth settings in `supabase/config.jsonc`.
- [Due: Launch] [From: Phase 3] Hold one idempotency key per open adjust/transfer sheet (ref, reset on close) so a retry after a timeout dedupes; today a key is minted per click.
- [Due: Launch] [From: Phase 3] Product drawer polish: render `FieldError`/`aria-invalid` on every field, aria-labels on bundle lines and image input, 44px checkboxes, translated Columns menu, replace `window.confirm`/`prompt` with accessible dialogs, `router.push(..., { scroll: false })`, and a first-run empty state.
- [Due: Launch] [From: Phase 3] Check the pre-deploy migration 016 constraints (`products_sku_format`, `uom_format`, `hsn_sac_format`, `stock_balances_nonneg`) against existing production rows (use NOT VALID + VALIDATE if any violate).
- [Due: Launch] [From: Phase 3] Upload order: check role/product before writing the Storage object (today an object can be orphaned by a demoted user; the orphan sweep above covers residue); add per-user rate limit on 10k-row CSV exports.
- [Due: Launch] [From: Phase 3] `/inventory/ledger` returns HTTP 200 with the rendered 403 page because `loading.tsx` streams first; decide between dropping the skeleton and a middleware role check.
- [Due: Launch] [From: Phase 3] Pool sizing / `connect_timeout` and retry policy for the production pooler; the local 8-way concurrent-adjust integration test hit an intermittent `CONNECT_TIMEOUT` on Docker Desktop (Windows) even with an idle pool (test now pre-warms connections).
- [Due: Launch] [From: Phase 3] Add pgTAP cases: cross-tenant transfer receive/cancel, `product_images` path CHECK, bundle/variant concurrent-delete race, and warehouse_staff cost-blindness through audit history.
- [Due: Launch] [From: Phase 4 Part 1] KNOWN BOUNDARY: wire live marketplace transports (LWA/OAuth token exchange, SP-API signing, Flipkart v3 auth) behind `MARKETPLACE_LIVE_ENABLED`; today live jobs fail closed with `live_not_enabled`.
- [Due: Launch] [From: Phase 4 Part 1] Verify Flipkart Seller API v3 listing/inventory field names against live sandbox docs (`adapters/marketplace/live/flipkart.ts`).
- [Due: Launch] [From: Phase 4 Part 1] Per-tenant fairness in `app.sync_claim_jobs` (round-robin / per-tenant cap) and channel rate-limit budgets.
- [Due: Launch] [From: Phase 4 Part 1] Retention/partitioning for `sync_logs` and terminal `sync_jobs` rows.
- [Due: Launch] [From: Phase 4 Part 1] Background re-wrap of `credentials_ciphertext` to the current key version after `CREDENTIALS_ENCRYPTION_KEY` rotation.
- [Due: Launch] [From: Phase 4 Part 1] Decide plan-downgrade behaviour when connected channels exceed the new `max_channels` (quota only blocks new inserts today).
- [Due: Launch] [From: Phase 4 Part 1] Add `CREDENTIALS_ENCRYPTION_KEY*`, `SYNC_WORKER_*`, `MARKETPLACE_LIVE_ENABLED` to `.env.example` and schedule the cron that calls `POST /api/sync/worker`.
