import { parseResetLink, RESET_CONFIRM_PATH, RESET_LINK_FAILED_PATH, storeResetLink } from "@/lib/auth/reset-link";

export const dynamic = "force-dynamic";

/** Relative, so no host header can choose the site. The query holds a one-time token: nothing may store or forward it. */
function go(location: string): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "private, no-store", "referrer-policy": "no-referrer" } });
}

/**
 * Where emailed links arrive. Opening one changes nothing: mail scanners and link previews open links too, and would use
 * up a token that works once. It moves from the address into an HttpOnly cookie, and only the button on the next page
 * spends it (confirmResetLinkAction).
 */
export async function GET(request: Request): Promise<Response> {
  const link = parseResetLink(Object.fromEntries(new URL(request.url).searchParams));
  if (!link) return go(RESET_LINK_FAILED_PATH);
  await storeResetLink(link);
  return go(RESET_CONFIRM_PATH);
}
