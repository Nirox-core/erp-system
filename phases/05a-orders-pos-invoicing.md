# Phase 5A — Unified Orders, B2C POS, B2B Billing & Invoicing

## Goal
Ship unified order hub, offline POS, B2B wholesale accounts, marketplace invoice ingestion hooks, pluggable `TaxEngine`, multi-currency invoices, and accounting exports.

## Scope & Dependencies
- Follow Master Prompt Modules C–E; **Phase 5A only** (not CRM quotation builder—that is 5B).
- **Depends on:** Phases 1–4.
- **Quotations:** No stock deduction from quotes; order stock deduction only on confirmed order/invoice flows here.

## Deliverables
- **Order hub:** Single TanStack table for all channels + POS + B2B + converted-quote orders (read converted in 5B); filters SLA/status/payment; order **Sheet** timeline
- **B2C POS:** Barcode/keyboard flow, split payments (`Cash`, `UPI`, `Card`, `Bank Transfer`), A4 tax invoice PDF + 80mm thermal, share links
- **B2B:** `b2b_accounts`, credit terms, wholesale tiers; lifecycle documents (proforma, challan, tax invoice, receipt) without full CRM UI
- **`TaxEngine`:** Driven by `tax_profiles`; GST/VAT/sales tax groups; locked `exchange_rates`; money as NUMERIC/minor units
- **Invoicing vault:** `invoices`, `invoice_items`, `credit_notes`, `payments`, `invoice_number_series` (`POS-`, `B2B-`); Flipkart/Amazon/Shopify ingestion jobs (async)
- **Exports:** Bulk PDF ZIP, GSTR-1/Tally/Xero/QB hooks (stubs acceptable with one format working)

## Security & UI Guardrails
- Atomic stock deduction on order confirm/invoice with ledger; idempotent payment webhooks.
- Soft-delete filters on `orders`, `invoices`, `b2b_accounts`.
- RBAC: Sales Rep no accounting/ledger edits; margin approvals server-side where applicable.
- POS: no sync external APIs in handlers; `tabular-nums`; thermal layout tested.

## Verification & Exit Criteria
- [ ] POS sale reduces stock once in transaction
- [ ] Tax totals match `TaxEngine` for IN + one global profile
- [ ] Order list isolated per tenant
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Invoice void, credit note, and sensitive PDF/CSV exports call same-transaction `logAction()`
- [ ] **rls-security-auditor** (orders, invoicing, tax, stock coupling)
- [ ] **erp-ui-reviewer** (order hub, POS, invoice PDFs)