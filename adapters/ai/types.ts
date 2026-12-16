/** Phase 9: AI provider — queries allowlisted views only. */
export type AiAllowlistedView =
  | "v_sku_profitability"
  | "v_channel_rto_metrics"
  | "v_inventory_velocity"
  | "v_b2b_receivables_aging"
  | "v_freight_variances"
  | "v_crm_quote_funnel";

export interface AiProviderAdapter {
  readonly providerId: string;
}