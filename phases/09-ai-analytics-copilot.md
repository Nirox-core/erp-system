# Phase 9 — AI Analytics, Copilot & Operational Intelligence

## Goal
Ship `AiProviderAdapter`, RLS-scoped read-only Text-to-SQL Copilot (allowlisted views), Recharts/CSV outputs, digests, forecasting, cross-listing optimizer, supplier bill OCR, and AI credit metering.

## Scope & Dependencies
- Follow Master Prompt Module I; **Phase 9 only**.
- **Depends on:** Phase 1 views/role, Phase 2+ data flows, Phase 8 telemetry hooks optional.
- **Never** query raw transaction tables from LLM; human-in-the-loop for writes (e.g. Draft PO).

## Deliverables
- **`AiProviderAdapter`:** Pluggable models; sandbox/mock provider
- **Copilot Sheet:** Natural language → validated SELECT-only AST on `v_sku_profitability`, `v_channel_rto_metrics`, `v_inventory_velocity`, `v_b2b_receivables_aging`, `v_freight_variances`, `v_crm_quote_funnel`; read-only DB role; 5s timeout; row limits; active `tenant_id` RLS
- **Outputs:** Inline Recharts + CSV export; `ai_conversations`, `ai_messages`
- **Digests & jobs:** `ai_insights_digests` daily anomaly; `ai_forecast_runs` demand forecast → Draft PO suggestion (approval required)
- **Extras:** Cross-listing optimizer; supplier bill OCR pipeline; `ai_credit_balances`, `ai_usage_logs` enforced server-side
- **Sandbox:** Copilot queries against simulator data

## Security & UI Guardrails
- Block INSERT/UPDATE/DELETE/multi-statement; reject non-allowlisted relations.
- Deduct AI credits in server action only; never expose provider keys to client.
- Copilot drawer does not display cost/margin unless view is staff-authorized and session role permits.
- i18n for copilot UI; loading/timeout states.

## Verification & Exit Criteria
- [ ] SQL injection / DDL attempts rejected by validator
- [ ] Copilot cannot SELECT from `products` base table (only views)
- [ ] Credits decrement on successful query
- [ ] `npx tsc --noEmit`
- [ ] `npm run lint`
- [ ] Sensitive Copilot CSV exports call `logAction()`; query volume stays in `ai_usage_logs`
- [ ] **rls-security-auditor** (Text-to-SQL, RO role, AI metering)
- [ ] **erp-ui-reviewer** (Copilot Sheet, charts)