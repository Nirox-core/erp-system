import { createHash, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";
import { z } from "zod";

import { logAnonymousDenial } from "@/lib/auth/guards";
import { SyncWorkerNotConfiguredError } from "@/lib/db/sync-worker";
import { reportJobFailures, reportServerError, type TerminalJobFailure } from "@/lib/email/ops-alerts";
import { CredentialKeyUnavailableError } from "@/lib/marketplace/credentials";
import { runNotificationWorker } from "@/lib/notifications/worker";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const bodySchema = z.object({ limit: z.number().int().min(1).max(25).optional(), scanDue: z.boolean().optional() }).strict();

function secretMatches(header: string | null): boolean {
  const secret = process.env.SYNC_WORKER_SECRET;
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  const a = createHash("sha256").update(header.slice(7)).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

/**
 * Cron entry point for alert delivery (every five minutes, migration 031): raises due SLA / CRM follow-up alerts, then
 * drains the notification outbox (quiet-hours and surge-window sends become due here). Auth is the
 * shared worker secret, never a user session; DB access is the sync_worker login (EXECUTE only).
 */
export async function POST(request: Request): Promise<Response> {
  if (!process.env.SYNC_WORKER_SECRET || process.env.SYNC_WORKER_SECRET.length < 32) {
    console.error("[notify-worker] SYNC_WORKER_SECRET missing or shorter than 32 characters");
    // Same answer as a wrong secret: an anonymous caller must not learn how the server is configured.
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  if (!secretMatches(request.headers.get("authorization"))) {
    await logAnonymousDenial("api.notifications.worker", "unauthenticated");
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  let body: unknown = {};
  const text = await request.text();
  if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      return NextResponse.json({ error: "invalid_input" }, { status: 400, headers: NO_STORE });
    }
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "invalid_input" }, { status: 400, headers: NO_STORE });

  const failures: TerminalJobFailure[] = [];
  try {
    const summary = await runNotificationWorker({ limit: parsed.data.limit ?? 25, tenantId: null, sandboxOnly: false, scanDue: parsed.data.scanDue ?? true, onTerminalFailure: (f) => failures.push(f) });
    return NextResponse.json(summary, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof SyncWorkerNotConfiguredError || err instanceof CredentialKeyUnavailableError) {
      console.error(`[notify-worker] not configured: ${err.name}`);
      await reportServerError(err, "notify-worker");
      return NextResponse.json({ error: "not_configured" }, { status: 503, headers: NO_STORE });
    }
    console.error("[notify-worker] run failed", err instanceof Error ? err.name : typeof err);
    await reportServerError(err, "notify-worker");
    return NextResponse.json({ error: "unexpected" }, { status: 500, headers: NO_STORE });
  } finally {
    // Also after a crash: the jobs before it have failed for good.
    await reportJobFailures(failures);
  }
}
