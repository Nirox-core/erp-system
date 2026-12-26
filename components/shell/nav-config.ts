import type { Permission } from "@/lib/auth/rbac";

export type NavKey =
  | "dashboard"
  | "catalog"
  | "inventory"
  | "orders"
  | "pos"
  | "b2b"
  | "crm"
  | "deals"
  | "priceLists"
  | "quotations"
  | "invoices"
  | "integrations"
  | "logistics"
  | "pickLists"
  | "packing"
  | "workspace"
  | "team"
  | "billing"
  | "auditLog"
  | "securityEvents"
  | "alerts"
  | "procurement"
  | "reconciliation"
  | "stockCounts"
  | "buyingList"
  | "returns"
  | "debitNotes"
  | "ai";

export type NavItem = {
  key: NavKey;
  href: string;
  permission: Permission;
  group: "main" | "settings";
};

/** Visibility is cosmetic; every destination re-checks the permission on the server. */
export const NAV_ITEMS: NavItem[] = [
  { key: "dashboard", href: "/dashboard", permission: "dashboard.view", group: "main" },
  { key: "catalog", href: "/catalog", permission: "catalog.view", group: "main" },
  { key: "inventory", href: "/inventory", permission: "inventory.view", group: "main" },
  { key: "stockCounts", href: "/inventory/counts", permission: "inventory.count", group: "main" },
  { key: "orders", href: "/orders", permission: "orders.view", group: "main" },
  { key: "returns", href: "/returns", permission: "returns.view", group: "main" },
  { key: "pos", href: "/pos", permission: "pos.sell", group: "main" },
  { key: "b2b", href: "/b2b", permission: "b2b.view", group: "main" },
  { key: "crm", href: "/crm", permission: "crm.view", group: "main" },
  { key: "deals", href: "/crm/deals", permission: "crm.view", group: "main" },
  { key: "priceLists", href: "/crm/price-lists", permission: "pricelists.view", group: "main" },
  { key: "quotations", href: "/quotations", permission: "quotes.view", group: "main" },
  { key: "invoices", href: "/invoices", permission: "invoices.view", group: "main" },
  { key: "integrations", href: "/integrations", permission: "channels.view", group: "main" },
  { key: "logistics", href: "/logistics", permission: "logistics.view", group: "main" },
  { key: "pickLists", href: "/logistics/pick-lists", permission: "orders.fulfil", group: "main" },
  { key: "packing", href: "/logistics/packing", permission: "orders.fulfil", group: "main" },
  { key: "procurement", href: "/procurement", permission: "procurement.receive", group: "main" },
  { key: "buyingList", href: "/procurement/buying-list", permission: "procurement.buying_list", group: "main" },
  { key: "debitNotes", href: "/procurement/debit-notes", permission: "procurement.view", group: "main" },
  { key: "reconciliation", href: "/reconciliation", permission: "reconciliation.view", group: "main" },
  { key: "ai", href: "/ai", permission: "ai.forecast", group: "main" },
  { key: "workspace", href: "/settings", permission: "settings.view", group: "settings" },
  { key: "team", href: "/settings/team", permission: "members.view", group: "settings" },
  { key: "billing", href: "/settings/billing", permission: "billing.manage", group: "settings" },
  { key: "auditLog", href: "/settings/audit-log", permission: "audit.read", group: "settings" },
  { key: "securityEvents", href: "/settings/security-events", permission: "security.events", group: "settings" },
  { key: "alerts", href: "/settings/notifications", permission: "alerts.view", group: "settings" },
];
