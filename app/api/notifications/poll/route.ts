import { NextResponse } from "next/server";

import { guardFailureStatus, guardTenantAction } from "@/lib/auth/guards";
import { withSessionTenant } from "@/lib/db";
import { mapDbError } from "@/lib/db/errors";
import { reportServerErrorLater } from "@/lib/email/ops-alerts";
import { ALERT_POLL_LIMIT, ALERT_POLL_OVERLAP, type AlertPollBody } from "@/lib/notifications/alert-poll";
import { selectAfter, selectLatestSeq, selectUnreadCount } from "@/lib/notifications/queries";
import { pollQuerySchema } from "@/lib/notifications/schemas";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };

/**
 * New alerts since `after`, asked for once a minute by a visible tab. One short transaction, no open connection:
 * a stream would keep a serverless function running, and billed, for as long as a tab is open.
 *
 * `seq` is given out at insert but transactions commit out of order, so the answer reaches ALERT_POLL_OVERLAP
 * numbers back and the browser drops what it already has. Rows are filtered by role in SQL, as in the feed.
 * A support session that has ended answers 204: that page is being left, and it is not an error.
 */
export async function GET(request: Request): Promise<Response> {
  const guard = await guardTenantAction("alerts.view", "api.notifications.poll");
  if (!guard.ok) {
    if (guard.failure.error === "impersonation_expired") return new Response(null, { status: 204, headers: NO_STORE });
    return NextResponse.json({ error: guard.failure.error }, { status: guardFailureStatus(guard.failure), headers: NO_STORE });
  }
  const query = pollQuerySchema.safeParse({ after: new URL(request.url).searchParams.get("after") ?? undefined });
  if (!query.success) return NextResponse.json({ error: "invalid_input" }, { status: 400, headers: NO_STORE });

  try {
    const body = await withSessionTenant(guard.session, async (tx): Promise<AlertPollBody> => {
      // Read before the rows: an alert that commits in between is then above this number, not skipped.
      const latestSeq = await selectLatestSeq(tx);
      const items = await selectAfter(tx, Math.max(0, query.data.after - ALERT_POLL_OVERLAP), ALERT_POLL_LIMIT);
      return { items, unreadCount: await selectUnreadCount(tx), latestSeq, more: items.length === ALERT_POLL_LIMIT };
    });
    return NextResponse.json(body, { headers: NO_STORE });
  } catch (err) {
    const code = mapDbError(err);
    if (code === "impersonation_expired") return new Response(null, { status: 204, headers: NO_STORE });
    if (code === "session_invalid") return NextResponse.json({ error: code }, { status: 401, headers: NO_STORE });
    if (code === "forbidden" || code === "workspace_suspended") return NextResponse.json({ error: code }, { status: 403, headers: NO_STORE });
    console.error("[notifications-poll] read failed", err);
    reportServerErrorLater(err, "route /api/notifications/poll");
    return NextResponse.json({ error: "unexpected" }, { status: 503, headers: NO_STORE });
  }
}
