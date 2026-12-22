/**
 * Notification channel providers (pure). Each provider splits its settings into:
 *   - target:  non-secret routing values, stored as plain jsonb (visible to admins / ops),
 *   - secrets: sealed with AES-256-GCM into notification_channel_configs.credentials_ciphertext,
 *              shown afterwards only as a masked preview.
 * Mirrors app.notify_provider_valid in the Phase 7 migration.
 */
import { z } from "zod";

import type { NotificationChannel } from "./events.ts";
import { checkOutboundUrl, checkSlackWebhookUrl } from "./ssrf.ts";

export const NOTIFICATION_PROVIDERS = {
  email: ["smtp"],
  slack: ["slack_webhook"],
  telegram: ["telegram_bot"],
  web_push: ["vapid"],
  whatsapp: ["whatsapp_cloud"],
  sms: ["twilio", "msg91"],
} as const satisfies Record<NotificationChannel, readonly string[]>;

export type NotificationProvider = (typeof NOTIFICATION_PROVIDERS)[NotificationChannel][number];

export function isProviderFor(channel: NotificationChannel, provider: string): provider is NotificationProvider {
  return (NOTIFICATION_PROVIDERS[channel] as readonly string[]).includes(provider);
}

const printable = (max: number) => z.string().trim().min(1).max(max).regex(/^[\x20-\x7e]+$/, "Use printable characters only.");
const secret = (min: number, max: number) => z.string().trim().min(min).max(max).regex(/^[\x21-\x7e]+$/, "Invalid secret format.");

/** A public hostname (for SMTP): same private-host rules as outbound HTTPS URLs. */
const publicHost = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine((h) => checkOutboundUrl(`https://${h}/`, { allowHost: () => true }).ok, "Host must be a public DNS name.");

const PROVIDER_SCHEMAS = {
  smtp: {
    target: z.object({
      host: publicHost,
      port: z.union([z.literal(465), z.literal(587)]),
      username: printable(200),
      from_address: z.string().trim().email().max(200),
    }).strict(),
    secrets: z.object({ password: secret(8, 200) }).strict(),
  },
  slack_webhook: {
    target: z.object({}).strict(),
    secrets: z.object({
      webhook_url: z.string().trim().max(500).refine((u) => checkSlackWebhookUrl(u).ok, "Use a hooks.slack.com incoming webhook URL."),
    }).strict(),
  },
  telegram_bot: {
    target: z.object({ chat_id: z.string().trim().regex(/^(-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/, "Invalid chat id.") }).strict(),
    secrets: z.object({ bot_token: z.string().trim().regex(/^\d{5,15}:[A-Za-z0-9_-]{30,64}$/, "Invalid bot token.") }).strict(),
  },
  vapid: {
    target: z.object({
      public_key: z.string().trim().regex(/^[A-Za-z0-9_-]{80,100}$/, "Invalid VAPID public key."),
      subject: z.string().trim().max(200).regex(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[A-Za-z0-9.-]+(\/\S*)?)$/, "Use mailto: or an https URL."),
    }).strict(),
    secrets: z.object({ private_key: z.string().trim().regex(/^[A-Za-z0-9_-]{40,50}$/, "Invalid VAPID private key.") }).strict(),
  },
  whatsapp_cloud: {
    target: z.object({
      phone_number_id: z.string().trim().regex(/^\d{6,20}$/, "Invalid phone number id."),
      template_name: z.string().trim().regex(/^[a-z0-9_]{1,100}$/, "Invalid template name."),
      language: z.string().trim().regex(/^[a-z]{2}(_[A-Z]{2})?$/, "Invalid language code.").default("en"),
    }).strict(),
    secrets: z.object({ access_token: secret(32, 1024) }).strict(),
  },
  twilio: {
    target: z.object({
      account_sid: z.string().trim().regex(/^AC[0-9a-f]{32}$/, "Invalid account SID."),
      from: z.string().trim().regex(/^(\+[1-9]\d{6,14}|MG[0-9a-f]{32})$/, "Use an E.164 number or a messaging service SID."),
    }).strict(),
    secrets: z.object({ auth_token: z.string().trim().regex(/^[0-9a-f]{32}$/, "Invalid auth token.") }).strict(),
  },
  msg91: {
    target: z.object({
      sender_id: z.string().trim().regex(/^[A-Z]{6}$/, "Sender id is 6 capital letters."),
      template_id: z.string().trim().regex(/^[A-Za-z0-9]{10,40}$/, "Invalid DLT template id."),
    }).strict(),
    secrets: z.object({ auth_key: secret(16, 64) }).strict(),
  },
} as const satisfies Record<NotificationProvider, { target: z.ZodTypeAny; secrets: z.ZodTypeAny }>;

export type ProviderSettings = { target: Record<string, string | number>; secrets: Record<string, string> };

export type ProviderParse =
  | { ok: true; value: ProviderSettings }
  | { ok: false; fieldErrors: Record<string, string> };

function flatten(error: z.ZodError, prefix: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = `${prefix}.${issue.path.join(".") || "_"}`;
    out[key] ??= issue.message;
  }
  return out;
}

/** Validates target + secrets for a provider. Secret values never appear in error messages. */
export function parseProviderSettings(provider: NotificationProvider, input: { target: unknown; secrets: unknown }): ProviderParse {
  const schema = PROVIDER_SCHEMAS[provider];
  const target = schema.target.safeParse(input.target ?? {});
  const secrets = schema.secrets.safeParse(input.secrets ?? {});
  if (!target.success || !secrets.success) {
    return {
      ok: false,
      fieldErrors: {
        ...(target.success ? {} : flatten(target.error, "target")),
        ...(secrets.success ? {} : flatten(secrets.error, "secrets")),
      },
    };
  }
  return { ok: true, value: { target: target.data as Record<string, string | number>, secrets: secrets.data as Record<string, string> } };
}

/** Target only (sandbox configs and edits that keep the stored secret). */
export function parseProviderTarget(provider: NotificationProvider, target: unknown): { ok: true; value: Record<string, string | number> } | { ok: false; fieldErrors: Record<string, string> } {
  const parsed = PROVIDER_SCHEMAS[provider].target.safeParse(target ?? {});
  return parsed.success
    ? { ok: true, value: parsed.data as Record<string, string | number> }
    : { ok: false, fieldErrors: flatten(parsed.error, "target") };
}
