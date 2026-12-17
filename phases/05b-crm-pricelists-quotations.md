# Phase 5B — CRM, Price Lists & Product Quotations

## Goal
Deliver CRM directory, Customer 360 drawer, deals pipeline, price lists, invoice-style quotation builder, public quote portal, PDFs, and idempotent quote-to-order/invoice conversion.

## Scope & Dependencies
- Follow Master Prompt Module K; **Phase 5B only**.
- **Depends on:** Phases 1–5A (`TaxEngine`, orders, inventory).
- **No stock deduction on quotation create**; optional soft reserve on accept; atomic deduct on idempotent conversion only.

## Deliverables
- **CRM:** `crm_leads`, `crm_contacts`, `crm_deals`, `crm_activities`; directory + Kanban/Table toggle; follow-up reminders
- **Customer 360 Sheet:** Quotes, orders, credit, timeline
- **`price_lists` / `price_list_items`:** Quantity breaks; auto-fill lines in builder
- **Quotation builder:** Live per-warehouse Available badges; inline buyer unit price overrides; staff-only cost & net margin %; manager approval workflow below minimum margin
- **Numbering & revisions:** `QT-…`, expiry, `quotation_revisions` (v1→v2); branded A4 PDF
- **Public `/quote/[tenant-slug]/[token]`:** Accept / Request Changes; unguessable token, expiry/revocation; **no** cost/margin/internal notes in API or PDF
- **Conversion:** One-click to Sales Order / Proforma / Challan / Tax Invoice (idempotent); alerts on accept (wire to Phase 7 adapter stub)

## Security & UI Guardrails
- Sales Rep scoped to assigned leads/deals/quotations; read-only stock availability.
- Public token routes server-only data fetching; buyer components never receive cost fields.
- Conversion transaction prevents double-convert and double stock deduct.
- `tabular-nums`, drawers not full-page navigation; i18n; urgency badges (`Expiring Quote`, `Pending Margin Approval`).

## Verification & Exit Criteria
- [ ] Quote create does not change Available stock
- [ ] Double-click convert is idempotent
- [ ] Public quote API omits `cost_price` / `margin_pct`
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Quote acceptance, conversion, and margin approval call `logAction()` (public links via `SECURITY DEFINER`)
- [ ] **rls-security-auditor** (public quote routes, conversion, margin approval)
- [ ] **erp-ui-reviewer** (CRM, quotation builder, public portal)