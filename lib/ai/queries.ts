import "server-only";

import { sql } from "drizzle-orm";

import { dbErrorDetail, mapDbError } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { withOrdersRead } from "@/lib/orders/queries";

import { MESSAGE_COLUMNS, toMessageDto } from "./copilot";
import { DIGEST_COLUMNS, toDigestDto } from "./digests";
import type { AiCreditStatus, AiStatus, AiTextIssue, AiUsageOverview, ConversationDetail, ConversationListItem, DigestDto, ForecastRunDto, ForecastRunListItem } from "./dto";
import { loadForecastRun, RUN_COLUMNS, toRunListItem } from "./forecast";
import { describeAiRouting } from "./provider";
import { AI_CREDIT_COST, loadTenantAi } from "./runtime";
import { usageDaysSchema, type DigestKind } from "./schemas";
import { aiRoleViews } from "./views";

/** Reads for the AI screens. withOrdersRead takes the role from Postgres; RLS narrows the rows again. */
type ConversationRow = { id: string; title: string | null; message_count: number; last_message_at: DbTimestamp };
const conversation = (r: ConversationRow): ConversationListItem => ({ id: r.id, title: r.title ?? "", messageCount: r.message_count, lastMessageAt: toIso(r.last_message_at) });

export async function getAiStatus(): Promise<AiStatus> {
  return withOrdersRead("ai.copilot", async (tx, { role }) => {
    const { sandboxMode } = await loadTenantAi(tx);
    const flag = await tx.execute<{ on: boolean }>(sql`select app.feature_enabled('ai') as on`);
    const base = { enabled: flag[0]?.on ?? false, sandboxMode, views: [...aiRoleViews(role)], routing: describeAiRouting({ tenantSandbox: sandboxMode, env: process.env }), costs: { ...AI_CREDIT_COST } };
    try {
      const rows = await tx.transaction((sp) => sp.execute<{ r: unknown }>(sql`select app.rpc_ai_credit_status() as r`));
      return { ...base, credits: rpcDto<AiCreditStatus>(rows[0]?.r, "rpc_ai_credit_status"), creditsIssue: null };
    } catch (err) {
      // An ended trial or missing plan is a state to show, not a page error.
      const error = mapDbError(err);
      if (error !== "trial_ended" && error !== "no_subscription") throw err;
      return { ...base, credits: null, creditsIssue: { error, detail: dbErrorDetail(err) } };
    }
  });
}

export async function listAiConversations(limit = 30): Promise<ConversationListItem[]> {
  return withOrdersRead("ai.copilot", async (tx) => {
    const rows = await tx.execute<ConversationRow>(sql`
      select id, title, message_count, last_message_at from public.ai_conversations where deleted_at is null
      order by last_message_at desc, id limit ${Math.min(Math.max(Math.trunc(limit) || 30, 1), 100)}`);
    return rows.map(conversation);
  });
}

export async function getAiConversation(id: string): Promise<ConversationDetail | null> {
  return withOrdersRead("ai.copilot", async (tx) => {
    const head = (await tx.execute<ConversationRow>(sql`
      select id, title, message_count, last_message_at from public.ai_conversations where id = ${id}::uuid and deleted_at is null`))[0];
    if (!head) return null;
    const rows = await tx.execute<Parameters<typeof toMessageDto>[0]>(sql`select ${MESSAGE_COLUMNS} from public.ai_messages m where m.conversation_id = ${id}::uuid order by m.seq`);
    return { ...conversation(head), messages: rows.map(toMessageDto) };
  });
}

/** The newest cached digest of a kind; never builds one and never calls a model. */
export async function getLatestAiDigest(kind: DigestKind = "daily"): Promise<DigestDto | null> {
  return withOrdersRead("ai.insights", async (tx) => {
    const rows = await tx.execute<Parameters<typeof toDigestDto>[0]>(sql`
      select ${DIGEST_COLUMNS} from public.ai_insights_digests d where d.kind = ${kind} order by d.digest_date desc limit 1`);
    return rows[0] ? toDigestDto(rows[0]) : null;
  });
}

/** Stored digests of a kind, newest first. Read-only like getLatestAiDigest. */
export async function listAiDigests(kind: DigestKind = "daily", limit = 14): Promise<DigestDto[]> {
  return withOrdersRead("ai.insights", async (tx) => {
    const rows = await tx.execute<Parameters<typeof toDigestDto>[0]>(sql`
      select ${DIGEST_COLUMNS} from public.ai_insights_digests d where d.kind = ${kind}
      order by d.digest_date desc, d.id limit ${Math.min(Math.max(Math.trunc(limit) || 14, 1), 60)}`);
    return rows.map(toDigestDto);
  });
}

export async function listForecastRuns(limit = 20): Promise<ForecastRunListItem[]> {
  return withOrdersRead("ai.forecast", async (tx) => {
    const rows = await tx.execute<Parameters<typeof toRunListItem>[0]>(sql`
      select ${RUN_COLUMNS}, jsonb_build_object('totals', r.result->'totals') as result
      from public.ai_forecast_runs r where r.status = 'completed' and r.result ? 'totals' order by r.created_at desc, r.id limit ${Math.min(Math.max(Math.trunc(limit) || 20, 1), 100)}`);
    return rows.map(toRunListItem);
  });
}

export async function getForecastRun(id: string): Promise<ForecastRunDto | null> {
  return withOrdersRead("ai.forecast", (tx) => loadForecastRun(tx, id));
}

export async function getAiUsageOverview(days = 30): Promise<AiUsageOverview> {
  return withOrdersRead("ai.usage", async (tx) => {
    const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_ai_usage_overview(${usageDaysSchema.parse(days)}::int) as r`);
    return rpcDto<AiUsageOverview>(rows[0]?.r, "rpc_ai_usage_overview");
  });
}

/** getAiUsageOverview for screens that must stay usable when the plan has lapsed: the lapse becomes a note. */
export async function getAiUsageView(days = 30): Promise<{ overview: AiUsageOverview | null; issue: AiTextIssue }> {
  try {
    return { overview: await getAiUsageOverview(days), issue: null };
  } catch (err) {
    const error = mapDbError(err);
    if (error !== "trial_ended" && error !== "no_subscription") throw err;
    return { overview: null, issue: { error, detail: dbErrorDetail(err) } };
  }
}
