import assert from "node:assert/strict";
import { test } from "node:test";

import { isSensitiveAuditKey, redactAuditValue, stripRestrictedFields } from "../../lib/audit/redact.ts";

test("redacts every secret key name, also nested and in arrays", () => {
  const secrets = [
    "password", "passwd", "private_key", "privateKey", "otp", "otpCode", "otp_code",
    "pin", "user_pin", "userPin", "upi_mpin", "access_token", "refresh_token",
    "client_secret", "webhook_secret", "apiKey", "Authorization", "service_role",
  ];
  for (const key of secrets) {
    assert.equal(isSensitiveAuditKey(key), true, key);
  }
  const out = redactAuditValue({
    name: "A",
    conn: { private_key: "k", nested: [{ refresh_token: "r", ok: 1 }] },
  });
  assert.deepEqual(out, {
    name: "A",
    conn: { private_key: "[redacted]", nested: [{ refresh_token: "[redacted]", ok: 1 }] },
  });
});

test("keeps shipping, mapping, and postal-code keys", () => {
  for (const key of [
    "shipping_address", "sku_mapping", "pin_code", "pinCode", "pincode",
    "spinner", "footprint", "name", "status",
  ]) {
    assert.equal(isSensitiveAuditKey(key), false, key);
  }
});

test("strips cost fields only when hidden", () => {
  const row = { cost_price: "10.0000", lines: [{ margin_pct: "5", qty: 2 }] };
  assert.deepEqual(stripRestrictedFields(row, true), { lines: [{ qty: 2 }] });
  assert.deepEqual(stripRestrictedFields(row, false), row);
});
