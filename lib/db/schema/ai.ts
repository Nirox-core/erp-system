import { bigint, boolean, date, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Phase 9 Drizzle mirror of supabase/migrations/20251227000026_phase9_ai_analytics_copilot.sql.
 * All writes go through app.rpc_ai_* functions; app_runtime can only read, under RLS.
 */
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const aiConversations = pgTable("ai_conversations", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id").notNull(),
  title: text("title"),
  createdAt: ts("created_at").notNull(),
  lastMessageAt: ts("last_message_at").notNull(),
  messageCount: integer("message_count").notNull(),
  deletedAt: ts("deleted_at"),
});

export const aiMessages = pgTable("ai_messages", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  conversationId: uuid("conversation_id").notNull(),
  role: text("role").notNull(),
  content: text("content").notNull(),
  createdAt: ts("created_at").notNull(),
  seq: bigint("seq", { mode: "number" }).notNull(),
  title: text("title"),
  sqlText: text("sql_text"),
  views: text("views").array(),
  result: jsonb("result"),
  chart: jsonb("chart"),
  provider: text("provider"),
  model: text("model"),
  sandbox: boolean("sandbox").notNull(),
  usageLogId: uuid("usage_log_id"),
  requestKey: text("request_key"),
});

export const aiInsightsDigests = pgTable("ai_insights_digests", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  digestDate: date("digest_date").notNull(),
  summary: jsonb("summary").notNull(),
  createdAt: ts("created_at").notNull(),
  kind: text("kind").notNull(),
  narrative: text("narrative"),
  source: text("source").notNull(),
  findingsCount: integer("findings_count").notNull(),
  provider: text("provider"),
  model: text("model"),
  sandbox: boolean("sandbox").notNull(),
  generatedBy: uuid("generated_by"),
  notificationId: uuid("notification_id"),
  updatedAt: ts("updated_at").notNull(),
});

export const aiForecastRuns = pgTable("ai_forecast_runs", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  status: text("status").notNull(),
  result: jsonb("result").notNull(),
  createdAt: ts("created_at").notNull(),
  horizonDays: integer("horizon_days").notNull(),
  params: jsonb("params").notNull(),
  skuCount: integer("sku_count").notNull(),
  narrative: text("narrative"),
  provider: text("provider"),
  model: text("model"),
  sandbox: boolean("sandbox").notNull(),
  createdBy: uuid("created_by"),
  draftPoIds: uuid("draft_po_ids").array().notNull(),
});

export const aiCreditBalances = pgTable("ai_credit_balances", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  /** null = unlimited plan. */
  creditsRemaining: bigint("credits_remaining", { mode: "number" }),
  periodStart: ts("period_start").notNull(),
  periodEnd: ts("period_end").notNull(),
  updatedAt: ts("updated_at").notNull(),
  creditsUsed: bigint("credits_used", { mode: "number" }).notNull(),
  bonusCredits: bigint("bonus_credits", { mode: "number" }).notNull(),
});

export const aiUsageLogs = pgTable("ai_usage_logs", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  feature: text("feature").notNull(),
  creditsUsed: integer("credits_used").notNull(),
  metadata: jsonb("metadata").notNull(),
  createdAt: ts("created_at").notNull(),
  userId: uuid("user_id"),
  status: text("status").notNull(),
  creditsReserved: integer("credits_reserved").notNull(),
  provider: text("provider"),
  model: text("model"),
  sandbox: boolean("sandbox").notNull(),
  inputTokens: integer("input_tokens"),
  outputTokens: integer("output_tokens"),
  errorCode: text("error_code"),
  requestKey: text("request_key"),
  settledAt: ts("settled_at"),
});
