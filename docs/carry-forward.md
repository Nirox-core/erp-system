# Carry-Forward Backlog

> **Agent lifecycle rules**
> - **Phase start:** Read this file and treat any item tagged for the current phase (or earlier) as in-scope.
> - **Phase complete:** Delete each line that you actually implemented and verified with passing checks. Never delete an unfinished item.
> - **New deferrals:** Append every new non-blocking follow-up, `KNOWN BOUNDARY`, or "later phase" item as a single line under the right heading before declaring a phase complete.

## Before / During Phase 5B (CRM & Quotations)
- [Due: Launch] [From: Phase 5B Part 1] Confirm with the product owner: custom (non-catalog) quote lines have no cost, so they skip the margin check.

## Before / During Phase 7 (Live Alerts)
- [Due: Phase 7] [From: Phase 2 audit] Upgrade shared workspace notification read state to per-user read receipts.
- [Due: Phase 7] [From: Phase 3 Part 1] Deliver low-stock / out-of-stock alerts from `public.stock_alerts` (one open row per warehouse + SKU; dedupe on alert id) through `NotificationAdapter`.

## Before / During Phase 8 (Procurement, Reconciliation & `/admin`)
- [Due: Phase 8] [From: Action Log audit] Enable `impersonated_admin` audit-log writes once `/admin` audited impersonation ships.
- [Due: Phase 8] [From: Phase 6.5 Part 1] Add an audited `super_admin` plan-downgrade path in `/admin` (tenant self-service downgrades are now refused with OM019 by `app.rpc_change_plan`).

## Before Public Launch / Multi-Instance Deploy
- [Due: Launch] [From: Phase 6.5] Serialize the base-currency lock against concurrent document inserts (shared advisory lock in the order/invoice/quotation/credit-note insert triggers; today a tenant_admin save racing a first order can slip through).
- [Due: Launch] [From: Phase 6.5] `rpc_catalog_import`: lock existing SKU rows (`FOR SHARE`) during classification and add a test that soft-deletes a SKU mid-batch.
- [Due: Launch] [From: Phase 6.5] Catalog import drawer: show errors first / add an errors-only toggle (only the first 50 preview rows render), and use `t.has()` for unknown error codes in import and business-profile forms.
- [Due: Launch] [From: Phase 6.5] Category combobox a11y: label the trigger (not the hidden search input), add a clear-category option, and remove the button nested in `role=option`.
- [Due: Launch] [From: Phase 6.5] Product create with image failures reopens in edit mode and drops the queued files; keep the created product id so per-file retry survives, and clear `uploadProgress` on failure.
- [Due: Launch] [From: Phase 6.5] Product drawer image Retry/Remove buttons are below 44px at 390px; business-profile `FieldError` ids need `aria-invalid`/`aria-describedby`; call `router.refresh()` after My Profile and Branding saves.
- [Due: Launch] [From: Phase 6.5] Run `VALIDATE CONSTRAINT` on the NOT VALID `legal_name` / `timezone` constraints after checking production rows; consider masking tax IDs in audit values.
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
- [Due: Launch] [From: Phase 3] Add a per-user rate limit on 10k-row CSV exports.
- [Due: Launch] [From: Phase 3] `/inventory/ledger` returns HTTP 200 with the rendered 403 page because `loading.tsx` streams first; decide between dropping the skeleton and a middleware role check.
- [Due: Launch] [From: Phase 3] Pool sizing / `connect_timeout` and retry policy for the production pooler; the local 8-way concurrent-adjust integration test hit an intermittent `CONNECT_TIMEOUT` on Docker Desktop (Windows) even with an idle pool (test now pre-warms connections).
- [Due: Launch] [From: Phase 3] Add pgTAP cases: cross-tenant transfer receive/cancel, `product_images` path CHECK, bundle/variant concurrent-delete race, and warehouse_staff cost-blindness through audit history.
- [Due: Launch] [From: Phase 4 Part 1] KNOWN BOUNDARY: wire live marketplace transports (LWA/OAuth token exchange, SP-API signing, Flipkart v3 auth) behind `MARKETPLACE_LIVE_ENABLED`; today live jobs fail closed with `live_not_enabled`.
- [Due: Launch] [From: Phase 4 Part 1] Verify Flipkart Seller API v3 listing/inventory field names against live sandbox docs (`adapters/marketplace/live/flipkart.ts`).
- [Due: Launch] [From: Phase 4 Part 1] Per-tenant fairness in `app.sync_claim_jobs` (round-robin / per-tenant cap) and channel rate-limit budgets.
- [Due: Launch] [From: Phase 4 Part 1] Retention/partitioning for `sync_logs` and terminal `sync_jobs` rows.
- [Due: Launch] [From: Phase 4 Part 1] Background re-wrap of `credentials_ciphertext` to the current key version after `CREDENTIALS_ENCRYPTION_KEY` rotation.
- [Due: Launch] [From: Phase 4 Part 1] Add `CREDENTIALS_ENCRYPTION_KEY*`, `SYNC_WORKER_SECRET`, `SYNC_WORKER_DATABASE_URL`, `MARKETPLACE_LIVE_ENABLED` to `.env.example` (none exists) and schedule the cron that calls `POST /api/sync/worker`.
- [Due: Launch] [From: Phase 4 Part 3] KNOWN BOUNDARY: client-bundle secret scan of `.next/static` was not run (reading `.next/**` is denied in this environment); only the source boundary was checked (no `NEXT_PUBLIC_` secrets, `server-only` on credential/worker/DB modules). Run `grep` for env names / `aes-256-gcm` in the built client chunks in CI.
- [Due: Launch] [From: Phase 4 Part 3] Sync worker: claim 1-5 jobs per lease (or add a lease-extend function); today up to 50 jobs share one 120s lease and run serially, so late jobs can lose the lease and repeat a non-idempotent `createListing`.
- [Due: Launch] [From: Phase 4 Part 3] Sync worker: catch non-lease `finishSyncJob` errors per job (continue the batch) instead of aborting; add adapter-side idempotency by `externalSku` for `createListing`.
- [Due: Launch] [From: Phase 4 Part 3] `sync_claim_jobs`: skip listings that already have a `running` inventory push so an older quantity cannot land after a newer one.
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
- [Due: Launch] [From: Phase 5A Part 1] `allow_short` reservation is all-or-nothing per line; support partial reservation + backorder quantity.
- [Due: Launch] [From: Phase 5A Part 1] `rpc_sync_retry` can hit 23505 when an equivalent job was re-queued meanwhile; map it to a friendly "already queued" result.
- [Due: Launch] [From: Phase 5A Part 1] A product soft-deleted while a listing job is in flight skips `listing_deactivate` for that listing; re-check after the in-flight job finishes.
- [Due: Launch] [From: Phase 5A Part 1] `expectedUpdatedAt` is still optional on marketplace listing/connection schemas; make it required like products.
- [Due: Launch] [From: Phase 5A Part 1] SQL `doc_validate_lines` / `doc_check_totals` verify tax arithmetic, not that the rate matches `tax_profiles`; add a server-side rate re-resolution check in the RPCs.
- [Due: Launch] [From: Phase 5A Part 1] Returns / cancellations touching soft-deleted products are refused by the ledger trigger; decide whether to allow compensating movements for deleted SKUs.
- [Due: Launch] [From: Phase 5A Part 1] Marketplace order poll: tune `MARKETPLACE_ORDER_POLL_SECONDS` per channel rate limits and add it to `.env.example`; add per-tenant fairness to `sync_schedule_order_polls`.
- [Due: Launch] [From: Phase 5A] KNOWN BOUNDARY: ingested marketplace invoices have no `invoice_items`/tax regime, so they are omitted from the sales register and GSTR-1; ingest line-level tax before relying on either for marketplace sales.
- [Due: Launch] [From: Phase 5A] GSTR-1 export is not filing-ready: add CDNR netting, INR conversion for foreign-currency documents, keep export supplies out of B2CS, and hide GSTR options from non-India tenants.
- [Due: Launch] [From: Phase 5A] KNOWN BOUNDARY: the PDF renderer prints non-Latin-1 text (Indic, Arabic) as `?` and labels are English-only; embed Unicode fonts and localize document labels.
- [Due: Launch] [From: Phase 5A] Record POS and credit-note cash refunds in the register session, and have credit notes update invoice/order payment status (today `balance_due` can go negative).
- [Due: Launch] [From: Phase 5A] POS: a checkout retried after its session closed shows an error instead of the stored bill; replay by idempotency key before the session check.
- [Due: Launch] [From: Phase 5A] Verify with the product owner: viewer sees invoice amounts, sales_rep/viewer see every B2B credit limit, and a rep's B2B outstanding counts only their own invoices.
- [Due: Launch] [From: Phase 5A] Accounting exports: verify Xero discount columns and QuickBooks credit-note sign against real imports.
- [Due: Launch] [From: Phase 5A] Invoice ZIP export downloads Storage files inside the DB transaction; move downloads outside it, and write an audit row for single PDF downloads too.
- [Due: Launch] [From: Phase 5A] Orders bulk print opens one tab per order (popup blockers); produce a single merged PDF.
- [Due: Launch] [From: Phase 5A] 5A UI polish: table header sorting, B2B and credit-note pagination (credit notes list only the first 25), visible labels for aria-only inputs, field-level errors in 5A forms, formatted rates/quantities, unused `pos.print`/`downloadPdf` message keys, product drawer tab switch discards unsaved edits, and tenant-timezone date formatting in connections-hub/sync-workbench.
- [Due: Launch] [From: Phase 5A] Add a `super_admin`/tenant setting for `tenants.sandbox_mode` (no app code sets it, so Simulate sandbox orders and Fetch marketplace invoices stay hidden; E2E sets it directly), and decide whether live connections need a manual invoice fetch button.
- [Due: Launch] [From: Phase 5A] Local E2E on a 7.9 GB Windows laptop hits `CONNECT_TIMEOUT` when under ~1 GB RAM is free; run phase suites separately and stop unused Supabase containers (analytics, studio, pg_meta, vector).
- [Due: Launch] [From: Phase 5A] Credit hold/limit is enforced when a tax invoice or delivery challan is issued, not on order confirm/ship, so a held B2B account's order can ship without a document; confirm the rule with the product owner or add the check to `rpc_order_transition`.
- [Due: Launch] [From: Phase 5B Part 1] Release stock holds of accepted quotes that are never converted (scheduled job with a per-tenant hold period); today staff release or cancel them by hand.
- [Due: Launch] [From: Phase 5B Part 1] Public quote read/PDF/response limits are per server instance; add a shared or edge limit and trust only the platform's client-IP header.
- [Due: Launch] [From: Phase 5B Part 1] Quote PDF thumbnails support JPEG and 8-bit non-interlaced PNG only; generate JPEG thumbnails at upload so WebP, 16-bit and interlaced images appear too.
- [Due: Launch] [From: Phase 5B Part 1] The `price_lists` feature flag is enforced but no plan sets it (missing = enabled); wire it to plan entitlements.
- [Due: Launch] [From: Phase 5B Part 1] Audit rows for failed logins and denied access written before 5B Part 1 hold their JSON as an encoded string; readers of old rows must accept both forms (rows are immutable).
- [Due: Launch] [From: Phase 5B] Confirm with the product owner: accepted / converted quote links never expire (revocable only), a sales_rep may quote any B2B account and link it to their own lead, and a rep holding a sent link can accept it on the public page (which holds stock).
- [Due: Launch] [From: Phase 5B] KNOWN BOUNDARY: conversion lock ordering (B2B credit, number series, stock) has no two-session deadlock test.
- [Due: Launch] [From: Phase 5B] CRM, deals, price list and quote tables need header sorting, row selection and bulk actions.
- [Due: Launch] [From: Phase 5B] Audit staff quote PDF downloads.
- [Due: Launch] [From: Phase 5B] Quote builder: name the field in validation errors, search leads beyond the first 100, merge a re-scanned SKU into its line, and do not offer reserve-on-accept without a location.
- [Due: Launch] [From: Phase 5B] CRM / portal polish: translated order status and deal stage in Customer 360, checkbox state in column menus, per-line discount / HSN and place of supply on the public page, `aria-pressed` on the accept / request toggles.
- [Due: Phase 7] [From: Phase 5B] Deliver quote accepted / change-requested notifications and overdue CRM follow-ups through `NotificationAdapter`.
- [Due: Launch] [From: Phase 5B] Show the saved total margin and below-floor warning when a manager opens an unedited quote.
- [Due: Launch] [From: Phase 5B] Find the cause of one intermittent Phase 5A E2E failure (desktop Order Hub manual order: no ?orderId= within 60s on a cold server with low RAM; passed on rerun, create response not captured in the trace)
- [Due: Launch] [From: Phase 6 Part 1] KNOWN BOUNDARY: live courier transports and each carrier's native webhook signature / payload are not written; with `COURIER_LIVE_ENABLED=true` and keys present calls answer `not_supported`, and every connection accepts only the signed OmsChannel webhook format. Build and verify each against a real account.
- [Due: Launch] [From: Phase 6 Part 1] Live rate quotes need a leased worker job (courier keys are readable only under a lease), so rate shopping cannot call a live carrier from the request.
- [Due: Launch] [From: Phase 6 Part 1] KNOWN BOUNDARY: live marketplace shipping-label fetch and write-back return `not_supported`; only the sandbox path works.
- [Due: Launch] [From: Phase 6 Part 1] Ingest Amazon's fulfilment channel into `orders.shipping_mode`; until then every Amazon order is treated as marketplace-managed unless a manager marks it self-ship.
- [Due: Launch] [From: Phase 6 Part 1] Ingest the full ship-to address and phone for self-ship marketplace orders.
- [Due: Launch] [From: Phase 6 Part 1] Marketplace-managed shipments do not follow the order's status after handover, so they never reach `delivered` / RTO in `shipments`.
- [Due: Launch] [From: Phase 6 Part 1] Reconcile a live booking that timed out after the carrier accepted it (look it up by shipment reference before retrying).
- [Due: Launch] [From: Phase 6 Part 1] `/track` and courier-webhook limits are per server instance; add a shared or edge limit.
- [Due: Launch] [From: Phase 6 Part 1] Document `COURIER_LIVE_ENABLED`, `APP_PUBLIC_URL` and `COURIER_TRACKING_POLL_SECONDS` with the other environment variables.
- [Due: Launch] [From: Phase 6 Part 1] Confirm with the product owner: warehouse staff see which rate is cheapest but no amounts, and viewers see the COD amount of a shipment.
- [Due: Launch] [From: Phase 6] Manifests list: show aggregate box count / total weight and group by pickup slot (`ManifestDto` carries neither yet).
- [Due: Launch] [From: Phase 6] Add URL pagination to Manifests and the NDR desk beyond the first 50 rows.
- [Due: Launch] [From: Phase 6] Dispatch drawer: pre-fill carton contents with `orderItemId` / quantity so multi-box shipments split items without manual entry (today cartons are weight/size only, contents are sent empty).
- [Due: Launch] [From: Phase 6] Replace the raw ISO text prompt for "Schedule pickup" with a date-time picker in the tenant time zone.
- [Due: Launch] [From: Phase 6] No UI or RPC revokes a public tracking link (`public_tracking_revoked_at` is never set); add a "Disable tracking link" action with an audit row.
- [Due: Launch] [From: Phase 6] Logistics UI polish: drawer `router.push(..., { scroll: false })`; order drawer duplicate "Update status" buttons and plain `<a>` for Ship / track; a bad `orderId` / `shipmentId` replaces the whole page instead of the drawer; `loading.tsx` for manifests / ndr / rto; descriptive empty states instead of a bare "—"; confirm dialog before manifest handover; header sorting, column menu and carrier filter on the shipments table; "Add courier" always opens the first provider.
- [Due: Launch] [From: Phase 6] Logistics i18n polish: courier credential field keys, order channel option labels, kg units, INR fallback and UTC-fixed dates in `courier-connection-drawer.tsx` / `couriers-hub.tsx` still bypass `messages/en.json` or the tenant locale and time zone; replace `window.confirm` / `window.prompt` with accessible dialogs; 44px checkboxes; Sandbox badge should not use `Alert`.
- [Due: Launch] [From: Phase 6] Bulk dispatch uses one hard-coded carton (30 x 25 x 15 cm editable only per run); derive cartons from product dimensions or saved carton presets.
- [Due: Launch] [From: Phase 6] Signed webhooks for a live courier account are rejected while its connection is in `error`; decide whether deliveries should still be recorded so a tracking gap does not follow a bad-credential outage.
- [Due: Launch] [From: Phase 6] Audit hardening: a warehouse user can still record `rto_delivered` on a sandbox / manual shipment with no open NDR case; require manager roles for every return status. Also write stock-affecting `courier_job_finish` outcomes to `audit_logs` (today only `sync_logs`), and mask street-like text in public tracking locations from non-manual sources.
- [Due: Launch] [From: Phase 6] The disconnect message for open courier jobs reads "before deleting"; give disconnect and delete separate texts.
- [Due: Launch] [From: Phase 6] KNOWN BOUNDARY: public `/track` and courier-webhook rate limits are per server instance; the audit coalescing for refused webhooks is per connection per minute (see the shared-limit item above).
- [Due: Launch] [From: Phase 6] Local E2E on the 7.9 GB laptop: Playwright tracing (`trace: "retain-on-failure"` in `playwright.config.ts`) freezes pages when under ~100 MB RAM is free; run Phase 6 with `--trace off` (all 18 cases pass in under 2 minutes) or keep tracing for CI machines only.
- [Due: Launch] [From: Phase 6.5 Part 1] Print `tenants.registered_address` and the support contact in the invoice / quotation seller snapshot (`app.invoice_from_order`, quote PDF); today the address is stored and editable but no document prints it.
- [Due: Launch] [From: Phase 6.5 Part 1] KNOWN BOUNDARY: `tenants_10_base_currency_lock` cannot see an order / invoice / quotation inserted by a concurrent, still-uncommitted transaction; take a shared lock on the tenant row (or a per-tenant advisory lock) in document-creating RPCs before relying on it under concurrency.
- [Due: Launch] [From: Phase 6.5 Part 1] Check production rows against the NOT VALID constraints `tenants_legal_name_length` / `tenants_timezone_format`, then `VALIDATE CONSTRAINT`.
- [Due: Launch] [From: Phase 6.5 Part 1] Confirm with the product owner: CSV import rejects soft-deleted SKUs (no re-create under the same SKU), a blank `warehouse_code` means the earliest-created location, a commit is all-or-nothing, and an existing-SKU row with metadata only warns (`metadata_ignored`).
- [Due: Launch] [From: Phase 6.5 Part 1] Add a per-user rate limit for CSV import preview / commit and a retention rule for `catalog_import_batches`.
- [Due: Launch] [From: Phase 6.5 Part 1] KNOWN BOUNDARY: SQL `app.normalize_category` uses the database ctype for upper / lower; it matches the JS helper for Latin scripts (verified locally), but check non-Latin scripts (Turkish dotted I, Greek final sigma) on the production collation.
- [Due: Launch] [From: Phase 6.6 Part 1] Product list / CSV export compute bundle availability per row with `app.bundle_available_qty` (one call per bundle row); switch to a set-based lateral if list p95 regresses on large catalogs.
- [Due: Launch] [From: Phase 6.6 Part 1] Move `warmPool()` from `tests/integration/phase66.test.mts` into `tests/integration/helpers.mts` and call it before the 5A / 5B concurrency bursts: on Windows the Docker port proxy drops simultaneous cold connects to 54322 (`CONNECT_TIMEOUT`), which makes those suites flaky locally.
- [Due: Launch] [From: Phase 6.6 Part 1] KNOWN BOUNDARY: lock-order deadlock safety is tested with 6 concurrent opposite-recipe combo POS checkouts in one warehouse; mixed cross-warehouse transfers + combo orders in parallel have no two-session test.
- [Due: Launch] [From: Phase 6.6] Inventory "Virtual combos" panel shows only the 25 most recently updated combos with no "showing N of total" cue and ignores the search / warehouse filters; add pagination and a unified stock export that includes combo availability.
- [Due: Launch] [From: Phase 6.6] Manual `components/inventory/return-sheet.tsx` has only a text hint for combo SKUs; build component-aware manual returns (RTO receiving is already component-aware).
- [Due: Launch] [From: Phase 6.6] `SkuCombobox` applies `excludeBundles` after the 20-row server limit; pass it to `searchProductsAction` so component pickers are not starved of simple SKUs.
- [Due: Launch] [From: Phase 6.6] RTO desk polish: Enter in quantity inputs is blocked (no keyboard submit), disable Receive when every quantity is zero and close-short is off, localize `shipped` / `remaining` numbers, remove unused `rtoMixedGradingBlocked`, replace the `exhaustive-deps` disable with a pure helper, and tell the user when a mode toggle discards typed quantities.
- [Due: Launch] [From: Phase 6.6] Migration hardening: sort CSV stock-ins by `::uuid` (not text) to match ledger lock order; scope the deferred `inventory_push` flush entries to `app.current_tenant_id()`; raise `OM022` when a bundle order line has zero snapshot rows; `VALIDATE CONSTRAINT product_bundle_items_qty_whole` after checking production rows.
- [Due: Launch] [From: Phase 6.6] KNOWN BOUNDARY: `app.quote_reserve` still reads the live recipe, so a recipe edited between quote accept and convert can differ from the order snapshot (convert releases then re-reserves from the snapshot, so nothing leaks).
- [Due: Launch] [From: Phase 6.6] Order-detail "Includes:" line and the combos panel table need `tabular-nums` / shared `Table`, and the panel should receive a slim `{id, sku, name, available}` DTO instead of full `ProductDTO`.
- [Due: Launch] [From: Phase 6.6] Local E2E: running phase4 + phase5a + phase5b in one invocation hit a one-off cold-load failure (phase5b mobile "price list" test); passes in isolation, same class as the existing low-RAM flake.
