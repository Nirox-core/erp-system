import { cookies } from "next/headers";

import { getServerSessionContext } from "@/lib/auth/server";
import { NO_STORE } from "@/lib/documents/route-helpers";
import { endImpersonation } from "@/lib/platform/impersonation";
import { IMPERSONATION_COOKIE } from "@/lib/platform/impersonation-cookie";

export const dynamic = "force-dynamic";

/**
 * Pages redirect here once a support session is expired or revoked. A live session is never touched,
 * so a cross-site link to this GET cannot end one.
 */
export async function GET(): Promise<Response> {
  const session = await getServerSessionContext();
  if (session.impersonationEnded && session.accessToken) {
    try {
      // Only lapsed rows: a session opened from another browser stays open.
      await endImpersonation(session.accessToken, "expired");
    } catch (err) {
      // The session is already dead for every request; its closing audit row is written on the next start.
      console.error("[impersonation] closing an ended session failed", err);
    }
    (await cookies()).delete(IMPERSONATION_COOKIE);
  }
  return new Response(null, { status: 303, headers: { ...NO_STORE, location: session.userId ? "/dashboard" : "/sign-in" } });
}
