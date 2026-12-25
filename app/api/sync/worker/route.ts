import { createHash, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";
import { z } from "zod";

import { logAnonymousDenial } from "@/lib/auth/guards";
import { SyncWorkerNotConfiguredError } from "@/lib/db/sync-worker";
import { reportJobFailures, reportServerError, type TerminalJobFailure } from "@/lib/email/ops-alerts";
import { runSyncWorker } from "@/lib/sync/worker";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const bodySchema = z.object({ limit: z.number().int().min(1).max(50).optional() }).strict();

function secretMatches(header: string | null): boolean {
  const secret = process.env.SYNC_WORKER_SECRET;
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  // Hash both sides so the comparison is constant-time regardless of length.
  const a = createHash("sha256").update(header.slice(7)).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

/**
 * Cron / scheduler entry point for the marketplace sync queue. Authenticated by a shared
 * secret (`Authorization: Bearer $SYNC_WORKER_SECRET`), never by a user session. Fails closed
 * when the secret or the worker DB role is not configured.
 */
export async function POST(request: Request): Promise<Response> {
  if (!process.env.SYNC_WORKER_SECRET || process.env.SYNC_WORKER_SECRET.length < 32) {
    console.error("[sync-worker] SYNC_WORKER_SECRET missing or shorter than 32 characters");
    // Same answer as a wrong secret: an anonymous caller must not learn how the server is configured.
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
  }
  if (!secretMatches(request.headers.get("authorization"))) {
    await logAnonymousDenial("api.sync.worker", "unauthenticated");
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
    const summary = await runSyncWorker({ limit: parsed.data.limit ?? 25, onTerminalFailure: (f) => failures.push(f) });
    return NextResponse.json(summary, { headers: NO_STORE });
  } catch (err) {
    if (err instanceof SyncWorkerNotConfiguredError) {
      console.error("[sync-worker] SYNC_WORKER_DATABASE_URL not configured");
      await reportServerError(err, "sync-worker");
      return NextResponse.json({ error: "not_configured" }, { status: 503, headers: NO_STORE });
    }
    console.error("[sync-worker] run failed", err);
    await reportServerError(err, "sync-worker");
    return NextResponse.json({ error: "unexpected" }, { status: 500, headers: NO_STORE });
  } finally {
    // Also after a crash: the jobs before it have failed for good.
    await reportJobFailures(failures);
  }
}
