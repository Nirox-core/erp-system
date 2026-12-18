import { StatusBadge } from "@/components/status-badge";

type Tone = "neutral" | "info" | "success" | "warning" | "danger";

export function quoteTone(status: string, expired: boolean): Tone {
  if (expired) return "danger";
  switch (status) {
    case "accepted":
    case "converted":
      return "success";
    case "pending_margin_approval":
    case "revision_requested":
      return "warning";
    case "sent":
    case "approved":
      return "info";
    default:
      return "neutral";
  }
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function isExpiring(expiresAt: string | null, expired: boolean, nowMs: number, status: string): boolean {
  if (expired || !expiresAt) return false;
  if (status !== "sent" && status !== "revision_requested") return false;
  const at = new Date(expiresAt).getTime();
  if (Number.isNaN(at)) return false;
  return at >= nowMs && at - nowMs <= WEEK_MS;
}

export function QuoteStatusBadges({
  status,
  expired,
  expiring,
  pending,
  statusLabel,
  expiredLabel,
  expiringLabel,
  pendingLabel,
}: {
  status: string;
  expired: boolean;
  expiring: boolean;
  pending: boolean;
  statusLabel: string;
  expiredLabel: string;
  expiringLabel: string;
  pendingLabel: string;
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <StatusBadge tone={quoteTone(status, expired)}>{expired ? expiredLabel : statusLabel}</StatusBadge>
      {expiring ? <StatusBadge tone="warning">{expiringLabel}</StatusBadge> : null}
      {pending ? <StatusBadge tone="warning">{pendingLabel}</StatusBadge> : null}
    </span>
  );
}
