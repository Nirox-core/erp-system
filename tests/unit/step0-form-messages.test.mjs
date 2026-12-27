import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { productCreateSchema, productUpdateSchema } from "../../lib/catalog/schemas.ts";
import { customUnit, UNITS_OF_MEASURE } from "../../lib/catalog/uom.ts";
import { fieldLabel, fieldRow, recheckErrors, schemaErrors, serverErrors } from "../../lib/forms/field-errors.ts";
import { arrivalPayload, arrivalRowsSent, bucketRowsSent, newBatchRow } from "../../lib/inventory/batch-rows.ts";
import { addToasts, createToastTimer, dropGroupErrors, TOAST_LIMIT, TOAST_MS, toastLift } from "../../lib/forms/toast-queue.ts";
import { purchaseOrderSaveSchema, supplierSaveSchema } from "../../lib/procurement/schemas.ts";
import { returnResolveSchema } from "../../lib/returns/schemas.ts";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const messages = JSON.parse(read("messages/en.json"));
const listed = (name) => [...new RegExp(`${name} = \\[([^\\]]*)\\]`).exec(read("components/settings/use-field-messages.ts"))[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
const UUID = "b0000000-0000-4000-8000-000000000001";
const NOW = "2026-01-01T00:00:00.000Z";

const ids = () => {
  let n = 0;
  return () => ++n;
};
const texts = (list) => list.map((x) => (x.more ? `+${x.more}` : x.message));

describe("error codes", () => {
  it("every code has a sentence, and every named code names the field", () => {
    assert.deepEqual(Object.keys(messages.errors.field).sort(), [...listed("FIELD_CODES"), "invalid"].sort());
    assert.deepEqual(Object.keys(messages.errors.named).sort(), listed("NAMED_CODES").sort());
    for (const [code, text] of Object.entries(messages.errors.named)) assert.match(text, /\{field\}/, code);
    for (const text of Object.values(messages.errors.field)) assert.ok(text.trim());
  });

  it("every code a form schema can raise is known", () => {
    const known = new Set([...listed("FIELD_CODES"), "invalid", ...Object.keys(messages.settings.businessProfileErrors)]);
    const files = ["catalog", "orders", "crm", "inventory", "procurement", "logistics", "returns"].map((d) => `lib/${d}/schemas.ts`);
    const unknown = [...files, "lib/tenant/business-profile.ts"].flatMap((file) =>
      [...read(file).matchAll(/(?:, |message: )"([a-z][a-z0-9]*(?:_[a-z0-9]+)*)"(?=\s*[)}])/g)].map((m) => m[1]).filter((code) => !known.has(code)).map((code) => `${file}: ${code}`)
    );
    assert.deepEqual(unknown, []);
  });
});

describe("product form", () => {
  const drawer = read("components/catalog/product-drawer.tsx");
  const labels = [...drawer.slice(drawer.indexOf("labels: {"), drawer.indexOf("sentence:")).matchAll(/^\s+"?([\w.*]+)"?: (t|tBatches)\("(\w+)"/gm)].map((m) => ({ field: m[1], ns: m[2] === "t" ? "catalog" : "batches", key: m[3] }));

  it("every field that can be wrong has a label with text", () => {
    // Not typed by the user: ids, versions, the unit switch, the images, the workspace tax profile (shown, not sent), the older name of
    // purchaseCost, and item or Product (the section it is added in).
    const internal = new Set(["productId", "expectedUpdatedAt", "weightUnit", "dimensionUnit", "images", "taxProfileId", "costPrice", "isBundle"]);
    const named = new Set(labels.map((l) => l.field));
    const missing = [...new Set([...Object.keys(productCreateSchema.in.shape), ...Object.keys(productUpdateSchema.shape)])].filter((f) => !internal.has(f) && !named.has(f));
    assert.deepEqual(missing, []);
    for (const { field, ns, key } of labels) assert.ok(messages[ns][key]?.trim(), field);
  });

  it("an empty form says required, wrong text says what is wrong", () => {
    const base = { sku: "A-1", name: "Tee", uom: "ea" };
    assert.deepEqual(schemaErrors(productCreateSchema, { ...base, name: "  " }).name, ["required"]);
    assert.deepEqual(schemaErrors(productCreateSchema, { ...base, sellingPrice: "abc" }).sellingPrice, ["invalid_decimal"]);
    assert.deepEqual(schemaErrors(productCreateSchema, { ...base, barcode: "4006381333932", barcodeType: "ean13" }).barcode, ["invalid_check_digit"]);
    assert.deepEqual(schemaErrors(productCreateSchema, { ...base, uom: "not a unit!" }).uom, ["invalid_uom"]);
    assert.deepEqual(schemaErrors(productCreateSchema, base), {});
  });

  it("unit of measure: presets keep the stored strings, an old custom unit stays an option", () => {
    assert.deepEqual([...UNITS_OF_MEASURE], ["ea", "pair", "box", "pack", "kg", "g", "l", "ml", "m", "set", "doz"]);
    for (const unit of UNITS_OF_MEASURE) {
      assert.ok(messages.catalog.uom[unit]?.trim(), unit);
      assert.equal(customUnit(unit), null);
      assert.deepEqual(schemaErrors(productCreateSchema, { sku: "A-1", name: "Tee", uom: unit }), {});
    }
    assert.equal(customUnit("carton"), "carton");
    assert.equal(customUnit("EA"), "EA"); // stored differently, so it is not rewritten
    assert.equal(customUnit(undefined), null);
    assert.equal(customUnit(""), null);
  });
});

describe("field errors", () => {
  it("names list rows by their full path, and keeps the limit", () => {
    const line = { productId: UUID, quantity: "0", unitPrice: "", taxRate: "0" };
    const errors = schemaErrors(purchaseOrderSaveSchema, { supplierId: "", warehouseId: UUID, currency: "INR", idempotencyKey: "k".repeat(20), lines: [{ ...line, quantity: "2", unitPrice: "1" }, line] });
    assert.deepEqual(errors.supplierId, ["required"]);
    assert.deepEqual(errors["lines.1.unitPrice"], ["required"]);
    assert.ok(errors["lines.1.quantity"]);
    assert.equal(errors["lines.0.quantity"], undefined);
    const supplier = schemaErrors(supplierSaveSchema, { name: "A", currency: "INR", paymentTermsDays: 400, leadTimeDays: Number.NaN });
    assert.deepEqual(supplier.paymentTermsDays, ["number_too_large|365"]);
    assert.deepEqual(supplier.leadTimeDays, ["invalid_decimal"]);
  });

  it("reports only the chosen branch of a union", () => {
    const errors = schemaErrors(returnResolveSchema, { returnRequestId: UUID, expectedUpdatedAt: NOW, idempotencyKey: "k".repeat(20), resolution: "marketplace_claim", claimedAmount: "" });
    assert.deepEqual(Object.keys(errors), ["claimedAmount"]);
  });

  it("labels: exact path, then the row pattern, then the list", () => {
    const labels = { lines: "Products", "lines.*.quantity": "Quantity", country: "Country" };
    assert.deepEqual(fieldLabel(labels, "lines.2.quantity"), { label: "Quantity", row: 3 });
    assert.deepEqual(fieldLabel(labels, "lines.0.other"), { label: "Products", row: 1 });
    assert.equal(fieldLabel(labels, "nope"), null);
    assert.equal(fieldRow("conditions.countries.0"), null);
  });

  it("an error stays until its own field is right; editing another field keeps it", () => {
    const input = { sku: "", name: "", uom: "ea" };
    const errors = schemaErrors(productCreateSchema, input);
    const first = recheckErrors({ schema: productCreateSchema, input, errors, field: "name", raw: "Tee" });
    assert.deepEqual(Object.keys(first.errors), ["sku"]);
    const second = recheckErrors({ schema: productCreateSchema, input: first.input, errors: first.errors, field: "sku", raw: "" });
    assert.deepEqual(second.errors.sku, ["required"]);
  });

  it("server columns become form fields and nothing is dropped", () => {
    const known = (f) => ["sellingPrice"].includes(f);
    assert.deepEqual(serverErrors({ selling_price: ["not_positive"], other_thing: ["invalid"], empty: [] }, known), { sellingPrice: ["not_positive"], other_thing: ["invalid"] });
  });
});

describe("pop-ups", () => {
  it("newest batch on top, in form order", () => {
    const id = ids();
    let list = addToasts([], { messages: ["old"], tone: "success" }, id);
    list = addToasts(list, { messages: ["a", "b"], tone: "error", groupKey: "f" }, id);
    assert.deepEqual(texts(list), ["a", "b", "old"]);
  });

  it("shows at most five: the fifth stands for the rest", () => {
    const five = addToasts([], { messages: ["1", "2", "3", "4", "5"], tone: "error" }, ids());
    assert.deepEqual(texts(five), ["1", "2", "3", "4", "5"]);
    const seven = addToasts(five, { messages: ["a", "b", "c", "d", "e", "f", "g"], tone: "error" }, ids());
    assert.equal(seven.length, TOAST_LIMIT);
    assert.deepEqual(texts(seven), ["a", "b", "c", "d", "+3"]);
    assert.match(messages.common.moreFields, /^…and \{count/);
  });

  it("saving again replaces the pop-ups of the same form only", () => {
    const id = ids();
    let list = addToasts([], { messages: ["x"], tone: "error", groupKey: "other" }, id);
    list = addToasts(list, { messages: ["a", "b"], tone: "error", groupKey: "f" }, id);
    list = addToasts(list, { messages: ["b"], tone: "error", groupKey: "f" }, id);
    assert.deepEqual(texts(list), ["b", "x"]);
    list = addToasts(list, { messages: ["Saved"], tone: "success", groupKey: "f" }, id);
    assert.deepEqual(texts(list), ["Saved", "x"]);
    assert.deepEqual(texts(dropGroupErrors(list, "f")), ["Saved", "x"]);
    assert.deepEqual(texts(dropGroupErrors(list, "other")), ["Saved"]);
  });

  it("the timer stands still while paused and goes on with what was left", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let done = 0;
    const timer = createToastTimer(TOAST_MS, () => done++);
    t.mock.timers.tick(3_000);
    timer.pause();
    timer.pause();
    t.mock.timers.tick(60_000);
    assert.equal(done, 0);
    timer.resume();
    timer.resume();
    t.mock.timers.tick(1_999);
    assert.equal(done, 0);
    t.mock.timers.tick(1);
    assert.equal(done, 1);
  });

  it("rises above a Save row it would cover, and stays put otherwise", () => {
    assert.equal(toastLift({ bottom: 884, height: 100, obstacles: [{ top: 830, bottom: 874 }] }), 884 - 822);
    assert.equal(toastLift({ bottom: 884, height: 100, obstacles: [{ top: 200, bottom: 244 }] }), 0);
    assert.equal(toastLift({ bottom: 884, height: 100, obstacles: [] }), 0);
  });
});

it("receiving: the sent rows are the payload rows, so an error lands on the row it is about", () => {
  const rows = [
    newBatchRow({ bucket: "available", quantity: "2", batchId: "a" }),
    newBatchRow({ bucket: "damaged", quantity: "1" }),
    newBatchRow({ bucket: "available", quantity: "0" }),
    newBatchRow({ bucket: "available", quantity: "1" }),
  ];
  for (const known of [true, false]) assert.equal(arrivalRowsSent(rows, known).length, arrivalPayload(rows, known).length);
  assert.deepEqual(arrivalRowsSent(rows, true).map((r) => rows.indexOf(r)), [0, 3]);
  assert.deepEqual(arrivalRowsSent(rows, false).map((r) => rows.indexOf(r)), [0, 1, 3]);
  assert.deepEqual(bucketRowsSent(rows).map((r) => rows.indexOf(r)), [0, 1, 3]);
});
