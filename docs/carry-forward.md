# Carry-Forward Backlog

> **Agent lifecycle rules**
> - **Phase start:** Read this file and treat any item tagged for the current phase (or earlier) as in-scope.
> - **Phase complete:** Delete each line that you actually implemented and verified with passing checks. Never delete an unfinished item.
> - **New deferrals:** Append every new non-blocking follow-up, `KNOWN BOUNDARY`, or "later phase" item as a single line under the right heading before declaring a phase complete.

## Before / During Phase 5B (CRM & Quotations)

## Before / During Phase 7 (Live Alerts)
- [Due: Launch] [From: Phase 7] KNOWN BOUNDARY: live email (SMTP) and Web Push (VAPID JWT + aes128gcm payload) transports return `not_supported`; add them (vetted packages or a node:crypto implementation) before enabling those channels live. Sandbox covers both.
- [Due: Launch] [From: Phase 7] Amazon `BuyerRequestedChange` is alerted as `order.cancelled` (`kind: buyer_cancel_request` is not stored); decide on a dedicated `order.cancel_requested` event type and copy. (Until then a buyer cancel request shares the `order.cancelled` dedupe key, so the later real cancellation raises no second alert.)
- [Due: Launch] [From: Phase 7] KNOWN BOUNDARY: order alerts created by a member outside the event's roles (e.g. a sales rep) are not surge-batched, so managers also get one external message per such order; fan out to that member individually while still batching everyone else.
- [Due: Launch] [From: Phase 7] KNOWN BOUNDARY: marking a surge summary read can still wait on (in a narrow case deadlock with) a concurrent order / stock write through the receipt's foreign key to `notifications`; if seen in logs, retry the mark-read action on `40P01`.
- [Due: Launch] [From: Phase 7] Verify alert phone numbers (OTP) before enabling live SMS / WhatsApp; today any member can enter any E.164 number.
- [Due: Launch] [From: Phase 7] An alert that commits out of `seq` order while a tab is disconnected appears in the feed but is not toasted after reconnect.
- [Due: Launch] [From: Phase 7] Alert titles are composed in English inside SQL; localize from the structured payload.
- [Due: Launch] [From: Phase 7] Alerts UI polish: delivery-log sorting / filtering / pagination, sticky first column on the preference and rule tables at 390px, `fieldset`/`legend` in the rule drawer, pause toast timeout on hover/focus, let sales reps mute their own quote alerts, translated `loading.tsx` label.
- [Due: Launch] [From: Phase 7] `lib/notifications/{surge,dedupe,quiet-hours}.ts` mirror the SQL but only unit tests import them; delete them or add a parity test against the database functions.
- [Due: Launch] [From: Phase 7 Part 1] Verify Flipkart Order Notification signing (`X-Flipkart-Signature`, HMAC-SHA256 hex/base64) and payload fields (`eventType`, `attributes.orderId` / `orderItems[].orderId`) against the live Seller API v3 docs (`lib/notifications/marketplace-events.ts`).
- [Due: Launch] [From: Phase 7 Part 1] Deploy the Amazon SQS relay that POSTs `ORDER_CHANGE` batches to `/api/webhooks/amazon/order-change` with `MARKETPLACE_RELAY_SECRET`, create the SP-API destination + subscription per connection, and confirm `channel_connections.external_account_ref` holds the SellerId used for routing.
- [Due: Launch] [From: Phase 7 Part 1] Schedule `POST /api/notifications/worker` every minute (`Bearer $SYNC_WORKER_SECRET`); quiet-hours, surge-summary and retry sends only go out when it runs.
- [Due: Launch] [From: Phase 7 Part 1] SSE per-user stream cap (4) is per server instance and the stream lives 15 min; move the cap to shared storage for multi-instance deploys and set the host's max function duration to at least the stream lifetime (or lower `MAX_LIFETIME_MS`).
- [Due: Launch] [From: Phase 7 Part 1] Retention / partitioning for `notifications`, `notification_reads`, `notification_outbox`, `notification_delivery_logs` and `marketplace_webhook_events`; add per-tenant fairness to `app.notify_claim_jobs`.

## Before / During Phase 8 (Procurement, Reconciliation & `/admin`)

## Before Public Launch / Multi-Instance Deploy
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
- [Due: Launch] [From: Phase 4 Part 1] Schedule the cron that calls `POST /api/sync/worker`.
- [Due: Launch] [From: Phase 4 Part 3] KNOWN BOUNDARY: client-bundle secret scan of `.next/static` was not run (reading `.next/**` is denied in this environment); only the source boundary was checked (no `NEXT_PUBLIC_` secrets, `server-only` on credential/worker/DB modules). Run `grep` for env names / `aes-256-gcm` in the built client chunks in CI.
- [Due: Launch] [From: Phase 4 Part 3] Live adapters: make `createListing` idempotent by `externalSku` (a job retried after a lost lease must not create a second listing).
- [Due: Launch] [From: Phase 4 Part 3] Allow tenant hard-delete/purge past the `sync_logs` immutability trigger; reject `external_sku` changes while a non-draft listing exists; store the idempotency key on coalesced manual `inventory_push` so double-clicks write one audit row.
- [Due: Launch] [From: Phase 4 Part 3] Write `audit_logs` via a definer function for worker-driven state changes (listing live, connection error).
- [Due: Launch] [From: Phase 4 Part 3] Marketplace UI polish: label/`htmlFor` + unique ids in the wizard fields, wizard action buttons in a sticky footer (390px), replace `window.confirm` in the connection drawer with accessible dialogs, i18n keys for credential/attribute field names, job/log status and column menu labels, `scroll: false` on drawer navigation, read-only notice in the drawer for viewers, per-row retry spinner.
- [Due: Launch] [From: Phase 4 Part 3] Sync pill: count only channels in "N channels need attention", pass `locale` to `formatRelative`, show a stale indicator when polling fails; listings table: header sort toggles with `aria-sort`, controlled/keyed filter inputs, clear selection after bulk actions.
- [Due: Launch] [From: Phase 4 Part 3] Make listing save + SKU-mapping save one server action (two-step save can half-apply) and clear stale success banners on error.
- [Due: Launch] [From: Phase 4 Part 3] Local Docker/Windows `CONNECT_TIMEOUT` and Auth request timeouts still make the 8-way concurrency integration tests (catalog oversell, quota) flaky when run back to back; rerun in isolation passes.
- [Due: Launch] [From: Phase 5A Part 1] KNOWN BOUNDARY: live `fetchOrders` / `updateFulfillment` / `fetchCreditNotes` transports (Amazon SP-API Orders/Finances, Flipkart v3 shipments) return `not_supported`; only Flipkart `fetchInvoices` is wired (behind `MARKETPLACE_LIVE_ENABLED`). Sandbox covers every path.
- [Due: Launch] [From: Phase 5A Part 1] Verify Flipkart v3 invoice response fields (`parseFlipkartInvoices` in `adapters/marketplace/live/flipkart.ts`) against live sandbox docs.
- [Due: Launch] [From: Phase 5A Part 1] ZATCA (KSA) QR is emitted as the TLV/base64 text payload on the PDF; render it as a QR image before selling to Saudi tenants.
- [Due: Launch] [From: Phase 5A Part 1] Verify Tally / Zoho Books / Xero / QuickBooks column layouts against each tool's current import template (`lib/exports/accounting.ts`).
- [Due: Launch] [From: Phase 5A Part 1] `allow_short` reservation is all-or-nothing per line; support partial reservation + backorder quantity.
- [Due: Launch] [From: Phase 5A Part 1] `rpc_sync_retry` can hit 23505 when an equivalent job was re-queued meanwhile; map it to a friendly "already queued" result.
- [Due: Launch] [From: Phase 5A Part 1] A product soft-deleted while a listing job is in flight skips `listing_deactivate` for that listing; re-check after the in-flight job finishes.
- [Due: Launch] [From: Phase 5A Part 1] `expectedUpdatedAt` is still optional on marketplace listing/connection schemas; make it required like products.
- [Due: Launch] [From: Phase 5A Part 1] SQL `doc_validate_lines` / `doc_check_totals` verify tax arithmetic, not that the rate matches `tax_profiles`. Since migration 028 fallback and override lines are checked; add the same rate check in `app.doc_tax_lines` for lines taxed with the product's own code or without one.
- [Due: Launch] [From: Phase 5A Part 1] Returns / cancellations touching soft-deleted products are refused by the ledger trigger; decide whether to allow compensating movements for deleted SKUs.
- [Due: Launch] [From: Phase 5A Part 1] Marketplace order poll: tune `MARKETPLACE_ORDER_POLL_SECONDS` per channel rate limits; add per-tenant fairness to `sync_schedule_order_polls`.
- [Due: Launch] [From: Phase 5A] KNOWN BOUNDARY: ingested marketplace invoices have no `invoice_items`/tax regime, so they are omitted from the sales register and GSTR-1; ingest line-level tax before relying on either for marketplace sales.
- [Due: Launch] [From: Phase 5A] KNOWN BOUNDARY: the PDF renderer prints non-Latin-1 text (Indic, Arabic) as `?` and labels are English-only; embed Unicode fonts and localize document labels.
- [Due: Launch] [From: Phase 5A] Accounting exports: verify Xero discount columns and QuickBooks credit-note sign against real imports.
- [Due: Launch] [From: Pre-launch A] A credit note can only record a cash refund from a register, at the moment it is issued. Record later and non-cash refunds (UPI, card, bank), which today only show as "Owed to buyer" on the invoice.
- [Due: Launch] [From: Pre-launch A] GSTR-1: export invoices are kept out of B2CS but have no EXP (table 6A) sheet yet, so they show only in the HSN summary and the sales register; add it with port code / shipping bill fields. Also split the HSN summary into the B2B and B2C tabs the portal now asks for, and move nil-rated / exempt sales out of B2CS into table 8.
- [Due: Launch] [From: Pre-launch A] `deleteListingAction` does not check for a running job, and `deleteSkuMappingAction` misses a queued job claimed between its check and the delete: the marketplace is updated but the result is lost. Lock or cancel the listing's queued jobs in a definer RPC for both.
- [Due: Launch] [From: Pre-launch A] `courier_job_finish` and `sync_retry_apply` still lock the job before its connection, the reverse of a disconnect: a disconnect or retry at the same moment can hit a deadlock (one side rolls back, a retry works). Use the connection-first order of `sync_job_finish`.
- [Due: Launch] [From: Pre-launch A] Create the production Supabase project on PostgreSQL 17: migration 027 uses `ALTER COLUMN ... SET EXPRESSION`, which 15 and 16 reject.
- [Due: Launch] [From: Pre-launch A] The invoice PDF ZIP cuts its date range in the database time zone, the CSV exports in the workspace time zone; use the workspace time zone in `loadZipCandidates` too.
- [Due: Launch] [From: Phase 5A] Orders bulk print opens one tab per order (popup blockers); produce a single merged PDF.
- [Due: Launch] [From: Phase 5A] 5A UI polish: table header sorting, B2B and credit-note pagination (credit notes list only the first 25), visible labels for aria-only inputs, field-level errors in 5A forms, formatted rates/quantities, unused `pos.print`/`downloadPdf` message keys, and tenant-timezone date formatting in connections-hub/sync-workbench.
- [Due: Launch] [From: Phase 5A] Decide whether live connections need a manual invoice fetch button.
- [Due: Launch] [From: Phase 5A] Local E2E on a 7.9 GB Windows laptop hits `CONNECT_TIMEOUT` when under ~1 GB RAM is free; run phase suites separately and stop unused Supabase containers (analytics, studio, pg_meta, vector).
- [Due: Launch] [From: Phase 5B Part 1] Release stock holds of accepted quotes that are never converted (scheduled job with a per-tenant hold period); today staff release or cancel them by hand.
- [Due: Launch] [From: Phase 5B Part 1] Public quote read/PDF/response limits are per server instance; add a shared or edge limit and trust only the platform's client-IP header.
- [Due: Launch] [From: Phase 5B Part 1] Quote PDF thumbnails support JPEG and 8-bit non-interlaced PNG only; generate JPEG thumbnails at upload so WebP, 16-bit and interlaced images appear too.
- [Due: Launch] [From: Phase 5B Part 1] The `price_lists` feature flag is enforced but no plan sets it (missing = enabled); wire it to plan entitlements.
- [Due: Launch] [From: Phase 5B Part 1] Audit rows for failed logins and denied access written before 5B Part 1 hold their JSON as an encoded string; readers of old rows must accept both forms (rows are immutable).
- [Due: Launch] [From: Phase 5B] KNOWN BOUNDARY: conversion lock ordering (B2B credit, number series, stock) has no two-session deadlock test.
- [Due: Launch] [From: Phase 5B] CRM, deals, price list and quote tables need header sorting, row selection and bulk actions.
- [Due: Launch] [From: Phase 5B] Audit staff quote PDF downloads.
- [Due: Launch] [From: Phase 5B] Quote builder: name the field in validation errors, search leads beyond the first 100, merge a re-scanned SKU into its line, and do not offer reserve-on-accept without a location.
- [Due: Launch] [From: Phase 5B] CRM / portal polish: translated order status and deal stage in Customer 360, checkbox state in column menus, per-line discount / HSN and place of supply on the public page, `aria-pressed` on the accept / request toggles.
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
- [Due: Launch] [From: Phase 6] Manifests list: show aggregate box count / total weight and group by pickup slot (`ManifestDto` carries neither yet).
- [Due: Launch] [From: Phase 6] Add URL pagination to Manifests and the NDR desk beyond the first 50 rows.
- [Due: Launch] [From: Phase 6] Dispatch drawer: pre-fill carton contents with `orderItemId` / quantity so multi-box shipments split items without manual entry (today cartons are weight/size only, contents are sent empty).
- [Due: Launch] [From: Phase 6] Replace the raw ISO text prompt for "Schedule pickup" with a date-time picker in the tenant time zone.
- [Due: Launch] [From: Phase 6] Logistics UI polish: drawer `router.push(..., { scroll: false })`; order drawer duplicate "Update status" buttons and plain `<a>` for Ship / track; a bad `orderId` / `shipmentId` replaces the whole page instead of the drawer; `loading.tsx` for manifests / ndr / rto; descriptive empty states instead of a bare "—"; confirm dialog before manifest handover; header sorting, column menu and carrier filter on the shipments table; "Add courier" always opens the first provider.
- [Due: Launch] [From: Phase 6] Logistics i18n polish: courier credential field keys, order channel option labels, kg units, INR fallback and UTC-fixed dates in `courier-connection-drawer.tsx` / `couriers-hub.tsx` still bypass `messages/en.json` or the tenant locale and time zone; replace `window.confirm` / `window.prompt` with accessible dialogs; 44px checkboxes; Sandbox badge should not use `Alert`.
- [Due: Launch] [From: Phase 6] Bulk dispatch uses one hard-coded carton (30 x 25 x 15 cm editable only per run); derive cartons from product dimensions or saved carton presets.
- [Due: Launch] [From: Phase 6] Signed webhooks for a live courier account are rejected while its connection is in `error`; decide whether deliveries should still be recorded so a tracking gap does not follow a bad-credential outage.
- [Due: Launch] [From: Phase 6] Write stock-affecting `courier_job_finish` outcomes to `audit_logs` (today only `sync_logs`).
- [Due: Launch] [From: Phase 6] The disconnect message for open courier jobs reads "before deleting"; give disconnect and delete separate texts.
- [Due: Launch] [From: Phase 6] KNOWN BOUNDARY: public `/track` and courier-webhook rate limits are per server instance; the audit coalescing for refused webhooks is per connection per minute (see the shared-limit item above).
- [Due: Launch] [From: Phase 6] Local E2E on the 7.9 GB laptop: Playwright tracing (`trace: "retain-on-failure"` in `playwright.config.ts`) freezes pages when under ~100 MB RAM is free; run Phase 6 with `--trace off` (all 18 cases pass in under 2 minutes) or keep tracing for CI machines only.
- [Due: Launch] [From: Phase 6.5 Part 1] Check production rows against the NOT VALID constraints `tenants_legal_name_length` / `tenants_timezone_format`, then `VALIDATE CONSTRAINT`.
- [Due: Launch] [From: Phase 6.5 Part 1] Add a per-user rate limit for CSV import preview / commit and a retention rule for `catalog_import_batches`.
- [Due: Launch] [From: Phase 6.5 Part 1] KNOWN BOUNDARY: SQL `app.normalize_category` uses the database ctype for upper / lower; it matches the JS helper for Latin scripts (verified locally), but check non-Latin scripts (Turkish dotted I, Greek final sigma) on the production collation.
- [Due: Launch] [From: Phase 6.6 Part 1] Product list / CSV export compute bundle availability per row with `app.bundle_available_qty` (one call per bundle row); switch to a set-based lateral if list p95 regresses on large catalogs.
- [Due: Launch] [From: Phase 6.6 Part 1] Move `warmPool()` from `tests/integration/phase66.test.mts` into `tests/integration/helpers.mts` and call it before the 5A / 5B concurrency bursts: on Windows the Docker port proxy drops simultaneous cold connects to 54322 (`CONNECT_TIMEOUT`), which makes those suites flaky locally.
- [Due: Launch] [From: Phase 6.6 Part 1] KNOWN BOUNDARY: lock-order deadlock safety is tested with 6 concurrent opposite-recipe combo POS checkouts in one warehouse; mixed cross-warehouse transfers + combo orders in parallel have no two-session test.
- [Due: Launch] [From: Phase 6.6] Inventory "Virtual combos" panel shows only the 25 most recently updated combos with no "showing N of total" cue and ignores the search / warehouse filters; add pagination and a unified stock export that includes combo availability.
- [Due: Launch] [From: Phase 6.6] Manual `components/inventory/return-sheet.tsx` has only a text hint for combo SKUs; build component-aware manual returns (RTO receiving is already component-aware).
- [Due: Launch] [From: Phase 6.6] `SkuCombobox` applies `excludeBundles` after the 20-row server limit; pass it to `searchProductsAction` so component pickers are not starved of simple SKUs.
- [Due: Launch] [From: Phase 6.6] RTO desk polish: Enter in quantity inputs is blocked (no keyboard submit), disable Receive when every quantity is zero and close-short is off, localize `shipped` / `remaining` numbers, remove unused `rtoMixedGradingBlocked`, replace the `exhaustive-deps` disable with a pure helper, and tell the user when a mode toggle discards typed quantities.
- [Due: Launch] [From: Phase 6.6] `VALIDATE CONSTRAINT product_bundle_items_qty_whole` after checking production rows.
- [Due: Launch] [From: Phase 6.6] KNOWN BOUNDARY: `app.quote_reserve` still reads the live recipe, so a recipe edited between quote accept and convert can differ from the order snapshot (convert releases then re-reserves from the snapshot, so nothing leaks).
- [Due: Launch] [From: Phase 6.6] Order-detail "Includes:" line and the combos panel table need `tabular-nums` / shared `Table`, and the panel should receive a slim `{id, sku, name, available}` DTO instead of full `ProductDTO`.
- [Due: Launch] [From: Phase 6.6] Local E2E: running phase4 + phase5a + phase5b in one invocation hit a one-off cold-load failure (phase5b mobile "price list" test); passes in isolation, same class as the existing low-RAM flake.
- [Due: Launch] [From: Phase 8 Part 1] KNOWN BOUNDARY: an admin plan change on a live Razorpay / Stripe subscription changes the plan here only (`billingSyncRequired: true`); the gateway subscription must be changed by hand until the live BillingAdapter exists.
- [Due: Launch] [From: Phase 8 Part 1] KNOWN BOUNDARY: settlement and carrier-bill data comes from CSV, manual entry or the sandbox generators; build live Amazon Finances / Flipkart settlement and courier billing imports.
- [Due: Launch] [From: Phase 8 Part 1] Settlement CSV uses our own column names; add column mapping presets for the Amazon, Flipkart and Shopify export files.
- [Due: Launch] [From: Phase 8 Part 1] `feature_flags` can be switched per workspace or platform-wide in `/admin`, but only features that already check a flag react; add checks as features become switchable.
- [Due: Launch] [From: Phase 8 Part 1] Require a second factor (AAL2) for `/admin` mutations and support sessions.
- [Due: Launch] [From: Phase 8 Part 1] MRR counts list prices of active Razorpay / Stripe subscriptions; include discounts, annual billing and currency conversion once live billing data exists.

## From Phase 8
- [Due: Launch] [From: Phase 8] Suppliers list: add a per-supplier open AP (balance due) aggregate column.
- [Due: Launch] [From: Phase 8] `recordFreightBillAction` has no UI; add a manual carrier-bill entry form (today bills arrive by CSV or the sandbox simulator).
- [Due: Launch] [From: Phase 8] `/admin`: list support sessions and end one from another device (`listImpersonationSessions` has no screen), and add per-workspace feature-flag overrides to the flags page.
- [Due: Launch] [From: Phase 8] Add a supplier-to-product link editor (the single-supplier risk check only sees links written through the API), and search / paginate the PO supplier picker beyond 100.
- [Due: Launch] [From: Phase 8] A suspended user cannot see pending invitations to other workspaces (the suspended notice replaces onboarding).
- [Due: Launch] [From: Phase 8] Procurement / reconciliation polish: confirm before deleting a draft PO, warn that Send ignores unsaved edits, show the freight credit for every resolution that records one, 44px targets and `inputMode` on remaining fields, empty states, drawer padding / scroll consistency.
- [Due: Launch] [From: Phase 8] i18n: localize MRR / ARR / kg labels and the "from the API" copy in Phase 8 screens, and stop sending staff-only `admin` messages to public pages.
- [Due: Launch] [From: Phase 8] The freight drawer shows the provider code when a shipment has no carrier name.
- [Due: Launch] [From: Phase 8] The support-session tab reloads at expiry without warning (unsaved input is lost, and a badly fast client clock reloads every 30s); show a "session ends soon" notice.
- [Due: Launch] [From: Phase 8] CSV rejection messages for whole-row errors read "Row 2, row: ..."; drop the field name when it is `row`.

## From Phase 9
- [Due: Launch] [From: Phase 9 Part 1] KNOWN BOUNDARY: live Anthropic, Gemini and OpenAI calls are tested only against stubbed responses; run each task once with real keys (structured output, refusal fallback, PDF bills, retention error) before setting `AI_LIVE_ENABLED=true`.
- [Due: Launch] [From: Phase 9 Part 1] Production setup: set the `ai_login` password and `AI_READONLY_DATABASE_URL`, and check the Anthropic organisation has 30-day retention (`claude-opus-5-6` needs it).
- [Due: Launch] [From: Phase 9 Part 1] Live AI sends SKU, customer and quote names from query results to the chosen provider; name it in the privacy policy / DPA and add a per-workspace opt-out.
- [Due: Launch] [From: Phase 9 Part 1] AI wording is English only; pass the user's locale to the prompts and the computed texts.
- [Due: Launch] [From: Phase 9 Part 1] Scheduled digests are daily and computed only; add a weekly schedule and per-workspace opt-in for AI wording if merchants want it.
- [Due: Launch] [From: Dependency upgrade] `npm audit` still lists 4 moderate, dev-only findings (`drizzle-kit` -> `@esbuild-kit/*` -> `esbuild` <=0.24.2, dev-server only, never deployed); no stable `drizzle-kit` drops that chain yet, so recheck on its next release.
- [Due: Launch] [From: Dependency upgrade] Rename `middleware.ts` to `proxy.ts`: Next 16 still runs it but prints a deprecation notice. The proxy runs on Node.js instead of Edge, so re-test session refresh and redirects.
- [Due: Launch] [From: Dependency upgrade] Fix the 43 React Compiler lint warnings from `eslint-config-next` 16 (`set-state-in-effect`, `error-boundaries`, `purity`, `preserve-manual-memoization`), then remove the `warn` overrides in `eslint.config.mjs`.
- [Due: Launch] [From: Dependency upgrade] In one 208-test Playwright run on Next 16 with under 200 MB free RAM, 4 tests stalled or timed out (2 on page load / sign-in for 60-90 s); all passed on rerun and the cause was not found. Repeat the full suite on a machine with more memory and investigate if it recurs.
- [Due: Launch] [From: Phase 9 Part 1] The older integration suites do not call `wakeDatabase` before warming their pools, so they can still fail with CONNECT_TIMEOUT on Windows Docker when memory is short.
- [Due: Launch] [From: Phase 9] Listings have no fields for the AI bullets, description and search terms, so the wizard only offers to copy them; store them with the listing draft and send them on publish.
- [Due: Launch] [From: Phase 9] A forecast, listing draft or bill scan whose reply is lost is charged but cannot be shown again by its request key (only Copilot answers replay; a forecast is still in "Past forecasts"). Add a re-fetch by request key.
- [Due: Launch] [From: Phase 9] `textIssue` (why the AI wording is missing) is shown once and not stored; save it with digests and forecasts, and add it to Copilot answers, which only say "Computed".
- [Due: Launch] [From: Phase 9] Live AI calls run inside the request and share one 45 s budget (`AI_REQUEST_BUDGET_MS`), so a large bill or forecast can end as a refunded timeout; move long calls to background jobs.
- [Due: Launch] [From: Phase 9] Listing compliance messages in `adapters/marketplace/compliance.ts` are fixed English text; add `marketplace.issues.*` message keys and translate them by code.
- [Due: Launch] [From: Phase 9] Prefill the listing wizard from an existing unpublished listing, or warn before replacing it; publishing over an existing draft shows only "Queued".
- [Due: Launch] [From: Phase 9] In `components/procurement/po-drawer.tsx`, clear the old success notice before the local form checks too.
- [Due: Launch] [From: Phase 9] Status labels are looked up with a type cast, so a missing message key is found only on screen; add a unit test that checks every status list against `messages/en.json`.
- [Due: Launch] [From: Phase 9] Split `components/procurement/po-drawer.tsx` (form, bill scan, payments, transitions) into smaller components.
- [Due: Launch] [From: Tax & listings Step 1] KNOWN BOUNDARY: Settings -> Tax rates edits only the default rate for US, Canada and custom regimes; add editors for `rates_by_region`, `components_by_region` and `groups` before onboarding those tenants.
- [Due: Launch] [From: Tax & listings Step 2] SQL `app.redact_audit_json` stores every nested or top-level null as `{}`, so audit rows show `{}` where a field was empty (all actions, since migration 014); return JSON null instead in the next migration.
- [Due: Launch] [From: Tax & listings Step 2] Bulk "Set tax code" writes one audit row for the whole batch, so a product's own History tab does not list it; let the History query also match product ids inside the batch row.
- [Due: Launch] [From: Tax & listings Step 2] The unknown-tax-code banner scans the tenant's live products on each full shell render; add a partial index on `products (tenant_id, lower(btrim(tax_code))) WHERE deleted_at IS NULL AND tax_code IS NOT NULL` in the next migration.
- [Due: Launch] [From: Tax & listings Step 2] When an image upload fails right after a product is created, the drawer reopens without the queued file, so "retry the image uploads below" has nothing to retry; keep the queue or change the message.
- [Due: Launch] [From: Tax & listings Step 3] The wholesale account drawer (`components/b2b/account-drawer.tsx`) creates orders without a price preview, so its lines show no tax code, rate or fallback warning before saving (the note is saved and shows on the order); add the preview and `LineTax` there.
