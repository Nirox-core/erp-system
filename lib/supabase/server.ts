import "server-only";

import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";

import { getAuthEnv } from "@/lib/env";
import { authCookieOptions } from "@/lib/supabase/cookies";

/** Auth calls made while a database transaction is open must not hold it for long. */
export const ACCOUNT_AUTH_TIMEOUT_MS = 10_000;

function fetchWithTimeout(ms: number): typeof fetch {
  return (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(ms) });
}

/** Auth client without cookies: what it does never changes who this browser is signed in as. */
export function createDetachedAuthClient() {
  const env = getAuthEnv();
  return createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, flowType: "implicit" },
    global: { fetch: fetchWithTimeout(ACCOUNT_AUTH_TIMEOUT_MS) },
  });
}

/**
 * Per-request Supabase Auth client bound to the request cookies. Used only for auth
 * (sign-in, sign-out, token verification) — never for table access.
 */
export async function createSupabaseServerClient(options: { timeoutMs?: number } = {}) {
  const env = getAuthEnv();
  const cookieStore = await cookies();
  return createServerClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    ...(options.timeoutMs ? { global: { fetch: fetchWithTimeout(options.timeoutMs) } } : {}),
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
