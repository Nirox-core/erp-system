import { clientAddress } from "@/lib/auth/client-address";
import { rateLimitedResponse } from "@/lib/auth/rate-limit";
import { createRateLimiter } from "@/lib/crm/rate-limit";
import { readBoundedBody } from "@/lib/notifications/webhook-route";
import { CSP_REPORT_MAX_BYTES, parseCspReports } from "@/lib/security/csp-report";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" };
const perClient = createRateLimiter({ max: 20 });
/** Bounds the log of this instance whatever the number of clients. */
const perInstance = createRateLimiter({ max: 200 });

/** Where browsers report what the content security policy would block. Anonymous: it only writes a short log line, nothing else. */
export async function POST(request: Request): Promise<Response> {
  if (!perClient.take(await clientAddress()) || !perInstance.take("all")) return rateLimitedResponse(60);
  const body = await readBoundedBody(request, CSP_REPORT_MAX_BYTES);
  if (body === null) return new Response(null, { status: 413, headers: NO_STORE });
  const reports = parseCspReports(body);
  if (!reports) return new Response(null, { status: 400, headers: NO_STORE });
  for (const report of reports) console.warn(`[csp-report] ${JSON.stringify(report)}`);
  return new Response(null, { status: 204, headers: NO_STORE });
}
