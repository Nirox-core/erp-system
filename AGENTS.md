# AGENTS.md — Omnichannel Hybrid ERP, CRM, Inventory, Invoicing, Logistics & AI SaaS

## 1. Project Identity & Core Context
- **Product:** Multi-tenant, global, All-in-One Omnichannel ERP + CRM SaaS (Zoho Inventory + Books + CRM style) for hybrid merchants selling across online marketplaces (Amazon, Flipkart, Shopify, WooCommerce, etc.), walk-in retail counters (B2C POS), direct/CRM sales (Leads -> Quotations -> Orders), and wholesale stores (B2B).
- **Dogfooding Model:** The platform owner's business runs as **Tenant #1** on an internal `Founder/Internal` unlimited plan. External merchants in India and worldwide sign up self-serve under volume-tiered plans.
- **Delivery Mode:** Build strictly one phase at a time according to `phases/` (Phases 1–9, with Phase 5 split into 5A Orders/POS/Invoicing and 5B CRM/Quotations). Do not scaffold future phases prematurely.

---

## 2. Tech Stack & Conventions
- **Framework:** Next.js (App Router), React, TypeScript (`strict: true` — avoid `any`).
- **Styling & UI:** Tailwind CSS, Shadcn/UI, Lucide Icons, Framer Motion (subtle micro-interactions only), `next-intl` (keep user-facing strings i18n-ready).
- **Tables & Charts:** TanStack Table (sorting, multi-filter, bulk actions, column visibility, pagination) and Recharts.
- **Database & Backend Platform:** **Supabase** (PostgreSQL with RLS). Production target region **`ap-south-1` (Mumbai)** for Tenant #1. Versioned SQL in `supabase/migrations/` (Supabase CLI: `supabase start` locally). Seed data in `supabase/seed.sql` for Tenant #1 and Sandbox Mode.
- **Server-Side Data Access:** All operational DB reads/writes run **only** in Next.js Server Actions and Route Handlers—**no** direct browser-to-`*.supabase.co` PostgREST/DB access (India network resilience). Use **Drizzle ORM** over a server-side Postgres connection pool and/or PostgreSQL RPC functions for multi-step atomic work (`SELECT ... FOR UPDATE` on `stock_ledger`, POS checkout, idempotent Quote → Order/Invoice conversion).
- **Supabase Auth:** `auth.users` linked to `public.users` and `tenant_memberships`. RLS helpers set transaction-scoped `app.current_tenant_id` (and role) from the verified server session before queries.
- **Supabase Storage:** Private buckets; serve marketplace invoice PDFs, quotation PDFs, shipping labels, and product images via **signed URLs** generated server-side only.
- **Real-Time:** Supabase Realtime and/or SSE for Phase 7 live merchant alerts (toast/chime); client subscriptions must not bypass tenant RLS—prefer server-filtered channels or server-pushed events.
- **Async Jobs:** Background job queue (BullMQ / Trigger.dev / Inngest) for external API calls, retries, and webhooks (marketplace, courier, billing).
- **Validation:** Zod on both client forms and server actions / API route handlers.

---

## 3. Non-Negotiable Architecture & Security Rules
1. **Strict Multi-Tenancy (`tenant_id` + RLS):**
   - Every operational table MUST include a non-null `tenant_id` foreign key, composite indexes starting with `tenant_id`, and PostgreSQL Row-Level Security (RLS) on Supabase.
   - **Never trust `tenant_id` from client payloads, URL params, or request bodies.** Always derive active `tenant_id` and role from the verified server session and `tenant_memberships`. Set `app.current_tenant_id` (and related JWT/session claims) inside the server request transaction before Drizzle/RPC calls so RLS policies enforce isolation.
2. **Atomic Inventory Mutations:**
   - Wrap all stock changes (Available, Reserved, Damaged, In-Transit) and `stock_ledger` writes inside an atomic PostgreSQL transaction with row-level locking (`SELECT ... FOR UPDATE`) or transactional balance checks.
   - Never mutate or delete historical `stock_ledger` rows; use compensating adjustments.
   - **Quotations never deduct stock on creation.** Optional soft reservation occurs only on acceptance; atomic deduction + marketplace sync happens only on idempotent conversion to Order / Tax Invoice.
3. **Soft Deletes & Application Action Logging:**
   - Use soft deletes (`deleted_at TIMESTAMPTZ NULL`) on `products`, `orders`, `invoices`, `b2b_accounts`, `suppliers`, `users`, `crm_leads`, `crm_deals`, and `quotations`. Filter `deleted_at IS NULL` by default.
   - Reuse immutable `public.audit_logs` only. Never add a parallel audit table or weaken migration `013` actor, timestamp, or immutability rules.
   - Every state-changing Server Action or API route—and every billing/plan change, member/RBAC edit, margin override, quote acceptance/conversion, invoice void/credit note, credential update (redacted), login/logout/failed auth, Super-Admin impersonation, and sensitive export (CSV/PDF ZIP)—writes one row via server-side `logAction()` in the same DB transaction. Webhooks, cron, and public quote links use a controlled `SECURITY DEFINER` function.
   - Never store raw secrets, API keys, tokens, passwords, or unmasked credentials in `old_values`, `new_values`, or `metadata`.
   - Keep high-volume rows in `stock_ledger`, `sync_logs`, `notification_delivery_logs`, `ai_usage_logs`, and `crm_activities`. Later phases must include an action-log coverage check.
4. **Secrets, Public Links & Cost-Leak Prevention:**
   - Encrypt all third-party credentials (marketplace, courier, billing, WhatsApp/SMS) at rest; never expose them to client components or logs.
   - Public routes (`/track/[tenant-slug]/[awb]`, `/quote/[tenant-slug]/[token]`) must use unguessable tokens, check expiry/revocation, and **never** serialize internal fields (`cost_price`, `margin_pct`, internal notes) in API responses, React props, or buyer PDFs.
5. **Async Offloading & Idempotency:**
   - Offload marketplace, courier, invoice-fetch, and notification calls to background jobs with exponential backoff and idempotency keys.
   - Deduplicate merchant alerts by `(tenant_id, event_type, external_order_id)`.
6. **Plan Entitlements & RBAC:**
   - Enforce RBAC (`Super Admin`, `Tenant Admin`, `Operations Manager`, `Warehouse Staff`, `Sales Rep`, `Viewer`) and subscription quotas (`plans`, `subscriptions`, `usage_counters`, `feature_flags`) on the server—never only in the UI.
   - Restrict `Sales Rep` to assigned CRM leads/deals, quotations, and read-only stock availability (no company accounting or stock ledger edits). Enforce minimum-margin approval workflows server-side. Restrict `/admin` strictly to `super_admin`.

---

## 4. Pluggable Adapter & Domain Rules
- **`MarketplaceAdapter`:** Tag connectors by region (`IN`, `US`, `UK`, `EU`, `AE`, `GLOBAL`). Align Amazon with SP-API Listings Items + Product Type Definitions + `JSON_LISTINGS_FEED` (no legacy XML feeds), Orders, Reports, Finances, and SQS/EventBridge `ORDER_CHANGE`. Align Flipkart with Seller API v3 (Listings, Shipments, `GET /v3/shipments/{shipmentIds}/invoices`, Order Notifications + polling fallback).
- **`CourierAdapter`:** Support separate B2C Express and B2B Surface/LTL credential profiles (Shiprocket, Delhivery, Blue Dart, DTDC, ShipEngine/EasyPost/Shippo, Manual Local Transport). Route Marketplace-Managed shipping to marketplace labels; route Self-Ship/D2C/B2B to `CourierAdapter`.
- **CRM, Price Lists & Quotations:** Re-use `TaxEngine` and locked multi-currency rates so quotation totals match eventual invoices. Auto-fill buyer prices from assigned `price_lists` / quantity breaks while permitting per-line Buyer Unit Price overrides. Support sequential numbering (`QT-...`), expiry dates, revisions (`v1 -> v2`), and one-click conversion to Sales Order / Delivery Challan / Tax Invoice.
- **`TaxEngine` & Multi-Currency:** Resolve tax (India GST, UK/EU VAT, UAE/GCC VAT, US/Canada Sales Tax, Rest of World custom groups) from `tax_profiles`—never hardcode Indian GST or `₹`. Store money as integer minor units or `NUMERIC(14,4)` (never JS float arithmetic). Support `kg/cm` <-> `lb/in` conversion.
- **`BillingAdapter`:** Abstract Razorpay Subscriptions (India/INR/UPI AutoPay) and Stripe / Merchant of Record (Global).
- **`NotificationAdapter`:** Separate built-in channels (SSE/WS toast + chime, PWA Push, Email, Slack, Telegram) from metered channels (WhatsApp Business Cloud API, SMS). Respect Quiet Hours and Surge Batching; trigger alerts on quote acceptance/revision requests and overdue CRM follow-ups.
- **`AiProviderAdapter` & Copilot Safety:** Never sum raw transaction tables in LLM prose. Query exclusively against read-only PostgreSQL views (`v_sku_profitability`, `v_channel_rto_metrics`, `v_inventory_velocity`, `v_b2b_receivables_aging`, `v_freight_variances`, `v_crm_quote_funnel`) via a read-only DB role with active `tenant_id` RLS, SELECT-only AST validation, 5s timeout, and row limits. Keep write actions human-in-the-loop.
- **Full-Stack Sandbox Mode:** Every adapter must provide a working Sandbox Simulator path.

---

## 5. UI/UX & Frontend Standards
- **Design Language:** Executive, low-clutter SaaS aesthetic (Linear, Stripe, Shopify Polaris). Neutral `slate`/`zinc` base, `1px` borders, customizable tenant accent color, Light/Dark mode.
- **Typography:** Inter or Geist; apply `tabular-nums` to all prices, buyer unit prices, margins, quantities, SKUs, tax totals, quote/invoice numbers, and order IDs.
- **Speed & Ergonomics:** Collapsible sidebar with workspace switcher, `Cmd/Ctrl + K` Command Palette, Notification Center (toggleable chime), live Channel Sync Status pill, and **slide-over drawers** (`Sheet`) for products, SKU mappings, orders, Customer 360 profiles, rate shopping, and AI Copilot. Provide skeleton loaders, barcode-ready inputs, and standardized channel/status badges.

---

## 6. Coding, Tooling & Mandatory Completion Gate
- **Before editing:** Briefly state files to create/modify and confirm schema/type alignment.
- **After editing:** Run `npx tsc --noEmit` and lint; fix issues before finishing.
- **Debugging:** Diagnose from real stack traces, logs, or SQL `EXPLAIN`. Never weaken RLS, disable TypeScript (`@ts-ignore`), or bypass Zod validation.

### Installed MCP & Skill Routing
- Use `serena` MCP for targeted symbol lookups/edits instead of reading entire large files.
- Use `context7` MCP when checking Next.js, Drizzle, Supabase, or library APIs rather than guessing.
- Use `ui-ux-pro-max` skill and `shadcn` MCP for Phase 2+ UI screens, dashboards, drawers, and forms.
- Use `playwright` MCP after UI changes to verify rendered desktop (`1440px`) and mobile (`390px`) layouts and confirm zero browser console/hydration errors.

### Carry-Forward Backlog Lifecycle (`docs/carry-forward.md`)
- At the start of every phase or major task, read `docs/carry-forward.md` and pull in every item tagged for the current phase (or earlier).
- When a phase completes, remove each line from `docs/carry-forward.md` only after its fix is implemented and verified by passing tests/checks. Never remove an incomplete item.
- Before declaring any phase complete, add every new non-blocking follow-up, deferred Q9 item, or `KNOWN BOUNDARY` to `docs/carry-forward.md` as one line: `- [Due: Phase X | Launch] [From: Phase Y] <concrete action>`.
- Include a short `Carry-Forward Delta` (`Removed:` / `Added:` / `Still open for this phase:`) inside the final 9-question completion report.

### Mandatory 9-Question Completion Gate (Check -> Fix -> Re-Verify)
Before declaring ANY code task, feature, or phase complete, evaluate all 9 questions against the actual diff with exact `file:line` references.

**Fix-Before-Done Rule:** If answering ANY question exposes a real bug, missing validation, missing server-side auth/RBAC/`tenant_id` RLS check, exploitable attack path, unnecessary package, silent error swallow, untested critical path that CAN be tested locally, or high-impact structural flaw:
1. Do NOT stop and report the problem to the user.
2. Fix the root cause in code immediately.
3. Re-run `npx tsc --noEmit`, `npm run lint`, and relevant tests (plus Playwright for UI).
4. Re-answer the 9 questions and repeat until **0 blocking problems remain**.
5. Never hide or fabricate facts to force a pass—if a limitation genuinely cannot be fixed yet (e.g., live third-party API credentials unavailable before Phase 4), mark it `KNOWN BOUNDARY` and state the exact mitigation (e.g., Sandbox mock + Zod boundary).

End every completed coding response with a concise **9-Question Verification Report** using this exact list:
1. **What did you assume that I never told you?** (Flag and remove or confirm any risky business/schema assumption.)
2. **What packages did you add, and why each one?** (If none, state `None`. Remove any unused or redundant dependency.)
3. **What happens if a user does the wrong thing here?** (Invalid input, empty states, double-clicks, stale tabs, negative stock/prices—cite exact Zod/UI/DB handling.)
4. **Where exactly do you check that this user is allowed to see this?** (Cite exact `file:line` for verified session, RBAC role, and `tenant_id` RLS—never client-supplied `tenant_id`.)
5. **What would an attacker try first on this page?** (IDOR, cross-tenant tampering, mass assignment, price/margin override, SQL/XSS, token guessing—cite the exact defense and verify it blocks the attack.)
6. **Show me the 3 riskiest lines you wrote.** (Quote the 3 exact `file:line` snippets and verify each has a concrete guardrail; refactor first if any line is genuinely unsafe.)
7. **What did you NOT test?** (List only truly untestable external dependencies or deferred phases; run any missing local type/lint/unit/Playwright check before finishing.)
8. **If this breaks, where will the error show up?** (Exact server log/telemetry location, DB error behavior, and user-facing toast/error boundary—no silent `catch {}` blocks.)
9. **What would a senior engineer change about this?** (Fix any Critical/High architectural, race-condition, or security item immediately; list only low-priority future polish if anything remains.)
- **Final Gate Verdict:** `PASS — 0 blocking problems` (or list exact `KNOWN BOUNDARY` items if external credentials are pending).

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
