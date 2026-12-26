/**
 * Publish / update succeed only when the marketplace says the listing is live. An adapter call that went through but
 * reports `rejected`, `inactive` or `pending` becomes a failure here, so the listing ends as "Action required".
 */
import { adapterFailure, type AdapterResult, type ListingStatusResult, type ValidationIssue } from "../../adapters/marketplace/types.ts";

import { sanitizeAdapterMessage } from "./sanitize.ts";

export function requireLive(result: AdapterResult<ListingStatusResult>): AdapterResult<ListingStatusResult> {
  if (!result.ok || result.data.status === "live") return result;
  const { status, issues } = result.data;
  const extra = { httpStatus: result.httpStatus, ...(issues.length ? { issues } : {}) };
  if (status === "rejected") {
    return adapterFailure("validation_failed", issues.map((i) => i.message).join("; ") || "The marketplace refused the listing", false, extra);
  }
  return adapterFailure("adapter_error", status === "pending" ? "The marketplace has not confirmed the listing yet" : "The marketplace reports the listing as inactive", false, extra);
}

/** sync_logs.payload holds 8192 characters, and the job result is saved with it: a longer refusal could not be stored at all. */
const MAX_ISSUES_CHARS = 5000;

/** Issues as they are stored: scrubbed, and as many as fit. The first ones matter most, so the rest is dropped. */
export function storableIssues(issues: ValidationIssue[]): ValidationIssue[] {
  const kept: ValidationIssue[] = [];
  let size = 0;
  for (const i of issues.slice(0, 50)) {
    const issue = {
      code: sanitizeAdapterMessage(sanitizeAdapterMessage(i.code).slice(0, 60)) || "unknown",
      field: i.field === null ? null : sanitizeAdapterMessage(sanitizeAdapterMessage(i.field).slice(0, 60)) || null,
      message: sanitizeAdapterMessage(i.message),
    };
    size += JSON.stringify(issue).length + 10;
    if (size > MAX_ISSUES_CHARS) break;
    kept.push(issue);
  }
  return kept;
}
