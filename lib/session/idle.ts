/**
 * Automatic sign-out after inactivity, browser half. Pure rules; components/shell/idle-sign-out.tsx applies them.
 * The limit itself is one row in the database (app.session_policy), which also enforces it.
 */
export const IDLE_WARNING_MS = 5 * 60_000;
/** Activity is reported at most this often. app.session_policy.idle_grace (3 minutes) must stay above it. */
export const ACTIVITY_REPORT_MS = 2 * 60_000;

/** Shared by all tabs of this browser. */
export const LAST_ACTIVITY_KEY = "oms_last_activity";
export const LAST_REPORT_KEY = "oms_last_activity_report";
/** The limit the server last answered with. */
export const LIMIT_KEY = "oms_idle_limit";
/** In sessionStorage: this tab is being reloaded by a timer or by another tab, which is not activity. */
export const AUTO_RELOAD_KEY = "oms_auto_reload";
/** Written by the sign-in page, which only renders its form when nobody is signed in. */
export const SIGNED_OUT_KEY = "oms_signed_out";

export type IdlePhase = { phase: "active" | "warning"; remainingMs: number } | { phase: "expired"; remainingMs: 0 };

export function idlePhase(now: number, lastActivity: number, timeoutMs: number): IdlePhase {
  // A clock that was set back must not stretch the session.
  const remainingMs = Math.min(timeoutMs, lastActivity + timeoutMs - now);
  if (remainingMs <= 0) return { phase: "expired", remainingMs: 0 };
  return { phase: remainingMs <= IDLE_WARNING_MS ? "warning" : "active", remainingMs };
}

export function shouldReport(now: number, lastReport: number | null): boolean {
  return lastReport === null || now - lastReport >= ACTIVITY_REPORT_MS || lastReport > now;
}

/**
 * A report that did not arrive is sent again by itself, but only for a while: a late one would count as activity
 * now, and stretch the session by the time in between.
 */
export const REPORT_AGAIN_FOR_MS = 10 * 60_000;

/** `4:05` */
export function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function parseStamp(value: string | null): number | null {
  const n = value === null ? Number.NaN : Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
