import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { camelizeKeys } from "../../lib/db/json.ts";
import { hashImpersonationToken, impersonationKeys, mintImpersonationCookie, readImpersonationCookie } from "../../lib/platform/impersonation-token.ts";
import { adminPlanChangeSchema, quotaOverrideSchema } from "../../lib/platform/schemas.ts";
import { agingBucket, agingTotals, fifoValue, purchaseOrderTotals, wacValue, weightedAverageCost } from "../../lib/procurement/costing.ts";
import { goodsReceiptSchema, purchaseOrderSaveSchema, supplierPaymentSchema } from "../../lib/procurement/schemas.ts";
import { parseFreightCsv } from "../../lib/reconciliation/freight-csv.ts";
import { freightVariance } from "../../lib/reconciliation/freight-math.ts";
import { simulateCarrierBills } from "../../lib/reconciliation/freight-sandbox.ts";
import { freightReviewSchema } from "../../lib/reconciliation/schemas.ts";
import { parseSettlementCsv, settlementCsv } from "../../lib/reconciliation/settlement-csv.ts";
import { settlementTotals } from "../../lib/reconciliation/settlement-math.ts";
import { generateSandboxSettlement, SANDBOX_SETTLEMENT_CHANNELS } from "../../lib/reconciliation/settlement-sandbox.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";

describe("weighted average cost", () => {
  const wac = (onHand, currentCost, received, landedUnitCost) => weightedAverageCost({ onHand, currentCost, received, landedUnitCost });
  it("blends existing and received stock exactly", () => {
    assert.equal(wac("10", "100", "10", "120"), "110.0000");
    assert.equal(wac("3", "0.1", "7", "0.2"), "0.1700");
    assert.equal(wac("1", "10", "2", "11"), "10.6667"); // half away from zero, scale 4
  });
  it("uses the landed cost for first-time, empty or uncosted stock", () => {
    assert.equal(wac("0", "999", "5", "12.5"), "12.5000");
    assert.equal(wac("-2", "999", "5", "12.5"), "12.5000");
    assert.equal(wac("8", null, "5", "12.5"), "12.5000");
  });
  it("does not lose precision on large values", () => {
    assert.equal(wac("9999999", "9999999.9999", "1", "9999999.9999"), "9999999.9999");
  });
});

describe("purchase order totals and landed cost", () => {
  it("spreads freight by value, converts with the locked rate and excludes tax", () => {
    const t = purchaseOrderTotals({
      currency: "USD", exchangeRate: "83.5", shippingTotal: "30",
      lines: [{ quantity: "10", unitPrice: "20", taxRate: "18" }, { quantity: "5", unitPrice: "20" }],
    });
    assert.deepEqual([t.subtotal, t.taxTotal, t.shippingTotal, t.total], ["300.0000", "36.0000", "30.0000", "366.0000"]);
    // (200 + 20) / 10 * 83.5 and (100 + 10) / 5 * 83.5
    assert.deepEqual(t.landedUnitCosts, ["1837.0000", "1837.0000"]);
  });
  it("spreads freight by quantity when every line is free", () => {
    assert.deepEqual(purchaseOrderTotals({ currency: "INR", exchangeRate: "1", shippingTotal: "9", lines: [{ quantity: "1", unitPrice: "0" }, { quantity: "2", unitPrice: "0" }] }).landedUnitCosts, ["3.0000", "3.0000"]);
  });
  it("rounds lines to the currency's minor unit", () => {
    assert.equal(purchaseOrderTotals({ currency: "JPY", exchangeRate: "0.55", lines: [{ quantity: "3", unitPrice: "10.5" }] }).subtotal, "32.0000");
  });
});

describe("inventory valuation", () => {
  const layers = [{ quantity: "10", unitCost: "100" }, { quantity: "10", unitCost: "130" }];
  it("FIFO keeps the newest layers on hand", () => {
    assert.equal(fifoValue({ onHand: "15", layers, openingUnitCost: "90" }), "1800.0000"); // 10*130 + 5*100
    assert.equal(fifoValue({ onHand: "4", layers, openingUnitCost: "90" }), "520.0000");
  });
  it("values stock older than the first receipt at the opening cost", () => {
    assert.equal(fifoValue({ onHand: "25", layers, openingUnitCost: "90" }), "2750.0000");
    assert.equal(fifoValue({ onHand: "2", layers: [], openingUnitCost: null }), "0.0000");
    assert.equal(fifoValue({ onHand: "0", layers, openingUnitCost: "90" }), "0.0000");
  });
  it("WAC value is quantity times cost", () => {
    assert.equal(wacValue("15", "115.3333"), "1729.9995");
    assert.equal(wacValue("15", null), "0.0000");
  });
  it("ageing buckets have no gaps", () => {
    assert.deepEqual([null, -3, 0, 1, 30, 31, 60, 61, 90, 91].map(agingBucket), [
      "current", "current", "current", "d1_30", "d1_30", "d31_60", "d31_60", "d61_90", "d61_90", "d90_plus",
    ]);
    const t = agingTotals([{ daysOverdue: 0, amount: "0.1" }, { daysOverdue: 5, amount: "0.2" }, { daysOverdue: 95, amount: "10" }]);
    assert.deepEqual([t.current, t.d1_30, t.d90_plus, t.total], ["0.1000", "0.2000", "10.0000", "10.3000"]);
  });
});

describe("settlement math", () => {
  const line = (over) => ({
    lineType: "sale", externalOrderId: "A-1", grossAmount: "0", commission: "0", platformFee: "0", shippingCharge: "0", returnDeduction: "0", taxWithheld: "0",
    otherAdjustment: "0", expectedCommission: null, ...over,
  });
  it("separates the payout gap from the commission gap", () => {
    const t = settlementTotals(
      [
        line({ grossAmount: "1000", commission: "175", platformFee: "18", shippingCharge: "60", taxWithheld: "10", expectedCommission: "150" }),
        line({ lineType: "rto", returnDeduction: "120" }),
        line({ lineType: "adjustment", otherAdjustment: "-5.5" }),
      ],
      "600"
    );
    assert.equal(t.expectedPayout, "611.5000");
    assert.equal(t.payoutVariance, "-11.5000");
    assert.equal(t.commissionVariance, "25.0000");
  });
  it("has no payout variance until the bank amount is known", () => {
    assert.equal(settlementTotals([line({ grossAmount: "1" })], null).payoutVariance, null);
  });
  for (const channel of SANDBOX_SETTLEMENT_CHANNELS) {
    it(`sandbox ${channel}: deterministic, with commission, RTO and payout problems`, () => {
      const input = { channel, settlementRef: "SBX-1", currency: "INR", orders: [] };
      const batch = generateSandboxSettlement(input);
      assert.deepEqual(generateSandboxSettlement(input), batch);
      assert.notDeepEqual(generateSandboxSettlement({ ...input, settlementRef: "SBX-2" }), batch);
      const t = settlementTotals(batch.lines, batch.actualPayout);
      assert.ok(Number(t.commissionVariance) > 0);
      assert.ok(Number(t.payoutVariance) < 0);
      assert.ok(batch.lines.some((l) => l.lineType === "rto" && Number(l.returnDeduction) > 0));
      assert.ok(batch.lines.some((l) => l.externalOrderId.startsWith("SBX-UNKNOWN-")));
    });
  }
  it("sandbox uses the workspace's real orders when there are any", () => {
    const batch = generateSandboxSettlement({ channel: "amazon", settlementRef: "R-1", currency: "INR", orders: [{ externalOrderId: "402-1", grandTotal: "1000.0000", returned: false }] });
    assert.equal(batch.lines.length, 2);
    assert.deepEqual([batch.lines[0].externalOrderId, batch.lines[0].expectedCommission, batch.lines[0].commission], ["402-1", "150.0000", "175.0000"]);
  });
});

describe("settlement CSV", () => {
  const HEAD = "line_type,order_id,gross_amount,commission,other_adjustment,expected_commission";
  it("parses lines, quoted cells and a signed adjustment", () => {
    const res = parseSettlementCsv(`${HEAD}\r\nsale,"402-1",1000.50,150,,140\r\nadjustment,,0,0,-25.5,\r\n`);
    assert.ok(res.ok);
    assert.deepEqual(res.rows.map((r) => [r.lineType, r.externalOrderId, r.grossAmount, r.otherAdjustment, r.expectedCommission]), [
      ["sale", "402-1", "1000.50", "0", "140"], ["adjustment", null, "0", "-25.5", null],
    ]);
  });
  it("reports every bad cell with its row and accepts nothing", () => {
    const res = parseSettlementCsv(`${HEAD}\nsale,=HYPERLINK(1),"1,000",10,,\nrefund,,5,-1,,\n`);
    assert.equal(res.ok, false);
    assert.deepEqual(res.errors, [
      { row: 1, field: "order_id", code: "invalid_reference" },
      { row: 1, field: "gross_amount", code: "invalid_amount" },
      { row: 2, field: "line_type", code: "invalid_line_type" },
      { row: 2, field: "order_id", code: "required" },
      { row: 2, field: "commission", code: "invalid_amount" },
    ]);
  });
  it("refuses unknown, repeated and missing columns, extra cells and empty files", () => {
    const err = (text) => parseSettlementCsv(text).fileError;
    assert.equal(err(`${HEAD},tenant_id\nsale,A,1,0,,,x\n`), "unknown_column");
    assert.equal(err("line_type,order_id,gross_amount,gross_amount,commission\nsale,A,1,1,0\n"), "duplicate_column");
    assert.equal(err("line_type,order_id,gross_amount\nsale,A,1\n"), "missing_column");
    assert.equal(err(`${HEAD}\nsale,A,1,0,,,9\n`), "malformed");
    assert.equal(err(`${HEAD}\n`), "no_data_rows");
    assert.equal(err(`${HEAD}\n${"sale,A,1,0,,\n".repeat(2001)}`), "too_many_rows");
  });
  it("exports formula-safe text and keeps negative amounts numeric", () => {
    const { rows } = parseSettlementCsv(`${HEAD}\nadjustment,,0,0,-25.5,\n`);
    const csv = settlementCsv({ channel: "amazon", settlementRef: "S-1", currency: "INR" }, [
      { ...rows[0], externalOrderId: "=cmd|calc", netAmount: "-25.5000", erpGross: null, flags: ["order_not_found", "gross_mismatch"] },
    ]);
    const cells = csv.split("\r\n")[1].split(",");
    assert.equal(cells[4], "'=cmd|calc");
    assert.equal(cells[11], "-25.5");
    assert.equal(cells.at(-1), "order_not_found|gross_mismatch");
    assert.throws(() => settlementCsv({ channel: "a", settlementRef: "b", currency: "INR" }, [{ ...rows[0], netAmount: "=1+1", erpGross: null, flags: [] }]));
  });
});

describe("freight reconciliation", () => {
  const base = { expectedAmount: "80", billedAmount: "95.5", quotedWeightKg: "1", billedWeightKg: "1.5", codExpected: "500", codRemitted: "450" };
  it("computes freight, weight and COD differences", () => {
    assert.deepEqual(freightVariance(base), { freightVariance: "15.5000", weightVarianceKg: "0.5000", codOutstanding: "50.0000", codStatus: "partial", overcharged: true });
  });
  it("is silent about what is not billed yet and never overcharged when cheaper", () => {
    assert.deepEqual(freightVariance({ ...base, billedAmount: null, billedWeightKg: null, codExpected: "0", codRemitted: null }), {
      freightVariance: null, weightVarianceKg: null, codOutstanding: "0.0000", codStatus: "not_applicable", overcharged: false,
    });
    assert.equal(freightVariance({ ...base, billedAmount: "70", billedWeightKg: "1" }).overcharged, false);
  });
  it("parses carrier bills and refuses duplicates and empty rows", () => {
    const ok = parseFreightCsv("awb,billed_amount,billed_weight_kg,cod_remitted_amount,cod_remitted_at\nAWB12345,95.50,1.5,500,2026-12-01\n");
    assert.ok(ok.ok);
    assert.deepEqual(ok.rows[0], { awb: "AWB12345", billedAmount: "95.50", billedWeightKg: "1.5", codRemittedAmount: "500", codRemittedAt: "2026-12-01" });
    const bad = parseFreightCsv("awb,billed_amount,cod_remitted_at\nAWB12345,1,2026-02-30\nAWB12345,2,\nAWB99999,,\n");
    assert.deepEqual(bad.errors.map((e) => `${e.row}:${e.field}:${e.code}`), ["1:cod_remitted_at:invalid_date", "2:awb:duplicate", "3:row:nothing_to_record"]);
  });
  it("simulator is deterministic, produces discrepancies and never over-remits COD", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ shipmentId: `ship-${i}`, currency: "INR", expectedAmount: "80.0000", quotedWeightKg: "1.0000", codExpected: i % 2 ? "499.0000" : "0.0000" }));
    const bills = simulateCarrierBills(rows, "2026-12-01");
    assert.deepEqual(simulateCarrierBills(rows, "2026-12-01"), bills);
    const heavier = bills.filter((b) => Number(b.billedWeightKg) > 1).length;
    assert.ok(heavier > 20 && heavier < 120, `${heavier} of 200 re-weighed`);
    assert.ok(bills.every((b, i) => !b.codRemittedAmount || Number(b.codRemittedAmount) <= Number(rows[i].codExpected)));
  });
});

describe("impersonation cookie", () => {
  const ring = (current, previous = []) => ({ current: { version: 2, key: current }, previous: new Map(previous.map((k, i) => [i, k])) });
  const keyA = randomBytes(32);
  const keys = impersonationKeys(ring(keyA));
  it("round-trips to the stored hash and never contains it", () => {
    const { cookie, sessionHash } = mintImpersonationCookie("user-1", keys);
    assert.match(sessionHash, /^[0-9a-f]{64}$/);
    assert.equal(readImpersonationCookie(cookie, "user-1", keys), sessionHash);
    assert.equal(hashImpersonationToken(cookie.split(".")[1]), sessionHash);
    assert.ok(!cookie.includes(sessionHash));
  });
  it("rejects tampering, another user, another key and malformed values", () => {
    const { cookie } = mintImpersonationCookie("user-1", keys);
    const [v, token, mac] = cookie.split(".");
    const flip = (s) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    for (const [value, user, k] of [
      [`${v}.${flip(token)}.${mac}`, "user-1", keys], [`${v}.${token}.${flip(mac)}`, "user-1", keys], [cookie, "user-2", keys],
      [cookie, "user-1", impersonationKeys(ring(randomBytes(32)))], ["", "user-1", keys], [`v2.${token}.${mac}`, "user-1", keys], [`${cookie}x`, "user-1", keys],
    ]) assert.equal(readImpersonationCookie(value, user, k), null);
  });
  it("survives key rotation while the old key is kept", () => {
    const { cookie, sessionHash } = mintImpersonationCookie("user-1", keys);
    assert.equal(readImpersonationCookie(cookie, "user-1", impersonationKeys(ring(randomBytes(32), [keyA]))), sessionHash);
  });
});

describe("Phase 8 validation", () => {
  const po = { idempotencyKey: "po-key-00000001", supplierId: ID, warehouseId: ID, currency: "usd", lines: [{ productId: ID, quantity: "5", unitPrice: "10" }] };
  it("purchase orders: no client totals, no duplicates, positive quantities", () => {
    assert.equal(purchaseOrderSaveSchema.parse(po).currency, "USD");
    for (const bad of [
      { ...po, total: "1" }, { ...po, tenantId: ID }, { ...po, lines: [] }, { ...po, lines: [po.lines[0], po.lines[0]] }, { ...po, idempotencyKey: undefined },
      { ...po, lines: [{ ...po.lines[0], quantity: "0" }] }, { ...po, lines: [{ ...po.lines[0], unitPrice: "-1" }] }, { ...po, exchangeRate: "0.0" },
    ]) assert.equal(purchaseOrderSaveSchema.safeParse(bad).success, false, JSON.stringify(bad));
  });
  it("receiving accepts quantities only", () => {
    const r = { purchaseOrderId: ID, idempotencyKey: "rcv-key-0000001", lines: [{ itemId: ID, quantity: "2" }, { itemId: ID2, quantity: "1" }] };
    assert.ok(goodsReceiptSchema.safeParse(r).success);
    assert.equal(goodsReceiptSchema.safeParse({ ...r, lines: [{ ...r.lines[0], unitCost: "1" }] }).success, false);
    assert.equal(goodsReceiptSchema.safeParse({ ...r, lines: [r.lines[0], r.lines[0]] }).success, false);
  });
  it("payments, freight reviews and platform changes need their mandatory fields", () => {
    const pay = { purchaseOrderId: ID, amount: "10", method: "upi", paidAt: "2026-12-01", idempotencyKey: "pay-key-0000001" };
    assert.ok(supplierPaymentSchema.safeParse(pay).success);
    assert.equal(supplierPaymentSchema.safeParse({ ...pay, amount: "0.00" }).success, false);
    const review = { reconciliationId: ID, expectedUpdatedAt: "2026-12-01T00:00:00.000Z" };
    assert.equal(freightReviewSchema.safeParse({ ...review, action: "dispute" }).success, false);
    assert.equal(freightReviewSchema.safeParse({ ...review, action: "resolve", resolution: "credited" }).success, false);
    assert.ok(freightReviewSchema.safeParse({ ...review, action: "resolve", resolution: "credited", creditAmount: "5" }).success);
    assert.equal(adminPlanChangeSchema.safeParse({ tenantId: ID, planCode: "starter", reason: "   " }).success, false);
    assert.equal(quotaOverrideSchema.safeParse({ tenantId: ID, metric: "skus", mode: "set", reason: "support case" }).success, false);
    assert.ok(quotaOverrideSchema.safeParse({ tenantId: ID, metric: "skus", mode: "unlimited", reason: "support case" }).success);
  });
  it("RPC JSON is camelised, audit payloads stay verbatim", () => {
    assert.deepEqual(camelizeKeys({ total_rows: 1, failures_24h: 2, rows: [{ old_values: { plan_code: "x" } }] }), { totalRows: 1, failures24h: 2, rows: [{ oldValues: { plan_code: "x" } }] });
  });
});
