/**
 * Reads the label route's answer to a `redirect: "manual"` fetch. Browsers hide a redirect behind an
 * opaque response (status 0, no headers), so it is recognised by type, not by status 302. Pure.
 */
export function labelOutcome(res: { type: string; status: number; ok: boolean }): "open" | "pending" | "unavailable" {
  if (res.type === "opaqueredirect" || res.ok) return "open";
  return res.status === 409 ? "pending" : "unavailable";
}
