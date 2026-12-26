/**
 * Reads what a marketplace says inside an HTTP 2xx body. Bulk and GraphQL APIs answer 200 even when they refuse the SKU
 * (Flipkart: "Individual SKUs may have failed"), so the HTTP status alone never makes a listing live. Pure; anything that
 * does not clearly confirm the change is `unconfirmed`, never accepted.
 */
import type { ConnectorDef } from "../registry.ts";
import type { ValidationIssue } from "../types.ts";

export type LiveContract = ConnectorDef["liveContract"];
export type LiveVerdict = { kind: "accepted" } | { kind: "rejected"; issues: ValidationIssue[] } | { kind: "throttled" } | { kind: "unconfirmed" };

const MAX_ISSUES = 50;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(".") || null;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Marketplace error objects -> issues. Warnings are left out: they do not stop a listing. */
export function issuesFrom(...lists: unknown[]): ValidationIssue[] {
  return lists
    .flatMap((l) => (Array.isArray(l) ? l : []))
    .map(record)
    .filter((e): e is Record<string, unknown> => e !== null && text(e.severity)?.toUpperCase() !== "WARNING" && text(e.severity)?.toUpperCase() !== "INFO")
    .slice(0, MAX_ISSUES)
    .map((e) => {
      const code = text(e.code) ?? "listing_rejected";
      return {
        code,
        field: text(e.path) ?? text(e.attribute) ?? text(e.attributeNames) ?? text(e.field),
        message: text(e.description) ?? text(e.message) ?? `Marketplace error ${code}`,
      };
    });
}

function rejected(issues: ValidationIssue[]): LiveVerdict {
  return {
    kind: "rejected",
    issues: issues.length ? issues : [{ code: "listing_rejected", field: null, message: "The marketplace refused the change without a reason" }],
  };
}

/** Shopify answers a rate limit with HTTP 200 and this code. */
function isThrottled(errors: unknown): boolean {
  return Array.isArray(errors) && errors.some((e) => record(record(e)?.extensions)?.code === "THROTTLED");
}

/** Verdict on a create / update / deactivate / inventory call for one SKU. */
export function readWriteResponse(contract: LiveContract, body: unknown, externalSku: string): LiveVerdict {
  const root = record(body);
  if (contract === "woocommerce_v3") return { kind: "accepted" }; // REST: a refusal is a 4xx.
  if (!root || contract === "stub") return { kind: "unconfirmed" };
  if (contract === "flipkart_v3") {
    const entry = record(root[externalSku]);
    const status = text(entry?.status)?.toLowerCase();
    if (status === "success" || status === "warning") return { kind: "accepted" };
    return status === "failure" ? rejected(issuesFrom(entry?.errors, entry?.attribute_errors)) : { kind: "unconfirmed" };
  }
  if (contract === "sp_api") {
    const status = text(root.status)?.toUpperCase();
    const errors = issuesFrom(root.issues);
    if (status === "INVALID" || errors.length > 0) return rejected(errors);
    return status === "ACCEPTED" || status === "VALID" ? { kind: "accepted" } : { kind: "unconfirmed" };
  }
  const top = issuesFrom(root.errors);
  if (top.length > 0) return isThrottled(root.errors) ? { kind: "throttled" } : rejected(top);
  const op = record(Object.values(record(root.data) ?? {})[0]);
  if (!op) return { kind: "unconfirmed" };
  const user = issuesFrom(op.userErrors);
  if (user.length > 0) return rejected(user);
  // Product mutations return the product; the inventory one only its (empty) error list.
  return Array.isArray(op.userErrors) && (!("product" in op) || record(op.product)) ? { kind: "accepted" } : { kind: "unconfirmed" };
}

/** Status in a "get listing" answer; `pending` when the marketplace does not say the listing is on sale. */
export function readListingStatus(contract: LiveContract, body: unknown, externalSku: string): "live" | "inactive" | "rejected" | "pending" {
  const root = record(body);
  if (contract === "flipkart_v3") {
    const status = text(record(record(root?.available)?.[externalSku])?.listing_status)?.toUpperCase();
    return status === "ACTIVE" ? "live" : status === "INACTIVE" ? "inactive" : "pending";
  }
  if (contract === "sp_api") {
    if (issuesFrom(root?.issues).length > 0) return "rejected";
    const summaries = Array.isArray(root?.summaries) ? root.summaries.map(record) : [];
    return summaries.some((s) => Array.isArray(s?.status) && s.status.includes("BUYABLE")) ? "live" : "pending";
  }
  return "pending";
}
