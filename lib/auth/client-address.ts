import "server-only";

import { headers } from "next/headers";

import { clientAddressGroup } from "./rate-limit-core";

/**
 * Who is calling: an IPv4 address or an IPv6 network. The attempt limits and the limits on anonymous audit rows both use it,
 * so they always mean the same "one client". On Vercel the platform writes both headers itself, so a client cannot choose
 * them. On another host the proxy in front must overwrite x-forwarded-for; until then only the limit per email address holds.
 */
export async function clientAddress(): Promise<string> {
  const h = await headers();
  const forwarded = (process.env.VERCEL ? h.get("x-vercel-forwarded-for") : null) ?? h.get("x-forwarded-for") ?? h.get("x-real-ip") ?? "";
  return clientAddressGroup(forwarded.split(",")[0] ?? "");
}
