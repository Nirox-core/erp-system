import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { closeIdleSession, getServerSessionContext } from "@/lib/auth/server";
import { reportServerErrorLater } from "@/lib/email/ops-alerts";
import { IMPERSONATION_COOKIE } from "@/lib/platform/impersonation-cookie";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };

/**
 * The browser's inactivity countdown ran out. Postgres decides: it ends the session and writes the audit row only
 * if it has seen no activity either, and says `signedOut: false` when another tab was used in the meantime.
 */
export async function POST(): Promise<Response> {
  const session = await getServerSessionContext();
  // Signing out at Auth now would end the session without its audit row. The browser asks again.
  if (session.uncertain) return NextResponse.json({ error: "unexpected" }, { status: 503, headers: NO_STORE });
  if (session.accessToken) {
    try {
      if ((await closeIdleSession(session.accessToken)) === "active") {
        return NextResponse.json({ signedOut: false }, { headers: NO_STORE });
      }
    } catch (err) {
      console.error("[session-idle] could not end the session", err);
      reportServerErrorLater(err, "route /api/session/idle");
      return NextResponse.json({ error: "unexpected" }, { status: 503, headers: NO_STORE });
    }
  }
  // The session is gone in the database. This drops what is left of it in the browser.
  const supabase = await createSupabaseServerClient();
  const { error } = await supabase.auth.signOut({ scope: "local" });
  if (error) console.error("[session-idle] cookie clean-up failed", error.message);
  const cookieStore = await cookies();
  // Only if this request carried it: a form on another site sends no cookies, and must not be able to drop this one.
  if (cookieStore.get(IMPERSONATION_COOKIE)) cookieStore.delete(IMPERSONATION_COOKIE);
  return NextResponse.json({ signedOut: true }, { headers: NO_STORE });
}
