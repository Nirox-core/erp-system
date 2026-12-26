import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { writeNonSessionAudit, writeSignInEvent, type DbTx } from "@/lib/db";
import { AUDIT_ACTION_VALUES, type AuditAction } from "@/lib/audit/actions";
import { changedAuditFields, redactAuditValue } from "@/lib/audit/redact";
import { requestMeta } from "@/lib/audit/request-meta";
import { scheduleSecurityAlert } from "@/lib/security/alerts";

/** Only what the request had: Postgres would store a null as an empty object. */
async function requestFields(): Promise<Record<string, string>> {
  const meta = await requestMeta();
  const fields = { request_id: meta.requestId, ip: meta.ip, user_agent: meta.userAgent };
  return Object.fromEntries(Object.entries(fields).filter((field): field is [string, string] => field[1] !== null));
}

const statusSchema = z.enum(["success", "denied", "failed"]);
const entityTypeSchema = z.string().trim().min(1).max(80).regex(/^[a-z0-9_]+$/);
const entityIdSchema = z.string().trim().min(1).max(120).nullable().optional();

const logSchema = z.object({
  action: z.enum(AUDIT_ACTION_VALUES),
  entityType: entityTypeSchema,
  entityId: entityIdSchema,
  summary: z.string().trim().max(500).optional(),
  before: z.record(z.string(), z.unknown()).nullable().optional(),
  after: z.record(z.string(), z.unknown()).nullable().optional(),
  status: statusSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type LogActionInput = z.input<typeof logSchema>;

export type NonSessionActorType = "system" | "webhook" | "public_link";

const nonSessionSchema = logSchema.extend({
  actorType: z.enum(["system", "webhook", "public_link"]),
  tenantId: z.guid().nullable().optional(),
  actorUserId: z.guid().nullable().optional(),
});

function buildSummary(
  action: AuditAction,
  entityType: string,
  entityId: string | null | undefined,
  oldValues: Record<string, unknown>,
  newValues: Record<string, unknown>,
  explicit?: string
): string {
  if (explicit) return explicit;
  const fields = [...new Set([...Object.keys(oldValues), ...Object.keys(newValues)])];
  const target = entityId ? `${entityType} ${entityId}` : entityType;
  if (fields.length === 0) return `${action} on ${target}`;
  return `${action} on ${target}: ${fields.slice(0, 8).join(", ")}`;
}

/**
 * Append one audit row inside the caller's tenant transaction.
 * Actor and tenant come from the verified DB session, not from the caller.
 */
export async function logAction(tx: DbTx, input: LogActionInput): Promise<void> {
  const parsed = logSchema.parse(input);
  const { oldValues, newValues } = changedAuditFields(parsed.before, parsed.after);
  const metadata = redactAuditValue({ ...(parsed.metadata ?? {}), ...(await requestFields()) }) as Record<string, unknown>;
  const summary = buildSummary(
    parsed.action,
    parsed.entityType,
    parsed.entityId,
    oldValues,
    newValues,
    parsed.summary
  );

  const id = randomUUID();
  await tx.execute(sql`
    insert into public.audit_logs (
      id, tenant_id, actor_user_id, actor_type, action, entity_type, entity_id,
      summary, status, old_values, new_values, metadata
    )
    select
      ${id}::uuid,
      app.current_tenant_id(),
      app.current_app_user_id(),
      'user',
      ${parsed.action},
      ${parsed.entityType},
      ${parsed.entityId ?? null},
      ${summary},
      ${parsed.status ?? "success"},
      ${JSON.stringify(oldValues)}::jsonb,
      ${JSON.stringify(newValues)}::jsonb,
      ${JSON.stringify(metadata)}::jsonb
  `);
  // Runs after the response, when this transaction is over. Rolled back = no row = no email.
  scheduleSecurityAlert(parsed.action, id);
}

/**
 * Durable writer for events whose surrounding transaction rolls back
 * (failed auth, denied attempts) and for webhooks, cron, and public links.
 * Uses a separate audit_writer connection and the SECURITY DEFINER helper.
 */
export async function logNonSessionAction(
  input: z.input<typeof nonSessionSchema>
): Promise<void> {
  const parsed = nonSessionSchema.parse(input);
  const { oldValues, newValues } = changedAuditFields(parsed.before, parsed.after);
  const metadata = redactAuditValue({ ...(parsed.metadata ?? {}), ...(await requestFields()) }) as Record<string, unknown>;
  const summary = buildSummary(
    parsed.action,
    parsed.entityType,
    parsed.entityId,
    oldValues,
    newValues,
    parsed.summary
  );
  const id = await writeNonSessionAudit({
    actorType: parsed.actorType,
    action: parsed.action,
    entityType: parsed.entityType,
    entityId: parsed.entityId ?? null,
    tenantId: parsed.tenantId ?? null,
    summary,
    status: parsed.status ?? "failed",
    oldValues,
    newValues,
    metadata,
    actorUserId: parsed.actorUserId ?? null,
  });
  scheduleSecurityAlert(parsed.action, id);
}

/** A refused sign-in (wrong password, or over the limit). `email` is only used to find the account's workspace. */
export async function logSignInEvent(input: Parameters<typeof writeSignInEvent>[0]): Promise<void> {
  const metadata = redactAuditValue({ ...input.metadata, ...(await requestFields()) }) as Record<string, unknown>;
  scheduleSecurityAlert(input.action, await writeSignInEvent({ ...input, metadata }));
}
