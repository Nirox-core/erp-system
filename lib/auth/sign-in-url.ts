/** Set by middleware on every request: the page path and query being asked for. */
export const REQUEST_PATH_HEADER = "x-oms-path";

export type SignInReason = "idle";

/** Longer addresses are dropped: the sign-in form refuses them, and signing in matters more than the way back. */
export const NEXT_MAX_LENGTH = 512;

/**
 * Same-origin relative paths only. Blocks //evil.test, /\evil, and control characters
 * (browsers strip tab/newline, turning "/\t/evil.test" into "//evil.test"), then confirms
 * the resolved origin is unchanged. The same characters percent-encoded in the path ("/%09/evil.test", "/%5Cevil.test",
 * "/%2Fevil.test") stay on this site, but no page here has them: refused, in case something decodes them once more.
 */
export function safeNext(value: string | null | undefined): string | null {
  if (!value || value.length > NEXT_MAX_LENGTH || !value.startsWith("/") || /[\x00-\x1f\x7f\\]/.test(value) || value.startsWith("//")) return null;
  const base = "http://same-origin.invalid";
  try {
    const resolved = new URL(value, base);
    if (resolved.origin !== base) return null;
    // "/a/..//evil.test" resolves to the path "//evil.test", which a browser reads as another site.
    if (/^\/(\/|%2f)|%([01][0-9a-f]|7f|5c)/i.test(resolved.pathname)) return null;
    const path = resolved.pathname + resolved.search + resolved.hash;
    return path.length <= NEXT_MAX_LENGTH ? path : null;
  } catch {
    return null;
  }
}

/** "challenge": enter a code from the authenticator app. "setup": the role needs one and none is connected yet. */
export type MfaState = "ok" | "challenge" | "setup";

export const MFA_CHALLENGE_PATH = "/mfa-challenge";
export const MFA_SETUP_PATH = "/mfa-setup";

/** The page for a pending second step, with the way back. `next` is checked again before anything redirects to it. */
export function mfaUrl(state: Exclude<MfaState, "ok">, next: string | null = null): string {
  const path = state === "setup" ? MFA_SETUP_PATH : MFA_CHALLENGE_PATH;
  const back = safeNext(next);
  if (!back || back === "/" || /^\/(sign-(in|up)|mfa-(challenge|setup))(?![\w-])/.test(back)) return path;
  return `${path}?${new URLSearchParams({ next: back })}`;
}

/** `/sign-in` with the way back. `next` is checked again before anything redirects to it. */
export function signInUrl(next: string | null, reason: SignInReason | null = null): string {
  const params = new URLSearchParams();
  const back = safeNext(next);
  if (back && back !== "/" && !/^\/sign-(in|up)(?![\w-])/.test(back)) params.set("next", back);
  if (reason) params.set("reason", reason);
  return params.size > 0 ? `/sign-in?${params}` : "/sign-in";
}
