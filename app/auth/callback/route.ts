import { cookies } from "next/headers";
import { z } from "zod";

import { recordLogin } from "@/lib/auth/record-login";
import { mfaUrl, safeNext } from "@/lib/auth/sign-in-url";
import { IMPERSONATION_COOKIE } from "@/lib/platform/impersonation-cookie";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

const LINK_FAILED = "/forgot-password?error=link_invalid";

const querySchema = z.union([
  // The recovery email template (supabase/templates/recovery.html). Works on any device.
  z.object({ token_hash: z.string().min(20).max(200).regex(/^[\w-]+$/), type: z.literal("recovery") }),
  // Supabase's default link. Works only in the browser that asked for it, which holds the code verifier cookie.
  z.object({ code: z.string().min(8).max(200).regex(/^[\w-]+$/) }),
]);

/** Relative, so no host header can choose the site. The query holds a one-time token: nothing may store or forward it. */
function go(location: string): Response {
  return new Response(null, { status: 303, headers: { location, "cache-control": "private, no-store", "referrer-policy": "no-referrer" } });
}

/** Turns the token of an emailed link into a session (HttpOnly cookies) and opens the page to choose a new password. */
export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const parsed = querySchema.safeParse(Object.fromEntries(params));
  if (!parsed.success) return go(LINK_FAILED);

  const supabase = await createSupabaseServerClient();
  const recovery = "token_hash" in parsed.data;
  const { data, error } =
    "token_hash" in parsed.data
      ? await supabase.auth.verifyOtp({ type: "recovery", token_hash: parsed.data.token_hash })
      : await supabase.auth.exchangeCodeForSession(parsed.data.code);
  if (error || !data.session) {
    console.warn("[auth] emailed link refused", error?.code ?? "no_session");
    return go(LINK_FAILED);
  }

  let login: Awaited<ReturnType<typeof recordLogin>>;
  try {
    login = await recordLogin(data.session.access_token, "emailed_link");
  } catch (err) {
    // Fail closed, as at sign-in: no audit row, no session.
    console.error("[auth] audit write for an emailed link failed; revoking session", err);
    await supabase.auth.signOut({ scope: "local" });
    return go(LINK_FAILED);
  }
  // Support access belongs to the login it was started from.
  const cookieStore = await cookies();
  if (cookieStore.get(IMPERSONATION_COOKIE)) cookieStore.delete(IMPERSONATION_COOKIE);

  const target = recovery ? "/reset-password" : safeNext(params.get("next")) ?? "/reset-password";
  // Supabase Auth changes a password only after the second step when the account has one.
  return go(login.mfa === "challenge" ? mfaUrl("challenge", target) : target);
}
