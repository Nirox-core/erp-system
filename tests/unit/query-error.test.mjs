/** A failed query must never carry its SQL parameters (access tokens, sealed credentials) into logs. */
import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { DrizzleQueryError } from "drizzle-orm";

import { unwrapQueryError } from "../../lib/db/query-error.ts";

const wrapped = (cause) => new DrizzleQueryError("select app.set_request_context_jwt($1)", ["secret-jwt"], cause);

test("the driver error comes back with its SQLSTATE and without parameters", () => {
  const driver = Object.assign(new Error("permission denied"), { code: "42501" });
  assert.match(inspect(wrapped(driver)), /secret-jwt/);
  assert.equal(unwrapQueryError(wrapped(driver)), driver);
  assert.doesNotMatch(inspect(unwrapQueryError(wrapped(driver))), /secret-jwt/);
});

test("a wrapper without a cause loses its parameters too; other errors pass through", () => {
  assert.doesNotMatch(inspect(unwrapQueryError(wrapped(undefined))), /secret-jwt/);
  const other = new Error("x");
  assert.equal(unwrapQueryError(other), other);
});
