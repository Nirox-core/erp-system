import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BUNDLE_MAX_COMPONENT_QTY, BUNDLE_MAX_COMPONENTS } from "../../lib/catalog/bundle-limits.ts";
import { bundleSetsAcrossWarehouses, bundleSetsBuildable, derivedBundleCost } from "../../lib/catalog/bundle-math.ts";
import {
  CATALOG_IMPORT_HEADERS,
  parseBundleItems,
  parseCatalogImport,
  sampleCatalogImportRows,
  toRpcRows,
} from "../../lib/catalog/csv-import.ts";
import { picklistDocument, packingSlipDocument } from "../../lib/documents/render.ts";
import { computePushQuantity } from "../../lib/marketplace/stock-math.ts";

const HEADER = CATALOG_IMPORT_HEADERS.join(",");
const row = (values) => CATALOG_IMPORT_HEADERS.map((h) => values[h] ?? "").join(",");
const csv = (...rows) => [HEADER, ...rows.map(row)].join("\r\n");
const errorsOf = (out) => out.invalid.flatMap((r) => r.errors.map((e) => `${e.field}:${e.code}`));

describe("parseBundleItems", () => {
  it("parses SKU:qty pairs, trimming whitespace", () => {
    assert.deepEqual(parseBundleItems("SKU_A:1|SKU-B:2"), {
      ok: true,
      items: [
        { sku: "SKU_A", quantity: 1 },
        { sku: "SKU-B", quantity: 2 },
      ],
    });
    assert.deepEqual(parseBundleItems(" a.1 : 3 |  b/2:9999 "), {
      ok: true,
      items: [
        { sku: "a.1", quantity: 3 },
        { sku: "b/2", quantity: 9999 },
      ],
    });
  });
  it("rejects bad syntax", () => {
    for (const bad of ["SKU_A", "SKU_A:", ":1", "SKU_A:1|", "SKU_A:1,SKU_B:1", "SKU A:1", "SKU_A:1.5", "SKU_A:-1", "SKU_A:x"]) {
      assert.deepEqual(parseBundleItems(bad), { ok: false, code: "invalid_bundle_items" }, bad);
    }
  });
  it("rejects zero and > 9999 quantities", () => {
    assert.deepEqual(parseBundleItems("A:0"), { ok: false, code: "bundle_items_quantity" });
    assert.deepEqual(parseBundleItems("A:10000"), { ok: false, code: "invalid_bundle_items" });
    assert.equal(BUNDLE_MAX_COMPONENT_QTY, 9999);
  });
  it("rejects duplicate components case-insensitively", () => {
    assert.deepEqual(parseBundleItems("abc:1|ABC:2"), { ok: false, code: "bundle_items_duplicate" });
  });
  it("allows 50 components and rejects 51", () => {
    const pairs = (n) => Array.from({ length: n }, (_, i) => `C${i}:1`).join("|");
    assert.equal(BUNDLE_MAX_COMPONENTS, 50);
    assert.equal(parseBundleItems(pairs(50)).ok, true);
    assert.deepEqual(parseBundleItems(pairs(51)), { ok: false, code: "bundle_items_too_many" });
  });
});

describe("parseCatalogImport with bundle_items", () => {
  it("accepts a combo row and forwards the recipe to SQL", () => {
    const out = parseCatalogImport(
      csv(
        { sku: "SKU2", name: "Two", selling_price: "10", stock_qty: "20" },
        { sku: "CSKU2", name: "Double", selling_price: "18", bundle_items: "sku2:2" }
      )
    );
    assert.equal(out.invalid.length, 0);
    assert.deepEqual(out.rows[1].bundle_items, [{ sku: "sku2", quantity: 2 }]);
    const rpc = toRpcRows(out.rows);
    assert.equal(rpc[0].bundle_items, null);
    assert.deepEqual(rpc[1].bundle_items, [{ sku: "sku2", quantity: 2 }]);
  });
  it("rejects stock on a bundle row (bundle_not_stockable)", () => {
    const out = parseCatalogImport(csv({ sku: "CSKU1", name: "Kit", selling_price: "5", stock_qty: "3", bundle_items: "A:1" }));
    assert.deepEqual(errorsOf(out), ["stock_qty:bundle_not_stockable"]);
  });
  it("rejects a bundle that contains itself", () => {
    const out = parseCatalogImport(csv({ sku: "KIT-1", name: "Kit", selling_price: "5", bundle_items: "a:1|kit-1:1" }));
    assert.deepEqual(errorsOf(out), ["bundle_items:bundle_items_self"]);
  });
  it("maps syntax / duplicate errors and formula injection to bundle_items", () => {
    assert.deepEqual(errorsOf(parseCatalogImport(csv({ sku: "K", name: "K", selling_price: "1", bundle_items: "A;1" }))), [
      "bundle_items:invalid_bundle_items",
    ]);
    assert.deepEqual(errorsOf(parseCatalogImport(csv({ sku: "K", name: "K", selling_price: "1", bundle_items: "A:1|a:1" }))), [
      "bundle_items:bundle_items_duplicate",
    ]);
    assert.deepEqual(errorsOf(parseCatalogImport(csv({ sku: "K", name: "K", selling_price: "1", bundle_items: "=HYPERLINK(1)" }))), [
      "bundle_items:formula_injection",
    ]);
  });
  it("a blank bundle_items cell means a simple SKU", () => {
    const out = parseCatalogImport(csv({ sku: "S", name: "S", selling_price: "1", stock_qty: "1", bundle_items: "" }));
    assert.equal(out.invalid.length, 0);
    assert.equal(out.rows[0].bundle_items, null);
  });
  it("the sample file includes a formula-safe combo row built from the sample SKUs", () => {
    const sample = sampleCatalogImportRows("WH-01");
    const combo = sample.find((r) => r.bundle_items);
    assert.ok(combo);
    assert.equal(combo.stock_qty, "");
    for (const cell of Object.values(combo)) assert.ok(!/^[=+\-@]/.test(cell), cell);
    const parsed = parseBundleItems(combo.bundle_items);
    assert.ok(parsed.ok);
    const skus = new Set(sample.map((r) => r.sku.toLowerCase()));
    for (const item of parsed.items) assert.ok(skus.has(item.sku.toLowerCase()), item.sku);
    assert.ok(CATALOG_IMPORT_HEADERS.includes("bundle_items"));
  });
});

describe("virtual availability floor math", () => {
  const c = (perBundle, available, tracked = true) => ({ perBundle, available, tracked });
  it("floor(min(available / qty)) per location", () => {
    // csku1 = sku2 x1 + sku1 x1 ; csku2 = sku2 x2
    assert.equal(bundleSetsBuildable([c("1", "20"), c("1", "10")]), BigInt(10));
    assert.equal(bundleSetsBuildable([c("2", "20")]), BigInt(10));
    assert.equal(bundleSetsBuildable([c("2", "19")]), BigInt(9));
    assert.equal(bundleSetsBuildable([c("3", "2.9999")]), BigInt(0));
  });
  it("missing or negative balances count as 0; untracked components never limit", () => {
    assert.equal(bundleSetsBuildable([c("1", null), c("1", "50")]), BigInt(0));
    assert.equal(bundleSetsBuildable([c("1", "-4")]), BigInt(0));
    assert.equal(bundleSetsBuildable([c("1", "0", false), c("1", "7")]), BigInt(7));
  });
  it("no tracked component -> null (0 for counts)", () => {
    assert.equal(bundleSetsBuildable([]), null);
    assert.equal(bundleSetsAcrossWarehouses([[]]), BigInt(0));
  });
  it("sums per warehouse instead of pooling stock across locations", () => {
    // WH1 has 5 of A and 0 of B; WH2 has 0 of A and 5 of B: pooled min = 5, real sets = 0.
    assert.equal(bundleSetsAcrossWarehouses([[c("1", "5"), c("1", "0")], [c("1", "0"), c("1", "5")]]), BigInt(0));
    assert.equal(bundleSetsAcrossWarehouses([[c("1", "5"), c("2", "6")], [c("1", "1"), c("2", "9")]]), BigInt(4));
  });
});

describe("computePushQuantity for bundle listings", () => {
  const comps = [
    { perBundle: "1", available: "5", tracked: true },
    { perBundle: "1", available: "5", tracked: true },
  ];
  it("prefers the per-warehouse buildable sum when the job context provides it", () => {
    assert.equal(computePushQuantity({ kind: "bundle", components: comps }, 0, null), 5);
    assert.equal(computePushQuantity({ kind: "bundle", components: comps, buildable: "0" }, 0, null), 0);
    assert.equal(computePushQuantity({ kind: "bundle", components: comps, buildable: "4" }, 1, null), 3);
  });
  it("applies buffer then cap, floored and never negative", () => {
    assert.equal(computePushQuantity({ kind: "bundle", components: comps, buildable: "4" }, 9, null), 0);
    assert.equal(computePushQuantity({ kind: "bundle", components: comps, buildable: "40" }, 0, 25), 25);
    assert.equal(computePushQuantity({ kind: "bundle", components: comps, buildable: "-3" }, 0, null), 0);
  });
  it("a bundle without tracked components only pushes an explicit cap", () => {
    assert.equal(computePushQuantity({ kind: "bundle", components: [], buildable: "0" }, 0, null), null);
    assert.equal(computePushQuantity({ kind: "bundle", components: [], buildable: "0" }, 0, 7), 7);
  });
});

describe("derived bundle cost", () => {
  it("sums component cost x qty with exact decimals", () => {
    assert.equal(
      derivedBundleCost(null, [
        { cost: "120.5", quantity: "1" },
        { cost: "0.3333", quantity: "3" },
      ]),
      "121.4999"
    );
    assert.equal(derivedBundleCost(null, [{ cost: "0.1", quantity: "3" }]), "0.3000");
  });
  it("an explicit bundle cost wins", () => {
    assert.equal(derivedBundleCost("99", [{ cost: "500", quantity: "1" }]), "99.0000");
  });
  it("unknown when any component cost is missing or the recipe is empty", () => {
    assert.equal(derivedBundleCost(null, [{ cost: "1", quantity: "1" }, { cost: null, quantity: "1" }]), null);
    assert.equal(derivedBundleCost(null, []), null);
  });
});

describe("combo lines on warehouse documents", () => {
  const ORDER = {
    id: "0f0e0d0c-0000-4000-8000-000000000066",
    orderNumber: "SO-000066",
    externalOrderId: null,
    channel: "pos",
    placedAt: "2026-04-05T10:00:00Z",
    slaDueAt: null,
    customerName: "Asha",
    customerPhone: null,
    carrier: null,
    trackingNumber: null,
    shippingAddress: { line1: "1 Road", line2: null, city: "Pune", region: "MH", postalCode: "411001", countryCode: "IN" },
    items: [
      {
        lineNo: 1, productId: "csku1", sku: "CSKU1", name: "Combo", uom: "ea", quantity: "2",
        unitPrice: "77777.1", lineTotal: "155554.2", taxAmount: "4321.9",
        components: [
          { id: "c1", productId: "sku1", sku: "SKU1", name: "One", uom: "ea", qtyPerBundle: "1", totalQty: "2", returnedQty: "0" },
          { id: "c2", productId: "sku2", sku: "SKU2", name: "Two", uom: "ea", qtyPerBundle: "3", totalQty: "6", returnedQty: "0" },
        ],
      },
    ],
  };
  const seller = { name: "Seller", lines: [] };

  it("picklist prints the combo heading plus indented component rows with bins", () => {
    const model = picklistDocument(ORDER, seller, new Map([["sku1", "A-01"], ["sku2", "B-02"]]));
    assert.equal(model.rows.length, 3);
    assert.equal(model.rows[0].picked, "");
    assert.match(model.rows[1].sku, /^\s+- SKU1$/);
    assert.equal(model.rows[1].bin, "A-01");
    assert.equal(model.rows[2].qty, "6");
    assert.equal(model.rows[2].bin, "B-02");
  });
  it("packing slip lists components and never carries money", () => {
    const model = packingSlipDocument(ORDER, seller);
    assert.equal(model.rows.length, 3);
    const text = JSON.stringify(model);
    for (const secret of ["77777", "155554", "4321"]) assert.ok(!text.includes(secret), secret);
  });
});
