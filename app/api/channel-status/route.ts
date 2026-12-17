import { NextResponse } from "next/server";

import { guardTenantAction } from "@/lib/auth/guards";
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
  const channels = await getChannelStatuses();
  const syncGuard = await guardTenantAction("channels.sync_logs", "api.channel_status.sync_health");
  const syncHealth = syncGuard.ok ? await getSyncHealth() : null;
  return NextResponse.json({ channels, syncHealth, now: Date.now() }, { headers: NO_STORE });
}
