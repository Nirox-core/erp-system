/** Reads browser CSP reports. Pure. Reports are anonymous input: only a few short, scrubbed fields survive. */
import { z } from "zod";

export const CSP_REPORT_MAX_BYTES = 16 * 1024;
const MAX_REPORTS = 10;

const text = z.string().max(4_000).optional().catch(undefined);
const legacySchema = z.object({
  "csp-report": z.object({ "document-uri": text, "blocked-uri": text, "effective-directive": text, "violated-directive": text, "source-file": text }),
});
const modernSchema = z
  .array(z.object({ type: z.string().max(100), body: z.object({ documentURL: text, blockedURL: text, effectiveDirective: text, sourceFile: text }) }))
  .min(1)
  .max(100);

export type CspReport = { directive: string; blocked: string; page: string; source: string };

/** Host and path only. Queries, tokens of public links and ids are left out. */
export function scrubReportUrl(value: string | undefined): string {
  if (!value) return "-";
  // Keywords such as "inline" and "eval", or a bare scheme such as "data".
  if (/^[a-z-]{1,30}$/.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "invalid";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return url.protocol;
  const path = url.pathname
    .replace(/^\/(quote|track)\/.*/, "/$1/link")
    .split("/")
    .map((part) => (/^[a-z0-9._-]{0,60}$/i.test(part) && !/\d{4}/.test(part) && !/^[a-z0-9_-]{24,}$/i.test(part) ? part : "[id]"))
    .join("/");
  return `${url.host}${path}`.slice(0, 200);
}

const directiveName = (value: string | undefined): string => /^[a-z-]{1,40}/.exec(value ?? "")?.[0] ?? "unknown";

/** Null = not a CSP report. */
export function parseCspReports(body: string): CspReport[] | null {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const legacy = legacySchema.safeParse(json);
  if (legacy.success) {
    const r = legacy.data["csp-report"];
    return [
      {
        directive: directiveName(r["effective-directive"] ?? r["violated-directive"]),
        blocked: scrubReportUrl(r["blocked-uri"]),
        page: scrubReportUrl(r["document-uri"]),
        source: scrubReportUrl(r["source-file"]),
      },
    ];
  }
  const modern = modernSchema.safeParse(json);
  if (!modern.success) return null;
  return modern.data
    .filter((r) => r.type === "csp-violation")
    .slice(0, MAX_REPORTS)
    .map(({ body: r }) => ({
      directive: directiveName(r.effectiveDirective),
      blocked: scrubReportUrl(r.blockedURL),
      page: scrubReportUrl(r.documentURL),
      source: scrubReportUrl(r.sourceFile),
    }));
}
