# Phase 1 — Schema, RLS & App Router Architecture

## Goal
Deliver the complete multi-tenant PostgreSQL schema, RLS policies, read-only analytics role/views, and a clean Next.js App Router folder skeleton—no feature UI beyond structure.

## Scope & Dependencies
- Follow `AGENTS.md` and `docs/Omnichannel-ERP-SaaS-Master-Prompt.md` Section 3 & Phase 1 only.
- **Build ONLY this phase.** Do not scaffold auth flows, marketplace adapters, or module pages from later phases.
- **Prerequisites:** None (repository bootstrap complete).

## Deliverables
### PostgreSQL schema + RLS (every operational table: `tenant_id` NOT NULL, composite indexes leading with `tenant_id`, soft-delete columns where required)
- **SaaS Core:** `tenants`, `users`, `tenant_memberships`, `plans`, `subscriptions`, `usage_counters`, `tax_profiles`, `exchange_rates`, `feature_flags`, `audit_logs`
- **ERP / Inventory / Orders / Invoicing:** `products`, `warehouses`, `stock_ledger`, `channel_connections`, `sku_mappings`, `sync_logs`, `orders`, `b2b_accounts`, `invoices`, `invoice_items`, `credit_notes`, `payments`, `invoice_number_series`, `suppliers`, `purchase_orders`
- **CRM / Price Lists / Quotations:** `crm_leads`, `crm_contacts`, `crm_deals`, `crm_activities`, `price_lists`, `price_list_items`, `quotations`, `quotation_items`, `quotation_revisions`
- **Logistics:** `courier_connections`, `shipping_rules`, `shipments`, `shipment_boxes`, `tracking_events`, `ndr_cases`, `pickup_manifests`, `freight_reconciliation`
- **Alerting:** `notification_rules`, `user_notification_preferences`, `notifications`, `notification_delivery_logs`
- **AI:** `ai_conversations`, `ai_messages`, `ai_insights_digests`, `ai_forecast_runs`, `ai_credit_balances`, `ai_usage_logs`
- **Read-only role + views:** dedicated DB role; `v_sku_profitability`, `v_channel_rto_metrics`, `v_inventory_velocity`, `v_b2b_receivables_aging`, `v_freight_variances`, `v_crm_quote_funnel` (tenant-scoped definitions)
### Next.js App Router layout (TypeScript strict, Zod-ready, i18n-ready placeholders)
- `app/` routes grouped for `(auth)`, `(dashboard)`, `admin`, public `track` / `quote` shells (no business logic yet)
- `lib/db`, `lib/auth` stubs, `types/`, `components/ui` placeholder, adapter interfaces folder (`adapters/marketplace`, `courier`, `billing`, `notification`, `ai`) as **types only**

## Security & UI Guardrails
- RLS enabled on every operational table; policies derive tenant from session membership, never from client input.
- `stock_ledger` immutable (no UPDATE/DELETE policies); money fields `NUMERIC(14,4)` or minor integers.
- Encrypt credential columns at schema/design level (`channel_connections`, `courier_connections`).
- No secrets in client bundles; public route folders must not export cost/margin types to `"use client"` trees.

## Verification & Exit Criteria
- [ ] Migrations apply cleanly on empty DB; RLS smoke tests per tenant role documented or scripted
- [ ] All table groups above exist with indexes and FKs
- [ ] Read-only role can SELECT only allowlisted views
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Invoke **rls-security-auditor** on SQL/migration and auth stub files
- [ ] Invoke **erp-ui-reviewer** on any layout/shell TSX created this phase