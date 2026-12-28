/** Ops Step 3A: locked 4×6 crop, item sheets, bulk merge, refusals, labelStatus search, public-message isolation. Synthetic PDFs only. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { PDFDocument, rgb } from "pdf-lib";
import { PgDialect } from "drizzle-orm/pg-core";

import { publicMessages } from "../../lib/i18n/public-messages.ts";
import { mergeBulkPrint } from "../../lib/logistics/label-batch.ts";
import {
  cropLabelPdf,
  inspectLabelPdf,
  LABEL_HEIGHT_PT,
  LABEL_WIDTH_PT,
  LabelCropError,
  PRESET_CROP_BOXES,
} from "../../lib/logistics/label-crop.ts";
import { renderItemSheet } from "../../lib/logistics/item-sheet.ts";
import { labelStatusSql } from "../../lib/logistics/label-status.ts";
import { listDef } from "../../lib/search/registry.ts";
import { checkSearch, SearchForbiddenError, searchFromParams, rawParams } from "../../lib/search/state.ts";

const dialect = new PgDialect();
const messages = JSON.parse(readFileSync(new URL("../../messages/en.json", import.meta.url), "utf8"));

async function a4Pdf(draw) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  draw(page);
  return doc.save();
}

async function pageSize(bytes) {
  const doc = await PDFDocument.load(bytes);
  const { width, height } = doc.getPage(0).getSize();
  return { pages: doc.getPageCount(), width, height };
}

function pdfText(bytes) {
  return Buffer.from(bytes).toString("latin1");
}

async function thermal(mark) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([LABEL_WIDTH_PT, LABEL_HEIGHT_PT]);
  page.drawText(mark, { x: 12, y: 400, size: 12, color: rgb(0, 0, 0) });
  return doc.save();
}

describe("crop presets", () => {
  it("flipkart, meesho, amazon 1-page and 2-page, and custom all emit 288×432 with no extra stamp", async () => {
    const flipkart = await a4Pdf((page) => {
      page.drawText("EKART-LABEL", { x: 40, y: 700, size: 14 });
      page.drawText("Tax Invoice", { x: 40, y: 200, size: 14 });
    });
    const meesho = await a4Pdf((page) => {
      page.drawText("MEESHO-LABEL", { x: 20, y: 700, size: 14 });
      page.drawText("Product Details", { x: 20, y: 528, size: 12 });
      page.drawText("TAX INVOICE", { x: 265, y: 474, size: 12 });
    });
    const amazon1 = await a4Pdf((page) => {
      page.drawText("AMZ-LABEL", { x: 20, y: 700, size: 14 });
      page.drawText("TAX INVOICE", { x: 310, y: 814, size: 12 });
    });
    const amazon2doc = await PDFDocument.create();
    amazon2doc.addPage([595, 842]).drawText("AMZ-PAGE1", { x: 20, y: 700, size: 14 });
    amazon2doc.addPage([595, 842]).drawText("AMZ-PAGE2", { x: 20, y: 700, size: 14 });
    const amazon2 = await amazon2doc.save();
    const custom = await a4Pdf((page) => page.drawText("CUSTOM-PAGE", { x: 20, y: 700, size: 14 }));

    for (const [preset, bytes] of [
      ["flipkart", flipkart],
      ["meesho", meesho],
      ["amazon", amazon1],
      ["amazon", amazon2],
      ["custom", custom],
    ]) {
      const out = await cropLabelPdf(bytes, preset);
      const size = await pageSize(out.pdf);
      assert.equal(size.pages, 1);
      assert.equal(size.width, LABEL_WIDTH_PT);
      assert.equal(size.height, LABEL_HEIGHT_PT);
      assert.equal(pdfText(out.pdf).includes("SKU-STAMP"), false);
      assert.equal(pdfText(out.pdf).includes("Qty"), false);
    }
    const two = await cropLabelPdf(amazon2, "amazon");
    assert.equal(two.cropBox.width, 1);
    assert.equal(two.cropBox.height, 1);
    const twoFromUiDefault = await cropLabelPdf(amazon2, "amazon", PRESET_CROP_BOXES.amazon);
    assert.equal(twoFromUiDefault.cropBox.width, 1);
    assert.equal(twoFromUiDefault.cropBox.height, 1);
    assert.deepEqual(PRESET_CROP_BOXES.amazon, { pageIndex: 0, x: 0, y: 0, width: 0.521, height: 1 });
  });
});

describe("refusals", () => {
  const code = async (bytes, preset = "custom", box) => {
    try {
      if (box) await cropLabelPdf(bytes, preset, box);
      else await inspectLabelPdf(bytes);
      return "ok";
    } catch (err) {
      assert.ok(err instanceof LabelCropError, String(err));
      return err.code;
    }
  };

  it("rejects empty, non-PDF, oversized, corrupted, encrypted and bad crop boxes", async () => {
    assert.equal(await code(new Uint8Array()), "empty");
    assert.equal(await code(new TextEncoder().encode("not-a-pdf")), "not_pdf");
    const huge = new Uint8Array(4 * 1024 * 1024 + 1);
    huge.set(new TextEncoder().encode("%PDF-"));
    assert.equal(await code(huge), "too_large");
    assert.equal(await code(new TextEncoder().encode("%PDF-1.4\n% corrupted")), "corrupted");
    const encrypted = new TextEncoder().encode(`%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj
4 0 obj<</Filter/Standard/V 1/R 2/O(xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx)/U(xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx)/P -4>>endobj
trailer<</Root 1 0 R/Encrypt 4 0 R/Size 5>>
%%EOF`);
    assert.equal(await code(encrypted), "encrypted");
    const ok = await a4Pdf(() => {});
    assert.equal(await code(ok, "custom", { pageIndex: 0, x: 0, y: 0, width: 0.04, height: 1 }), "crop_out_of_bounds");
    assert.equal(await code(ok, "custom", { pageIndex: 0, x: 0.8, y: 0, width: 0.3, height: 1 }), "crop_out_of_bounds");
  });
});

describe("item sheet and bulk merge", () => {
  it("item sheet is 4×6, cost-blind, and shows qty, SKU, bin, also-pack and batch position", () => {
    const pdf = renderItemSheet({
      orderNumber: "SO-1001",
      storeName: "Flipkart",
      dispatchBy: "2026-12-30",
      batchPosition: "3 of 12",
      lines: [{ sku: "SKU-RED", name: "Red mug", quantity: "4", binCode: "A-12" }],
      associated: [{ sku: "TAPE", name: "Packing tape", quantity: "1" }],
    });
    const text = pdfText(pdf);
    assert.match(text, /SKU-RED/);
    assert.match(text, /4/);
    assert.match(text, /A-12/);
    assert.match(text, /Also pack/);
    assert.match(text, /TAPE/);
    assert.match(text, /3 of 12/);
    assert.doesNotMatch(text, /price|tax|cost|GST|margin|₹|INR/i);
    assert.match(text, /\/MediaBox \[0 0 288 432\]/);
  });

  it("merges labels_only and labels_and_sheets, reports skips, and refuses 0 or >50", async () => {
    const label1 = await thermal("L1");
    const label2 = await thermal("L2");
    const sheet1 = renderItemSheet({ orderNumber: "A", storeName: "S", dispatchBy: null, batchPosition: "1 of 2", lines: [{ sku: "S1", name: "N", quantity: "1", binCode: null }], associated: [] });
    const sheet2 = renderItemSheet({ orderNumber: "B", storeName: "S", dispatchBy: null, batchPosition: "2 of 2", lines: [{ sku: "S2", name: "N", quantity: "1", binCode: null }], associated: [] });
    const only = await mergeBulkPrint(
      [
        { orderId: "1", orderNumber: "A", croppedPdf: label1, itemSheetPdf: sheet1 },
        { orderId: "2", orderNumber: "B", croppedPdf: label2, itemSheetPdf: sheet2 },
      ],
      "labels_only"
    );
    assert.equal((await PDFDocument.load(only.pdf)).getPageCount(), 2);
    const both = await mergeBulkPrint(
      [
        { orderId: "1", orderNumber: "A", croppedPdf: label1, itemSheetPdf: sheet1 },
        { orderId: "2", orderNumber: "B", croppedPdf: label2, itemSheetPdf: sheet2 },
      ],
      "labels_and_sheets"
    );
    assert.equal((await PDFDocument.load(both.pdf)).getPageCount(), 4);
    const skipped = await mergeBulkPrint(
      [
        { orderId: "1", orderNumber: "A", croppedPdf: label1, itemSheetPdf: sheet1 },
        { orderId: "2", orderNumber: "B", croppedPdf: null, itemSheetPdf: null },
      ],
      "labels_only"
    );
    assert.deepEqual(skipped.skipped, [{ orderId: "2", orderNumber: "B" }]);
    await assert.rejects(() => mergeBulkPrint([{ orderId: "1", orderNumber: "A", croppedPdf: null, itemSheetPdf: null }], "labels_only"), /None of the selected/);
    await assert.rejects(
      () => mergeBulkPrint(Array.from({ length: 51 }, (_, i) => ({ orderId: String(i), orderNumber: String(i), croppedPdf: label1, itemSheetPdf: sheet1 })), "labels_only"),
      /At most 50/
    );
  });
});

describe("labelStatus search", () => {
  it("compiles missing/ready/printed and stays out of public quote bundles", () => {
    const def = listDef("orders", "main");
    assert.deepEqual(def.filters.labelStatus.values, ["missing", "ready", "printed"]);
    assert.equal(def.filters.labelStatus.inactive, undefined);
    const state = checkSearch("orders", "main", searchFromParams("orders", "main", rawParams(new URLSearchParams("labelStatus=ready"))), "tenant_admin");
    assert.deepEqual(state.filters.labelStatus, ["ready"]);
    assert.throws(
      () => checkSearch("orders", "main", searchFromParams("orders", "main", rawParams(new URLSearchParams("labelStatus=ready"))), "sales_rep"),
      SearchForbiddenError
    );
    assert.throws(
      () => checkSearch("orders", "main", searchFromParams("orders", "main", rawParams(new URLSearchParams("labelStatus=ready"))), "viewer"),
      SearchForbiddenError
    );
    const sql = dialect.sqlToQuery(labelStatusSql(["missing", "printed"]));
    assert.match(sql.sql, /order_labels/);
    assert.match(sql.sql, /printed_at is null|printed_at is not null/);
    const open = publicMessages(messages);
    assert.equal("search" in open, false);
    assert.equal("logistics" in open, false);
    assert.equal("alerts" in open, false);
    assert.equal(JSON.stringify(open).includes("Label ready to pack"), false);
    assert.equal(messages.search.value.labelStatus.printed, "Printed");
    assert.equal(messages.alerts.eventTypes.order.label_ready, "Label ready to pack");
  });
});
