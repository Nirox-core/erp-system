import { z } from "zod";

import { postJson, type FetchLike } from "./http.ts";
import { AiProviderFailure, parseModelJson, type AiProviderAdapter } from "./types.ts";

const ORIGIN = "https://generativelanguage.googleapis.com";

const responseSchema = z.object({
  candidates: z.array(z.object({
    content: z.object({ parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() }).passthrough()).optional() }).optional(),
    finishReason: z.string().optional(),
  }).passthrough()).optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).passthrough().optional(),
  usageMetadata: z.object({ promptTokenCount: z.number().optional(), candidatesTokenCount: z.number().optional(), thoughtsTokenCount: z.number().optional() }).passthrough().optional(),
  modelVersion: z.string().optional(),
}).passthrough();

/** Gemini generateContent (v1beta) with responseFormat.text JSON output. The key travels in a header, never in the URL. */
export function createGeminiAdapter(config: { apiKey: string; fetch?: FetchLike }): AiProviderAdapter {
  return {
    providerId: "gemini",
    async generate(req) {
      const last = req.messages.length - 1;
      const raw = await postJson(config.fetch ?? fetch, `${ORIGIN}/v1beta/models/${encodeURIComponent(req.model)}:generateContent`, { "x-goog-api-key": config.apiKey }, {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: req.messages.map((m, i) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [...(req.document && i === last ? [{ inlineData: { mimeType: req.document.mime, data: req.document.base64 } }] : []), { text: m.content }],
        })),
        generationConfig: { maxOutputTokens: req.maxOutputTokens, responseFormat: { text: { mimeType: "APPLICATION_JSON", schema: req.schema } } },
      }, req.signal);
      const parsed = responseSchema.safeParse(raw);
      if (!parsed.success) throw new AiProviderFailure("invalid_output");
      const { candidates, promptFeedback, usageMetadata: u, modelVersion } = parsed.data;
      const usage = { inputTokens: u?.promptTokenCount ?? null, outputTokens: u ? (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0) : null };
      const candidate = candidates?.[0];
      if (promptFeedback?.blockReason) throw new AiProviderFailure("refusal", usage);
      if (candidate?.finishReason === "MAX_TOKENS") throw new AiProviderFailure("max_tokens", usage);
      if (candidate?.finishReason !== "STOP") throw new AiProviderFailure(candidate ? "refusal" : "invalid_output", usage);
      const text = (candidate.content?.parts ?? []).filter((p) => p.text && !p.thought).map((p) => p.text).join("");
      return { json: parseModelJson(text, usage), model: modelVersion ?? req.model, ...usage };
    },
    retention: () => ({ zeroRetentionGuaranteed: false, minimumRetentionDays: null, noteKey: "gemini_account_terms" }),
  };
}
