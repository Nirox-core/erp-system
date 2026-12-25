import { getClient } from "@/lib/db/pool";
import { answersInTime, healthResponse } from "@/lib/health";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** One question at a time, however many callers: an anonymous flood cannot use up the connection pool. */
let probe: Promise<unknown> | null = null;

async function askDatabase(): Promise<void> {
  await getClient()`select 1`;
}

/** For an uptime monitor: does this instance answer, and does it reach Postgres (as the restricted app login)? */
export async function GET(): Promise<Response> {
  probe ??= askDatabase().finally(() => {
    probe = null;
  });
  const result = await answersInTime(probe);
  if (!result.ok) console.error("[health] database check failed:", result.reason);
  return healthResponse(result.ok);
}
