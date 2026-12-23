/**
 * Deterministic AI simulator: no network, same input -> same output. For the Copilot it writes real SQL over the
 * six analytics views, so tables and charts show the workspace's own rows. Its wording comes from the caller's
 * deterministic text, so it never states a number the system did not compute.
 *
 * Triggers (anywhere in a question, listing note or bill file name):
 *   [sandbox:error]      provider outage            -> OM093 unavailable
 *   [sandbox:schema]     schema_enforcement_failed  -> OM093 schema_enforcement_failed
 *   [sandbox:refusal]    provider refusal           -> OM093 refusal
 *   [sandbox:bad-sql]    writes DELETE every time   -> OM091
 *   [sandbox:retry-sql]  bad SQL once, then valid   -> success after the retry
 *   [sandbox:forbidden]  queries a view outside the role -> OM094
 *   [sandbox:not-a-bill] bill OCR finds no bill
 */
import type { BillExtraction, CopilotPlan, ListingDraftOutput } from "../../lib/ai/contracts.ts";
import { AI_VIEW_NAMES } from "../../lib/ai/views.ts";
import { UNITS, divRound, formatUnits, parseUnits } from "../../lib/money/decimal.ts";
import { seededInt } from "../../lib/reconciliation/seeded.ts";
import { AiProviderFailure, type AiAllowlistedView, type AiProviderAdapter } from "./types.ts";

export type SandboxHints =
  | { kind: "plan"; question: string; views: readonly AiAllowlistedView[]; retry: boolean }
  /** Text or notes the caller already derived from real data. */
  | { kind: "echo"; trigger: string; output: unknown }
  | { kind: "listing"; note: string; family: string; product: { name: string; brand: string | null; category: string | null; hsnSac: string | null; description: string | null; barcode: string | null } }
  | { kind: "bill"; fileName: string; seed: string; today: string; currency: string; supplierName: string | null; products: { sku: string; name: string; hsnSac: string | null; cost: string | null }[] };

type Template = { view: AiAllowlistedView; words: RegExp; title: string; sql: string; chart: CopilotPlan["chart"] };

/** First match wins, so specific questions come before general ones. */
const TEMPLATES: readonly Template[] = [
  {
    view: "v_sku_profitability", words: /negative|\blos(e|es|ing|s|ses|t)\b|leak|worst|unprofitable/i, title: "SKUs losing money in the last 30 days",
    sql: "SELECT sku, name, revenue_30d, freight_30d, net_profit_30d, net_margin_pct_30d FROM v_sku_profitability WHERE net_profit_30d < 0 ORDER BY net_profit_30d ASC, sku LIMIT 20",
    chart: { type: "bar", x: "sku", series: ["net_profit_30d"] },
  },
  {
    view: "v_b2b_receivables_aging", words: /aging|ageing|bucket/i, title: "Unpaid B2B balance by age",
    sql: "SELECT aging_bucket, currency, SUM(balance_due) AS balance_due, COUNT(*) AS invoices FROM v_b2b_receivables_aging GROUP BY aging_bucket, currency ORDER BY currency, MIN(days_overdue), aging_bucket",
    chart: { type: "pie", x: "aging_bucket", series: ["balance_due"] },
  },
  {
    view: "v_b2b_receivables_aging", words: /overdue|receivable|owe|unpaid|b2b|credit customer|outstanding/i, title: "Overdue B2B invoices",
    sql: "SELECT account_name, invoice_number, currency, balance_due, days_overdue, due_date FROM v_b2b_receivables_aging WHERE days_overdue > 0 ORDER BY days_overdue DESC, invoice_number LIMIT 50",
    chart: { type: "bar", x: "invoice_number", series: ["balance_due"] },
  },
  {
    view: "v_freight_variances", words: /(freight|courier|weight|shipping).*(trend|over time|daily|by day)/i, title: "Billed and expected freight by day",
    sql: "SELECT date_trunc('day', billed_at) AS day, currency, SUM(expected_amount) AS expected, SUM(billed_amount) AS billed FROM v_freight_variances WHERE billed_at IS NOT NULL GROUP BY date_trunc('day', billed_at), currency ORDER BY day LIMIT 90",
    chart: { type: "area", x: "day", series: ["expected", "billed"] },
  },
  {
    view: "v_freight_variances", words: /freight|courier|weight|overcharg|shipping|cod/i, title: "Freight billed against booked, by courier",
    sql: "SELECT carrier, currency, COUNT(*) AS shipments, SUM(expected_amount) AS expected, SUM(billed_amount) AS billed, SUM(variance) AS variance FROM v_freight_variances GROUP BY carrier, currency ORDER BY variance DESC NULLS LAST, carrier",
    chart: { type: "bar", x: "carrier", series: ["expected", "billed"] },
  },
  {
    view: "v_channel_rto_metrics", words: /rto|return|channel|cancel|deliver/i, title: "Return-to-origin rate by channel",
    sql: "SELECT channel, order_count, delivered_count, rto_count, rto_rate_pct FROM v_channel_rto_metrics ORDER BY rto_rate_pct DESC NULLS LAST, channel",
    chart: { type: "bar", x: "channel", series: ["rto_rate_pct"] },
  },
  {
    view: "v_crm_quote_funnel", words: /quot|pipeline|funnel|crm|deal|expir/i, title: "Quotation pipeline by status",
    sql: "SELECT status, quote_count, pipeline_value, expiring_7d_count, expiring_7d_value FROM v_crm_quote_funnel ORDER BY pipeline_value DESC NULLS LAST, status",
    chart: { type: "bar", x: "status", series: ["pipeline_value"] },
  },
  {
    view: "v_inventory_velocity", words: /dead|slow|not sold|unsold|idle/i, title: "Stock with no sales in 90 days",
    sql: "SELECT sku, name, available_qty, reserved_qty, last_movement_at FROM v_inventory_velocity WHERE units_sold_90d = 0 AND available_qty > 0 ORDER BY available_qty DESC, sku LIMIT 50",
    chart: { type: "bar", x: "sku", series: ["available_qty"] },
  },
  {
    view: "v_inventory_velocity", words: /stock|cover|run out|reorder|inventory|velocity|fast|units/i, title: "SKUs that run out soonest",
    sql: "SELECT sku, name, available_qty, avg_daily_units_30d, days_of_cover FROM v_inventory_velocity WHERE days_of_cover IS NOT NULL ORDER BY days_of_cover ASC, sku LIMIT 20",
    chart: { type: "bar", x: "sku", series: ["days_of_cover"] },
  },
  {
    view: "v_sku_profitability", words: /profit|margin|revenue|sku|product|sell|sales|best|top|combo|bundle/i, title: "Net profit by SKU in the last 30 days",
    sql: "SELECT sku, name, units_sold_30d, revenue_30d, net_profit_30d, net_margin_pct_30d FROM v_sku_profitability WHERE units_sold_30d > 0 ORDER BY net_profit_30d DESC NULLS LAST, sku LIMIT 20",
    chart: { type: "bar", x: "sku", series: ["net_profit_30d", "revenue_30d"] },
  },
];

export const SANDBOX_TEMPLATES: readonly Omit<Template, "words">[] = TEMPLATES;

function failOnTrigger(text: string): void {
  if (text.includes("[sandbox:error]")) throw new AiProviderFailure("unavailable");
  if (text.includes("[sandbox:schema]")) throw new AiProviderFailure("schema_enforcement_failed");
  if (text.includes("[sandbox:refusal]")) throw new AiProviderFailure("refusal");
}

function plan(h: Extract<SandboxHints, { kind: "plan" }>): CopilotPlan {
  const table: CopilotPlan["chart"] = { type: "table", x: null, series: [] };
  const query = (title: string, sql: string, chart = table): CopilotPlan => ({ answerable: true, title, sql, reason: null, chart });
  if (h.question.includes("[sandbox:bad-sql]") || (h.question.includes("[sandbox:retry-sql]") && !h.retry)) return query("Simulated bad query", "DELETE FROM products");
  if (h.question.includes("[sandbox:forbidden]")) {
    const hidden = AI_VIEW_NAMES.find((v) => !h.views.includes(v));
    return query("Simulated forbidden query", hidden ? `SELECT COUNT(*) AS n FROM ${hidden}` : "SELECT COUNT(*) AS n FROM users");
  }
  const question = h.question.replace(/\[sandbox:[a-z-]+\]/g, " ");
  const hit = TEMPLATES.find((t) => t.words.test(question) && h.views.includes(t.view));
  if (hit) return query(hit.title, hit.sql, hit.chart);
  const known = TEMPLATES.some((t) => t.words.test(question));
  return {
    answerable: false, title: "No matching data", sql: null, chart: table,
    reason: known
      ? "Your role does not include the data needed to answer this."
      : "I can answer questions about the sales, stock, returns, freight, receivables and quotation data your role can see.",
  };
}

const clip = (v: string, n: number) => (v.length <= n ? v : v.slice(0, n).replace(/\s+\S*$/, ""));
const tidy = (v: string) => v.replace(/https?:\S*|www\.\S*/gi, " ").replace(/[<>\[\]()]/g, " ").replace(/\s+/g, " ").trim();

function listing(h: Extract<SandboxHints, { kind: "listing" }>): ListingDraftOutput {
  const p = h.product;
  const name = tidy(p.name) || "Product";
  const brand = p.brand ? tidy(p.brand) : "";
  const category = p.category ? tidy(p.category) : "";
  const lead = brand && !name.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${name}` : name;
  const title = clip({ amazon: category ? `${lead} | ${category}` : lead, flipkart: lead, shopify: name, woocommerce: name }[h.family] ?? lead, h.family === "shopify" || h.family === "woocommerce" ? 70 : 200);
  const attributes: ListingDraftOutput["attributes"] = [];
  const add = (key: string, value: string | null, confidence: "from_catalog" | "needs_review" = "from_catalog") => {
    if (value) attributes.push({ key, value: clip(value, 200), confidence });
  };
  const code = (category || name).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^[^A-Z]+|_+$/g, "").slice(0, 40);
  if (h.family === "amazon") {
    add("brand", brand);
    add("hsn", p.hsnSac);
    add("productType", code, "needs_review");
    add("condition", "new_new", "needs_review");
  } else if (h.family === "flipkart") {
    add("brand", brand);
    add("hsn", p.hsnSac);
    add("procurementSlaDays", "2", "needs_review");
  } else if (h.family === "shopify") {
    add("vendor", brand);
    add("productType", category);
  }
  return {
    title,
    bullets: [`${lead}`, category ? `Category: ${category}` : "", brand ? `Brand: ${brand}` : "", "Check size, material and pack contents before publishing"].filter(Boolean).map((b) => clip(b, 500)),
    description: clip(tidy(p.description ?? "") || `${lead}. Add material, dimensions and care details before publishing.`, 4000),
    searchTerms: [...new Set(`${name} ${category}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2))].slice(0, 10),
    attributes,
  };
}

function bill(h: Extract<SandboxHints, { kind: "bill" }>): BillExtraction {
  const blank = { supplierName: null, supplierTaxId: null, invoiceNumber: null, invoiceDate: null, currency: null, lines: [], subtotal: null, taxTotal: null, grandTotal: null };
  if (h.fileName.includes("[sandbox:not-a-bill]")) return { isBill: false, ...blank };
  const catalog = h.products.length ? h.products : [{ sku: "", name: "Sample item", hsnSac: null, cost: null }];
  const start = seededInt(h.seed, catalog.length);
  const picked = Array.from({ length: Math.min(3, catalog.length) }, (_, i) => catalog[(start + i) % catalog.length]);
  // First line is dearer than the catalog cost, second unchanged, third cheaper: every comparison state shows up.
  const factor = [112, 100, 97];
  let subtotal = UNITS.ZERO;
  const lines = picked.map((p, i) => {
    const cost = p.cost && parseUnits(p.cost) > UNITS.ZERO ? parseUnits(p.cost) : BigInt(100 + seededInt(`${h.seed}:${p.sku}`, 900)) * UNITS.FACTOR;
    const cents = divRound(cost * BigInt(factor[i]), BigInt(100) * BigInt(100)) * BigInt(100);
    const quantity = 10 * (1 + seededInt(`${h.seed}:q${i}`, 5));
    subtotal += cents * BigInt(quantity);
    return { description: p.name, sku: p.sku || null, hsn: p.hsnSac && /^[0-9A-Za-z.]{2,12}$/.test(p.hsnSac) ? p.hsnSac : null, quantity: String(quantity), unitPrice: formatUnits(cents, 2), taxRate: "18" };
  });
  lines.push({ description: "Packing charges", sku: null, hsn: null, quantity: "1", unitPrice: "50.00", taxRate: "18" });
  subtotal += BigInt(50) * UNITS.FACTOR;
  const tax = divRound(subtotal * BigInt(18), BigInt(100) * BigInt(100)) * BigInt(100);
  return {
    isBill: true, supplierName: h.supplierName ?? "Sandbox Supplies", supplierTaxId: null, invoiceNumber: `SBX-${1000 + seededInt(h.seed, 9000)}`, invoiceDate: h.today, currency: h.currency,
    lines, subtotal: formatUnits(subtotal, 2), taxTotal: formatUnits(tax, 2), grandTotal: formatUnits(subtotal + tax, 2),
  };
}

export const sandboxAiAdapter: AiProviderAdapter = {
  providerId: "sandbox",
  async generate(req) {
    const h = req.sandbox as SandboxHints | undefined;
    if (!h) throw new AiProviderFailure("bad_request");
    failOnTrigger(h.kind === "plan" ? h.question : h.kind === "echo" ? h.trigger : h.kind === "listing" ? h.note : h.fileName);
    const json = h.kind === "plan" ? plan(h) : h.kind === "echo" ? h.output : h.kind === "listing" ? listing(h) : bill(h);
    return { json, model: req.model, inputTokens: null, outputTokens: null };
  },
  // Nothing leaves the server, but the wording stays consistent with the live providers.
  retention: () => ({ zeroRetentionGuaranteed: false, minimumRetentionDays: null, noteKey: "sandbox_local" }),
};
