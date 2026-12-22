import "server-only";

import { sql } from "drizzle-orm";

import { withTenant } from "@/lib/db";

export type MeteredQuota = { used: number; limit: number | null };

/** Part 2 read: WhatsApp + SMS share usage_counters.metered_messages for the current month. */
export async function getMeteredMessagingQuota(): Promise<MeteredQuota> {
  return withTenant(async (tx) => {
    const rows = await tx.execute<{ used_value: number; limit_value: number | null }>(sql`
      select u.used_value, u.limit_value
      from public.usage_counters u
      where u.metric_key = 'metered_messages'
        and u.period_start <= now() and u.period_end > now()
      limit 1`);
    const row = rows[0];
    return { used: row?.used_value ?? 0, limit: row?.limit_value ?? null };
  });
}