import assert from "node:assert/strict";
import { test } from "node:test";

import { csvCell, toCsv } from "../../lib/audit/csv.ts";

test("neutralises formula starts, including after whitespace", () => {
  assert.equal(csvCell("=1+1"), "'=1+1");
  assert.equal(csvCell("+cmd"), "'+cmd");
  assert.equal(csvCell("-2"), "'-2");
  assert.equal(csvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(csvCell("  =HYPERLINK(\"x\")"), "\"'  =HYPERLINK(\"\"x\"\")\"");
  assert.equal(csvCell("\t=1"), "\"'\t=1\"");
  assert.equal(csvCell("\tplain"), "\"'\tplain\"");
  assert.equal(csvCell("\r=1"), "\"'\r=1\"");
});

test("RFC 4180 quoting", () => {
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell("a,b"), "\"a,b\"");
  assert.equal(csvCell("say \"hi\""), "\"say \"\"hi\"\"\"");
  assert.equal(csvCell("line1\nline2"), "\"line1\nline2\"");
  assert.equal(csvCell("x\ty"), "\"x\ty\"");
  assert.equal(csvCell("trailing "), "\"trailing \"");
  assert.equal(csvCell(""), "");
});

test("toCsv uses CRLF and a fixed header", () => {
  const csv = toCsv([
    {
      createdAt: "2026-12-17T00:00:00.000Z",
      action: "order.updated",
      status: "success",
      entityType: "order",
      entityId: null,
      actorUserId: null,
      summary: "=evil()",
    },
  ]);
  assert.equal(
    csv,
    "created_at,action,status,entity_type,entity_id,actor_user_id,summary\r\n" +
      "2026-12-17T00:00:00.000Z,order.updated,success,order,,,'=evil()\r\n"
  );
});
