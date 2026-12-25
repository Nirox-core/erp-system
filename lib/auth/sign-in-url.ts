/** Set by middleware on every request: the page path and query being asked for. */
export const REQUEST_PATH_HEADER = "x-oms-path";

export type SignInReason = "idle";

/**
 * Same-origin relative paths only. Blocks //evil.test, /\evil, and control characters
 * (browsers strip tab/newline, turning "/\t/evil.test" into "//evil.test"), then confirms
 * the resolved origin is unchanged.
 */
export function safeNext(value: string | null | undefined): string | null {
  if (!value || !value.startsWith("/") || /[\x00-\x1f\x7f\\]/.test(value) || value.startsWith("//")) return null;
  const base = "http://same-origin.invalid";
  try {
    const resolved = new URL(value, base);
    if (resolved.origin !== base) return null;
    // "/a/..//evil.test" resolves to the path "//evil.test", which a browser reads as another site.
    if (resolved.pathname.startsWith("//")) return null;
    return resolved.pathname + resolved.search + resolved.hash;
  } catch {
    return null;
  }
}

/** `/sign-in` with the way back. `next` is checked again before anything redirects to it. */
export function signInUrl(next: string | null, reason: SignInReason | null = null): string {
  const params = new URLSearchParams();
  const back = safeNext(next);
  if (back && back !== "/" && back.length <= 512 && !/^\/sign-(in|up)(?![\w-])/.test(back)) params.set("next", back);
  if (reason) params.set("reason", reason);
  return params.size > 0 ? `/sign-in?${params}` : "/sign-in";
}
