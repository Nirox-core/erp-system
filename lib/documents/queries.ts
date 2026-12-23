import "server-only";

import { sql, type SQL } from "drizzle-orm";

import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import type { ExportDocument, ExportLine } from "@/lib/exports/accounting";
import { formatAddress, fromDbAddress } from "@/lib/orders/dto";

import type { CreditNoteLine, SellerHeader } from "./render";

/**
 * Reads for documents / exports, always inside the caller's tenant transaction (RLS-scoped).
 * Only buyer-facing columns are selected; nothing here touches cost price or internal notes.
 */

export class ExportTooLargeError extends Error {
  readonly limit: number;

  constructor(limit: number) {
    super(`export exceeds ${limit} documents`);
    this.limit = limit;
    this.name = "ExportTooLargeError";
  }
}

export async function loadTenantTimeZone(tx: DbTx): Promise<string> {
  const rows = await tx.execute<{ timezone: string | null }>(sql`
    select timezone from public.tenants where id = app.current_tenant_id()
  `);
  return rows[0]?.timezone ?? "UTC";
}

/** GSTR-1 exists for workspaces registered in India only. */
export async function loadTenantCountry(tx: DbTx): Promise<string | null> {
  const rows = await tx.execute<{ country_code: string | null }>(sql`
    select country_code from public.tenants where id = app.current_tenant_id()
  `);
  return rows[0]?.country_code ?? null;
}

export async function loadSellerHeader(tx: DbTx, warehouseId: string | null): Promise<SellerHeader> {
  const rows = await tx.execute<{ name: string; legal_name: string | null; wh_name: string | null; wh_address: unknown }>(sql`
    select t.name, t.legal_name, w.name as wh_name, w.address as wh_address
    from public.tenants t
    left join public.warehouses w on w.id = ${warehouseId}::uuid
    where t.id = app.current_tenant_id()
  `);
  const r = rows[0];
  const lines = [
    r?.legal_name && r.legal_name !== r.name ? r.legal_name : null,
    r?.wh_name ? `Ship from: ${r.wh_name}` : null,
    r?.wh_address ? formatAddress(fromDbAddress(r.wh_address)) : null,
  ].filter((x): x is string => !!x);
  return { name: r?.name ?? "", lines };
}

export type CreditNoteForDocument = {
  invoiceId: string;
  lines: CreditNoteLine[];
};

export async function loadCreditNoteLines(tx: DbTx, creditNoteId: string): Promise<CreditNoteForDocument | null> {
  const head = await tx.execute<{ invoice_id: string }>(sql`
    select invoice_id from public.credit_notes where id = ${creditNoteId}::uuid
  `);
  const invoiceId = head[0]?.invoice_id;
  if (!invoiceId) return null;
  const rows = await tx.execute<{
    description: string;
    sku: string | null;
    hsn_sac: string | null;
    quantity: string;
    taxable_value: string;
    tax_amount: string;
    line_total: string;
  }>(sql`
    select ii.description, ii.sku, ii.hsn_sac, ci.quantity::text as quantity, ci.taxable_value::text as taxable_value,
      ci.tax_amount::text as tax_amount, ci.line_total::text as line_total
    from public.credit_note_items ci
    join public.invoice_items ii on ii.id = ci.invoice_item_id
    where ci.credit_note_id = ${creditNoteId}::uuid
    order by ii.line_no
  `);
  return {
    invoiceId,
    lines: rows.map((r) => ({
      description: r.description,
      sku: r.sku,
      hsnSac: r.hsn_sac,
      quantity: r.quantity,
      taxableValue: r.taxable_value,
      taxAmount: r.tax_amount,
      lineTotal: r.line_total,
    })),
  };
}

type DocRow = {
  id: string;
  doc_type: "invoice" | "credit_note";
  number: string;
  invoice_type: string;
  doc_date: string;
  due_date: string | null;
  status: string;
  source: string;
  channel: string | null;
  buyer_name: string | null;
  buyer_tax_id: string | null;
  place_of_supply: string | null;
  supply_type: string | null;
  reverse_charge: boolean;
  tax_regime: string | null;
  currency: string;
  base_currency: string | null;
  exchange_rate: string | null;
  subtotal: string;
  tax_total: string;
  grand_total: string;
  base_grand_total: string | null;
  against_number: string | null;
  against_total: string | null;
};

type LineRow = {
  doc_id: string;
  description: string;
  sku: string | null;
  hsn_sac: string | null;
  uom: string | null;
  quantity: string;
  unit_price: string;
  discount: string;
  taxable_value: string;
  tax_rate: string;
  tax_amount: string;
  line_total: string;
  tax_components: unknown;
};

function components(value: unknown): ExportLine["components"] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map((c) => ({ code: String(c.code ?? ""), rate: String(c.rate ?? "0"), amount: String(c.amount ?? "0") }));
}

export const EXPORT_MAX_DOCUMENTS = 5000;

/**
 * Invoices (issued in range, not soft-deleted) plus credit notes issued in range, with lines.
 * Throws ExportTooLargeError above EXPORT_MAX_DOCUMENTS (the route answers 413, nothing logged as success).
 */
export async function loadExportDocuments(tx: DbTx, from: string, to: string): Promise<ExportDocument[]> {
  // Document dates are calendar days in the tenant's time zone, not UTC (filing periods).
  const tz = await loadTenantTimeZone(tx);
  const local = (col: SQL) => sql`(${col} at time zone ${tz})`;
  const range = (col: SQL) => sql`${local(col)} >= ${from}::date and ${local(col)} < ${to}::date + 1`;
  const docs = await tx.execute<DocRow>(sql`
    select * from (
      select i.id, 'invoice' as doc_type, i.invoice_number as number, i.invoice_type,
        ${local(sql`coalesce(i.issued_at, i.created_at)`)}::date::text as doc_date, i.due_date::text as due_date, i.status, i.source,
        i.channel, i.buyer->>'name' as buyer_name, i.buyer->>'tax_id' as buyer_tax_id, i.place_of_supply, i.supply_type,
        i.reverse_charge, i.tax_regime, i.currency::text as currency, i.base_currency::text as base_currency, i.exchange_rate::text as exchange_rate,
        i.subtotal::text as subtotal, i.tax_total::text as tax_total, i.grand_total::text as grand_total,
        i.base_grand_total::text as base_grand_total, null::text as against_number, null::text as against_total
      from public.invoices i
      where i.deleted_at is null and i.status <> 'draft' and ${range(sql`coalesce(i.issued_at, i.created_at)`)}
      union all
      select c.id, 'credit_note', c.credit_number, 'credit_note', ${local(sql`coalesce(c.issued_at, c.created_at)`)}::date::text, null,
        c.status, c.source, i.channel, i.buyer->>'name', i.buyer->>'tax_id', i.place_of_supply, i.supply_type,
        i.reverse_charge, i.tax_regime, c.currency::text, c.base_currency::text, c.exchange_rate::text, c.subtotal::text, c.tax_total::text,
        c.amount::text, c.base_amount::text, i.invoice_number, i.grand_total::text
      from public.credit_notes c
      join public.invoices i on i.id = c.invoice_id and i.deleted_at is null
      where ${range(sql`coalesce(c.issued_at, c.created_at)`)}
    ) d
    order by d.doc_date, d.number
    limit ${EXPORT_MAX_DOCUMENTS + 1}
  `);
  if (docs.length > EXPORT_MAX_DOCUMENTS) throw new ExportTooLargeError(EXPORT_MAX_DOCUMENTS);
  if (docs.length === 0) return [];

  const invoiceIds = docs.filter((d) => d.doc_type === "invoice").map((d) => d.id);
  const creditIds = docs.filter((d) => d.doc_type === "credit_note").map((d) => d.id);
  const list = (ids: string[]) => sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
  const lines: LineRow[] = [];
  if (invoiceIds.length) {
    lines.push(
      ...(await tx.execute<LineRow>(sql`
        select invoice_id as doc_id, description, sku, hsn_sac, uom, quantity::text as quantity,
          unit_price::text as unit_price, discount::text as discount, taxable_value::text as taxable_value,
          tax_rate::text as tax_rate, tax_amount::text as tax_amount, line_total::text as line_total, tax_components
        from public.invoice_items where invoice_id in (${list(invoiceIds)}) order by invoice_id, line_no
      `))
    );
  }
  if (creditIds.length) {
    // Credit-note components are prorated on the credited line (stored on credit_note_items).
    lines.push(
      ...(await tx.execute<LineRow>(sql`
        select ci.credit_note_id as doc_id, ii.description, ii.sku, ii.hsn_sac, ii.uom, ci.quantity::text as quantity,
          ii.unit_price::text as unit_price, '0' as discount, ci.taxable_value::text as taxable_value,
          ii.tax_rate::text as tax_rate, ci.tax_amount::text as tax_amount, ci.line_total::text as line_total,
          ci.tax_components
        from public.credit_note_items ci
        join public.invoice_items ii on ii.id = ci.invoice_item_id
        where ci.credit_note_id in (${list(creditIds)}) order by ci.credit_note_id, ii.line_no
      `))
    );
  }
  const byDoc = new Map<string, ExportLine[]>();
  for (const l of lines) {
    const arr = byDoc.get(l.doc_id) ?? [];
    arr.push({
      description: l.description,
      sku: l.sku,
      hsnSac: l.hsn_sac,
      uom: l.uom,
      quantity: l.quantity,
      unitPrice: l.unit_price,
      discount: l.discount,
      taxableValue: l.taxable_value,
      taxRate: l.tax_rate,
      taxAmount: l.tax_amount,
      lineTotal: l.line_total,
      components: components(l.tax_components),
    });
    byDoc.set(l.doc_id, arr);
  }
  return docs.map((d) => ({
    docType: d.doc_type,
    number: d.number,
    invoiceType: d.invoice_type,
    date: d.doc_date,
    dueDate: d.due_date,
    status: d.status,
    source: d.source,
    channel: d.channel,
    buyerName: d.buyer_name,
    buyerTaxId: d.buyer_tax_id,
    placeOfSupply: d.place_of_supply,
    supplyType: d.supply_type,
    reverseCharge: d.reverse_charge,
    taxRegime: d.tax_regime,
    currency: d.currency.trim(),
    baseCurrency: d.base_currency?.trim() ?? null,
    exchangeRate: d.exchange_rate,
    subtotal: d.subtotal,
    taxTotal: d.tax_total,
    grandTotal: d.grand_total,
    baseGrandTotal: d.base_grand_total,
    againstNumber: d.against_number,
    againstTotal: d.against_total,
    lines: byDoc.get(d.id) ?? [],
  }));
}

export type ZipCandidate = {
  id: string;
  kind: "invoice" | "credit_note";
  number: string;
  source: string;
  storagePath: string | null;
  issuedAt: string;
};

/** Documents for the bulk PDF ZIP (newest first, capped by the caller's limit + 1 to detect overflow). */
export async function loadZipCandidates(
  tx: DbTx,
  from: string,
  to: string,
  source: "erp" | "marketplace" | "all",
  limit: number
): Promise<ZipCandidate[]> {
  const sourceFilter = (col: SQL) =>
    source === "marketplace" ? sql`${col} = 'marketplace'` : source === "erp" ? sql`${col} <> 'marketplace'` : sql`true`;
  const rows = await tx.execute<{
    id: string;
    kind: "invoice" | "credit_note";
    number: string;
    source: string;
    storage_path: string | null;
    issued_at: DbTimestamp;
  }>(sql`
    select * from (
      select i.id, 'invoice' as kind, i.invoice_number as number, i.source, i.pdf_storage_path as storage_path,
        coalesce(i.issued_at, i.created_at) as issued_at
      from public.invoices i
      where i.deleted_at is null and i.status <> 'draft' and ${sourceFilter(sql`i.source`)}
        and coalesce(i.issued_at, i.created_at) >= ${from}::date and coalesce(i.issued_at, i.created_at) < ${to}::date + 1
      union all
      select c.id, 'credit_note', c.credit_number, c.source, c.pdf_storage_path, coalesce(c.issued_at, c.created_at)
      from public.credit_notes c
      where ${sourceFilter(sql`c.source`)}
        and coalesce(c.issued_at, c.created_at) >= ${from}::date and coalesce(c.issued_at, c.created_at) < ${to}::date + 1
    ) d
    order by d.issued_at desc, d.number
    limit ${limit + 1}
  `);
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    number: r.number,
    source: r.source,
    storagePath: r.storage_path,
    issuedAt: toIso(r.issued_at),
  }));
}
