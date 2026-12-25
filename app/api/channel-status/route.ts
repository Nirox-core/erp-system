import { NextResponse } from "next/server";

import { guardTenantAction } from "@/lib/auth/guards";
import { getServerSessionContext } from "@/lib/auth/server";
import { getSyncHealth } from "@/lib/marketplace/queries";
import { getChannelStatuses } from "@/lib/tenant/queries";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };

/** Tenant-scoped channel health for the live sync pill (RLS via withTenant). */
export async function GET(): Promise<Response> {
  const guard = await guardTenantAction("dashboard.view", "api.channel_status");
  if (!guard.ok) {
    const status = guard.failure.error === "session_invalid" ? 401 : 403;
    return NextResponse.json({ error: guard.failure.error }, { status, headers: NO_STORE });
  }
  try {
    const channels = await getChannelStatuses();
    const syncGuard = await guardTenantAction("channels.sync_logs", "api.channel_status.sync_health");
    const syncHealth = syncGuard.ok ? await getSyncHealth() : null;
    return NextResponse.json({ channels, syncHealth, now: Date.now() }, { headers: NO_STORE });
  } catch (err) {
    // Signed out (by another tab, or by inactivity) while this request was running. A query helper may have turned
    // that into "forbidden", so ask again instead of reading the error.
    const session = await getServerSessionContext();
    if (!session.userId && !session.uncertain) return NextResponse.json({ error: "session_invalid" }, { status: 401, headers: NO_STORE });
    throw err;
  }
}
