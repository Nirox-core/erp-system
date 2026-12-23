import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { SANDBOX_TEMPLATES, sandboxAiAdapter } from "../../adapters/ai/sandbox.ts";
import { sniffBill } from "../../lib/ai/bill-file.ts";
import { comparePrice, matchBill } from "../../lib/ai/bill-match.ts";
import { ALL_CONTRACTS, billContract, copilotExplainContract, copilotPlanContract, digestContract, listingContract } from "../../lib/ai/contracts.ts";
import { aiResultCsv } from "../../lib/ai/csv.ts";
import { digestNarrative, readDigestSummary } from "../../lib/ai/digest-text.ts";
import { AiError } from "../../lib/ai/errors.ts";
import { forecastItem, runForecast } from "../../lib/ai/forecast-core.ts";
import { AI_REQUEST_BUDGET_MS, AiProviderFailure } from "../../adapters/ai/types.ts";
import { DEFAULT_MODELS, describeAiRouting, generateStructured, resolveAiRoute, TASK_ROUTING } from "../../lib/ai/provider.ts";
import { describeResult, inventedNumbers, inventedNumbersInFacts, resolveChart, roundDecimal } from "../../lib/ai/result.ts";
import { BILL_MAX_BYTES, copilotAskSchema, forecastDraftPoSchema } from "../../lib/ai/schemas.ts";
import { guardSql, MAX_ROWS } from "../../lib/ai/sql-guard.ts";
import { AI_VIEW_NAMES, AI_VIEWS, aiRoleViews } from "../../lib/ai/views.ts";
import { mapDbError } from "../../lib/db/errors.ts";

const ROLES = ["tenant_admin", "operations_manager", "sales_rep", "warehouse_staff", "viewer"];
const migration = readFileSync(new URL("../../supabase/migrations/20251227000026_phase9_ai_analytics_copilot.sql", import.meta.url), "utf8");

describe("SQL guard", () => {
  const all = AI_VIEW_NAMES;
  const pass = (sql, views = all) => {
    const r = guardSql(sql, views);
    assert.equal(r.ok, true, `${sql} -> ${r.message}`);
    return r;
  };
  const refuse = (sql, reason) => {
    const r = guardSql(sql, all);
    assert.equal(r.ok, false, `accepted: ${sql} => ${r.sql}`);
    if (reason) assert.equal(r.reason, reason, sql);
  };

  it("accepts analytics SELECTs, CTEs, joins, unions and windows", () => {
    pass("SELECT sku, net_profit_30d FROM v_sku_profitability ORDER BY net_profit_30d DESC NULLS LAST LIMIT 5");
    pass("WITH t AS (SELECT carrier, SUM(variance) AS v FROM v_freight_variances GROUP BY carrier) SELECT carrier, v FROM t WHERE v > 0");
    pass("SELECT p.sku, i.days_of_cover FROM v_sku_profitability p JOIN v_inventory_velocity i ON i.product_id = p.product_id");
    pass("SELECT channel, rank() OVER (ORDER BY rto_rate_pct DESC) AS r FROM public.v_channel_rto_metrics");
    pass("SELECT status AS label FROM v_crm_quote_funnel UNION ALL SELECT channel AS label FROM v_channel_rto_metrics");
    assert.deepEqual(pass("SELECT p.sku FROM v_sku_profitability p JOIN v_inventory_velocity i ON i.product_id = p.product_id").views, ["v_inventory_velocity", "v_sku_profitability"]);
  });

  it("always caps rows at 200", () => {
    assert.match(pass("SELECT sku FROM v_sku_profitability").sql, /limit 200$/);
    assert.match(pass("SELECT sku FROM v_sku_profitability LIMIT 100000").sql, /limit 200$/);
    const small = pass("SELECT sku FROM v_sku_profitability LIMIT 7");
    assert.equal(small.limit, 7);
    assert.equal(MAX_ROWS, 200);
  });

  it("blocks writes, DDL and session statements", () => {
    for (const sql of [
      "INSERT INTO v_sku_profitability VALUES (1)", "UPDATE products SET cost_price = 0", "DELETE FROM products", "DROP TABLE products", "TRUNCATE stock_ledger", "ALTER ROLE ai_readonly SUPERUSER",
      "CREATE TABLE x (a int)", "GRANT ALL ON products TO public", "COPY products TO '/tmp/x'", "CALL do_it()", "DO 'begin end'", "SET ROLE postgres", "RESET ROLE", "LOCK TABLE products",
      "VACUUM", "EXPLAIN SELECT sku FROM v_sku_profitability", "SHOW all", "LISTEN x", "PREPARE p AS SELECT 1", "TABLE products", "VALUES (1)",
      "WITH d AS (DELETE FROM products RETURNING id) SELECT id FROM d", "WITH d AS (UPDATE products SET name = 'x' RETURNING sku) SELECT sku FROM d",
      "SELECT sku INTO stolen FROM v_sku_profitability", "SELECT sku FROM v_sku_profitability FOR UPDATE",
    ]) refuse(sql);
  });

  it("blocks multiple statements and comment smuggling", () => {
    refuse("SELECT sku FROM v_sku_profitability; DROP TABLE products", "multi_statement");
    refuse("SELECT sku FROM v_sku_profitability;", "multi_statement");
    refuse("SELECT sku FROM v_sku_profitability -- WHERE 1=1", "comment");
    refuse("SELECT/**/sku FROM/**/products", "comment");
    refuse("SELECT sku FROM v_sku_profitability /*! UNION SELECT 1 */", "comment");
    refuse("SELECT $$x$$ FROM v_sku_profitability", "dollar_quote");
  });

  it("does not mistake text for code", () => {
    const r = pass("SELECT sku FROM v_sku_profitability WHERE name = 'a; drop table products -- it''s'");
    assert.ok(r.sql.includes("'a; drop table products -- it''s'"));
    refuse("SELECT sku FROM v_sku_profitability WHERE name = E'\\'; DROP TABLE products'");
  });

  it("blocks base tables, catalogs, other schemas and set-returning sources", () => {
    for (const sql of [
      "SELECT sku FROM products", "SELECT email FROM users", "SELECT email FROM auth.users", "SELECT ciphertext FROM courier_connections", "SELECT action FROM audit_logs",
      "SELECT rolname FROM pg_roles", "SELECT rolname FROM pg_catalog.pg_roles", "SELECT table_name FROM information_schema.tables", "SELECT x FROM generate_series(1, 9) x",
      "SELECT sku FROM app.v_sku_profitability", 'SELECT sku FROM "products"', "SELECT sku FROM v_sku_profitability, products", "SELECT v.sku FROM v_sku_profitability v JOIN products p ON true",
      "SELECT sku FROM v_sku_profitability WHERE product_id IN (SELECT id FROM products)", "SELECT (SELECT max(email) FROM users) AS e FROM v_sku_profitability",
      "SELECT sku FROM v_sku_profitability UNION SELECT email FROM users", "WITH products AS (SELECT email FROM users) SELECT email FROM products", "SELECT 1",
    ]) refuse(sql);
  });

  it("blocks functions and expressions outside the allowlist", () => {
    for (const fn of ["pg_sleep(10)", "pg_read_file('/etc/passwd')", "current_setting('app.current_tenant_id')", "set_config('a', 'b', true)", "dblink('x', 'y')", "query_to_xml('select 1', true, true, '')",
      "app.set_request_context_jwt('a', 'b')", "pg_catalog.pg_sleep(1)", "lo_import('x')", "repeat('x', 100000000)", "version()", "current_user", "session_user"]) refuse(`SELECT ${fn} AS x FROM v_sku_profitability`);
    refuse("SELECT 'products'::regclass FROM v_sku_profitability");
    refuse("SELECT array_agg(sku) FROM v_sku_profitability");
  });

  it("never exposes tenant_id, whole rows or SELECT *", () => {
    for (const sql of [
      "SELECT tenant_id FROM v_sku_profitability", "SELECT * FROM v_sku_profitability", "SELECT s.* FROM v_sku_profitability s", "SELECT v_sku_profitability FROM v_sku_profitability",
      "SELECT (s).tenant_id FROM v_sku_profitability s", "SELECT sku FROM v_sku_profitability WHERE tenant_id = 'x'", 'SELECT "tenant_id" FROM v_sku_profitability', "SELECT ctid FROM v_sku_profitability",
      // A table alias that Postgres would read as the whole row, tenant_id included.
      "SELECT CAST(column AS text) AS x FROM v_inventory_velocity AS column CROSS JOIN (SELECT available_qty + 0 FROM v_inventory_velocity LIMIT 1) AS z",
      "SELECT sku AS v FROM v_inventory_velocity AS v ORDER BY CASE WHEN CAST(v AS text) LIKE '%19%' THEN sku ELSE name END",
      "SELECT lower(sku) AS v, count(*) AS n FROM v_inventory_velocity AS v GROUP BY lower(CAST(v AS text))",
      "SELECT sku AS v FROM v_inventory_velocity AS v ORDER BY (SELECT max(CAST(v AS text)) FROM v_inventory_velocity)",
    ]) refuse(sql);
    // Output names stay usable where Postgres takes them: alone.
    pass("SELECT carrier AS c, SUM(variance) AS total FROM v_freight_variances GROUP BY c ORDER BY total DESC, c");
    pass("SELECT sku AS label FROM v_sku_profitability UNION SELECT channel AS label FROM v_channel_rto_metrics ORDER BY label");
  });

  it("survives malformed and oversized input", () => {
    for (const sql of ["", "   ", "SELECT", "SELECT sku FROM", "SELECT ((((sku FROM v_sku_profitability", "SELECT 'x FROM v_sku_profitability", "\u0000", "ＳＥＬＥＣＴ sku FROM v_sku_profitability"]) refuse(sql);
    refuse(`SELECT sku FROM v_sku_profitability WHERE ${"(".repeat(500)}1=1${")".repeat(500)}`);
    refuse(`SELECT sku FROM v_sku_profitability WHERE name = '${"x".repeat(9000)}'`);
  });

  it("output is a fixed point: the reprinted SQL passes again unchanged", () => {
    for (const t of SANDBOX_TEMPLATES) {
      const once = pass(t.sql).sql;
      assert.equal(pass(once).sql, once);
    }
  });

  it("keeps each role to its own views", () => {
    const expected = {
      tenant_admin: [...AI_VIEW_NAMES], operations_manager: [...AI_VIEW_NAMES], sales_rep: ["v_b2b_receivables_aging", "v_crm_quote_funnel"],
      warehouse_staff: ["v_channel_rto_metrics", "v_inventory_velocity"], viewer: ["v_channel_rto_metrics", "v_inventory_velocity"],
    };
    for (const role of ROLES) {
      assert.deepEqual([...aiRoleViews(role)].sort(), expected[role].sort(), role);
      for (const view of AI_VIEW_NAMES) {
        const r = guardSql(`SELECT COUNT(*) AS n FROM ${view}`, aiRoleViews(role));
        assert.equal(r.ok, expected[role].includes(view), `${role} ${view}`);
        if (!r.ok) assert.equal(r.kind, "view_forbidden");
      }
    }
    assert.deepEqual(aiRoleViews("nobody"), []);
    for (const view of aiRoleViews("viewer")) assert.ok(!Object.keys(AI_VIEWS[view].columns).some((c) => /cost|margin|revenue|profit|price|amount|value/.test(c)), view);
  });

  it("documents the same views the migration defines", () => {
    for (const view of AI_VIEW_NAMES) assert.match(migration, new RegExp(`VIEW public\\.${view}\\b[\\s\\S]{0,80}security_barrier`, "i"), view);
  });
});

/** Runs one Anthropic call against a stubbed HTTP layer. */
const live = { AI_LIVE_ENABLED: "true", ANTHROPIC_API_KEY: "test-key", GEMINI_API_KEY: "test-key", OPENAI_API_KEY: "test-key" };
function stub(bodies) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body), headers: new Headers(init.headers) });
      const next = bodies[Math.min(calls.length - 1, bodies.length - 1)];
      return new Response(JSON.stringify(next.body ?? next), { status: next.body ? next.status : 200, headers: { "content-type": "application/json" } });
    },
  };
}
const claude = (stop_reason, texts) => ({
  id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-6", stop_reason, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 20 },
  content: texts.map((text) => (typeof text === "string" ? { type: "text", text, citations: null } : text)),
});
const failsWith = (code, detail) => (err) => err instanceof AiError && err.code === code && err.detail === detail;
const ask = { system: "s", messages: [{ role: "user", content: "q" }] };

describe("Claude 5.6 handling", () => {
  const good = JSON.stringify({ narrative: "All fine." });
  const run = (bodies, task = "digest", contract = digestContract, input = ask) => {
    const http = stub(bodies);
    const route = resolveAiRoute(task, { tenantSandbox: false, env: live, fetch: http.fetch });
    return { http, result: generateStructured(route, task, contract, input) };
  };

  it("discards schema_enforcement_failed output and resends the identical request once", async () => {
    // The rejected body parses and even fits the contract: the stop reason alone must rule it out.
    const { http, result } = run([claude("schema_enforcement_failed", [good]), claude("end_turn", [good])]);
    const res = await result;
    assert.equal(res.data.narrative, "All fine.");
    assert.equal(http.calls.length, 2);
    assert.deepEqual(http.calls[0].body, http.calls[1].body);
    assert.deepEqual(res.usage, { inputTokens: 200, outputTokens: 40 });
  });

  it("returns a typed failure when it happens twice", async () => {
    const { http, result } = run([claude("schema_enforcement_failed", ["{"])]);
    await assert.rejects(result, (err) => failsWith("OM093", "schema_enforcement_failed")(err) && mapDbError(err) === "ai_provider_error" && err.usage.inputTokens === 200);
    assert.equal(http.calls.length, 2);
  });

  it("treats JSON that breaks the contract the same way", async () => {
    const { http, result } = run([claude("end_turn", ['{"narrative": 5}'])]);
    await assert.rejects(result, failsWith("OM093", "invalid_output"));
    assert.equal(http.calls.length, 2);
    await assert.rejects(run([claude("end_turn", ['{"narrative": "See https://evil.test"}'])]).result, failsWith("OM093", "invalid_output"));
  });

  it("does not resend refusals or cut-off answers", async () => {
    for (const [stop, reason] of [["refusal", "refusal"], ["max_tokens", "max_tokens"]]) {
      const { http, result } = run([claude(stop, [good])]);
      await assert.rejects(result, failsWith("OM093", reason));
      assert.equal(http.calls.length, 1);
    }
  });

  it("maps auth errors without leaking provider text", async () => {
    const { result } = run([{ status: 401, body: { type: "error", error: { type: "authentication_error", message: "secret detail" } } }]);
    await assert.rejects(result, (err) => failsWith("OM093", "auth_failed")(err) && !err.message.includes("secret"));
  });

  it("never sends thinking, sampling or prefill, always sets effort, and reads the last text block", async () => {
    const { http, result } = run([claude("end_turn", ["partial", { type: "thinking", thinking: "", signature: "x" }, good])]);
    assert.equal((await result).data.narrative, "All fine.");
    const { body, headers } = http.calls[0];
    for (const key of ["thinking", "temperature", "top_p", "top_k", "tool_choice"]) assert.ok(!(key in body), key);
    assert.equal(body.output_config.effort, "low");
    assert.equal(body.output_config.format.type, "json_schema");
    assert.equal(body.messages.at(-1).role, "user");
    assert.equal(body.fallbacks, "default");
    assert.match(headers.get("anthropic-beta"), /server-side-fallback/);
    assert.equal(body.model, "claude-sonnet-5-6");
  });

  it("sends the bill as a document block before the text", async () => {
    const empty = { isBill: false, supplierName: null, supplierTaxId: null, invoiceNumber: null, invoiceDate: null, currency: null, lines: [], subtotal: null, taxTotal: null, grandTotal: null };
    const { http, result } = run([claude("end_turn", [JSON.stringify(empty)])], "bill_ocr", billContract, { ...ask, document: { mime: "application/pdf", base64: "JVBERi0=" } });
    await result;
    assert.deepEqual(http.calls[0].body.messages[0].content.map((c) => c.type), ["document", "text"]);
  });
});

describe("request time budget", () => {
  const routeWith = (generate, left) => ({ adapter: { providerId: "anthropic", generate }, provider: "anthropic", model: "m", tier: "light", sandbox: false, deadline: Date.now() + left });
  const pagesDir = new URL("../../app/(dashboard)/", import.meta.url);

  it("stays well below the maxDuration of every screen that runs an AI action", () => {
    assert.ok(AI_REQUEST_BUDGET_MS <= 45_000);
    for (const file of ["layout.tsx", "ai/page.tsx", "ai/digests/page.tsx", "ai/usage/page.tsx", "dashboard/page.tsx", "integrations/listings/page.tsx", "procurement/(orders)/page.tsx"]) {
      const seconds = Number(/export const maxDuration = (\d+);/.exec(readFileSync(new URL(file, pagesDir), "utf8"))?.[1]);
      assert.ok(seconds * 1000 - AI_REQUEST_BUDGET_MS >= 15_000, `${file}: ${seconds}`);
    }
    const route = resolveAiRoute("bill_ocr", { tenantSandbox: false, env: live });
    assert.ok(Math.abs(route.deadline - Date.now() - AI_REQUEST_BUDGET_MS) < 2_000);
    // Queries that ran before the route was chosen count too.
    assert.equal(resolveAiRoute("forecast", { tenantSandbox: true, env: {}, startedAt: 1_000 }).deadline, 1_000 + AI_REQUEST_BUDGET_MS);
  });

  it("cuts off a slow provider as OM093 timeout, once, and aborts the call", async () => {
    const signals = [];
    const started = Date.now();
    // Never settles and ignores the signal, like an SDK waiting between its own retries.
    const route = routeWith((req) => { signals.push(req.signal); return new Promise(() => {}); }, 80);
    await assert.rejects(generateStructured(route, "forecast", digestContract, ask), failsWith("OM093", "timeout"));
    assert.ok(Date.now() - started < 2_000);
    assert.deepEqual(signals.map((s) => s.aborted), [true]);
  });

  it("shares the budget between calls: a resend gets only what is left", async () => {
    let calls = 0;
    const route = routeWith(async () => {
      calls += 1;
      if (calls > 1) return new Promise(() => {});
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw new AiProviderFailure("invalid_output", { inputTokens: 9, outputTokens: 1 });
    }, 150);
    const started = Date.now();
    await assert.rejects(generateStructured(route, "digest", digestContract, ask), (err) => failsWith("OM093", "timeout")(err) && err.usage.inputTokens === 9);
    assert.equal(calls, 2);
    assert.ok(Date.now() - started < 1_000);
    await assert.rejects(generateStructured(route, "digest", digestContract, ask), failsWith("OM093", "timeout"));
    assert.equal(calls, 2, "no call is started once the time is up");
  });

  it("a stalled Claude request maps to the same timeout", async () => {
    const stalled = (_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    const route = { ...resolveAiRoute("digest", { tenantSandbox: false, env: live, fetch: stalled }), deadline: Date.now() + 80 };
    await assert.rejects(generateStructured(route, "digest", digestContract, ask), failsWith("OM093", "timeout"));
  });
});

describe("other providers", () => {
  const gemini = (finishReason, text) => ({ candidates: [{ finishReason, content: { parts: [{ text: "thinking", thought: true }, { text }] } }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3 } });
  const openai = (status, content, extra = {}) => ({ status, model: "gpt-6.2-sol", output: [{ type: "reasoning" }, { type: "message", content }], usage: { input_tokens: 5, output_tokens: 2 }, ...extra });
  const run = (provider, body) => {
    const http = stub([body]);
    const route = resolveAiRoute("digest", { tenantSandbox: false, env: { ...live, AI_PROVIDER: provider }, fetch: http.fetch });
    return { http, result: generateStructured(route, "digest", digestContract, ask) };
  };

  it("Gemini: header key, JSON format, thought parts skipped", async () => {
    const { http, result } = run("gemini", gemini("STOP", '{"narrative":"ok then"}'));
    assert.equal((await result).data.narrative, "ok then");
    assert.ok(!http.calls[0].url.includes("test-key"));
    assert.equal(http.calls[0].headers.get("x-goog-api-key"), "test-key");
    await assert.rejects(run("gemini", gemini("MAX_TOKENS", "{")).result, failsWith("OM093", "max_tokens"));
    await assert.rejects(run("gemini", gemini("SAFETY", "")).result, failsWith("OM093", "refusal"));
  });

  it("OpenAI: strict schema, no storage, refusals and cut-offs typed", async () => {
    const { http, result } = run("openai", openai("completed", [{ type: "output_text", text: '{"narrative":"ok then"}' }]));
    assert.equal((await result).data.narrative, "ok then");
    assert.equal(http.calls[0].body.store, false);
    assert.equal(http.calls[0].body.text.format.strict, true);
    await assert.rejects(run("openai", openai("completed", [{ type: "refusal", refusal: "no" }])).result, failsWith("OM093", "refusal"));
    await assert.rejects(run("openai", openai("incomplete", [], { incomplete_details: { reason: "max_output_tokens" } })).result, failsWith("OM093", "max_tokens"));
  });

  it("schemas satisfy strict mode: every object closed, every key required, no `nullable`", () => {
    const walk = (s) => {
      if (s.type === "object") {
        assert.equal(s.additionalProperties, false);
        assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort());
        Object.values(s.properties).forEach(walk);
      }
      if (s.items) walk(s.items);
      assert.ok(!("nullable" in s));
    };
    ALL_CONTRACTS.forEach((c) => walk(c.schema));
  });
});

describe("live switch and routing", () => {
  const route = (task, env, tenantSandbox = false) => resolveAiRoute(task, { tenantSandbox, env });

  it("fails closed with OM092 and never falls back to the simulator", () => {
    for (const [env, detail] of [
      [{}, "ai_live_not_enabled"], [{ ANTHROPIC_API_KEY: "k" }, "ai_live_not_enabled"], [{ AI_LIVE_ENABLED: "1", ANTHROPIC_API_KEY: "k" }, "ai_live_not_enabled"],
      [{ AI_LIVE_ENABLED: "true" }, "api_key_missing"], [{ AI_LIVE_ENABLED: "true", ANTHROPIC_API_KEY: "  " }, "api_key_missing"],
      [{ ...live, AI_PROVIDER: "gemini", GEMINI_API_KEY: "" }, "api_key_missing"], [{ ...live, AI_PROVIDER: "other" }, "unknown_provider"], [{ ...live, AI_HEAVY_MODEL: "../x" }, "invalid_model"],
    ]) assert.throws(() => route("copilot_sql", env), (err) => failsWith("OM092", detail)(err) && mapDbError(err) === "ai_live_not_enabled", JSON.stringify(env));
  });

  it("a live provider failure stays a failure", async () => {
    const http = stub([{ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "x" } } }]);
    const r = resolveAiRoute("digest", { tenantSandbox: false, env: live, fetch: http.fetch });
    await assert.rejects(generateStructured(r, "digest", digestContract, { ...ask, sandbox: { kind: "echo", trigger: "", output: { narrative: "simulated" } } }), failsWith("OM093", "bad_request"));
    assert.ok(!JSON.stringify(http.calls[0].body).includes("simulated"));
  });

  it("uses the simulator only for sandbox workspaces or AI_PROVIDER=sandbox, and says so", () => {
    assert.equal(route("copilot_sql", live, true).sandbox, true);
    assert.equal(route("copilot_sql", { AI_PROVIDER: "sandbox" }).provider, "sandbox");
    assert.equal(route("copilot_sql", live).sandbox, false);
  });

  it("routes heavy tasks to the reasoning model and light ones to the fast model, with overrides", () => {
    for (const task of ["copilot_sql", "copilot_explain", "forecast"]) assert.equal(route(task, live).model, "claude-opus-5-6");
    for (const task of ["digest", "listing", "bill_ocr"]) assert.equal(route(task, live).model, "claude-sonnet-5-6");
    const mixed = { ...live, AI_LIGHT_PROVIDER: "gemini", AI_LIGHT_MODEL: "gemini-custom", AI_HEAVY_MODEL: "claude-opus-5-5" };
    assert.deepEqual([route("bill_ocr", mixed).provider, route("bill_ocr", mixed).model, route("forecast", mixed).model], ["gemini", "gemini-custom", "claude-opus-5-5"]);
    assert.equal(Object.keys(TASK_ROUTING).length, 6);
    assert.equal(DEFAULT_MODELS.sandbox.heavy, "sandbox-analyst-1");
  });

  it("states retention honestly and exposes no key", () => {
    const [heavy, light] = describeAiRouting({ tenantSandbox: false, env: live });
    assert.deepEqual(heavy.retention, { zeroRetentionGuaranteed: false, minimumRetentionDays: 30, noteKey: "anthropic_retention_required" });
    assert.equal(light.retention.zeroRetentionGuaranteed, false);
    assert.equal(light.retention.minimumRetentionDays, null);
    assert.ok(!JSON.stringify([heavy, light]).includes("test-key"));
    assert.equal(describeAiRouting({ tenantSandbox: false, env: {} })[0].blockedBy, "ai_live_not_enabled");
  });
});

describe("sandbox simulator", () => {
  const request = (sandbox) => ({ task: "copilot_sql", model: "m", effort: "low", system: "", messages: [], schemaName: "", schema: {}, maxOutputTokens: 1, sandbox });
  const plan = async (question, role = "tenant_admin", retry = false) => {
    const { json } = await sandboxAiAdapter.generate(request({ kind: "plan", question, views: aiRoleViews(role), retry }));
    return copilotPlanContract.parse.parse(json);
  };
  const QUESTIONS = ["Which SKUs lose money?", "Which SKUs make the most profit?", "RTO rate by channel", "What stock runs out first?", "Dead stock?", "Who is overdue?", "Show receivables aging",
    "Freight overcharges by courier", "Courier cost trend", "Quote pipeline"];

  it("writes SQL every role's guard accepts, with chart columns that exist", async () => {
    for (const role of ROLES) {
      let answered = 0;
      for (const q of QUESTIONS) {
        const p = await plan(q, role);
        if (!p.answerable) continue;
        answered += 1;
        const g = guardSql(p.sql, aiRoleViews(role));
        assert.equal(g.ok, true, `${role}: ${q}: ${g.message}`);
        for (const c of [p.chart.x, ...p.chart.series]) assert.ok(g.columns.includes(c), `${q}: ${c}`);
      }
      assert.ok(answered >= 2, role);
    }
    assert.equal((await plan("Which SKUs make the most profit?", "sales_rep")).answerable, false);
    assert.equal((await plan("What is the weather?")).answerable, false);
  });

  it("is deterministic", async () => {
    assert.deepEqual(await plan(QUESTIONS[0]), await plan(QUESTIONS[0]));
  });

  it("honours its triggers", async () => {
    // "lose" must not fall through to the list of best sellers.
    for (const q of ["Which SKUs lose money?", "Which SKUs are losing money after cost and freight?", "Biggest losses?", "Which SKUs lost money?"]) assert.match((await plan(q)).sql, /net_profit_30d < 0/);
    assert.doesNotMatch((await plan("Closest margin by SKU")).sql, /net_profit_30d < 0/);
    await assert.rejects(plan("[sandbox:error] x"), { reason: "unavailable" });
    await assert.rejects(plan("[sandbox:schema] x"), { reason: "schema_enforcement_failed" });
    assert.equal(guardSql((await plan("[sandbox:bad-sql] profit")).sql, AI_VIEW_NAMES).ok, false);
    assert.equal(guardSql((await plan("[sandbox:retry-sql] profit")).sql, AI_VIEW_NAMES).ok, false);
    assert.equal(guardSql((await plan("[sandbox:retry-sql] profit", "tenant_admin", true)).sql, AI_VIEW_NAMES).ok, true);
    assert.equal(guardSql((await plan("[sandbox:forbidden]", "viewer")).sql, aiRoleViews("viewer")).kind, "view_forbidden");
  });

  it("listing and bill output satisfy their contracts", async () => {
    const product = { name: "Cotton <b>Kurta</b> https://x.test", brand: "Acme", category: "Ethnic Wear", hsnSac: "6109", description: null, barcode: null };
    for (const family of ["amazon", "flipkart", "shopify", "woocommerce"]) {
      const { json } = await sandboxAiAdapter.generate(request({ kind: "listing", note: "", family, product }));
      const out = listingContract.parse.parse(json);
      assert.ok(out.title.length <= (family === "shopify" || family === "woocommerce" ? 70 : 200));
    }
    const hint = { kind: "bill", fileName: "bill.pdf", seed: "abc", today: "2026-01-05", currency: "INR", supplierName: "Acme", products: [{ sku: "A1", name: "Item A", hsnSac: "6109", cost: "100" }] };
    const bill = billContract.parse.parse((await sandboxAiAdapter.generate(request(hint))).json);
    assert.equal(bill.lines[0].unitPrice, "112.00");
    assert.equal(bill.lines.length, 2);
    const none = billContract.parse.parse((await sandboxAiAdapter.generate(request({ ...hint, fileName: "[sandbox:not-a-bill].pdf" }))).json);
    assert.equal(none.isBill, false);
  });
});

describe("numbers in prose", () => {
  const result = {
    columns: [{ name: "sku", type: "text" }, { name: "net_profit_30d", type: "number" }, { name: "due_date", type: "date" }],
    rows: [["KIT-204", "-1234.5678", "2026-03-09"], ["B", "20", null]], truncated: false,
  };
  it("accepts figures from the rows, rounded or grouped, and from the question", () => {
    assert.deepEqual(inventedNumbers("KIT-204 lost 1,234.57 (about 1235) by 9 March 2026 over 30 days; 2 rows, top 5.", result, ["top 5 losers"]), []);
  });
  it("catches invented or computed figures", () => {
    assert.deepEqual(inventedNumbers("Total loss is 1,214.57, or 61%.", result, []), ["1,214.57", "61"]);
    assert.deepEqual(inventedNumbersInFacts("3 SKUs, 12 days", '{"skus":3}'), ["12"]);
  });
  it("the computed summary always passes its own check", () => {
    assert.deepEqual(inventedNumbers(describeResult("Losses", result), result, ["Losses"]), []);
    assert.match(describeResult("Losses", { ...result, rows: [] }), /no matching records/);
  });
  it("rejects links and markup in model text", () => {
    for (const answer of ["see http://x.test", "<img src=x>", "[a](b)", "www.x.test"]) assert.equal(copilotExplainContract.parse.safeParse({ answer }).success, false, answer);
  });
  it("rounds decimals exactly, half away from zero", () => {
    assert.equal(roundDecimal("1.005", 2), "1.01");
    assert.equal(roundDecimal("-0.004", 2), "0");
    assert.equal(roundDecimal("99999999999999999.995", 2), "100000000000000000");
    assert.equal(roundDecimal("12", 0), "12");
  });
  it("keeps only charts the columns support", () => {
    assert.deepEqual(resolveChart({ type: "bar", x: "sku", series: ["net_profit_30d", "ghost"] }, result), { type: "bar", x: "sku", series: ["net_profit_30d"] });
    assert.equal(resolveChart({ type: "pie", x: "sku", series: ["net_profit_30d"] }, result).type, "bar"); // negative slice
    assert.equal(resolveChart({ type: "line", x: null, series: [] }, { ...result, rows: [result.rows[0]] }).type, "table");
  });
});

describe("demand forecast", () => {
  const base = {
    productId: "p", sku: "A", name: "Item A", sold30d: "30", sold90d: "90", combo30d: "0", lastYearNext: "0", lastYearPrev: "0", available: "10", reserved: "0", incoming: "0", inDraft: "0",
    reorderPoint: 0, costPrice: "10.5", supplierId: "s", supplierName: "Acme", supplierSku: null, supplierCurrency: "INR", supplierPrice: null, leadTimeDays: 7,
  };
  const opts = { asOf: "2026-01-01T00:00:00Z", horizonDays: 30, safetyDays: 7, baseCurrency: "INR" };
  const f = (over = {}, o = {}) => forecastItem({ ...base, ...over }, { ...opts, ...o });

  it("computes rate, days of cover, stockout date and quantity", () => {
    const r = f();
    assert.equal(r.dailyRate, "1.00");
    assert.equal(r.daysOfCover, "10.0");
    assert.equal(r.stockoutDate, "2026-01-11");
    assert.equal(r.recommendedQty, "34"); // 1/day x (7 + 30 + 7) - 10
    assert.equal(r.lineTotal, "357.00");
    assert.equal(r.urgency, "soon");
  });
  it("weights recent sales and treats a new SKU by its 30-day rate", () => {
    assert.equal(f({ sold30d: "60", sold90d: "90" }).dailyRate, "1.67");
    assert.equal(f({ sold30d: "30", sold90d: "30" }).dailyRate, "1.00");
  });
  it("applies last year's pattern within 0.5-2 and only with enough history", () => {
    assert.equal(f({ lastYearNext: "30", lastYearPrev: "20" }).seasonality, "1.50");
    assert.equal(f({ lastYearNext: "500", lastYearPrev: "20" }).seasonality, "2.00");
    assert.equal(f({ lastYearNext: "0", lastYearPrev: "20" }).seasonality, "0.50");
    assert.equal(f({ lastYearNext: "9", lastYearPrev: "3" }).seasonality, "1.00");
  });
  it("counts incoming stock, never orders negatives, respects the reorder point", () => {
    assert.equal(f({ incoming: "20" }).recommendedQty, "14");
    assert.equal(f({ available: "500" }).recommendedQty, "0");
    assert.equal(f({ sold30d: "0", sold90d: "0", available: "2", reorderPoint: 12 }).recommendedQty, "10");
  });
  it("handles no sales, no stock and fractions without floats", () => {
    const idle = f({ sold30d: "0", sold90d: "0" });
    assert.deepEqual([idle.daysOfCover, idle.stockoutDate, idle.urgency, idle.recommendedQty], [null, null, "idle", "0"]);
    assert.equal(f({ available: "0" }).urgency, "out");
    assert.equal(f({ available: "0" }).daysOfCover, "0.0");
    assert.equal(f({ sold30d: "0.3", sold90d: "0.3", available: "0.1" }).daysOfCover, "10.0");
  });
  it("prices only in the supplier's currency", () => {
    assert.equal(f({ supplierCurrency: "USD" }).unitPrice, null);
    assert.equal(f({ supplierCurrency: "USD", supplierPrice: "2.5" }).lineTotal, "85.00");
    assert.equal(f({ leadTimeDays: null }).leadTimeAssumed, true);
  });
  it("explains with its own figures and sorts by urgency", () => {
    const r = f({ combo30d: "4", incoming: "5" });
    assert.deepEqual(inventedNumbersInFacts(r.explanation, JSON.stringify([r, opts])), []);
    const { items, totals } = runForecast([{ ...base, sku: "OK", available: "900" }, { ...base, sku: "OUT", available: "0" }], opts);
    assert.deepEqual(items.map((i) => i.sku), ["OUT", "OK"]);
    assert.deepEqual(totals, { skus: 2, toOrder: 1, out: 1, critical: 0, soon: 0 });
  });
});

describe("stored digest", () => {
  it("a failed scheduled check is not read as an all-clear", () => {
    assert.deepEqual(readDigestSummary({ findings: [], error: "40P01" }), { summary: { windowDays: 30, currency: "", findings: [] }, failed: true });
    assert.equal(readDigestSummary({ windowDays: 30, currency: "INR", findings: [] }).failed, false);
    // The row the cron job writes when a workspace's digest fails.
    assert.match(migration, /jsonb_build_object\('findings', '\[\]'::jsonb, 'error', SQLSTATE\)/);
  });
});

describe("supplier bill", () => {
  it("compares prices exactly", () => {
    assert.deepEqual(comparePrice("112", "100", "catalog_cost"), { against: "catalog_cost", previous: "100", change: "12", changePct: "12.0", direction: "increase", significant: true });
    assert.equal(comparePrice("100.01", "100", "catalog_cost").significant, false);
    assert.equal(comparePrice("0.3", "0.3", "supplier_price").direction, "same");
    assert.equal(comparePrice("97", "100", "catalog_cost").direction, "decrease");
    assert.equal(comparePrice("5", "0", "catalog_cost").changePct, null);
  });
  const products = [
    { productId: "1", sku: "TS-1", name: "Blue Cotton Shirt Large", barcode: "890123", isBundle: false, costPrice: "100" },
    { productId: "2", sku: "TS-2", name: "Red Cotton Shirt Large", barcode: null, isBundle: false, costPrice: "50" },
    { productId: "3", sku: "KIT", name: "Gift Kit", barcode: null, isBundle: true, costPrice: null },
  ];
  const links = [{ productId: "2", supplierSku: "SUP-9", defaultPrice: "45" }];
  const line = (sku, description, unitPrice = "110", quantity = "2") => ({ sku, description, unitPrice, quantity, hsn: null, taxRate: null });
  const bill = (lines, subtotal = null) => ({ isBill: true, supplierName: null, supplierTaxId: null, invoiceNumber: null, invoiceDate: null, currency: "INR", lines, subtotal, taxTotal: null, grandTotal: null });
  const match = (lines, currencies = { bill: "INR", base: "INR", supplier: "INR" }, subtotal = null) => matchBill(bill(lines, subtotal), products, links, currencies);

  it("matches by supplier code, SKU, barcode, then name, and flags dearer lines", () => {
    const { lines } = match([line("ts-1", "x"), line("SUP-9", "y", "49"), line("890123", "z"), line(null, "red cotton shirt, large")]);
    assert.deepEqual(lines.map((l) => l.match?.by), ["sku", "supplier_sku", "barcode", "name"]);
    assert.deepEqual(lines[0].priceChecks.map((c) => [c.against, c.changePct]), [["catalog_cost", "10.0"]]);
    assert.deepEqual(lines[1].priceChecks.map((c) => [c.against, c.direction]), [["supplier_price", "increase"], ["catalog_cost", "decrease"]]);
    assert.equal(lines[1].priceIncrease, true);
    assert.equal(lines[2].unmatchedReason, "duplicate");
  });
  it("leaves ambiguous names, unknown items and combos to a person", () => {
    const { lines } = match([line(null, "Cotton Shirt Large"), line(null, "Packing"), line("KIT", "Gift Kit")]);
    assert.deepEqual(lines.map((l) => l.unmatchedReason), ["no_match", "no_match", "bundle"]);
  });
  it("never compares different currencies and checks the subtotal", () => {
    assert.deepEqual(match([line("TS-1", "x")], { bill: "USD", base: "INR", supplier: "INR" }).lines[0].priceChecks, []);
    assert.equal(match([line("TS-1", "x")], undefined, "220").subtotalMatches, true);
    assert.equal(match([line("TS-1", "x")], undefined, "300").subtotalMatches, false);
  });
  it("trusts file bytes, not names", () => {
    const pdf = new TextEncoder().encode("%PDF-1.7 ....");
    assert.equal(sniffBill(pdf).mime, "application/pdf");
    assert.equal(sniffBill(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])).mime, "image/png");
    assert.equal(sniffBill(new TextEncoder().encode("<html>%PDF-</html>")).reason, "unsupported_type");
    assert.equal(sniffBill(new TextEncoder().encode("GIF89a........")).reason, "unsupported_type");
    assert.equal(sniffBill(new Uint8Array(BILL_MAX_BYTES + 1)).reason, "too_large");
    assert.equal(sniffBill(new Uint8Array()).reason, "empty");
  });
  it("drops unusable optional fields but refuses bad quantities and prices", () => {
    const raw = { ...bill([{ ...line("A", "x", "1,234.50"), hsn: "bad hsn!", taxRate: "400" }]), invoiceDate: "2026-13-45", currency: "Rs." };
    const out = billContract.parse.parse(raw);
    assert.deepEqual([out.lines[0].unitPrice, out.lines[0].hsn, out.lines[0].taxRate, out.invoiceDate, out.currency], ["1234.50", null, null, null, null]);
    assert.equal(billContract.parse.safeParse(bill([line("A", "x", "-5")])).success, false);
    assert.equal(billContract.parse.safeParse(bill([line("A", "x", "5", "0")])).success, false);
  });
});

describe("CSV, digest text and inputs", () => {
  it("neutralises formulas in text and headers but keeps negative numbers numeric", () => {
    const csv = aiResultCsv({
      columns: [{ name: "=cmd", type: "text" }, { name: "net", type: "number" }],
      rows: [["=HYPERLINK(\"http://x\")", "-12.5"], ["+1", "3"], ["@SUM(A1)", null], ["\t=1", "-1+cmd|x"], ["a,\"b\"\r\nc", "0"]], truncated: false,
    });
    const lines = csv.split("\r\n");
    assert.equal(lines[0], "'=cmd,net");
    assert.equal(lines[1], `"'=HYPERLINK(""http://x"")",-12.5`);
    assert.equal(lines[2], "'+1,3");
    assert.equal(lines[3], "'@SUM(A1),");
    assert.match(lines[4], /'-1\+cmd\|x$/);
    assert.ok(csv.includes('"a,""b""\r\nc",0'));
  });
  it("describes findings with their own figures only", () => {
    const summary = {
      windowDays: 30, currency: "INR",
      findings: [
        { type: "negative_margin", severity: "critical", count: 2, link: "/catalog", total: "-512.50", currency: "INR", items: [{ label: "KIT-1", value: "-400.00", link: "/catalog" }] },
        { type: "rto_spike", severity: "warning", count: 1, link: "/logistics/ndr", items: [{ label: "Delhivery 110001", value: "60.0", link: "/logistics/ndr" }] },
      ],
    };
    const text = digestNarrative(summary);
    assert.match(text, /INR 512\.50/);
    assert.deepEqual(inventedNumbersInFacts(text, JSON.stringify(summary)), []);
    assert.match(digestNarrative({ ...summary, findings: [] }), /Nothing unusual/);
  });
  it("refuses unknown fields, so tenant, role, SQL or credits cannot be passed in", () => {
    const ok = { question: "Top SKUs?", requestKey: "abcdefgh1" };
    assert.equal(copilotAskSchema.safeParse(ok).success, true);
    for (const extra of [{ tenantId: "x" }, { sql: "select 1" }, { role: "tenant_admin" }, { credits: 0 }]) assert.equal(copilotAskSchema.safeParse({ ...ok, ...extra }).success, false);
    const id = "11111111-1111-4111-8111-111111111111";
    const po = { forecastRunId: id, supplierId: id, warehouseId: id, idempotencyKey: "abcdefgh1" };
    assert.equal(forecastDraftPoSchema.safeParse({ ...po, status: "sent" }).success, false);
    assert.equal(forecastDraftPoSchema.safeParse({ ...po, lines: [{ productId: id, quantity: "0", unitPrice: "1" }] }).success, false);
  });
  it("maps every OM09x code", () => {
    assert.deepEqual(["OM090", "OM091", "OM092", "OM093", "OM094"].map((code) => mapDbError({ code })),
      ["ai_credits_exhausted", "ai_sql_rejected", "ai_live_not_enabled", "ai_provider_error", "ai_view_forbidden"]);
  });
});
