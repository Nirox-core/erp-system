import "server-only";

import { sql, type SQL } from "drizzle-orm";

import type { DbTx } from "@/lib/db";
import { toIso, type DbTimestamp } from "@/lib/db/timestamps";
import type { DebitNoteDocumentInput } from "@/lib/documents/render";
import type { FilterInput } from "@/lib/filter-input";
import { party, withOrdersRead } from "@/lib/orders/queries";

import type { Page, SupplierReturnDetail, SupplierReturnListItem } from "./dto";
import { supplierReturnFiltersSchema, type SupplierReturnReason, type SupplierReturnStatus } from "./schemas";

/**
 * Supplier returns and debit notes. Every line carries a supplier price, so admins and operations managers only:
 * procurement.view here, and the same two roles again in the row policies.
 */
const like = (v: string) => `%${v.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

type Row = {
  id: string; debit_note_number: string | null; status: SupplierReturnStatus; supplier_id: string; supplier_name: string; purchase_order_id: string | null;
  po_number: string | null; warehouse_id: string; warehouse_code: string | null; reason: SupplierReturnReason; currency: string; grand_total: string;
  applied_amount: string; credit_amount: string; issued_at: DbTimestamp | null; created_at: DbTimestamp; updated_at: DbTimestamp;
};
type DetailRow = Row & {
  base_currency: string; exchange_rate: string; subtotal: string; tax_total: string; base_grand_total: string; notes: string | null; cancelled_at: DbTimestamp | null;
  seller: unknown; supplier: unknown;
};
const COLUMNS = sql`
  sr.id, sr.debit_note_number, sr.status, sr.supplier_id, s.name as supplier_name, sr.purchase_order_id, po.po_number, sr.warehouse_id, w.code as warehouse_code,
  sr.reason, sr.currency::text as currency, sr.grand_total::text as grand_total, sr.applied_amount::text as applied_amount, sr.credit_amount::text as credit_amount,
  sr.issued_at, sr.created_at, sr.updated_at`;
const FROM = sql`
  public.supplier_returns sr
  join public.suppliers s on s.tenant_id = sr.tenant_id and s.id = sr.supplier_id
  left join public.purchase_orders po on po.tenant_id = sr.tenant_id and po.id = sr.purchase_order_id
  left join public.warehouses w on w.tenant_id = sr.tenant_id and w.id = sr.warehouse_id`;

const toItem = (r: Row): SupplierReturnListItem => ({
  id: r.id, debitNoteNumber: r.debit_note_number, status: r.status, supplierId: r.supplier_id, supplierName: r.supplier_name, purchaseOrderId: r.purchase_order_id,
  poNumber: r.po_number, warehouseId: r.warehouse_id, warehouseCode: r.warehouse_code, reason: r.reason, currency: r.currency, grandTotal: r.grand_total,
  appliedAmount: r.applied_amount, creditAmount: r.credit_amount, issuedAt: r.issued_at === null ? null : toIso(r.issued_at), createdAt: toIso(r.created_at),
  updatedAt: toIso(r.updated_at),
});

export async function listSupplierReturns(filters: FilterInput<typeof supplierReturnFiltersSchema> = {}): Promise<Page<SupplierReturnListItem>> {
  const f = supplierReturnFiltersSchema.parse(filters);
  return withOrdersRead("procurement.view", async (tx) => {
    const rows = await tx.execute<Row & { total_rows: string }>(sql`
      select ${COLUMNS}, count(*) over () as total_rows from ${FROM}
      where true
        ${f.status ? sql`and sr.status = ${f.status}` : sql``}
        ${f.supplierId ? sql`and sr.supplier_id = ${f.supplierId}::uuid` : sql``}
        ${f.purchaseOrderId ? sql`and sr.purchase_order_id = ${f.purchaseOrderId}::uuid` : sql``}
        ${f.q ? sql`and (sr.debit_note_number ilike ${like(f.q)} or s.name ilike ${like(f.q)} or po.po_number ilike ${like(f.q)})` : sql``}
      order by sr.created_at desc, sr.id limit ${f.pageSize} offset ${(f.page - 1) * f.pageSize}`);
    return { rows: rows.map(toItem), totalRows: Number(rows[0]?.total_rows ?? 0), page: f.page, pageSize: f.pageSize };
  });
}

async function loadRow(tx: DbTx, id: SQL): Promise<DetailRow | undefined> {
  const rows = await tx.execute<DetailRow>(sql`
    select ${COLUMNS}, sr.base_currency::text as base_currency, sr.exchange_rate::text as exchange_rate, sr.subtotal::text as subtotal, sr.tax_total::text as tax_total,
      sr.base_grand_total::text as base_grand_total, sr.notes, sr.cancelled_at, sr.seller, sr.supplier
    from ${FROM} where sr.id = ${id}`);
  return rows[0];
}

async function loadLines(tx: DbTx, id: SQL): Promise<SupplierReturnDetail["lines"]> {
  const rows = await tx.execute<{
    id: string; line_no: number; product_id: string; batch_id: string | null; sku: string; name: string; hsn_sac: string | null; uom: string; batch_number: string | null;
    expiry_date: string | null; source_bucket: "available" | "damaged"; quantity: string; unit_cost: string; tax_rate: string; line_subtotal: string; tax_amount: string;
    line_total: string;
  }>(sql`
    select i.id, i.line_no, i.product_id, i.batch_id, i.sku, i.name, i.hsn_sac, i.uom, i.batch_number, i.expiry_date::text as expiry_date, i.source_bucket,
      i.quantity::text as quantity, i.unit_cost::text as unit_cost, i.tax_rate::text as tax_rate, i.line_subtotal::text as line_subtotal, i.tax_amount::text as tax_amount,
      i.line_total::text as line_total
    from public.supplier_return_items i where i.supplier_return_id = ${id} order by i.line_no`);
  return rows.map((l) => ({
    id: l.id, lineNo: l.line_no, productId: l.product_id, batchId: l.batch_id, sku: l.sku, name: l.name, hsnSac: l.hsn_sac, uom: l.uom, batchNumber: l.batch_number,
    expiryDate: l.expiry_date, sourceBucket: l.source_bucket, quantity: l.quantity, unitCost: l.unit_cost, taxRate: l.tax_rate, lineSubtotal: l.line_subtotal,
    taxAmount: l.tax_amount, lineTotal: l.line_total,
  }));
}

export async function getSupplierReturnDetail(supplierReturnId: string): Promise<SupplierReturnDetail | null> {
  return withOrdersRead("procurement.view", async (tx) => {
    const id = sql`${supplierReturnId}::uuid`;
    const r = await loadRow(tx, id);
    if (!r) return null;
    return {
      ...toItem(r), baseCurrency: r.base_currency, exchangeRate: r.exchange_rate, subtotal: r.subtotal, taxTotal: r.tax_total, baseGrandTotal: r.base_grand_total,
      notes: r.notes, cancelledAt: r.cancelled_at === null ? null : toIso(r.cancelled_at), lines: await loadLines(tx, id),
    };
  });
}

/** For the PDF route, inside its own guarded transaction. "draft" covers cancelled drafts too: neither has a number. */
export async function loadDebitNote(tx: DbTx, supplierReturnId: string): Promise<DebitNoteDocumentInput | "draft" | null> {
  const id = sql`${supplierReturnId}::uuid`;
  const r = await loadRow(tx, id);
  if (!r) return null;
  if (r.status !== "issued" || !r.debit_note_number || r.issued_at === null) return "draft";
  const supplier = party(r.supplier);
  const contact = ((r.supplier as { contact?: Record<string, unknown> } | null)?.contact ?? {}) as Record<string, unknown>;
  const text = (k: string) => (typeof contact[k] === "string" && contact[k] ? (contact[k] as string) : null);
  return {
    number: r.debit_note_number, issuedAt: toIso(r.issued_at), poNumber: r.po_number, reason: r.reason, currency: r.currency, baseCurrency: r.base_currency,
    exchangeRate: r.exchange_rate, subtotal: r.subtotal, taxTotal: r.tax_total, grandTotal: r.grand_total, baseGrandTotal: r.base_grand_total, notes: r.notes,
    seller: party(r.seller),
    supplier: { name: supplier.name ?? r.supplier_name, taxId: supplier.taxId, contactName: text("name"), email: text("email"), phone: text("phone"), address: text("address") },
    lines: await loadLines(tx, id),
  };
}
