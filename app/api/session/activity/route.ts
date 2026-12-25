import { NextResponse } from "next/server";

import { getServerSessionContext } from "@/lib/auth/server";
import { mapDbError } from "@/lib/db/errors";
import { touchSession } from "@/lib/db/pool";
import { reportServerErrorLater } from "@/lib/email/ops-alerts";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "private, no-store", "x-content-type-options": "nosniff" };

/**
 * The browser reports a click, a key press or an opened page here (at most every two minutes). This is the only
 * thing that keeps a session alive: background checks do not count. Nothing is audited, because nothing changes
 * for the workspace. Answers with the inactivity limit, which lives in the database.
 */
export async function POST(): Promise<Response> {
  const session = await getServerSessionContext();
  if (session.uncertain && !session.endedByInactivity) {
    return NextResponse.json({ error: "unexpected" }, { status: 503, headers: NO_STORE });
  }
  if (!session.accessToken) {
    return NextResponse.json({ error: "session_invalid", idle: session.endedByInactivity }, { status: 401, headers: NO_STORE });
  }
  try {
    return NextResponse.json({ idleTimeoutSeconds: await touchSession(session.accessToken) }, { headers: NO_STORE });
  } catch (err) {
    if (mapDbError(err) === "session_invalid") {
      return NextResponse.json({ error: "session_invalid", idle: false }, { status: 401, headers: NO_STORE });
    }
    console.error("[session-activity] could not record activity", err);
    reportServerErrorLater(err, "route /api/session/activity");
    return NextResponse.json({ error: "unexpected" }, { status: 503, headers: NO_STORE });
  }
}
