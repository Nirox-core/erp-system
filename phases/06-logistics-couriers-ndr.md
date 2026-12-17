# Phase 6 — Logistics, Couriers, Labels, Tracking & NDR/RTO

## Goal
Implement `CourierAdapter` (region-aware + Sandbox), routing rules, rate shopping, label/manifest generation, tracking write-back, public tracking page, and NDR/RTO desk.

## Scope & Dependencies
- Follow Master Prompt Module F; **Phase 6 only**.
- **Depends on:** Phases 1–5A orders/shipments schema usage.
- Marketplace-managed shipping routes to marketplace labels; self-ship/B2B to `CourierAdapter`.

## Deliverables
- **`CourierAdapter`:** IN (Shiprocket, Delhivery, Blue Dart, DTDC) B2C vs B2B credential profiles; global (ShipEngine, EasyPost, Shippo, etc.); Manual Local Transport; **Sandbox** rates/labels/tracking
- **Tables in use:** `courier_connections`, `shipping_rules`, `shipments`, `shipment_boxes`, `tracking_events`, `ndr_cases`, `pickup_manifests`
- **Rate shopping Sheet** on orders; billable weight; auto-allocation rules; bulk 4×6/A4 labels & manifests; multi-box B2B
- **Tracking write-back** to marketplaces where applicable
- **Public `/track/[tenant-slug]/[awb]`:** Buyer-safe fields only
- **NDR/RTO desk:** Warehouse keyboard/barcode receiving flow

## Security & UI Guardrails
- Courier credentials encrypted; async label jobs with idempotency.
- Public tracking: no internal cost/freight margin leaks.
- Tenant-scoped shipments; RBAC for warehouse staff vs viewer.
- Drawer-based rate shop; standardized courier badges; dark mode safe.

## Verification & Exit Criteria
- [ ] Sandbox generates label + tracking events
- [ ] Self-ship vs marketplace-managed rule selects correct path
- [ ] Public track page shows no internal fields
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Courier credential updates call `logAction()` with redacted values only
- [ ] **rls-security-auditor** (courier creds, public track, shipments RLS)
- [ ] **erp-ui-reviewer** (rate shop Sheet, NDR/RTO UI, labels)