import type { CookieOptions } from "@supabase/ssr";

/**
 * How long the browser keeps the sign-in cookies. They are written again at every token refresh (hourly while
 * the app is used). Must stay above the longest inactivity limit in app.session_policy (8 hours).
 */
export const AUTH_COOKIE_MAX_AGE_SECONDS = 12 * 60 * 60;

/**
 * Options for the Supabase sign-in cookies. The browser never talks to Supabase itself, so page scripts have no
 * reason to read them. @supabase/ssr always writes a 400-day max-age, whatever `cookieOptions` says, which is why
 * this is applied when a cookie is written. A max-age of 0 is a removal and stays one.
 */
export function authCookieOptions(options: CookieOptions): NonNullable<CookieOptions> {
  return {
    ...options,
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: Math.min(options?.maxAge ?? AUTH_COOKIE_MAX_AGE_SECONDS, AUTH_COOKIE_MAX_AGE_SECONDS),
  };
}
