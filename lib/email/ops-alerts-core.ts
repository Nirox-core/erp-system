/** Pure half of the operator alerts: what an email may contain, and which errors count as the same problem. */
import { createHash } from "node:crypto";

export type OpsAlertKind = "app_error" | "job_failed";
export type OpsAlert = { kind: OpsAlertKind; /** Same value = same problem. */ key: string; subject: string; lines: string[] };

/** One job that will not be tried again. */
export type TerminalJobFailure = { queue: "marketplace" | "courier" | "notifications"; jobType: string; errorCode: string; jobId: string };

const quoted = (value: string, keep: RegExp, mark: string) => (keep.test(value) ? `${mark}${value}${mark}` : `${mark}[value]${mark}`);

/** Error text without anything that could be a secret, a person's data or a bound SQL value. */
export function scrubErrorText(text: string): string {
  return text
    // Drizzle puts the statement and its values into the message.
    .replace(/failed query:[\s\S]*/i, "Failed query [sql removed]")
    .replace(/\bparams:[\s\S]*/i, "[params removed]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, "[url]")
    .replace(/\b(bearer|basic)\s+[^\s,;]+/gi, "$1 [removed]")
    .replace(/\b([\w-]*(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|authorization|cookie))\b["']?\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;&]+)/gi, "$1=[removed]")
    .replace(/[^\s@"'<>(),;]+@[^\s@"'<>(),;]+\.[a-z]{2,}/gi, "[email]")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[id]")
    .replace(/[A-Za-z0-9+/_.-]{32,}={0,2}/g, "[removed]")
    .replace(/"([^"]*)"/g, (_, v: string) => quoted(v, /^[a-z0-9]+(_[a-z0-9]+)+$/, '"'))
    .replace(/'([^']*)'/g, (_, v: string) => quoted(v, /^[A-Za-z_$][A-Za-z_$]{0,39}$/, "'"))
    .replace(/=\(([^)]*)\)/g, "=([value])")
    .replace(/\+?\d[\d\s-]{5,}\d/g, "[number]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** Function, file and line of the first frames. Folder names above the project are dropped. */
function stackFrames(stack: string | undefined): string[] {
  const out: string[] = [];
  for (const line of (stack ?? "").split("\n")) {
    const m = /^\s+at (?:(?:async )?([\w$.<>\[\] ]{1,80}) \()?(?:file:\/\/)?([^()?]+):(\d+):\d+\)?$/.exec(line);
    if (!m) continue;
    const file = (m[2] ?? "").replace(/\\/g, "/").split("/").slice(-3).join("/").slice(-120);
    out.push(`${m[1]?.trim() ?? "(anonymous)"} ${file}:${m[3]}`);
    if (out.length === 5) break;
  }
  return out;
}

const word = (value: unknown): string | null => (typeof value === "string" && /^[\w.-]{1,60}$/.test(value) ? value : null);

/**
 * Not a fault of the server: a closed browser tab, or a page of someone who is signed out or has no workspace.
 * The layout sends that person on; the page beside it has already started and is refused.
 */
export function isExpectedError(err: unknown): boolean {
  return err instanceof Error && ["AbortError", "ResponseAborted", "NoTenantSessionError"].includes(err.name);
}

export function errorAlert(err: unknown, where: string): OpsAlert {
  const name = err instanceof Error ? word(err.name) ?? "Error" : `Thrown ${typeof err}`;
  const code = err && typeof err === "object" && "code" in err ? word(err.code) : null;
  const digest = err && typeof err === "object" && "digest" in err ? word(err.digest) : null;
  const message = scrubErrorText(err instanceof Error ? err.message : typeof err === "string" ? err : "");
  const frames = stackFrames(err instanceof Error ? err.stack : undefined);
  const place = where.replace(/[^\w ./:()[\]-]/g, "").slice(0, 120) || "unknown";
  return {
    kind: "app_error",
    // Numbers differ between two cases of the same problem.
    key: [place, name, code ?? "", message.replace(/\d+/g, "#"), frames[0]?.replace(/:\d+$/, "") ?? ""].join("|"),
    subject: `App error: ${name} in ${place}`,
    lines: [
      `Where: ${place}`,
      `Error: ${name}${code ? ` (${code})` : ""}${message ? `: ${message}` : ""}`,
      ...(digest ? [`Reference in the server log: ${digest}`] : []),
      ...(frames.length > 0 ? ["", "Code:", ...frames.map((f) => `  ${f}`)] : []),
    ],
  };
}

/** One alert per queue and job type, however many jobs failed. */
export function jobFailureAlerts(failures: readonly TerminalJobFailure[]): OpsAlert[] {
  const groups = new Map<string, TerminalJobFailure[]>();
  for (const f of failures) {
    const key = `${f.queue}:${word(f.jobType) ?? "unknown"}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups].map(([key, list]) => {
    const codes = [...new Set(list.map((f) => word(f.errorCode) ?? "unknown"))].slice(0, 5);
    return {
      kind: "job_failed" as const,
      key,
      subject: `Background job failed: ${key}`,
      lines: [
        `Job: ${key}`,
        `Failed for good in this run: ${list.length}`,
        `Reason: ${codes.join(", ")}`,
        `First job id: ${word(list[0]?.jobId) ?? "unknown"}`,
        "",
        "See /admin/jobs. Jobs can be started again from there.",
      ],
    };
  });
}

export function alertFingerprint(alert: Pick<OpsAlert, "kind" | "key">): string {
  return createHash("sha256").update(`${alert.kind}|${alert.key}`).digest("hex");
}

/** Stands in for Postgres while Postgres itself is the problem. Per server instance. */
export function createMemoryDedupe(windowMs = 30 * 60_000, maxKeys = 200): (fingerprint: string, now?: number) => boolean {
  const sent = new Map<string, number>();
  return (fingerprint, now = Date.now()) => {
    const last = sent.get(fingerprint);
    if (last !== undefined && now - last < windowMs) return false;
    for (const [key, at] of sent) if (now - at >= windowMs) sent.delete(key);
    // Full: many different problems at once. The emails already sent say enough.
    if (sent.size >= maxKeys) return false;
    sent.set(fingerprint, now);
    return true;
  };
}
