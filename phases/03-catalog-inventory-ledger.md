# Phase 3 — Product Catalog, Multi-Warehouse Inventory & Stock Ledger

## Goal
Implement master catalog, variants/bundles, unit conversion, per-warehouse stock buckets, atomic `stock_ledger` mutations, low-stock alerts, and product slide-over drawers.

## Scope & Dependencies
- Follow `AGENTS.md` Module A; **Phase 3 only**.
- **Depends on:** Phases 1–2 (schema, auth, shell).
- **Do not** implement marketplace sync, orders deduction from channels, or quotation reservations.

## Deliverables
- **Products:** SKU, barcodes, variants, bundles/kits, UoM, cost/MRP/sell, weight/dims (`kg/cm` ↔ `lb/in`), HSN/SAC, images (object storage)
- **Warehouses & buckets:** Available, Reserved, Damaged, In-Transit per warehouse; reorder points
- **Stock ledger:** Append-only entries; server actions/API with `SELECT … FOR UPDATE` transactions; compensating adjustments only
- **UI:** TanStack Table product list; filters; bulk actions; **Sheet** drawer for create/edit/view; low-stock badges
- **Alerts (data layer):** Emit rows/events for low stock (notification delivery in Phase 7)
- **Zod** validation on all inventory forms and server mutations

## Security & UI Guardrails
- All queries filter `products.deleted_at IS NULL`; tenant from session only.
- No negative stock; no ledger UPDATE/DELETE; audit_log on manual adjustments and margin overrides if exposed.
- Staff UI shows cost/MRP; never expose cost to public/buyer routes.
- `tabular-nums` on quantities, SKUs, prices; barcode-focused inputs; i18n strings.

## Verification & Exit Criteria
- [ ] Concurrent adjustment test cannot go negative
- [ ] Ledger history immutable after compensating entry
- [ ] Multi-warehouse balances correct in UI
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Manual stock adjustments and margin overrides call same-transaction `logAction()`; quantity history stays in `stock_ledger`
- [ ] **rls-security-auditor** (ledger transactions, RLS on products/warehouses)
- [ ] **erp-ui-reviewer** (catalog tables, product Sheet)