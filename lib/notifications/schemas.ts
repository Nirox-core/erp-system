/**
 * Phase 7 Zod schemas (pure; shared by forms in Part 2 and the server actions / routes here).
 * The database re-validates everything (CHECKs + guard triggers), so these are the first of two
 * independent layers, never the only one.
 */
import { z } from "zod";

import { TENANT_ROLES } from "../../types/index.ts";
import { NOTIFICATION_CHANNELS, NOTIFICATION_EVENT_TYPES } from "./events.ts";
import { NOTIFICATION_PROVIDERS } from "./providers.ts";

const eventType = z.enum(NOTIFICATION_EVENT_TYPES);
const channel = z.enum(NOTIFICATION_CHANNELS);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM (24h).");
const isoTimestamp = z.string().datetime({ offset: true });
const assignableRoles = [...TENANT_ROLES] as [string, ...string[]];
const allProviders = Object.values(NOTIFICATION_PROVIDERS).flat() as unknown as [string, ...string[]];

const uniqueList = <T extends z.ZodTypeAny>(item: T, max: number) =>
  z.array(item).max(max).refine((a) => new Set(a).size === a.length, "Duplicate values.");

export const preferencesSchema = z
  .object({
    mutedChannels: z.partialRecord(eventType, uniqueList(channel, NOTIFICATION_CHANNELS.length)).default({}),
    chimeEnabled: z.boolean(),
    toastEnabled: z.boolean(),
    phoneE164: z.string().trim().regex(/^\+[1-9]\d{6,14}$/, "Use international format, e.g. +919876543210.").nullable(),
    expectedUpdatedAt: isoTimestamp.nullable().optional(),
  })
  .strict();

export const ruleSaveSchema = z
  .object({
    eventType,
    enabled: z.boolean(),
    inApp: z.boolean(),
    channels: uniqueList(channel, NOTIFICATION_CHANNELS.length),
    /** Narrows the event's default audience; the DB intersects it with the defaults. */
    audienceRoles: uniqueList(z.enum(assignableRoles), assignableRoles.length).default([]),
    bypassQuietHours: z.boolean().default(false),
    expectedUpdatedAt: isoTimestamp.nullable().optional(),
  })
  .strict();

/** Scheduled overdue-payment e-mails to customers. */
export const paymentReminderSettingsSchema = z.object({ enabled: z.boolean(), expectedUpdatedAt: z.string().datetime({ offset: true }).nullable() }).strict();
export const settingsSchema = z
  .object({
    quietHoursEnabled: z.boolean(),
    quietStart: clock.nullable(),
    quietEnd: clock.nullable(),
    quietAllowCritical: z.boolean(),
    surgeEnabled: z.boolean(),
    surgeThreshold: z.number().int().min(2).max(100),
    surgeWindowSeconds: z.number().int().min(60).max(3600),
    expectedUpdatedAt: isoTimestamp.nullable().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!v.quietHoursEnabled) return;
    if (!v.quietStart) ctx.addIssue({ code: "custom", path: ["quietStart"], message: "Required." });
    if (!v.quietEnd) ctx.addIssue({ code: "custom", path: ["quietEnd"], message: "Required." });
    if (v.quietStart && v.quietStart === v.quietEnd) ctx.addIssue({ code: "custom", path: ["quietEnd"], message: "Start and end must differ." });
  });

export const channelSaveSchema = z
  .object({
    /** Omitted = add a channel; present = edit that config (stale tabs refused). */
    configId: z.guid().optional(),
    expectedUpdatedAt: isoTimestamp.optional(),
    channel,
    provider: z.enum(allProviders),
    mode: z.enum(["sandbox", "live"]),
    displayName: z.string().trim().min(1).max(80).regex(/^[\x20-\x7e]+$/).nullable().default(null),
    target: z.record(z.string(), z.union([z.string().max(500), z.number()])).default({}),
    /** Live only. Omitted on edit = keep the stored (encrypted) secret. */
    secrets: z.record(z.string(), z.string().max(1024)).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!(NOTIFICATION_PROVIDERS[v.channel] as readonly string[]).includes(v.provider)) {
      ctx.addIssue({ code: "custom", path: ["provider"], message: "Provider does not serve this channel." });
    }
    if (v.configId && !v.expectedUpdatedAt) ctx.addIssue({ code: "custom", path: ["expectedUpdatedAt"], message: "Required." });
    if (v.mode === "sandbox" && v.secrets && Object.keys(v.secrets).length > 0) {
      ctx.addIssue({ code: "custom", path: ["secrets"], message: "Sandbox channels store no secrets." });
    }
    if (v.mode === "live" && !v.configId && !v.secrets) ctx.addIssue({ code: "custom", path: ["secrets"], message: "Required." });
  });

export const channelRefSchema = z.object({ configId: z.guid(), expectedUpdatedAt: isoTimestamp }).strict();

export const channelStatusSchema = channelRefSchema.extend({ status: z.enum(["active", "disabled"]) }).strict();

export const pushSubscribeSchema = z
  .object({
    endpoint: z.string().trim().url().max(1024),
    keys: z
      .object({
        p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}={0,2}$/, "Invalid key."),
        auth: z.string().regex(/^[A-Za-z0-9_-]{16,30}={0,2}$/, "Invalid key."),
      })
      .strict(),
    label: z.string().trim().min(1).max(80).regex(/^[\x20-\x7e]+$/).nullable().default(null),
  })
  .strict();

export const pushUnsubscribeSchema = z.object({ subscriptionId: z.guid() }).strict();

export const webhookSecretSchema = z
  .object({
    connectionId: z.guid(),
    /** Shopify signs with the key shown in its admin: paste it. Omitted = generate one (Flipkart / WooCommerce). */
    secret: z.string().trim().min(32).max(200).regex(/^[\x21-\x7e]+$/, "Invalid secret format.").optional(),
  })
  .strict();

export const simulateSchema = z
  .object({
    scenario: z.enum(["order_drop", "order_burst", "sla_warning", "low_stock", "quote_accepted"]),
    channel: z.enum(["amazon", "flipkart", "shopify", "woocommerce"]).default("amazon"),
    count: z.number().int().min(2).max(30).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.scenario === "order_burst" && v.count === undefined) ctx.addIssue({ code: "custom", path: ["count"], message: "Required." });
  });

export const pollQuerySchema = z.object({
  after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
});
