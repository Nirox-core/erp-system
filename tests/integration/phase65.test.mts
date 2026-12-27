/**
 * Integration: Phase 6.5 Part 1 server actions against the local stack with real Supabase sessions
 * (only Next's request plumbing is stubbed): bulk catalog / stock-in CSV import, the sample CSV
 * route, multi-image upload limits, business & tax profile, and the self display-name action.
 * Mutates Tenant #1 (local only; `npm run test:db` resets).
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, describe, it, mock } from "node:test";

import { sql } from "drizzle-orm";

import { RedirectSignal, requestState, signInJar } from "./helpers.mts";

mock.module("next/headers", {
  namedExports: {
    cookies: async () => requestState.jar,
    headers: async () => new Headers({ "x-forwarded-for": "203.0.113.65" }),
  },
});
mock.module("next/cache", { namedExports: { revalidatePath: () => {}, revalidateTag: () => {} } });
mock.module("next/navigation", {
  namedExports: {
    redirect: (url: string) => {
      throw new RedirectSignal(url);
    },
    notFound: () => {
      throw new Error("notFound");
    },
    forbidden: () => {
      throw new Error("forbidden");
    },
  },
});

const TENANT_ONE = "b0000000-0000-4000-8000-000000000001";

const { withVerifiedTenant } = await import("@/lib/db/pool");
const { getServerSessionContext } = await import("@/lib/auth/server");
const catalog = await import("@/app/(dashboard)/catalog/actions");
const settings = await import("@/app/(dashboard)/settings/actions");
const sampleRoute = await import("@/app/(dashboard)/catalog/import/sample/route");
const catalogQueries = await import("@/lib/catalog/queries");
const tenantQueries = await import("@/lib/tenant/queries");
// @ts-expect-error -- plain ESM dev script without type declarations
const devUsers = (await import("../../scripts/dev-users.mjs")) as {
  seedDevUsers: () => Promise<{ key: string; email: string; password: string }[]>;
};

let creds: Map<string, { email: string; password: string }>;

async function as(key: string): Promise<void> {
  const c = creds.get(key);
  assert.ok(c, `dev user ${key}`);
  requestState.jar = await signInJar(c.email, c.password);
}

async function inTenant<T>(fn: Parameters<typeof withVerifiedTenant<T>>[2]): Promise<T> {
  const session = await getServerSessionContext();
  assert.ok(session.accessToken);
  return withVerifiedTenant(session.accessToken, TENANT_ONE, fn);
}

async function auditCount(action: string, entityId?: string): Promise<number> {
  const rows = await inTenant((tx) =>
    tx.execute<{ n: number }>(sql`
      select count(*)::int as n from public.audit_logs
      where action = ${action} and (${entityId ?? null}::text is null or entity_id = ${entityId ?? null})`)
  );
  return rows[0]?.n ?? 0;
}

const RUN = Date.now().toString(36).toUpperCase();
const HEADER = "sku,name,category,barcode,unit_of_measure,cost_price,mrp,selling_price,tax_code,weight_kg,warehouse_code,stock_qty,reason";

function csvForm(text: string, idempotencyKey?: string, name = "import.csv"): FormData {
  const form = new FormData();
  form.set("file", new File([text], name, { type: "text/csv" }));
  if (idempotencyKey) form.set("idempotencyKey", idempotencyKey);
  return form;
}

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

let whCode: string;
let whCode2: string;

describe("phase 6.5 part 1", () => {
  before(async () => {
    creds = new Map((await devUsers.seedDevUsers()).map((u) => [u.key, u]));
    await as("admin");
    const warehouses = [...(await catalogQueries.listWarehouses())].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.code.localeCompare(b.code)
    );
    assert.ok(warehouses.length >= 2, "seed has two Tenant #1 locations");
    whCode = warehouses[0]!.code;
    whCode2 = warehouses[1]!.code;
  });

  it("sample CSV: catalog.manage only, formula-safe attachment with the documented headers", async () => {
    await as("warehouse");
    assert.equal((await sampleRoute.GET()).status, 403);
    await as("ops");
    const res = await sampleRoute.GET();
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/csv/);
    assert.match(res.headers.get("content-disposition") ?? "", /attachment; filename="catalog-import-sample.csv"/);
    const text = await res.text();
    const lines = text.replace(/^\uFEFF/, "").trim().split("\r\n");
    // 6.6 appends bundle_items, stage 3A the batch columns, ops step 2A the type.
    assert.equal(lines[0], `${HEADER},bundle_items,batch_number,expiry_date,mfg_date,type`);
    assert.equal(lines.length, 7);
    assert.ok(lines[3]!.startsWith(`EXISTING-SKU-001,,,,,,,,,,${whCode},40,`), lines[3]);
    const combo = lines.find((l) => l.startsWith("COMBO-TEE-MUG,"));
    assert.ok(combo?.endsWith(",TSHIRT-BLK-M:1|MUG-CER-350:1|GIFT-BOX-S:1,,,,product"), combo);
    assert.deepEqual(lines.slice(1).map((l) => l.split(",").at(-1)).sort(), ["", "associated", "product", "selling", "selling", "service"]);
  });

  it("CSV import: preview, rejected commit, commit, replay and redacted audit row", async () => {
    await as("ops");
    const existing = await catalog.createProductAction({ sku: `IT65-${RUN}-OLD`, name: "Old Stock", sellingPrice: "10", costPrice: "4" });
    assert.equal(existing.ok, true, JSON.stringify(existing));
    const bad = [HEADER, `IT65-${RUN}-N1,,toys,,,,,10,,,,,`, `IT65-${RUN}-OLD,,,,,,,,,,NOPE,1,`].join("\r\n");
    const preview = await catalog.previewCatalogImportAction(csvForm(bad));
    assert.equal(preview.ok, true, JSON.stringify(preview));
    if (!preview.ok) return;
    assert.equal(preview.data.status, "preview");
    assert.deepEqual(
      preview.data.rows.map((r) => [r.row, r.action, r.errors[0]?.code ?? null]),
      [[1, "error", "name_required"], [2, "error", "unknown_warehouse"]]
    );
    const rejected = await catalog.commitCatalogImportAction(csvForm(bad, `csv:it65-bad-${randomUUID()}`));
    assert.equal(rejected.ok && rejected.data.status, "rejected");

    const good = [
      HEADER,
      `IT65-${RUN}-N1,Board Game,"  board   GAMES ",,,40,120,99.5,,0.8,,6,Opening`,
      `IT65-${RUN}-OLD,ignored name,,,,,,,,,${whCode2},4,GRN ${RUN}`,
      `IT65-${RUN}-N2,No Stock Yet,men's wear,,,,,15,,,,,`,
    ].join("\r\n");
    const batchKey = `csv:it65-${randomUUID()}`;
    const [first, second] = await Promise.all([
      catalog.commitCatalogImportAction(csvForm(good, batchKey)),
      catalog.commitCatalogImportAction(csvForm(good, batchKey)),
    ]);
    assert.equal(first.ok && second.ok, true, JSON.stringify([first, second]));
    if (!first.ok || !second.ok) return;
    // Concurrent double-click: one commits, the other waits on the batch lock and replays.
    assert.deepEqual([first.data.status, second.data.status].sort(), ["committed", "replayed"]);
    assert.equal(first.data.batchId, second.data.batchId);
    const committed = first.data.status === "committed" ? first.data : second.data;
    assert.deepEqual(committed.summary, { totalRows: 3, create: 2, stockIn: 1, noop: 0, errors: 0, unitsIn: "10.0000", bundleCreate: 0, bundleUpdate: 0 });
    assert.deepEqual(committed.rows[1]!.warnings, ["metadata_ignored"]);
    const n1Id = committed.rows[0]!.productId;
    assert.ok(n1Id);

    const rows = await inTenant((tx) =>
      tx.execute<{ sku: string; name: string; category: string | null; available: string | null }>(sql`
        select p.sku, p.name, p.category,
          (select sum(b.available)::text from public.stock_balances b where b.product_id = p.id) as available
        from public.products p where p.sku like ${`IT65-${RUN}-%`} and p.deleted_at is null order by p.sku`)
    );
    assert.deepEqual([...rows], [
      { sku: `IT65-${RUN}-N1`, name: "Board Game", category: "Board Games", available: "6.0000" },
      { sku: `IT65-${RUN}-N2`, name: "No Stock Yet", category: "Men's Wear", available: null },
      { sku: `IT65-${RUN}-OLD`, name: "Old Stock", category: null, available: "4.0000" },
    ]);
    // One audit row per committed batch; counts only (no prices / costs in the payload).
    assert.equal(await auditCount("catalog.csv_import", committed.batchId!), 1);
    const audit = await inTenant((tx) =>
      tx.execute<{ payload: string }>(sql`
        select concat(old_values::text, new_values::text, metadata::text) as payload from public.audit_logs
        where action = 'catalog.csv_import' and entity_id = ${committed.batchId!}`)
    );
    assert.doesNotMatch(audit[0]!.payload, /99\.5|"40"|cost/);
    assert.match(audit[0]!.payload, /"created_count": ?2/);

    // Same key, different file -> idempotency conflict.
    const conflict = await catalog.commitCatalogImportAction(csvForm(`${HEADER}\r\nIT65-${RUN}-OLD,,,,,,,,,,,1,`, batchKey));
    assert.equal(conflict.ok ? "ok" : conflict.error, "idempotency_conflict");
  });

  it("CSV import: role, file and shape guards", async () => {
    await as("warehouse");
    const denied = await catalog.previewCatalogImportAction(csvForm(`${HEADER}\r\nX,,,,,,,,,,,1,`));
    assert.equal(denied.ok ? "ok" : denied.error, "forbidden");
    await as("ops");
    const unknownColumn = await catalog.previewCatalogImportAction(csvForm("sku,price\r\nA,1"));
    assert.equal(unknownColumn.ok, false);
    if (!unknownColumn.ok) {
      assert.deepEqual(unknownColumn.fieldErrors, { file: ["unknown_column"] });
      assert.equal(unknownColumn.detail, "price");
    }
    const notCsv = await catalog.previewCatalogImportAction(csvForm("sku\nA", undefined, "import.xlsx"));
    assert.deepEqual(!notCsv.ok && notCsv.fieldErrors, { file: ["unsupported_type"] });
    const badKey = await catalog.commitCatalogImportAction(csvForm(`${HEADER}\r\nA,,,,,,,,,,,1,`, "x"));
    assert.deepEqual(!badKey.ok && badKey.fieldErrors, { idempotencyKey: ["invalid"] });
    const injected = await catalog.commitCatalogImportAction(
      csvForm(`${HEADER}\r\nIT65-${RUN}-EVIL,=HYPERLINK("http://x"),,,,,,5,,,,,`, `csv:it65-evil-${randomUUID()}`)
    );
    assert.equal(injected.ok && injected.data.status, "rejected");
    if (injected.ok) assert.equal(injected.data.rows[0]!.errors[0]!.code, "formula_injection");
  });

  it("images: sequential uploads after create, capped at 8 before any Storage write", async () => {
    await as("ops");
    const created = await catalog.createProductAction({ sku: `IT65-${RUN}-IMG`, name: "Gallery", sellingPrice: "1" });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    let last: Awaited<ReturnType<typeof catalog.uploadProductImageAction>> | null = null;
    for (let i = 0; i < 8; i += 1) {
      const form = new FormData();
      form.set("productId", created.data.productId);
      form.set("image", new File([PNG_1x1], `p${i}.png`, { type: "image/png" }));
      last = await catalog.uploadProductImageAction(form);
      assert.equal(last.ok, true, JSON.stringify(last));
    }
    assert.ok(last?.ok);
    if (last?.ok) assert.deepEqual([last.data.imageCount, last.data.remainingSlots], [8, 0]);
    const form = new FormData();
    form.set("productId", created.data.productId);
    form.set("image", new File([PNG_1x1], "p9.png", { type: "image/png" }));
    const ninth = await catalog.uploadProductImageAction(form);
    assert.deepEqual(!ninth.ok && ninth.fieldErrors, { image: ["limit_reached"] });
  });

  it("business profile: admin edits with country-aware tax validation; ops reads only", async () => {
    await as("ops");
    const opsView = await tenantQueries.getBusinessProfile();
    assert.equal(opsView.canEdit, false);
    const opsWrite = await settings.updateBusinessProfileAction({
      expectedUpdatedAt: opsView.updatedAt,
      expectedTaxProfileUpdatedAt: opsView.taxProfile?.updatedAt ?? null,
      name: opsView.name,
      address: {},
      timezone: "Asia/Kolkata",
      weightUnit: "kg",
      dimensionUnit: "cm",
      baseCurrency: "INR",
      tax: {},
    });
    assert.equal(opsWrite.ok ? "ok" : opsWrite.error, "forbidden");
    await as("warehouse");
    await assert.rejects(tenantQueries.getBusinessProfile(), tenantQueries.SettingsForbiddenError);

    await as("admin");
    const p = await tenantQueries.getBusinessProfile();
    assert.equal(p.canEdit, true);
    assert.equal(p.taxProfile?.taxIdKind, "gstin");
    assert.equal(p.baseCurrencyLocked, true, "seed has orders");
    const base = {
      expectedUpdatedAt: p.updatedAt,
      expectedTaxProfileUpdatedAt: p.taxProfile?.updatedAt ?? null,
      name: p.name,
      legalName: p.legalName,
      supportEmail: "support@founder.test",
      supportPhone: "+91 22 4000 0000",
      address: { line1: "Unit 4, Andheri East", city: "Mumbai", region: "Maharashtra", postalCode: "400069" },
      timezone: "Asia/Kolkata" as const,
      weightUnit: "kg" as const,
      dimensionUnit: "cm" as const,
      invoiceFooter: p.invoiceFooter,
      baseCurrency: "INR" as const,
      tax: { taxId: p.taxProfile?.taxId ?? null, homeRegion: p.taxProfile?.homeRegion ?? null, eori: null },
    };
    const badGstin = await settings.updateBusinessProfileAction({ ...base, tax: { ...base.tax, taxId: "27AABCF1234A1Z5" } });
    assert.deepEqual(!badGstin.ok && badGstin.fieldErrors, { taxId: ["invalid_gstin_checksum"] });
    const mismatch = await settings.updateBusinessProfileAction({ ...base, tax: { ...base.tax, homeRegion: "29" } });
    assert.deepEqual(!mismatch.ok && mismatch.fieldErrors, { homeRegion: ["gstin_state_mismatch"] });
    const currency = await settings.updateBusinessProfileAction({ ...base, baseCurrency: "USD" });
    assert.deepEqual(!currency.ok && currency.fieldErrors, { baseCurrency: ["base_currency_locked"] });

    const saved = await settings.updateBusinessProfileAction({ ...base, tax: { ...base.tax, taxId: "27aabcf1234a1ze" } });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const reread = await tenantQueries.getBusinessProfile();
    assert.equal(reread.supportEmail, "support@founder.test");
    assert.equal(reread.address.postalCode, "400069");
    assert.equal(reread.taxProfile?.taxId, "27AABCF1234A1ZE");
    assert.equal(reread.taxProfile?.homeRegion, "27");
    // Consecutive saves chain on the returned stamps (no false stale, no router.refresh needed).
    assert.ok(saved.ok);
    const second = await settings.updateBusinessProfileAction({
      ...base,
      expectedUpdatedAt: saved.data.updatedAt,
      expectedTaxProfileUpdatedAt: saved.data.taxProfileUpdatedAt,
      supportPhone: "+91 22 5555 0100",
      tax: { ...base.tax, taxId: "27aabcf1234a1ze", eori: null },
    });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.ok(second.ok);
    const third = await settings.updateBusinessProfileAction({
      ...base,
      expectedUpdatedAt: second.data.updatedAt,
      expectedTaxProfileUpdatedAt: second.data.taxProfileUpdatedAt,
      supportPhone: "+91 22 5555 0101",
      tax: { ...base.tax, taxId: "27AABCF1234A1ZE" },
    });
    assert.equal(third.ok, true, JSON.stringify(third));
    // Stale tab: the old stamp no longer matches.
    const stale = await settings.updateBusinessProfileAction(base);
    assert.equal(stale.ok ? "ok" : stale.error, "stale");
    assert.ok((await auditCount("settings.updated")) >= 1);
  });

  it("my profile: any member renames only themselves", async () => {
    await as("viewer");
    const me = await tenantQueries.getMyProfile();
    await as("admin");
    const auditBefore = await auditCount("user.profile_updated", me.userId);
    await as("viewer");
    const renamed = await settings.updateMyProfileAction({ fullName: `Viewer ${RUN}` });
    assert.equal(renamed.ok, true, JSON.stringify(renamed));
    assert.equal((await tenantQueries.getMyProfile()).fullName, `Viewer ${RUN}`);
    const blank = await settings.updateMyProfileAction({ fullName: "   " });
    assert.equal(blank.ok ? "ok" : blank.error, "invalid_input");
    assert.equal((await settings.updateMyProfileAction({ fullName: me.fullName ?? "Read Only" })).ok, true);
    // user.* audit rows are admin-readable only.
    await as("admin");
    assert.equal((await auditCount("user.profile_updated", me.userId)) - auditBefore, 2);
  });
});
