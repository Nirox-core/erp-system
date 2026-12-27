import "server-only";

import { sql, type SQL } from "drizzle-orm";

import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import { isGstin, type ExportDocument, type ExportLine, type IssuedSeries, type TaxCategory } from "@/lib/exports/accounting";
import type { UpiPayee } from "@/lib/invoices/upi-qr";
import { formatAddress, fromDbAddress } from "@/lib/orders/dto";
import { gstStateCode, type EwayAddress, type EwayDocument } from "@/lib/tax/eway-bill";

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

/** Where buyers pay by UPI, for the code on unpaid invoices. */
export async function loadUpiPayee(tx: DbTx): Promise<UpiPayee> {
  const rows = await tx.execute<{ upi_id: string | null; upi_payee_name: string | null }>(sql`
    select upi_id, upi_payee_name from public.tenants where id = app.current_tenant_id()
  `);
  return { upiId: rows[0]?.upi_id ?? null, payeeName: rows[0]?.upi_payee_name ?? null };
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
  tax_category: TaxCategory | null;
};

function components(value: unknown): ExportLine["components"] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map((c) => ({ code: String(c.code ?? ""), rate: String(c.rate ?? "0"), amount: String(c.amount ?? "0") }));
}

export const EXPORT_MAX_DOCUMENTS = 5000;

/**
 * True when a marketplace document's order also has a live ERP tax invoice, whatever its date. The ERP invoice is then the
 * sale, and the marketplace invoice and its credit notes are left out, so no order is counted twice.
 */
const hasErpInvoice = (orderId: SQL) => sql`exists (
  select 1 from public.invoices e where e.order_id = ${orderId} and e.source = 'erp' and e.invoice_type = 'tax_invoice'
    and e.status not in ('draft', 'void') and e.deleted_at is null)`;

/**
 * Invoices (issued in range, not soft-deleted) plus credit notes issued in range, with lines. Marketplace documents have
 * lines only when the channel's tax data was verified on ingestion; the others come back with none and reach no export.
 * `only` (the invoice list's own condition, dates included) narrows the file to exactly the listed invoices: no credit notes, and a
 * marketplace invoice stays in it beside the ERP invoice of its order, as in the list. Drafts are never documents.
 * Throws ExportTooLargeError above EXPORT_MAX_DOCUMENTS (the route answers 413, nothing logged as success).
 */
export async function loadExportDocuments(tx: DbTx, from: string, to: string, only: SQL | null = null): Promise<ExportDocument[]> {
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
      where i.deleted_at is null and i.status <> 'draft' and ${
        only ?? sql`${range(sql`coalesce(i.issued_at, i.created_at)`)} and not (i.source = 'marketplace' and ${hasErpInvoice(sql`i.order_id`)})`
      }
      union all
      select c.id, 'credit_note', c.credit_number, 'credit_note', ${local(sql`coalesce(c.issued_at, c.created_at)`)}::date::text, null,
        c.status, c.source, coalesce(i.channel, cc.channel), coalesce(c.buyer_name, i.buyer->>'name'), coalesce(c.buyer_tax_id, i.buyer->>'tax_id'),
        coalesce(c.place_of_supply, i.place_of_supply), coalesce(c.supply_type, i.supply_type),
        coalesce(i.reverse_charge, false), coalesce(c.tax_regime, i.tax_regime), c.currency::text, c.base_currency::text, c.exchange_rate::text, c.subtotal::text, c.tax_total::text,
        c.amount::text, c.base_amount::text, i.invoice_number, i.grand_total::text
      from public.credit_notes c
      left join public.invoices i on i.id = c.invoice_id
      left join public.channel_connections cc on cc.id = c.channel_connection_id
      where ${only ? sql`false` : sql`true`} and ${range(sql`coalesce(c.issued_at, c.created_at)`)}
        and (i.id is null or (i.deleted_at is null and i.status <> 'void')) and (i.id is not null or c.source = 'marketplace')
        and not (c.source = 'marketplace' and ${hasErpInvoice(sql`coalesce(c.order_id, i.order_id)`)})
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
          tax_rate::text as tax_rate, tax_amount::text as tax_amount, line_total::text as line_total, tax_components, tax_category
        from public.invoice_items where invoice_id in (${list(invoiceIds)}) order by invoice_id, line_no
      `))
    );
  }
  if (creditIds.length) {
    // Credit-note components are prorated on the credited line (stored on credit_note_items).
    lines.push(
      ...(await tx.execute<LineRow>(sql`
        select ci.credit_note_id as doc_id, coalesce(ci.description, ii.description) as description, coalesce(ci.sku, ii.sku) as sku,
          coalesce(ci.hsn_sac, ii.hsn_sac) as hsn_sac, coalesce(ci.uom, ii.uom) as uom, ci.quantity::text as quantity,
          coalesce(ii.unit_price, round(ci.line_total / ci.quantity, 4))::text as unit_price, '0' as discount, ci.taxable_value::text as taxable_value,
          coalesce(ci.tax_rate, ii.tax_rate)::text as tax_rate, ci.tax_amount::text as tax_amount, ci.line_total::text as line_total,
          ci.tax_components, coalesce(ci.tax_category, ii.tax_category) as tax_category
        from public.credit_note_items ci
        left join public.invoice_items ii on ii.id = ci.invoice_item_id
        where ci.credit_note_id in (${list(creditIds)}) order by ci.credit_note_id, coalesce(ci.line_no, ii.line_no)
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
      taxCategory: l.tax_category,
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

/**
 * GSTR-1 table 13: ERP documents issued in range per number series. Voided and deleted ones count as cancelled, because
 * their numbers were used. Marketplace documents carry the channel's numbers and never appear here.
 */
export async function loadIssuedSeries(tx: DbTx, from: string, to: string): Promise<IssuedSeries[]> {
  const tz = await loadTenantTimeZone(tx);
  const inRange = (col: SQL) => sql`(${col} at time zone ${tz}) >= ${from}::date and (${col} at time zone ${tz}) < ${to}::date + 1`;
  const rows = await tx.execute<{
    nature: IssuedSeries["nature"];
    prefix: string;
    from_number: string;
    to_number: string;
    total: number;
    cancelled: number;
  }>(sql`
    select nature, prefix, (array_agg(number order by n))[1] as from_number, (array_agg(number order by n desc))[1] as to_number,
      count(*)::int as total, count(*) filter (where cancelled)::int as cancelled
    from (
      select case i.invoice_type when 'delivery_challan' then 'delivery_challan' else 'invoice' end as nature,
        coalesce(i.series_prefix, i.invoice_number) as prefix, coalesce(i.series_number, 0) as n, i.invoice_number as number,
        i.status = 'void' or i.deleted_at is not null as cancelled
      from public.invoices i
      where i.source = 'erp' and i.invoice_type in ('tax_invoice', 'delivery_challan') and i.status <> 'draft'
        and ${inRange(sql`coalesce(i.issued_at, i.created_at)`)}
      union all
      select 'credit_note', coalesce(c.series_prefix, c.credit_number), coalesce(c.series_number, 0), c.credit_number, c.status = 'void'
      from public.credit_notes c where c.source = 'erp' and ${inRange(sql`coalesce(c.issued_at, c.created_at)`)}
    ) d
    group by nature, prefix
  `);
  return rows.map((r) => ({
    nature: r.nature,
    prefix: r.prefix,
    fromNumber: r.from_number,
    toNumber: r.to_number,
    total: r.total,
    cancelled: r.cancelled,
  }));
}

/** Everything the e-way bill of one invoice or challan needs (RLS-scoped); null when it is not visible. */
export async function loadEwayDocument(tx: DbTx, invoiceId: string): Promise<EwayDocument | null> {
  const tz = await loadTenantTimeZone(tx);
  const rows = await tx.execute<{
    number: string;
    doc_date: string;
    invoice_type: string;
    status: string;
    source: string;
    tax_regime: string | null;
    supply_type: string | null;
    place_of_supply: string | null;
    currency: string;
    base_currency: string | null;
    exchange_rate: string | null;
    grand_total: string;
    buyer: Record<string, unknown>;
    seller: Record<string, unknown>;
    transport_mode: EwayDocument["transport"]["mode"];
    distance_km: number | null;
    vehicle_number: string | null;
    vehicle_type: EwayDocument["transport"]["vehicleType"];
    transporter_id: string | null;
    transporter_name: string | null;
    transporter_doc_no: string | null;
    transporter_doc_date: string | null;
  }>(sql`
    select invoice_number as number, (coalesce(issued_at, created_at) at time zone ${tz})::date::text as doc_date, invoice_type, status, source,
      tax_regime, supply_type, place_of_supply, currency::text as currency, base_currency::text as base_currency,
      exchange_rate::text as exchange_rate, grand_total::text as grand_total, buyer, seller, transport_mode, distance_km, vehicle_number,
      vehicle_type, transporter_id, transporter_name, transporter_doc_no, transporter_doc_date::text as transporter_doc_date
    from public.invoices
    where id = ${invoiceId}::uuid and deleted_at is null and invoice_type in ('tax_invoice', 'delivery_challan')
  `);
  const r = rows[0];
  if (!r) return null;
  const lines = await tx.execute<{
    description: string;
    hsn_sac: string | null;
    uom: string | null;
    quantity: string;
    taxable_value: string;
    tax_components: unknown;
  }>(sql`
    select description, hsn_sac, uom, quantity::text as quantity, taxable_value::text as taxable_value, tax_components
    from public.invoice_items where invoice_id = ${invoiceId}::uuid order by line_no
  `);

  const text = (v: Record<string, unknown>, k: string) => (typeof v[k] === "string" && (v[k] as string).trim() ? (v[k] as string).trim() : null);
  /** First address with a street or PIN code; a region nobody wrote falls back, one that is no Indian state stays empty. */
  const place = (candidates: unknown[], fallbackState: string | null): EwayAddress => {
    const a = candidates.map(fromDbAddress).find((x) => x.line1 || x.postalCode) ?? fromDbAddress(null);
    return {
      line1: a.line1,
      line2: a.line2,
      city: a.city,
      stateCode: a.region ? gstStateCode(a.region) : gstStateCode(fallbackState),
      postalCode: a.postalCode?.replace(/\s+/g, "") ?? null,
    };
  };
  const sellerGstin = text(r.seller, "tax_id");
  const buyerGstin = text(r.buyer, "tax_id");
  const sellerState = isGstin(sellerGstin) ? sellerGstin!.slice(0, 2) : gstStateCode(text(r.seller, "home_region"));
  return {
    number: r.number,
    date: r.doc_date,
    type: r.invoice_type === "delivery_challan" ? "delivery_challan" : "tax_invoice",
    status: r.status,
    source: r.source,
    taxRegime: r.tax_regime,
    supplyType: r.supply_type,
    currency: r.currency.trim(),
    baseCurrency: r.base_currency?.trim() ?? null,
    exchangeRate: r.exchange_rate,
    grandTotal: r.grand_total,
    seller: { name: text(r.seller, "legal_name") ?? text(r.seller, "name"), gstin: sellerGstin },
    sellerStateCode: sellerState,
    dispatch: place([r.seller.ship_from_address, r.seller.address], sellerState),
    buyer: { name: text(r.buyer, "name"), gstin: buyerGstin },
    buyerStateCode: isGstin(buyerGstin) ? buyerGstin!.slice(0, 2) : gstStateCode(r.place_of_supply),
    shipTo: place([r.buyer.shipping_address, r.buyer.billing_address], r.place_of_supply),
    transport: {
      mode: r.transport_mode,
      distanceKm: r.distance_km,
      vehicleNumber: r.vehicle_number,
      vehicleType: r.vehicle_type,
      transporterId: r.transporter_id,
      transporterName: r.transporter_name,
      docNo: r.transporter_doc_no,
      docDate: r.transporter_doc_date,
    },
    lines: lines.map((l) => ({
      description: l.description,
      hsnSac: l.hsn_sac,
      uom: l.uom,
      quantity: l.quantity,
      taxableValue: l.taxable_value,
      components: components(l.tax_components),
    })),
  };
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
  limit: number,
  /** The invoice list's own condition, dates included: only those invoices, no credit notes. */
  only: SQL | null = null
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
      where i.deleted_at is null and i.status <> 'draft' and ${
        only ??
        sql`${sourceFilter(sql`i.source`)} and coalesce(i.issued_at, i.created_at) >= ${from}::date and coalesce(i.issued_at, i.created_at) < ${to}::date + 1`
      }
      union all
      select c.id, 'credit_note', c.credit_number, c.source, c.pdf_storage_path, coalesce(c.issued_at, c.created_at)
      from public.credit_notes c
      where ${only ? sql`false` : sql`true`} and ${sourceFilter(sql`c.source`)}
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
