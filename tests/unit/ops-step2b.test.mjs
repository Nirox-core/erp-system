import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { plainAmount, previewComponents, previewCost, previewMargin, recipeLineCost, typedAmount } from "../../lib/catalog/cost-preview.ts";
import { componentsCost, costBreakdown } from "../../lib/catalog/cost-math.ts";
import { countsStock } from "../../lib/catalog/stock-counted.ts";

const messages = JSON.parse(readFileSync("messages/en.json", "utf8"));
const source = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

test("typed amounts: only what the server accepts counts", () => {
  assert.equal(typedAmount(" 100.00 "), "100.00");
  for (const half of ["", "abc", "1.", "-5", "1,200", "1.23456", "12345678901"]) assert.equal(typedAmount(half), null, half);
  assert.equal(plainAmount("100.0000"), "100");
  assert.equal(plainAmount("8.5000"), "8.5");
  assert.equal(plainAmount(null), "");
});

test("live cost: 100 + 8% + 3 = 111, and the same as the saved arithmetic", () => {
  const extras = [{ basis: "percent", value: "8" }, { basis: "amount", value: "3.00" }];
  assert.equal(previewCost("100.00", extras).total, "111.0000");
  assert.deepEqual(previewCost("100.00", extras).extras, ["8.0000", "3.0000"]);
  assert.deepEqual(previewCost("100.00", extras), costBreakdown("100.00", extras));
});

test("live cost: an empty line is nothing yet, a wrong one makes the total unknown", () => {
  assert.equal(previewCost("100", [{ basis: "percent", value: "" }]).total, "100.0000");
  assert.equal(previewCost("100", [{ basis: "percent", value: "8," }]), null);
  assert.equal(previewCost(null, [{ basis: "amount", value: "3" }]), null);
  assert.equal(previewCost("0", [{ basis: "percent", value: "50" }]).total, "0.0000");
  assert.equal(previewCost("33.3333", [{ basis: "percent", value: "33.3333" }]).total, "44.4444");
});

test("a Product: 2 x 111 + 1 x 12 + 3 = 237; one item without a cost makes it unknown", () => {
  const parts = [{ cost: "111.0000", quantity: "2" }, { cost: "12", quantity: "1" }];
  const items = previewComponents(parts);
  assert.equal(items, "234.0000");
  assert.equal(items, componentsCost(parts));
  assert.equal(previewCost(items, [{ basis: "amount", value: "3" }]).total, "237.0000");
  assert.equal(previewCost(items, [{ basis: "percent", value: "10" }]).total, "257.4000");
  assert.equal(previewComponents([...parts, { cost: null, quantity: "1" }]), null);
  assert.equal(previewComponents([{ cost: "5", quantity: "" }]), null);
  assert.equal(previewComponents([]), null);
  assert.equal(recipeLineCost({ cost: "111", quantity: "2" }), "222.0000");
  assert.equal(recipeLineCost({ cost: null, quantity: "2" }), null);
  assert.equal(recipeLineCost({ cost: "111", quantity: "1.5" }), null);
});

test("live margin has 2 decimals, may be negative and never divides by zero", () => {
  assert.equal(previewMargin("150", "111.0000"), "26.00");
  assert.equal(previewMargin("100", "150"), "-50.00");
  assert.equal(previewMargin("3", "1"), "66.67");
  assert.equal(previewMargin("0", "10"), null);
  assert.equal(previewMargin("", "10"), null);
  assert.equal(previewMargin("10", null), null);
});

test("a stock figure is shown only where stock is counted", () => {
  assert.equal(countsStock({ isBundle: true, trackInventory: false }), true);
  assert.equal(countsStock({ isBundle: false, trackInventory: true }), true);
  assert.equal(countsStock({ isBundle: false, trackInventory: false }), false);
});

test("every CSV row error and warning has a sentence", () => {
  const code = source("lib/catalog/csv-import.ts");
  const union = (name) => {
    const at = code.indexOf(`export type ${name} =`);
    assert.notEqual(at, -1, name);
    return [...code.slice(at, code.indexOf(";", at)).matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
  };
  const { rowErrors, rowWarnings } = messages.catalog.import;
  const typed = [...code.matchAll(/^export type (CatalogImport\w*(?:Code|Error|Warning)\w*) =/gm)].map((m) => m[1]).filter((n) => n !== "CatalogImportFileError");
  assert.ok(typed.length >= 2, typed.join());
  for (const name of typed) {
    const known = /Warning/.test(name) ? rowWarnings : rowErrors;
    for (const c of union(name)) assert.ok(known[c], `${name}.${c}`);
  }
  // Shape checks answer with the code given in the schema.
  const shape = code.slice(code.indexOf("const blankToNull"), code.indexOf("export type CatalogImportFileError"));
  for (const m of shape.matchAll(/(?:message: |, |code: )"([a-z]+(?:_[a-z]+)+)"/g)) assert.ok(rowErrors[m[1]], m[1]);
});

test("staff screens say Product and Item, never combo, bundle or component", () => {
  // Column and placeholder names stay as they are in files.
  const plain = (text) => text.replace(/bundle_items|\{combo\}/g, "");
  const walk = (node, path) => {
    if (typeof node === "string") assert.doesNotMatch(plain(node), /\b(combos?|bundles?|kits?|components?|virtual)\b/i, path);
    else for (const [key, value] of Object.entries(node)) walk(value, `${path}.${key}`);
  };
  walk(messages, "messages");
});

test("costs are rendered only behind the cost check, and a Product has no purchase price", () => {
  const drawer = source("components/catalog/product-drawer.tsx");
  assert.match(drawer, /const costVisible = canViewCost && \(product \? product\.costVisible : true\);/);
  assert.match(drawer, /\{costVisible \? \(\s*<CostSection/);
  assert.equal(drawer.match(/<CostSection/g).length, 1);
  assert.match(drawer, /purchaseCost: isBundle \? undefined : purchaseCost\.trim\(\) \|\| null/);
  assert.doesNotMatch(drawer, /name="costPrice"/);
});

test("every product picker says what it picks for", () => {
  const purpose = {
    "components/catalog/product-drawer.tsx": "component",
    "components/integrations/cross-listing-wizard.tsx": "publish",
    "components/procurement/po-drawer.tsx": "purchase",
  };
  for (const [file, value] of Object.entries(purpose)) assert.match(source(file), new RegExp(`purpose="${value}"`), file);
  // Everywhere else the default is what can be sold.
  assert.match(source("components/commerce/sku-combobox.tsx"), /purpose = "sell"/);
});
