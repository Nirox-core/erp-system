# Phase 2 — SaaS Core, Auth, RBAC & Executive Dashboard

## Goal
Ship authentication, multi-tenant workspace switching, server-side RBAC, subscription entitlements, onboarding wizard, design system shell, and Tenant #1 seeded executive dashboard.

## Scope & Dependencies
- Follow `AGENTS.md`; implement Master Prompt Sections 2–3 and Phase 2 milestone only.
- **Depends on:** Phase 1 schema + App Router skeleton.
- **Do not** build catalog, orders, marketplaces, CRM quotes, logistics, or AI features yet.

## Deliverables
- **Auth:** Sign-up/sign-in, session with active `tenant_id` + role from `tenant_memberships`; password/OAuth per chosen provider
- **RBAC middleware:** Enforce roles (`Super Admin`, `Tenant Admin`, `Operations Manager`, `Warehouse Staff`, `Sales Rep`, `Viewer`); `Sales Rep` restrictions stubbed server-side; `/admin` blocked except `super_admin`
- **4-step onboarding wizard:** Business profile & country → tax profile, currency, units → first warehouse/store → connect channel or **Sandbox Mode**
- **`BillingAdapter`:** Razorpay (IN) + Stripe (global) interfaces; `plans`, `subscriptions`, `usage_counters`, `feature_flags` server enforcement; Billing & Usage page
- **Design system & shell:** Sidebar + workspace switcher, Light/Dark, tenant accent, Command Palette (`Cmd/Ctrl+K`), Notification Center shell, Channel Sync Status pill
- **Executive dashboard:** KPI cards, Recharts placeholders fed from Tenant #1 seed data; CSV export hook
- **White-label fields on `tenants`:** logo, accent, invoice/quote footer metadata

## Security & UI Guardrails
- Never accept `tenant_id` from client; workspace switch updates membership-validated session only.
- Quota checks on server before creating warehouses, channels, users, etc.
- `audit_logs` for subscription/plan changes; encrypt billing webhook secrets.
- UI: `tabular-nums` on KPI numbers; skeleton loaders; `next-intl` for all user-facing strings; no hardcoded `₹`/GST in shared components.

## Verification & Exit Criteria
- [ ] Onboarding completes and sets tax profile + warehouse
- [ ] RBAC denies `/admin` and restricted Sales Rep APIs
- [ ] Billing page reflects plan + usage counters
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Auth, billing/plan, member/RBAC, and impersonation paths call same-transaction `logAction()` (redacted; `audit_logs` only)
- [ ] **rls-security-auditor** (auth, middleware, billing actions)
- [ ] **erp-ui-reviewer** (shell, dashboard, onboarding UI)