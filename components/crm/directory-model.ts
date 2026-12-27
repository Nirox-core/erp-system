import type { LeadDto } from "@/lib/crm/dto";
import type { B2bAccountDto, OrderListItem } from "@/lib/orders/dto";

export type DirectoryKind = "lead" | "b2b" | "walk_in" | "direct";
export type DirectoryTag = "vip" | "wholesale_tier_a" | "inactive_45";

export type DirectoryRow = {
  id: string;
  kind: DirectoryKind;
  name: string;
  company: string | null;
  phone: string | null;
  email: string | null;
  status: string | null;
  assigneeName: string | null;
  assignedUserId: string | null;
  tags: DirectoryTag[];
  updatedAt: string;
  latestTotal: string | null;
  latestCurrency: string | null;
  leadId: string | null;
  b2bAccountId: string | null;
};

export type PartyOrder = {
  id: string;
  orderNumber: string | null;
  status: string;
  currency: string;
  grandTotal: string | null;
  placedAt: string;
};

export type PartySnapshot = {
  id: string;
  kind: "walk_in" | "direct";
  name: string;
  orders: PartyOrder[];
};

const INACTIVE_MS = 45 * 24 * 60 * 60 * 1000;

function inactive(iso: string, nowMs: number): boolean {
  const at = new Date(iso).getTime();
  return Number.isFinite(at) && nowMs - at > INACTIVE_MS;
}

function tierTags(tier: string | null | undefined): DirectoryTag[] {
  const value = (tier ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const tags: DirectoryTag[] = [];
  if (value === "vip") tags.push("vip");
  if (value === "a" || value === "tier a" || value === "wholesale tier a") tags.push("wholesale_tier_a");
  return tags;
}

function withInactive(tags: DirectoryTag[], iso: string, nowMs: number): DirectoryTag[] {
  return inactive(iso, nowMs) ? [...tags, "inactive_45"] : tags;
}

export const leadTags = (lead: LeadDto, nowMs: number): DirectoryTag[] =>
  withInactive((lead.source ?? "").trim().toLowerCase() === "vip" ? ["vip"] : [], lead.updatedAt, nowMs);
export const accountTags = (account: B2bAccountDto, nowMs: number): DirectoryTag[] => withInactive(tierTags(account.wholesaleTier), account.updatedAt, nowMs);

/**
 * Merges the Part 1 list APIs into one directory. Walk-in and direct rows come from recent
 * orders and are omitted when the same name is already a lead or wholesale account.
 * VIP / Wholesale Tier A match the stored wholesale tier or a lead source of "vip".
 */
export function buildDirectory(input: {
  leads: LeadDto[];
  accounts: B2bAccountDto[];
  orders: OrderListItem[];
  assigneeNames: Record<string, string>;
  nowMs: number;
  assignee?: string;
  segment?: DirectoryKind;
  tag?: DirectoryTag;
}): { rows: DirectoryRow[]; parties: PartySnapshot[] } {
  const rows: DirectoryRow[] = [];
  const known = new Set<string>();

  for (const lead of input.leads) {
    known.add(lead.title.trim().toLowerCase());
    if (lead.companyName) known.add(lead.companyName.trim().toLowerCase());
    if (input.assignee && lead.assignedUserId !== input.assignee) continue;
    rows.push({
      id: `lead:${lead.id}`,
      kind: "lead",
      name: lead.title,
      company: lead.companyName,
      phone: null,
      email: null,
      status: lead.status,
      assigneeName: lead.assigneeName,
      assignedUserId: lead.assignedUserId,
      tags: leadTags(lead, input.nowMs),
      updatedAt: lead.updatedAt,
      latestTotal: null,
      latestCurrency: null,
      leadId: lead.id,
      b2bAccountId: lead.b2bAccountId,
    });
  }

  for (const account of input.accounts) {
    known.add(account.name.trim().toLowerCase());
    if (input.assignee && account.assignedUserId !== input.assignee) continue;
    rows.push({
      id: `account:${account.id}`,
      kind: "b2b",
      name: account.name,
      company: account.legalName,
      phone: account.phone,
      email: account.email,
      status: account.creditHold ? "credit_hold" : null,
      assigneeName: account.assignedUserId ? (input.assigneeNames[account.assignedUserId] ?? null) : null,
      assignedUserId: account.assignedUserId,
      tags: accountTags(account, input.nowMs),
      updatedAt: account.updatedAt,
      latestTotal: null,
      latestCurrency: null,
      leadId: null,
      b2bAccountId: account.id,
    });
  }

  const parties: PartySnapshot[] = [];
  if (!input.assignee) {
    const buckets = new Map<string, PartySnapshot>();
    for (const order of input.orders) {
      const name = order.customerName?.trim();
      if (!name || order.channel === "b2b_wholesale" || known.has(name.toLowerCase())) continue;
      const kind: "walk_in" | "direct" = order.channel === "offline_pos" ? "walk_in" : "direct";
      const id = `${kind}:${name.toLowerCase()}`;
      const existing = buckets.get(id);
      const party = existing ?? { id, kind, name, orders: [] };
      party.orders.push({
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        currency: order.currency,
        grandTotal: order.grandTotal,
        placedAt: order.placedAt,
      });
      if (!existing) buckets.set(id, party);
    }
    for (const party of buckets.values()) {
      parties.push(party);
      const latest = party.orders[0];
      rows.push({
        id: party.id,
        kind: party.kind,
        name: party.name,
        company: null,
        phone: null,
        email: null,
        status: latest?.status ?? null,
        assigneeName: null,
        assignedUserId: null,
        tags: latest ? withInactive([], latest.placedAt, input.nowMs) : [],
        updatedAt: latest?.placedAt ?? new Date(input.nowMs).toISOString(),
        latestTotal: latest?.grandTotal ?? null,
        latestCurrency: latest?.currency ?? null,
        leadId: null,
        b2bAccountId: null,
      });
    }
  }

  const filtered = rows.filter((row) => {
    if (input.segment && row.kind !== input.segment) return false;
    if (input.tag && !row.tags.includes(input.tag)) return false;
    return true;
  });
  filtered.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id.localeCompare(b.id)));
  return { rows: filtered, parties };
}
