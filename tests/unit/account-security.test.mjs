import assert from "node:assert/strict";
import { test } from "node:test";

import { base32Decode, base32Encode, totp } from "../../scripts/totp.ts";
import { changePasswordSchema, newPasswordSchema, resetPasswordSchema } from "../../lib/auth/password-policy.ts";
import { generateRecoveryCodes, hashRecoveryCode, normalizeRecoveryCode, RECOVERY_CODE_COUNT } from "../../lib/auth/recovery-codes.ts";
import { mfaUrl, safeNext } from "../../lib/auth/sign-in-url.ts";
import { deliveryRecord, emailConfig, RESEND_ENDPOINT, sendViaResend } from "../../lib/email/resend-core.ts";

const LIVE = emailConfig({ EMAIL_LIVE_ENABLED: "true", RESEND_API_KEY: "re_test_key_value", EMAIL_FROM: "ERP <no-reply@erp.test>" });
const MESSAGE = { kind: "security.test", to: "Person@Example.test", subject: "Subject line", text: "Body with DETAILS", idempotencyKey: "key-1" };
const never = () => assert.fail("no request may be made");

test("RFC 6238 reference codes (SHA-1)", () => {
  const secret = base32Encode(Buffer.from("12345678901234567890"));
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  const vectors = [[59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"], [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"]];
  for (const [seconds, code] of vectors) {
    assert.equal(totp(secret, seconds * 1000, 8), code);
    assert.equal(totp(secret, seconds * 1000), code.slice(2));
  }
  assert.deepEqual(base32Decode(secret.toLowerCase()), Buffer.from("12345678901234567890"));
  assert.throws(() => base32Decode("not-base32!"));
});

test("email: without the switch, a key or a sender nothing leaves the process", async () => {
  for (const flag of [undefined, "false", "TRUE", "1", ""]) {
    const config = emailConfig({ EMAIL_LIVE_ENABLED: flag, RESEND_API_KEY: "re_x", EMAIL_FROM: "a@b.test" });
    assert.deepEqual(await sendViaResend(MESSAGE, config, never), { status: "skipped", reason: "live_disabled" });
  }
  for (const env of [{ EMAIL_FROM: "a@b.test" }, { RESEND_API_KEY: "re_x" }, { RESEND_API_KEY: "  ", EMAIL_FROM: "a@b.test" }]) {
    assert.deepEqual(await sendViaResend(MESSAGE, emailConfig({ EMAIL_LIVE_ENABLED: "true", ...env }), never), { status: "skipped", reason: "not_configured" });
  }
  assert.equal((await sendViaResend({ ...MESSAGE, to: "a@b.test, c@d.test" }, LIVE, never)).reason, "invalid_message");
});

test("email: request shape", async () => {
  let seen;
  const result = await sendViaResend(MESSAGE, LIVE, async (url, init) => {
    seen = { url, init };
    return Response.json({ id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" });
  });
  assert.deepEqual(result, { status: "sent", id: "49a3999c-0ce1-4ea6-ab68-afcd6dc2e794" });
  assert.equal(seen.url, RESEND_ENDPOINT);
  assert.equal(seen.init.redirect, "error");
  assert.ok(seen.init.signal instanceof AbortSignal);
  assert.equal(seen.init.headers.authorization, "Bearer re_test_key_value");
  assert.equal(seen.init.headers["idempotency-key"], "key-1");
  assert.deepEqual(JSON.parse(seen.init.body), { from: "ERP <no-reply@erp.test>", to: ["Person@Example.test"], subject: "Subject line", text: "Body with DETAILS" });
});

test("email: failures are answers, never exceptions, and carry nothing secret", async () => {
  const cases = [
    [async () => new Response('{"message":"Body with DETAILS"}', { status: 422 }), { status: "failed", reason: "rejected", httpStatus: 422 }],
    [async () => { throw new TypeError("fetch failed: redirect"); }, { status: "failed", reason: "network" }],
    [async () => new Response("<html>", { status: 200 }), { status: "failed", reason: "bad_response", httpStatus: 200 }],
    [async () => Response.json({ id: 7 }), { status: "failed", reason: "bad_response", httpStatus: 200 }],
    [(_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))), { status: "failed", reason: "timeout" }],
  ];
  for (const [impl, expected] of cases) {
    // AbortSignal.timeout does not keep Node alive on its own.
    const alive = setTimeout(() => {}, 5000);
    const result = await sendViaResend(MESSAGE, LIVE, impl, 20);
    clearTimeout(alive);
    assert.deepEqual(result, expected);
    const line = JSON.stringify(deliveryRecord(MESSAGE, result));
    assert.doesNotMatch(line, /DETAILS|Subject|re_test|example/i);
  }
});

test("recovery codes: ten different ones, stored as hashes bound to the user", () => {
  const codes = generateRecoveryCodes();
  assert.equal(codes.length, RECOVERY_CODE_COUNT);
  assert.equal(new Set(codes).size, RECOVERY_CODE_COUNT);
  for (const code of codes) assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
  const [code] = codes;
  const hash = hashRecoveryCode("user-1", code);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(hashRecoveryCode("user-1", ` ${code.toLowerCase().replaceAll("-", " ")} `), hash, "typed with spaces and small letters");
  assert.notEqual(hashRecoveryCode("user-2", code), hash);
  assert.equal(normalizeRecoveryCode("oOiI-lL11-2345-6789"), "0011111123456789");
  for (const bad of ["", "1234", "U234-5678-9ABC-DEFG", `${code}0`, "x".repeat(65)]) assert.equal(normalizeRecoveryCode(bad), null, bad);
  assert.throws(() => hashRecoveryCode("user-1", "nope"));
});

test("password rules", () => {
  const problems = (v) => newPasswordSchema.safeParse(v).error?.issues.map((i) => i.message) ?? [];
  assert.deepEqual(problems("Correct-horse-1"), []);
  assert.deepEqual(problems("Пароль-надёжный1"), []);
  assert.ok(problems("Short-1a").includes("password_too_short"));
  assert.ok(problems(`Aa1${"é".repeat(40)}`).includes("password_too_long"), "72 bytes, not characters");
  for (const weak of ["alllowercase123", "ALLUPPERCASE123", "OnlyLettersHere", "Only Letters Here"]) assert.deepEqual(problems(weak), ["password_needs_mix"], weak);
  assert.deepEqual(resetPasswordSchema.safeParse({ newPassword: "Correct-horse-1", confirmPassword: "x" }).error.flatten().fieldErrors, { confirmPassword: ["password_mismatch"] });
  const same = changePasswordSchema.safeParse({ currentPassword: "Correct-horse-1", newPassword: "Correct-horse-1", confirmPassword: "Correct-horse-1" });
  assert.deepEqual(same.error.flatten().fieldErrors, { newPassword: ["password_same"] });
});

test("the way to the second step keeps the way back and never loops", () => {
  assert.equal(mfaUrl("challenge", "/orders?tab=open"), "/mfa-challenge?next=%2Forders%3Ftab%3Dopen");
  assert.equal(mfaUrl("challenge", "/admin"), "/mfa-challenge?next=%2Fadmin");
  assert.equal(mfaUrl("setup", "/admin"), "/mfa-setup?next=%2Fadmin");
  assert.equal(mfaUrl("challenge", "/reset-password"), "/mfa-challenge?next=%2Freset-password");
  for (const none of [null, "/", "//evil.test", "https://evil.test", "/mfa-setup", "/mfa-challenge?next=/x", "/sign-in"]) assert.equal(mfaUrl("setup", none), "/mfa-setup", String(none));
  assert.equal(safeNext("/reset-password"), "/reset-password");
});
