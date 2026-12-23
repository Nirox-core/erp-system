import { z } from "zod";

import { postJson, type FetchLike } from "./http.ts";
import { AiProviderFailure, parseModelJson, type AiProviderAdapter } from "./types.ts";

const URL = "https://api.openai.com/v1/responses";

const responseSchema = z.object({
  status: z.string(),
  model: z.string().optional(),
  incomplete_details: z.object({ reason: z.string().optional() }).passthrough().nullish(),
  output: z.array(z.object({
    type: z.string(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()).optional(),
  }).passthrough()).default([]),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }).passthrough().nullish(),
}).passthrough();

/** OpenAI Responses API with a strict JSON schema. `store: false` skips response storage; abuse-monitoring logs follow the account terms. */
export function createOpenAiAdapter(config: { apiKey: string; fetch?: FetchLike }): AiProviderAdapter {
  return {
    providerId: "openai",
    async generate(req) {
      const last = req.messages.length - 1;
      const doc = req.document;
      const raw = await postJson(config.fetch ?? fetch, URL, { authorization: `Bearer ${config.apiKey}` }, {
        model: req.model,
        store: false,
        instructions: req.system,
        max_output_tokens: req.maxOutputTokens,
        input: req.messages.map((m, i) => ({
          role: m.role,
          content: [
            ...(doc && i === last
              ? [doc.mime === "application/pdf"
                  ? { type: "input_file", filename: "document.pdf", file_data: `data:application/pdf;base64,${doc.base64}` }
                  : { type: "input_image", image_url: `data:${doc.mime};base64,${doc.base64}` }]
              : []),
            { type: m.role === "assistant" ? "output_text" : "input_text", text: m.content },
          ],
        })),
        text: { format: { type: "json_schema", name: req.schemaName, schema: req.schema, strict: true } },
      }, req.signal);
      const parsed = responseSchema.safeParse(raw);
      if (!parsed.success) throw new AiProviderFailure("invalid_output");
      const r = parsed.data;
      const usage = { inputTokens: r.usage?.input_tokens ?? null, outputTokens: r.usage?.output_tokens ?? null };
      if (r.status === "incomplete") throw new AiProviderFailure(r.incomplete_details?.reason === "max_output_tokens" ? "max_tokens" : "refusal", usage);
      if (r.status !== "completed") throw new AiProviderFailure("unavailable", usage);
      const parts = r.output.filter((o) => o.type === "message").flatMap((o) => o.content ?? []);
      if (parts.some((p) => p.type === "refusal")) throw new AiProviderFailure("refusal", usage);
      return { json: parseModelJson(parts.filter((p) => p.type === "output_text").map((p) => p.text ?? "").join(""), usage), model: r.model ?? req.model, ...usage };
    },
    retention: () => ({ zeroRetentionGuaranteed: false, minimumRetentionDays: null, noteKey: "openai_account_terms" }),
  };
}
