import { can, type Permission } from "../../lib/auth/rbac.ts";
import type { MembershipRole } from "../../types/index.ts";

export type NavKey =
  | "dashboard"
  | "items"
  | "products"
  | "priceLists"
  | "stock"
  | "stockCounts"
  | "orders"
  | "pos"
  | "quotations"
  | "invoices"
  | "b2b"
  | "customersAndLeads"
  | "deals"
  | "shipments"
  | "pickLists"
  | "packing"
  | "returns"
  | "purchaseOrders"
  | "buyingList"
  | "debitNotes"
  | "reconciliation"
  | "ai"
  | "integrations"
  | "workspace"
  | "team"
  | "billing"
  | "alerts"
  | "auditLog"
  | "securityEvents";

export type NavSectionId =
  | "dashboard"
  | "catalog"
  | "inventory"
  | "sales"
  | "crm"
  | "shipping"
  | "purchasing"
  | "reports"
  | "integrations"
  | "settings";

export type NavItem = {
  key: NavKey;
  href: string;
  permission: Permission;
};

export type NavSection = {
  id: NavSectionId;
  items: NavItem[];
  pin?: "bottom";
};

/** Visibility is cosmetic; every destination re-checks the permission on the server. */
export const NAV_SECTIONS: NavSection[] = [
  { id: "dashboard", items: [{ key: "dashboard", href: "/dashboard", permission: "dashboard.view" }] },
  {
    id: "catalog",
    items: [
      { key: "items", href: "/catalog", permission: "catalog.view" },
      { key: "products", href: "/catalog?section=products", permission: "catalog.view" },
      { key: "priceLists", href: "/crm/price-lists", permission: "pricelists.view" },
    ],
  },
  {
    id: "inventory",
    items: [
      { key: "stock", href: "/inventory", permission: "inventory.view" },
      { key: "stockCounts", href: "/inventory/counts", permission: "inventory.count" },
    ],
  },
  {
    id: "sales",
    items: [
      { key: "orders", href: "/orders", permission: "orders.view" },
      { key: "pos", href: "/pos", permission: "pos.sell" },
      { key: "quotations", href: "/quotations", permission: "quotes.view" },
      { key: "invoices", href: "/invoices", permission: "invoices.view" },
      { key: "b2b", href: "/b2b", permission: "b2b.view" },
    ],
  },
  {
    id: "crm",
    items: [
      { key: "customersAndLeads", href: "/crm", permission: "crm.view" },
      { key: "deals", href: "/crm/deals", permission: "crm.view" },
    ],
  },
  {
    id: "shipping",
    items: [
      { key: "shipments", href: "/logistics", permission: "logistics.view" },
      { key: "pickLists", href: "/logistics/pick-lists", permission: "orders.fulfil" },
      { key: "packing", href: "/logistics/packing", permission: "orders.fulfil" },
      { key: "returns", href: "/returns", permission: "returns.view" },
    ],
  },
  {
    id: "purchasing",
    items: [
      { key: "purchaseOrders", href: "/procurement", permission: "procurement.receive" },
      { key: "buyingList", href: "/procurement/buying-list", permission: "procurement.buying_list" },
      { key: "debitNotes", href: "/procurement/debit-notes", permission: "procurement.view" },
    ],
  },
  {
    id: "reports",
    items: [
      { key: "reconciliation", href: "/reconciliation", permission: "reconciliation.view" },
      { key: "ai", href: "/ai", permission: "ai.forecast" },
    ],
  },
  { id: "integrations", items: [{ key: "integrations", href: "/integrations", permission: "channels.view" }] },
  {
    id: "settings",
    pin: "bottom",
    items: [
      { key: "workspace", href: "/settings", permission: "settings.view" },
      { key: "team", href: "/settings/team", permission: "members.view" },
      { key: "billing", href: "/settings/billing", permission: "billing.manage" },
      { key: "alerts", href: "/settings/notifications", permission: "alerts.view" },
      { key: "auditLog", href: "/settings/audit-log", permission: "audit.read" },
      { key: "securityEvents", href: "/settings/security-events", permission: "security.events" },
    ],
  },
];

export const NAV_ITEMS: NavItem[] = NAV_SECTIONS.flatMap((section) => section.items);

/** Longest prefix wins so `/crm/price-lists` is Catalog, not CRM, and `/inventory/counts` is Inventory. */
const PATH_SECTIONS: { prefix: string; section: NavSectionId }[] = [
  { prefix: "/crm/price-lists", section: "catalog" },
  { prefix: "/crm/deals", section: "crm" },
  { prefix: "/inventory/counts", section: "inventory" },
  { prefix: "/inventory/ledger", section: "inventory" },
  { prefix: "/logistics/pick-lists", section: "shipping" },
  { prefix: "/logistics/packing", section: "shipping" },
  { prefix: "/procurement/buying-list", section: "purchasing" },
  { prefix: "/procurement/debit-notes", section: "purchasing" },
  { prefix: "/procurement/suppliers", section: "purchasing" },
  { prefix: "/settings/notifications", section: "settings" },
  { prefix: "/settings/security-events", section: "settings" },
  { prefix: "/settings/audit-log", section: "settings" },
  { prefix: "/settings/billing", section: "settings" },
  { prefix: "/settings/team", section: "settings" },
  { prefix: "/settings/security", section: "settings" },
  { prefix: "/settings/tax", section: "settings" },
  { prefix: "/dashboard", section: "dashboard" },
  { prefix: "/catalog", section: "catalog" },
  { prefix: "/inventory", section: "inventory" },
  { prefix: "/orders", section: "sales" },
  { prefix: "/pos", section: "sales" },
  { prefix: "/quotations", section: "sales" },
  { prefix: "/invoices", section: "sales" },
  { prefix: "/b2b", section: "sales" },
  { prefix: "/crm", section: "crm" },
  { prefix: "/logistics", section: "shipping" },
  { prefix: "/returns", section: "shipping" },
  { prefix: "/procurement", section: "purchasing" },
  { prefix: "/reconciliation", section: "reports" },
  { prefix: "/ai", section: "reports" },
  { prefix: "/integrations", section: "integrations" },
  { prefix: "/settings", section: "settings" },
];

export function navSectionsFor(role: MembershipRole | null | undefined): NavSection[] {
  if (!role) return [];
  return NAV_SECTIONS.map((section) => ({
    ...section,
    items: section.items.filter((item) => can(role, item.permission)),
  })).filter((section) => section.items.length > 0);
}

export function flattenNavItems(sections: readonly NavSection[]): NavItem[] {
  return sections.flatMap((section) => section.items);
}

export function isDirectSection(section: NavSection): boolean {
  return section.items.length === 1;
}

export function sectionForPath(pathname: string): NavSectionId | null {
  const path = pathname.split("?")[0] ?? pathname;
  if (path === "/help" || path.startsWith("/help/")) return null;
  const match = PATH_SECTIONS.filter((row) => path === row.prefix || path.startsWith(`${row.prefix}/`)).sort(
    (a, b) => b.prefix.length - a.prefix.length
  )[0];
  return match?.section ?? null;
}

export function hrefPath(href: string): string {
  return href.split("?")[0] ?? href;
}

export function itemIsActive(pathname: string, search: string, href: string): boolean {
  const url = new URL(href, "http://nav.local");
  if (url.pathname === "/catalog") {
    if (pathname !== "/catalog" && !pathname.startsWith("/catalog/")) return false;
    const wantProducts = url.searchParams.get("section") === "products";
    const haveProducts = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).get("section") === "products";
    return wantProducts === haveProducts;
  }
  if (url.pathname === "/settings" || url.pathname === "/crm") return pathname === url.pathname;
  return pathname === url.pathname || pathname.startsWith(`${url.pathname}/`);
}

export function activeHref(pathname: string, search: string, items: readonly NavItem[]): string | null {
  return items
    .filter((item) => itemIsActive(pathname, search, item.href))
    .reduce<string | null>((best, item) => (best === null || hrefPath(item.href).length > hrefPath(best).length ? item.href : best), null);
}
