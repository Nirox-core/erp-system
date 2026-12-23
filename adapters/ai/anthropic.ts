import Anthropic from "@anthropic-ai/sdk";

import type { FetchLike } from "./http.ts";
import { AI_REQUEST_BUDGET_MS, AiProviderFailure, parseModelJson, type AiProviderAdapter, type AiProviderRequest, type AiProviderResult, type AiRetention } from "./types.ts";

/** Server-side refusal fallback: a declined request is re-run by Anthropic on the recommended model in the same call. */
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** Models documented as needing 30-day retention; zero retention needs Anthropic's written authorization. */
const RETENTION_30_DAYS = /^claude-(opus-5-6|fable-5|mythos-5)/;

/**
 * Claude 5.6 rules applied here:
 *  - thinking is always on: the `thinking` field is never sent (disabled / budget_tokens / between_tools are 400s);
 *    depth is set with output_config.effort, whose default is only "medium".
 *  - no temperature / top_p, no assistant prefill, no forced tool_choice; JSON comes from output_config.format.
 *  - stop_reason is checked before any content is read. "schema_enforcement_failed" arrives as HTTP 200 and is discarded.
 *  - every call is a fresh request built from plain text turns, so no thinking block is ever replayed or edited.
 */
export function createAnthropicAdapter(config: { apiKey: string; fetch?: FetchLike }): AiProviderAdapter {
  const client = new Anthropic({ apiKey: config.apiKey, maxRetries: 1, timeout: AI_REQUEST_BUDGET_MS, ...(config.fetch ? { fetch: config.fetch as typeof fetch } : {}) });

  return {
    providerId: "anthropic",
    async generate(req: AiProviderRequest): Promise<AiProviderResult> {
      const last = req.messages.length - 1;
      const messages: Anthropic.Beta.BetaMessageParam[] = req.messages.map((m, i) => {
        if (!req.document || i !== last) return { role: m.role, content: m.content };
        const doc = req.document;
        const file: Anthropic.Beta.BetaContentBlockParam = doc.mime === "application/pdf"
          ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: doc.base64 } }
          : { type: "image", source: { type: "base64", media_type: doc.mime, data: doc.base64 } };
        return { role: m.role, content: [file, { type: "text", text: m.content }] };
      });
      let res: Anthropic.Beta.BetaMessage;
      try {
        res = await client.beta.messages.create(
          {
            model: req.model,
            max_tokens: req.maxOutputTokens,
            betas: [FALLBACK_BETA],
            fallbacks: "default",
            system: req.system,
            messages,
            output_config: { effort: req.effort, format: { type: "json_schema", schema: req.schema } },
          },
          { signal: req.signal }
        );
      } catch (err) {
        throw toFailure(err);
      }
      const usage = { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
      switch (res.stop_reason) {
        case "end_turn":
          break;
        case "schema_enforcement_failed":
          throw new AiProviderFailure("schema_enforcement_failed", usage);
        case "refusal":
          throw new AiProviderFailure("refusal", usage);
        case "max_tokens":
          throw new AiProviderFailure("max_tokens", usage);
        default:
          throw new AiProviderFailure("invalid_output", usage);
      }
      // The JSON is the last text block; earlier ones can precede a fallback switch.
      const text = res.content.reduce<string | null>((acc, block) => (block.type === "text" ? block.text : acc), null);
      return { json: parseModelJson(text, usage), model: res.model, ...usage };
    },
    retention(model): AiRetention {
      const days = RETENTION_30_DAYS.test(model) ? 30 : null;
      return { zeroRetentionGuaranteed: false, minimumRetentionDays: days, noteKey: days ? "anthropic_retention_required" : "anthropic_account_terms" };
    },
  };
}

function toFailure(err: unknown): unknown {
  if (err instanceof Anthropic.APIUserAbortError || err instanceof Anthropic.APIConnectionTimeoutError) return new AiProviderFailure("timeout");
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return new AiProviderFailure("auth_failed");
  if (err instanceof Anthropic.RateLimitError) return new AiProviderFailure("rate_limited");
  if (err instanceof Anthropic.InternalServerError || err instanceof Anthropic.APIConnectionError) return new AiProviderFailure("unavailable");
  if (err instanceof Anthropic.APIError) return new AiProviderFailure("bad_request");
  return err;
}
