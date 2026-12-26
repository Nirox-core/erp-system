import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { describe, it } from "node:test";

import { batchRowsPayload, batchTotal, bucketRowsPayload, newBatchRow, plainQuantity, withoutSign } from "../../lib/inventory/batch-rows.ts";
import { bucketBatchesSchema, stockBatchesSchema } from "../../lib/catalog/schemas.ts";

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const messages = JSON.parse(read("messages/en.json"));
const listed = (path, name) => [...new RegExp(`${name} = \\[([^\\]]*)\\]`).exec(read(path))[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);

describe("Stage 3A messages", () => {
  it("every known refusal detail and field code has a sentence, and none is left over", () => {
    assert.deepEqual(Object.keys(messages.errors.detail).sort(), listed("components/settings/use-action-message.ts", "KNOWN_DETAILS").sort());
    assert.deepEqual(Object.keys(messages.errors.field).sort(), [...listed("components/settings/use-field-messages.ts", "FIELD_CODES"), "invalid"].sort());
  });

  it("covers every detail that migration 036 raises for the new errors", () => {
    const file = readdirSync(new URL("../../supabase/migrations/", import.meta.url)).find((f) => f.startsWith("20260105000036"));
    const sql = read(`supabase/migrations/${file}`);
    const details = new Set([...sql.matchAll(/ERRCODE = 'OM03[5678]', DETAIL = '([a-z_]+)'/g)].map((m) => m[1]));
    details.delete("batch_required"); // its own error sentence says the same
    assert.ok(details.size > 5);
    for (const detail of details) assert.ok(messages.errors.detail[detail], detail);
  });

  it("the new screens have no empty text", () => {
    const walk = (value, path) => (typeof value === "string" ? assert.ok(value.trim(), path) : Object.entries(value).forEach(([k, v]) => walk(v, `${path}.${k}`)));
    for (const ns of ["batches", "buyingList", "stockCounts"]) walk(messages[ns], ns);
  });
});

describe("batch form rows", () => {
  it("one row without a quantity stands for the whole movement, whatever its sign", () => {
    const row = newBatchRow({ batchNumber: "L1", expiryDate: "2027-01-31" });
    assert.deepEqual(batchRowsPayload([row], "-5"), [{ batchNumber: "L1", expiryDate: "2027-01-31", mfgDate: null, quantity: "5" }]);
    assert.ok(stockBatchesSchema.safeParse(batchRowsPayload([row], "-5")).success);
    assert.deepEqual(batchTotal([row], "5"), { total: "5", matches: true });
  });

  it("with several rows nothing is filled in, and the total says what is missing", () => {
    const rows = [newBatchRow({ batchId: "00000000-0000-4000-8000-000000000001", quantity: "0.1" }), newBatchRow({ batchNumber: "L2", expiryDate: "2027-01-31", quantity: "0.2" })];
    assert.deepEqual(batchTotal(rows, "0.3"), { total: "0.3", matches: true });
    assert.deepEqual(batchTotal(rows, "1"), { total: "0.3", matches: false });
    assert.equal(batchTotal([{ ...rows[0], quantity: "x" }, rows[1]], "1"), null);
    assert.equal(batchRowsPayload([rows[0], { ...rows[1], quantity: "" }], "1")[1].quantity, "");
  });

  it("an existing batch sends only its id; blank parcel rows are left out", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const rows = [newBatchRow({ batchId: id, batchNumber: "typed before", quantity: "2", bucket: "damaged" }), newBatchRow({ quantity: "0" }), newBatchRow()];
    assert.deepEqual(bucketRowsPayload(rows), [{ batchId: id, quantity: "2", bucket: "damaged" }]);
    assert.ok(bucketBatchesSchema.safeParse(bucketRowsPayload(rows)).success);
  });

  it("shows stored quantities the way people type them", () => {
    assert.equal(plainQuantity("7.0000"), "7");
    assert.equal(plainQuantity("0.2500"), "0.25");
    assert.equal(withoutSign(" +4 "), "4");
  });
});
