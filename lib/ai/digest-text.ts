/** Digest summary shape (written by app.ai_detect_anomalies) and its plain wording. Pure and client-safe. */
export const FINDING_TYPES = ["negative_margin", "rto_spike", "weight_surge", "dead_stock", "overdue_b2b", "expiring_quotes"] as const;
export type FindingType = (typeof FINDING_TYPES)[number];
export type DigestFindingItem = { label: string; value: string | null; link: string; currency?: string } & Record<string, string | number | null | undefined>;
export type DigestFinding = {
  type: FindingType; severity: "info" | "warning" | "critical"; count: number; link: string; total?: string | null; currency?: string; days?: number; items: DigestFindingItem[];
};
export type DigestSummary = { windowDays: number; currency: string; findings: DigestFinding[] };

/** Reads a stored summary. `error` is written when the scheduled check itself failed: no findings, but no all-clear either. */
export function readDigestSummary(stored: unknown): { summary: DigestSummary; failed: boolean } {
  const raw = (stored ?? {}) as Partial<DigestSummary> & { error?: string | null };
  return { summary: { windowDays: raw.windowDays ?? 30, currency: raw.currency ?? "", findings: raw.findings ?? [] }, failed: Boolean(raw.error) };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function sentence(f: DigestFinding): string {
  const top = f.items[0];
  const worst = top ? ` ${top.label}` : "";
  const total = f.total ? `${f.currency ?? ""} ${f.total.replace(/^-/, "")}`.trim() : null;
  switch (f.type) {
    case "negative_margin":
      return `${plural(f.count, "SKU")} lost money after cost and freight${total ? `, ${total} in all` : ""}. Largest loss:${worst}.`;
    case "rto_spike":
      return `${plural(f.count, "courier and pincode pair")} ${f.count === 1 ? "returns" : "return"} far more parcels than usual. Highest:${worst} at ${top?.value ?? "0"}%.`;
    case "weight_surge":
      return `Couriers billed above the booked weight on ${plural(f.count, "shipment")}. Most:${worst}.`;
    case "dead_stock":
      return `${plural(f.count, "SKU")} had no sale in ${f.days ?? 60} days${total ? `, holding ${total} of stock` : ""}. Largest:${worst}.`;
    case "overdue_b2b":
      return `${plural(f.count, "B2B invoice")} ${f.count === 1 ? "is" : "are"} overdue${total ? `, ${total} in your base currency` : ""}. Oldest:${worst}.`;
    case "expiring_quotes":
      return `${plural(f.count, "high-value quote")} ${f.count === 1 ? "expires" : "expire"} within ${f.days ?? 3} days${total ? `, worth ${total}` : ""}. Largest:${worst}.`;
  }
}

export function digestNarrative(summary: DigestSummary): string {
  if (summary.findings.length === 0) return "Nothing unusual found in margins, returns, freight, stock, receivables or quotations.";
  return summary.findings.map(sentence).join(" ").slice(0, 2500);
}
