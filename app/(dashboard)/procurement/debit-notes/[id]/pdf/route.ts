import { z } from "zod";

import { withSessionTenant } from "@/lib/db/pool";
import { loadTenantTimeZone } from "@/lib/documents/queries";
import { debitNoteDocument, documentFileName, renderA4 } from "@/lib/documents/render";
import { binaryResponse, guardRoute, logDocumentOpened, textResponse } from "@/lib/documents/route-helpers";
import { loadDebitNote } from "@/lib/procurement/supplier-returns";

export const dynamic = "force-dynamic";

/** Debit note PDF from the snapshot stored at issue. Admins and operations managers only: it shows supplier prices. */
export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const guard = await guardRoute("procurement.view", "procurement.debit_note.pdf");
  if (!guard.ok) return guard.response;
  const id = z.guid().safeParse((await ctx.params).id);
  if (!id.success) return textResponse(400, "Bad request");

  const result = await withSessionTenant(guard.session, async (tx) => ({ note: await loadDebitNote(tx, id.data), timeZone: await loadTenantTimeZone(tx) }));
  if (!result.note) return textResponse(404, "Not found");
  if (result.note === "draft") return textResponse(409, "Issue the debit note first");
  const model = debitNoteDocument(result.note, result.timeZone);
  const pdf = renderA4(model);
  await logDocumentOpened(guard.session, "debit_note", { id: id.data, reference: result.note.number });
  return binaryResponse(pdf, "application/pdf", documentFileName(model), "inline");
}
