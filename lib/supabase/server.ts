import "server-only";

import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

import { getAuthEnv } from "@/lib/env";
import { authCookieOptions } from "@/lib/supabase/cookies";

/**
 * Per-request Supabase Auth client bound to the request cookies. Used only for auth
 * (sign-in, sign-out, token verification) — never for table access.
 */
export async function createSupabaseServerClient() {
  const env = getAuthEnv();
  const cookieStore = await cookies();
  return createServerClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          for (const { name, value, options } of cookiesToSet) {
            cookieStore.set(name, value, authCookieOptions(options));
          }
        } catch (err) {
          // Server Components cannot write cookies; middleware refreshes the session instead.
          if (!(err instanceof Error) || !/Cookies can only be modified/i.test(err.message)) {
            throw err;
          }
        }
      },
    },
  });
}
