# Phase 4 — Marketplaces, Integrations Hub & Cross-Listing

## Goal
Deliver region-tagged `MarketplaceAdapter`, Sandbox Simulator, Integrations Hub, unified listing wizard, SKU mapping, and queued stock sync with buffer rules.

## Scope & Dependencies
- Follow `AGENTS.md` Module B; **Phase 4 only**.
- **Depends on:** Phases 1–3 (catalog, inventory, credentials tables).
- **Do not** build full order hub or invoice ingestion (Phase 5A).

## Deliverables
- **`MarketplaceAdapter` interface:** regions `IN`, `US`, `UK`, `EU`, `AE`, `GLOBAL`; Amazon SP-API (Listings Items, PTD, `JSON_LISTINGS_FEED`, Orders read paths); Flipkart Seller API v3 (listings, shipments invoice GET); Shopify/WooCommerce stubs + **Sandbox** implementations
- **Integrations Hub UI:** Connect/disconnect channels; encrypted credentials in `channel_connections`; sync status in top bar pill
- **Listing wizard:** Create & publish with channel overrides & compliance mapper; master `sku_mappings`
- **Background jobs:** Stock sync queue with buffer stock, retries, idempotency keys; `sync_logs`
- **Sandbox Simulator:** End-to-end mock listing publish and inventory echo without live keys

## Security & UI Guardrails
- Marketplace secrets encrypted at rest; never in client components or logs.
- Jobs run async—no blocking marketplace HTTP in click handlers.
- Tenant isolation on `channel_connections`, `sku_mappings`, `sync_logs`.
- Channel badges standardized; drawer-based mapping UX; i18n-ready copy.

## Verification & Exit Criteria
- [ ] Sandbox path publishes mock listing and enqueues stock sync
- [ ] Live adapter compiles behind feature flag (optional manual creds test)
- [ ] Credentials not present in browser network tab
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Credential connect/update calls `logAction()` with redacted values only; sync volume stays in `sync_logs`
- [ ] **rls-security-auditor** (adapters, jobs, credential storage)
- [ ] **erp-ui-reviewer** (Integrations Hub, listing wizard)