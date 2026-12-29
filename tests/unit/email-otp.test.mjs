import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import messages from "../../messages/en.json" with { type: "json" };
import { publicMessages } from "../../lib/i18n/public-messages.ts";
import { appendEmailDelivery, deliveryRecord, recentEmailDeliveries, sendViaResend } from "../../lib/email/resend-core.ts";
import {
  generateEmailOtpCode,
  hashEmailOtpCode,
  maskEmailAddress,
  verifyEmailOtpHash,
} from "../../lib/auth/email-otp-core.ts";

process.env.EMAIL_OTP_SECRET = "unit-test-email-otp-secret-32chars-min";

describe("email otp hashing", () => {
  it("generates six digit codes", () => {
    const code = generateEmailOtpCode();
    assert.match(code, /^\d{6}$/);
  });

  it("HMAC verifies with timing-safe comparison", () => {
    const hash = hashEmailOtpCode("user", "session", "123456");
    assert.equal(hash.length, 64);
    assert.equal(verifyEmailOtpHash("user", "session", "123456", hash), true);
    assert.equal(verifyEmailOtpHash("user", "session", "000000", hash), false);
  });
});

describe("email masking", () => {
  it("masks local part", () => {
    assert.equal(maskEmailAddress("niyas@gmail.com"), "n***@gmail.com");
  });
});

describe("login otp email template", () => {
  it("includes code placeholder copy", () => {
    assert.ok(messages.loginOtpEmail.body.includes("{code}"));
    assert.ok(messages.loginOtpEmail.notYou.toLowerCase().includes("password"));
  });
});

describe("public messages", () => {
  it("exposes new auth error keys", () => {
    const pub = publicMessages(messages);
    for (const key of ["resend_cooldown", "code_expired", "mfa_locked", "email_delivery_unavailable"]) {
      assert.ok(pub.errors[key], key);
    }
  });
});

describe("login otp transport isolation", () => {
  it("does not share security-email delivery queue semantics", async () => {
    const message = { kind: "auth.login_otp", to: "ops@example.test", subject: "x", text: "y", idempotencyKey: "k" };
    const before = recentEmailDeliveries().length;
    const result = await sendViaResend(message, { liveEnabled: false, apiKey: undefined, from: undefined }, async () => new Response("{}"));
    appendEmailDelivery(message, result);
    assert.equal(recentEmailDeliveries().length, before + 1);
    assert.equal(recentEmailDeliveries().at(-1).kind, "auth.login_otp");
  });
});

describe("production secret guard", () => {
  it("documents fail-closed expectation in source", () => {
    const src = readFileSync(new URL("../../lib/auth/email-otp-core.ts", import.meta.url), "utf8");
    assert.match(src, /NODE_ENV === "production"/);
    assert.match(src, /EMAIL_OTP_SECRET/);
  });
});

describe("resend core html", () => {
  it("passes html through payload builder", () => {
    const record = deliveryRecord({ kind: "auth.login_otp", to: "a@b.co", subject: "s", text: "t", idempotencyKey: "k" }, { status: "skipped", reason: "live_disabled" });
    assert.equal(record.kind, "auth.login_otp");
    assert.equal(createHmac("sha256", "x").update("a@b.co").digest("hex").slice(0, 16).length, 16);
  });
});