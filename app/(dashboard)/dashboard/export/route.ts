import { AUDIT_ACTIONS } from "@/lib/audit/actions";
import { csvCell } from "@/lib/audit/csv";
import { logAction } from "@/lib/audit/log-action";
import { guardTenantAction } from "@/lib/auth/guards";
import { loadDashboardExport } from "@/lib/dashboard/queries";
import { withVerifiedTenant } from "@/lib/db/pool";

export const dynamic = "force-dynamic";

const NO_STORE = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;
/** SQL NUMERIC::text is digits, one optional sign and one optional point; anything else is rejected. */
const NUMERIC_TEXT = /^-?\d+(\.\d+)?$/;

function numericCell(value: string | number): string {
  const s = String(value);
  if (!NUMERIC_TEXT.test(s)) throw new Error(`Unexpected non-numeric export value: ${s}`);
  return s;
}

export async function GET(): Promise<Response> {
  const guard = await guardTenantAction("dashboard.export", "/dashboard/export");
  if (!guard.ok) {
    const status = guard.failure.error === "session_invalid" ? 401 : 403;
    return new Response(status === 401 ? "Unauthorized" : "Forbidden", { status, headers: NO_STORE });
  }
  const { session } = guard;

  // Read + export.csv action log in one transaction: no export without its audit row.
  const csv = await withVerifiedTenant(session.accessToken, session.tenantId, async (tx) => {
    const data = await loadDashboardExport(tx);
    const currency = csvCell(data.currency ?? "");
    const lines = ["section,key,revenue,orders,currency"];
    for (const d of data.daily) {
      lines.push(["daily", csvCell(d.day), numericCell(d.revenue), numericCell(d.orders), currency].join(","));
    }
    for (const c of data.channels) {
      lines.push(["channel", csvCell(c.channel), numericCell(c.revenue), numericCell(c.orders), currency].join(","));
    }
    await logAction(tx, {
      action: AUDIT_ACTIONS.exportCsv,
      entityType: "dashboard",
      summary: "Exported executive dashboard CSV",
      status: "success",
      metadata: { rows: lines.length - 1, currency: data.currency },
    });
    return lines.join("\r\n") + "\r\n";
  });

  return new Response(csv, {
    headers: {
      ...NO_STORE,
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="executive-dashboard-30d.csv"',
      "x-audit-action": AUDIT_ACTIONS.exportCsv,
    },
  });
}
