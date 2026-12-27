/** Ops Step 6: one nav tree, role-filtered sections, and staff labels kept off public pages. */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { can } from "../../lib/auth/rbac.ts";
import { publicMessages } from "../../lib/i18n/public-messages.ts";
import {
  NAV_SECTIONS,
  flattenNavItems,
  isDirectSection,
  navSectionsFor,
  sectionForPath,
} from "../../components/shell/nav-config.ts";

const messages = JSON.parse(readFileSync(new URL("../../messages/en.json", import.meta.url), "utf8"));
const ROLES = ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"];

function dashboardPages(dir, prefix = "") {
  const pages = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      const next = name.startsWith("(") && name.endsWith(")") ? prefix : `${prefix}/${name.replace(/\[.+\]/, "x")}`;
      pages.push(...dashboardPages(path, next));
    } else if (name === "page.tsx") {
      pages.push(prefix || "/");
    }
  }
  return pages;
}

describe("nav sections", () => {
  it("lists the ten sections in order, with Settings pinned at the bottom", () => {
    assert.deepEqual(
      NAV_SECTIONS.map((section) => section.id),
      ["dashboard", "catalog", "inventory", "sales", "crm", "shipping", "purchasing", "reports", "integrations", "settings"]
    );
    assert.equal(NAV_SECTIONS.at(-1)?.pin, "bottom");
    assert.equal(NAV_SECTIONS.filter((section) => section.pin === "bottom").length, 1);
  });

  it("gives every nav label a message", () => {
    const missing = [];
    for (const section of NAV_SECTIONS) {
      if (typeof messages.nav[section.id] !== "string") missing.push(section.id);
      for (const item of section.items) if (typeof messages.nav[item.key] !== "string") missing.push(item.key);
    }
    assert.deepEqual(missing, []);
  });

  it("puts every dashboard page in exactly one section", () => {
    const pages = dashboardPages("app/(dashboard)");
    const unmapped = [];
    const owners = new Map();
    for (const page of pages) {
      if (page === "/help") continue;
      const section = sectionForPath(page);
      if (!section) unmapped.push(page);
      else owners.set(page, section);
    }
    assert.deepEqual(unmapped, []);
    assert.equal(sectionForPath("/help"), null);
    assert.equal(sectionForPath("/crm/price-lists"), "catalog");
    assert.equal(sectionForPath("/inventory/counts/x"), "inventory");
    assert.equal(sectionForPath("/settings/notifications/rules"), "settings");
    for (const item of flattenNavItems(NAV_SECTIONS)) {
      const path = item.href.split("?")[0];
      assert.equal(sectionForPath(path), NAV_SECTIONS.find((section) => section.items.some((row) => row.key === item.key))?.id, item.href);
    }
    assert.equal(owners.size, pages.filter((page) => page !== "/help").length);
  });
});

describe("role visibility", () => {
  const hrefs = (role) => flattenNavItems(navSectionsFor(role)).map((item) => item.href);

  it("shows each role only the pages its permissions allow", () => {
    assert.deepEqual(hrefs("tenant_admin"), flattenNavItems(NAV_SECTIONS).map((item) => item.href));
    for (const role of ROLES) {
      const visible = new Set(hrefs(role));
      for (const item of flattenNavItems(NAV_SECTIONS)) {
        assert.equal(visible.has(item.href), can(role, item.permission), `${role} ${item.href}`);
      }
    }
    assert.equal(hrefs("warehouse_staff").includes("/pos"), false);
    assert.equal(hrefs("warehouse_staff").includes("/crm"), false);
    assert.equal(hrefs("warehouse_staff").includes("/settings/billing"), false);
    assert.equal(hrefs("sales_rep").includes("/inventory/counts"), false);
    assert.equal(hrefs("sales_rep").includes("/procurement"), false);
    assert.equal(hrefs("viewer").includes("/pos"), false);
    assert.equal(hrefs("operations_manager").includes("/settings/billing"), false);
    assert.equal(hrefs("operations_manager").includes("/settings/security-events"), false);
  });

  it("turns a section with one visible page into a direct link", () => {
    const sales = navSectionsFor("warehouse_staff").find((section) => section.id === "sales");
    assert.ok(sales);
    assert.equal(sales.items.length, 1);
    assert.equal(sales.items[0].href, "/orders");
    assert.equal(isDirectSection(sales), true);

    const inventory = navSectionsFor("sales_rep").find((section) => section.id === "inventory");
    assert.ok(inventory);
    assert.equal(isDirectSection(inventory), true);
    assert.equal(inventory.items[0].href, "/inventory");

    const settings = navSectionsFor("viewer").find((section) => section.id === "settings");
    assert.ok(settings);
    assert.equal(isDirectSection(settings), true);
    assert.equal(settings.items[0].href, "/settings/notifications");

    const adminSales = navSectionsFor("tenant_admin").find((section) => section.id === "sales");
    assert.ok(adminSales);
    assert.equal(isDirectSection(adminSales), false);
  });
});

describe("public messages", () => {
  it("keeps staff nav labels out of public quote bundles", () => {
    const open = publicMessages(messages);
    assert.equal("nav" in open, false);
    assert.equal("search" in open, false);
    assert.equal("catalog" in open, false);
    assert.equal(JSON.stringify(open).includes("Customers and leads"), false);
  });
});
