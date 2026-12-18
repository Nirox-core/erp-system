import "server-only";

import { guardTenantAction } from "@/lib/auth/guards";
import type { TenantSession } from "@/lib/auth/server";
import type { Permission } from "@/lib/auth/rbac";

export const NO_STORE = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;

/** Route-handler guard: verified tenant session + RBAC permission, else 401 / 403 (denial audited by the guard). */
export async function guardRoute(
  permission: Permission,
  target: string
): Promise<{ ok: true; session: TenantSession } | { ok: false; response: Response }> {
  const guard = await guardTenantAction(permission, target);
  if (guard.ok) return guard;
  const status = guard.failure.error === "session_invalid" ? 401 : 403;
  return { ok: false, response: new Response(status === 401 ? "Unauthorized" : "Forbidden", { status, headers: NO_STORE }) };
}

export function textResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { ...NO_STORE, "content-type": "text/plain; charset=utf-8" } });
}

/** ASCII-only filename for Content-Disposition (no quotes / CR / LF reach the header). */
function dispositionName(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "download";
}

export function binaryResponse(
  bytes: Uint8Array,
  contentType: string,
  filename: string,
  disposition: "inline" | "attachment",
  extra: Record<string, string> = {}
): Response {
  const body = new Uint8Array(bytes).buffer;
  return new Response(body, {
    headers: {
      ...NO_STORE,
      ...extra,
      "content-type": contentType,
      "content-length": String(bytes.length),
      "content-disposition": `${disposition}; filename="${dispositionName(filename)}"`,
    },
  });
}
