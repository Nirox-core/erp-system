# Phase 1 — Supabase Schema, RLS & App Router Architecture

## Goal
Deliver the complete multi-tenant **Supabase** PostgreSQL schema (Mumbai `ap-south-1` target), RLS policies, read-only AI analytics role, Storage bucket design, and a clean Next.js App Router folder skeleton—no feature UI or production Server Actions beyond structure stubs.

## Scope & Dependencies
- Follow `AGENTS.md` and `docs/Omnichannel-ERP-SaaS-Master-Prompt.md` Section 3 & Phase 1 only.
- **Build ONLY this phase.** Do not scaffold auth flows, marketplace adapters, Drizzle-heavy app logic, or module pages from later phases.
- **Prerequisites:** Repository bootstrap complete.

## Deliverables

### Supabase project layout
- **`supabase/migrations/`** — Versioned SQL (compatible with `supabase start` / `supabase db reset` locally)
- **`supabase/seed.sql`** — Tenant #1 (`Founder/Internal` unlimited) + Sandbox Mode baseline rows (plans, sample tenant flags—not full module data)
- **`supabase/config.toml`** (or CLI-generated equivalent) documenting **`ap-south-1`** as production region target for Tenant #1

### PostgreSQL schema + RLS
Every operational table: `tenant_id` NOT NULL, composite indexes leading with `tenant_id`, soft-delete columns where required; RLS enabled on all operational tables.

- **SaaS Core:** `tenants`, `users` (FK to `auth.users`), `tenant_memberships`, `plans`, `subscriptions`, `usage_counters`, `tax_profiles`, `exchange_rates`, `feature_flags`, `audit_logs`
- **ERP / Inventory / Orders / Invoicing:** `products`, `warehouses`, `stock_ledger`, `channel_connections`, `sku_mappings`, `sync_logs`, `orders`, `b2b_accounts`, `invoices`, `invoice_items`, `credit_notes`, `payments`, `invoice_number_series`, `suppliers`, `purchase_orders`
- **CRM / Price Lists / Quotations:** `crm_leads`, `crm_contacts`, `crm_deals`, `crm_activities`, `price_lists`, `price_list_items`, `quotations`, `quotation_items`, `quotation_revisions`
- **Logistics:** `courier_connections`, `shipping_rules`, `shipments`, `shipment_boxes`, `tracking_events`, `ndr_cases`, `pickup_manifests`, `freight_reconciliation`
- **Alerting:** `notification_rules`, `user_notification_preferences`, `notifications`, `notification_delivery_logs`
- **AI:** `ai_conversations`, `ai_messages`, `ai_insights_digests`, `ai_forecast_runs`, `ai_credit_balances`, `ai_usage_logs`

### RLS & session helpers (migrations)
- SQL functions/helpers to set transaction-scoped **`app.current_tenant_id`** (and role where needed) from server-verified membership—policies must **not** trust client-supplied tenant IDs.
- **`auth.users` → `public.users` → `tenant_memberships`** linkage documented in migration comments or companion migration.

### Read-only AI role (Phase 1 migrations — mandatory)
- Create dedicated PostgreSQL role (e.g. `ai_readonly`) with **no** write privileges on base tables.
- **Grants SELECT only** on these six allowlisted analytics views (tenant-scoped definitions):
  - `v_sku_profitability`, `v_channel_rto_metrics`, `v_inventory_velocity`, `v_b2b_receivables_aging`, `v_freight_variances`, `v_crm_quote_funnel`
- Role must remain subject to `tenant_id` RLS on those views (via `app.current_tenant_id` or equivalent policy pattern).

### Atomic transaction hooks (schema/RPC only)
- Stub or implement PostgreSQL RPC/SQL functions (invoked later from Server Actions) for:
  - `stock_ledger` mutations with `SELECT ... FOR UPDATE`
  - POS checkout (future Phase 5A)
  - Idempotent Quote → Order/Invoice conversion (future Phase 5B)
- Document that **Drizzle ORM** (server-side pool) will call these RPCs or run equivalent transactional SQL—never from the browser.

### Supabase Storage (policies in migrations or storage SQL)
- Private buckets for: product images, marketplace invoices, quotation PDFs, shipping labels.
- RLS/storage policies tenant-scoped; **signed URLs** issued only from Route Handlers / Server Actions.

### Next.js App Router layout (TypeScript strict, Zod-ready, i18n-ready placeholders)
- `app/` routes grouped for `(auth)`, `(dashboard)`, `admin`, public `track` / `quote` shells (no business logic yet)
- `lib/db` — Drizzle + server Postgres pool stub (service role / pooler URL server-only); **no** Supabase client in `"use client"` trees for operational CRUD
- `lib/auth` — Supabase Auth server helper stubs
- `types/`, `components/ui` placeholder; adapter interfaces (`adapters/marketplace`, `courier`, `billing`, `notification`, `ai`) as **types only**

### Realtime (design only this phase)
- Note channel/table publication strategy for Phase 7 (`notifications`, alert fan-out)—no full client Realtime UI in Phase 1.

## Security & UI Guardrails
- RLS on every operational table; `app.current_tenant_id` set server-side per request transaction.
- **No** direct browser dependency on `*.supabase.co` for operational DB access.
- `stock_ledger` immutable (no UPDATE/DELETE policies); money fields `NUMERIC(14,4)` or minor integers.
- Encrypt credential columns at schema level (`channel_connections`, `courier_connections`).
- AI read-only role cannot access tables outside the six views; verify with permission tests in migration docs or scripts.
- No secrets in client bundles; public route folders must not export cost/margin types to `"use client"` trees.

## Verification & Exit Criteria
- [ ] `supabase db reset` (or `supabase start` + migrate) applies all migrations cleanly on empty DB
- [ ] `supabase/seed.sql` loads Tenant #1 + Sandbox baseline
- [ ] All table groups above exist with indexes and FKs; `auth.users` ↔ `public.users` linkage present
- [ ] `ai_readonly` (or named role) can SELECT only the 6 allowlisted views, not base `products`/`orders`
- [ ] RLS smoke tests per tenant role documented or scripted
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Invoke **rls-security-auditor** on `supabase/migrations/` and auth/db stubs
- [ ] Invoke **erp-ui-reviewer** on any layout/shell TSX created this phase