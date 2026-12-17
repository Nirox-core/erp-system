/**
 * Maps SQLSTATEs raised by Phase 2 RPCs / triggers to stable, i18n-ready error keys.
 * Anything unmapped is unexpected: callers log it and rethrow (no silent swallowing).
 */
export type AppErrorCode =
  | "forbidden"
  | "invalid_input"
  | "session_invalid"
  | "not_found"
  | "quota_exceeded"
  | "trial_ended"
  | "no_subscription"
  | "last_admin"
  | "already_member"
  | "invitation_pending"
  | "same_plan"
  | "plan_too_small"
  | "duplicate"
  | "conflict"
  | "billing_not_configured";

const SQLSTATE_MAP: Record<string, AppErrorCode> = {
  "42501": "forbidden",
  "22023": "invalid_input",
  "22P02": "invalid_input",
  "23514": "invalid_input",
  "28000": "session_invalid",
  OM002: "not_found",
  OM010: "no_subscription",
  OM011: "quota_exceeded",
  OM012: "trial_ended",
  OM013: "last_admin",
  OM014: "already_member",
  OM015: "invitation_pending",
  OM016: "same_plan",
  OM017: "plan_too_small",
  OM018: "billing_not_configured",
  "23505": "duplicate",
  "40001": "conflict",
  "40P01": "conflict",
};

function sqlState(err: unknown): string | null {
  let current: unknown = err;
  // Drizzle may wrap the driver error in `cause`.
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (typeof current === "object" && current !== null && "code" in current) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
    }
    current = typeof current === "object" && current !== null && "cause" in current
      ? (current as { cause?: unknown }).cause
      : null;
  }
  return null;
}

export function mapDbError(err: unknown): AppErrorCode | null {
  const code = sqlState(err);
  return code ? SQLSTATE_MAP[code] ?? null : null;
}

/** Extra context from RAISE ... DETAIL (e.g. which quota). Safe to show: set by our own RPCs. */
export function dbErrorDetail(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (typeof current === "object" && current !== null && "detail" in current) {
      const detail = (current as { detail?: unknown }).detail;
      if (typeof detail === "string" && detail.length <= 200) return detail;
    }
    current = typeof current === "object" && current !== null && "cause" in current
      ? (current as { cause?: unknown }).cause
      : null;
  }
  return null;
}

export type ActionFailure = {
  ok: false;
  error: AppErrorCode;
  detail?: string | null;
  fieldErrors?: Record<string, string[] | undefined>;
};

export type ActionResult = { ok: true } | ActionFailure;
