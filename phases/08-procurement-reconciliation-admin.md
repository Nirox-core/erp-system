# Phase 8 — Procurement, Reconciliation & Super-Admin Control Plane

## Goal
Complete supplier/PO lifecycle, weighted-average receiving, marketplace/freight/COD reconciliation, risk alerts, and `/admin` super-admin plane with audited impersonation.

## Scope & Dependencies
- Follow Master Prompt Modules H & Section 3.4; **Phase 8 only**.
- **Depends on:** Phases 1–7 (inventory ledger, orders, shipments, notifications).
- **`/admin` strictly `super_admin`.**

## Deliverables
- **Procurement:** `suppliers`, `purchase_orders` lifecycle Draft→Sent→Partially Received→Completed→Cancelled; receiving updates stock + WAC; links to `stock_ledger`
- **Reconciliation:** Marketplace settlement, `freight_reconciliation`, COD reconciliation UI + variance alerts
- **Risk controls:** Automated alerts (threshold rules) via notification pipeline
- **Super-admin `/admin`:** MRR/ARR/churn KPIs, tenant directory, plan/quota overrides (Tenant #1 unlimited), job/webhook monitor, AI/messaging telemetry, feature flags
- **Impersonation:** Time-bound, `audit_logs` immutable records

## Security & UI Guardrails
- Impersonation banner + audit; impersonated session still RLS-scoped to target tenant.
- PO receiving atomic with inventory; soft-delete on `suppliers`.
- Admin routes double-guarded server-side; no client-only checks.
- Executive tables with `tabular-nums`; sensitive metrics admin-only.

## Verification & Exit Criteria
- [ ] PO partial receive updates WAC and ledger correctly
- [ ] Non–super-admin cannot access `/admin` API
- [ ] Impersonation creates audit_log entry
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Impersonation, plan/quota overrides, and reconciliation exports call same-transaction `logAction()`
- [ ] **rls-security-auditor** (admin, impersonation, PO transactions)
- [ ] **erp-ui-reviewer** (admin KPIs, reconciliation tables)