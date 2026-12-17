import { NextResponse } from "next/server";

import { guardTenantAction } from "@/lib/auth/guards";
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
  return NextResponse.json({ channels, now: Date.now() }, { headers: NO_STORE });
}
