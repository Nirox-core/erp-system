/**
 * Self-service plan switching rules (pure; unit-tested). Mirrors the check order of
 * app.rpc_change_plan (migration 021), which stays the authority: platform-managed (42501),
 * current plan (OM016), downgrade (OM019), live billing (OM018).
 */
export type PlanSwitchBlockedReason =
  | "current"
  | "downgrade_blocked"
  | "live_billing_required"
  | "platform_managed"
  | "no_subscription";

export type CurrentPlan = { code: string; status: string; isInternal: boolean; tierRank: number } | null;

export function planSwitchBlockedReason(
  target: { code: string; tierRank: number },
  current: CurrentPlan,
  sandboxMode: boolean
): PlanSwitchBlockedReason | null {
  if (!current) return "no_subscription";
  if (current.isInternal) return "platform_managed";
  if (current.code === target.code && current.status === "active") return "current";
  if (target.tierRank < current.tierRank) return "downgrade_blocked";
  if (!sandboxMode) return "live_billing_required";
  return null;
}
