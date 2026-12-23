/** Phase 9: provider-agnostic AI contract. Pure: no keys, no environment, no network. */
export type AiAllowlistedView =
  | "v_sku_profitability"
  | "v_channel_rto_metrics"
  | "v_inventory_velocity"
  | "v_b2b_receivables_aging"
  | "v_freight_variances"
  | "v_crm_quote_funnel";

export const AI_PROVIDERS = ["anthropic", "gemini", "openai", "sandbox"] as const;
export type AiProviderId = (typeof AI_PROVIDERS)[number];
export type AiLiveProviderId = Exclude<AiProviderId, "sandbox">;

export type AiTask = "copilot_sql" | "copilot_explain" | "digest" | "forecast" | "listing" | "bill_ocr";
/** heavy: SQL and analytics synthesis. light: digests, listing copy, document vision. */
export type AiTier = "heavy" | "light";
export type AiEffort = "low" | "medium" | "high";

/**
 * Time one request may spend waiting for its provider, over all calls and retries. The pages that run AI actions
 * set `maxDuration = 60`; the rest is for the 5 s query limit, saving the result and refunding a failure.
 */
export const AI_REQUEST_BUDGET_MS = 45_000;

export type AiMessage = { role: "user" | "assistant"; content: string };
export type AiDocument = { mime: "application/pdf" | "image/png" | "image/jpeg" | "image/webp"; base64: string };

/** JSON Schema subset all three vendors accept in strict mode: every key required, no extra keys, null via a type array. */
export type AiJsonSchema = { [key: string]: unknown };

export type AiProviderRequest = {
  task: AiTask;
  model: string;
  effort: AiEffort;
  system: string;
  /** Append-only. A retry resends or extends this list; earlier entries are never edited. */
  messages: readonly AiMessage[];
  document?: AiDocument;
  schemaName: string;
  schema: AiJsonSchema;
  maxOutputTokens: number;
  signal?: AbortSignal;
  /** Structured facts for the simulator only; live adapters never read or send it. */
  sandbox?: unknown;
};

export type AiProviderResult = { json: unknown; model: string; inputTokens: number | null; outputTokens: number | null };

export const AI_FAILURE_REASONS = [
  "schema_enforcement_failed", "invalid_output", "refusal", "max_tokens", "rate_limited", "auth_failed", "bad_request", "timeout", "unavailable",
] as const;
export type AiFailureReason = (typeof AI_FAILURE_REASONS)[number];

/** Resending the same request can succeed for these; the vendor SDK / HTTP layer already retried the transient ones. */
const RESENDABLE: ReadonlySet<AiFailureReason> = new Set(["schema_enforcement_failed", "invalid_output"]);

export class AiProviderFailure extends Error {
  readonly reason: AiFailureReason;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  constructor(reason: AiFailureReason, usage: { inputTokens?: number | null; outputTokens?: number | null } = {}) {
    super(`AI provider failure: ${reason}`);
    this.name = "AiProviderFailure";
    this.reason = reason;
    this.inputTokens = usage.inputTokens ?? null;
    this.outputTokens = usage.outputTokens ?? null;
  }
  get resendable(): boolean {
    return RESENDABLE.has(this.reason);
  }
}

/** Honest data-handling facts for the UI. Zero retention is an account agreement, never something this code can promise. */
export type AiRetention = { zeroRetentionGuaranteed: false; minimumRetentionDays: number | null; noteKey: string };

export interface AiProviderAdapter {
  readonly providerId: AiProviderId;
  /** One structured answer, already JSON-parsed but not yet trusted. Throws AiProviderFailure for expected failures. */
  generate(request: AiProviderRequest): Promise<AiProviderResult>;
  retention(model: string): AiRetention;
}

export function parseModelJson(text: string | null | undefined, usage: { inputTokens?: number | null; outputTokens?: number | null }): unknown {
  if (!text) throw new AiProviderFailure("invalid_output", usage);
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    if (err instanceof SyntaxError) throw new AiProviderFailure("invalid_output", usage);
    throw err;
  }
}
