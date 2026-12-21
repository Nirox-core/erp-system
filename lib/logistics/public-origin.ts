import "server-only";

import { headers } from "next/headers";

import { configuredAppOrigin } from "./routing";

/**
 * Origin for links a signed-in user copies (webhook URL, buyer tracking link). Uses the configured
 * public URL; without one, the host this user's own request arrived on. Background jobs must use
 * configuredAppOrigin() only and never a request header.
 */
export async function copyableOrigin(): Promise<string> {
  const configured = configuredAppOrigin(process.env.NEXT_PUBLIC_APP_URL, process.env.APP_PUBLIC_URL);
  if (configured) return configured;
  const h = await headers();
  const host = h.get("host");
  if (!host) return "";
  const forwarded = h.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const local = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return `${forwarded === "http" || forwarded === "https" ? forwarded : local ? "http" : "https"}://${host}`;
}
