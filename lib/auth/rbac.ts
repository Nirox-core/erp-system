import type { MembershipRole } from "@/types";

/**
 * Server-side permission map. The UI hides what a role cannot do, but every server action,
 * route handler, and RPC re-checks — the database re-derives the role from tenant_memberships.
 */
export const PERMISSIONS = {
  "dashboard.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  // Company financials (revenue, AOV) are hidden from Sales Reps, warehouse staff, and viewers.
  "dashboard.financials": ["tenant_admin", "operations_manager"],
  "dashboard.export": ["tenant_admin", "operations_manager"],
  "settings.view": ["tenant_admin", "operations_manager"],
  "settings.manage": ["tenant_admin"],
  "locations.manage": ["tenant_admin", "operations_manager"],
  "members.view": ["tenant_admin", "operations_manager"],
  "members.manage": ["tenant_admin"],
  "billing.manage": ["tenant_admin"],
  "audit.read": ["tenant_admin", "operations_manager"],
  "audit.export": ["tenant_admin"],
  "security.events": ["tenant_admin"],
  // Phase 3 catalog / inventory. Cost price and margin are visible to admins and operations
  // managers only; every other role receives cost-stripped DTOs and CSV rows.
  "catalog.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "catalog.view_cost": ["tenant_admin", "operations_manager"],
  "catalog.manage": ["tenant_admin", "operations_manager"],
  "catalog.export": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "inventory.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "inventory.ledger": ["tenant_admin", "operations_manager", "warehouse_staff"],
  "inventory.adjust": ["tenant_admin", "operations_manager", "warehouse_staff"],
  // Physical counts: staff count and submit, managers post the difference.
  "inventory.count": ["tenant_admin", "operations_manager", "warehouse_staff"],
  "inventory.count_approve": ["tenant_admin", "operations_manager"],
  "inventory.settings": ["tenant_admin", "operations_manager"],
  "inventory.export": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  // Phase 4 marketplaces. Everyone can see which channels a SKU is live on; only admins and
  // operations managers touch connections, keys, mappings, listings, buffer rules, or the queue.
  // Credential values are never readable by any role (write-only + masked preview for managers).
  "channels.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "channels.manage": ["tenant_admin", "operations_manager"],
  "channels.sync_logs": ["tenant_admin", "operations_manager"],
  "listings.manage": ["tenant_admin", "operations_manager"],
  // Phase 5A orders / POS / invoicing. Row scope is enforced again by RLS (sales reps read only
  // the orders / bills they created); warehouse staff get money-stripped order DTOs.
  "orders.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "orders.view_money": ["tenant_admin", "operations_manager", "sales_rep", "viewer"],
  "orders.manage": ["tenant_admin", "operations_manager"],
  "orders.export": ["tenant_admin", "operations_manager"],
  "orders.fulfil": ["tenant_admin", "operations_manager", "warehouse_staff"],
  // Another tax code on an order or quotation line, and "Mark as checked". Always a configured code plus a reason.
  "tax.override": ["tenant_admin", "operations_manager"],
  "orders.documents": ["tenant_admin", "operations_manager", "warehouse_staff"],
  "pos.sell": ["tenant_admin", "operations_manager", "sales_rep"],
  "pos.override_price": ["tenant_admin", "operations_manager"],
  "pos.registers": ["tenant_admin", "operations_manager"],
  "invoices.view": ["tenant_admin", "operations_manager", "sales_rep", "viewer"],
  "invoices.manage": ["tenant_admin", "operations_manager"],
  "invoices.export": ["tenant_admin", "operations_manager"],
  "invoices.series": ["tenant_admin"],
  // Transport details only: warehouse staff type the vehicle number and never see the invoice amounts.
  "invoices.eway": ["tenant_admin", "operations_manager", "warehouse_staff"],
  // Yearly 1 April confirmation of the number prefixes (India).
  "invoices.fy_confirm": ["tenant_admin", "operations_manager"],
  "b2b.view": ["tenant_admin", "operations_manager", "sales_rep", "viewer"],
  "b2b.manage": ["tenant_admin", "operations_manager"],
  "fx.manage": ["tenant_admin", "operations_manager"],
  // Phase 5B CRM / price lists / quotations. RLS narrows sales_rep to assigned leads, deals and
  // their own / linked quotes; warehouse staff have no CRM access. Cost, margin and the margin
  // floor are readable by admins and operations managers only.
  "crm.view": ["tenant_admin", "operations_manager", "sales_rep", "viewer"],
  "crm.manage": ["tenant_admin", "operations_manager", "sales_rep"],
  "crm.assign": ["tenant_admin", "operations_manager"],
  "pricelists.view": ["tenant_admin", "operations_manager", "sales_rep", "viewer"],
  "pricelists.manage": ["tenant_admin", "operations_manager"],
  "quotes.view": ["tenant_admin", "operations_manager", "sales_rep", "viewer"],
  "quotes.manage": ["tenant_admin", "operations_manager", "sales_rep"],
  "quotes.view_cost": ["tenant_admin", "operations_manager"],
  "quotes.approve_margin": ["tenant_admin", "operations_manager"],
  "quotes.convert": ["tenant_admin", "operations_manager"],
  "quotes.settings": ["tenant_admin"],
  // Phase 6 logistics. Freight cost and quotes are visible to admins and operations managers only;
  // warehouse staff dispatch, print and receive returns; everyone else reads shipment status.
  "logistics.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "logistics.view_cost": ["tenant_admin", "operations_manager"],
  "logistics.couriers": ["tenant_admin", "operations_manager"],
  "logistics.rules": ["tenant_admin", "operations_manager"],
  "logistics.dispatch": ["tenant_admin", "operations_manager", "warehouse_staff"],
  "logistics.cancel": ["tenant_admin", "operations_manager"],
  "logistics.ndr": ["tenant_admin", "operations_manager"],
  "logistics.rto": ["tenant_admin", "operations_manager", "warehouse_staff"],
  // Stage 4 returns desk. Warehouse staff open and grade returns without seeing a refund amount; sales reps open them
  // for their own orders only (checked again in Postgres). Money decisions are managers only.
  "returns.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "returns.create": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep"],
  "returns.receive": ["tenant_admin", "operations_manager", "warehouse_staff"],
  "returns.resolve": ["tenant_admin", "operations_manager"],
  "returns.view_claims": ["tenant_admin", "operations_manager", "viewer"],
  "refunds.manage": ["tenant_admin", "operations_manager"],
  // Reminder e-mails go to the workspace's customers.
  "invoices.remind": ["tenant_admin", "operations_manager"],
  // Phase 7 alerts. Every member reads their own feed and edits their own preferences; rules,
  // channels (encrypted secrets), quiet hours / surge and delivery logs are managers only.
  "alerts.view": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "alerts.manage": ["tenant_admin", "operations_manager"],
  "alerts.sandbox": ["tenant_admin", "operations_manager"],
  "alerts.delivery_logs": ["tenant_admin", "operations_manager"],
  // Phase 8 procurement / reconciliation. Warehouse staff only receive goods, through cost-blind
  // DTOs; supplier prices, PO totals, payables, valuation and settlements are managers only.
  // Supplier returns and debit notes use the same two: supplier prices are on every line.
  "procurement.view": ["tenant_admin", "operations_manager"],
  "procurement.manage": ["tenant_admin", "operations_manager"],
  // Quantities to buy. Supplier prices and costs only with catalog.view_cost; drafting needs procurement.manage.
  "procurement.buying_list": ["tenant_admin", "operations_manager", "warehouse_staff"],
  "procurement.receive": ["tenant_admin", "operations_manager", "warehouse_staff"],
  "procurement.pay": ["tenant_admin", "operations_manager"],
  "procurement.void_payment": ["tenant_admin"],
  "valuation.view": ["tenant_admin", "operations_manager"],
  "reconciliation.view": ["tenant_admin", "operations_manager"],
  "reconciliation.manage": ["tenant_admin", "operations_manager"],
  "risk.view": ["tenant_admin", "operations_manager"],
  "risk.manage": ["tenant_admin", "operations_manager"],
  // Phase 9 AI. Everyone can ask, but each role reaches only its own analytics views (lib/ai/views.ts,
  // enforced again in Postgres). Digests, forecasts and usage show cost data: managers only.
  "ai.copilot": ["tenant_admin", "operations_manager", "warehouse_staff", "sales_rep", "viewer"],
  "ai.insights": ["tenant_admin", "operations_manager"],
  "ai.forecast": ["tenant_admin", "operations_manager"],
  "ai.usage": ["tenant_admin", "operations_manager"],
} as const satisfies Record<string, readonly MembershipRole[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: MembershipRole | null | undefined, permission: Permission): boolean {
  if (!role) return false;
  return (PERMISSIONS[permission] as readonly MembershipRole[]).includes(role);
}

export class ForbiddenError extends Error {
  readonly permission: Permission;
  constructor(permission: Permission) {
    super(`Missing permission: ${permission}`);
    this.permission = permission;
    this.name = "ForbiddenError";
  }
}
