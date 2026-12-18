"use server";

import { randomUUID } from "node:crypto";

import { sql, type SQL } from "drizzle-orm";
import type { z } from "zod";

import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { logAction } from "@/lib/audit/log-action";
import { assertFresh } from "@/lib/catalog/action-helpers";
import { notFound, runCrmAction } from "@/lib/crm/action-helpers";
import {
  activitySaveSchema,
  b2bCrmAssignSchema,
  contactSaveSchema,
  dealSaveSchema,
  dealStageSchema,
  leadSaveSchema,
  recordRefSchema,
} from "@/lib/crm/schemas";
import type { DbTx } from "@/lib/db";
import type { ActionResultWith } from "@/lib/db/errors";
import type { MembershipRole } from "@/types";

type IdResult = Promise<ActionResultWith<{ id: string }>>;
const PATHS = ["/crm"] as const;

/** Sales reps always own what they create and cannot reassign (RLS refuses it as well). */
function owner(role: MembershipRole, requested: string | null, current?: string | null): SQL {
  if (role !== "sales_rep") return sql`${requested}::uuid`;
  return current === undefined ? sql`app.current_app_user_id()` : sql`${current}::uuid`;
}

// ---------------------------------------------------------------------------
// Leads
// ---------------------------------------------------------------------------
type LeadState = { title: string; status: string; assigned_user_id: string | null; price_list_id: string | null; updated_at: string };

async function lockLead(tx: DbTx, id: string, expected: string | undefined): Promise<LeadState> {
  const rows = await tx.execute<LeadState>(sql`
    select title, status, assigned_user_id, price_list_id, updated_at from public.crm_leads
    where id = ${id}::uuid and deleted_at is null for update
  `);
  const row = rows[0];
  if (!row) throw notFound("id");
  assertFresh(row.updated_at, expected);
  return row;
}

export async function saveLeadAction(input: z.input<typeof leadSaveSchema>): IdResult {
  return runCrmAction(
    { permission: "crm.manage", target: "crm.lead.save", schema: leadSaveSchema, input, revalidate: PATHS },
    async (tx, v, role) => {
      const before = v.id ? await lockLead(tx, v.id, v.expectedUpdatedAt) : null;
      const id = v.id ?? randomUUID();
      const assigned = owner(role, v.assignedUserId, before?.assigned_user_id);
      if (before) {
        await tx.execute(sql`
          update public.crm_leads set title = ${v.title}, company_name = ${v.companyName}, status = ${v.status}, source = ${v.source},
            notes = ${v.notes}, b2b_account_id = ${v.b2bAccountId}::uuid, price_list_id = ${v.priceListId}::uuid,
            assigned_user_id = ${assigned}
          where id = ${id}::uuid
        `);
      } else {
        await tx.execute(sql`
          insert into public.crm_leads (id, tenant_id, title, company_name, status, source, notes, b2b_account_id, price_list_id, assigned_user_id)
          values (${id}::uuid, app.current_tenant_id(), ${v.title}, ${v.companyName}, ${v.status}, ${v.source}, ${v.notes},
            ${v.b2bAccountId}::uuid, ${v.priceListId}::uuid, ${assigned})
        `);
      }
      await logAction(tx, {
        action: before ? AUDIT_ACTIONS.crmLeadUpdated : AUDIT_ACTIONS.crmLeadCreated,
        entityType: "crm_lead",
        entityId: id,
        summary: `Lead ${v.title} ${before ? "updated" : "created"}`,
        before: before && { title: before.title, status: before.status, assigned_user_id: before.assigned_user_id, price_list_id: before.price_list_id },
        after: {
          title: v.title,
          status: v.status,
          assigned_user_id: role === "sales_rep" ? before?.assigned_user_id ?? "self" : v.assignedUserId,
          price_list_id: v.priceListId,
        },
      });
      return { id };
    }
  );
}

export async function deleteLeadAction(input: z.input<typeof recordRefSchema>): IdResult {
  return runCrmAction(
    { permission: "crm.manage", target: "crm.lead.delete", schema: recordRefSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const before = await lockLead(tx, v.id, v.expectedUpdatedAt);
      await tx.execute(sql`update public.crm_leads set deleted_at = now() where id = ${v.id}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.crmLeadDeleted,
        entityType: "crm_lead",
        entityId: v.id,
        summary: `Lead ${before.title} deleted`,
        before: { title: before.title, status: before.status },
      });
      return { id: v.id };
    }
  );
}

// ---------------------------------------------------------------------------
// Contacts
// ---------------------------------------------------------------------------
async function lockContact(tx: DbTx, id: string, expected: string | undefined): Promise<string> {
  const rows = await tx.execute<{ full_name: string; updated_at: string }>(sql`
    select full_name, updated_at from public.crm_contacts where id = ${id}::uuid and deleted_at is null for update
  `);
  const row = rows[0];
  if (!row) throw notFound("id");
  assertFresh(row.updated_at, expected);
  return row.full_name;
}

export async function saveContactAction(input: z.input<typeof contactSaveSchema>): IdResult {
  return runCrmAction(
    { permission: "crm.manage", target: "crm.contact.save", schema: contactSaveSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const id = v.id ?? randomUUID();
      if (v.id) {
        await lockContact(tx, v.id, v.expectedUpdatedAt);
        await tx.execute(sql`
          update public.crm_contacts set lead_id = ${v.leadId}::uuid, b2b_account_id = ${v.b2bAccountId}::uuid, full_name = ${v.fullName},
            email = ${v.email}, phone = ${v.phone}, job_title = ${v.jobTitle}, is_primary = ${v.isPrimary}
          where id = ${id}::uuid
        `);
      } else {
        await tx.execute(sql`
          insert into public.crm_contacts (id, tenant_id, lead_id, b2b_account_id, full_name, email, phone, job_title, is_primary)
          values (${id}::uuid, app.current_tenant_id(), ${v.leadId}::uuid, ${v.b2bAccountId}::uuid, ${v.fullName}, ${v.email}, ${v.phone},
            ${v.jobTitle}, ${v.isPrimary})
        `);
      }
      await logAction(tx, {
        action: AUDIT_ACTIONS.crmContactSaved,
        entityType: "crm_contact",
        entityId: id,
        summary: `Contact ${v.fullName} ${v.id ? "updated" : "created"}`,
        // Contact details are personal data: the log says what it is linked to, not the values.
        after: { lead_id: v.leadId, b2b_account_id: v.b2bAccountId, is_primary: v.isPrimary },
      });
      return { id };
    }
  );
}

export async function deleteContactAction(input: z.input<typeof recordRefSchema>): IdResult {
  return runCrmAction(
    { permission: "crm.manage", target: "crm.contact.delete", schema: recordRefSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const name = await lockContact(tx, v.id, v.expectedUpdatedAt);
      await tx.execute(sql`update public.crm_contacts set deleted_at = now() where id = ${v.id}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.crmContactDeleted,
        entityType: "crm_contact",
        entityId: v.id,
        summary: `Contact ${name} deleted`,
      });
      return { id: v.id };
    }
  );
}

// ---------------------------------------------------------------------------
// Deals
// ---------------------------------------------------------------------------
type DealState = {
  name: string;
  stage: string;
  amount: string | null;
  currency: string;
  assigned_user_id: string | null;
  updated_at: string;
};

async function lockDeal(tx: DbTx, id: string, expected: string | undefined): Promise<DealState> {
  const rows = await tx.execute<DealState>(sql`
    select name, stage, amount::text as amount, currency::text as currency, assigned_user_id, updated_at
    from public.crm_deals where id = ${id}::uuid and deleted_at is null for update
  `);
  const row = rows[0];
  if (!row) throw notFound("id");
  assertFresh(row.updated_at, expected);
  return row;
}

export async function saveDealAction(input: z.input<typeof dealSaveSchema>): IdResult {
  return runCrmAction(
    { permission: "crm.manage", target: "crm.deal.save", schema: dealSaveSchema, input, revalidate: PATHS },
    async (tx, v, role) => {
      const before = v.id ? await lockDeal(tx, v.id, v.expectedUpdatedAt) : null;
      const id = v.id ?? randomUUID();
      const assigned = owner(role, v.assignedUserId, before?.assigned_user_id);
      const lostReason = v.stage === "lost" ? v.lostReason : null;
      if (before) {
        await tx.execute(sql`
          update public.crm_deals set lead_id = ${v.leadId}::uuid, b2b_account_id = ${v.b2bAccountId}::uuid, name = ${v.name},
            stage = ${v.stage}, amount = ${v.amount}::numeric, currency = ${v.currency ?? before.currency.trim()},
            expected_close_date = ${v.expectedCloseDate}::date, notes = ${v.notes}, lost_reason = ${lostReason},
            assigned_user_id = ${assigned}
          where id = ${id}::uuid
        `);
      } else {
        await tx.execute(sql`
          insert into public.crm_deals (id, tenant_id, lead_id, b2b_account_id, name, stage, amount, currency, expected_close_date, notes,
            lost_reason, assigned_user_id)
          select ${id}::uuid, t.id, ${v.leadId}::uuid, ${v.b2bAccountId}::uuid, ${v.name}, ${v.stage}, ${v.amount}::numeric,
            coalesce(${v.currency ?? null}::text, t.base_currency::text, 'INR'), ${v.expectedCloseDate}::date, ${v.notes}, ${lostReason},
            ${assigned}
          from public.tenants t where t.id = app.current_tenant_id()
        `);
      }
      await logAction(tx, {
        action: before ? AUDIT_ACTIONS.crmDealUpdated : AUDIT_ACTIONS.crmDealCreated,
        entityType: "crm_deal",
        entityId: id,
        summary: `Deal ${v.name} ${before ? "updated" : "created"}`,
        before: before && { name: before.name, stage: before.stage, amount: before.amount, assigned_user_id: before.assigned_user_id },
        after: {
          name: v.name,
          stage: v.stage,
          amount: v.amount,
          assigned_user_id: role === "sales_rep" ? before?.assigned_user_id ?? "self" : v.assignedUserId,
        },
      });
      return { id };
    }
  );
}

/** Kanban drag: stage only, refused when someone else moved the card first. */
export async function moveDealStageAction(
  input: z.input<typeof dealStageSchema>
): Promise<ActionResultWith<{ id: string; stage: string; updatedAt: string }>> {
  return runCrmAction(
    { permission: "crm.manage", target: "crm.deal.stage", schema: dealStageSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const before = await lockDeal(tx, v.id, v.expectedUpdatedAt);
      const rows = await tx.execute<{ updated_at: string }>(sql`
        update public.crm_deals set stage = ${v.stage}, lost_reason = ${v.stage === "lost" ? v.lostReason : null}
        where id = ${v.id}::uuid returning updated_at
      `);
      if (before.stage !== v.stage) {
        await logAction(tx, {
          action: AUDIT_ACTIONS.crmDealStageChanged,
          entityType: "crm_deal",
          entityId: v.id,
          summary: `Deal ${before.name} moved to ${v.stage}`,
          before: { stage: before.stage },
          after: { stage: v.stage },
        });
      }
      return { id: v.id, stage: v.stage, updatedAt: new Date(rows[0]?.updated_at ?? before.updated_at).toISOString() };
    }
  );
}

export async function deleteDealAction(input: z.input<typeof recordRefSchema>): IdResult {
  return runCrmAction(
    { permission: "crm.manage", target: "crm.deal.delete", schema: recordRefSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const before = await lockDeal(tx, v.id, v.expectedUpdatedAt);
      await tx.execute(sql`update public.crm_deals set deleted_at = now() where id = ${v.id}::uuid`);
      await logAction(tx, {
        action: AUDIT_ACTIONS.crmDealDeleted,
        entityType: "crm_deal",
        entityId: v.id,
        summary: `Deal ${before.name} deleted`,
        before: { name: before.name, stage: before.stage },
      });
      return { id: v.id };
    }
  );
}

// ---------------------------------------------------------------------------
// Activities / follow-ups
// ---------------------------------------------------------------------------
export async function saveActivityAction(input: z.input<typeof activitySaveSchema>): IdResult {
  return runCrmAction(
    { permission: "crm.manage", target: "crm.activity.save", schema: activitySaveSchema, input, revalidate: PATHS },
    async (tx, v) => {
      const id = v.id ?? randomUUID();
      if (v.id) {
        const rows = await tx.execute<{ updated_at: string }>(sql`
          select updated_at from public.crm_activities where id = ${id}::uuid for update
        `);
        const before = rows[0];
        if (!before) throw notFound("id");
        assertFresh(before.updated_at, v.expectedUpdatedAt);
        // Type and links are fixed once logged; only the content and the due / done state change.
        await tx.execute(sql`
          update public.crm_activities set subject = ${v.subject}, notes = ${v.notes}, due_at = ${v.dueAt}::timestamptz,
            completed_at = case when ${v.completed} then coalesce(completed_at, now()) end
          where id = ${id}::uuid
        `);
      } else {
        await tx.execute(sql`
          insert into public.crm_activities (id, tenant_id, lead_id, deal_id, b2b_account_id, quotation_id, activity_type, subject, notes, due_at, completed_at)
          values (${id}::uuid, app.current_tenant_id(), ${v.leadId}::uuid, ${v.dealId}::uuid, ${v.b2bAccountId}::uuid, ${v.quotationId}::uuid,
            ${v.activityType}, ${v.subject}, ${v.notes}, ${v.dueAt}::timestamptz, case when ${v.completed} then now() end)
        `);
      }
      await logAction(tx, {
        action: AUDIT_ACTIONS.crmActivitySaved,
        entityType: "crm_activity",
        entityId: id,
        summary: `${v.activityType} ${v.id ? "updated" : "logged"}`,
        after: { activity_type: v.activityType, due_at: v.dueAt, completed: v.completed },
      });
      return { id };
    }
  );
}

// ---------------------------------------------------------------------------
// B2B account: price list + owner
// ---------------------------------------------------------------------------
export async function assignB2bAccountAction(input: z.input<typeof b2bCrmAssignSchema>): IdResult {
  return runCrmAction(
    { permission: "crm.assign", target: "crm.account.assign", schema: b2bCrmAssignSchema, input, revalidate: ["/crm", "/b2b"] },
    async (tx, v) => {
      const rows = await tx.execute<{ name: string; price_list_id: string | null; assigned_user_id: string | null; updated_at: string }>(sql`
        select name, price_list_id, assigned_user_id, updated_at from public.b2b_accounts
        where id = ${v.accountId}::uuid and deleted_at is null for update
      `);
      const before = rows[0];
      if (!before) throw notFound("account_id");
      assertFresh(before.updated_at, v.expectedUpdatedAt);
      await tx.execute(sql`
        update public.b2b_accounts set price_list_id = ${v.priceListId}::uuid, assigned_user_id = ${v.assignedUserId}::uuid
        where id = ${v.accountId}::uuid
      `);
      await logAction(tx, {
        action: AUDIT_ACTIONS.crmAccountAssigned,
        entityType: "b2b_account",
        entityId: v.accountId,
        summary: `B2B account ${before.name}: price list / owner changed`,
        before: { price_list_id: before.price_list_id, assigned_user_id: before.assigned_user_id },
        after: { price_list_id: v.priceListId, assigned_user_id: v.assignedUserId },
      });
      return { id: v.accountId };
    }
  );
}
