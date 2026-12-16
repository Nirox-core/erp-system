# Omnichannel Hybrid ERP & CRM SaaS

Global, multi-tenant **Omnichannel ERP + CRM** for hybrid merchants: marketplaces, B2C POS, B2B wholesale, CRM quotations, logistics, alerting, and AI analytics. The platform owner operates as **Tenant #1** on the internal **Founder/Internal** unlimited plan (dogfooding); external merchants self-serve on tiered plans worldwide.

## Project guides

| Resource | Purpose |
|----------|---------|
| [`AGENTS.md`](./AGENTS.md) | Architecture, security, adapters, UI standards |
| [`.claude/agents/`](./.claude/agents/) | `rls-security-auditor`, `erp-ui-reviewer`, `verify-and-test` |
| [`docs/Omnichannel-ERP-SaaS-Master-Prompt.md`](./docs/Omnichannel-ERP-SaaS-Master-Prompt.md) | Full product specification (v2) |
| [`phases/`](./phases/) | One file per delivery milestone — build in order |

## Phase tracker

- [ ] Phase 1 — Schema, RLS & App Router architecture (`phases/01-schema-and-architecture.md`)
- [ ] Phase 2 — SaaS core, auth, RBAC & dashboard (`phases/02-saas-core-and-dashboard.md`)
- [ ] Phase 3 — Catalog, inventory & stock ledger (`phases/03-catalog-inventory-ledger.md`)
- [ ] Phase 4 — Marketplaces & cross-listing (`phases/04-marketplaces-cross-listing.md`)
- [ ] Phase 5A — Orders, POS & invoicing (`phases/05a-orders-pos-invoicing.md`)
- [ ] Phase 5B — CRM, price lists & quotations (`phases/05b-crm-pricelists-quotations.md`)
- [ ] Phase 6 — Logistics, couriers & NDR/RTO (`phases/06-logistics-couriers-ndr.md`)
- [ ] Phase 7 — Real-time alerts (`phases/07-realtime-order-alerts.md`)
- [ ] Phase 8 — Procurement, reconciliation & admin (`phases/08-procurement-reconciliation-admin.md`)
- [ ] Phase 9 — AI analytics & copilot (`phases/09-ai-analytics-copilot.md`)

## Workflow

Build **one phase per fresh chat or branch**. Before marking a phase complete:

1. Run **`verify-and-test`** (or `npx tsc --noEmit` and `npm run lint` once the app exists).
2. Run **`rls-security-auditor`** on schema/auth/inventory/CRM changes.
3. Run **`erp-ui-reviewer`** on new or changed UI.
4. Commit; then start the next phase.

Do not run ahead—later phases assume prior milestones are merged and verified.