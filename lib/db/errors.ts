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
  | "plan_downgrade_blocked"
  | "duplicate"
  | "conflict"
  | "billing_not_configured"
  | "insufficient_stock"
  | "idempotency_conflict"
  | "product_in_use"
  | "item_type_locked"
  | "item_type_not_allowed"
  | "transfer_closed"
  | "not_stockable"
  | "stock_count_state"
  | "insufficient_unexpired_stock"
  | "batch_required"
  | "batch_invalid"
  | "expiry_tracking_locked"
  | "stale"
  | "channel_inactive"
  | "listing_conflict"
  | "channel_not_disconnected"
  | "job_not_retryable"
  | "lease_lost"
  | "encryption_unavailable"
  | "worker_unavailable"
  | "invalid_transition"
  | "credit_limit"
  | "document_state"
  | "payment_mismatch"
  | "fx_rate_missing"
  | "price_override"
  | "price_currency"
  | "totals_mismatch"
  | "pos_session"
  | "return_exceeds"
  | "tax_config"
  | "tax_code_in_use"
  | "quote_state"
  | "quote_converted"
  | "margin_approval"
  | "quote_link"
  | "feature_disabled"
  | "pack_mismatch"
  | "pick_list_state"
  | "courier_inactive"
  | "shipment_state"
  | "shipping_route"
  | "shipment_exists"
  | "ndr_state"
  | "rto_state"
  | "return_state"
  | "claim_state"
  | "supplier_return_state"
  | "reminder_cooldown"
  | "reminder_unavailable"
  | "courier_rejected"
  | "rate_limited"
  | "notification_channel_inactive"
  | "messaging_quota"
  | "sandbox_only"
  | "notification_config"
  | "purchase_order_state"
  | "over_receive"
  | "workspace_suspended"
  | "workspace_changed"
  | "impersonation_expired"
  | "impersonation_active"
  | "impersonation_restricted"
  | "supplier_in_use"
  | "reconciliation_state"
  | "platform_target"
  | "ai_credits_exhausted"
  | "ai_sql_rejected"
  | "ai_live_not_enabled"
  | "ai_provider_error"
  | "ai_view_forbidden"
  | "email_not_confirmed"
  | "auth_unavailable"
  | "mfa_required"
  | "mfa_enforced"
  | "india_only"
  | "saved_search_limit"
  | "mfa_state_changed"
  | "invalid_code"
  | "invalid_password"
  | "recovery_code_invalid"
  | "recovery_link_invalid"
  | "recovery_needs_password"
  | "password_unconfirmed";

const SQLSTATE_MAP: Record<string, AppErrorCode> = {
  "42501": "forbidden",
  "22023": "invalid_input",
  "22P02": "invalid_input",
  // A total too large for its column, e.g. a huge purchase price plus extras.
  "22003": "invalid_input",
  "23514": "invalid_input",
  "28000": "session_invalid",
  "23503": "not_found",
  OM001: "insufficient_stock",
  OM002: "not_found",
  OM003: "idempotency_conflict",
  OM010: "no_subscription",
  OM011: "quota_exceeded",
  OM012: "trial_ended",
  OM013: "last_admin",
  OM014: "already_member",
  OM015: "invitation_pending",
  OM016: "same_plan",
  OM017: "plan_too_small",
  OM018: "billing_not_configured",
  OM019: "plan_downgrade_blocked",
  OM020: "product_in_use",
  OM021: "transfer_closed",
  OM022: "not_stockable",
  OM023: "item_type_locked",
  OM024: "item_type_not_allowed",
  OM030: "channel_inactive",
  OM031: "listing_conflict",
  OM032: "channel_not_disconnected",
  OM033: "job_not_retryable",
  OM034: "lease_lost",
  OM035: "stock_count_state",
  OM036: "insufficient_unexpired_stock",
  OM037: "batch_required",
  OM038: "batch_invalid",
  OM039: "expiry_tracking_locked",
  OM040: "invalid_transition",
  OM041: "stale",
  OM042: "credit_limit",
  OM043: "document_state",
  OM044: "payment_mismatch",
  OM045: "fx_rate_missing",
  OM046: "price_override",
  OM047: "totals_mismatch",
  OM048: "pos_session",
  OM049: "return_exceeds",
  OM050: "quote_state",
  OM051: "quote_converted",
  OM052: "margin_approval",
  OM053: "quote_link",
  OM054: "feature_disabled",
  OM055: "pack_mismatch",
  OM056: "pick_list_state",
  OM057: "return_state",
  OM058: "claim_state",
  OM059: "supplier_return_state",
  OM060: "courier_inactive",
  OM061: "shipment_state",
  OM062: "shipping_route",
  OM063: "shipment_exists",
  OM064: "ndr_state",
  OM065: "rto_state",
  OM066: "reminder_cooldown",
  OM067: "reminder_unavailable",
  OM070: "notification_channel_inactive",
  OM071: "messaging_quota",
  OM072: "sandbox_only",
  OM073: "notification_config",
  OM080: "purchase_order_state",
  OM081: "over_receive",
  OM082: "workspace_suspended",
  OM083: "impersonation_expired",
  OM084: "impersonation_active",
  OM085: "impersonation_restricted",
  OM086: "supplier_in_use",
  OM087: "reconciliation_state",
  OM088: "platform_target",
  OM090: "ai_credits_exhausted",
  OM091: "ai_sql_rejected",
  OM092: "ai_live_not_enabled",
  OM093: "ai_provider_error",
  OM094: "ai_view_forbidden",
  OM095: "email_not_confirmed",
  OM096: "mfa_required",
  OM097: "mfa_enforced",
  OM098: "india_only",
  OM099: "saved_search_limit",
  "23505": "duplicate",
  "40001": "conflict",
  "40P01": "conflict",
  "55P03": "conflict",
  "57014": "conflict",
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

/** Success with a payload (ids, replay flag) for actions the UI follows up on. */
export type ActionResultWith<T> = { ok: true; data: T } | ActionFailure;
