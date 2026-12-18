# Carry-Forward Backlog

> **Agent lifecycle rules**
> - **Phase start:** Read this file and treat any item tagged for the current phase (or earlier) as in-scope.
> - **Phase complete:** Delete each line that you actually implemented and verified with passing checks. Never delete an unfinished item.
> - **New deferrals:** Append every new non-blocking follow-up, `KNOWN BOUNDARY`, or "later phase" item as a single line under the right heading before declaring a phase complete.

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

- [Due: Phase 5A] [From: Phase 3 Part 2] Post-create variants UI: add/edit variants on an existing product (create-time only today).
- [Due: Phase 5A] [From: Phase 3 Part 2] Post-create bundle component editing UI (bundles are only composed at create time).
- [Due: Phase 5A] [From: Phase 3 Part 2] Per-warehouse reorder-point and bin UI (the `setReorderSettingsAction` backend exists; no screen).
- [Due: Phase 5A] [From: Phase 3 Part 2] Returns UI on top of `recordReturnAction`.
- [Due: Phase 5A] [From: Phase 3 Part 2] Bin deactivate / rename UI.
- [Due: Phase 5A] [From: Phase 3 Part 2] Warehouse edit UI (name, address, deactivate); only create exists.
- [Due: Phase 5A] [From: Phase 4 Part 3] Replace the 100-product native select in the cross-listing wizard with a server-searched combobox, and let `?wizard=1&productId=` preselect from the product Channels tab.

- [Due: Phase 5A] [From: Phase 5A Part 1] Part 2 UI on top of the Part 1 contract: orders table + order drawer, POS screen (barcode input, split tender, session open/close), invoice/credit-note drawers with PDF links, B2B accounts, numbering series + FX rate settings, accounting export / PDF ZIP dialogs.
- [Due: Phase 5A] [From: Phase 5A Part 1] Populate picklist bins (`picklistDocument` accepts a bin map; the order documents route passes none yet).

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
- [Due: Launch] [From: Phase 4 Part 1] Add `CREDENTIALS_ENCRYPTION_KEY*`, `SYNC_WORKER_SECRET`, `SYNC_WORKER_DATABASE_URL`, `MARKETPLACE_LIVE_ENABLED` to `.env.example` (none exists) and schedule the cron that calls `POST /api/sync/worker`.
- [Due: Launch] [From: Phase 4 Part 3] KNOWN BOUNDARY: client-bundle secret scan of `.next/static` was not run (reading `.next/**` is denied in this environment); only the source boundary was checked (no `NEXT_PUBLIC_` secrets, `server-only` on credential/worker/DB modules). Run `grep` for env names / `aes-256-gcm` in the built client chunks in CI.
- [Due: Launch] [From: Phase 4 Part 3] Sync worker: claim 1-5 jobs per lease (or add a lease-extend function); today up to 50 jobs share one 120s lease and run serially, so late jobs can lose the lease and repeat a non-idempotent `createListing`.
- [Due: Launch] [From: Phase 4 Part 3] Sync worker: catch non-lease `finishSyncJob` errors per job (continue the batch) instead of aborting; add adapter-side idempotency by `externalSku` for `createListing`.
- [Due: Launch] [From: Phase 4 Part 3] `sync_claim_jobs`: skip listings that already have a `running` inventory push so an older quantity cannot land after a newer one.
- [Due: Launch] [From: Phase 4 Part 3] Make the `stock_balances` enqueue trigger a `DEFERRABLE INITIALLY DEFERRED` constraint trigger to remove the multi-warehouse lock-order deadlock risk (40P01) on concurrent ledger writes.
- [Due: Launch] [From: Phase 4 Part 3] Expired-lease `dead` path: write a `sync_logs` row and fix the listing/connection state like `sync_job_finish` does.
- [Due: Launch] [From: Phase 4 Part 3] Cancel queued/running `connection_test` jobs on credential rotation (a stale success can mark unverified new keys `connected`).
- [Due: Launch] [From: Phase 4 Part 3] Allow tenant hard-delete/purge past the `sync_logs` immutability trigger; reject `external_sku` changes while a non-draft listing exists; store the idempotency key on coalesced manual `inventory_push` so double-clicks write one audit row.
- [Due: Launch] [From: Phase 4 Part 3] Worker route: return generic 401 (log server-side) when `SYNC_WORKER_SECRET` is unset; add a test for 401/503/validation; write `audit_logs` via a definer function for worker-driven state changes (listing live, connection error).
- [Due: Launch] [From: Phase 4 Part 3] Marketplace UI polish: label/`htmlFor` + unique ids in the wizard fields, wizard action buttons in a sticky footer (390px), replace `window.confirm` in the connection drawer with accessible dialogs, i18n keys for credential/attribute field names, job/log status and column menu labels, `scroll: false` on drawer navigation, read-only notice in the drawer for viewers, per-row retry spinner.
- [Due: Launch] [From: Phase 4 Part 3] Sync pill: count only channels in "N channels need attention", pass `locale` to `formatRelative`, show a stale indicator when polling fails; listings table: header sort toggles with `aria-sort`, controlled/keyed filter inputs, clear selection after bulk actions.
- [Due: Launch] [From: Phase 4 Part 3] Make listing save + SKU-mapping save one server action (two-step save can half-apply) and clear stale success banners on error.
- [Due: Launch] [From: Phase 4 Part 3] Local Docker/Windows `CONNECT_TIMEOUT` and Auth request timeouts still make the 8-way concurrency integration tests (catalog oversell, quota) flaky when run back to back; rerun in isolation passes.
- [Due: Launch] [From: Phase 5A Part 1] KNOWN BOUNDARY: live `fetchOrders` / `updateFulfillment` / `fetchCreditNotes` transports (Amazon SP-API Orders/Finances, Flipkart v3 shipments) return `not_supported`; only Flipkart `fetchInvoices` is wired (behind `MARKETPLACE_LIVE_ENABLED`). Sandbox covers every path.
- [Due: Launch] [From: Phase 5A Part 1] Verify Flipkart v3 invoice response fields (`parseFlipkartInvoices` in `adapters/marketplace/live/flipkart.ts`) against live sandbox docs.
- [Due: Launch] [From: Phase 5A Part 1] ZATCA (KSA) QR is emitted as the TLV/base64 text payload on the PDF; render it as a QR image before selling to Saudi tenants.
- [Due: Launch] [From: Phase 5A Part 1] GSTR-1: add CDNR/CDNUR credit-note sheets and net credit notes in the HSN summary (today credit notes appear only in the sales register).
- [Due: Launch] [From: Phase 5A Part 1] Verify Tally / Zoho Books / Xero / QuickBooks column layouts against each tool's current import template (`lib/exports/accounting.ts`).
- [Due: Launch] [From: Phase 5A Part 1] Bundle returns restock the bundle line only; add component-level return/restock for bundle SKUs.
- [Due: Launch] [From: Phase 5A Part 1] `allow_short` reservation is all-or-nothing per line; support partial reservation + backorder quantity.
- [Due: Launch] [From: Phase 5A Part 1] `rpc_sync_retry` can hit 23505 when an equivalent job was re-queued meanwhile; map it to a friendly "already queued" result.
- [Due: Launch] [From: Phase 5A Part 1] A product soft-deleted while a listing job is in flight skips `listing_deactivate` for that listing; re-check after the in-flight job finishes.
- [Due: Launch] [From: Phase 5A Part 1] `expectedUpdatedAt` is still optional on marketplace listing/connection schemas; make it required like products.
- [Due: Launch] [From: Phase 5A Part 1] SQL `doc_validate_lines` / `doc_check_totals` verify tax arithmetic, not that the rate matches `tax_profiles`; add a server-side rate re-resolution check in the RPCs.
- [Due: Launch] [From: Phase 5A Part 1] Returns / cancellations touching soft-deleted products are refused by the ledger trigger; decide whether to allow compensating movements for deleted SKUs.
- [Due: Launch] [From: Phase 5A Part 1] Marketplace order poll: tune `MARKETPLACE_ORDER_POLL_SECONDS` per channel rate limits and add it to `.env.example`; add per-tenant fairness to `sync_schedule_order_polls`.
