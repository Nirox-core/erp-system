"use server";

import { createHash } from "node:crypto";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { invalidInput, requireRoleLocked } from "@/lib/catalog/action-helpers";
import { withTenant, type DbTx } from "@/lib/db";
import type { ActionFailure, ActionResultWith } from "@/lib/db/errors";
import { rpcDto } from "@/lib/db/json";
import { loadOversoldStores } from "@/lib/marketplace/store-queries";
import { ordersFailure } from "@/lib/orders/action-helpers";
import {
  ORDER_IMPORT_KEY,
  ORDER_IMPORT_MAX_BYTES,
  ORDER_IMPORT_PRESETS,
  OrderImportFileFailure,
  parseOrderImport,
  type OrderImportPreset,
} from "@/lib/orders/csv-import";
import type { OrderImportResult } from "@/lib/orders/import-dto";
import { analyseOrderImport } from "@/lib/orders/import-server";

/**
 * Order upload from CSV. Both actions: guard (orders.manage) -> Zod -> tenant transaction with the role re-read under lock.
 * Preview writes nothing. Commit repeats every check, then app.rpc_order_import_commit creates all orders through the same
 * SQL as a hand-entered order (stock, first-expiry batches, combos, channel stock updates) or none of them.
 */
const IMPORTERS = ["tenant_admin", "operations_manager"] as const;
const CSV_MIME_TYPES = new Set(["", "text/csv", "text/plain", "text/tab-separated-values", "application/csv", "application/vnd.ms-excel"]);

const formSchema = z
  .object({
    preset: z.enum(ORDER_IMPORT_PRESETS),
    warehouseId: z.guid(),
    manualStoreId: z.preprocess((v) => (v === "" || v === null || v === undefined ? null : v), z.guid().nullable()),
    confirmOnImport: z.enum(["true", "false"]).transform((v) => v === "true"),
  })
  .superRefine((v, ctx) => {
    if (v.preset === "generic" && !v.manualStoreId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["manualStoreId"], message: "required" });
  });

const fileFailure = (code: string, column: string | null = null): ActionFailure => ({ ok: false, error: "invalid_input", detail: column, fieldErrors: { file: [code] } });

async function readFile(formData: FormData, preset: OrderImportPreset): Promise<{ failure: ActionFailure } | { text: string; hash: string }> {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { failure: fileFailure("empty") };
  if (file.size > ORDER_IMPORT_MAX_BYTES) return { failure: fileFailure("too_large") };
  // Seller Central's order report is tab-separated text.
  const named = preset === "amazon" ? /\.(csv|txt|tsv)$/i : /\.csv$/i;
  if (!CSV_MIME_TYPES.has(file.type) || !named.test(file.name)) return { failure: fileFailure("unsupported_type") };
  const bytes = new Uint8Array(await file.arrayBuffer());
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), hash: createHash("sha256").update(bytes).digest("hex") };
  } catch (err) {
    if (err instanceof TypeError) return { failure: fileFailure("binary") };
    throw err;
  }
}

type Committed = { batchId: string; preset: OrderImportPreset; replayed: boolean; orderCount: number; orders: { orderId: string; orderNumber: string; ref: string }[] };

const replayedResult = (r: Committed): OrderImportResult => ({
  status: "replayed",
  preset: r.preset,
  batchId: r.batchId,
  summary: { totalRows: 0, orders: r.orderCount, readyOrders: r.orderCount, skippedRows: 0, errors: 0, warnings: 0, currency: null, grandTotal: null },
  orders: [],
  errors: [],
  warnings: [],
  shortages: [],
  skipped: [],
  created: r.orders,
  oversoldStores: [],
});

async function tenantToday(tx: DbTx): Promise<string> {
  const rows = await tx.execute<{ today: string }>(sql`select app.tenant_today(app.current_tenant_id())::text as today`);
  if (!rows[0]) throw new Error("tenant_today returned no row");
  return rows[0].today;
}

async function runOrderImport(formData: FormData, commit: boolean): Promise<ActionResultWith<OrderImportResult>> {
  const guard = await guardTenantAction("orders.manage", commit ? "orders.import.commit" : "orders.import.preview");
  if (!guard.ok) return guard.failure;
  const form = formSchema.safeParse(Object.fromEntries(["preset", "warehouseId", "manualStoreId", "confirmOnImport"].map((k) => [k, formData.get(k)])));
  if (!form.success) return invalidInput(form.error);
  const v = form.data;
  const key = formData.get("idempotencyKey");
  if (commit && (typeof key !== "string" || !ORDER_IMPORT_KEY.test(key))) return { ok: false, error: "invalid_input", fieldErrors: { idempotencyKey: ["invalid"] } };
  const file = await readFile(formData, v.preset);
  if ("failure" in file) return file.failure;
  const requestHash = createHash("sha256").update(JSON.stringify([v.preset, v.warehouseId, v.manualStoreId, v.confirmOnImport, file.hash])).digest("hex");

  try {
    const data = await withTenant(async (tx): Promise<OrderImportResult> => {
      await requireRoleLocked(tx, IMPORTERS);
      if (commit) {
        // First: on a repeat, the "duplicate" orders would be this upload's own.
        const prior = await tx.execute<{ r: unknown }>(sql`select app.rpc_order_import_begin(${key as string}, ${requestHash}) as r`);
        if (prior[0]?.r) return replayedResult(rpcDto<Committed>(prior[0].r, "rpc_order_import_begin"));
      }
      const parsed = parseOrderImport(file.text, v.preset, await tenantToday(tx));
      const { result, payload } = await analyseOrderImport(tx, parsed, { warehouseId: v.warehouseId, manualStoreId: v.manualStoreId, confirm: v.confirmOnImport });
      const base = { ...result, batchId: null, created: [], oversoldStores: [] };
      if (!commit) return { ...base, status: "preview" };
      if (result.errors.length > 0 || payload.length === 0 || payload.length !== parsed.orders.length) return { ...base, status: "rejected" };

      const body = {
        preset: v.preset, manual_store_id: v.manualStoreId, warehouse_id: v.warehouseId, confirm: v.confirmOnImport, request_hash: requestHash, orders: payload,
      };
      const rows = await tx.execute<{ r: unknown }>(sql`select app.rpc_order_import_commit(${JSON.stringify(body)}::jsonb, ${key as string}) as r`);
      const done = rpcDto<Committed>(rows[0]?.r, "rpc_order_import_commit");
      // Counts and ids only: no buyer names, addresses, prices or file contents.
      await logAction(tx, {
        action: AUDIT_ACTIONS.ordersCsvImport,
        entityType: "order_import",
        entityId: done.batchId,
        summary: `CSV upload: ${done.orderCount} order(s) created (${v.preset})`,
        metadata: {
          batch_id: done.batchId,
          preset: v.preset,
          warehouse_id: v.warehouseId,
          manual_store_id: v.manualStoreId,
          confirmed: v.confirmOnImport,
          total_rows: parsed.totalRows,
          skipped_rows: parsed.skipped.length,
          order_count: done.orderCount,
          first_order: done.orders[0]?.orderNumber,
          last_order: done.orders.at(-1)?.orderNumber,
        },
      });
      const oversoldStores = v.confirmOnImport ? await loadOversoldStores(tx, done.orders.map((o) => o.orderId)) : [];
      return { ...base, status: "committed", batchId: done.batchId, created: done.orders, oversoldStores };
    });
    if (data.status === "committed") {
      revalidatePath("/orders");
      revalidatePath("/inventory");
      revalidatePath("/dashboard");
    }
    return { ok: true, data };
  } catch (err) {
    if (err instanceof OrderImportFileFailure) return fileFailure(err.code, err.column);
    return ordersFailure(err, commit ? "orders-import-commit" : "orders-import-preview");
  }
}

/** Checks the file and shows what a commit would do. FormData: `file`, `preset`, `warehouseId`, `manualStoreId` (required for generic), `confirmOnImport`. */
export async function previewOrderImportAction(formData: FormData): Promise<ActionResultWith<OrderImportResult>> {
  return runOrderImport(formData, false);
}

/**
 * All orders of the file or none. FormData: as for the preview, plus `idempotencyKey` (one per chosen file and options).
 * Any error -> status "rejected" with the same details as the preview; a repeat -> status "replayed" with the created orders.
 */
export async function commitOrderImportAction(formData: FormData): Promise<ActionResultWith<OrderImportResult>> {
  return runOrderImport(formData, true);
}
