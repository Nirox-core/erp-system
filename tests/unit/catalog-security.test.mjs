import assert from "node:assert/strict";
import { test } from "node:test";

import { csvCell } from "../../lib/audit/csv.ts";
import { can } from "../../lib/auth/rbac.ts";
import { toProductDTO } from "../../lib/catalog/dto.ts";
import { sniffImage } from "../../lib/storage/image-sniff.ts";

const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
const riff = (tag) => [...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from(tag)];

test("image sniffing trusts magic bytes only", () => {
  assert.deepEqual(sniffImage(Uint8Array.from(png)), { ext: "png", mime: "image/png" });
  assert.deepEqual(sniffImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0])), { ext: "jpg", mime: "image/jpeg" });
  assert.deepEqual(sniffImage(Uint8Array.from(riff("WEBP"))), { ext: "webp", mime: "image/webp" });
  // Spoofs: SVG / HTML / GIF / PDF / truncated headers / RIFF that is not WebP (e.g. WAVE).
  for (const bad of [
    Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"),
    Buffer.from("<!doctype html><script>1</script>"),
    Buffer.from("GIF89a\x01\x00\x01\x00"),
    Buffer.from("%PDF-1.7"),
    Buffer.from(png.slice(0, 7)),
    Buffer.from([0xff, 0xd8]),
    Buffer.from(riff("WAVE")),
    Buffer.alloc(0),
  ]) {
    assert.equal(sniffImage(Uint8Array.from(bad)), null);
  }
});

test("catalog CSV text cells neutralise formula injection from product fields", () => {
  for (const evil of ["=cmd|' /C calc'!A0", "+1+1", "-1+1", "@SUM(1)", "\t=1", "\r=1", "  =1"]) {
    const cell = csvCell(evil);
    assert.ok(cell.replace(/^"/, "").startsWith("'"), `${JSON.stringify(evil)} -> ${cell}`);
  }
  assert.equal(csvCell("Widget, large"), '"Widget, large"');
});

const row = {
  id: "p1", sku: "S1", name: "N", description: null, brand: null, category: null, barcode: null,
  barcode_type: null, uom: "pcs", cost_price: "10.0000", margin_pct: "25.0000", mrp: "20.0000",
  selling_price: "15.0000", weight_kg: null, length_cm: null, width_cm: null, height_cm: null,
  hsn_sac: null, tax_code: null, tax_profile_id: null, reorder_point: 2, variant_of: null,
  variant_attributes: null, is_bundle: false, track_inventory: true, available: "5.0000",
  reserved: "0.0000", damaged: "0.0000", in_transit: "0.0000", open_alerts: 0,
  created_at: "2026-12-17T00:00:00Z", updated_at: "2026-12-17T00:00:00Z",
};

test("cost / margin are stripped for sales_rep and viewer (and every non-cost role)", () => {
  for (const role of ["sales_rep", "viewer", "warehouse_staff"]) {
    const visible = can(role, "catalog.view_cost");
    assert.equal(visible, false, role);
    const dto = toProductDTO(row, visible);
    assert.equal(dto.costVisible, false);
    const json = JSON.stringify(dto);
    assert.ok(!("costPrice" in dto) && !("marginPct" in dto), role);
    assert.ok(!json.includes("10.0000") && !json.includes("25.0000") && !/cost|margin/i.test(json.replace("costVisible", "")), role);
  }
  for (const role of ["tenant_admin", "operations_manager"]) {
    const dto = toProductDTO(row, can(role, "catalog.view_cost"));
    assert.equal(dto.costVisible, true);
    assert.equal(dto.costPrice, "10.0000");
    assert.equal(dto.marginPct, "25.0000");
  }
  assert.equal(can(null, "catalog.view_cost"), false);
});

test("sales_rep / viewer cannot adjust stock or manage catalog or see the ledger", () => {
  for (const role of ["sales_rep", "viewer"]) {
    for (const p of ["catalog.manage", "inventory.adjust", "inventory.ledger", "inventory.settings"]) {
      assert.equal(can(role, p), false, `${role} ${p}`);
    }
    assert.equal(can(role, "inventory.view"), true);
  }
});
