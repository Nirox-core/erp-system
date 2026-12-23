/**
 * Provider choice, model routing and the live switch. Takes the environment as an argument, so it is testable;
 * lib/ai/runtime.ts (server-only) passes process.env. Rules:
 *  - a sandbox workspace, or AI_PROVIDER=sandbox, uses the simulator and every result says so;
 *  - anything else is live and needs AI_LIVE_ENABLED=true plus that provider's key, or it fails with OM092.
 *    There is no path from a failed live call to simulated output.
 */
import { createAnthropicAdapter } from "../../adapters/ai/anthropic.ts";
import { createGeminiAdapter } from "../../adapters/ai/gemini.ts";
import type { FetchLike } from "../../adapters/ai/http.ts";
import { createOpenAiAdapter } from "../../adapters/ai/openai.ts";
import { sandboxAiAdapter } from "../../adapters/ai/sandbox.ts";
import {
  AiProviderFailure, type AiDocument, type AiEffort, type AiLiveProviderId, type AiMessage, type AiProviderAdapter, type AiProviderId, type AiRetention, type AiTask, type AiTier,
} from "../../adapters/ai/types.ts";
import type { AiContract } from "./contracts.ts";
import { AI_ERROR_CODES, AiError } from "./errors.ts";

export type { AiProviderAdapter } from "../../adapters/ai/types.ts";
export type AiEnv = Readonly<Record<string, string | undefined>>;

export const TASK_ROUTING: Readonly<Record<AiTask, { tier: AiTier; effort: AiEffort; maxOutputTokens: number; timeoutMs: number }>> = {
  copilot_sql: { tier: "heavy", effort: "medium", maxOutputTokens: 12_000, timeoutMs: 75_000 },
  copilot_explain: { tier: "heavy", effort: "low", maxOutputTokens: 8_000, timeoutMs: 60_000 },
  forecast: { tier: "heavy", effort: "medium", maxOutputTokens: 16_000, timeoutMs: 90_000 },
  digest: { tier: "light", effort: "low", maxOutputTokens: 8_000, timeoutMs: 60_000 },
  listing: { tier: "light", effort: "low", maxOutputTokens: 10_000, timeoutMs: 60_000 },
  bill_ocr: { tier: "light", effort: "medium", maxOutputTokens: 16_000, timeoutMs: 90_000 },
};

export const DEFAULT_MODELS: Readonly<Record<AiProviderId, Readonly<Record<AiTier, string>>>> = {
  anthropic: { heavy: "claude-opus-5-6", light: "claude-sonnet-5-6" },
  gemini: { heavy: "gemini-4-argon", light: "gemini-3.8-flash" },
  openai: { heavy: "gpt-6.3-astra", light: "gpt-6.2-sol" },
  sandbox: { heavy: "sandbox-analyst-1", light: "sandbox-assistant-1" },
};

const KEY_ENV: Readonly<Record<AiLiveProviderId, string>> = { anthropic: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY", openai: "OPENAI_API_KEY" };

export type AiRoute = { adapter: AiProviderAdapter; provider: AiProviderId; model: string; tier: AiTier; sandbox: boolean };

function providerFor(tier: AiTier, env: AiEnv): AiProviderId {
  const value = (env[tier === "heavy" ? "AI_HEAVY_PROVIDER" : "AI_LIGHT_PROVIDER"] || env.AI_PROVIDER || "anthropic").trim();
  if (value === "anthropic" || value === "gemini" || value === "openai" || value === "sandbox") return value;
  throw new AiError(AI_ERROR_CODES.liveNotEnabled, "unknown_provider");
}

function modelFor(tier: AiTier, provider: AiProviderId, env: AiEnv): string {
  const override = provider === "sandbox" ? undefined : env[tier === "heavy" ? "AI_HEAVY_MODEL" : "AI_LIGHT_MODEL"]?.trim();
  if (!override) return DEFAULT_MODELS[provider][tier];
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{2,99}$/.test(override)) throw new AiError(AI_ERROR_CODES.liveNotEnabled, "invalid_model");
  return override;
}

/** Throws OM092 before any credit is reserved when a live call is not allowed. */
export function resolveAiRoute(task: AiTask, opts: { tenantSandbox: boolean; env: AiEnv; fetch?: FetchLike }): AiRoute {
  const { tier } = TASK_ROUTING[task];
  const provider = opts.tenantSandbox ? "sandbox" : providerFor(tier, opts.env);
  const model = modelFor(tier, provider, opts.env);
  if (provider === "sandbox") return { adapter: sandboxAiAdapter, provider, model, tier, sandbox: true };
  if (opts.env.AI_LIVE_ENABLED !== "true") throw new AiError(AI_ERROR_CODES.liveNotEnabled, "ai_live_not_enabled");
  const apiKey = opts.env[KEY_ENV[provider]]?.trim();
  if (!apiKey) throw new AiError(AI_ERROR_CODES.liveNotEnabled, "api_key_missing");
  const create = { anthropic: createAnthropicAdapter, gemini: createGeminiAdapter, openai: createOpenAiAdapter }[provider];
  return { adapter: create({ apiKey, fetch: opts.fetch }), provider, model, tier, sandbox: false };
}

export type AiTierStatus = { tier: AiTier; provider: AiProviderId | null; model: string | null; sandbox: boolean; ready: boolean; blockedBy: string | null; retention: AiRetention | null };

/** Safe summary for the settings screen: which model answers, whether it can, and what the vendor keeps. No keys. */
export function describeAiRouting(opts: { tenantSandbox: boolean; env: AiEnv }): AiTierStatus[] {
  return (["heavy", "light"] as const).map((tier) => {
    try {
      const r = resolveAiRoute(tier === "heavy" ? "copilot_sql" : "digest", opts);
      return { tier, provider: r.provider, model: r.model, sandbox: r.sandbox, ready: true, blockedBy: null, retention: r.adapter.retention(r.model) };
    } catch (err) {
      if (err instanceof AiError) return { tier, provider: null, model: null, sandbox: false, ready: false, blockedBy: err.detail, retention: null };
      throw err;
    }
  });
}

export type AiUsage = { inputTokens: number; outputTokens: number };
export type StructuredResult<T> = { data: T; model: string; usage: AiUsage };

/**
 * One validated answer. Output that breaks the contract (including Claude's schema_enforcement_failed) is thrown
 * away and the identical request is sent once more; the second failure becomes OM093. Token counts of discarded
 * attempts are included because the vendor bills them.
 */
export async function generateStructured<T>(
  route: AiRoute,
  task: AiTask,
  contract: AiContract<T>,
  input: { system: string; messages: readonly AiMessage[]; document?: AiDocument; sandbox?: unknown }
): Promise<StructuredResult<T>> {
  const cfg = TASK_ROUTING[task];
  const usage: AiUsage = { inputTokens: 0, outputTokens: 0 };
  const add = (u: { inputTokens: number | null; outputTokens: number | null }) => {
    usage.inputTokens += u.inputTokens ?? 0;
    usage.outputTokens += u.outputTokens ?? 0;
  };
  for (let attempt = 1; ; attempt += 1) {
    try {
      const res = await route.adapter.generate({
        task, model: route.model, effort: cfg.effort, maxOutputTokens: cfg.maxOutputTokens, schemaName: contract.name, schema: contract.schema,
        signal: AbortSignal.timeout(cfg.timeoutMs), ...input,
      });
      add(res);
      const parsed = contract.parse.safeParse(res.json);
      if (!parsed.success) throw new AiProviderFailure("invalid_output");
      return { data: parsed.data, model: res.model, usage };
    } catch (err) {
      if (!(err instanceof AiProviderFailure)) throw err;
      add(err);
      if (err.resendable && attempt < 2) continue;
      const failure = new AiError(AI_ERROR_CODES.providerError, err.reason);
      failure.usage = usage;
      throw failure;
    }
  }
}
